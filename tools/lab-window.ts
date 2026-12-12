// 只消费服务器已经封口的事件，不在回放时访问平台、交易所或当前时刻的委托历史。
import { resolve } from 'node:path';
import { readWindow, type LabRow } from './lab-archive.ts';
import { analyzeInventory } from '../src/reference-inventory.ts';
import { replayReference } from '../src/reference-replay.ts';
import type { ReferenceFill, ReferenceSample } from '../src/reference-types.ts';

const universe = ['NVDA', 'DRAM', 'SNDK', 'EWY', 'MU', 'SOXL', 'NBIS'];

function accumulator(symbol: string, from: number, to: number, versions: Set<number>) {
  const fills: ReferenceFill[] = [], samples: ReferenceSample[] = [], delays: number[] = [];
  const flags = new Map<string, boolean | null>(), seen = new Map<string, number>();
  let unknownUpdates = 0, gaps = 0, snapshots = 0;
  const xyzLatency: number[] = [], ioLatency: number[] = [];
  function gap() { gaps++; flags.clear(); }
  function sample(row: LabRow) {
    const e = row as LabRow & ReferenceSample & { aReceivedAt: number; bReceivedAt: number };
    const at = e.observedAt;
    if (at !== e.receivedAt || at !== e.t || !Number.isSafeInteger(e.aDepthAt) || !Number.isSafeInteger(e.bDepthAt)
      || !Number.isSafeInteger(e.aReceivedAt) || !Number.isSafeInteger(e.bReceivedAt)
      || Math.max(e.aReceivedAt, e.bReceivedAt) !== at || e.aDepthAt! > e.aReceivedAt || e.bDepthAt! > e.bReceivedAt
      || at - Math.min(e.aDepthAt!, e.bDepthAt!) >= 2000 || Math.abs(e.aDepthAt! - e.bDepthAt!) > 1000) { gap(); return; }
    samples.push(e);
    xyzLatency.push(e.aReceivedAt - e.aDepthAt!);
    ioLatency.push(e.bReceivedAt - e.bDepthAt!);
    delays.push(at - Math.min(e.aDepthAt!, e.bDepthAt!));
  }
  function event(row: LabRow) {
    const e = row as LabRow & ReferenceFill;
    const key = e.coin + ':' + e.oid, at = e.observedAt;
    if (e.kind === 'fill' && e.isSnapshot !== false) { snapshots++; return; }
    if (!Number.isSafeInteger(e.at) || e.at > at || at - e.at > 2000) { gap(); return; }
    if (e.kind === 'order') {
      if (typeof e.reduceOnly !== 'boolean') { unknownUpdates++; return; }
      flags.set(key, flags.has(key) && flags.get(key) !== e.reduceOnly ? null : e.reduceOnly);
    } else if (e.kind === 'fill') {
      const id = e.coin + ':' + e.tid;
      if (seen.has(id)) {
        if (seen.get(id) !== e.at) gap();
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
    function percentiles(values: number[]) {
      values.sort((a, b) => a - b);
      const p = (f: number) => values[Math.ceil(values.length * f) - 1] ?? null;
      return { p50: p(0.5), p95: p(0.95) };
    }
    const variants = [];
    for (const mode of ['direction', 'inventory', 'guarded'] as const) {
      for (const slipBps of [1, 3]) {
        const r = replayReference({ symbol, events, samples, funding: [], from, to, mode, clipUsd: 300,
          delayMs: 1, maxAgeMs: 2000, feeBps: 0.864, slipBps });
        const unknown = incomplete || (mode !== 'direction' && stats.orders.unknown);
        variants.push({ ...r, slipBps, netUsd: unknown ? null : r.netUsd, maxDrawdownUsd: unknown ? null : r.maxDrawdownUsd });
      }
    }
    return { symbol, from, to, versions: [...versions], snapshots, unknownUpdates, samples: samples.length, gaps, holes, edges,
      lagMs: percentiles(delays), xyzLagMs: percentiles(xyzLatency), ioLagMs: percentiles(ioLatency),
      orders: summary.orders, events: stats?.events, variants };
  }
  return { gap, event, sample, finish };
}

export function windowReports(dir: string, symbols: string[], from: number, to: number) {
  if (![from, to].every(Number.isSafeInteger) || from < 0 || to <= from || to - from > 86_400_000
    || !symbols.length || symbols.length > 32 || new Set(symbols).size !== symbols.length
    || symbols.some(s => !/^[A-Za-z0-9._-]{1,32}$/.test(s))) throw Error('标的或时段无效，单次最多一天');
  const versions = new Set<number>();
  const pairs = new Map<string, ReturnType<typeof accumulator>>(), coins = new Map<string, ReturnType<typeof accumulator>>();
  for (const s of symbols) {
    const target = accumulator(s, from, to, versions);
    pairs.set('xyz:' + s + '|entropy:' + s, target);
    for (const dex of ['xyz:', 'io:']) coins.set(dex + s, target);
  }
  let previous = -1;
  const scan = readWindow(dir, from, to, e => {
    if (e.observedAt < previous) for (const t of pairs.values()) t.gap();
    previous = e.observedAt;
    versions.add(e.version);
    if (e.kind === 'connect' || e.kind === 'disconnect' || (e.kind === 'gap' && !e.symbol)) {
      for (const t of pairs.values()) t.gap();
    } else if (e.kind === 'gap') pairs.get(String(e.symbol))?.gap();
    else if (e.kind === 'sample') pairs.get(String(e.symbol))?.sample(e);
    else coins.get(String(e.coin))?.event(e);
  });
  return { scan, reports: Array.from(pairs.values(), t => t.finish()) };
}

export function windowReport(dir: string, symbol: string, from: number, to: number) {
  return windowReports(dir, [symbol], from, to).reports[0];
}

if (import.meta.main) {
  const [dir, arg, from, to] = process.argv.slice(2);
  const symbols = arg === '--all' ? universe : arg.split(',');
  const result = windowReports(resolve(dir), symbols, Number(from), Number(to));
  console.log(JSON.stringify(symbols.length === 1 ? result.reports[0] : result));
}
