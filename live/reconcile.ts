import { both, check, coin, decimal, dexes, integer, list, record,
  type Ack, type Fill, type Group, type Intent, type Item, type Trace } from './common.ts';
import type { Transport } from './network.ts';
import { parseUnits, type Dex } from './sizing.ts';
import { fill, positions } from './venue.ts';

export function receipts(raw: unknown, g: Group): Ack[] {
  const r = record(raw), response = record(r.response);
  check(r.status === 'ok' && (g.kind === 'cancel' ? response.type === 'cancel' || response.type === 'cancelByCloid' :
    response.type === 'order'), 'ACK_KIND');
  const values = list(record(response.data).statuses);
  check(values.length === g.orders.length, 'ACK_LENGTH');
  return values.map((value, i): Ack => {
    if (value === 'success' && g.kind === 'cancel') return { state: 'canceled' };
    const part = record(value);
    check(Object.keys(part).length === 1, 'ACK_AMBIGUOUS');
    if (typeof part.error === 'string' && part.error) return { state: 'rejected' };
    if (g.kind !== 'cancel' && part.filled) {
      const f = record(part.filled);
      const size = decimal(f.totalSz);
      check(parseUnits(size) > 0n && parseUnits(size) <= parseUnits(g.orders[i].size), 'ACK_SIZE');
      return { state: 'fill', oid: integer(f.oid, 1), size };
    }
    if (g.kind !== 'cancel' && part.resting) return { state: 'resting', oid: integer(record(part.resting).oid, 1) };
    return { state: 'unknown' };
  });
}

export function full(g: Group) {
  return g.orders.every((o, i) => {
    const a = g.ack?.[i];
    return a?.state === 'fill' && a.size && parseUnits(a.size) === parseUnits(o.size);
  });
}

type Status = { oid: number; terminal: boolean; qty: bigint; at: number };
type Order = { g: Group; o: Item; a?: Ack; status?: Status; oid?: number; rows: Fill[] };
export function orderStatus(raw: unknown, o: Item, g: Group): Status | undefined {
  const r = record(raw);
  if (r.status === 'unknownOid') return;
  check(r.status === 'order', 'STATUS_KIND');
  const value = record(r.order), item = record(value.order);
  const status = value.status;
  check(typeof status === 'string' && /^(?:open|triggered|filled|canceled|rejected|[a-zA-Z]+(?:Canceled|Rejected))$/.test(status),
    'STATUS_UNKNOWN');
  check(item.cloid === o.cloid && item.coin === coin(o.dex) && item.side === (o.buy ? 'B' : 'A')
    && parseUnits(decimal(item.origSz)) === parseUnits(o.size)
    && parseUnits(decimal(item.limitPx)) === parseUnits(o.price)
    && (item.reduceOnly === undefined || item.reduceOnly === o.reduceOnly), 'ORDER_MISMATCH');
  const qty = parseUnits(o.size) - parseUnits(decimal(item.sz));
  const at = integer(value.statusTimestamp, 1), placed = integer(item.timestamp, 1);
  check(placed >= g.nonce - 3000 && placed <= g.expiresAfter + 1000 && at >= placed, 'ORDER_TIME');
  check(qty >= 0n && qty <= parseUnits(o.size) && (status !== 'filled' || qty === parseUnits(o.size)), 'STATUS_SIZE');
  return { oid: integer(item.oid, 1), qty, at, terminal: status !== 'open' && status !== 'triggered' };
}

const rowId = (f: Fill) => f.coin + '/' + f.oid + '/' + f.tid;
const same = (a: Fill, b: Fill) => a.side === b.side && a.time === b.time && rowId(a) === rowId(b)
  && (['sz', 'fee', 'px', 'closedPnl', 'startPosition'] as const).every(k => parseUnits(a[k]) === parseUnits(b[k]));

export async function inspect(s: Intent, t: Transport, user: string, trace: Trace) {
  const groups = s.groups.filter(g => g.kind !== 'cancel');
  const orders: Order[] = groups.flatMap(g => g.orders.map((o, i) => ({ g, o, a: g.ack?.[i], rows: [] })));
  const seen = new Map<number, Order>();
  await Promise.all(orders.map(async order => {
    const { o, g, a } = order;
    const raw = await t.info({ type: 'orderStatus', user, oid: o.cloid }).catch(() => null);
    const status = raw === null ? undefined : orderStatus(raw, o, g);
    check(!status || !a?.oid || a.oid === status.oid, 'ACK_CONFLICT');
    order.status = status;
    order.oid = status?.oid ?? a?.oid;
    if (order.oid) {
      check(!seen.has(order.oid), 'DUPLICATE_OID');
      seen.set(order.oid, order);
    }
    if (status?.terminal) trace.once('orderConfirmed', g.seq, o.dex, status.at);
  }));

  // 一组 IOC 的流水应很短。读取满页或不完整都不能推导零成交。
  const raw = list(await t.info({ type: 'userFillsByTime', user, startTime: s.at - 3000, aggregateByTime: false }));
  check(raw.length < 2000, 'FILLS_TRUNCATED');
  const fills = new Map<string, Fill>();
  for (const value of raw) {
    const item = record(value);
    check(typeof item.coin === 'string', 'MALFORMED_HISTORY');
    if (!dexes.some(d => item.coin === coin(d))) continue;
    const f = fill(item), order = seen.get(f.oid);
    check(order && f.coin === coin(order.o.dex) && (f.side === 'B') === order.o.buy, 'EXTERNAL_FILL');
    check(f.time >= order.g.nonce - 3000 && f.time <= order.g.expiresAfter + 1000, 'FILL_TIME');
    check(order.o.buy ? parseUnits(f.px) <= parseUnits(order.o.price) : parseUnits(f.px) >= parseUnits(order.o.price), 'FILL_PRICE');
    const id = rowId(f);
    check(!fills.has(id), 'DUPLICATE_TRADE');
    fills.set(id, f);
    order.rows.push(f);
  }
  // 最终现场必须取自历史查询之后。每腿的来源时间要覆盖已经确认的订单和成交。
  const current = await positions(t.info, user, Date.now);
  const pushes = new Set<string>();
  let inconsistentPush = t.feed.polluted();
  for (const p of t.feed.pushes) {
    const ref = seen.get(p.data.oid), id = rowId(p.data);
    const actual = fills.get(id);
    if (!ref || !actual || !same(p.data, actual)) { inconsistentPush = true; continue; }
    pushes.add(id);
    // 同一运行段的接收计时；重启后补查的历史和订阅快照不生成推送事件。
    if (!trace.marks.some(m => m.name === 'fillPush' && m.seq === ref.g.seq && m.dex === ref.o.dex &&
      m.us === p.stamp.us && m.source === p.data.time)) {
      trace.mark('fillPush', ref.g.seq, ref.o.dex, p.data.time, p.stamp);
    }
  }
  const net = both(() => 0n);
  const ready = both(() => true);
  const requiredAt = both(() => 0);
  let fee = 0n, pnl = 0n, entryFills = 0, exitFills = 0;
  let allEntriesFull = true;
  const active = new Set<Group>();
  for (const { o, g, a, status, rows } of orders) {
    const d = o.dex;
    let qty = 0n;
    const beingSold = !o.buy;
    // 同毫秒多笔按 startPosition 从当前余额向前衔接，不能仅按 API 返回顺序。
    const rest = rows.slice();
    while (rest.length) {
      const earliest = Math.min(...rest.map(f => f.time));
      const candidates = rest.filter(f => f.time === earliest && parseUnits(f.startPosition) === net[d]);
      check(candidates.length === 1, 'FILL_SEQUENCE');
      const f = candidates[0];
      rest.splice(rest.indexOf(f), 1);
      const amount = parseUnits(f.sz);
      if (o.reduceOnly) check(beingSold ? net[d] >= amount : net[d] <= -amount, 'EXCESS_EXIT');
      qty += amount; net[d] += beingSold ? -amount : amount;
      requiredAt[d] = Math.max(requiredAt[d], f.time);
      fee += parseUnits(f.fee); pnl += parseUnits(f.closedPnl);
      if (o.reduceOnly) exitFills++; else entryFills++;
    }
    const requested = parseUnits(o.size);
    check(qty <= requested, 'EXCESS_FILL');
    if (!o.reduceOnly && qty !== requested) allEntriesFull = false;
    if (status && !status.terminal) active.add(g);
    if (status) requiredAt[d] = Math.max(requiredAt[d], status.at);
    // 同步拒单和全量成交只能配合完整历史和持仓采用。查无、撤销回执和空推送都不单独判零。
    const terminal = status ? status.terminal && status.qty === qty :
      (a?.state === 'rejected' && qty === 0n) || (a?.state === 'fill' && qty === requested);
    if (!terminal || (a?.state === 'fill' && parseUnits(a.size!) !== qty)
      || (a?.state === 'rejected' && qty !== 0n)) ready[d] = false;
    if (current[d].open.includes(o.cloid)) active.add(g);
  }
  for (const d of dexes) {
    const pos = current[d];
    if (pos.time < requiredAt[d] || pos.open.length || net[d] !== pos.qty) ready[d] = false;
    if (pos.open.some(id => !orders.some(r => r.o.dex === d && r.o.cloid === id))) throw Error('FOREIGN_ORDER');
  }
  for (const c of s.groups.filter(g => g.kind === 'cancel')) {
    if (orders.filter(r => r.g.seq === c.canceledSeq).every(r => r.status?.terminal && !current[r.o.dex].open.includes(r.o.cloid))) {
      trace.once('cancelConfirmed', c.seq);
    }
  }
  const proven = dexes.every(d => ready[d]) && !inconsistentPush;
  const flat = proven && dexes.every(d => net[d] === 0n);
  const toReduce = dexes.filter((d: Dex) => ready[d] && net[d] !== 0n);
  return { net, current, fee, pnl, fills: fills.size, pushes: pushes.size, entryFills, exitFills,
    proven, flat, active, toReduce, allEntriesFull, inconsistentPush };
}
export type Proof = Awaited<ReturnType<typeof inspect>>;
