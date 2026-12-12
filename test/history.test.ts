import test from 'node:test';
import assert from 'node:assert/strict';
import { readHistory, readRates, requestInfo, type InfoRequest } from '../src/reference-history.ts';

const USER = '0x' + '1'.repeat(40);
const HOUR = 3_600_000;
const T = Date.parse('2026-12-01T00:00:00Z');
const fill = (time: number, tid: number, coin = 'xyz:MU') => ({
  time, tid, coin, oid: tid, px: '11.2', sz: '0.02', side: 'A', fee: '0.01', feeToken: 'USDC', startPosition: '0.03', closedPnl: '-0.2',
});
const funding = (time: number, coin: string) => ({
  time, delta: { type: 'funding', coin, usdc: ' -0.02', fundingRate: '-0.00001', szi: '-3.4' },
});
const orders = [
  { order: { coin: 'xyz:MU', oid: 1, reduceOnly: true } },
  { order: { coin: 'io:MU', oid: 1, reduceOnly: false } },
];

test('历史只输出指定时段的 XYZ/IO，订单按场所、标的和编号匹配，未知或冲突不猜', async () => {
  const request: InfoRequest = async query => {
    assert.equal(query.user, USER);
    if (query.type === 'userFillsByTime') {
      assert.deepEqual(query, { type: 'userFillsByTime', user: USER, aggregateByTime: false, startTime: T - 24 * HOUR, endTime: T + 99 });
      return [fill(T + 100, 5), fill(T + 4, 3), fill(T + 3, 2), { ...fill(T + 2, 1, 'io:MU'), side: 'B' },
        fill(T + 1, 1), fill(T - 1, 0), fill(T + 2, 9, 'BTC')];
    }
    if (query.type === 'userFunding') return [funding(T - 1, 'io:MU'), funding(T, 'io:MU'), funding(T, 'other:MU')];
    assert.deepEqual(query, { type: 'historicalOrders', user: USER });
    return [...orders, { order: { coin: 'xyz:MU', oid: 2, reduceOnly: true } }, { order: { coin: 'xyz:MU', oid: 2, reduceOnly: false } }];
  };
  const { fills, funding: paid, coverage } = await readHistory(USER, T, T + 100, request);
  assert.deepEqual(fills.map(f => [f.at - T, f.reduceOnly]), [[1, true], [2, false], [3, null], [4, null]]);
  assert.deepEqual(fills[1], { coin: 'io:MU', at: T + 2, oid: 1, tid: 1, side: 'buy', price: 11.2,
    qty: 0.02, pos: 0.03, feeUsd: 0.01, realizedPnlUsd: -0.2, reduceOnly: false });
  assert.deepEqual(paid, [{ coin: 'io:MU', at: T, pos: -3.4, rate: -0.00001, amountUsd: -0.02 }]);
  assert.equal(coverage.fillsStart, 'observed');
});

test('成交和结算保留原始全市场边界，翻页重叠去重，同毫秒新记录不丢', async () => {
  const result = await readHistory(USER, T, T + 1000, async ({ type, startTime }) => {
    if (type === 'userFillsByTime') {
      if (startTime === T - 24 * HOUR) return Array.from({ length: 2000 }, (_, i) => fill(T + (i < 1998 ? 1 : 2), i, i === 1998 ? 'xyz:MU' : 'ETH'));
      assert.equal(startTime, T + 2);
      return [fill(T + 2, 1998), fill(T + 2, 2000, 'io:MU'), fill(T + 3, 2001)];
    }
    if (type === 'userFunding') {
      if (startTime === T) return Array.from({ length: 500 }, (_, i) => funding(T + i, i === 499 ? 'io:MU' : 'ETH'));
      assert.equal(startTime, T + 499);
      return [funding(T + 499, 'io:MU'), funding(T + 499, 'xyz:MU')];
    }
    return Array(2000).fill(orders[0]);
  });
  assert.deepEqual(result.fills.map(f => f.tid), [1998, 2000, 2001]);
  assert.equal(result.funding.length, 2);
  assert.deepEqual(result.coverage, { fillPages: 2, fundingPages: 2, fillsStart: 'unknown', orderRows: 2000, orderLimitReached: true });
});

test('分页不动、边界丢失、历史保留上限均拒绝，空白前缀不证明没有成交', async () => {
  let calls = 0;
  await assert.rejects(readHistory(USER, T, T + HOUR, async () => {
    calls++;
    return Array.from({ length: 500 }, (_, i) => fill(T + i, i));
  }), /未前进/);
  assert.equal(calls, 2);
  await assert.rejects(readHistory(USER, T, T + HOUR, async ({ startTime }) =>
    startTime === T - 24 * HOUR ? Array.from({ length: 500 }, (_, i) => fill(T + i, i)) : []), /边界缺失/);
  const all = Array.from({ length: 10_000 }, (_, i) => fill(T + Math.floor(i / 10), i, 'BTC'));
  await assert.rejects(readHistory(USER, T, T + HOUR, async ({ startTime }) =>
    all.filter(f => f.time >= Number(startTime)).slice(0, 2000)), /10000/);
  await assert.rejects(readHistory(USER, T, T + HOUR, async () => [{ time: T - 1 }]), /编号/);
  assert.equal((await readHistory(USER, T, T + HOUR, async () => [])).coverage.fillsStart, 'unknown');
});

test('历史字段缺失、非 USDC 手续费或相同编号的成交冲突不静默累计', async () => {
  const item = fill(T, 1);
  for (const rows of [[{ ...item, feeToken: 'HYPE' }], [{ ...item, startPosition: '' }], [item, { ...item, sz: '2' }]]) {
    await assert.rejects(readHistory(USER, T, T + 100, async ({ type }) => type === 'userFillsByTime' ? rows : []), /USDC|数值|冲突/);
  }
});

test('实际资金费率按 UTC 整点对齐，不带地址、不补缺腿、不跨查询边界', async () => {
  const seen: unknown[] = [];
  const rates = await readRates('MU', T, T + 3 * HOUR, async body => {
    const { coin } = body;
    assert.deepEqual(body, { type: 'fundingHistory', coin, startTime: T, endTime: T + 3 * HOUR - 1 });
    seen.push(coin);
    const point = (time: number) => ({ coin, time, fundingRate: coin === 'xyz:MU' ? '0.00002' : '-0.00001' });
    return coin === 'xyz:MU'
      ? [point(T + 2 * HOUR + 5), point(T + HOUR), point(T), point(T + 3 * HOUR)]
      : [point(T + 45), point(T + 2 * HOUR), point(T + 3 * HOUR)];
  });
  assert.deepEqual(seen, ['xyz:MU', 'io:MU']);
  assert.deepEqual(rates, [T, T + 2 * HOUR].map(at => ({ at, aRate: 0.00002, bRate: -0.00001 })));
  await assert.rejects(readRates('MU', T, T + 10, async () => [{ coin: 'xyz:TSLA', time: T, fundingRate: 0 }]), /合约/);
});

test('无效查询不发请求，网络只访问固定公开入口，超限和无效应答不回显正文', async t => {
  let count = 0;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://api.hyperliquid.xyz/info');
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    assert.ok(init.signal instanceof AbortSignal);
    count++;
    return count === 1 ? Response.json([]) : new Response(count === 2 ? USER : ' '.repeat(4 * 1024 * 1024) + '[]');
  });
  await assert.rejects(readHistory(USER, T, T + 7 * 24 * HOUR + 1), /七天/);
  await assert.rejects(readHistory('0x01', T, T + 1), /地址/);
  await assert.rejects(readRates('xyz:MU', T, T + 1), /裸代码/);
  assert.equal(count, 0);
  assert.deepEqual(await requestInfo({ type: 'allMids' }), []);
  await assert.rejects(requestInfo({ type: 'historicalOrders', user: USER }), (err: Error) => !err.message.includes(USER));
  await assert.rejects(requestInfo({ type: 'allMids' }), /4 MiB/);
});
