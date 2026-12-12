import { createHash } from 'node:crypto';
import { ReferenceDataError } from './reference-types.ts';
import { readHistory, requestInfo, type InfoRequest } from './reference-history.ts';
import { analyzeInventory } from './reference-inventory.ts';
import type { ReferenceEvent } from './reference-types.ts';

type Settings = { reference: string; xyz?: string; io?: string };
const symbolPattern = /^[A-Za-z0-9._-]{1,32}$/;
const BOOK_TTL_MS = 2_000;
const CLIP_USD = 300;
const SCALE = 100_000_000n;
const native = (units: bigint) => Number(units) / Number(SCALE);
const record = (v: unknown) => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
const time = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null;

// 盘口数量、价格和净仓都以原始十进制转整数。深度少一个最小单位也不能报全量价。
function units(v: unknown) {
  if (typeof v !== 'string' || !/^-?\d{1,14}(?:\.\d{1,8})?$/.test(v)) return null;
  const [whole, frac = ''] = v.split('.');
  return BigInt(whole + frac.padEnd(8, '0'));
}

// 仅用于已结束的单次测时。保留十进制精度，绝不从两盘合计费用反推单腿费。
export function fixed(v: unknown) {
  const n = units(v);
  if (n === null) throw Error('测时数值无效');
  return n;
}

export function amountText(n: bigint, digits = 8) {
  const s = (n < 0n ? -n : n).toString().padStart(digits + 1, '0');
  return (n < 0n ? '-' : '') + s.slice(0, -digits) + ('.' + s.slice(-digits)).replace(/\.?0+$/, '');
}

export type TimingRow = {
  coin: 'xyz:NVDA' | 'io:NVDA'; time: number; side: 'A' | 'B'; sz: string; px: string;
  fee: string; feeToken: 'USDC'; closedPnl: string;
};

// 空仓起止，一腿一开一平。排序固定为 XYZ 开平、IO 开平，同毫秒的两盘成交各保留一笔。
export function timingFills(input: unknown, at: number, fromVenue = false) {
  if (!time(at) || !Array.isArray(input) || input.length !== 4) throw Error('测时成交不完整');
  const seen = new Set<string>();
  const parts = input.map(item => {
    const r = record(item);
    if (!r || (r.coin !== 'xyz:NVDA' && r.coin !== 'io:NVDA') || (r.side !== 'A' && r.side !== 'B')
      || typeof r.feeToken !== 'string' || r.feeToken.trim() !== 'USDC'
      || typeof r.time !== 'number' || !time(r.time) || r.time < at - 10_000 || r.time > at
      || fixed(r.px) <= 0n || fixed(r.sz) <= 0n) throw Error('测时成交不符');
    if (fromVenue) {
      const key = r.coin + '/' + String(r.tid);
      if (typeof r.tid !== 'number' || !Number.isSafeInteger(r.tid) || r.tid < 0 || r.liquidation || seen.has(key)) throw Error('重复或无效成交');
      seen.add(key);
    }
    const row: TimingRow = { coin: r.coin, time: r.time, side: r.side, sz: amountText(fixed(r.sz)),
      px: amountText(fixed(r.px)), fee: amountText(fixed(r.fee)), feeToken: 'USDC', closedPnl: amountText(fixed(r.closedPnl)) };
    return { row, pos: fromVenue ? fixed(r.startPosition) : null };
  });
  const qty = fixed(parts[0].row.sz);
  function leg(coin: TimingRow['coin']) {
    const pair = parts.filter(p => p.row.coin === coin).sort((a, b) => a.row.time - b.row.time);
    if (pair.length !== 2) throw Error('分腿缺失');
    const [{ row: entry }, { row: exit }] = pair;
    const signed = entry.side === 'B' ? qty : -qty;
    if (entry.side === exit.side || entry.time >= exit.time || fixed(entry.sz) !== qty || fixed(exit.sz) !== qty
      || fixed(entry.closedPnl) !== 0n || (fromVenue && (pair[0].pos !== 0n || pair[1].pos !== signed))) {
      throw Error('分腿未闭合');
    }
    const gross = signed * (fixed(exit.px) - fixed(entry.px)) / SCALE;
    const diff = gross - fixed(exit.closedPnl);
    if (diff > 100n || diff < -100n) throw Error('分腿已实现盈亏不符');
    const charges = [fixed(entry.fee), fixed(exit.fee)];
    return { entry, exit, gross, fee: charges[0] + charges[1],
      positive: charges.reduce((sum, fee) => fee > 0n ? sum + fee : sum, 0n) };
  }
  const xyz = leg('xyz:NVDA'), io = leg('io:NVDA');
  if (xyz.entry.side === io.entry.side || Math.max(xyz.entry.time, io.entry.time) >= Math.min(xyz.exit.time, io.exit.time)) {
    throw Error('双腿方向或开平顺序不符');
  }
  const rows = [xyz.entry, xyz.exit, io.entry, io.exit];
  return { xyz, io, rows, times: rows.map(r => r.time), qty, fee: xyz.fee + io.fee, gross: xyz.gross + io.gross };
}

// 仅用双方各自已经持有的证据匹配回执。调用方不提供地址、时间窗口或查询参数。
export function timingMatch(digest: string, at: number, evidence: { times: number[]; qty: bigint; fee: bigint; gross: bigint }) {
  const { times, qty, fee, gross } = evidence;
  return createHash('sha256').update(JSON.stringify(['nvda-v1', digest, at, times, String(qty), String(fee), String(gross)])).digest('hex');
}

export async function readTimingFills(user: string, at: number, request: InfoRequest = requestInfo) {
  const raw = await request({ type: 'userFillsByTime', user, startTime: at - 10_000, endTime: at, aggregateByTime: false });
  if (!Array.isArray(raw) || raw.length >= 500) throw Error('测时历史缺失或可能截断');
  const rows = raw.filter(item => {
    const r = record(item);
    if (typeof r?.coin !== 'string' || (r.user !== undefined &&
      (typeof r.user !== 'string' || r.user.toLowerCase() !== user.toLowerCase()))) throw Error('成交归属不明');
    return r.coin === 'xyz:NVDA' || r.coin === 'io:NVDA';
  });
  return timingFills(rows, at, true).rows;
}

export function book(raw: unknown, coin: string) {
  const row = record(raw);
  if (row?.coin !== coin || !Array.isArray(row.levels) || row.levels.length !== 2) return null;
  function side(levels: unknown, bid: boolean) {
    if (!Array.isArray(levels) || !levels.length || levels.length > 20) return null;
    const result: { price: bigint; size: bigint }[] = [];
    for (const level of levels) {
      const price = units(record(level)?.px), size = units(record(level)?.sz);
      const prev = result.at(-1);
      if (!price || price < 0 || !size || size < 0 || (prev && (bid ? price >= prev.price : price <= prev.price))) return null;
      result.push({ price, size });
    }
    return result;
  }
  const at = time(row.time), bids = side(row.levels[0], true), asks = side(row.levels[1], false);
  if (!at || !bids || !asks || bids[0].price >= asks[0].price) return null;
  return { at, bids, asks };
}

type Side = NonNullable<ReturnType<typeof book>>['bids'];
function vwap(levels: Side, qty: bigint) {
  let remaining = qty, volume = 0n;
  for (const { price, size } of levels) {
    const taken = size < remaining ? size : remaining;
    volume += price * taken;
    remaining -= taken;
    if (!remaining) return Number(volume) / Number(qty) / Number(SCALE);
  }
  return null;
}

function direction(xyz: Side, io: Side, buyXyz: boolean) {
  const higher = xyz[0].price > io[0].price ? xyz[0].price : io[0].price;
  const qty = BigInt(CLIP_USD) * SCALE * SCALE / higher;
  if (!qty) return null;
  const xyzVwap = vwap(xyz, qty), ioVwap = vwap(io, qty);
  if (!xyzVwap || !ioVwap) return null;
  return { qty: native(qty), xyzVwap, ioVwap, grossBps: ((buyXyz ? ioVwap / xyzVwap : xyzVwap / ioVwap) - 1) * 10_000 };
}

function quote(symbol: string, legs: unknown[], now: number) {
  const a = book(legs[0], `xyz:${symbol}`), b = book(legs[1], `io:${symbol}`);
  const validUntil = a && b ? Math.min(a.at, b.at) + BOOK_TTL_MS : null;
  const meta = { symbol, xyzAt: a?.at ?? null, ioAt: b?.at ?? null, validUntil, clipUsdAtTop: CLIP_USD };
  const gap = !a || !b ? 'invalidBook' : Math.max(a.at, b.at) > now ? 'future' : now >= validUntil! ? 'stale'
    : Math.abs(a.at - b.at) > 1_000 ? 'skew' : null;
  const buyXyzSellIo = a && b && !gap ? direction(a.asks, b.bids, true) : null;
  const sellXyzBuyIo = a && b && !gap ? direction(a.bids, b.asks, false) : null;
  return { ...meta, gap: gap ?? (buyXyzSellIo && sellXyzBuyIo ? null : 'depth'), buyXyzSellIo, sellXyzBuyIo };
}

async function positions(dex: 'xyz' | 'io', user: string | undefined, request: InfoRequest) {
  if (!user) return null;
  const state = record(await request({ type: 'clearinghouseState', dex, user }));
  const at = time(state?.time), values = new Map<string, bigint>();
  if (!at || !Array.isArray(state?.assetPositions)) throw new ReferenceDataError('账户快照无效');
  for (const item of state.assetPositions) {
    const pos = record(record(item)?.position);
    if (typeof pos?.coin !== 'string') throw new ReferenceDataError('缺少持仓标的');
    if (!pos.coin.startsWith(`${dex}:`)) continue;
    const symbol = pos.coin.slice(dex.length + 1), qty = units(pos.szi);
    if (!symbolPattern.test(symbol) || qty === null || values.has(symbol)) throw new ReferenceDataError('无效或重复的持仓');
    values.set(symbol, qty);
  }
  if (state.assetPositions.length && !values.size) throw new ReferenceDataError('持仓快照与请求场所不符');
  return { at, values };
}

type Positions = Awaited<ReturnType<typeof positions>>;
function accounts(a: Positions, b: Positions, now: number) {
  if (!a && !b) return null;
  const gap = !a || !b ? 'missingLeg' : Math.max(a.at, b.at) > now ? 'future' : now - Math.min(a.at, b.at) >= 30_000 ? 'stale'
    : Math.abs(a.at - b.at) > 5_000 ? 'skew' : null;
  const symbols = new Set([...(a?.values.keys() ?? []), ...(b?.values.keys() ?? [])]);
  const rows = [...symbols].sort().map(symbol => {
    const xyz = a?.values.get(symbol) ?? 0n, io = b?.values.get(symbol) ?? 0n;
    return { symbol, xyz: a ? native(xyz) : null, io: b ? native(io) : null, imbalance: gap ? null : native(xyz + io) };
  });
  return { xyzAt: a?.at ?? null, ioAt: b?.at ?? null, gap, rows };
}

function kind({ before, after }: ReferenceEvent) {
  if (!before) return 'open';
  if (!after) return 'close';
  if (before * after < 0) return 'flip';
  return Math.abs(after) > Math.abs(before) ? 'add' : 'reduce';
}

/** 单次只读观察。定时器只触发采样，历史成交不论新旧均不能转成下单信号。 */
export async function observe(settings: Settings, request: InfoRequest = requestInfo) {
  if ([settings.xyz, settings.io].some(v => v !== undefined && !/^0x[0-9a-fA-F]{40}$/.test(v))) throw new ReferenceDataError('公开地址格式无效');
  const to = Date.now(), from = to - 86_400_000;
  const { fills, funding, coverage } = await readHistory(settings.reference, from, to, request);
  const { events, summary } = analyzeInventory(fills, funding);
  const bySymbol = Object.entries(summary.bySymbol).map(([symbol, s]) => {
    if (!symbolPattern.test(symbol)) throw new ReferenceDataError('无效的参考标的');
    return { symbol, events: s.events, unmatchedFills: s.unmatchedFills, unmatched: s.unmatched,
      chainBreaks: s.chainBreaks, lastBreakAt: s.lastBreakAt, reduceOnlyTail: s.reduceOnlyTail };
  });
  const latest = events.toReversed();
  const symbols = [...new Set(latest.map(e => e.symbol))].slice(0, 2);
  const [a, b, books] = await Promise.all([
    positions('xyz', settings.xyz, request), positions('io', settings.io, request),
    Promise.all(symbols.map(symbol => Promise.all(['xyz', 'io'].map(dex => request({ type: 'l2Book', coin: `${dex}:${symbol}` }))))),
  ]);
  // 两腿和账户应答可能先后返回，以所有查询完成时的时钟判过期。
  const observedAt = Date.now();
  const recent = latest.slice(0, 10).map(e => ({
    at: e.at, ageMs: observedAt - e.at, symbol: e.symbol, kind: kind(e), xyzSide: e.after > e.before ? 'buy' : 'sell', reduceOnly: e.reduceOnly,
  }));
  return {
    observedAt, from, to, readOnly: true, followAllowed: false, coverage, orders: summary.orders,
    reduceOnlyTail: summary.reduceOnlyTail, bySymbol, recent, accounts: accounts(a, b, observedAt),
    quotes: symbols.map((symbol, i) => quote(symbol, books[i], observedAt)),
  };
}
