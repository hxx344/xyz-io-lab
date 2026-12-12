import { check, dexes, type Group, type Intent } from '../live/common.ts';
import { parseUnits, formatUnits, planEntry, planExit, topLimit, type Book, type Market, type Pair, type Planned } from '../live/sizing.ts';
import type { availability } from '../live/venue.ts';
import { spreads, type BandRow, type Bands } from '../src/reference-replay.ts';

export type Side = 'sellXyz' | 'buyXyz';
export type Cycle = { intent: Intent; side: Side; bands: Bands; rescues: number; lastMiss?: Group };
export type Signal = { kind: 'open' | 'close'; side: Side; level: number; threshold: number; bands: Bands };
export const opposite = (side: Side) => side === 'buyXyz' ? 'sellXyz' : 'buyXyz';
// 比率转 bp 后，消除二进制表示对恰好到档的末位影响。
const reached = (edge: number, target: number) => edge + 1e-10 >= target;

export function levels(c: Cycle) {
  const orders = c.intent.groups.filter(g => !g.notSent);
  const sizes = orders.filter(g => g.kind === 'entry').map(g => g.orders[0].size);
  const closed = orders.length - sizes.length;
  return { sizes, closed, layers: sizes.length - closed };
}
export function eligible(row: BandRow, now: number) {
  return row.symbol === 'NVDA' && row.observedAt !== null && row.sourceAt !== null &&
    row.sourceAt <= row.observedAt && row.observedAt <= now && now - row.sourceAt < 2000 &&
    row.sellXyz !== null && row.buyXyz !== null && [row.sellXyz, row.buyXyz].every(v => Number.isFinite(v) && Math.abs(v) <= 1000);
}
export function decide(row: BandRow, current: Cycle | null, now: number, allow: boolean): Signal | null {
  if (!eligible(row, now)) return null;
  const bands = current?.bands ?? row.bands;
  if (!bands) return null;
  const { open, close } = bands;
  check(open.length === close.length && open.length >= 1 && open.length <= 3 &&
    [open,close].every(arr => arr.every((v,i) => Number.isFinite(v) && v > 0 && v <= 1000 && (!i || v > arr[i-1]))) &&
    close.at(-1)! < open[0], 'BAD_BANDS');
  const side = current?.side ?? (row.sellXyz! > row.buyXyz! ? 'sellXyz' : 'buyXyz');
  const { layers, closed } = current ? levels(current) : { layers: 0, closed: 0 };
  if (current && layers > 0 && reached(row[opposite(side)]!, close[closed])) {
    return { kind: 'close', side: opposite(side), level: closed, threshold: close[closed], bands };
  }
  if (!allow || !row.bands || row.samples < 30 || closed || layers >= open.length || !reached(row[side]!,open[layers])) return null;
  return { kind: 'open', side, level: layers, threshold: open[layers], bands };
}

// 只按四笔各 1 bp 计现金费。假定平仓买入名义与开仓相同，连卖腿价差上的费用也计入。
// 这只是首个平档的条件测算，不保证能平仓，也不预测资金费。
export function coversFees(openBp: number, exitBp: number) {
  return (openBp + exitBp) * 9999 > 40000;
}
function checkCash(orders: Planned[], exitBp: number) {
  const buy = parseUnits(orders.find(o => o.buy)!.price);
  const sell = parseUnits(orders.find(o => !o.buy)!.price);
  const cents = BigInt(Math.floor(exitBp * 100 + 1e-8));
  const gross = (sell - buy) * 1_000_000n + cents * buy;
  check(gross * 9999n > buy * 4_000_000n, 'CASH_COST');
}
export function prepare(signal: Signal, current: Cycle | null, books: Pair<Book>, markets: Pair<Market>,
  now: number, funds: Awaited<ReturnType<typeof availability>> | null, cash: bigint) {
  const x = books.xyz, i = books.io;
  const spread = spreads(Number(x.bid), Number(x.ask), Number(i.bid), Number(i.ask));
  check(reached(spread[signal.side],signal.threshold) && spread[signal.side] <= 1000, 'MOVED');
  let orders: Planned[];
  if (signal.kind === 'open') {
    check(funds && signal.level < 3, 'INVALID_SIZE');
    const freeUsdc = parseUnits(funds.freeUsdc) > parseUnits('800') ? '800' : funds.freeUsdc;
    const entry = planEntry({ now, freeUsdc, books, markets, capacity: funds.capacity });
    check(cash - parseUnits(entry.estimatedLoss) > -parseUnits('1'), 'LOSS_LIMIT');
    orders = entry.orders;
  } else {
    check(current, 'NO_POSITION');
    const { sizes, layers } = levels(current);
    const qty = parseUnits(sizes[layers - 1]);
    orders = dexes.map(d => {
      const buy = (d === 'xyz') === (signal.side === 'buyXyz');
      check(parseUnits(buy ? books[d].askSize : books[d].bidSize) >= qty, 'INSUFFICIENT_DEPTH');
      return planExit(d, markets[d], books[d], now, formatUnits(buy ? -qty : qty), 0);
    });
  }
  check(orders[0].buy === (signal.side === 'buyXyz') && orders[1].buy !== orders[0].buy, 'SIDE_CHANGED');
  // 两腿以全部委托量复核深度，正常限价不向外偏移，异常减险另走原有保护。
  const limited = orders.map(o => ({ ...o, price: topLimit(books[o.dex], markets[o.dex], o.buy) }));
  if (signal.kind === 'open') checkCash(limited, signal.bands.close[0]);
  return limited;
}
