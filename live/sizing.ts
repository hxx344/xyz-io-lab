export type Dex = 'xyz' | 'io';
export type Pair<T> = Record<Dex, T>;
export type Book = { time: number; at: number; bid: string; ask: string; bidSize: string; askSize: string };
export type Market = { asset: number; szDecimals: number };
export type Capacity = {
  leverage: number;
  availableToTrade: [string, string];
  maxTradeSzs: [string, string];
  markPx: string;
};
export type Planned = { dex: Dex; asset: number; buy: boolean; size: string; price: string; reduceOnly: boolean };

const SCALE = 100_000_000n;
const BPS = 10_000n;
const ENTRY_BPS = 5n;
const EXIT_BPS = [ENTRY_BPS, 15n, 30n] as const;
// 测试在计费上预留每笔 30 bp，不套用增长模式优惠。最终损益始终按逐笔实际费用核算。
const FEE_BPS = 30n;
const HEADROOM_BPS = 10n;

// Only positive capacity ceilings may discard sub-unit digits from activeAssetData.
function decimal(s: string, ceiling = false): bigint {
  const parts = typeof s === 'string' && s.length <= 128 && /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(s);
  if (!parts) throw new Error('INVALID_DECIMAL');
  const [, sign, whole, fraction = ''] = parts;
  if (ceiling ? sign === '-' : /[1-9]/.test(fraction.slice(8))) throw new Error('INVALID_DECIMAL');
  const units = BigInt(whole) * SCALE + BigInt(fraction.slice(0, 8).padEnd(8, '0'));
  return sign === '-' ? -units : units;
}

export function parseUnits(s: string): bigint {
  return decimal(s);
}

export function formatUnits(n: bigint): string {
  if (typeof n !== 'bigint') throw new Error('INVALID_DECIMAL');
  const units = n < 0n ? -n : n;
  const fraction = String(units % SCALE).padStart(8, '0').replace(/0+$/, '');
  return (n < 0n ? '-' : '') + String(units / SCALE) + (fraction ? '.' + fraction : '');
}

function lot(market: Market): bigint {
  if (!Number.isSafeInteger(market?.asset) || market.asset < 0 ||
      !Number.isInteger(market.szDecimals) || market.szDecimals < 0 || market.szDecimals > 6) {
    throw new Error('INVALID_MARKET');
  }
  return 10n ** BigInt(8 - market.szDecimals);
}

function quotes(book: Book, now: number) {
  if (![now, book?.at, book?.time].every(t => Number.isSafeInteger(t) && t > 0) ||
      [now - book.time, now - book.at, book.at - book.time].some(age => age < -250 || age > 2_000)) {
    throw new Error('STALE_BOOK');
  }
  const bid = parseUnits(book.bid), ask = parseUnits(book.ask);
  if (bid <= 0n || bid >= ask) throw new Error('INVALID_BOOK');
  return { bid, ask };
}

function ceilDiv(n: bigint, d: bigint): bigint {
  return (n + d - 1n) / d;
}

// Round toward the book: a buy may never exceed the budget, nor a sell fall below it.
function limit(quote: bigint, market: Market, buy: boolean, slipBps: bigint): bigint {
  const raw = quote * (BPS + (buy ? slipBps : -slipBps));
  // Perps allow 5 significant figures and 6 - szDecimals decimal places. Integers are exempt.
  const digits = (raw / BPS).toString().length;
  const decimals = Math.max(0, Math.min(6 - market.szDecimals, 5 + 8 - digits));
  const tick = 10n ** BigInt(8 - decimals);
  const price = (buy ? raw / (BPS * tick) : ceilDiv(raw, BPS * tick)) * tick;
  if (buy ? price < quote : price > quote) throw new Error('UNMARKETABLE_LIMIT');
  return price;
}

// 独立阶梯策略没有追价预算。原始顶档必须满足交易所报价精度，不能因截位变成无效限价。
export function topLimit(book: Book, market: Market, buy: boolean): string {
  return formatUnits(limit(parseUnits(buy ? book.ask : book.bid), market, buy, 0n));
}

export function planEntry(input: {
  now: number; freeUsdc: string; markets: Pair<Market>; books: Pair<Book>; capacity: Pair<Capacity>;
}): { orders: [Planned, Planned]; cap: string; estimatedLoss: string } {
  if (!input?.markets || !input.books || !input.capacity) throw new Error('INVALID_INPUT');
  const { now, freeUsdc, markets, books, capacity } = input;
  const cash = parseUnits(freeUsdc);
  const limits = [capacity.xyz, capacity.io].flatMap(v => {
    if (!Array.isArray(v?.availableToTrade) || v.availableToTrade.length !== 2) throw new Error('INSUFFICIENT_CAPACITY');
    return v.availableToTrade.map(n => decimal(n, true));
  });
  const available = limits.reduce((a, b) => a < b ? a : b, cash);
  const cap = available * 150n / BPS;
  if (cap < 10n * SCALE) throw new Error(available < cash ? 'INSUFFICIENT_CAPACITY' : 'NOTIONAL_TOO_SMALL');
  const entry = (dex: Dex) => {
    const market = markets[dex], step = lot(market);
    const { bid, ask } = quotes(books[dex], now);
    const available = capacity[dex];
    if (available?.leverage !== 1) throw new Error('INVALID_LEVERAGE');
    const mark = parseUnits(available.markPx);
    if (mark <= 0n) throw new Error('INVALID_MARK');
    return { dex, step, bid, ask, mark, buy: limit(ask, market, true, ENTRY_BPS), sell: limit(bid, market, false, ENTRY_BPS) };
  };
  const x = entry('xyz'), i = entry('io');
  if (markets.xyz.asset === markets.io.asset) throw new Error('INVALID_MARKET');
  if (Math.abs(books.xyz.time - books.io.time) > 1_000 || Math.abs(books.xyz.at - books.io.at) > 1_000) {
    throw new Error('BOOK_SKEW');
  }

  // Shared balance counted once. Leave room above both asks, limits and marks for sell price improvement.
  const peak = [x.buy, i.buy, x.mark, i.mark].reduce((a, b) => a > b ? a : b);
  const step = x.step > i.step ? x.step : i.step;
  const qty = cap * SCALE * BPS / (peak * (BPS + HEADROOM_BPS) * step) * step;
  const size = formatUnits(qty);
  const xyzBuy = i.bid - x.ask >= x.bid - i.ask;

  const order = (leg: typeof x, buy: boolean): Planned => {
    const { dex } = leg;
    const { availableToTrade, maxTradeSzs } = capacity[dex];
    const { bidSize, askSize } = books[dex];
    if (qty * (buy ? leg.ask : leg.sell) < 10n * SCALE * SCALE) throw new Error('NOTIONAL_TOO_SMALL');
    if (parseUnits(bidSize) < qty || parseUnits(askSize) < qty) throw new Error('INSUFFICIENT_DEPTH');
    if (!Array.isArray(availableToTrade) || !Array.isArray(maxTradeSzs) ||
        availableToTrade.length !== 2 || maxTradeSzs.length !== 2 ||
        [0, 1].some(k => decimal(availableToTrade[k], true) * SCALE < qty * peak || decimal(maxTradeSzs[k], true) < qty)) {
      throw new Error('INSUFFICIENT_CAPACITY');
    }
    return { dex, asset: markets[dex].asset, buy, size, price: formatUnits(buy ? leg.buy : leg.sell), reduceOnly: false };
  };
  const orders: [Planned, Planned] = [order(x, xyzBuy), order(i, !xyzBuy)];

  // First exit uses the entry tolerance, so each venue crosses both limits and pays both fees.
  const cost = (x.buy - x.sell + i.buy - i.sell) * BPS + (x.buy + x.sell + i.buy + i.sell) * FEE_BPS;
  const loss = ceilDiv(cost * qty, SCALE * BPS);
  if (loss >= SCALE) throw new Error('LOSS_LIMIT');
  return { orders, cap: formatUnits(cap), estimatedLoss: formatUnits(loss) };
}

export function planExit(dex: Dex, market: Market, book: Book, now: number, signedQty: string, attempt: number, slipBpsOverride?: bigint): Planned {
  if (dex !== 'xyz' && dex !== 'io') throw new Error('INVALID_MARKET');
  let slipBps: bigint;
  if (slipBpsOverride !== undefined) {
    if (typeof slipBpsOverride !== 'bigint' || slipBpsOverride < 0n || slipBpsOverride > 200n) throw new Error('INVALID_ATTEMPT');
    slipBps = slipBpsOverride;
  } else {
    if (!Number.isInteger(attempt) || attempt < 0 || attempt >= EXIT_BPS.length) throw new Error('INVALID_ATTEMPT');
    slipBps = EXIT_BPS[attempt];
  }
  const step = lot(market);
  const signed = parseUnits(signedQty);
  const buy = signed < 0n;
  const qty = (buy ? -signed : signed) / step * step;
  if (qty === 0n) throw new Error('INVALID_POSITION');
  const { bid, ask } = quotes(book, now);
  const price = limit(buy ? ask : bid, market, buy, slipBps);
  return { dex, asset: market.asset, buy, size: formatUnits(qty), price: formatUnits(price), reduceOnly: true };
}

// 确认仓位属于本轮、但两种盘口都失效时，按本轮实际成交价发只减仓 IOC。
// 不把成交价冒充盘口，最大偏移与普通减险共用上限，禁止扩大净仓。
export function fromEntryFill(dex: Dex, market: Market, price: string, signedQty: string, attempt: number, slipBpsOverride?: bigint): Planned {
  let slipBps: bigint;
  if (slipBpsOverride !== undefined) {
    if (typeof slipBpsOverride !== 'bigint' || slipBpsOverride < 0n || slipBpsOverride > 200n) throw new Error('INVALID_ATTEMPT');
    slipBps = slipBpsOverride;
  } else {
    if (!Number.isInteger(attempt) || attempt < 0 || attempt >= EXIT_BPS.length) throw new Error('INVALID_ATTEMPT');
    slipBps = EXIT_BPS[attempt];
  }
  const anchor = parseUnits(price), signed = parseUnits(signedQty);
  const step = lot(market), buy = signed < 0n;
  const qty = (buy ? -signed : signed) / step * step;
  if (anchor <= 0n || !qty) throw new Error('INVALID_POSITION');
  const px = limit(anchor, market, buy, slipBps);
  return { dex, asset: market.asset, buy, price: formatUnits(px), size: formatUnits(qty), reduceOnly: true };
}
