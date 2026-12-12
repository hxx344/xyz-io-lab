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
