import { account, both, check, coin, decimal, dexes, integer, list, parallel, record,
  type Fill, type Info, type Position } from './common.ts';
import { formatUnits, parseUnits, type Book, type Capacity, type Dex, type Market, type Pair } from './sizing.ts';

export async function markets(info: Info, symbol = 'NVDA') {
  const [all, meta] = await Promise.all([info({ type: 'perpDexs' }), parallel(dex => info({ type: 'meta', dex }))]);
  const dexs = list(all);
  check(dexs[0] === null, 'NO_MAIN_DEX');
  return both((dex): Market => {
    const indices = dexs.flatMap((row, i) => i && row && record(row).name === dex ? [i] : []);
    const data = record(meta[dex]);
    const symbols = list(data.universe);
    const matches = symbols.flatMap((value, i) => record(value).name === coin(dex, symbol) ? [i] : []);
    check(indices.length === 1 && indices[0] < 9990 && matches.length === 1 && matches[0] < 10000
      && data.collateralToken === 0, 'MARKET_MISMATCH');
    const instrument = record(symbols[matches[0]]);
    const szDecimals = integer(instrument.szDecimals);
    check(szDecimals <= 6 && [false, undefined].includes(instrument.isDelisted as boolean | undefined), 'MARKET_CLOSED');
    return { asset: 100000 + indices[0] * 10000 + matches[0], szDecimals };
  });
}

export async function agentExpiry(info: Info, user: string, agent: string, now: () => number) {
  check(account(user) === user && account(agent) === agent && agent !== user, 'API_WALLET_REQUIRED');
  const [role, agents, owner] = await Promise.all([
    info({ type: 'userRole', user: agent }), info({ type: 'extraAgents', user }), info({ type: 'userRole', user }),
  ]);
  check(record(owner).role === 'user', 'PRIMARY_ACCOUNT_REQUIRED');
  const r = record(role);
  check(r.role === 'agent' && account(record(r.data).user) === user, 'AGENT_OWNER_MISMATCH');
  const named = list(agents).map(v => record(v)).filter(v => account(v.address) === agent);
  check(named.length <= 1, 'DUPLICATE_AGENT');
  let expiry: unknown;
  if (named.length) expiry = named[0].validUntil;
  else {
    const main = record(await info({ type: 'webData2', user }));
    check(account(main.user) === user && account(main.agentAddress) === agent, 'AGENT_NOT_LISTED');
    expiry = main.agentValidUntil;
  }
  const until = integer(expiry);
  check(until > now() + 120_000, 'AGENT_EXPIRING');
  return until;
}

export function freeBalance(raw: unknown) {
  const balances = list(record(raw).balances).map(row => record(row));
  const matching = balances.filter(b => b.coin === 'USDC' || b.token === 0);
  check(matching.length === 1 && matching[0].coin === 'USDC' && matching[0].token === 0, 'USDC_REQUIRED');
  const total = parseUnits(decimal(matching[0].total)), hold = parseUnits(decimal(matching[0].hold));
  check(total >= hold && hold >= 0n, 'INVALID_HOLD');
  return formatUnits(total - hold);
}

export type MarginMode = 'cross' | 'isolated';
export type ActiveCapacity = Capacity & {mode: MarginMode};
export function capacity(raw: unknown, user: string, dex: Dex, symbol = 'NVDA'): ActiveCapacity {
  const data = record(raw);
  check(account(data.user) === user && data.coin === coin(dex, symbol), 'CAPACITY_IDENTITY');
  const setting = record(data.leverage);
  check(setting.type === 'cross' || setting.type === 'isolated', 'LEVERAGE_MODE');
  const pair = (raw: unknown): [string, string] => {
    const values = list(raw);
    check(values.length === 2, 'CAPACITY_SHAPE');
    return [decimal(values[0]), decimal(values[1])];
  };
  return { mode: setting.type, leverage: integer(setting.value, 1), markPx: decimal(data.markPx),
    availableToTrade: pair(data.availableToTrade), maxTradeSzs: pair(data.maxTradeSzs) };
}

export const active = async (info: Info, user: string, dex: Dex, symbol = 'NVDA') =>
  capacity(await info({ type: 'activeAssetData', user, coin: coin(dex, symbol) }), user, dex, symbol);

// 此检查只提供修改设置前的可行性判断，不能为真实委托放宽杠杆约束。
export async function preflightAvailability(info: Info, user: string, symbol = 'NVDA') {
  const [mode, spot, quota, limits] = await Promise.all([
    info({ type: 'userAbstraction', user }), info({ type: 'spotClearinghouseState', user }),
    info({ type: 'userRateLimit', user }),
    parallel(dex => active(info, user, dex, symbol)),
  ]);
  check(mode === 'unifiedAccount', 'UNIFIED_REQUIRED');
  const q = record(quota);
  // 另计需要调整的盘，不占用实际入场时给撤单、过期请求和减险保留的额度。
  const remaining = integer(q.nRequestsCap) - integer(q.nRequestsUsed) + integer(q.nRequestsSurplus ?? 0);
  check(remaining >= 80 + dexes.filter(d => limits[d].leverage !== 1).length, 'LOW_REQUEST_BUDGET');
  return { freeUsdc: freeBalance(spot), capacity: limits };
}

export async function availability(info: Info, user: string, symbol = 'NVDA') {
  const funds = await preflightAvailability(info, user, symbol);
  check(dexes.every(d => funds.capacity[d].leverage === 1), 'LEVERAGE_NOT_ONE');
  return funds;
}

function optionalDecimal(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  try { return decimal(v); } catch { return null; }
}

export function liqDistancePct(pos: Pick<Position, 'liquidationPx' | 'liqDistPct'>, markPx?: number | null): number | null {
  if (pos.liquidationPx) {
    const liq = Number(pos.liquidationPx);
    if (Number.isFinite(liq) && liq > 0 && markPx && Number.isFinite(markPx) && markPx > 0) {
      return Math.abs(markPx - liq) / markPx * 100;
    }
  }
  return pos.liqDistPct ?? null;
}

export function position(state: unknown, orders: unknown, dex: Dex, now: number, entry: boolean, symbol = 'NVDA'): Position {
  const r = record(state);
  const time = integer(r.time, 1);
  check(now - time <= 3000 && time <= now + 500, 'OLD_POSITION');
  const all = list(r.assetPositions).map(v => record(record(v).position));
  const open = list(orders);
  // 原机授权时两个盘均无仓无单。任何其他仓位或在途单都阻止入场。
  if (entry) check(open.length === 0 && all.every(v => parseUnits(decimal(v.szi)) === 0n), 'NOT_FLAT');
  check(all.every(v => typeof v.coin === 'string' && v.coin.startsWith(dex + ':')), 'POSITION_DEX');
  const target = coin(dex, symbol);
  const matches = all.filter(p => p.coin === target);
  check(matches.length <= 1, 'DUPLICATE_POSITION');
  const qty = matches.length ? parseUnits(decimal(matches[0].szi)) : 0n;
  const ids: string[] = [];
  for (const value of open) {
    const order = record(value);
    check(typeof order.coin === 'string' && order.coin.startsWith(dex + ':'), 'ORDER_DEX');
    if (order.coin === target) {
      check(typeof order.cloid === 'string' && /^0x[\da-f]{32}$/.test(order.cloid), 'UNOWNED_ORDER');
      ids.push(order.cloid);
    }
  }
  const result: Position = { time, qty, open: ids };
  if (matches.length) {
    const p = matches[0];
    const liq = optionalDecimal(p.liquidationPx);
    const margin = optionalDecimal(p.marginUsed);
    const lev = p.leverage && typeof p.leverage === 'object' && !Array.isArray(p.leverage)
      ? (p.leverage as Record<string, unknown>).type : null;
    const levType = lev === 'cross' || lev === 'isolated' ? lev : null;
    if (liq !== null) result.liquidationPx = liq;
    if (margin !== null) result.marginUsed = margin;
    if (levType !== null) result.leverageType = levType;
    if (liq !== null && qty !== 0n) {
      const liqNum = Number(liq), val = optionalDecimal(p.positionValue), ent = optionalDecimal(p.entryPx);
      const impliedMark = val ? Math.abs(Number(val) / (Number(qty) / 1e8)) : ent ? Number(ent) : NaN;
      if (Number.isFinite(liqNum) && liqNum > 0 && Number.isFinite(impliedMark) && impliedMark > 0) {
        result.liqDistPct = Math.abs(impliedMark - liqNum) / impliedMark * 100;
      }
    }
  }
  return result;
}

export async function quiet(info: Info, user: string, from: number, symbol = 'NVDA') {
  const raw = list(await info({ type: 'userFillsByTime', user, startTime: from, aggregateByTime: false }));
  check(raw.length < 2000 && raw.every(row => {
    const value = record(row);
    return typeof value.coin === 'string' && !dexes.some(d => value.coin === coin(d, symbol));
  }), 'RECENT_ACTIVITY');
}

export function avoidFunding(now: number) {
  const ms = integer(now, 1) % 3_600_000;
  check(ms >= 5_000 && ms < 3_480_000, 'FUNDING_WINDOW');
}

export async function positions(info: Info, user: string, now: () => number, entry = false, independent = false, symbol = 'NVDA') {
  const data = await parallel(async dex => {
    const queries = Promise.all([
      info({ type: 'clearinghouseState', dex, user }), info({ type: 'frontendOpenOrders', dex, user }),
    ]).catch(() => undefined);
    if (!independent || entry) return queries;
    // 单盘无响应时，给另一盘保留补行情、落盘和最终复核所需的持仓有效期。
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([queries, new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), 1400);
      })]);
    } finally { clearTimeout(timer); }
  });
  const time = now();
  return both((d): Position => {
    try {
      const pair = data[d];
      check(pair, 'POSITION_UNAVAILABLE');
      return position(pair[0], pair[1], d, time, entry, symbol);
    } catch (e) {
      if (!independent || entry) throw e;
      return { time: 0, qty: 0n, open: [], unavailable: true };
    }
  });
}

export type VenuePairContext = {
  at: number;
  aMark: number | null; bMark: number | null;
  aOracle: number | null; bOracle: number | null;
  aFund: number | null; bFund: number | null;
  aIsolated: boolean; bIsolated: boolean;
  aGrowth: boolean; bGrowth: boolean;
};

// 轻量只读获取两盘实时资金费、标记价、预言机价与逐仓标志，异常时返回 null 不阻断主循环。
export async function pairContext(info: Info, symbol = 'NVDA', now: () => number = Date.now): Promise<VenuePairContext | null> {
  try {
    const raw = await parallel(dex => info({ type: 'metaAndAssetCtxs', dex }));
    const parseLeg = (dex: Dex) => {
      const tuple = list(raw[dex]);
      if (tuple.length < 2) return null;
      const universe = list(record(tuple[0]).universe), ctxs = list(tuple[1]);
      const target = coin(dex, symbol);
      const idx = universe.findIndex(v => record(v).name === target);
      if (idx < 0 || idx >= ctxs.length) return null;
      const u = record(universe[idx]), c = record(ctxs[idx]);
      const num = (v: unknown) => {
        if (typeof v !== 'string') return null;
        const n = Number(v);
        return Number.isFinite(n) ? n : null;
      };
      const mark = num(c.markPx), oracle = num(c.oraclePx), fund = num(c.funding);
      return {
        mark: mark !== null && mark > 0 ? mark : null,
        oracle: oracle !== null && oracle > 0 ? oracle : null,
        fund,
        isolated: u.onlyIsolated === true || u.marginMode === 'noCross' || u.marginMode === 'strictIsolated',
        growth: u.growthMode === 'enabled',
      };
    };
    const a = parseLeg('xyz'), b = parseLeg('io');
    if (!a || !b) return null;
    return {
      at: now(), aMark: a.mark, bMark: b.mark, aOracle: a.oracle, bOracle: b.oracle,
      aFund: a.fund, bFund: b.fund, aIsolated: a.isolated, bIsolated: b.isolated,
      aGrowth: a.growth, bGrowth: b.growth,
    };
  } catch { return null; }
}

export function top(value: unknown, dex: Dex, at: number): Book {
  const r = record(value);
  check(r.coin === coin(dex), 'BAD_BOOK_ID');
  const levels = list(r.levels);
  check(levels.length === 2, 'BOOK_SIDES');
  const [bid, ask] = levels.map(side => record(list(side)[0], 'EMPTY_BOOK'));
  return { at, time: integer(r.time, 1), bid: decimal(bid.px), ask: decimal(ask.px),
    bidSize: decimal(bid.sz), askSize: decimal(ask.sz) };
}

export function fill(raw: unknown, symbol = 'NVDA'): Fill {
  const v = record(raw);
  check((v.coin === coin('io', symbol) || v.coin === coin('xyz', symbol)) && (v.side === 'B' || v.side === 'A')
    && v.feeToken === 'USDC' && !v.liquidation, 'INVALID_FILL');
  const result = {
    coin: v.coin, side: v.side, oid: integer(v.oid, 1), tid: integer(v.tid), time: integer(v.time, 1),
    sz: decimal(v.sz), px: decimal(v.px), fee: decimal(v.fee), startPosition: decimal(v.startPosition),
    closedPnl: decimal(v.closedPnl),
  } satisfies Fill;
  check(parseUnits(result.sz) > 0n && parseUnits(result.px) > 0n, 'INVALID_FILL');
  return result;
}

export async function funding(info: Info, user: string, from: number, end: number) {
  // 断线恢复跨过整点时，无法由一页流水证明已经完整结算，损益留空。
  check(Math.floor(from / 3_600_000) === Math.floor(end / 3_600_000), 'UNCERTAIN_SETTLEMENT');
  const rows = list(await info({ type: 'userFunding', user, startTime: from, endTime: end }));
  check(rows.length < 500, 'FUNDING_TRUNCATED');
  for (const row of rows) {
    const value = record(row), delta = record(value.delta);
    check(typeof delta.coin === 'string' && delta.type === 'funding', 'BAD_FUNDING');
    if (!dexes.some(d => coin(d) === delta.coin)) continue;
    // 同一非结算窗口出现此标的资金费时也不能断言属于本轮。
    throw Error('UNEXPECTED_FUNDING');
  }
  return 0n;
}

export function sameMarkets(a: Pair<Market>, b: Pair<Market>) {
  return dexes.every(d => a[d].asset === b[d].asset && a[d].szDecimals === b[d].szDecimals);
}
