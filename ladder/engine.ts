import { randomBytes } from 'node:crypto';
import { both, check, codeOf, coin, decimal, dexes, list, parallel, record, Trace, type Group } from '../live/common.ts';
import { books, freshPair, type Sample, type Transport } from '../live/network.ts';
import { inspect, receipts, type Proof } from '../live/reconcile.ts';
import { formatUnits, parseUnits, planExit, type Dex, type Market, type Pair, type Planned } from '../live/sizing.ts';
import { availability, markets, pairContext, positions, quiet, sameMarkets } from '../live/venue.ts';
import {
  CARRY_ALGO_VERSION, carryV2BookMetrics, carryV2Config, carryV2DynamicLimitBps, createCarryV2Estimator, type Bands,
} from '../src/reference-replay.ts';
import type { CarryV2Config, CarryV2Decision, LiveBookTick, PairContext } from '../src/reference-types.ts';
import { accountTotals, amounts, cash, settleDetailed, type DetailedSettlement, type Totals } from './accounting.ts';
import {
  computeUnrealizedUsd, decideCarryV2, eligibleTick, LADDER_CARRY_V2_CONFIG, levels,
  MAX_CYCLE_CAP_USD, MAX_LAYER_NOTIONAL, MAX_RESCUES, opposite, orderBuyFirst, planImbalanceRescue, prepare,
  reconcileLayersToHedgedQty, tickToBooks, type Signal,
} from './strategy.ts';
import { DEFAULT_CASH_STOP_UNITS, periodCash, type LayerMeta, type State, type WalEntry } from './store.ts';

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
  upgrading?: () => boolean;
  flatten?: () => boolean;
  valid: (tick: LiveBookTick) => boolean;
  hasNewerTick?: (tick: LiveBookTick) => boolean;
  config?: Partial<CarryV2Config>;
  cashStopUsd?: number;
  mtmSoftStopUsd?: number;
  mtmHardStopUsd?: number;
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
const RESCUE_BACKOFF_MS = [200, 500, 1000, 2000] as const;
const FLATTEN_BACKOFF_MS = [1000, 2000, 4000] as const;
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

// 按已对冲对齐的 layersMeta 计算精确双腿在仓名义额（1e16 定点，避免浮点 VWAP 直接 parseUnits）。
function layersMetaNotional(meta: readonly LayerMeta[]): Pair<bigint> {
  let xyz = 0n, io = 0n;
  for (const l of meta) {
    const q = parseUnits(l.qty);
    xyz += q * BigInt(Math.round(l.xyzEntryPx * 1e8));
    io += q * BigInt(Math.round(l.ioEntryPx * 1e8));
  }
  return { xyz, io };
}

// 从已核实成交明细计算精确成交 VWAP（避免 BigInt 截断与 Number 精度溢出）。
function fillVwapOf(rows: Proof['evidence']['orders'][number]['rows']) {
  let qtyUnits = 0n, valUnits = 0n;
  for (const f of rows) {
    const q = parseUnits(f.sz), p = parseUnits(f.px);
    qtyUnits += q;
    valUnits += q * p;
  }
  if (qtyUnits <= 0n) return null;
  const whole = valUnits / qtyUnits;
  const rem = valUnits % qtyUnits;
  return { qtyUnits, px: (Number(whole) + Number(rem) / Number(qtyUnits)) / 1e8 };
}

// 计算双腿净逆向价差滑点（bp，正值=真实价差恶化，底层平行跳价两腿正负自抵消为 0bp）。
function calcAdverseSlipBp(
  xyzBuy: boolean,
  xyzRefPx: number,
  ioRefPx: number,
  xyzFillPx: number,
  ioFillPx: number,
): number | null {
  if (!(xyzRefPx > 0 && ioRefPx > 0 && xyzFillPx > 0 && ioFillPx > 0)) return null;
  const xyzSlipBp = (xyzBuy ? (xyzFillPx - xyzRefPx) : (xyzRefPx - xyzFillPx)) / xyzRefPx * 10_000;
  const ioSlipBp = (!xyzBuy ? (ioFillPx - ioRefPx) : (ioRefPx - ioFillPx)) / ioRefPx * 10_000;
  const total = xyzSlipBp + ioSlipBp;
  return Number.isFinite(total) ? total : null;
}

// 用实际成交 VWAP 回填 layersMeta，消除发单前 BBO 参考价与真实成交价之间的滑点偏差；仅在首次 filled:false->true 跃迁时返回开仓净逆向滑点。
function reconcileLayersMetaFromProof(meta: LayerMeta[], orders: Proof['evidence']['orders']): { changed: boolean; adverseSlipBp: number | null } {
  let changed = false;
  let adverseSlipBp: number | null = null;
  for (const m of meta) {
    if (m.filled || !m.cloids) continue;
    const xyzOrd = orders.find(o => o.cloid === m.cloids!.xyz);
    const ioOrd = orders.find(o => o.cloid === m.cloids!.io);
    if (!xyzOrd?.rows.length || !ioOrd?.rows.length) continue;
    const xVwap = fillVwapOf(xyzOrd.rows);
    const iVwap = fillVwapOf(ioOrd.rows);
    if (!xVwap || !iVwap) continue;
    const slip = calcAdverseSlipBp(m.side === 'buyXyz', m.xyzEntryPx, m.ioEntryPx, xVwap.px, iVwap.px);
    if (slip !== null) adverseSlipBp = slip;
    const filledQty = xVwap.qtyUnits < iVwap.qtyUnits ? xVwap.qtyUnits : iVwap.qtyUnits;
    const firstFillTime = Math.min(
      ...xyzOrd.rows.map(f => f.time),
      ...ioOrd.rows.map(f => f.time),
    );
    m.entryAt = firstFillTime;
    if (m.fundingUsd === 0) {
      m.lastFundingHour = Math.floor(firstFillTime / HOUR) * HOUR;
    }
    m.xyzEntryPx = xVwap.px;
    m.ioEntryPx = iVwap.px;
    m.qty = formatUnits(filledQty);
    m.notionalUsd = (Number(filledQty) / 1e8) * Math.max(xVwap.px, iVwap.px);
    m.openEdgeBp = m.side === 'buyXyz'
      ? (iVwap.px / xVwap.px - 1) * 10_000
      : (xVwap.px / iVwap.px - 1) * 10_000;
    m.filled = true;
    changed = true;
  }
  return { changed, adverseSlipBp };
}

export function engine(s: State, api: Driver) {
  const { venue: t, user } = api;
  const symbol = api.symbol ?? 'NVDA';
  const cfg = carryV2Config({ ...LADDER_CARRY_V2_CONFIG, ...api.config });
  const cashStopUnits = api.cashStopUsd !== undefined && Number.isFinite(api.cashStopUsd) && api.cashStopUsd > 0
    ? -parseUnits(String(api.cashStopUsd))
    : DEFAULT_CASH_STOP_UNITS;
  const mtmSoftStopUsd = api.mtmSoftStopUsd ?? (cfg.equityUsd * 0.008);
  const mtmHardStopUsd = api.mtmHardStopUsd ?? (cfg.equityUsd * 0.015);
  const estimator = createCarryV2Estimator(symbol, cfg);

  // 重启且算法版本匹配 carry-v3.5、未超断流重置窗时优先恢复持久化 EWMA 快照；
  // 遇旧 carry-v2（240m 无权 EWMA）或超期快照绝不混入均值，仅承接水位与熔断状态冷预热 3m（停新核账期零写盘）。
  const savedEst = s.estimatorState;
  const initNow = Date.now();
  if (savedEst && savedEst.algoVersion === CARRY_ALGO_VERSION && savedEst.lastAt !== null &&
      initNow >= savedEst.lastAt && initNow - savedEst.lastAt <= cfg.resetGapMs) {
    estimator.importState({
      ...savedEst,
      lastFillAAt: Math.max(savedEst.lastFillAAt, s.lastFillBook?.xyz ?? 0),
      lastFillBAt: Math.max(savedEst.lastFillBAt, s.lastFillBook?.io ?? 0),
      cbUntil: s.circuit?.until ? s.circuit.until : savedEst.cbUntil,
      cbStage: Math.max(savedEst.cbStage, s.circuit?.level ?? 0),
    });
  } else if (savedEst || s.lastFillBook || s.circuit) {
    estimator.importState({
      algoVersion: CARRY_ALGO_VERSION,
      fairBasisBp: null,
      madBasisBp: 0,
      samples: 0,
      firstAt: null,
      lastAt: null,
      lastFillAAt: Math.max(savedEst?.lastFillAAt ?? 0, s.lastFillBook?.xyz ?? 0),
      lastFillBAt: Math.max(savedEst?.lastFillBAt ?? 0, s.lastFillBook?.io ?? 0),
      cbUntil: s.circuit?.until ? s.circuit.until : (savedEst?.cbUntil ?? null),
      cbStage: Math.max(savedEst?.cbStage ?? 0, s.circuit?.level ?? 0),
    });
  }

  let totals: Totals | null = null, proof: Proof | undefined, checked = 0, inspected = 0;
  let busy = false, lastFrame = 0, expiry = 0, pending = !!s.cycle, failures = 0;
  let inFlightSettlement = false;
  let lastStepBookAt = { xyz: 0, io: 0 };
  let reason = 'checking', paused = false, external = false, snapshotAt = 0;
  let walPreopened = false;
  let awaitingFillCheck = false;
  let pendingExitRef: { seq: number; xyzBuy: boolean; xyzRefPx: number; ioRefPx: number } | null = null;
  let fgEpoch = 0;
  let fatalError: Error | null = null;
  let reconcileRetryAt = 0, reconcileBackoffIdx = 0;
  let verifyRetryAt = 0, verifyBackoffIdx = 0;
  let rescueRetryAt = 0, rescueBackoffIdx = 0;
  let flattenRetryAt = 0, flattenBackoffIdx = 0;
  let flattenActiveLogged = false;
  let guardTimeouts = 0;
  let lastRecentActivityAt = 0;
  let clockWaitingReason: string | null = null;

  const isUpgrading = () => Boolean(api.upgrading?.());
  // 仅当无已在途发单/结算/同批单腿追平（!inFlightSettlement）时生效只读冻结态。
  // 启动期即使 pending=!!s.cycle 也处于冻结态（零写盘、零下单）；
  // 若 .upgrading 恰好在 POST /exchange 已发出后到达，inFlightSettlement 保证当前批次完成 ack 写盘、WAL 截断、reconcile 与单腿追平。
  const isUpgradeFrozen = () => isUpgrading() && !inFlightSettlement;
  const isFlatten = () => Boolean(api.flatten?.());
  const activeLayerCount = () => !s.cycle ? 0 : (s.layersMeta?.length ? s.layersMeta.length : levels(s.cycle).layers);
  const atMaxLayers = () => activeLayerCount() >= cfg.maxLayers;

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
    emitLog(`reason:${next}`, code, { from: prev, to: next, stop: s.stop ?? 'null', layers: activeLayerCount() }, changed ? 0 : 60_000);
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
  function scheduleFlattenBackoff() {
    const delayMs = FLATTEN_BACKOFF_MS[Math.min(flattenBackoffIdx, FLATTEN_BACKOFF_MS.length - 1)];
    flattenBackoffIdx = Math.min(flattenBackoffIdx + 1, FLATTEN_BACKOFF_MS.length);
    flattenRetryAt = Date.now() + delayMs;
    return delayMs;
  }
  function resetFlattenBackoff() {
    flattenRetryAt = 0;
    flattenBackoffIdx = 0;
  }

  // 后台保鲜内存缓存（热路径零 REST 查询）。
  let cachedMarkets: Pair<Market> | null = null, marketsAt = 0;
  let cachedFunds: Awaited<ReturnType<typeof availability>> | null = null, fundsAt = 0;
  let cachedGuardAt = 0, guardOk = false;
  let cachedContext: PairContext | null = null, contextAt = 0, lastContextError = false;
  let lastQuietAt = 0;
  let marketsPending: Promise<void> | null = null, marketsSeq = 0;
  let fundsPending: Promise<void> | null = null, fundsSeq = 0;
  let contextPending: Promise<void> | null = null, contextSeq = 0;
  let cachedSettlement: { key: string; settlement: DetailedSettlement } | null = null;
  let cachedLiqDistPct: number | null = null, cachedIsolated = false;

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
  if (s.cycle?.intent.groups.some(uncertain) && !s.stop) {
    setStop('uncertain', 'INIT_UNCERTAIN_GROUP');
    if (!isUpgrading()) save();
  }

  function save() {
    // 启动/空闲升级验证冻结期严格零写盘，确保 state.json 与切换前逐字节一致以便无损回滚。
    if (isUpgradeFrozen()) return;
    // 仅在非停新/非清仓写盘时顺带持久化 EWMA；停新核账期避免无谓覆盖。
    if (!api.pause() && !isFlatten()) {
      const snap = estimator.exportState();
      if (snap.samples > 0) s.estimatorState = snap;
    }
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
        lastContextError = false;
        if (!s.cycle) cachedIsolated = Boolean(ctx.aIsolated || ctx.bIsolated);
      } else {
        lastContextError = true;
      }
    })();
    contextPending = job;
    try { await job; } finally { if (contextPending === job) contextPending = null; }
  }

  function syncLayersFunding(settlement: DetailedSettlement): boolean {
    let changed = false;
    const applied = new Set<number>(s.appliedFundingHours ?? []);
    if (s.layersMeta?.length) {
      for (const [hourAt, { fundingUnits, hourPosQty }] of settlement.byHour) {
        if (applied.has(hourAt)) continue;
        if (hourPosQty > 0n) {
          for (const l of s.layersMeta) {
            // 仅按该整点前已入场且尚未计息的活跃层按真实持仓占比精确归层，绝不把已平层或整点后新开层混摊。
            if (l.entryAt < hourAt && l.lastFundingHour < hourAt) {
              const shareUnits = fundingUnits * parseUnits(l.qty) / hourPosQty;
              l.fundingUsd += Number(shareUnits) / 1e8;
              l.lastFundingHour = hourAt;
              changed = true;
            }
          }
        }
        applied.add(hourAt);
        changed = true;
      }
    } else {
      for (const hourAt of settlement.byHour.keys()) {
        if (!applied.has(hourAt)) { applied.add(hourAt); changed = true; }
      }
    }
    if (settlement.total !== cycleFundingTracked || changed) {
      cycleFundingTracked = settlement.total;
      s.cycleFundingUnits = formatUnits(settlement.total);
      s.appliedFundingHours = [...applied].sort((a, b) => a - b).slice(-256);
      return true;
    }
    return false;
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
      if (isUpgradeFrozen()) {
        // 升级冻结态持仓核账：只在深拷贝 intent 上做只读核账，绝不改写内存 state 或写盘 state.json。
        const clonedIntent = structuredClone(cycle.intent);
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
        try { p = await inspect(clonedIntent, venue, user, new Trace()); }
        catch (err) {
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
        snapshotAt = Math.min(p.current.xyz.time, p.current.io.time);
        const isoLegs = dexes.filter(d => p.current[d].leverageType === 'isolated');
        cachedIsolated = isoLegs.length > 0 || Boolean(cachedContext?.aIsolated || cachedContext?.bIsolated);
        const dists = isoLegs
          .map(d => p.current[d].liqDistPct)
          .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
        cachedLiqDistPct = dists.length ? Math.min(...dists) : null;
        if (!p.proven) {
          scheduleReconcileBackoff();
          setReason('unknown', p.issue ?? 'RECONCILE_UNPROVEN');
          return;
        }
        pending = false;
        awaitingFillCheck = false;
        proof = p;
        const settleNow = Date.now();
        const settlement = await settleDetailed(t.info, user, p, settleNow, symbol).catch(() => null);
        if (settlement !== null && (!p.flat || p.accounting)) {
          totals = accountTotals(s.total, p, settlement.total);
        }
        if (!totals) scheduleReconcileBackoff();
        else resetReconcileBackoff();
        checked = Date.now();
        const mismatch = p.hardConflict || dexes.some(d => clonedIntent.conflicts[d]) || p.net.xyz !== -p.net.io || p.flat;
        setReason(external ? 'external' : mismatch ? 'unknown' : totals ? 'ready' : 'settlement',
          mismatch ? 'UPGRADE_RECONCILE_MISMATCH' : totals ? undefined : 'SETTLEMENT_PENDING');
        return;
      }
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
      const items = activeGroups.flatMap(g => g.orders.map((o, i) => ({ o, g, ack: g.ack?.[i] })));
      // 明确拒绝可能没有订单号。按每张单证明缺失的都是零成交拒单，进入可恢复即时追平态（仅耗尽 MAX_RESCUES 才永久锁 partial）。
      const onlyRejectedMissing = !p.proven && !p.allTerminal && p.net.xyz !== -p.net.io && !p.active.size && !p.inconsistentPush &&
        snapshotAt >= last.nonce && dexes.every(d => !p.unsafe[d] && (p.net[d] === 0n || p.toReduce.includes(d))) &&
        p.evidence.orders.every((o, i) => o.status?.terminal || o.provenZeroRejected ||
          (!o.status && !o.rows.length && items[i].ack?.state === 'rejected'));
      if (!p.proven) {
        if (onlyRejectedMissing) {
          intent.halt = true;
          pending = false;
          awaitingFillCheck = false;
          proof = p;
          if (cycle.rescues >= MAX_RESCUES) {
            setStop('partial', 'SINGLE_LEG_RESCUE_EXHAUSTED');
            estimator.recordReject(Date.now(), 'singleLeg');
            syncCircuitState();
          }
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
      if (p.fills > 0) {
        const maxFillTime = p.evidence.orders.flatMap(o => o.rows).reduce((m, f) => Math.max(m, f.time), 0);
        if (maxFillTime > 0) {
          const clampedFillTime = Math.min(Date.now(), maxFillTime);
          s.lastFilledAt = Math.max(s.lastFilledAt ?? 0, clampedFillTime);
        }
      }
      const lastSlice = p.evidence.orders.slice(-last.orders.length);
      let missedLast = false;
      const lastIsZero = !intent.halt && lastSlice.length > 0 &&
        lastSlice.every(o => (o.provenZeroRejected || o.status?.qty === 0n) && o.rows.length === 0);
      // 仅当存在在先有效批次（activeGroups.length > 1）时弹出零成交尾批；首单双拒（length===1 && p.flat）禁止中间弹出/写盘空 groups，直接走下方原子清空 s.cycle！
      if (lastIsZero && activeGroups.length > 1) {
        missedLast = true;
        const missed = intent.groups.pop();
        cycle.lastMiss = missed;
        if (missed?.kind === 'entry' && s.layersMeta && s.layersMeta.length > 0 && !s.layersMeta[s.layersMeta.length - 1].filled) {
          s.layersMeta.pop();
        }
        save();
      }
      const openReconcile = s.layersMeta?.length
        ? reconcileLayersMetaFromProof(s.layersMeta, p.evidence.orders)
        : { changed: false, adverseSlipBp: null };
      const exitRef = pendingExitRef && last.seq === pendingExitRef.seq ? pendingExitRef : null;
      if (exitRef) pendingExitRef = null;
      const postGroups = intent.groups.filter(g => g.kind !== 'cancel' && !g.notSent);
      const resolvedSet = new Set(intent.resolvedPartialSeqs ?? []);
      const unresolvedPartialSeqs: number[] = [];
      const partial = p.evidence.orders.some((o, i) => {
        const { o: item, g } = items[i];
        if (resolvedSet.has(g.seq)) return false;
        if (cycle.lastMiss?.orders.some(x => x.cloid === item.cloid)) return false;
        if (o.provenZeroRejected) return false;
        const qtyMismatch = o.status?.qty !== parseUnits(item.size);
        // 仅买腿开仓校验实际成交额 <= 12 USDC；卖腿获得有利价格改善（fill.px >= lim）绝不误判为 partial！
        const buyOverCap = item.buy && !item.reduceOnly &&
          o.rows.reduce((v, f) => v + parseUnits(f.sz) * parseUnits(f.px), 0n) > MAX_LAYER_NOTIONAL;
        if (qtyMismatch || buyOverCap) {
          if (!unresolvedPartialSeqs.includes(g.seq)) unresolvedPartialSeqs.push(g.seq);
          return true;
        }
        return false;
      });
      const isBalanced = p.net.xyz === -p.net.io;
      const hedgedUnits = isBalanced ? (p.net.xyz < 0n ? -p.net.xyz : p.net.xyz) : 0n;
      const alignedMeta = isBalanced && s.layersMeta?.length
        ? (hedgedUnits > 0n ? reconcileLayersToHedgedQty(s.layersMeta, hedgedUnits) : [])
        : null;
      const activeCount = alignedMeta !== null ? alignedMeta.length : activeLayerCount();
      const activeNotional = alignedMeta !== null
        ? layersMetaNotional(alignedMeta)
        : activeLifoNotional(postGroups, p.evidence.orders);
      // 卖腿有利价格改善可能令实盘成交额略高出 36 USDC，给 +5% 宽容避免误杀正常盈利持仓。
      const capLimitWithImprove = MAX_CYCLE_CAP_UNITS * 105n / 100n;
      const activeOverCap = activeCount > cfg.maxLayers
        || activeNotional.xyz > capLimitWithImprove
        || activeNotional.io > capLimitWithImprove;

      const lastGroupFilled = !missedLast && lastSlice.length > 0 && lastSlice.every(o => o.status && o.status.qty > 0n);
      const wasHalted = intent.halt;

      if (p.fills && (!isBalanced || activeOverCap)) {
        intent.halt = true;
        if (cycle.rescues >= MAX_RESCUES) {
          setStop('partial', activeOverCap ? 'OVER_CAP' : 'RESCUE_EXHAUSTED');
          estimator.recordReject(Date.now(), 'singleLeg');
          syncCircuitState();
        }
        save();
      } else if (p.fills && isBalanced && (partial || wasHalted)) {
        // 单腿/部分成交恢复平衡（归零或恢复平衡底层）：同步裁剪 layersMeta 满足 sum(qty)===hedged、记入 resolvedPartialSeqs 防循环复触、计入熔断器并自动恢复！
        const seqsToResolve = new Set<number>(intent.resolvedPartialSeqs ?? []);
        for (const seq of unresolvedPartialSeqs) seqsToResolve.add(seq);
        for (const g of postGroups) {
          if (wasHalted || g.seq === last.seq) seqsToResolve.add(g.seq);
        }
        intent.resolvedPartialSeqs = [...seqsToResolve];
        if (alignedMeta !== null) s.layersMeta = alignedMeta;
        intent.halt = false;
        cycle.rescues = 0;
        if (awaitingFillCheck || wasHalted || partial) {
          estimator.recordReject(Date.now(), 'singleLeg');
          syncCircuitState();
        }
        save();
      } else {
        if (alignedMeta !== null) s.layersMeta = alignedMeta;
        if (awaitingFillCheck && p.fills && lastGroupFilled && !wasHalted) {
          // 仅对常规干净双腿成交计算净逆向价差滑点并先经 recordFillSlippage 护栏；未触发熔断时再调 recordCleanFill（绝不对追平/部分成交计入）。
          let fillAdverseSlipBp: number | null = null;
          if (last.kind === 'entry') {
            fillAdverseSlipBp = openReconcile.adverseSlipBp;
          } else if (last.kind === 'exit' && exitRef) {
            const xEv = lastSlice.find(o => o.dex === 'xyz');
            const iEv = lastSlice.find(o => o.dex === 'io');
            const xVwap = xEv?.rows.length ? fillVwapOf(xEv.rows) : null;
            const iVwap = iEv?.rows.length ? fillVwapOf(iEv.rows) : null;
            if (xVwap && iVwap) {
              fillAdverseSlipBp = calcAdverseSlipBp(exitRef.xyzBuy, exitRef.xyzRefPx, exitRef.ioRefPx, xVwap.px, iVwap.px);
            }
          }
          const slipTripped = fillAdverseSlipBp !== null
            ? estimator.recordFillSlippage(Date.now(), fillAdverseSlipBp)
            : false;
          if (slipTripped) {
            syncCircuitState();
            emitLog('circuit', 'ADVERSE_SLIPPAGE_CIRCUIT', { adverseSlipBp: round4(fillAdverseSlipBp!) }, 0);
          } else {
            // 仅当本次发单真正产生干净双腿成交且未触发滑点熔断时清零熔断退避等级，防止持仓期 oracleRejected 或滑点熔断当笔误清 cbStage。
            estimator.recordCleanFill();
            syncCircuitState();
          }
        }
      }
      awaitingFillCheck = false;
      proof = p;
      const settleNow = Date.now();
      const fillsSig = p.evidence.orders
        .flatMap(o => o.rows)
        .map(f => `${f.coin}/${f.oid}/${f.tid}`)
        .join(',');
      const settleKey = `${intent.at}:${Math.floor(settleNow / HOUR)}:${p.fills}:${fillsSig}`;
      let settlement: DetailedSettlement | null;
      if (!p.flat && cachedSettlement?.key === settleKey) {
        settlement = cachedSettlement.settlement;
      } else {
        settlement = await settleDetailed(t.info, user, p, settleNow, symbol).catch(() => null);
        cachedSettlement = !p.flat && settlement !== null ? { key: settleKey, settlement } : null;
      }
      if (settlement !== null && (!p.flat || p.accounting)) {
        if (!p.flat) syncLayersFunding(settlement);
        totals = accountTotals(s.total, p, settlement.total);
        if (periodCash(s, totals) <= cashStopUnits && s.stop !== 'partial') setStop('loss', 'CASH_STOP_LINE');
        if (p.flat) {
          if (p.fills && !wasHalted && !partial) s.cycles++;
          s.total = totals;
          s.cycle = null;
          s.layersMeta = [];
          s.appliedFundingHours = [];
          cachedSettlement = null;
          cycleFundingTracked = 0n;
          s.cycleFundingUnits = '0';
          // 只有 100% 证明订单终态闭环、双腿归零、资金费与损益核账完成、无 halt/冲突且高于当期停开线时，才自动自愈 uncertain。
          if (s.stop === 'uncertain' && p.proven && !wasHalted && !intent.halt && periodCash(s, totals) > cashStopUnits && !dexes.some(d => intent.conflicts[d])) {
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
    const upgrading = isUpgrading();
    const flattening = isFlatten();
    if (!upgrading && !paused && !flattening && !s.stop && !walPreopened) {
      api.preopenWal?.();
      walPreopened = true;
    }
    const quietState: { outcome: 'ok' | 'recent' | 'error' | 'skipped' } = { outcome: 'skipped' };
    const jobs: Promise<unknown>[] = [];
    if (!upgrading && !((paused || flattening) && !s.cycle)) {
      if ((!cachedMarkets || now - marketsAt >= MARKETS_REFRESH_MS) && !marketsPending && !t.budget?.waitFor(BG_BUDGET_RESERVE)) {
        jobs.push(refreshMarkets(false).catch(() => {}));
      }
      if ((!cachedContext || now - contextAt >= CONTEXT_REFRESH_MS) && !contextPending && !t.budget?.waitFor(BG_BUDGET_RESERVE)) {
        jobs.push(refreshContext(false).catch(() => {}));
      }
      if (!paused && !flattening && !s.stop) {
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
        // 持仓态常规核账：在锁外深拷贝 intent 并行完成只读 inspect + settleDetailed，短持 busy 临界区核验 fgEpoch/nonce/cycle 后原子合入（防 500ms 丢帧与原地改写竞态）。
        const startCycle = s.cycle;
        if (!startCycle || stopped || busy || pending) return;
        if (startCycle.intent.halt || isUpgrading()) {
          busy = true;
          try {
            if (!stopped && !pending && s.cycle === startCycle) await reconcile();
          } catch (err) {
            const code = codeOf(err);
            if (code === 'JOURNAL_FAILED' || code === 'SIGNER_FATAL') {
              triggerFatal(err instanceof Error ? err : Error(code));
            }
            throw err;
          } finally {
            busy = false;
          }
          return;
        }
        const clonedIntent = structuredClone(startCycle.intent);
        let bgExternal = false;
        const bgVenue = {
          ...t,
          info: async (q: Record<string, unknown>) => {
            const data = await t.info(q);
            if (q.type === 'clearinghouseState') {
              for (const item of list(record(data).assetPositions)) {
                const pos = record(record(item).position);
                if (pos.coin !== coin(q.dex as Dex, symbol) && parseUnits(decimal(pos.szi)) !== 0n) bgExternal = true;
              }
            }
            if (q.type === 'frontendOpenOrders' && list(data).length) bgExternal = true;
            return data;
          },
        };
        let bgProof: Proof;
        try {
          bgProof = await inspect(clonedIntent, bgVenue, user, new Trace());
        } catch (err) {
          const code = codeOf(err);
          if (!stopped && !fatalError && !busy && !pending && s.cycle === startCycle && s.nonce === startNonce && fgEpoch === startEpoch) {
            if (code === 'INFO_UNAVAILABLE' || code === 'POSITION_UNAVAILABLE' || code === 'OLD_POSITION') {
              scheduleReconcileBackoff();
              setReason('network', code);
            }
          }
          return;
        }
        // 若检测到未证明、已归零、失衡或冲突，交给完整加锁 reconcile() 单一状态机处理，绝不复制复杂分支。
        const bgSteady = bgProof.proven && !bgProof.flat && bgProof.net.xyz === -bgProof.net.io && !bgProof.hardConflict &&
          !dexes.some(d => clonedIntent.conflicts[d]);
        if (!bgSteady) {
          if (stopped || busy || pending || s.cycle !== startCycle || s.nonce !== startNonce || fgEpoch !== startEpoch) return;
          busy = true;
          try {
            if (!stopped && !pending && s.cycle === startCycle && s.nonce === startNonce && fgEpoch === startEpoch) await reconcile();
          } catch (err) {
            const code = codeOf(err);
            if (code === 'JOURNAL_FAILED' || code === 'SIGNER_FATAL') {
              triggerFatal(err instanceof Error ? err : Error(code));
            }
            throw err;
          } finally {
            busy = false;
          }
          return;
        }
        const bgSettleNow = Date.now();
        const bgFillsSig = bgProof.evidence.orders.flatMap(o => o.rows).map(f => `${f.coin}/${f.oid}/${f.tid}`).join(',');
        const bgSettleKey = `${clonedIntent.at}:${Math.floor(bgSettleNow / HOUR)}:${bgProof.fills}:${bgFillsSig}`;
        let bgSettlement: DetailedSettlement | null;
        if (cachedSettlement?.key === bgSettleKey) {
          bgSettlement = cachedSettlement.settlement;
        } else {
          bgSettlement = await settleDetailed(t.info, user, bgProof, bgSettleNow, symbol).catch(() => null);
        }
        // 短持 busy 临界区复核无并发前台发单后再提交。
        if (stopped || fatalError || busy || pending) return;
        busy = true;
        try {
          const commitNow = Date.now();
          if (stopped || fatalError || pending || isUpgrading() || s.cycle !== startCycle || s.nonce !== startNonce ||
              fgEpoch !== startEpoch || !guardOk || expiry <= commitNow + 120_000 ||
              commitNow < Math.max(s.nonce, checked, inspected)) {
            return;
          }
          startCycle.intent.observed = clonedIntent.observed;
          startCycle.intent.conflicts = clonedIntent.conflicts;
          if (clonedIntent.terminalOrders) startCycle.intent.terminalOrders = clonedIntent.terminalOrders;
          external = bgExternal;
          snapshotAt = Math.min(bgProof.current.xyz.time, bgProof.current.io.time);
          const isoLegs = dexes.filter(d => bgProof.current[d].leverageType === 'isolated');
          cachedIsolated = isoLegs.length > 0 || Boolean(cachedContext?.aIsolated || cachedContext?.bIsolated);
          const dists = isoLegs
            .map(d => bgProof.current[d].liqDistPct)
            .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
          cachedLiqDistPct = dists.length ? Math.min(...dists) : null;
          proof = bgProof;
          if (bgSettlement !== null) {
            cachedSettlement = { key: bgSettleKey, settlement: bgSettlement };
            syncLayersFunding(bgSettlement);
            totals = accountTotals(s.total, bgProof, bgSettlement.total);
            if (periodCash(s, totals) <= cashStopUnits && s.stop !== 'partial') setStop('loss', 'CASH_STOP_LINE');
            resetReconcileBackoff();
          } else {
            totals = null;
            scheduleReconcileBackoff();
          }
          checked = commitNow;
          setReason(external ? 'external' : totals ? 'ready' : 'settlement', totals ? undefined : 'SETTLEMENT_PENDING');
          save();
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
      if (isUpgrading()) return;
      if ((paused || isFlatten()) && !s.cycle) return;
      if (!paused && !isFlatten() && !s.stop && !walPreopened) {
        api.preopenWal?.();
        walPreopened = true;
      }
      const jobs: Promise<unknown>[] = [
        refreshMarkets(force).catch(() => {}),
        refreshContext(force).catch(() => {}),
      ];
      if (!paused && !isFlatten() && !s.stop) {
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

  function cachesWarm(now: number, opening: boolean, needsContext = false) {
    if (!cachedMarkets || now - marketsAt > MARKETS_STALE_MS) return false;
    if (s.cycle && !sameMarkets(s.cycle.intent.markets, cachedMarkets)) return false;
    if (!checked || now - checked > ACCOUNT_STALE_MS) return false;
    if (!snapshotAt || now - snapshotAt > ACCOUNT_STALE_MS || snapshotAt > now + 500) return false;
    if (!guardOk || now - cachedGuardAt > ACCOUNT_STALE_MS) return false;
    if (expiry <= now + 60_000) return false;
    if (opening && (!cachedFunds || now - fundsAt > FUNDS_STALE_MS)) return false;
    if (opening && needsContext && (!cachedContext || now - contextAt > CONTEXT_STALE_MS)) return false;
    return true;
  }

  async function ensureCaches(opening: boolean, needsContext = false) {
    const now = Date.now();
    await verify();
    if (!guardOk || now - cachedGuardAt > ACCOUNT_STALE_MS) await runGuard();
    const tasks: Promise<unknown>[] = [];
    if (!cachedMarkets || now - marketsAt > MARKETS_STALE_MS) tasks.push(refreshMarkets(true));
    if (opening && (!cachedFunds || now - fundsAt > FUNDS_STALE_MS)) tasks.push(refreshFunds(true));
    if (opening && needsContext && (!cachedContext || now - contextAt > CONTEXT_STALE_MS)) {
      tasks.push(refreshContext(true).catch(() => {}));
    }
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

  async function dispatchBatch(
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
    check(nonce > s.nonce && (opening ? !s.stop && totals && periodCash(s, totals) > cashStopUnits : !!s.cycle), 'BLOCKED');

    const payload = await api.sign(g);
    const tSign = performance.now();

    const isRescueDispatch = !signal && Boolean(s.cycle?.intent.halt) && inFlightSettlement;
    const now = Date.now();
    const stillFresh = !stopped && (isRescueDispatch || !isUpgrading()) && now >= nonce && now - nonce < 1000 &&
      checked > 0 && now - checked <= ACCOUNT_STALE_MS &&
      expiry > now + 60_000 &&
      snapshotAt > 0 && now - snapshotAt <= ACCOUNT_STALE_MS && snapshotAt <= now + 500 &&
      guardOk && now - cachedGuardAt <= ACCOUNT_STALE_MS &&
      (!tick || (eligibleTick(tick, now, symbol) && api.valid(tick))) &&
      (!opening || (!external && !api.pause() && !isFlatten()));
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
        cloids: { xyz: xyzOrd.cloid, io: ioOrd.cloid },
        filled: false,
      };
      s.layersMeta ??= [];
      s.layersMeta.push(layerMeta);
      pendingExitRef = null;
    } else if (!opening && signal) {
      const xyzOrd = g.orders.find(o => o.dex === 'xyz');
      const ioOrd = g.orders.find(o => o.dex === 'io');
      if (xyzOrd && ioOrd) {
        const xyzRefPx = tick ? (xyzOrd.buy ? tick.aAsk0 : tick.aBid0) : Number(xyzOrd.price);
        const ioRefPx = tick ? (ioOrd.buy ? tick.bAsk0 : tick.bBid0) : Number(ioOrd.price);
        pendingExitRef = { seq: g.seq, xyzBuy: xyzOrd.buy, xyzRefPx, ioRefPx };
      } else {
        pendingExitRef = null;
      }
    } else {
      pendingExitRef = null;
    }

    if (tick) {
      s.lastFillBook = {
        xyz: Math.max(s.lastFillBook?.xyz ?? 0, tick.aAt),
        io: Math.max(s.lastFillBook?.io ?? 0, tick.bAt),
      };
      estimator.markOrderBook(tick.aAt, tick.bAt);
    }

    // 写 WAL / POST /exchange 开始后进入在途收敛保护：即使期间出现 .upgrading 也必须完成 ack 写盘、reconcile 与单腿追平。
    const prevInFlight = inFlightSettlement;
    inFlightSettlement = true;
    try {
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
      if (!stopped && !paused && !isUpgrading() && !s.stop) void refreshFunds(true).catch(() => {});
    } finally {
      inFlightSettlement = prevInFlight;
    }
  }

  // 单次非递归追平执行：优先 <1000ms WS 盘口（零 REST），次选 REST snapshot，最终降级 fromEntryFill 兜底。
  async function actRescueOnce(latestTick?: LiveBookTick | null): Promise<boolean> {
    const c = s.cycle;
    if (!c?.intent.halt || !proof || proof.flat || c.rescues >= MAX_RESCUES) return false;
    if (Date.now() < rescueRetryAt) return false;
    try {
      await ensureCaches(false);
      if (!checked || c !== s.cycle || !proof || proof.flat || !cachedMarkets) return false;
      const nowPre = Date.now();
      let rescueBooks: Partial<Pair<ReturnType<typeof tickToBooks>['xyz']>> = {};
      if (latestTick && eligibleTick(latestTick, nowPre, symbol) && api.valid(latestTick) &&
          nowPre - Math.min(latestTick.aAt, latestTick.bAt) <= 1_000) {
        rescueBooks = tickToBooks(latestTick);
      } else {
        const fetched = await Promise.all(proof.toReduce.map(async d => {
          try { return [d, (await t.snapshot(d)).data] as const; }
          catch { return [d, undefined] as const; }
        }));
        for (const [d, b] of fetched) if (b) rescueBooks[d] = b;
      }
      const now = Date.now();
      if (now <= s.nonce) {
        const retryMs = scheduleRescueBackoff();
        setReason('stale', 'RESCUE_NONCE_WAIT');
        emitLog('rescue', 'RESCUE_NONCE_WAIT', { retryMs, rescues: c.rescues });
        return false;
      }
      const topLayerQty = s.layersMeta?.length ? parseUnits(s.layersMeta[s.layersMeta.length - 1].qty) : 0n;
      const orders = planImbalanceRescue({
        net: proof.net,
        markets: cachedMarkets,
        books: rescueBooks,
        anchors: proof.anchors,
        now,
        attempt: c.rescues,
        topLayerQty,
        allowedDexes: proof.toReduce,
      });
      const t0 = performance.now();
      await dispatchBatch(orders, cachedMarkets, null, null, t0, t0);
      if (!s.cycle || !s.cycle.intent.halt || proof?.flat) {
        rescueRetryAt = 0;
        rescueBackoffIdx = 0;
        return false;
      }
      scheduleRescueBackoff();
      return false;
    } catch (err) {
      const code = codeOf(err);
      if (code === 'JOURNAL_FAILED' || code === 'SIGNER_FATAL') throw err;
      if (STALE_ERROR_CODES.has(code)) {
        const retryMs = scheduleRescueBackoff();
        setReason('stale', code);
        emitLog('rescue', code, { retryMs, rescues: c.rescues });
        return false;
      }
      if (NETWORK_ERROR_CODES.has(code)) {
        const retryMs = scheduleRescueBackoff();
        setReason('network', code);
        emitLog('rescue', code, { retryMs, rescues: c.rescues });
        return false;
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
      if (isFlatten()) scheduleFlattenBackoff();
      setReason('stale', code);
      return;
    }
    if (LIMIT_ERROR_CODES.has(code)) {
      if (isFlatten()) scheduleFlattenBackoff();
      setReason('limit', code);
      return;
    }
    if (NETWORK_ERROR_CODES.has(code)) {
      fgEpoch++;
      scheduleReconcileBackoff();
      if (isFlatten()) scheduleFlattenBackoff();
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
      const needRescue = Boolean(s.cycle?.intent.halt && proof && !proof.flat && s.cycle.rescues < MAX_RESCUES && now >= rescueRetryAt);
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
      if (isUpgradeFrozen()) return;
      if (s.cycle?.intent.halt) {
        while (!stopped && s.cycle?.intent.halt && proof && !proof.flat && !proof.hardConflict && s.cycle.rescues < MAX_RESCUES) {
          if (!(await actRescueOnce(lastTick))) break;
        }
        return;
      }
      const flattening = isFlatten();
      if (!stopped && ((!paused && !flattening && !s.stop) || (s.cycle && s.stop !== 'uncertain' && s.stop !== 'partial'))) {
        if (!paused && !flattening && !s.stop && !walPreopened) { api.preopenWal?.(); walPreopened = true; }
        if ((!cachedMarkets || now - marketsAt >= MARKETS_REFRESH_MS) && !marketsPending && !t.budget?.waitFor(BG_BUDGET_RESERVE)) {
          void refreshMarkets().catch(() => {});
        }
        if (!paused && !flattening && !s.stop && !atMaxLayers() && (!cachedFunds || now - fundsAt >= FUNDS_REFRESH_MS) && !fundsPending && !t.budget?.waitFor(BG_BUDGET_RESERVE)) {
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
      if (isUpgradeFrozen()) return;
      if (s.cycle?.intent.halt) {
        while (!stopped && s.cycle?.intent.halt && proof && !proof.flat && !proof.hardConflict && s.cycle.rescues < MAX_RESCUES) {
          if (!(await actRescueOnce(rawTick))) break;
        }
        return;
      }
      const flattening = isFlatten();
      if (!paused && !flattening && !s.stop && !walPreopened) {
        api.preopenWal?.();
        walPreopened = true;
      }
      if (!flattening) {
        flattenActiveLogged = false;
        resetFlattenBackoff();
      } else if (!flattenActiveLogged) {
        flattenActiveLogged = true;
        emitLog('flatten', 'FLATTEN_ACTIVE', { hasCycle: Boolean(s.cycle), layers: activeLayerCount(), stop: s.stop ?? 'null' }, 0);
      }

      if (!tickValid) return;
      const tick = enrichTick(rawTick, now);

      if (pending || (proof?.flat && s.cycle) ||
          tick.observedAt < lastFrame ||
          (tick.observedAt === lastFrame && tick.aAt <= lastStepBookAt.xyz && tick.bAt <= lastStepBookAt.io) ||
          Math.min(tick.aAt, tick.bAt) <= s.nonce) {
        return;
      }
      lastFrame = tick.observedAt;
      lastStepBookAt = { xyz: Math.max(lastStepBookAt.xyz, tick.aAt), io: Math.max(lastStepBookAt.io, tick.bAt) };

      let allowOpen = !external && !paused && !flattening && !s.stop && !!totals && !s.cycle?.intent.halt;
      let mtmHardTriggered = false;
      if (s.cycle && s.layersMeta?.length && !s.cycle.intent.halt && eligibleTick(tick, now, symbol)) {
        const unrealizedUsd = computeUnrealizedUsd(s.layersMeta, tick);
        const pCashUsd = totals ? Number(periodCash(s, totals)) / 1e8 : 0;
        if (unrealizedUsd <= -mtmHardStopUsd) {
          mtmHardTriggered = true;
          allowOpen = false;
        } else if (pCashUsd + unrealizedUsd <= -mtmSoftStopUsd) {
          allowOpen = false;
        }
      }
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
        if (flattening && s.cycle) emitLog('flatten', 'FLATTEN_WAIT_BOOK', { layers: activeLayerCount() });
        return;
      }
      if (totals) {
        if (external) setReason('external');
        else if (decision.reason === 'circuit') setReason('circuit', 'CIRCUIT');
        else if (decision.reason === 'liqguard') setReason('liqguard', 'LIQGUARD');
        else if (decision.reason === 'holding_for_funding') setReason('holding_for_funding');
        else if (decision.reason === 'warming') setReason('warming');
        else if (decision.reason === 'margin_cap') setReason(s.cycle ? 'ready' : 'limit', 'MARGIN_CAP');
        else if (decision.reason === 'cash_floor' || decision.reason === 'structural_gate') {
          counts.reached++;
          counts.cost++;
          setReason('cost');
        } else {
          setReason('ready');
        }
      }

      let activeSignal: Signal | null = null;
      if (flattening) {
        if (!s.cycle) return;
        if (s.stop === 'uncertain' || s.stop === 'partial') {
          emitLog('flatten', 'FLATTEN_BLOCKED_STOP', { stop: s.stop, layers: activeLayerCount() });
          return;
        }
        if (s.cycle.intent.groups.some(uncertain)) {
          emitLog('flatten', 'FLATTEN_BLOCKED_UNCERTAIN', { groups: s.cycle.intent.groups.length });
          return;
        }
        if (!proof?.proven || proof.hardConflict || proof.flat || proof.net.xyz !== -proof.net.io || s.cycle.intent.halt) {
          emitLog('flatten', 'FLATTEN_BLOCKED_UNPROVEN', {
            proven: Boolean(proof?.proven),
            hardConflict: Boolean(proof?.hardConflict),
            halt: Boolean(s.cycle.intent.halt),
          });
          return;
        }
        if (tick.aAt <= (s.lastFillBook?.xyz ?? 0) || tick.bAt <= (s.lastFillBook?.io ?? 0)) return;
        if (now < flattenRetryAt) return;
        activeSignal = {
          kind: 'close',
          side: opposite(s.cycle.side),
          level: Math.max(0, activeLayerCount() - 1),
          threshold: 0,
          bands: bands ?? s.cycle.bands,
          decision,
          urgent: true,
          flatten: true,
        };
      } else {
        activeSignal = mtmHardTriggered && s.cycle && signal?.kind !== 'close'
          ? {
              kind: 'close',
              side: opposite(s.cycle.side),
              level: Math.max(0, activeLayerCount() - 1),
              threshold: 0,
              bands: bands ?? s.cycle.bands,
              decision,
              urgent: true,
            }
          : signal;
      }

      if (!activeSignal) return;
      if (activeSignal.kind === 'open' && flattening) return;
      if (activeSignal.kind === 'close' && (decision.reason === 'mtm_stop' || decision.reason === 'time_stop')) {
        emitLog('stop', decision.reason === 'mtm_stop' ? 'MTM_STOP' : 'TIME_STOP', {
          edgeNetBp: decision.edgeNetBp !== null ? round4(decision.edgeNetBp) : null,
          layers: activeLayerCount(),
        }, 0);
      }
      // 真实成交归零后保留 >=6s 防串单与余额释放窗口；首单零成交（未更新 lastFilledAt）不再盲锁。
      const flatCooldownMs = Math.max(cfg.postFlatCooldownMs, 6_000);
      if (activeSignal.kind === 'open' && !s.cycle && s.lastFilledAt && now - s.lastFilledAt < flatCooldownMs) return;

      if (activeSignal.kind === 'open') {
        entry = true;
        counts.reached++;
      }
      if (t.budget?.waitFor(400)) { reason = 'quota'; return; }

      const opening = activeSignal.kind === 'open';
      const needsContext = opening && tick.context === null;
      if (!api.background) await runGuard();
      const cacheStartAt = Date.now();
      const cacheStartMono = performance.now();
      if (!cachesWarm(cacheStartAt, opening, needsContext)) {
        const beforeCycle = s.cycle;
        await ensureCaches(opening, needsContext);
        const afterEnsure = Date.now();
        const ensureElapsedMs = Math.max(afterEnsure - cacheStartAt, performance.now() - cacheStartMono);
        if (!checked || beforeCycle !== s.cycle || !cachedMarkets ||
            (opening && (external || !totals || paused || s.stop || !cachedFunds)) ||
            ensureElapsedMs > 50 || afterEnsure - tick.observedAt > 250 ||
            api.hasNewerTick?.(rawTick) === true) {
          if (entry && counts.submitted === submittedBefore) counts.moved++;
          reason = external ? 'external' : 'stale';
          return;
        }
      }
      if (opening) {
        const effCtx = tick.context ?? (cachedContext && Date.now() - contextAt <= CONTEXT_STALE_MS ? cachedContext : null);
        if (!effCtx) {
          if (entry && counts.submitted === submittedBefore) counts.moved++;
          setReason(lastContextError ? 'network' : 'stale', 'CONTEXT_MISSING');
          return;
        }
        if ((effCtx.aGrowth === false || effCtx.bGrowth === false) && cfg.feeBps <= 1.5) {
          counts.cost++;
          setReason('cost', 'GROWTH_MODE_DISABLED');
          return;
        }
      }

      // 优先零 REST 直接使用新鲜 WS 双腿盘口下单；仅在 WS 盘口尺寸异常时退回 snapshot。
      const nowOrder = Date.now();
      let usingWsTick = false;
      let booksPair: Pair<ReturnType<typeof tickToBooks>['xyz']>;
      if (eligibleTick(tick, nowOrder, symbol) && api.valid(rawTick) &&
          tick.aBid0Sz > 0 && tick.aAsk0Sz > 0 && tick.bBid0Sz > 0 && tick.bAsk0Sz > 0) {
        booksPair = tickToBooks(tick);
        usingWsTick = true;
      } else {
        check(api.valid(rawTick), 'STALE_BOOK');
        const pair = await parallel(d => t.snapshot(d));
        check(freshPair(pair, Date.now(), 1050) && api.valid(rawTick), 'STALE_BOOK');
        booksPair = books(pair);
      }

      let depth1kOk = false;
      if (!opening && usingWsTick) {
        const xyzBuyClose = activeSignal.side === 'buyXyz';
        const xyz1k = xyzBuyClose ? tick.aAsk1k : tick.aBid1k;
        const io1k = !xyzBuyClose ? tick.bAsk1k : tick.bBid1k;
        const xyzBbo = xyzBuyClose ? tick.aAsk0 : tick.aBid0;
        const ioBbo = !xyzBuyClose ? tick.bAsk0 : tick.bBid0;
        const xyzSlip = xyzBuyClose ? (xyz1k / xyzBbo - 1) * 10_000 : (1 - xyz1k / xyzBbo) * 10_000;
        const ioSlip = !xyzBuyClose ? (io1k / ioBbo - 1) * 10_000 : (1 - io1k / ioBbo) * 10_000;
        const closeCushionBp = activeSignal.urgent
          ? cfg.urgentLimitCushionBp
          : (activeSignal.decision?.limitCushionBp && activeSignal.decision.limitCushionBp > 0
              ? activeSignal.decision.limitCushionBp
              : carryV2DynamicLimitBps(lastDecision?.baRtBp ?? 0, cfg, false));
        depth1kOk = xyz1k > 0 && io1k > 0 && xyzSlip <= closeCushionBp && ioSlip <= closeCushionBp;
      }

      const orders = prepare(
        activeSignal,
        s.cycle,
        booksPair,
        cachedMarkets!,
        Date.now(),
        cachedFunds,
        totals ? periodCash(s, totals) : 0n,
        cfg,
        { layersMeta: s.layersMeta, net: proof?.net, cashStopUnits, depth1kOk },
      );
      const flattenBeforeLayers = activeSignal.flatten ? activeLayerCount() : 0;
      const flattenBeforeHedged = activeSignal.flatten && proof
        ? (proof.net.xyz < 0n ? -proof.net.xyz : proof.net.xyz)
        : 0n;
      const tDecision = performance.now();
      await dispatchBatch(orders, cachedMarkets!, activeSignal, rawTick, t0, tDecision);
      // 单腿/部分成交在同一次 busy 内立刻非递归追平（即使期间 .upgrading 到达也必须先收敛刚产生的单腿敞口）。
      if (!stopped && s.cycle?.intent.halt && proof && !proof.flat && !proof.hardConflict && s.cycle.rescues < MAX_RESCUES) {
        const prevInFlight = inFlightSettlement;
        inFlightSettlement = true;
        try {
          while (!stopped && s.cycle?.intent.halt && proof && !proof.flat && !proof.hardConflict && s.cycle.rescues < MAX_RESCUES) {
            if (!(await actRescueOnce(rawTick))) break;
          }
        } finally {
          inFlightSettlement = prevInFlight;
        }
      }
      if (activeSignal.flatten) {
        if (!s.cycle) {
          resetFlattenBackoff();
          emitLog('flatten', 'FLATTEN_COMPLETE', {
            cycles: s.cycles,
            cashUsdc: totals ? round4(Number(cash(totals)) / 1e8) : null,
          }, 0);
        } else {
          const afterLayers = activeLayerCount();
          const afterHedged = proof ? (proof.net.xyz < 0n ? -proof.net.xyz : proof.net.xyz) : flattenBeforeHedged;
          if (afterLayers < flattenBeforeLayers || afterHedged < flattenBeforeHedged) {
            resetFlattenBackoff();
            emitLog('flatten', 'FLATTEN_LAYER_CLOSED', { remainingLayers: afterLayers }, 0);
          } else {
            const delayMs = scheduleFlattenBackoff();
            emitLog('flatten', 'FLATTEN_RETRY_WAIT', { delayMs, remainingLayers: afterLayers });
          }
        }
      }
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
    const isPaused = api.pause() || isUpgrading() || isFlatten();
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

    const activeCarryBph = c
      ? (lastDecision && lastDecision.side === c.side ? lastDecision.carryBph : (c.side === 'buyXyz' ? snap.carryBuyBph : -snap.carryBuyBph))
      : snap.carryBuyBph;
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
      layers: known && !c?.intent.halt ? activeLayerCount() : null,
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
