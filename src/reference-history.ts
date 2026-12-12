import { ReferenceDataError } from './reference-types.ts';
import type { FundingPoint, ReferenceFill, ReferenceFunding } from './reference-types.ts';

type Row = Record<string, unknown>;
export type InfoRequest = (body: Row) => Promise<unknown>;
const HOUR = 3_600_000;
const MAX_BYTES = 4 * 1024 * 1024;
const SYMBOL = /^[a-zA-Z0-9._-]{1,32}$/;

/** 固定只读入口。错误信息不带地址、请求体或原始应答。 */
export async function requestInfo(body: Row): Promise<unknown> {
  const response = await fetch('https://api.hyperliquid.xyz/info', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(12_000),
  }).catch(() => { throw new ReferenceDataError('Hyperliquid 公开查询失败或超时'); });
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => {});
    throw new ReferenceDataError(`Hyperliquid 公开查询 HTTP ${response.status}`);
  }
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > MAX_BYTES) throw new ReferenceDataError();
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
  } catch {
    throw new ReferenceDataError('Hyperliquid 应答异常、超时或超过 4 MiB');
  }
}

function checkRange(from: number, to: number) {
  if (![from, to].every(Number.isSafeInteger) || from < 0 || to <= from || to - from > 7 * 24 * HOUR) {
    throw new RangeError('查询须为不超过七天的有效毫秒区间');
  }
}

function record(value: unknown): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ReferenceDataError('历史记录格式无效');
  return value as Row;
}

function list(value: unknown): Row[] {
  if (!Array.isArray(value)) throw new ReferenceDataError('历史应答缺少列表');
  return value.map(record);
}

function integer(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new ReferenceDataError('历史时间或编号无效');
  return value;
}

function decimal(value: unknown) {
  const n = typeof value === 'string' && /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value.trim()) ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) throw new ReferenceDataError('历史数值缺失或无效');
  return n;
}

function supported(coin: unknown): coin is string {
  if (typeof coin !== 'string' || !coin) throw new ReferenceDataError('历史记录缺少合约名');
  if (!/^(xyz|io):/.test(coin)) return false;
  if (!SYMBOL.test(coin.slice(coin.indexOf(':') + 1))) throw new ReferenceDataError('历史合约名无效');
  return true;
}

// 仅比较按固定字段重建的记录，不能按时间去掉同一毫秒的其他成交。
function append<K extends string | number, T>(map: Map<K, T>, key: K, item: NoInfer<T>) {
  if (map.has(key) && JSON.stringify(map.get(key)) !== JSON.stringify(item)) throw new ReferenceDataError('历史重复记录数据冲突');
  map.set(key, item);
}

// API 两端均含，最多 500 个区块。成交另有每页 2000 笔限制。
// 下一页重读边界区块，按原始全市场记录推进；单毫秒满页时不能跳过该毫秒。
async function pages(request: InfoRequest, query: Row, from: number, to: number, limit: number, visit: (row: Row, at: number) => void) {
  let startTime = from;
  for (let page = 1; page <= 24; page++) {
    const batch = list(await request({ ...query, startTime, endTime: to - 1 }));
    const blocks = new Set<number>();
    let newest = startTime;
    for (const row of batch) {
      const at = integer(row.time);
      blocks.add(at);
      if (at < startTime || at >= to) continue;
      newest = Math.max(newest, at);
      visit(row, at);
    }
    if (page > 1 && !blocks.has(startTime)) throw new ReferenceDataError('历史分页边界缺失，无法确认完整性');
    if (batch.length < limit && blocks.size < 500) return page;
    if (newest <= startTime) throw new ReferenceDataError('历史分页未前进，无法确认完整性');
    startTime = newest;
  }
  throw new ReferenceDataError('历史查询超过分页上限');
}

export async function readHistory(user: string, from: number, to: number, request: InfoRequest = requestInfo) {
  checkRange(from, to);
  if (!/^0x[0-9a-fA-F]{40}$/.test(user)) throw new ReferenceDataError('公开地址格式无效');
  const fills = new Map<string, ReferenceFill>(), funding = new Map<string, ReferenceFunding>();
  const allTrades = new Set<string>();
  let observed = false;
  // 多读至多一天的前缀，只用来核实查询起点仍在账户的最近 10000 笔以内。
  const probeFrom = Math.max(0, from - 24 * HOUR);
  const fillPages = await pages(request, { type: 'userFillsByTime', user, aggregateByTime: false }, probeFrom, to, 2000, (r, at) => {
    const tid = integer(r.tid), coin = r.coin, include = supported(coin);
    if (at <= from) observed = true;
    if (at < from) return;
    const key = `${coin}:${tid}`;
    allTrades.add(key);
    if (allTrades.size >= 10_000) throw new ReferenceDataError('触及账户最近 10000 笔成交上限，历史可能截断');
    if (!include) return;
    const price = decimal(r.px), qty = decimal(r.sz), feeUsd = decimal(r.fee);
    if (price <= 0 || qty <= 0 || (r.side !== 'B' && r.side !== 'A')) throw new ReferenceDataError('历史成交价量或方向无效');
    if (feeUsd !== 0 && (typeof r.feeToken !== 'string' || r.feeToken.trim() !== 'USDC')) throw new ReferenceDataError('历史手续费无法按 USDC 计价');
    append(fills, key, {
      coin, at, oid: integer(r.oid), tid, price, qty, side: r.side === 'B' ? 'buy' : 'sell',
      pos: decimal(r.startPosition), feeUsd, realizedPnlUsd: decimal(r.closedPnl), reduceOnly: null,
    });
  });
  const fundingPages = await pages(request, { type: 'userFunding', user }, from, to, 500, (r, at) => {
    const d = record(r.delta);
    if (d.type !== undefined && d.type !== 'funding') return;
    if (!supported(d.coin)) return;
    append(funding, `${d.coin}:${at}`, {
      coin: d.coin, at, pos: decimal(d.szi), rate: decimal(d.fundingRate), amountUsd: decimal(d.usdc),
    });
  });
  const orders = list(await request({ type: 'historicalOrders', user }));
  const flags = new Map<string, boolean | null>();
  for (const item of orders) {
    const order = record(item.order);
    if (!supported(order.coin)) continue;
    const key = `${order.coin}:${integer(order.oid)}`;
    const flag = typeof order.reduceOnly === 'boolean' ? order.reduceOnly : null;
    flags.set(key, flags.has(key) && flags.get(key) !== flag ? null : flag);
  }
  for (const f of fills.values()) f.reduceOnly = flags.get(`${f.coin}:${f.oid}`) ?? null;
  // 旧查询即使未满页也可能落在最近 10000 笔以外，空白前缀不能当作没有成交。
  const fillsStart: 'observed' | 'unknown' = observed ? 'observed' : 'unknown';
  return {
    fills: [...fills.values()].sort((a, b) => a.at - b.at),
    funding: [...funding.values()].sort((a, b) => a.at - b.at),
    coverage: { fillPages, fundingPages, fillsStart, orderRows: orders.length, orderLimitReached: orders.length >= 2000 },
  };
}

/** 两腿都存在的实际整点费率。任一腿缺记录时保留缺口，由回放按持仓时段判定。 */
export async function readRates(symbol: string, from: number, to: number, request: InfoRequest = requestInfo): Promise<FundingPoint[]> {
  checkRange(from, to);
  if (!SYMBOL.test(symbol)) throw new ReferenceDataError('资金费率查询须使用裸代码');
  async function rates(coin: string) {
    const values = new Map<number, number>();
    await pages(request, { type: 'fundingHistory', coin }, from, to, 500, (row, time) => {
      if (row.coin !== coin || time % HOUR >= 60_000) throw new ReferenceDataError('资金费率合约或结算时刻无效');
      const at = time - time % HOUR;
      if (at >= from) append(values, at, decimal(row.fundingRate));
    });
    return values;
  }
  const [a, b] = await Promise.all([rates(`xyz:${symbol}`), rates(`io:${symbol}`)]);
  return [...a].flatMap(([at, aRate]) => b.has(at) ? [{ at, aRate, bRate: b.get(at)! }] : []).sort((x, y) => x.at - y.at);
}
