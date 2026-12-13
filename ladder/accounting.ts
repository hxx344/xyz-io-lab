import { check, coin, decimal, dexes, integer, list, record, type Info } from '../live/common.ts';
import type { Proof } from '../live/reconcile.ts';
import { parseUnits, formatUnits } from '../live/sizing.ts';

export type Totals = { gross: string; fee: string; funding: string; positiveIo: string };
export const empty = (): Totals => ({ gross: '0', fee: '0', funding: '0', positiveIo: '0' });
export const cash = (t: Totals) => parseUnits(t.gross) - parseUnits(t.fee) + parseUnits(t.funding);
const hour = 3600000;

// 逐整点按归属成交重建应结算的仓位。等待两盘流水到齐，绝不把缺页当成资金费为零。
export async function settle(info: Info, user: string, p: Proof, now: number, symbol = 'NVDA') {
  const rows = p.evidence.orders.flatMap(o => o.rows);
  if (!rows.length) return 0n;
  const first = Math.min(...rows.map(f => f.time));
  const end = p.flat ? Math.max(...rows.map(f => f.time)) : now;
  const start = (Math.floor(first / hour) + 1) * hour;
  if (start > end) return 0n;
  const expected = new Map<string,bigint>();
  for (const d of dexes) {
    for (let at = start; at <= end; at += hour) {
      const pos = rows.filter(f => f.coin === coin(d, symbol) && f.time < at)
        .reduce((q,f) => q + (f.side === 'B' ? 1n : -1n) * parseUnits(f.sz), 0n);
      if (pos) expected.set(coin(d, symbol) + '/' + at, pos);
    }
  }
  let sum = 0n;
  for (let at = start; at <= end; at += 168 * hour) {
    const until = Math.min(now, end + 60000, at + 168 * hour - 1);
    const values = list(await info({ type: 'userFunding', user, startTime: at, endTime: until }));
    check(values.length < 500, 'FUNDING_TRUNCATED');
    for (const v of values) {
      const r = record(v), delta = record(r.delta), time = integer(r.time);
      check(delta.type === 'funding' && typeof delta.coin === 'string' && time >= at && time <= until, 'FUNDING_ROW');
      if (!dexes.some(d => coin(d, symbol) === delta.coin)) continue;
      const key = delta.coin + '/' + Math.floor(time / hour) * hour;
      check(time % hour <= 60000 && expected.get(key) === parseUnits(decimal(delta.szi)), 'FUNDING_CONFLICT');
      expected.delete(key);
      sum += parseUnits(decimal(delta.usdc));
    }
  }
  check(!expected.size, 'FUNDING_PENDING');
  return sum;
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
