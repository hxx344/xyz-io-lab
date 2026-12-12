import { ReferenceDataError } from './reference-types.ts';
import { isDeepStrictEqual } from 'node:util';
import type { ReferenceEvent, ReferenceFill, ReferenceFunding } from './reference-types.ts';

// 从首笔到补齐的总跨度。只取单向、两端均完全对冲的片段，不靠时间接近推断缺腿。
const MAX_PAIR_SPAN_MS = 2_000;
const SCALE = 1e8;
const legs = ['xyz', 'io'] as const;
type Row = ReferenceFill | ReferenceFunding;
const isFill = (row: Row): row is ReferenceFill => 'qty' in row;
const symbolOf = (row: Row) => row.coin.slice(row.coin.indexOf(':') + 1);
const orderKey = (f: ReferenceFill) => `${f.coin}:${f.oid}`;
// 两腿有不同的数量步长；统一折为整数，不能用较粗的一腿抹掉另一腿的余量。
const units = (v: number) => Math.round(v * SCALE) + 0;
const delta = (f: ReferenceFill) => units(f.qty) * (f.side === 'buy' ? 1 : -1);
const native = (n: number | null | undefined) => n == null ? null : n / SCALE;

function valid(row: Row) {
  if (!/^(xyz|io):[^:]+$/.test(row.coin) || !Number.isSafeInteger(row.at) || row.at < 0
    || !Number.isFinite(row.pos) || !Number.isSafeInteger(units(row.pos))) return false;
  if (!isFill(row)) return [row.rate, row.amountUsd].every(Number.isFinite);
  return Number.isSafeInteger(row.tid) && Number.isSafeInteger(row.oid)
    && (row.side === 'buy' || row.side === 'sell') && (row.reduceOnly === null || typeof row.reduceOnly === 'boolean')
    && Number.isFinite(row.qty) && Number.isSafeInteger(units(row.qty)) && units(row.qty) > 0
    && row.price > 0 && [row.price, row.feeUsd, row.realizedPnlUsd].every(Number.isFinite);
}

function unique<T extends Row>(rows: readonly T[], key: (row: T) => string): T[] {
  const seen = new Map<string, T>();
  for (const row of rows) {
    if (!valid(row)) throw new ReferenceDataError(`无效的参考记录 ${row.coin} @ ${row.at}`);
    const id = key(row), prev = seen.get(id);
    if (prev && !isDeepStrictEqual(prev, row)) throw new ReferenceDataError(`同一参考记录的数据冲突 ${id}`);
    seen.set(id, row);
  }
  return [...seen.values()].sort((a, b) => a.at - b.at);
}

function group<T, K>(rows: readonly T[], key: (row: T) => K) {
  const groups = new Map<K, T[]>();
  for (const row of rows) {
    const id = key(row), list = groups.get(id);
    if (list) list.push(row);
    else groups.set(id, [row]);
  }
  return groups;
}

// 同毫秒内 tid 不代表撮合顺序。把每笔视为从 startPosition 到成交后仓位的有向边。
function chain(fills: ReferenceFill[], previous: number | null) {
  const edges = new Map<number, number>();
  for (const f of fills) edges.set(units(f.pos), units(f.pos) + delta(f));
  if (edges.size !== fills.length) return null;
  const ends = new Set(edges.values());
  const starts = [...edges.keys()].filter(pos => !ends.has(pos));
  const before = starts.length === 1 ? starts[0] : previous;
  if (before === null) return null;
  let after = before;
  while (edges.has(after)) {
    const next = edges.get(after)!;
    edges.delete(after);
    after = next;
  }
  return edges.size ? null : { before, after };
}

function summarize(fills: ReferenceFill[], funding: ReferenceFunding[], lastBreakAt: number | null) {
  const byOrder = new Map<string, boolean | null>();
  for (const f of fills) {
    const id = orderKey(f);
    byOrder.set(id, byOrder.has(id) && byOrder.get(id) !== f.reduceOnly ? null : f.reduceOnly);
  }
  const flags = [...byOrder.values()];
  // 同毫秒有未知或非只减仓委托，整毫秒都不算入已证实尾段。断链也不能跨过。
  const stop = fills.findLast(f => byOrder.get(orderKey(f)) !== true)?.at ?? -Infinity;
  const tail = fills.filter(f => f.at > stop && (lastBreakAt === null || f.at > lastBreakAt));
  return {
    fills: fills.length,
    orders: {
      total: flags.length, reduceOnly: flags.filter(x => x === true).length,
      regular: flags.filter(x => x === false).length, unknown: flags.filter(x => x === null).length,
    },
    reduceOnlyTail: tail.length ? { fromAt: tail[0].at, fills: tail.length, orders: new Set(tail.map(orderKey)).size } : null,
    // 仅列出已见流水。未平仓浮盈、期初成本和缺失结算不能由这些数字还原。
    realizedPnlUsd: fills.length ? fills.reduce((sum, f) => sum + f.realizedPnlUsd, 0) : null,
    feeUsd: fills.length ? fills.reduce((sum, f) => sum + f.feeUsd, 0) : null,
    fundingUsd: funding.length ? funding.reduce((sum, f) => sum + f.amountUsd, 0) : null,
    fundingRows: funding.length,
  };
}

function analyzeSymbol(symbol: string, rows: Row[], events: ReferenceEvent[]) {
  const first: Partial<Record<'xyz' | 'io', number | null>> = {};
  const last: Record<'xyz' | 'io', number | null> = { xyz: null, io: null };
  const counts = { open: 0, add: 0, reduce: 0, close: 0, flip: 0 };
  const unmatched = { brokenChain: 0, outsideWindow: 0, oneLeg: 0, asymmetric: 0, mixedDirection: 0 };
  let chainBreaks = 0, lastBreakAt: number | null = null;
  let flipClose = 0, flipOpen = 0, pending: ReferenceFill[] = [];
  function skip(reason: keyof typeof unmatched) {
    unmatched[reason] += pending.length;
    pending = [];
  }
  const timeline = group(rows, row => row.at);
  for (const at of [...timeline.keys()].sort((a, b) => a - b)) {
    const batch = timeline.get(at)!;
    if (pending.length && at - pending[0].at > MAX_PAIR_SPAN_MS) skip('outsideWindow');
    let broken = false;
    for (const leg of legs) {
      const part = batch.filter(row => row.coin === `${leg}:${symbol}`);
      if (!part.length) continue;
      const fills = part.filter(isFill);
      const settlement = part.find(row => !isFill(row));
      const snapshot = settlement ? units(settlement.pos) : null;
      const step = fills.length ? chain(fills, last[leg]) : { before: snapshot, after: snapshot };
      if (first[leg] === undefined) first[leg] = step?.before ?? null;
      if (!step || (last[leg] !== null && last[leg] !== step.before)
        || (snapshot !== null && snapshot !== step.before && snapshot !== step.after)) broken = true;
      last[leg] = step?.after ?? null;
      pending.push(...fills);
    }
    if (broken) {
      chainBreaks++;
      lastBreakAt = at;
      skip('brokenChain');
      continue;
    }
    if (!pending.length || last.xyz === null || last.io === null || last.xyz + last.io !== 0) continue;
    const a = pending.filter(f => f.coin.startsWith('xyz:')), b = pending.filter(f => f.coin.startsWith('io:'));
    if (!a.length || !b.length) { skip('oneLeg'); continue; }
    if (a.some(f => f.side !== a[0].side) || b.some(f => f.side === a[0].side)) { skip('mixedDirection'); continue; }
    const change = a.reduce((sum, f) => sum + delta(f), 0);
    if (change + b.reduce((sum, f) => sum + delta(f), 0) !== 0) { skip('asymmetric'); continue; }
    const before = last.xyz - change, after = last.xyz;
    if (before === 0) counts.open++;
    else if (after === 0) counts.close++;
    else if (Math.sign(before) !== Math.sign(after)) {
      counts.flip++;
      flipClose += Math.abs(before);
      flipOpen += Math.abs(after);
    } else if (Math.abs(after) > Math.abs(before)) counts.add++;
    else counts.reduce++;
    const vwap = (side: ReferenceFill[]) => side.reduce((sum, f) => sum + units(f.qty) * f.price, 0) / Math.abs(change);
    events.push({
      symbol, at, before: before / SCALE, after: after / SCALE, aPrice: vwap(a), bPrice: vwap(b),
      reduceOnly: pending.every(f => f.reduceOnly === pending[0].reduceOnly) ? pending[0].reduceOnly : null,
    });
    pending = [];
  }
  if (pending.length) skip(pending.every(f => f.coin === pending[0].coin) ? 'oneLeg' : 'asymmetric');
  const fills = rows.filter(isFill), funding = rows.filter((row): row is ReferenceFunding => !isFill(row));
  return {
    ...summarize(fills, funding, lastBreakAt),
    start: { xyz: native(first.xyz), io: native(first.io) }, end: { xyz: native(last.xyz), io: native(last.io) },
    events: counts, flipCloseQty: native(flipClose), flipOpenQty: native(flipOpen),
    chainBreaks, lastBreakAt, unmatchedFills: Object.values(unmatched).reduce((sum, n) => sum + n, 0), unmatched,
    fundingByLeg: Object.fromEntries(legs.map(leg => {
      const items = funding.filter(f => f.coin === `${leg}:${symbol}`);
      return [leg, { rows: items.length, firstAt: items[0]?.at ?? null, lastAt: items.at(-1)?.at ?? null,
        amountUsd: items.length ? items.reduce((sum, f) => sum + f.amountUsd, 0) : null }];
    })),
  };
}

export function analyzeInventory(rawFills: readonly ReferenceFill[], rawFunding: readonly ReferenceFunding[]) {
  const fills = unique(rawFills, f => `${f.coin}:${f.tid}`);
  const funding = unique(rawFunding, f => `${f.coin}:${f.at}`);
  const events: ReferenceEvent[] = [];
  const symbols = group([...fills, ...funding], symbolOf);
  const bySymbol = Object.fromEntries([...symbols].map(([symbol, rows]) => [symbol, analyzeSymbol(symbol, rows, events)]));
  const breaks = Object.values(bySymbol).flatMap(s => s.lastBreakAt === null ? [] : [s.lastBreakAt]);
  events.sort((a, b) => a.at - b.at || a.symbol.localeCompare(b.symbol));
  return {
    events,
    summary: {
      ...summarize(fills, funding, breaks.length ? Math.max(...breaks) : null),
      maxPairSpanMs: MAX_PAIR_SPAN_MS, duplicates: { fills: rawFills.length - fills.length, funding: rawFunding.length - funding.length },
      bySymbol,
    },
  };
}
