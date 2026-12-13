// 只消费服务器已经封口的事件，不在回放时访问平台、交易所或当前时刻的委托历史（除非显式启用 --with-funding 拉取公开费率）。
import { resolve } from 'node:path';
import { readWindow, type LabRow } from './lab-archive.ts';
import { analyzeInventory } from '../src/reference-inventory.ts';
import { replayReference } from '../src/reference-replay.ts';
import type { FundingPoint, ReferenceFill, ReferenceSample } from '../src/reference-types.ts';
import { localCalibration, type Calibration } from './lab-timing.ts';

const universe = ['NVDA', 'DRAM', 'SNDK', 'EWY', 'MU', 'SOXL', 'NBIS'];
const HOUR_MS = 3_600_000;
const HL_INFO_URL = 'https://api.hyperliquid.xyz/info';

// 仅作用于盘口流质量的事件，不应清空已收到的账户 orderUpdates reduceOnly 标记。
const BOOK_ONLY_GAP_REASONS = new Set([
  'stale', 'skew', 'missingLeg', 'l2_fallback', 'l2_start', 'l2_conflict',
  'l2_transport', 'depth', 'future', 'timestamp', 'reversed', 'invalidBook',
]);

export function isBookOnlyGapReason(reason: unknown): boolean {
  if (typeof reason !== 'string' || !reason) return false;
  return BOOK_ONLY_GAP_REASONS.has(reason) || reason.startsWith('l2_');
}

export interface WindowReportOptions {
  fundingBySymbol?: ReadonlyMap<string, readonly FundingPoint[]> | Readonly<Record<string, readonly FundingPoint[]>>;
  includeRebate?: boolean;
  ioRebateRatio?: number;
}

export function normalizeFundingHour(timeMs: number): number | null {
  if (!Number.isSafeInteger(timeMs) || timeMs < 0) return null;
  const rounded = Math.round(timeMs / HOUR_MS) * HOUR_MS;
  return Math.abs(timeMs - rounded) <= 60_000 ? rounded : null;
}

export function dexCoinName(dex: 'xyz' | 'io', symbol: string): string {
  if (dex === 'xyz' && symbol === 'ANTH') return 'xyz:ANT';
  return `${dex}:${symbol}`;
}

export async function fetchFundingHistory(
  symbols: readonly string[],
  from: number,
  to: number,
  fetcher: typeof fetch = fetch,
): Promise<Record<string, FundingPoint[]>> {
  const startTime = Math.max(0, Math.floor((from - HOUR_MS) / HOUR_MS) * HOUR_MS);
  const endTime = Math.ceil((to + HOUR_MS) / HOUR_MS) * HOUR_MS;

  async function fetchCoin(coin: string): Promise<Map<number, number>> {
    const out = new Map<number, number>();
    let cursor = startTime;
    for (let page = 0; page < 8 && cursor <= endTime; page++) {
      let rows: Array<{ time?: unknown; fundingRate?: unknown }> | null = null;
      for (let attempt = 0; attempt < 4; attempt++) {
        const res = await fetcher(HL_INFO_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'fundingHistory', coin, startTime: cursor, endTime }),
          signal: AbortSignal.timeout(15_000),
        });
        if (res.status === 429 && attempt < 3) {
          await new Promise(r => setTimeout(r, 1500 * (attempt + 1)));
          continue;
        }
        if (!res.ok) throw Error(`fundingHistory 请求失败 (${coin}: HTTP ${res.status})`);
        rows = (await res.json()) as Array<{ time?: unknown; fundingRate?: unknown }>;
        break;
      }
      if (!Array.isArray(rows) || rows.length === 0) break;
      let maxT = cursor;
      for (const row of rows) {
        const rawT = Number(row?.time);
        const rate = Number(row?.fundingRate);
        if (Number.isFinite(rawT) && rawT > maxT) maxT = rawT;
        const at = normalizeFundingHour(rawT);
        if (at !== null && Number.isFinite(rate)) out.set(at, rate);
      }
      if (rows.length < 500 || maxT >= endTime) break;
      cursor = maxT + 1;
    }
    return out;
  }

  const result: Record<string, FundingPoint[]> = {};
  for (const sym of symbols) {
    const [aMap, bMap] = await Promise.all([
      fetchCoin(dexCoinName('xyz', sym)),
      fetchCoin(dexCoinName('io', sym)),
    ]);
    const points: FundingPoint[] = [];
    for (const at of [...aMap.keys()].sort((x, y) => x - y)) {
      const aRate = aMap.get(at);
      const bRate = bMap.get(at);
      if (aRate !== undefined && bRate !== undefined) points.push({ at, aRate, bRate });
    }
    result[sym] = points;
  }
  return result;
}

function lookupFunding(
  source: WindowReportOptions['fundingBySymbol'],
  symbol: string,
): readonly FundingPoint[] {
  if (!source) return [];
  const raw = source instanceof Map ? source.get(symbol) : (source as Readonly<Record<string, readonly FundingPoint[]>>)[symbol];
  if (!raw?.length) return [];
  const byHour = new Map<number, FundingPoint>();
  for (const p of raw) {
    const at = normalizeFundingHour(p.at);
    if (at !== null && Number.isFinite(p.aRate) && Number.isFinite(p.bRate)) {
      byHour.set(at, { at, aRate: p.aRate, bRate: p.bRate });
    }
  }
  return [...byHour.values()].sort((a, b) => a.at - b.at);
}

// 同一条信号分别等待行情到客户端发送、订单核实、双腿推送的实测时长。只做敏感性比较。
export function sensitivity(input: Parameters<typeof replayReference>[0], profile: Calibration, incomplete: boolean) {
  return (['dispatch', 'confirmed', 'push'] as const).map(stage => {
    const delayMs = Math.ceil(profile[stage]);
    let xyzUsd = 0, ioUsd = 0;
    const r = replayReference({ ...input, delayMs, feeBps: 0, onTrade(a, b) { xyzUsd += a; ioUsd += b; } });
    const known = !incomplete && r.entries > 0 && !r.pendingSignals && r.netUsd !== null && r.fundingUsd !== null;
    const fees = (xyzUsd * profile.xyzFeeBps + ioUsd * profile.ioFeeBps) / 10000;
    const rebate = ioUsd * profile.ioPositiveBps * 1.3 / 10000;
    const cost = fees + r.slippageUsd - (r.fundingUsd ?? 0);
    return { stage, delayMs, slipBps: input.slipBps, signals: r.signals, entries: r.entries, closed: r.closed,
      pending: r.pendingSignals, missed: r.missedSignals, forcedExit: r.forcedExit, validSamples: r.validSamples,
      cashBreakEvenGrossUsd: known ? cost : null, expectedBreakEvenGrossUsd: known ? cost - rebate : null,
      cashNetUsd: known ? r.netUsd! - fees : null, expectedNetUsd: known ? r.netUsd! - fees + rebate : null };
  });
}

function accumulator(
  symbol: string,
  from: number,
  to: number,
  versions: Set<number>,
  calibration?: Calibration,
  options?: WindowReportOptions,
) {
  const fills: ReferenceFill[] = [], samples: ReferenceSample[] = [], delays: number[] = [];
  const flags = new Map<string, boolean | null>(), seen = new Map<string, number>();
  let unknownUpdates = 0, gaps = 0, snapshots = 0;
  const xyzLatency: number[] = [], ioLatency: number[] = [];
  function gap(clearFlags = true) { gaps++; if (clearFlags) flags.clear(); }
  function sample(row: LabRow) {
    const e = row as LabRow & ReferenceSample & { aReceivedAt: number; bReceivedAt: number };
    const at = e.observedAt;
    if (at !== e.receivedAt || at !== e.t || !Number.isSafeInteger(e.aDepthAt) || !Number.isSafeInteger(e.bDepthAt)
      || !Number.isSafeInteger(e.aReceivedAt) || !Number.isSafeInteger(e.bReceivedAt)
      || Math.max(e.aReceivedAt, e.bReceivedAt) !== at || e.aDepthAt! > e.aReceivedAt || e.bDepthAt! > e.bReceivedAt
      || at - Math.min(e.aDepthAt!, e.bDepthAt!) >= 2000 || Math.abs(e.aDepthAt! - e.bDepthAt!) > 1000) { gap(false); return; }
    samples.push(e);
    xyzLatency.push(e.aReceivedAt - e.aDepthAt!);
    ioLatency.push(e.bReceivedAt - e.bDepthAt!);
    delays.push(at - Math.min(e.aDepthAt!, e.bDepthAt!));
  }
  function event(row: LabRow) {
    const e = row as LabRow & ReferenceFill;
    const key = e.coin + ':' + e.oid, at = e.observedAt;
    if (e.kind === 'fill' && e.isSnapshot !== false) { snapshots++; return; }
    if (!Number.isSafeInteger(e.at) || e.at > at || at - e.at > 2000) { gap(true); return; }
    if (e.kind === 'order') {
      if (typeof e.reduceOnly !== 'boolean') { unknownUpdates++; return; }
      flags.set(key, flags.has(key) && flags.get(key) !== e.reduceOnly ? null : e.reduceOnly);
    } else if (e.kind === 'fill') {
      const id = e.coin + ':' + e.tid;
      if (seen.has(id)) {
        if (seen.get(id) !== e.at) gap(true);
        return;
      }
      seen.set(id, e.at);
      // 双腿按接收时刻配对。晚到的 reduceOnly 标记不能为已发生的入场补证。
      fills.push({ ...e, at, reduceOnly: flags.get(key) ?? null });
    }
  }
  function finish() {
    const { events, summary } = analyzeInventory(fills, []);
    const stats = summary.bySymbol[symbol];
    const edges = !samples.length || samples[0].t - from > 2000 || to - samples.at(-1)!.t > 2000;
    const holes = samples.filter((s, i) => i && s.t - samples[i - 1].t > 2000).length;
    const incomplete = edges || holes > 0 || gaps > 0 || versions.size !== 1 || !stats || stats.unmatchedFills || stats.chainBreaks;
    const funding = lookupFunding(options?.fundingBySymbol, symbol);
    const includeRebate = Boolean(options?.includeRebate);
    const rebateRatio = options?.ioRebateRatio ?? 1.3;
    function percentiles(values: number[]) {
      values.sort((a, b) => a - b);
      const p = (f: number) => values[Math.ceil(values.length * f) - 1] ?? null;
      return { p50: p(0.5), p95: p(0.95) };
    }
    const variants = [];
    for (const mode of ['direction', 'inventory', 'guarded'] as const) {
      for (const slipBps of [1, 3]) {
        let ioUsd = 0;
        const feeBps = 0.864;
        const r = replayReference({ symbol, events, samples, funding, from, to, mode, clipUsd: 300,
          delayMs: 1, maxAgeMs: 2000, feeBps, slipBps,
          ...(includeRebate && { onTrade(_a, b) { ioUsd += b; } }) });
        const unknown = incomplete || (mode !== 'direction' && stats.orders.unknown);
        const netUsd = unknown ? null : r.netUsd;
        const maxDrawdownUsd = unknown ? null : r.maxDrawdownUsd;
        if (includeRebate) {
          const ioFeeUsd = ioUsd * feeBps / 10_000;
          const rebate130Usd = ioFeeUsd * rebateRatio;
          variants.push({ ...r, slipBps, netUsd, maxDrawdownUsd, ioFeeUsd, rebate130Usd,
            netWithRebateUsd: netUsd === null ? null : netUsd + rebate130Usd });
        } else {
          variants.push({ ...r, slipBps, netUsd, maxDrawdownUsd });
        }
      }
    }
    const calibrated = calibration && symbol === 'NVDA' ? sensitivity({ symbol, events, samples, funding, from, to,
      mode: 'guarded', clipUsd: 300, delayMs: 1, maxAgeMs: 2000, feeBps: 0, slipBps: 3 }, calibration,
      Boolean(incomplete || stats?.orders.unknown)) : undefined;
    return { symbol, from, to, versions: [...versions], snapshots, unknownUpdates, samples: samples.length, gaps, holes, edges,
      ...(calibrated && { calibrated }),
      ...(options?.fundingBySymbol !== undefined && { fundingPoints: funding.length }),
      lagMs: percentiles(delays), xyzLagMs: percentiles(xyzLatency), ioLagMs: percentiles(ioLatency),
      orders: summary.orders, events: stats?.events, variants };
  }
  return { gap, event, sample, finish };
}

export function windowReports(
  dir: string,
  symbols: string[],
  from: number,
  to: number,
  calibration?: Calibration,
  options?: WindowReportOptions,
) {
  if (![from, to].every(Number.isSafeInteger) || from < 0 || to <= from || to - from > 86_400_000
    || !symbols.length || symbols.length > 32 || new Set(symbols).size !== symbols.length
    || symbols.some(s => !/^[A-Za-z0-9._-]{1,32}$/.test(s))) throw Error('标的或时段无效，单次最多一天');
  const versions = new Set<number>();
  const pairs = new Map<string, ReturnType<typeof accumulator>>(), coins = new Map<string, ReturnType<typeof accumulator>>();
  for (const s of symbols) {
    const target = accumulator(s, from, to, versions, calibration, options);
    pairs.set('xyz:' + s + '|entropy:' + s, target);
    for (const dex of ['xyz:', 'io:']) coins.set(dex + s, target);
  }
  let previous = -1;
  const scan = readWindow(dir, from, to, e => {
    if (e.observedAt < previous) for (const t of pairs.values()) t.gap(true);
    previous = e.observedAt;
    versions.add(e.version);
    if (e.kind === 'connect' || e.kind === 'disconnect') {
      for (const t of pairs.values()) t.gap(true);
    } else if (e.kind === 'gap' && !e.symbol) {
      const clearFlags = !isBookOnlyGapReason(e.reason);
      for (const t of pairs.values()) t.gap(clearFlags);
    } else if (e.kind === 'gap') {
      pairs.get(String(e.symbol))?.gap(!isBookOnlyGapReason(e.reason));
    } else if (e.kind === 'sample') pairs.get(String(e.symbol))?.sample(e);
    else coins.get(String(e.coin))?.event(e);
  });
  return { scan, reports: Array.from(pairs.values(), t => t.finish()) };
}

export function windowReport(dir: string, symbol: string, from: number, to: number, options?: WindowReportOptions) {
  return windowReports(dir, [symbol], from, to, undefined, options).reports[0];
}

if (import.meta.main) {
  const rawArgs = process.argv.slice(2);
  const withFunding = rawArgs.includes('--with-funding');
  const withRebate = withFunding || rawArgs.includes('--with-rebate');
  const positional = rawArgs.filter(a => a !== '--with-funding' && a !== '--with-rebate');
  const [dir, arg, fromStr, toStr] = positional;
  const from = Number(fromStr), to = Number(toStr);
  const symbols = arg === '--all' ? universe : arg.split(',');
  const fundingBySymbol = withFunding ? await fetchFundingHistory(symbols, from, to) : undefined;
  const options: WindowReportOptions | undefined = (withFunding || withRebate)
    ? { ...(fundingBySymbol && { fundingBySymbol }), includeRebate: withRebate }
    : undefined;
  const result = windowReports(resolve(dir), symbols, from, to, localCalibration(resolve(dir)), options);
  console.log(JSON.stringify(symbols.length === 1 ? result.reports[0] : result));
}
