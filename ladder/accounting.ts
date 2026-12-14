import { check, coin, decimal, dexes, integer, list, record, type Info } from '../live/common.ts';
import type { Proof } from '../live/reconcile.ts';
import { parseUnits, formatUnits, type Market, type Pair } from '../live/sizing.ts';

export type Totals = { gross: string; fee: string; funding: string; positiveIo: string };
export type HourFunding = { fundingUnits: bigint; hourPosQty: bigint };
export type DetailedSettlement = { total: bigint; byHour: Map<number, HourFunding> };
export const empty = (): Totals => ({ gross: '0', fee: '0', funding: '0', positiveIo: '0' });
export const cash = (t: Totals) => parseUnits(t.gross) - parseUnits(t.fee) + parseUnits(t.funding);
const hour = 3600000;
const FUNDING_GRACE_MS = 300_000;

// inspect 已核实每笔成交的方向、归属、startPosition 顺序和终态。同一订单只沿一个方向成交，
// 可先合计该单的开仓成本，减仓时仍逐笔核对。截位只解释 closedPnl，绝不替换实际成交现金流。
export function matchesTruncatedEntryPnl(p: Proof, markets: Pair<Market>): boolean {
  if (!p.proven || !p.flat || !p.allTerminal || p.hardConflict || p.inconsistentPush) return false;
  let truncated = false;
  for (const d of dexes) {
    const digits = markets?.[d]?.szDecimals;
    if (!Number.isInteger(digits) || digits < 0 || digits > 6 || p.net[d] !== 0n || p.unsafe[d]) return false;
    const priceStep = 10n ** BigInt(2 + digits);
    const sizeStep = 10n ** BigInt(8 - digits);
    // 保留均价分数。部分平仓不改变均价，再加仓时只给剩余数量加权。
    let position = 0n, numerator = 0n, denominator = 1n;
    for (const order of p.evidence.orders) {
      if (order.dex !== d || !order.rows.length) continue;
      const dir = order.rows[0].side === 'B' ? 1n : -1n;
      const size = position < 0n ? -position : position;
      const opening = position * dir >= 0n;
      const basis = numerator / (denominator * priceStep) * priceStep;
      let qty = 0n, value = 0n;
      for (const f of order.rows) {
        const q = parseUnits(f.sz), px = parseUnits(f.px), closed = parseUnits(f.closedPnl);
        if (f.side !== order.rows[0].side || q <= 0n || px <= 0n || q % sizeStep || px % priceStep) return false;
        if (opening) {
          if (closed !== 0n) return false;
          value += q * px;
        } else {
          if (basis <= 0n || (basis - px) * dir * q !== closed * 100_000_000n) return false;
          if (numerator !== basis * denominator) truncated = true;
        }
        qty += q;
      }
      if (opening) {
        if (!size) {
          numerator = value;
          denominator = qty;
        } else {
          numerator = numerator * size + value * denominator;
          denominator *= size + qty;
        }
      } else if (qty > size) return false;
      position += dir * qty;
    }
    if (position !== 0n) return false;
  }
  return truncated;
}

// 账本只保存最近 256 个已计息整点，累计额覆盖整个周期。重查时先还原到上次计息为止的
// 全部历史，允许在其后增加新的整点，不允许已有流水消失或净额改变。
export function matchesRecordedFunding(settlement: DetailedSettlement, hours: readonly number[], prior: bigint): boolean {
  if (!hours.length) return prior === 0n;
  const through = hours.at(-1)!;
  const recorded = [...settlement.byHour.keys()].filter(h => h <= through).sort((a, b) => a - b);
  const tail = recorded.slice(-256);
  return tail.length === hours.length && tail.every((h, i) => h === hours[i]) &&
    recorded.reduce((sum, h) => sum + settlement.byHour.get(h)!.fundingUnits, 0n) === prior;
}

// 逐整点按归属成交重建应结算的仓位，返回总计与按整点明细；24h 边界去重分页防跨标截断，放宽 5min 发息延迟窗。
export async function settleDetailed(info: Info, user: string, p: Proof, now: number, symbol = 'NVDA'): Promise<DetailedSettlement> {
  const rows = p.evidence.orders.flatMap(o => o.rows);
  const byHour = new Map<number, HourFunding>();
  if (!rows.length) return { total: 0n, byHour };
  const first = Math.min(...rows.map(f => f.time));
  const end = p.flat ? Math.max(...rows.map(f => f.time)) : now;
  const start = (Math.floor(first / hour) + 1) * hour;
  if (start > end) return { total: 0n, byHour };
  const expected = new Map<string, bigint>();
  const hourPos = new Map<number, bigint>();
  for (const d of dexes) {
    for (let at = start; at <= end; at += hour) {
      const pos = rows.filter(f => f.coin === coin(d, symbol) && f.time < at)
        .reduce((q, f) => q + (f.side === 'B' ? 1n : -1n) * parseUnits(f.sz), 0n);
      if (pos) {
        expected.set(coin(d, symbol) + '/' + at, pos);
        const absPos = pos < 0n ? -pos : pos;
        const prevQty = hourPos.get(at) ?? 0n;
        if (absPos > prevQty) hourPos.set(at, absPos);
      }
    }
  }
  let sum = 0n;
  const priorPageKeys = new Map<string, string>();
  for (let winStart = start; winStart <= end; winStart += 24 * hour) {
    const until = Math.min(now, end + FUNDING_GRACE_MS, winStart + 24 * hour - 1);
    let cursor = winStart;
    for (let page = 0; page < 16; page++) {
      const values = list(await info({ type: 'userFunding', user, startTime: cursor, endTime: until }));
      const pageKeys = new Map<string, string>();
      let newest = cursor;
      for (const v of values) {
        const r = record(v), delta = record(r.delta), time = integer(r.time);
        if (time > newest) newest = time;
        check(delta.type === 'funding' && typeof delta.coin === 'string' && time >= cursor && time <= until, 'FUNDING_ROW');
        if (!dexes.some(d => coin(d, symbol) === delta.coin)) continue;
        const hourAt = Math.floor(time / hour) * hour;
        const key = delta.coin + '/' + hourAt;
        const serialized = JSON.stringify({ time, coin: delta.coin, szi: delta.szi, usdc: delta.usdc });
        const prior = priorPageKeys.get(key);
        if (prior !== undefined) {
          check(prior === serialized, 'FUNDING_CONFLICT');
          continue;
        }
        if (!pageKeys.has(key)) pageKeys.set(key, serialized);
        check(time % hour <= FUNDING_GRACE_MS && expected.get(key) === parseUnits(decimal(delta.szi)), 'FUNDING_CONFLICT');
        expected.delete(key);
        const usdcUnits = parseUnits(decimal(delta.usdc));
        sum += usdcUnits;
        const prev = byHour.get(hourAt);
        byHour.set(hourAt, {
          fundingUnits: (prev?.fundingUnits ?? 0n) + usdcUnits,
          hourPosQty: prev?.hourPosQty ?? (hourPos.get(hourAt) ?? 0n),
        });
      }
      for (const [k, v] of pageKeys) if (!priorPageKeys.has(k)) priorPageKeys.set(k, v);
      if (values.length < 500) break;
      check(newest > cursor && page < 15, 'FUNDING_TRUNCATED');
      cursor = newest;
    }
  }
  check(!expected.size, 'FUNDING_PENDING');
  return { total: sum, byHour };
}

export async function settle(info: Info, user: string, p: Proof, now: number, symbol = 'NVDA') {
  return (await settleDetailed(info, user, p, now, symbol)).total;
}
export function accountTotals(previous: Totals, p: Proof, funding: bigint): Totals {
  const fees = p.evidence.orders.filter(o => o.dex === 'io').flatMap(o => o.rows).map(f => parseUnits(f.fee));
  const positive = fees.filter(n => n > 0n).reduce((a,b) => a + b, 0n);
  return { gross: formatUnits(parseUnits(previous.gross) + p.pnl), fee: formatUnits(parseUnits(previous.fee) + p.fee),
    funding: formatUnits(parseUnits(previous.funding) + funding), positiveIo: formatUnits(parseUnits(previous.positiveIo) + positive) };
}
export function amounts(t: Totals | null) {
  return { cashUsdc: t && Number(cash(t)) / 1e8, feeUsdc: t && Number(t.fee), fundingUsdc: t && Number(t.funding),
    expectedRebateUsdc: t && Number(parseUnits(t.positiveIo) * 13n) / 1e9,
    selfUsdc: t && Number(parseUnits(t.positiveIo) * 8n) / 1e9, referralUsdc: t && Number(parseUnits(t.positiveIo) * 5n) / 1e9,
    receivedUsdc: null };
}
