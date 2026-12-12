import { check, dexes, type Group, type Intent } from '../live/common.ts';
import { parseUnits, formatUnits, planEntry, planExit, type Book, type Market, type Pair, type Planned } from '../live/sizing.ts';
import type { availability } from '../live/venue.ts';
import { spreads, type BandRow, type Bands } from '../src/reference-replay.ts';

export type Side = 'sellXyz' | 'buyXyz';
export type Cycle = { intent: Intent; side: Side; bands: Bands; rescues: number; lastMiss?: Group };
export type Signal = { kind: 'open' | 'close'; side: Side; level: number; threshold: number; bands: Bands };
export const opposite = (side: Side) => side === 'buyXyz' ? 'sellXyz' : 'buyXyz';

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
  if (!bands || (!current && row.samples < 30)) return null;
  const { open, close } = bands;
  check([open,close].every(arr => arr.length === 3 && arr.every((v,i) =>
    Number.isFinite(v) && v > 0 && v < 1000 && (!i || v > arr[i-1]))) &&
    open.every((v,i) => v >= 8 + i) && close[2] < open[0], 'BAD_BANDS');
  const side = current?.side ?? (row.sellXyz! > row.buyXyz! ? 'sellXyz' : 'buyXyz');
  const { layers, closed } = current ? levels(current) : { layers: 0, closed: 0 };
  if (current && layers > 0 && row[opposite(side)]! >= close[closed]) {
    return { kind: 'close', side: opposite(side), level: closed, threshold: close[closed], bands };
  }
  if (!allow || closed || layers >= 3 || row[side]! < open[layers]) return null;
  return { kind: 'open', side, level: layers, threshold: open[layers], bands };
}

// 取整向盘口内侧，每腿最多让 1 bp；若最小变动超过偏移则只吃顶档。
function price(order: Planned, book: Book, market: Market) {
  const quote = parseUnits(order.buy ? book.ask : book.bid);
  const tick = 10n ** BigInt(Math.max(2 + market.szDecimals, quote.toString().length - 5));
  const move = quote / (10000n * tick) * tick;
  return formatUnits(quote + (order.buy ? move : -move));
}
export function prepare(signal: Signal, current: Cycle | null, books: Pair<Book>, markets: Pair<Market>,
  now: number, funds: Awaited<ReturnType<typeof availability>> | null, cash: bigint) {
  const x = books.xyz, i = books.io;
  const spread = spreads(Number(x.bid), Number(x.ask), Number(i.bid), Number(i.ask));
  check(spread[signal.side] >= signal.threshold && spread[signal.side] <= 1000, 'MOVED');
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
  return orders.map(o => ({ ...o, price: price(o, books[o.dex], markets[o.dex]) }));
}
