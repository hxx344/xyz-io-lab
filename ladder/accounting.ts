import { check, coin, decimal, dexes, integer, list, record, type Info } from '../live/common.ts';
import type { Proof } from '../live/reconcile.ts';
import { parseUnits, formatUnits } from '../live/sizing.ts';

export type Totals = { gross: string; fee: string; funding: string; positiveIo: string };
export type HourFunding = { fundingUnits: bigint; hourPosQty: bigint };
export type DetailedSettlement = { total: bigint; byHour: Map<number, HourFunding> };
export const empty = (): Totals => ({ gross: '0', fee: '0', funding: '0', positiveIo: '0' });
export const cash = (t: Totals) => parseUnits(t.gross) - parseUnits(t.fee) + parseUnits(t.funding);
const hour = 3600000;
const FUNDING_GRACE_MS = 300_000;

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
