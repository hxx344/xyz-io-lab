import { randomBytes } from 'node:crypto';
import { both, check, codeOf, coin, decimal, dexes, list, parallel, record, Trace, type Group } from '../live/common.ts';
import { books, freshPair, type Sample, type Transport } from '../live/network.ts';
import { inspect, receipts, type Proof } from '../live/reconcile.ts';
import { formatUnits, parseUnits, planExit, type Dex, type Market, type Pair, type Planned } from '../live/sizing.ts';
import { availability, markets, pairContext, positions, quiet, sameMarkets } from '../live/venue.ts';
import {
  carryV2BookMetrics, carryV2Config, createCarryV2Estimator, type Bands,
} from '../src/reference-replay.ts';
import type { CarryV2Config, CarryV2Decision, LiveBookTick, PairContext } from '../src/reference-types.ts';
import { accountTotals, amounts, cash, settle, type Totals } from './accounting.ts';
import {
  decideCarryV2, eligibleTick, LADDER_CARRY_V2_CONFIG, levels, MAX_CYCLE_CAP_USD, orderBuyFirst, prepare, tickToBooks,
  type Signal,
} from './strategy.ts';
import type { LayerMeta, State, WalEntry } from './store.ts';

export interface Driver {
  user: string;
  symbol?: string;
  venue: Transport & { snapshot: (d: 'io' | 'xyz') => Promise<Sample> };
  verify: () => Promise<number>;
  guard: () => void | Promise<void>;
  sign: (g: Group) => object | Promise<object>;
  save: (s: State) => void;
  appendWal?: (entry: WalEntry) => void;
  syncWalAsync?: () => Promise<void>;
  preopenWal?: () => void;
  pause: () => boolean;
  valid: (tick: LiveBookTick) => boolean;
  config?: Partial<CarryV2Config>;
  background?: boolean;
  onFatal?: (err: Error) => void;
  log?: (line: string) => void;
}

export type PrepMetrics = {
  lastDecisionMs: number | null;
  lastSignMs: number | null;
  lastWalMs: number | null;
  lastTotalMs: number | null;
  p50TotalMs: number | null;
  p95TotalMs: number | null;
  count: number;
};

const stopLine = -parseUnits('1');
const MAX_CYCLE_CAP_UNITS = BigInt(MAX_CYCLE_CAP_USD) * 10n ** 16n;
const HOUR = 3_600_000;
const VERIFY_REFRESH_MS = 180_000;
const MARKETS_REFRESH_MS = 180_000;
const MARKETS_STALE_MS = 300_000;
const ACCOUNT_REFRESH_MS = 16_000;
const ACCOUNT_STALE_MS = 28_000;
const FUNDS_REFRESH_MS = 61_000;
const FUNDS_STALE_MS = 130_000;
const QUIET_REFRESH_MS = 25_000;
const CONTEXT_REFRESH_MS = 65_000;
const CONTEXT_STALE_MS = 300_000;
const BG_BUDGET_RESERVE = 600;
const POS_BUDGET_RESERVE = 280;
const ACCOUNT_DUE_MS = Math.floor(ACCOUNT_REFRESH_MS * 0.85);
const RECONCILE_BACKOFF_MS = [1000, 2000, 4000, 8000] as const;
const VERIFY_BACKOFF_MS = [1000, 2000, 4000, 8000, 15_000] as const;
const RESCUE_BACKOFF_MS = [1000, 2000, 4000] as const;
const CLOCK_ROLLBACK_GRACE_MS = 10_000;
const LOGGED_REASONS = new Set(['blocked', 'network', 'unknown', 'external', 'settlement', 'authorization', 'quota', 'circuit', 'liqguard']);
const STALE_ERROR_CODES = new Set(['STALE_BOOK', 'MOVED', 'INSUFFICIENT_DEPTH', 'BOOK_SKEW', 'UNMARKETABLE_LIMIT', 'INVALID_BOOK']);
const LIMIT_ERROR_CODES = new Set(['INSUFFICIENT_CAPACITY', 'NOTIONAL_TOO_SMALL', 'LOSS_LIMIT', 'LOW_REQUEST_BUDGET', 'INVALID_SIZE']);
const NETWORK_ERROR_CODES = new Set(['INFO_UNAVAILABLE', 'POSITION_UNAVAILABLE', 'OLD_POSITION', 'NO_ACK', 'MISSING_RECEIPT']);
const AUTH_ERROR_CODES = new Set([
  'AGENT_OWNER_MISMATCH', 'AGENT_NOT_LISTED', 'AGENT_EXPIRING', 'API_WALLET_REQUIRED', 'PRIMARY_ACCOUNT_REQUIRED', 'DUPLICATE_AGENT',
]);

const round4 = (v: number) => Math.round(v * 1e4) / 1e4;

function percentile(values: readonly number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

function hasOracleReject(raw: unknown): boolean {
  try {
    const r = record(raw), resp = record(r.response), data = record(resp.data);
    for (const st of list(data.statuses)) {
      if (st && typeof st === 'object' && 'error' in st && typeof (st as { error?: unknown }).error === 'string') {
        if (/oracle/i.test((st as { error: string }).error)) return true;
      }
    }
  } catch { /* receipts() 会做严格结构校验 */ }
  return false;
}

// 计算当前活跃 LIFO 在仓名义额（按每笔开仓实际成交额入栈、平仓出栈），避免累计开仓额误伤正常高抛低吸。
function activeLifoNotional(groups: readonly Group[], evidenceOrders: Proof['evidence']['orders']): Pair<bigint> {
  const byCloid = new Map<string, bigint>();
  for (const ev of evidenceOrders) {
    const notional = ev.rows.reduce((sum, f) => sum + parseUnits(f.sz) * parseUnits(f.px), 0n);
    byCloid.set(ev.cloid, notional);
  }
  const stack: Pair<bigint>[] = [];
  for (const g of groups) {
    if (g.notSent || g.kind === 'cancel') continue;
    if (g.kind === 'entry') {
      const xyzOrd = g.orders.find(o => o.dex === 'xyz');
      const ioOrd = g.orders.find(o => o.dex === 'io');
      stack.push({
        xyz: xyzOrd ? (byCloid.get(xyzOrd.cloid) ?? 0n) : 0n,
        io: ioOrd ? (byCloid.get(ioOrd.cloid) ?? 0n) : 0n,
      });
    } else if (g.kind === 'exit') {
      stack.pop();
    }
  }
  return stack.reduce((acc, item) => ({ xyz: acc.xyz + item.xyz, io: acc.io + item.io }), { xyz: 0n, io: 0n });
}

export function engine(s: State, api: Driver) {
  const { venue: t, user } = api;
  const symbol = api.symbol ?? 'NVDA';
  const cfg = carryV2Config({ ...LADDER_CARRY_V2_CONFIG, ...api.config });
  const estimator = createCarryV2Estimator(symbol, cfg);

  // 从账本恢复新帧水位与熔断冷却状态（纯内存导入，不写盘）。
  if (s.lastFillBook || s.circuit) {
    estimator.importState({
      fairBasisBp: null,
      madBasisBp: 0,
      samples: 0,
      firstAt: null,
      lastAt: null,
      lastFillAAt: s.lastFillBook?.xyz ?? 0,
      lastFillBAt: s.lastFillBook?.io ?? 0,
      cbUntil: s.circuit?.until ? s.circuit.until : null,
      cbStage: s.circuit?.level ?? 0,
    });
  }

  let totals: Totals | null = null, proof: Proof | undefined, checked = 0, inspected = 0;
  let busy = false, lastFrame = 0, expiry = 0, pending = !!s.cycle, failures = 0;
  let reason = 'checking', paused = false, external = false, snapshotAt = 0;
  let walPreopened = false;
  let awaitingFillCheck = false;
  let fgEpoch = 0;
  let fatalError: Error | null = null;
  let reconcileRetryAt = 0, reconcileBackoffIdx = 0;
  let verifyRetryAt = 0, verifyBackoffIdx = 0;
  let rescueRetryAt = 0, rescueBackoffIdx = 0;
  let guardTimeouts = 0;
  let lastRecentActivityAt = 0;
  let clockWaitingReason: string | null = null;

  const logWriter = api.log ?? (api.background ? (line: string) => console.error(line) : undefined);
  const lastLogAt = new Map<string, number>();
  function emitLog(key: string, code: string, extra?: Record<string, string | number | boolean | null>, throttleMs = 60_000) {
    if (!logWriter) return;
    const now = Date.now();
    const dedupeKey = `${key}:${code}`;
    const prevAt = lastLogAt.get(dedupeKey) ?? -Infinity;
    if (throttleMs > 0 && now >= prevAt && now - prevAt < throttleMs) return;
    lastLogAt.set(dedupeKey, now);
    if (lastLogAt.size > 128) lastLogAt.delete(lastLogAt.keys().next().value!);
    const parts = extra
      ? Object.entries(extra).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${v}`).join(' ')
      : '';
    logWriter(`[ladder] ${code}${parts ? ' ' + parts : ''}`);
  }
  function setReason(next: string, causeCode?: string) {
    const prev = reason;
    reason = next;
    const important = LOGGED_REASONS.has(next) || (LOGGED_REASONS.has(prev) && next === 'ready');
    if (!important) return;
    const code = causeCode ?? (next === 'ready' ? 'RECOVERED_READY' : next.toUpperCase());
    const changed = next !== prev;
    emitLog(`reason:${next}`, code, { from: prev, to: next, stop: s.stop ?? 'null', layers: s.cycle ? levels(s.cycle).layers : 0 }, changed ? 0 : 60_000);
  }
  function setStop(next: State['stop'], causeCode: string) {
    const prev = s.stop;
    s.stop = next;
    if (prev !== next) {
      emitLog('stop', causeCode, { from: prev ?? 'null', to: next ?? 'null', cycles: s.cycles }, 0);
    }
  }
  function scheduleReconcileBackoff() {
    const delayMs = RECONCILE_BACKOFF_MS[Math.min(reconcileBackoffIdx, RECONCILE_BACKOFF_MS.length - 1)];
    reconcileBackoffIdx = Math.min(reconcileBackoffIdx + 1, RECONCILE_BACKOFF_MS.length);
    reconcileRetryAt = Date.now() + delayMs;
    return delayMs;
  }
  function resetReconcileBackoff() {
    failures = 0;
    reconcileBackoffIdx = 0;
    reconcileRetryAt = 0;
  }
  function scheduleVerifyBackoff() {
    const delayMs = VERIFY_BACKOFF_MS[Math.min(verifyBackoffIdx, VERIFY_BACKOFF_MS.length - 1)];
    verifyBackoffIdx = Math.min(verifyBackoffIdx + 1, VERIFY_BACKOFF_MS.length);
    verifyRetryAt = Date.now() + delayMs;
    return delayMs;
  }
  function scheduleRescueBackoff() {
    const delayMs = RESCUE_BACKOFF_MS[Math.min(rescueBackoffIdx, RESCUE_BACKOFF_MS.length - 1)];
    rescueBackoffIdx = Math.min(rescueBackoffIdx + 1, RESCUE_BACKOFF_MS.length);
    rescueRetryAt = Date.now() + delayMs;
    return delayMs;
  }

  // 后台保鲜内存缓存（热路径零 REST 查询）。
  let cachedMarkets: Pair<Market> | null = null, marketsAt = 0;
  let cachedFunds: Awaited<ReturnType<typeof availability>> | null = null, fundsAt = 0;
  let cachedGuardAt = 0, guardOk = false;
  let cachedContext: PairContext | null = null, contextAt = 0;
  let lastQuietAt = 0;
  let marketsPending: Promise<void> | null = null, marketsSeq = 0;
  let fundsPending: Promise<void> | null = null, fundsSeq = 0;
  let contextPending: Promise<void> | null = null, contextSeq = 0;
  let cachedSettlement: { key: string; funding: bigint } | null = null;
  let cachedLiqDistPct: number | null = null, cachedIsolated = false;
  const atMaxLayers = () => !!s.cycle && levels(s.cycle).layers >= cfg.maxLayers;

  // 重启时从持久化定点字段（或已有层资金费之和）还原已归属资费，防止跨整点重启重复累加。
  let cycleFundingTracked = s.cycle
    ? (s.cycleFundingUnits !== undefined
        ? parseUnits(s.cycleFundingUnits)
        : s.layersMeta?.length
          ? BigInt(Math.round(s.layersMeta.reduce((acc, l) => acc + l.fundingUsd, 0) * 1e8))
          : 0n)
    : 0n;

  // 展示态与热路径耗时遥测。
  let lastTick: LiveBookTick | null = null;
  let lastDecision: CarryV2Decision | null = null;
  let lastBands: Bands | null = null;
  let lastSourceAt: number | null = null;
  let lastSellXyz: number | null = null;
  let lastBuyXyz: number | null = null;
  let lastBook: 'l2' | 'l2Book' | null = null;
  let peakSell: number | null = null;
  let peakBuy: number | null = null;
  const counts = { reached: 0, cost: 0, moved: 0, submitted: 0 };

  const prepSamples: number[] = [];
  let lastDecisionMs: number | null = null;
  let lastSignMs: number | null = null;
  let lastWalMs: number | null = null;
  let lastTotalMs: number | null = null;

  let bgTimer: NodeJS.Timeout | null = null;
  let bgRunning = false;
  let stopped = false;

  function uncertain(g: Group) {
    return !g.ack || g.ack.length !== g.orders.length || g.ack.some(a => a.state === 'unknown' || a.state === 'resting');
  }
  if (s.cycle?.intent.groups.some(uncertain) && !s.stop) { setStop('uncertain', 'INIT_UNCERTAIN_GROUP'); save(); }

  function save() {
    // 写盘异常不可在内存状态上继续下单。
    try { api.save(s); } catch { throw Error('JOURNAL_FAILED'); }
  }

  function syncCircuitState() {
    const snap = estimator.snapshot();
    s.circuit = {
      rejects: s.circuit?.rejects ?? [],
      level: snap.cbStage,
      until: snap.cbUntil ?? 0,
    };
  }

  function recordPrep(decisionMs: number, signMs: number, walMs: number, totalMs: number) {
    lastDecisionMs = decisionMs;
    lastSignMs = signMs;
    lastWalMs = walMs;
    lastTotalMs = totalMs;
    prepSamples.push(totalMs);
    if (prepSamples.length > 64) prepSamples.shift();
  }

  function prepStats(): { last: number | null; p50: number | null } {
    if (lastTotalMs === null) return { last: null, p50: null };
    const p50 = percentile(prepSamples, 0.5);
    return { last: round4(lastTotalMs), p50: p50 !== null ? round4(p50) : null };
  }

  function metrics(): PrepMetrics {
    return {
      lastDecisionMs,
      lastSignMs,
      lastWalMs,
      lastTotalMs,
      p50TotalMs: percentile(prepSamples, 0.5),
      p95TotalMs: percentile(prepSamples, 0.95),
      count: prepSamples.length,
    };
  }

  function triggerFatal(err: Error) {
    if (!fatalError) {
      fatalError = err;
      emitLog('fatal', codeOf(err), { stop: s.stop ?? 'null' }, 0);
    }
    stopBackground();
    api.onFatal?.(err);
  }

  async function verify() {
    const now = Date.now();
    if (expiry - now < 120_000 || now - inspected >= VERIFY_REFRESH_MS) {
      try {
        expiry = await api.verify();
        inspected = Date.now();
        verifyBackoffIdx = 0;
        verifyRetryAt = 0;
        guardTimeouts = 0;
      } catch (err) {
        expiry = 0;
        fgEpoch++;
        scheduleVerifyBackoff();
        if (codeOf(err) === 'GUARD_TIMEOUT') guardTimeouts++;
        else guardTimeouts = 0;
        throw err;
      }
    }
    if (expiry <= Date.now() + 120_000) {
      fgEpoch++;
      throw Error('AGENT_EXPIRING');
    }
  }

  async function runGuard() {
    try {
      await api.guard();
      guardOk = true;
      cachedGuardAt = Date.now();
      guardTimeouts = 0;
    } catch (err) {
      guardOk = false;
      cachedGuardAt = 0;
      fgEpoch++;
      if (codeOf(err) === 'GUARD_TIMEOUT') guardTimeouts++;
      else guardTimeouts = 0;
      throw err;
    }
  }

  async function refreshMarkets(force = false) {
    const now = Date.now();
    if (!force && cachedMarkets && now - marketsAt < MARKETS_REFRESH_MS) return;
    if (!force && marketsPending) return marketsPending;
    const seq = ++marketsSeq;
    const job = (async () => {
      const m = await markets(t.info, symbol);
      if (seq !== marketsSeq) return;
      if (s.cycle) check(sameMarkets(s.cycle.intent.markets, m), 'MARKETS_CHANGED');
      cachedMarkets = m;
      marketsAt = Date.now();
    })();
    marketsPending = job;
    try { await job; } finally { if (marketsPending === job) marketsPending = null; }
  }

  async function refreshFunds(force = false) {
    const now = Date.now();
    if (!force && cachedFunds && now - fundsAt < FUNDS_REFRESH_MS) return;
    if (!force && fundsPending) return fundsPending;
    const seq = ++fundsSeq;
    const job = (async () => {
      const f = await availability(t.info, user, symbol);
      if (seq !== fundsSeq) return;
      cachedFunds = f;
      fundsAt = Date.now();
    })();
    fundsPending = job;
    try { await job; } finally { if (fundsPending === job) fundsPending = null; }
  }

  async function refreshContext(force = false) {
    const now = Date.now();
    if (!force && cachedContext && now - contextAt < CONTEXT_REFRESH_MS) return;
    if (!force && contextPending) return contextPending;
    const seq = ++contextSeq;
    const job = (async () => {
      const ctx = await pairContext(t.info, symbol, Date.now);
      if (seq !== contextSeq) return;
      if (ctx) {
        cachedContext = ctx;
        contextAt = Date.now();
        if (!s.cycle) cachedIsolated = Boolean(ctx.aIsolated || ctx.bIsolated);
      }
    })();
    contextPending = job;
    try { await job; } finally { if (contextPending === job) contextPending = null; }
  }

  function syncLayersFunding(fundingUnits: bigint) {
    if (!s.layersMeta?.length) {
      cycleFundingTracked = fundingUnits;
      s.cycleFundingUnits = formatUnits(fundingUnits);
      return;
    }
    const deltaUnits = fundingUnits - cycleFundingTracked;
    if (deltaUnits === 0n) return;
    cycleFundingTracked = fundingUnits;
    s.cycleFundingUnits = formatUnits(fundingUnits);
    const deltaUsd = Number(deltaUnits) / 1e8;
    const totalNotional = s.layersMeta.reduce((acc, l) => acc + Math.max(0, l.notionalUsd), 0);
    if (totalNotional <= 0) return;
    const curHour = Math.floor(Date.now() / HOUR) * HOUR;
    for (const l of s.layersMeta) {
      l.fundingUsd += deltaUsd * (l.notionalUsd / totalNotional);
      l.lastFundingHour = Math.max(l.lastFundingHour, curHour);
    }
  }

  // 所有 reconcile() 调用均必须在 busy === true 互斥锁下执行，绝不允许并发重入。
  async function reconcile() {
    fgEpoch++;
    const prevChecked = checked;
    const prevSnapshotAt = snapshotAt;
    const prevExternal = external;
    const prevProof = proof;
    const prevTotals = totals;
    const restoreSnapshot = () => {
      checked = prevChecked;
      snapshotAt = prevSnapshotAt;
      proof = prevProof;
      totals = prevTotals;
    };

    checked = 0;
    snapshotAt = 0;
    external = false;
    proof = undefined;
    totals = null;
    const cycle = s.cycle;
    if (!cycle) {
      let flat;
      try {
        flat = await positions(t.info, user, Date.now, true, false, symbol);
      } catch (err) {
        const code = codeOf(err);
        if (code === 'INFO_UNAVAILABLE' || code === 'POSITION_UNAVAILABLE' || code === 'OLD_POSITION') {
          restoreSnapshot();
          external = prevExternal;
          const retryMs = scheduleReconcileBackoff();
          setReason('network', code);
          emitLog('reconcile', code, { retryMs });
          return;
        }
        if (code === 'NOT_FLAT') {
          restoreSnapshot();
          external = true;
          reconcileRetryAt = Date.now() + 5000;
          setReason('external', code);
          return;
        }
        throw err;
      }
      snapshotAt = Math.min(flat.xyz.time, flat.io.time);
      cachedLiqDistPct = null;
      cachedIsolated = Boolean(cachedContext?.aIsolated || cachedContext?.bIsolated);
      cachedSettlement = null;
      cycleFundingTracked = 0n;
      totals = s.total;
      if (Date.now() - lastRecentActivityAt < 35_000 && prevExternal) external = true;
      resetReconcileBackoff();
    } else {
      const intent = cycle.intent;
      let p: Proof;
      const venue = {
        ...t,
        info: async (q: Record<string, unknown>) => {
          const data = await t.info(q);
          if (q.type === 'clearinghouseState') {
            for (const item of list(record(data).assetPositions)) {
              const pos = record(record(item).position);
              if (pos.coin !== coin(q.dex as Dex, symbol) && parseUnits(decimal(pos.szi)) !== 0n) external = true;
            }
          }
          if (q.type === 'frontendOpenOrders' && list(data).length) external = true;
          return data;
        },
      };
      try { p = await inspect(intent, venue, user, new Trace()); }
      catch (err) {
        save();
        const code = codeOf(err);
        if (code === 'INFO_UNAVAILABLE' || code === 'POSITION_UNAVAILABLE' || code === 'OLD_POSITION') {
          restoreSnapshot();
          external = prevExternal;
          const retryMs = scheduleReconcileBackoff();
          setReason('network', code);
          emitLog('reconcile', code, { retryMs });
          return;
        }
        throw err;
      }
      save();
      snapshotAt = Math.min(p.current.xyz.time, p.current.io.time);

      // 增量更新逐仓强平距离（仅 isolated / noCross 腿纳入强平守卫，绝不误伤 cross 腿）。
      const isoLegs = dexes.filter(d => p.current[d].leverageType === 'isolated');
      cachedIsolated = isoLegs.length > 0 || Boolean(cachedContext?.aIsolated || cachedContext?.bIsolated);
      const dists = isoLegs
        .map(d => p.current[d].liqDistPct)
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
      cachedLiqDistPct = dists.length ? Math.min(...dists) : null;

      const activeGroups = intent.groups.filter(g => g.kind !== 'cancel' && !g.notSent);
      const last = activeGroups.at(-1)!;
      const items = activeGroups.flatMap(g => g.orders.map((o, i) => ({ o, ack: g.ack?.[i] })));
      // 明确拒绝可能没有订单号。按每张单证明缺失的都是零成交拒单，仅在归属已证实且失衡时只减。
      const onlyRejectedMissing = !p.proven && !p.allTerminal && p.net.xyz !== -p.net.io && !p.active.size && !p.inconsistentPush &&
        snapshotAt >= last.nonce && dexes.every(d => !p.unsafe[d] && (p.net[d] === 0n || p.toReduce.includes(d))) &&
        p.evidence.orders.every((o, i) => o.status?.terminal ||
          (!o.status && !o.rows.length && items[i].ack?.state === 'rejected'));
      if (!p.proven) {
        if (onlyRejectedMissing) {
          setStop('partial', 'SINGLE_LEG_REJECTED');
          intent.halt = true;
          pending = true;
          awaitingFillCheck = false;
          proof = p;
          estimator.recordReject(Date.now(), 'singleLeg');
          syncCircuitState();
          checked = Date.now();
          resetReconcileBackoff();
          save();
          return;
        }
        const retryMs = scheduleReconcileBackoff();
        if (p.hardConflict) {
          failures++;
          if (!s.stop) {
            setStop('uncertain', p.issue ?? 'RECONCILE_CONFLICT');
            save();
          }
          emitLog('reconcile', p.issue ?? 'RECONCILE_CONFLICT', { hardConflict: true, failures, retryMs, stop: s.stop ?? 'null' });
        } else {
          // 瞬时缺数/索引延迟绝不误锁 uncertain，通过冷却退避等待接口收敛。
          emitLog('reconcile', p.issue ?? 'RECONCILE_PENDING', { hardConflict: false, retryMs });
        }
        setReason('unknown', p.issue ?? 'RECONCILE_UNPROVEN');
        return;
      }
      failures = 0;
      pending = false;
      const lastSlice = p.evidence.orders.slice(-last.orders.length);
      let missedLast = false;
      // 常规 IOC 双方零成交（含 iocCancelRejected）：不改变层级、不触发强平、绝不计入熔断。
      if (p.fills && !intent.halt && lastSlice.every(o => o.status?.qty === 0n)) {
        missedLast = true;
        const missed = intent.groups.pop();
        cycle.lastMiss = missed;
        if (missed?.kind === 'entry' && s.layersMeta && s.layersMeta.length > levels(cycle).layers) {
          s.layersMeta.pop();
        }
        save();
      }
      const postGroups = intent.groups.filter(g => g.kind !== 'cancel' && !g.notSent);
      const partial = p.evidence.orders.some((o, i) => {
        const item = items[i].o;
        if (cycle.lastMiss?.orders.some(x => x.cloid === item.cloid)) return false;
        return o.status?.qty !== parseUnits(item.size) ||
          (!item.reduceOnly && o.rows.reduce((v, f) => v + parseUnits(f.sz) * parseUnits(f.px), 0n) > 12n * 10n ** 16n);
      });
      // 用单笔 <= 12 USDC + 当前活跃 LIFO 在仓名义 <= 36 USDC & 活跃层数 <= maxLayers 校核，不拿累计开仓额误伤 LIFO 高抛低吸。
      const activeCount = levels(cycle).layers;
      const activeNotional = activeLifoNotional(postGroups, p.evidence.orders);
      const activeOverCap = activeCount > cfg.maxLayers
        || activeNotional.xyz > MAX_CYCLE_CAP_UNITS
        || activeNotional.io > MAX_CYCLE_CAP_UNITS;

      const lastGroupFilled = !missedLast && lastSlice.length > 0 && lastSlice.every(o => o.status && o.status.qty > 0n);
      if (p.fills && (partial || activeOverCap || p.net.xyz !== -p.net.io)) {
        setStop('partial', partial ? 'PARTIAL_FILL' : activeOverCap ? 'OVER_CAP' : 'IMBALANCED_POSITION');
        intent.halt = true;
        estimator.recordReject(Date.now(), 'singleLeg');
        syncCircuitState();
        save();
      } else if (awaitingFillCheck && p.fills && lastGroupFilled) {
        // 仅当本次发单真正产生干净双腿成交时清零熔断退避等级，防止持仓期 oracleRejected 或定期核账误清 cbStage。
        estimator.recordCleanFill();
        syncCircuitState();
      }
      awaitingFillCheck = false;
      // 确认平仓成交后同步弹出已平层元数据。
      if (s.layersMeta && s.layersMeta.length > activeCount) {
        s.layersMeta.length = activeCount;
      }
      proof = p;
      const settleNow = Date.now();
      const fillsSig = p.evidence.orders
        .flatMap(o => o.rows)
        .map(f => `${f.coin}/${f.oid}/${f.tid}`)
        .join(',');
      const settleKey = `${intent.at}:${Math.floor(settleNow / HOUR)}:${p.fills}:${fillsSig}`;
      let funding: bigint | null;
      if (!p.flat && cachedSettlement?.key === settleKey) {
        funding = cachedSettlement.funding;
      } else {
        funding = await settle(t.info, user, p, settleNow, symbol).catch(() => null);
        cachedSettlement = !p.flat && funding !== null ? { key: settleKey, funding } : null;
      }
      if (funding !== null && (!p.flat || p.accounting)) {
        if (!p.flat) syncLayersFunding(funding);
        totals = accountTotals(s.total, p, funding);
        if (cash(totals) <= stopLine && s.stop !== 'partial') setStop('loss', 'CASH_STOP_LINE');
        if (p.flat) {
          if (p.fills) s.cycles++;
          s.total = totals;
          s.cycle = null;
          s.layersMeta = [];
          cachedSettlement = null;
          cycleFundingTracked = 0n;
          s.cycleFundingUnits = '0';
          // 只有 100% 证明订单终态闭环、双腿归零、资金费与损益核账完成、无 halt/冲突且高于停开线时，才自动自愈 uncertain。
          if (s.stop === 'uncertain' && p.proven && !intent.halt && cash(totals) > stopLine && !dexes.some(d => intent.conflicts[d])) {
            setStop(null, 'UNCERTAIN_HEALED');
          }
        }
      }
      if (!totals) scheduleReconcileBackoff();
      else resetReconcileBackoff();
      save();
    }
    checked = Date.now();
    setReason(external ? 'external' : totals ? 'ready' : 'settlement', totals ? undefined : 'SETTLEMENT_PENDING');
  }

  // 后台定时保鲜：绝不无锁调用 reconcile() 或修改 s/totals/proof！
  // 只读缓存可在锁外异步刷新；空仓快照提交前严格复核 !fatalError && !busy && !pending && !s.cycle && nonce === startNonce && fgEpoch === startEpoch && guardOk && expiry；
  // 持仓态核账严格获取 busy 互斥锁，致命异常经 triggerFatal 上报绝不静默吞掉。
  async function backgroundTick() {
    if (fatalError) throw fatalError;
    if (stopped || busy || pending) return;
    const startEpoch = fgEpoch;
    const startNonce = s.nonce;
    paused = api.pause();
    const verifyNow = Date.now();
    if (verifyNow < Math.max(s.nonce, checked, inspected)) return;
    const needVerifyBg = expiry - verifyNow < 120_000 || verifyNow - inspected >= VERIFY_REFRESH_MS;
    if (needVerifyBg) {
      if (verifyNow < verifyRetryAt) return;
      if (t.budget?.waitFor(180)) return;
    }
    try {
      await verify();
      await runGuard();
    } catch (err) {
      const code = codeOf(err);
      if (code === 'JOURNAL_FAILED' || code === 'SIGNER_FATAL') throw err;
      classifyEngineError(err, false);
      return;
    }
    if (stopped || busy || pending) return;
    const now = Date.now();
    if (!paused && !s.stop && !walPreopened) {
      api.preopenWal?.();
      walPreopened = true;
    }
    const quietState: { outcome: 'ok' | 'recent' | 'error' | 'skipped' } = { outcome: 'skipped' };
    const jobs: Promise<unknown>[] = [];
    if (!(paused && !s.cycle)) {
      if ((!cachedMarkets || now - marketsAt >= MARKETS_REFRESH_MS) && !marketsPending && !t.budget?.waitFor(BG_BUDGET_RESERVE)) {
        jobs.push(refreshMarkets(false).catch(() => {}));
      }
      if ((!cachedContext || now - contextAt >= CONTEXT_REFRESH_MS) && !contextPending && !t.budget?.waitFor(BG_BUDGET_RESERVE)) {
        jobs.push(refreshContext(false).catch(() => {}));
      }
      if (!paused && !s.stop) {
        if (!atMaxLayers() && (!cachedFunds || now - fundsAt >= FUNDS_REFRESH_MS) && !fundsPending && !t.budget?.waitFor(BG_BUDGET_RESERVE)) {
          jobs.push(refreshFunds(false).catch(() => {}));
        }
        if (!s.cycle && !busy && !pending && now - s.nonce > 5000 &&
            (external || !lastQuietAt || now - lastQuietAt >= QUIET_REFRESH_MS) &&
            !t.budget?.waitFor(BG_BUDGET_RESERVE)) {
          const quietFrom = Math.max(s.nonce ? s.nonce + 4_500 : 0, now - 35_000);
          jobs.push(
            quiet(t.info, user, quietFrom, symbol)
              .then(() => {
                lastQuietAt = Date.now();
                lastRecentActivityAt = 0;
                quietState.outcome = 'ok';
              })
              .catch(err => {
                if (codeOf(err) === 'RECENT_ACTIVITY') {
                  lastQuietAt = Date.now();
                  lastRecentActivityAt = lastQuietAt;
                  quietState.outcome = 'recent';
                } else {
                  quietState.outcome = 'error';
                }
              }),
          );
        }
      }
    }
    if (jobs.length) await Promise.all(jobs);

    // 刷新账户快照（扣除网络 RTT 宽容窗口，避免 setInterval(ACCOUNT_REFRESH_MS) 漏刷跌落热路径同步 reconcile）。
    if (fatalError) throw fatalError;
    if (stopped || busy || pending) return;
    const snapNow = Date.now();
    if (snapNow < Math.max(s.nonce, checked, inspected)) return;
    if ((external || reason === 'network' || reason === 'settlement' || !checked || snapNow - checked >= ACCOUNT_DUE_MS) && snapNow >= reconcileRetryAt && !t.budget?.waitFor(POS_BUDGET_RESERVE)) {
      if (!s.cycle) {
        // 空仓只读刷新：绝不清空现有 checked/totals，返回后严格核验零并发状态变动、fgEpoch 与唯一写者守卫有效再提交。
        let flat;
        try {
          flat = await positions(t.info, user, Date.now, true, false, symbol);
        } catch (err) {
          const code = codeOf(err);
          if (!stopped && !fatalError && !busy && !pending && !s.cycle && s.nonce === startNonce && fgEpoch === startEpoch) {
            if (code === 'NOT_FLAT') {
              external = true;
              setReason('external', code);
            } else if (code === 'INFO_UNAVAILABLE' || code === 'POSITION_UNAVAILABLE' || code === 'OLD_POSITION') {
              scheduleReconcileBackoff();
              setReason('network', code);
            }
          }
          return;
        }
        const commitNow = Date.now();
        if (!stopped && !fatalError && !busy && !pending && !s.cycle && s.nonce === startNonce &&
            fgEpoch === startEpoch && guardOk && expiry > commitNow + 120_000 &&
            commitNow >= Math.max(s.nonce, checked, inspected)) {
          if (quietState.outcome === 'recent') external = true;
          else if (quietState.outcome === 'ok' || paused || commitNow - s.nonce <= 5000) external = false;
          snapshotAt = Math.min(flat.xyz.time, flat.io.time);
          cachedLiqDistPct = null;
          cachedIsolated = Boolean(cachedContext?.aIsolated || cachedContext?.bIsolated);
          cycleFundingTracked = 0n;
          totals = s.total;
          checked = commitNow;
          resetReconcileBackoff();
          setReason(external ? 'external' : 'ready');
        }
      } else {
        // 持仓态必须先同步获取 busy 互斥锁，杜绝与 step()/housekeep() 并发重入 reconcile()。
        if (stopped || busy || pending) return;
        busy = true;
        try {
          if (!stopped && !pending && s.cycle) await reconcile();
        } catch (err) {
          const code = codeOf(err);
          if (code === 'JOURNAL_FAILED' || code === 'SIGNER_FATAL') {
            triggerFatal(err instanceof Error ? err : Error(code));
          }
          throw err;
        } finally {
          busy = false;
        }
      }
    } else if (quietState.outcome === 'recent' && !stopped && !fatalError && !busy && !pending && !s.cycle &&
        s.nonce === startNonce && fgEpoch === startEpoch && guardOk) {
      external = true;
      setReason('external', 'RECENT_ACTIVITY');
    }
  }

  // 显式全量刷新（供启动/单测预热，严格受 busy 互斥保护）。
  async function refresh(force = false) {
    if (fatalError) throw fatalError;
    if (busy || pending) return;
    busy = true;
    fgEpoch++;
    try {
      paused = api.pause();
      await verify();
      await runGuard();
      const now = Date.now();
      if (force || !checked || now - checked >= ACCOUNT_REFRESH_MS) {
        const before = s.cycle;
        await reconcile();
        if (!checked || before !== s.cycle) return;
      }
      if (paused && !s.cycle) return;
      if (!paused && !s.stop && !walPreopened) {
        api.preopenWal?.();
        walPreopened = true;
      }
      const jobs: Promise<unknown>[] = [
        refreshMarkets(force).catch(() => {}),
        refreshContext(force).catch(() => {}),
      ];
      if (!paused && !s.stop) {
        jobs.push(refreshFunds(force).catch(() => {}));
        if (!s.cycle && Date.now() - s.nonce > 5000) {
          const quietFrom = Math.max(s.nonce ? s.nonce + 4_500 : 0, Date.now() - 5000);
          jobs.push(quiet(t.info, user, quietFrom, symbol).then(() => {
            lastQuietAt = Date.now();
            lastRecentActivityAt = 0;
          }).catch(err => {
            if (codeOf(err) === 'RECENT_ACTIVITY') {
              lastQuietAt = Date.now();
              lastRecentActivityAt = lastQuietAt;
              external = true;
            }
          }));
        }
      }
      await Promise.all(jobs);
    } finally {
      busy = false;
    }
  }

  function cachesWarm(now: number, opening: boolean) {
    if (!cachedMarkets || now - marketsAt > MARKETS_STALE_MS) return false;
    if (s.cycle && !sameMarkets(s.cycle.intent.markets, cachedMarkets)) return false;
    if (!checked || now - checked > ACCOUNT_STALE_MS) return false;
    if (!snapshotAt || now - snapshotAt > ACCOUNT_STALE_MS || snapshotAt > now + 500) return false;
    if (!guardOk || now - cachedGuardAt > ACCOUNT_STALE_MS) return false;
    if (expiry <= now + 60_000) return false;
    if (opening && (!cachedFunds || now - fundsAt > FUNDS_STALE_MS)) return false;
    return true;
  }

  async function ensureCaches(opening: boolean) {
    const now = Date.now();
    await verify();
    if (!guardOk || now - cachedGuardAt > ACCOUNT_STALE_MS) await runGuard();
    const tasks: Promise<unknown>[] = [];
    if (!cachedMarkets || now - marketsAt > MARKETS_STALE_MS) tasks.push(refreshMarkets(true));
    if (opening && (!cachedFunds || now - fundsAt > FUNDS_STALE_MS)) tasks.push(refreshFunds(true));
    if (!s.cycle && opening && now - s.nonce > 5000) {
      const quietFrom = Math.max(s.nonce ? s.nonce + 4_500 : 0, now - 5000);
      tasks.push(quiet(t.info, user, quietFrom, symbol).then(() => {
        lastQuietAt = Date.now();
        lastRecentActivityAt = 0;
      }));
    }
    if (tasks.length) await Promise.all(tasks);
    if (!checked || Date.now() - checked > ACCOUNT_STALE_MS || !snapshotAt || Date.now() - snapshotAt > ACCOUNT_STALE_MS) {
      await reconcile();
    }
  }

  async function sendHot(
    orders: Planned[],
    m: Pair<Market>,
    signal: Signal | null,
    tick: LiveBookTick | null,
    t0: number,
    tDecision: number,
  ) {
    const opening = signal?.kind === 'open';
    const nonce = Date.now();
    const g: Group = {
      seq: (s.cycle?.intent.groups.length ?? 0) + 1,
      kind: opening ? 'entry' : 'exit',
      nonce,
      expiresAfter: nonce + 3000,
      orders: orders.map(o => ({ ...o, cloid: '0x' + randomBytes(16).toString('hex') })),
    };
    check(nonce > s.nonce && (opening ? !s.stop && totals && cash(totals) > stopLine : !!s.cycle), 'BLOCKED');

    const payload = await api.sign(g);
    const tSign = performance.now();

    const now = Date.now();
    const stillFresh = !stopped && now >= nonce && now - nonce < 1000 &&
      checked > 0 && now - checked <= ACCOUNT_STALE_MS &&
      expiry > now + 60_000 &&
      snapshotAt > 0 && now - snapshotAt <= ACCOUNT_STALE_MS && snapshotAt <= now + 500 &&
      guardOk && now - cachedGuardAt <= ACCOUNT_STALE_MS &&
      (!tick || (eligibleTick(tick, now, symbol) && api.valid(tick))) &&
      (!opening || (!external && !api.pause()));
    if (!stillFresh) {
      if (opening) counts.moved++;
      reason = 'stale';
      return;
    }

    let createdIntent = undefined;
    if (!s.cycle) {
      check(signal && opening, 'NO_CYCLE');
      const newIntent = {
        version: 1 as const,
        identity: s.identity,
        markets: m,
        at: nonce,
        cap: '36',
        estimatedLoss: '0',
        groups: [] as Group[],
        attempts: both(() => 0),
        halt: false,
        done: false,
        observed: both(() => ({})),
        conflicts: both(() => false),
      };
      createdIntent = newIntent;
      cachedSettlement = null;
      s.cycle = { bands: signal.bands, side: signal.side, rescues: 0, intent: newIntent };
    }
    s.cycle.intent.groups.push(g);
    if (!signal) s.cycle.rescues++;
    s.nonce = nonce;
    s.action = signal?.kind ?? 'reduce';

    let layerMeta: LayerMeta | undefined;
    if (opening && signal) {
      const xyzOrd = g.orders.find(o => o.dex === 'xyz')!;
      const ioOrd = g.orders.find(o => o.dex === 'io')!;
      const xyzPx = tick ? (xyzOrd.buy ? tick.aAsk0 : tick.aBid0) : Number(xyzOrd.price);
      const ioPx = tick ? (ioOrd.buy ? tick.bAsk0 : tick.bBid0) : Number(ioOrd.price);
      const qtyNum = Number(xyzOrd.size);
      const openEdgeBp = signal.decision?.execOpenBp ??
        (signal.side === 'buyXyz' ? (ioPx / xyzPx - 1) * 10_000 : (xyzPx / ioPx - 1) * 10_000);
      layerMeta = {
        entryAt: nonce,
        side: signal.side,
        qty: xyzOrd.size,
        notionalUsd: qtyNum * Math.max(xyzPx, ioPx),
        openEdgeBp,
        xyzEntryPx: xyzPx,
        ioEntryPx: ioPx,
        fundingUsd: 0,
        lastFundingHour: Math.floor(nonce / HOUR) * HOUR,
      };
      s.layersMeta ??= [];
      s.layersMeta.push(layerMeta);
    }

    if (tick) {
      s.lastFillBook = {
        xyz: Math.max(s.lastFillBook?.xyz ?? 0, tick.aAt),
        io: Math.max(s.lastFillBook?.io ?? 0, tick.bAt),
      };
      estimator.markOrderBook(tick.aAt, tick.bAt);
    }

    // 热路径持久化：优先单次预打开 intent.wal writeSync（~0.04ms），并携带真实开仓 bands 供崩溃恢复。
    if (api.appendWal) {
      try {
        api.appendWal({
          nonce,
          action: s.action,
          side: s.cycle.side,
          group: g,
          intent: createdIntent,
          bands: createdIntent ? s.cycle.bands : undefined,
          layerMeta,
          rescue: !signal,
        });
      } catch {
        throw Error('JOURNAL_FAILED');
      }
    } else {
      save();
    }

    const tWal = performance.now();
    if (signal) {
      recordPrep(tDecision - t0, tSign - tDecision, tWal - tSign, tWal - t0);
    }

    pending = true;
    awaitingFillCheck = true;
    fgEpoch++;
    fundsSeq++;
    checked = 0;
    proof = undefined;
    totals = null;
    reason = 'checking';
    if (opening) counts.submitted++;

    // 发出 POST /exchange 后立刻非阻塞刷盘 WAL，绝不阻塞发单前热路径。
    const exchangeCall = t.exchange(payload, g.seq);
    void api.syncWalAsync?.();
    try {
      const rawReply = await exchangeCall;
      if (hasOracleReject(rawReply)) {
        estimator.recordReject(Date.now(), 'oracle');
        syncCircuitState();
      }
      g.ack = receipts(rawReply, g);
    } catch (err) {
      setStop(s.stop ?? 'uncertain', codeOf(err));
    }
    if (uncertain(g)) setStop(s.stop ?? 'uncertain', 'UNCERTAIN_ACK');
    save();
    await reconcile();
    if (!stopped && !paused && !s.stop) void refreshFunds(true).catch(() => {});
  }

  async function actRescue() {
    const c = s.cycle;
    if (!c?.intent.halt || !proof || proof.flat || c.rescues >= 3) return;
    if (Date.now() < rescueRetryAt) return;
    try {
      await ensureCaches(false);
      if (!checked || c !== s.cycle || !proof || proof.flat || !cachedMarkets) return;
      const quotes = await Promise.all(proof.toReduce.map(d => t.snapshot(d)));
      const now = Date.now();
      if (now <= s.nonce) {
        const retryMs = scheduleRescueBackoff();
        setReason('stale', 'RESCUE_NONCE_WAIT');
        emitLog('rescue', 'RESCUE_NONCE_WAIT', { retryMs, rescues: c.rescues });
        return;
      }
      const rawOrders = proof.toReduce.map((d, i) =>
        planExit(d, cachedMarkets![d], quotes[i].data, now, formatUnits(proof!.net[d]), c.rescues));
      check(rawOrders.length, 'NO_POSITION');
      const orders = orderBuyFirst(rawOrders);
      const t0 = performance.now();
      await sendHot(orders, cachedMarkets, null, null, t0, t0);
      if (!s.cycle || proof?.flat || reason === 'ready' || reason === 'settlement') {
        rescueRetryAt = 0;
        rescueBackoffIdx = 0;
      } else if (reason === 'stale') {
        scheduleRescueBackoff();
      }
    } catch (err) {
      const code = codeOf(err);
      if (code === 'JOURNAL_FAILED' || code === 'SIGNER_FATAL') throw err;
      if (STALE_ERROR_CODES.has(code)) {
        const retryMs = scheduleRescueBackoff();
        setReason('stale', code);
        emitLog('rescue', code, { retryMs, rescues: c.rescues });
        return;
      }
      if (NETWORK_ERROR_CODES.has(code)) {
        const retryMs = scheduleRescueBackoff();
        setReason('network', code);
        emitLog('rescue', code, { retryMs, rescues: c.rescues });
        return;
      }
      throw err;
    }
  }

  function updateViewTick(tick: LiveBookTick) {
    const m = carryV2BookMetrics(tick);
    if (m && Math.abs(m.sellXyzTop) <= 1000 && Math.abs(m.buyXyzTop) <= 1000) {
      lastTick = tick;
      lastSourceAt = Math.min(tick.aAt, tick.bAt);
      lastSellXyz = round4(m.sellXyzTop);
      lastBuyXyz = round4(m.buyXyzTop);
      lastBook = tick.book;
      peakSell = peakSell === null ? lastSellXyz : Math.max(peakSell, lastSellXyz);
      peakBuy = peakBuy === null ? lastBuyXyz : Math.max(peakBuy, lastBuyXyz);
    }
  }

  function enrichTick(tick: LiveBookTick, now: number): LiveBookTick {
    if (tick.context !== null) return tick;
    if (cachedContext && now - contextAt <= CONTEXT_STALE_MS) {
      return { ...tick, context: cachedContext };
    }
    return tick;
  }

  function classifyEngineError(err: unknown, countMoved = false) {
    const code = codeOf(err);
    if (code === 'JOURNAL_FAILED' || code === 'SIGNER_FATAL') {
      triggerFatal(err instanceof Error ? err : Error(code));
      throw err;
    }
    if (code === 'CASH_COST') {
      counts.cost++;
      setReason('cost', code);
      return;
    }
    if (STALE_ERROR_CODES.has(code)) {
      if (countMoved) counts.moved++;
      setReason('stale', code);
      return;
    }
    if (LIMIT_ERROR_CODES.has(code)) {
      setReason('limit', code);
      return;
    }
    if (NETWORK_ERROR_CODES.has(code)) {
      fgEpoch++;
      scheduleReconcileBackoff();
      setReason('network', code);
      return;
    }
    if (code === 'NOT_FLAT' || code === 'RECENT_ACTIVITY') {
      fgEpoch++;
      external = true;
      if (code === 'RECENT_ACTIVITY') lastRecentActivityAt = Date.now();
      setReason('external', code);
      return;
    }
    if (AUTH_ERROR_CODES.has(code)) {
      fgEpoch++;
      setReason('authorization', code);
      return;
    }
    if (code === 'GUARD_TIMEOUT') {
      fgEpoch++;
      reconcileRetryAt = Date.now() + 2000;
      if (guardTimeouts < 5) {
        emitLog('guard', code, { guardTimeouts, retryMs: 2000 });
        setReason('checking', code);
        return;
      }
    }
    fgEpoch++;
    setReason('blocked', code);
    checked = 0;
    totals = null;
  }

  async function housekeep() {
    if (fatalError) throw fatalError;
    if (stopped || busy) return;
    busy = true;
    try {
      paused = api.pause();
      const now = Date.now();
      const watermark = Math.max(s.nonce, checked, inspected);
      if (now < watermark) {
        const rollbackMs = watermark - now;
        if (rollbackMs <= CLOCK_ROLLBACK_GRACE_MS) {
          emitLog('clock', 'CLOCK_ROLLBACK_WAIT', { rollbackMs });
          if (clockWaitingReason === null) clockWaitingReason = reason;
          if (!s.stop && !external) setReason('checking', 'CLOCK_ROLLBACK_WAIT');
          return;
        }
        throw Error('CLOCK');
      }
      if (clockWaitingReason !== null) {
        const prevReason = clockWaitingReason;
        clockWaitingReason = null;
        if (reason === 'checking') setReason(prevReason, 'CLOCK_RECOVERED');
      }
      const needVerify = expiry - now < 120_000 || now - inspected >= VERIFY_REFRESH_MS;
      const needReconcile = !checked || !guardOk || reason === 'network' || reason === 'settlement' || now - checked >= 20000;
      const needRescue = Boolean(s.cycle?.intent.halt && proof && !proof.flat && s.cycle.rescues < 3 && now >= rescueRetryAt);
      if (((needVerify && now >= verifyRetryAt) || (needReconcile && now >= reconcileRetryAt) || needRescue) && t.budget?.waitFor(180)) {
        setReason('quota', 'LOW_BUDGET');
        return;
      }
      if (needVerify && now < verifyRetryAt) return;
      await verify();
      if (needReconcile) {
        if (now < reconcileRetryAt) return;
        const before = s.cycle;
        await runGuard();
        await reconcile();
        if (!checked || before !== s.cycle) return;
      }
      if (s.cycle?.intent.halt) {
        if (proof && !proof.flat && s.cycle.rescues < 3) await actRescue();
        return;
      }
      if (!stopped && !paused && !s.stop) {
        if (!walPreopened) { api.preopenWal?.(); walPreopened = true; }
        if ((!cachedMarkets || now - marketsAt >= MARKETS_REFRESH_MS) && !marketsPending && !t.budget?.waitFor(BG_BUDGET_RESERVE)) {
          void refreshMarkets().catch(() => {});
        }
        if (!atMaxLayers() && (!cachedFunds || now - fundsAt >= FUNDS_REFRESH_MS) && !fundsPending && !t.budget?.waitFor(BG_BUDGET_RESERVE)) {
          void refreshFunds().catch(() => {});
        }
        if ((!cachedContext || now - contextAt >= CONTEXT_REFRESH_MS) && !contextPending && !t.budget?.waitFor(BG_BUDGET_RESERVE)) {
          void refreshContext().catch(() => {});
        }
      }
    } catch (err) {
      classifyEngineError(err, false);
    } finally {
      busy = false;
    }
  }

  async function step(rawTick: LiveBookTick) {
    if (fatalError) throw fatalError;
    if (stopped || busy) return;
    busy = true;
    let entry = false;
    const submittedBefore = counts.submitted;
    try {
      const t0 = performance.now();
      paused = api.pause();
      const now = Date.now();
      // 阻塞、停新、冷却或核账期只要当前 WS 帧有效且不晚于本机时钟，即轻量刷新视图行情时间，防止误报「行情源时间暂无」。
      const tickValid = api.valid(rawTick);
      if (tickValid && rawTick.symbol === symbol && rawTick.observedAt <= now && rawTick.aAt <= now && rawTick.bAt <= now &&
          (!lastTick || rawTick.observedAt >= lastTick.observedAt)) {
        updateViewTick(enrichTick(rawTick, now));
      }
      const watermark = Math.max(s.nonce, checked, inspected);
      if (now < watermark) {
        const rollbackMs = watermark - now;
        if (rollbackMs <= CLOCK_ROLLBACK_GRACE_MS) {
          emitLog('clock', 'CLOCK_ROLLBACK_WAIT', { rollbackMs });
          if (clockWaitingReason === null) clockWaitingReason = reason;
          if (!s.stop && !external) setReason('checking', 'CLOCK_ROLLBACK_WAIT');
          return;
        }
        throw Error('CLOCK');
      }
      if (clockWaitingReason !== null) {
        const prevReason = clockWaitingReason;
        clockWaitingReason = null;
        if (reason === 'checking') setReason(prevReason, 'CLOCK_RECOVERED');
      }

      // 仅在缺失或超期时同步补齐认证与核账；常态下依赖后台保鲜缓存实现零 REST 热路径。
      if (expiry - now < 120_000 || now - inspected >= VERIFY_REFRESH_MS) {
        if (now < verifyRetryAt) return;
        if (t.budget?.waitFor(180)) { setReason('quota', 'LOW_BUDGET'); return; }
        await verify();
      }
      if (!checked || !guardOk || reason === 'network' || reason === 'settlement' || now - checked >= 20000) {
        if (now < reconcileRetryAt) return;
        if (t.budget?.waitFor(180)) { setReason('quota', 'LOW_BUDGET'); return; }
        const before = s.cycle;
        await runGuard();
        await reconcile();
        if (!checked || before !== s.cycle) return;
      }
      if (s.cycle?.intent.halt) {
        if (proof && !proof.flat && s.cycle.rescues < 3) await actRescue();
        return;
      }
      if (!paused && !s.stop && !walPreopened) {
        api.preopenWal?.();
        walPreopened = true;
      }

      if (!tickValid) return;
      const tick = enrichTick(rawTick, now);

      if (pending || (proof?.flat && s.cycle) || tick.observedAt <= lastFrame ||
          Math.min(tick.aAt, tick.bAt) <= s.nonce) {
        return;
      }
      lastFrame = tick.observedAt;

      const allowOpen = !external && !paused && !s.stop && !!totals && !s.cycle?.intent.halt;
      const equityUsd = cachedFunds ? Math.min(800, Number(cachedFunds.freeUsdc)) : cfg.equityUsd;
      const { decision, signal, bands } = decideCarryV2({
        estimator,
        tick,
        current: s.cycle,
        layersMeta: s.layersMeta,
        now,
        allowOpen,
        equityUsd,
        liqDistPct: cachedLiqDistPct,
        isIsolated: cachedIsolated,
      });
      lastDecision = decision;
      if (bands) lastBands = bands;

      if (!eligibleTick(tick, now, symbol)) {
        if (!external) reason = 'stale';
        return;
      }
      if (totals) {
        if (external) setReason('external');
        else if (decision.reason === 'circuit') setReason('circuit', 'CIRCUIT');
        else if (decision.reason === 'liqguard') setReason('liqguard', 'LIQGUARD');
        else if (decision.reason === 'holding_for_funding') setReason('holding_for_funding');
        else if (decision.reason === 'warming') setReason('warming');
        else if (decision.reason === 'cash_floor' || decision.reason === 'structural_gate') {
          counts.reached++;
          counts.cost++;
          setReason('cost');
        } else {
          setReason('ready');
        }
      }

      if (!signal) return;
      // 完整平仓进入空仓后等待 6s，确保新周期 inspect 的 s.at-3000 窗口绝不与上一轮平仓成交重叠。
      if (signal.kind === 'open' && !s.cycle && now - s.nonce < 6000) return;

      if (signal.kind === 'open') {
        entry = true;
        counts.reached++;
      }
      if (t.budget?.waitFor(400)) { reason = 'quota'; return; }

      const opening = signal.kind === 'open';
      if (!api.background) await runGuard();
      if (!cachesWarm(Date.now(), opening)) {
        const beforeCycle = s.cycle;
        await ensureCaches(opening);
        if (!checked || beforeCycle !== s.cycle || !cachedMarkets ||
            (opening && (external || !totals || paused || s.stop || !cachedFunds))) {
          if (entry && counts.submitted === submittedBefore) counts.moved++;
          reason = external ? 'external' : 'stale';
          return;
        }
      }

      // 优先零 REST 直接使用新鲜 WS 双腿盘口下单；仅在 WS 盘口尺寸异常时退回 snapshot。
      const nowOrder = Date.now();
      let booksPair: Pair<ReturnType<typeof tickToBooks>['xyz']>;
      if (eligibleTick(tick, nowOrder, symbol) && api.valid(rawTick) &&
          tick.aBid0Sz > 0 && tick.aAsk0Sz > 0 && tick.bBid0Sz > 0 && tick.bAsk0Sz > 0) {
        booksPair = tickToBooks(tick);
      } else {
        check(api.valid(rawTick), 'STALE_BOOK');
        const pair = await parallel(d => t.snapshot(d));
        check(freshPair(pair, Date.now(), 1050) && api.valid(rawTick), 'STALE_BOOK');
        booksPair = books(pair);
      }

      const orders = prepare(
        signal,
        s.cycle,
        booksPair,
        cachedMarkets!,
        Date.now(),
        cachedFunds,
        totals ? cash(totals) : 0n,
        cfg,
      );
      const tDecision = performance.now();
      await sendHot(orders, cachedMarkets!, signal, rawTick, t0, tDecision);
    } catch (err) {
      classifyEngineError(err, entry && counts.submitted === submittedBefore);
    } finally {
      busy = false;
    }
  }

  function startBackground() {
    if (bgTimer) return;
    bgTimer = setInterval(() => {
      if (fatalError || bgRunning || busy || pending) return;
      bgRunning = true;
      void backgroundTick().catch(err => {
        const code = err instanceof Error ? err.message : '';
        if (code === 'JOURNAL_FAILED' || code === 'SIGNER_FATAL') {
          triggerFatal(err instanceof Error ? err : Error(code));
        }
      }).finally(() => { bgRunning = false; });
    }, ACCOUNT_REFRESH_MS);
    bgTimer.unref();
  }

  function stopBackground() {
    if (bgTimer) {
      clearInterval(bgTimer);
      bgTimer = null;
    }
  }

  if (api.background) startBackground();

  function onGap(fullReset: boolean) {
    estimator.reset(fullReset);
    if (fullReset) {
      lastBands = null;
      lastSourceAt = null;
      lastSellXyz = null;
      lastBuyXyz = null;
      lastBook = null;
      peakSell = null;
      peakBuy = null;
    }
  }

  function view(overrideTick?: LiveBookTick | null) {
    if (overrideTick) updateViewTick(overrideTick);
    const at = Date.now(), c = s.cycle;
    const isPaused = api.pause();
    const snap = estimator.snapshot();
    const known = !pending && checked > 0 && at >= checked && at - checked <= 45_000;
    const effectiveReason = s.stop ?? (isPaused ? 'paused' : reason);
    const freshTick = lastTick !== null && lastSourceAt !== null && lastSourceAt > 0 && lastSourceAt <= at &&
      at - lastTick.observedAt <= 60_000 && lastSellXyz !== null && lastBuyXyz !== null &&
      Math.abs(lastSellXyz) <= 1000 && Math.abs(lastBuyXyz) <= 1000;
    const activeBands = c?.bands ?? lastBands;
    const state = reason === 'blocked' || reason === 'network' || reason === 'unknown' || external || c?.intent.halt ? 'attention'
      : reason === 'authorization' ? 'waiting'
      : !known ? 'checking' : s.stop || isPaused ? 'halted' : c ? 'holding'
      : reason === 'ready' && lastTick !== null && eligibleTick(lastTick, at, symbol) && activeBands ? 'watching' : 'waiting';

    const activeCarryBph = lastDecision ? lastDecision.carryBph : snap.carryBuyBph;
    const sinceAt = snap.firstAt !== null && snap.firstAt > 0 && snap.firstAt <= at ? snap.firstAt : null;
    const activeCbUntil = snap.cbUntil !== null && snap.cbUntil > at && snap.cbUntil <= at + 86_400_000 ? snap.cbUntil : null;
    const bounded = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, round4(v)));

    return {
      schema: 1 as const,
      at,
      symbol,
      state,
      reason: effectiveReason,
      checkedAt: checked && checked <= at ? checked : null,
      rolling: {
        policy: 'carry-v2' as const,
        samples: snap.samples,
        sourceAt: freshTick ? lastSourceAt : null,
        book: freshTick ? lastBook : null,
        sellXyz: freshTick ? lastSellXyz : null,
        buyXyz: freshTick ? lastBuyXyz : null,
        since: sinceAt,
        peakSell,
        peakBuy,
        reached: counts.reached,
        cost: counts.cost,
        moved: counts.moved,
        submitted: counts.submitted,
        fairBasisBp: snap.fairBasisBp !== null ? bounded(snap.fairBasisBp, -1000, 1000) : null,
        sigmaBp: bounded(snap.sigmaBp, 0, 1000),
        carryBph: bounded(activeCarryBph, -1000, 1000),
        minsToSettle: lastDecision ? bounded(lastDecision.minsToSettle, 0, 60) : null,
        settleCushionBp: lastDecision ? bounded(lastDecision.settleCushionBp, -100, 100) : 0,
        holdingForFunding: Boolean(lastDecision?.holdingForFunding),
        confirmCount: Math.min(1000, Math.max(0, snap.confirmCount)),
        cbUntil: activeCbUntil,
        liqDistPct: cachedLiqDistPct !== null ? bounded(cachedLiqDistPct, 0, 1000) : null,
        prepMs: prepStats(),
      },
      side: c?.side ?? null,
      layers: known && !c?.intent.halt ? (c ? levels(c).layers : 0) : null,
      bands: activeBands,
      cycles: s.cycles,
      xyzQty: known ? (c ? Number(proof!.net.xyz) / 1e8 : 0) : null,
      ioQty: known ? (c ? Number(proof!.net.io) / 1e8 : 0) : null,
      ...amounts(known ? totals : null),
      lastAction: s.action,
      lastAt: s.nonce && s.nonce <= at ? s.nonce : null,
    };
  }

  function stop() {
    stopped = true;
    stopBackground();
  }

  return { step, housekeep, refresh, backgroundTick, view, onGap, metrics, estimator, stop };
}
