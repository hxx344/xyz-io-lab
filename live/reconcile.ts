import { createHash } from 'node:crypto';
import { both, check, coin, decimal, dexes, integer, list, record,
  type Ack, type BookStamp, type Fill, type Group, type Intent, type Item, type Trace } from './common.ts';
import type { Transport } from './network.ts';
import { formatUnits, parseUnits, type Dex } from './sizing.ts';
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

const states = new Set([
  'open', 'filled', 'canceled', 'triggered', 'rejected',
  'marginCanceled', 'vaultWithdrawalCanceled', 'openInterestCapCanceled', 'selfTradeCanceled',
  'reduceOnlyCanceled', 'siblingFilledCanceled', 'delistedCanceled', 'liquidatedCanceled',
  'scheduledCancel', 'tickRejected', 'minTradeNtlRejected', 'perpMarginRejected',
  'reduceOnlyRejected', 'badAloPxRejected', 'iocCancelRejected', 'badTriggerPxRejected',
  'marketOrderNoLiquidityRejected', 'positionIncreaseAtOpenInterestCapRejected', 'positionFlipAtOpenInterestCapRejected', 'tooAggressiveAtOpenInterestCapRejected',
  'openInterestIncreaseRejected', 'insufficientSpotBalanceRejected', 'oracleRejected', 'perpMaxPositionRejected',
]);
type Status = { oid: number; terminal: boolean; canceled: boolean; qty: bigint; at: number; placed: number };
type Order = {
  g: Group; o: Item; a?: Ack; status?: Status; stamp?: BookStamp; oid?: number; rows: Fill[];
  unknownOid?: boolean; provenZeroRejected?: boolean; fromCache?: boolean;
};
export function orderStatus(raw: unknown, o: Item, g: Group): Status | undefined {
  const r = record(raw);
  if (r.status === 'unknownOid') return;
  check(r.status === 'order', 'STATUS_KIND');
  const value = record(r.order), item = record(value.order);
  const status = value.status;
  check(typeof status === 'string' && states.has(status),
    'STATUS_UNKNOWN');
  check(item.cloid === o.cloid && item.coin === coin(o.dex) && item.side === (o.buy ? 'B' : 'A')
    && parseUnits(decimal(item.origSz)) === parseUnits(o.size)
    && parseUnits(decimal(item.limitPx)) === parseUnits(o.price)
    && (item.reduceOnly === undefined || item.reduceOnly === o.reduceOnly), 'ORDER_MISMATCH');
  const qty = parseUnits(o.size) - parseUnits(decimal(item.sz));
  const at = integer(value.statusTimestamp, 1), placed = integer(item.timestamp, 1);
  check(placed >= g.nonce - 3000 && placed <= g.expiresAfter + 1000 && at >= placed, 'ORDER_TIME');
  check(qty >= 0n && qty <= parseUnits(o.size) && (status !== 'filled' || qty === parseUnits(o.size)), 'STATUS_SIZE');
  check(!(status === 'rejected' || status.endsWith('Rejected')) || qty === 0n, 'REJECTED_FILL');
  return { oid: integer(item.oid, 1), qty, at, placed, terminal: status !== 'open' && status !== 'triggered',
    canceled: status === 'canceled' || status === 'scheduledCancel' || status.endsWith('Canceled') };
}

const rowId = (f: Fill) => f.coin + '/' + f.oid + '/' + f.tid;
const same = (a: Fill, b: Fill) => a.side === b.side && a.time === b.time && rowId(a) === rowId(b)
  && (['sz', 'fee', 'px', 'closedPnl', 'startPosition'] as const).every(k => parseUnits(a[k]) === parseUnits(b[k]));

function totalForLeg(dex: Dex, orders: Order[], trace: Trace) {
  let net = 0n, fee = 0n, closed = 0n, value = 0n, entryValue = 0n;
  let entryFills = 0, exitFills = 0, at = 0;
  let allEntriesFull = true, ready = true, complete = true;
  let ackMismatch = false, fillLag = false;
  let anchor: Fill | undefined;
  for (const {o, g, a, rows, status, stamp} of orders.filter(v => v.o.dex === dex)) {
    let qty = 0n;
    const rest = rows.slice();
    while (rest.length) {
      const earliest = Math.min(...rest.map(f => f.time));
      const chosen = rest.filter(f => f.time === earliest && parseUnits(f.startPosition) === net);
      check(chosen.length === 1, 'FILL_SEQUENCE');
      const f = chosen[0];
      rest.splice(rest.indexOf(f), 1);
      const amount = parseUnits(f.sz), rawValue = amount * parseUnits(f.px);
      if (o.reduceOnly) check(o.buy ? net <= -amount : net >= amount, 'EXCESS_EXIT');
      else { entryValue += rawValue; anchor = f; }
      qty += amount; net += o.buy ? amount : -amount;
      value += o.buy ? -rawValue : rawValue;
      at = Math.max(at, f.time);
      fee += parseUnits(f.fee); closed += parseUnits(f.closedPnl);
      if (o.reduceOnly) exitFills++; else entryFills++;
    }
    const requested = parseUnits(o.size);
    check(qty <= requested, 'EXCESS_FILL');
    if (!o.reduceOnly && qty !== requested) allEntriesFull = false;
    if (status) at = Math.max(at, status.at);
    // 同步满成与完整逐笔、最终持仓吻合时可减险。没有逐单终态时单独保留未核实。
    const terminal = status ? status.terminal && status.qty === qty :
      (a?.state === 'rejected' && qty === 0n) || (a?.state === 'fill' && qty === requested);
    if (!status?.terminal) complete = false;
    if (!terminal || (a?.state === 'fill' && parseUnits(a.size!) !== qty)
      || (a?.state === 'rejected' && qty !== 0n)) ready = false;
    if (status?.terminal && terminal) trace.once('orderConfirmed', g.seq, dex, status.at, stamp);
    if (status?.terminal) {
      if (status.qty !== qty) fillLag = true;
      else if ((a?.state === 'fill' && parseUnits(a.size!) !== qty)
        || (a?.state === 'rejected' && qty !== 0n)) ackMismatch = true;
    }
  }
  // 每笔买卖金额保留 16 位。只有已完全平仓才把全部价差作为已实现收益。
  const cash = value / 100_000_000n;
  const error = cash - closed;
  const baseTolerance = BigInt(entryFills + exitFills) * 100n;
  const tolerance = baseTolerance > 500n ? baseTolerance : 500n;
  return { net, at, ready, complete, fee, entryFills, exitFills, entryValue, anchor, allEntriesFull,
    ackMismatch, fillLag,
    pnl: net === 0n ? cash : closed, accounting: net === 0n && error <= tolerance && error >= -tolerance };
}

function validCachedTerminal(entry: unknown): Status | null {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const c = entry as Record<string, unknown>;
  if (c.terminal !== true || typeof c.canceled !== 'boolean') return null;
  if (typeof c.oid !== 'number' || !Number.isSafeInteger(c.oid) || c.oid < 1) return null;
  if (typeof c.at !== 'number' || !Number.isSafeInteger(c.at) || c.at < 1) return null;
  if (typeof c.placed !== 'number' || !Number.isSafeInteger(c.placed) || c.placed < 1 || c.at < c.placed) return null;
  if (typeof c.qty !== 'string') return null;
  try {
    const qty = parseUnits(c.qty);
    if (qty < 0n) return null;
    return { oid: c.oid, terminal: true, canceled: c.canceled, qty, at: c.at, placed: c.placed };
  } catch {
    return null;
  }
}

export async function inspect(s: Intent, t: Transport, user: string, trace: Trace) {
  const groups = s.groups.filter(g => g.kind !== 'cancel' && !g.notSent);
  const orders: Order[] = groups.flatMap(g => g.orders.map((o, i) => ({ g, o, a: g.ack?.[i], rows: [] })));
  const seen = new Map<number, Order>();
  const unsafe = both(d => s.conflicts[d]);
  const active = new Set<Group>();
  let hardIssue: string | null = dexes.some(d => s.conflicts[d]) ? 'PERSISTED_CONFLICT' : null;
  let transientIssue: string | null = null;
  const markHard = (code: string) => { if (!hardIssue) hardIssue = code; };
  const markTransient = (code: string) => { if (!transientIssue) transientIssue = code; };
  await Promise.all(orders.map(async order => {
    const { o, g, a } = order;
    const cached = validCachedTerminal(s.terminalOrders?.[o.cloid]);
    if (cached && cached.qty <= parseUnits(o.size)) {
      order.stamp = trace.stamp();
      try {
        check(!a?.oid || a.oid === cached.oid, 'ACK_CONFLICT');
        order.status = cached;
        order.oid = cached.oid;
        order.fromCache = true;
        const prev = seen.get(order.oid);
        if (prev) {
          unsafe[prev.o.dex] = unsafe[o.dex] = true;
          markHard('DUPLICATE_OID');
        } else seen.set(order.oid, order);
        return;
      } catch (err) {
        s.conflicts[o.dex] = unsafe[o.dex] = true;
        markHard(err instanceof Error && /^[A-Z][A-Z_]{1,50}$/.test(err.message) ? err.message : 'ORDER_CONFLICT');
        return;
      }
    }
    const raw = await t.info({ type: 'orderStatus', user, oid: o.cloid }).catch(() => null);
    order.stamp = trace.stamp();
    try {
      const isUnknownOid = raw !== null && typeof raw === 'object' && !Array.isArray(raw) &&
        (raw as Record<string, unknown>).status === 'unknownOid';
      if (isUnknownOid) order.unknownOid = true;
      const status = raw === null ? undefined : orderStatus(raw, o, g);
      if (status && !status.terminal) active.add(g);
      check(!status || !a?.oid || a.oid === status.oid, 'ACK_CONFLICT');
      order.status = status;
      order.oid = status?.oid ?? a?.oid;
      if (order.oid) {
        const prev = seen.get(order.oid);
        if (prev) {
          unsafe[prev.o.dex] = unsafe[o.dex] = true;
          markHard('DUPLICATE_OID');
        } else seen.set(order.oid, order);
      }
      if (!status) markTransient(raw === null ? 'ORDER_STATUS_UNAVAILABLE' : 'ORDER_PENDING');
      else if (!status.terminal) markTransient('ORDER_PENDING');
    } catch (err) {
      s.conflicts[o.dex] = unsafe[o.dex] = true;
      markHard(err instanceof Error && /^[A-Z][A-Z_]{1,50}$/.test(err.message) ? err.message : 'ORDER_CONFLICT');
    }
  }));

  // 边界重读分页：跨页同毫秒重复项在进入 DUPLICATE_TRADE 前先按 (coin/oid/tid) 去重，单页满 2000 且游标未前进立即抛 FILLS_TRUNCATED 防死循环。
  const raw: Record<string, unknown>[] = [];
  const priorPageKeys = new Map<string, string>();
  let fillStart = Math.max(0, s.at - 3000);
  for (let page = 0; page < 8; page++) {
    const batch = list(await t.info({ type: 'userFillsByTime', user, startTime: fillStart, aggregateByTime: false }));
    const pageKeys = new Map<string, string>();
    let newest = fillStart;
    for (const value of batch) {
      const item = record(value);
      check(typeof item.coin === 'string', 'MALFORMED_HISTORY');
      const tMs = typeof item.time === 'number' && Number.isSafeInteger(item.time) ? item.time : -1;
      if (tMs > newest) newest = tMs;
      const hasId = typeof item.oid === 'number' && Number.isSafeInteger(item.oid) &&
        typeof item.tid === 'number' && Number.isSafeInteger(item.tid);
      if (hasId) {
        const k = `${item.coin}/${item.oid}/${item.tid}`;
        const serialized = JSON.stringify(item);
        const prev = priorPageKeys.get(k);
        if (prev !== undefined && prev === serialized) continue;
        if (!pageKeys.has(k)) pageKeys.set(k, serialized);
      }
      raw.push(item);
    }
    for (const [k, v] of pageKeys) if (!priorPageKeys.has(k)) priorPageKeys.set(k, v);
    if (batch.length < 2000) break;
    if (newest <= fillStart || page >= 7) {
      unsafe.xyz = unsafe.io = true;
      markHard('FILLS_TRUNCATED');
      break;
    }
    fillStart = newest;
  }
  const fills = new Map<string, Fill>();
  for (const item of raw) {
    const d = dexes.find(k => coin(k) === item.coin);
    if (!d) continue;
    try {
      const f = fill(item), order = seen.get(f.oid);
      const id = rowId(f);
      const fingerprint = createHash('sha256').update(JSON.stringify(f)).digest('hex');
      if (s.observed[d][id] && s.observed[d][id] !== fingerprint) {
        s.conflicts[d] = unsafe[d] = true;
        markHard('OBSERVED_CONFLICT');
      } else s.observed[d][id] = fingerprint;
      if (order && order.o.dex !== d) {
        s.conflicts[order.o.dex] = unsafe[order.o.dex] = true;
        markHard('DEX_MISMATCH');
      }
      // 未归属的成交可能源自索引延迟。保留见证，后续历史少了这笔也不能清除冲突。
      if (!order) { unsafe[d] = true; markTransient('UNATTRIBUTED_FILL'); continue; }
      check(order.o.dex === d && (f.side === 'B') === order.o.buy, 'EXTERNAL_FILL');
      check(!order.status || (f.time >= order.status.placed && (!order.status.terminal || f.time <= order.status.at)), 'TRADE_CLOCK');
      check(f.time >= order.g.nonce - 3000 && f.time <= order.g.expiresAfter + 1000, 'FILL_TIME');
      check(order.o.buy ? parseUnits(f.px) <= parseUnits(order.o.price) : parseUnits(f.px) >= parseUnits(order.o.price), 'FILL_PRICE');
      check(!fills.has(id), 'DUPLICATE_TRADE');
      fills.set(id, f);
      order.rows.push(f);
    } catch (err) {
      s.conflicts[d] = unsafe[d] = true;
      markHard(err instanceof Error && /^[A-Z][A-Z_]{1,50}$/.test(err.message) ? err.message : 'FILL_CONFLICT');
    }
  }
  // 命中 terminalOrders 缓存后必须复验逐笔成交总量一致；不符则立即失效该缓存并标记 FILL_LAG 等待重查。
  for (const order of orders) {
    if (!order.fromCache || !order.status) continue;
    const fillSum = order.rows.reduce((sum, f) => sum + parseUnits(f.sz), 0n);
    if (fillSum !== order.status.qty) {
      if (s.terminalOrders) delete s.terminalOrders[order.o.cloid];
      order.status = undefined;
      order.fromCache = false;
      markTransient('FILL_LAG');
    }
  }
  for (const d of dexes) {
    if (Object.keys(s.observed[d]).some(id => !fills.has(id))) {
      unsafe[d] = true;
      markTransient('MISSING_OBSERVED_FILL');
    }
  }
  for (const f of t.feed.snapshots ?? []) {
    if (f.time < s.at - 3000) continue;
    const d = f.coin === coin('xyz') ? 'xyz' : 'io';
    const actual = fills.get(rowId(f));
    try {
      if (!actual) { unsafe[d] = true; markTransient('SNAPSHOT_FILL_LAG'); }
      else if (!same(f, actual)) { unsafe[d] = true; markHard('SNAPSHOT_CONFLICT'); }
    } catch { unsafe[d] = true; markHard('SNAPSHOT_CONFLICT'); }
  }

  const current = await positions(t.info, user, Date.now, false, true);
  const pushes = new Set<string>();
  const received = t.feed.pushes.length;
  let inconsistentPush = t.feed.polluted();
  if (inconsistentPush) markHard('FEED_POLLUTED');
  for (const p of t.feed.pushes) {
    const ref = seen.get(p.data.oid), id = rowId(p.data), actual = fills.get(id);
    const d: Dex = p.data.coin === coin('xyz') ? 'xyz' : 'io';
    try {
      if (!ref || !actual || !same(p.data, actual)) {
        unsafe[d] = true;
        inconsistentPush = true;
        markHard('INCONSISTENT_PUSH');
        continue;
      }
    } catch {
      unsafe[d] = true;
      inconsistentPush = true;
      markHard('INCONSISTENT_PUSH');
      continue;
    }
    pushes.add(id);
    if (!trace.trades.has(id)) {
      trace.trades.add(id);
      trace.mark('fillPush', ref.g.seq, ref.o.dex, p.data.time, p.stamp);
    }
  }
  const leg = both(d => {
    try { return totalForLeg(d, orders, trace); }
    catch (err) {
      unsafe[d] = true;
      markHard(err instanceof Error && /^[A-Z][A-Z_]{1,50}$/.test(err.message) ? err.message : 'LEG_CONFLICT');
      return totalForLeg(d, [], trace);
    }
  });
  const net = both(d => leg[d].net);
  for (const d of dexes) {
    if (leg[d].ackMismatch) markHard('ACK_FILL_MISMATCH');
    else if (leg[d].fillLag) markTransient('FILL_LAG');
  }
  for (const d of dexes) {
    const pos = current[d];
    if (t.feed.polluted(d)) { unsafe[d] = true; markHard('FEED_POLLUTED'); }
    if (pos.unavailable) { unsafe[d] = true; markTransient('POS_UNAVAILABLE'); }
    else if (pos.time < leg[d].at) { unsafe[d] = true; markTransient('POS_STALE'); }
    else if (pos.open.length) { unsafe[d] = true; markTransient('OPEN_ORDER'); }
    else if (net[d] !== pos.qty) { unsafe[d] = true; markTransient('NET_MISMATCH'); }
    for (const id of pos.open) {
      const order = orders.find(v => v.o.dex === d && v.o.cloid === id);
      if (order) active.add(order.g);
    }
  }
  for (const c of s.groups.filter(g => g.kind === 'cancel')) {
    const affected = orders.filter(r => r.g.seq === c.canceledSeq);
    const acknowledged = (r: Order, i: number) => !!(c.ack?.[i]?.state === 'canceled' && r.status?.canceled
      && r.status.at >= c.nonce - 500);
    if (affected.some(acknowledged) && affected.every((r, i) => r.status?.terminal
      && (acknowledged(r, i) || r.status.qty === parseUnits(r.o.size))
      && !current[r.o.dex].unavailable && current[r.o.dex].time >= r.status.at
      && !current[r.o.dex].open.includes(r.o.cloid))) trace.once('cancelConfirmed', c.seq);
  }
  // 6 条件合成证明：明确拒单且交易所返回 unknownOid、过有效期+5s后持仓吻合无挂单无成交，标记 provenZeroRejected（严禁伪造 oid:0）。
  const proofNow = Date.now();
  for (const order of orders) {
    if (order.status) continue;
    const d = order.o.dex, pos = current[d];
    if (order.unknownOid === true && order.rows.length === 0 && order.a?.state === 'rejected' &&
        !unsafe[d] && !inconsistentPush && !pos.unavailable &&
        proofNow >= order.g.expiresAfter + 5_000 &&
        pos.time >= Math.max(order.g.nonce + 500, order.g.expiresAfter) &&
        pos.open.length === 0 && net[d] === pos.qty) {
      order.provenZeroRejected = true;
    }
  }
  // 缓存已核实的真实终态订单（oid >= 1），后续 reconcile 跳过重复 orderStatus REST 查询。
  for (const order of orders) {
    if (order.fromCache || !order.status?.terminal || order.status.oid < 1) continue;
    const d = order.o.dex, pos = current[d];
    if (unsafe[d] || pos.unavailable || pos.time < order.status.at) continue;
    const fillSum = order.rows.reduce((sum, f) => sum + parseUnits(f.sz), 0n);
    if (fillSum !== order.status.qty) continue;
    if (order.a?.state === 'fill' && parseUnits(order.a.size!) !== fillSum) continue;
    if (order.a?.state === 'rejected' && fillSum !== 0n) continue;
    s.terminalOrders ??= {};
    s.terminalOrders[order.o.cloid] = {
      oid: order.status.oid,
      terminal: true,
      canceled: order.status.canceled,
      qty: formatUnits(order.status.qty),
      at: order.status.at,
      placed: order.status.placed,
    };
  }
  const ok = (d: Dex) => !unsafe[d] && leg[d].ready;
  const legComplete = (d: Dex) => orders.filter(v => v.o.dex === d).every(v => Boolean(v.status?.terminal || v.provenZeroRejected));
  const allTerminal = dexes.every(legComplete);
  const proven = groups.length > 0 && dexes.every(ok) && !inconsistentPush && allTerminal;
  const flat = proven && dexes.every(d => net[d] === 0n);
  const toReduce = dexes.filter(d => ok(d) && net[d] !== 0n);
  const entryFills = leg.xyz.entryFills + leg.io.entryFills;
  const exitFills = leg.xyz.exitFills + leg.io.exitFills;
  const hardConflict = !proven && hardIssue !== null;
  const issue = proven ? null : (hardIssue ?? transientIssue ?? (groups.length === 0 ? 'NO_GROUPS' : 'UNPROVEN'));
  return { net, current, fee: leg.xyz.fee + leg.io.fee, pnl: leg.xyz.pnl + leg.io.pnl,
    accounting: dexes.every(d => leg[d].accounting),
    overCap: dexes.some(d => leg[d].entryValue > parseUnits(s.cap) * 100_000_000n),
    anchors: both(d => leg[d].anchor), received, allTerminal, unsafe,
    fills: fills.size, pushes: pushes.size, entryFills, exitFills,
    evidence: { current, unsafe, orders: orders.map(({o, status, rows, provenZeroRejected}) => ({dex:o.dex,cloid:o.cloid,status,rows,provenZeroRejected})) },
    proven, flat, active, toReduce, allEntriesFull: dexes.every(d => leg[d].allEntriesFull), inconsistentPush,
    hardConflict, issue };
}
export type Proof = Awaited<ReturnType<typeof inspect>>;
