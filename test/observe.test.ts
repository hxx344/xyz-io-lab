import assert from 'node:assert/strict';
import test from 'node:test';
import type { InfoRequest } from '../src/reference-history.ts';
import { observe } from '../src/reference-observe.ts';

const NOW = 1_800_000_000_000;
const reference = '0x' + 'a'.repeat(40), xyz = '0x' + 'b'.repeat(40), io = '0x' + 'c'.repeat(40);
const pair = (symbol: string, ageMs: number, before: number, after: number, reduceOnly = false) =>
  ['xyz', 'io'].map((dex, i) => ({
    time: NOW - ageMs, coin: `${dex}:${symbol}`, side: (after > before) !== !!i ? 'B' : 'A',
    startPosition: String(i ? -before : before), px: '100', sz: String(Math.abs(after - before)),
    tid: 827345100 + ageMs, oid: 927345100 + ageMs, fee: '0.01', feeToken: 'USDC', closedPnl: '0', reduceOnly,
  }));
const level = (px: string, sz = '3') => ({ px, sz, n: 1 });
const book = (coin: unknown, time = NOW) => ({ coin, time, levels: coin === 'xyz:MU'
  ? [[level('98')], [level('100', '1'), level('102', '2')]] : [[level('100')], [level('101')]] });
const fixture = (fills: ReturnType<typeof pair>, extra: InfoRequest): InfoRequest => async body => {
  if (body.type === 'userFillsByTime') {
    assert.equal(body.user, reference);
    assert.equal(body.endTime, NOW - 1);
    return [...pair('PREFIX', 86_400_001, 0, 1), ...fills];
  }
  if (body.type === 'historicalOrders') return fills.map(({ coin, oid, reduceOnly }) => ({ order: { coin, oid, reduceOnly } }));
  if (body.type === 'userFunding') return [];
  return extra(body);
};

test('只读历史分类、未匹配缺口和只减仓尾段，绝不把旧信号转为跟单', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const fills = [pair('TSLA', 900_000, 0, 1)[0], ...pair('MU', 800_000, 0, 1), ...pair('MU', 700_000, 1, 3),
    ...pair('MU', 600_000, 3, 2, true), ...pair('MU', 500_000, 2, -1), ...pair('MU', 400_000, -1, 0, true)];
  const r = await observe({ reference }, fixture(fills, async body => {
    assert.equal(body.type, 'l2Book');
    return book(body.coin);
  }));
  assert.deepEqual([r.readOnly, r.followAllowed, r.accounts], [true, false, null]);
  assert.deepEqual([r.from, r.to], [NOW - 86_400_000, NOW]);
  assert.ok(!r.bySymbol.some(s => s.symbol === 'PREFIX'));
  assert.deepEqual(r.recent.map(e => e.kind), ['close', 'flip', 'reduce', 'add', 'open']);
  assert.deepEqual([r.recent[0].symbol, r.recent[0].ageMs, r.recent[0].reduceOnly], ['MU', 400_000, true]);
  assert.equal(r.bySymbol.find(s => s.symbol === 'TSLA')?.unmatchedFills, 1);
  assert.deepEqual(r.reduceOnlyTail, { fromAt: NOW - 400_000, fills: 2, orders: 2 });
  const q = r.quotes[0];
  assert.deepEqual([q.gap, q.validUntil], [null, NOW + 2_000]);
  assert.equal(q.buyXyzSellIo?.qty, 3);
  assert.equal(q.buyXyzSellIo?.ioVwap, 100);
  assert.ok(Math.abs(q.buyXyzSellIo!.xyzVwap - 304 / 3) < 1e-9);
  assert.ok(Math.abs(q.buyXyzSellIo!.grossBps - (300 / 304 - 1) * 10_000) < 1e-9);
  assert.ok(q.sellXyzBuyIo!.grossBps < 0);
});

test('两腿分账户按 dex 读取，保留最小偏差，只看最近两个已配对标的，不带原始记录或地址', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const coins: unknown[] = [];
  const fills = [...pair('OLD', 30, 0, -1), ...pair('NVDA', 20, 0, 1), ...pair('MU', 10, 0, 1)];
  const r = await observe({ reference, xyz, io }, fixture(fills, async body => {
    if (body.type === 'l2Book') { coins.push(body.coin); return book(body.coin); }
    assert.equal(body.type, 'clearinghouseState');
    assert.equal(body.user, body.dex === 'xyz' ? xyz : io);
    return { time: NOW - 100, accountValue: 'private', assetPositions: [
      { position: { coin: `${body.dex}:MU`, szi: body.dex === 'xyz' ? '0.10000001' : '-0.1', entryPx: 'private' } },
      { position: { coin: 'other:OTHER', szi: '2' } },
    ] };
  }));
  assert.deepEqual(coins.sort(), ['io:MU', 'io:NVDA', 'xyz:MU', 'xyz:NVDA']);
  assert.deepEqual(r.accounts?.rows, [{ symbol: 'MU', xyz: 0.10000001, io: -0.1, imbalance: 1e-8 }]);
  const json = JSON.stringify(r);
  for (const hidden of [reference, xyz, io, 'private', 'OTHER', 'oid', 'tid', '8273451', '9273451', 'levels']) assert.ok(!json.includes(hidden));
});

test('缺账户不臆造零仓，快照过期不推断对冲完成，网络与坏仓位错误抛给入口', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const snapshot = (time: number, szi: string) => ({ time, assetPositions: [{ position: { coin: 'xyz:MU', szi } }] });
  const one = await observe({ reference, xyz }, fixture([], async body => {
    assert.equal(body.dex, 'xyz');
    return snapshot(NOW, '1');
  }));
  assert.deepEqual(one.accounts?.rows, [{ symbol: 'MU', xyz: 1, io: null, imbalance: null }]);
  assert.deepEqual(one.quotes, []);
  await assert.rejects(observe({ reference, xyz, io }, fixture([], async () => snapshot(NOW, '1'))), /场所不符/);
  const stale = await observe({ reference, xyz, io }, fixture([], async body => body.dex === 'xyz'
    ? snapshot(NOW - 31_000, '1') : { time: NOW - 31_000, assetPositions: [] }));
  assert.deepEqual([stale.accounts?.gap, stale.accounts?.rows[0].imbalance], ['stale', null]);
  await assert.rejects(observe({ reference, xyz }, fixture([], async () => snapshot(NOW, ''))));
  await assert.rejects(observe({ reference }, fixture(pair('MU', 10, 0, 1), async () => { throw new Error('offline'); })), /offline/);
  await assert.rejects(observe({ reference, xyz: 'bad' }, async () => assert.fail('无效地址不能发往交易所')));
});

test('过期、未来、不同步、错标的和倒挂均无有效报价，单向深度不足只影响该方向', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const probe = async (replacement: unknown) => (await observe({ reference }, fixture(pair('MU', 10, 0, 1),
    async body => body.coin === 'xyz:MU' ? replacement : book(body.coin)))).quotes[0];
  const valid = book('xyz:MU');
  for (const [data, reason] of [[book('xyz:MU', NOW - 2_000), 'stale'], [book('xyz:MU', NOW + 1), 'future'],
    [book('xyz:MU', NOW - 1_001), 'skew'], [book('xyz:NVDA'), 'invalidBook'],
    [{ ...valid, levels: [[level('101')], [level('99')]] }, 'invalidBook']] as const) {
    const q = await probe(data);
    assert.deepEqual([q.gap, q.buyXyzSellIo, q.sellXyzBuyIo], [reason, null, null]);
  }
  const thin = await probe({ ...valid, levels: [[level('98')], [level('100', '2.99999999')]] });
  assert.deepEqual([thin.gap, thin.buyXyzSellIo], ['depth', null]);
  assert.ok(thin.sellXyzBuyIo);
});
