import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeInventory } from '../src/reference-inventory.ts';
import type { ReferenceFill, ReferenceFunding } from '../src/reference-types.ts';

function fill(coin: string, at: number, pos: number, change: number, extra: Partial<ReferenceFill> = {}): ReferenceFill {
  return {
    coin, at, pos, qty: Math.abs(change), side: change > 0 ? 'buy' : 'sell', price: 100,
    oid: at, tid: at, feeUsd: 0.25, realizedPnlUsd: 0, reduceOnly: false, ...extra,
  };
}
const pair = (at: number, pos: number, change: number, reduceOnly = false) => [
  fill('xyz:MU', at, pos, change, { reduceOnly }), fill('io:MU', at, -pos, -change, { reduceOnly }),
];
const cost = (coin: string, at: number, pos: number, amountUsd: number): ReferenceFunding =>
  ({ coin, at, pos, amountUsd, rate: 0.0001 });

test('同毫秒乱序拆单按成交前仓位串联，短时补腿取实际加权价，翻仓分拆减旧和开新数量', () => {
  const fills = [
    fill('xyz:MU', 10, 0.1, 0.3, { tid: 1, price: 104 }), fill('xyz:MU', 10, 0, 0.1, { tid: 3 }),
    fill('io:MU', 10, 0, -0.2, { price: 98 }), fill('io:MU', 2010, -0.2, -0.2),
    ...pair(3000, 0.4, 0.4), ...pair(4000, 0.8, -0.1), ...pair(5000, 0.7, -1), ...pair(6000, -0.3, 0.3, true),
  ];
  const { events, summary } = analyzeInventory(fills.toReversed(), []);
  assert.deepEqual(events[0], { symbol: 'MU', at: 2010, before: 0, after: 0.4, aPrice: 103, bPrice: 99, reduceOnly: false });
  assert.deepEqual(events.map(e => [e.before, e.after]), [[0, 0.4], [0.4, 0.8], [0.8, 0.7], [0.7, -0.3], [-0.3, 0]]);
  const mu = summary.bySymbol.MU;
  assert.deepEqual(mu.events, { open: 1, add: 1, reduce: 1, close: 1, flip: 1 });
  assert.equal(mu.flipCloseQty, 0.7);
  assert.equal(mu.flipOpenQty, 0.3);
  assert.equal(mu.unmatchedFills, 0);
  assert.equal(mu.fundingUsd, null);
});

test('持仓跨期按旧仓减平，未知委托中断尾段，同单多笔按单统计且不重复计费', () => {
  const partial = fill('io:MU', 10, -4, 1, { reduceOnly: null, realizedPnlUsd: 8 });
  const funding = cost('xyz:MU', 5, 4, -1);
  const { events, summary } = analyzeInventory([
    ...pair(20, 3, -1, true), fill('xyz:MU', 10, 4, -1, { reduceOnly: true }), partial, { ...partial },
    fill('xyz:MU', 30, 2, -1, { reduceOnly: true }), fill('xyz:MU', 30, 1, -1, { tid: 31, reduceOnly: true }),
    fill('io:MU', 30, -2, 2, { reduceOnly: true, realizedPnlUsd: -3, feeUsd: -0.125 }),
  ], [funding, cost('io:MU', 5, -4, 2.5), { ...funding }]);
  const mu = summary.bySymbol.MU;
  assert.deepEqual(events.map(e => e.reduceOnly), [null, true, true]);
  assert.deepEqual(mu.start, { xyz: 4, io: -4 });
  assert.deepEqual(mu.end, { xyz: 0, io: 0 });
  assert.deepEqual(mu.events, { open: 0, add: 0, reduce: 2, close: 1, flip: 0 });
  assert.deepEqual(summary.duplicates, { fills: 1, funding: 1 });
  assert.deepEqual(summary.orders, { total: 6, regular: 0, unknown: 1, reduceOnly: 5 });
  assert.deepEqual(summary.reduceOnlyTail, { fromAt: 20, fills: 5, orders: 4 });
  assert.equal(mu.feeUsd, 1.375);
  assert.equal(mu.realizedPnlUsd, 5);
  assert.equal(mu.fundingUsd, 1.5);
});

test('不跨长间隔拼单，恢复对冲后接着识别；单腿及仅有资金费的标的不产生配对事件', () => {
  const { events, summary } = analyzeInventory([
    fill('xyz:MU', 1, 0, 1), fill('io:MU', 1000, 0, -0.7), fill('io:MU', 2002, -0.7, -0.3),
    ...pair(3000, 1, 1), fill('io:NVDA', 3000, -2, 2),
  ], [cost('xyz:AAPL', 100, 0.1 + 0.2, 1), cost('xyz:AAPL', 200, 0.3, -2)]);
  assert.deepEqual(events.map(e => [e.symbol, e.at, e.before, e.after]), [['MU', 3000, 1, 2]]);
  const { MU, NVDA, AAPL } = summary.bySymbol;
  assert.equal(MU.unmatchedFills, 3);
  assert.equal(MU.unmatched.outsideWindow, 2);
  assert.equal(NVDA.unmatched.oneLeg, 1);
  assert.deepEqual(NVDA.end, { xyz: null, io: 0 });
  assert.equal(AAPL.fills, 0);
  assert.equal(AAPL.feeUsd, null);
  assert.equal(AAPL.fundingUsd, -1);
  assert.equal(AAPL.fundingByLeg.io.amountUsd, null);
  assert.deepEqual(AAPL.start, { xyz: 0.3, io: null });
  assert.deepEqual(AAPL.end, AAPL.start);
  assert.equal(AAPL.chainBreaks, 0);
});

test('同毫秒断链、快照跳仓与双腿混向均不生成机会，后续可证明的批次独立识别', () => {
  const { events, summary } = analyzeInventory([
    ...pair(10, 0, 1), fill('xyz:MU', 20, 1, 1), fill('xyz:MU', 20, 3, 1, { tid: 21 }), fill('io:MU', 20, -1, -2),
    ...pair(40, 3, 1), fill('xyz:MU', 50, 4, 2), fill('xyz:MU', 50, 6, -1, { tid: 51 }), fill('io:MU', 50, -4, -1),
    ...pair(60, 5, -1), ...pair(70, 4, -1),
  ], [cost('xyz:MU', 55, 4, 0.5)]);
  assert.deepEqual(events.map(e => e.at), [10, 40, 70]);
  const mu = summary.bySymbol.MU;
  assert.equal(mu.chainBreaks, 3);
  assert.equal(mu.unmatched.mixedDirection, 3);
  assert.equal(mu.unmatchedFills, 8);
  assert.equal(mu.feeUsd, 3.5);
});

test('相同成交或结算标识的字段互相冲突时拒绝累计', () => {
  const f = fill('xyz:MU', 10, 0, 1), paid = cost('io:MU', 10, 1, -0.1);
  assert.throws(() => analyzeInventory([f, { ...f, qty: 2 }], []), /数据冲突/);
  assert.throws(() => analyzeInventory([], [paid, { ...paid, amountUsd: 0.1 }]), /数据冲突/);
  assert.throws(() => analyzeInventory([{ ...f, price: NaN }], []), /无效的参考记录/);
});

test('翻仓含两种委托标记时保留未知，不能用较粗的步长抹掉不对称期初仓和残量', () => {
  const { events, summary } = analyzeInventory([
    fill('xyz:MU', 10, 0.7, 0.3), fill('io:MU', 10, -0.7001, -0.2999),
    ...pair(20, 1, -1, true), fill('xyz:MU', 20, 0, -2, { tid: 21, oid: 21 }),
    fill('io:MU', 20, 0, 2, { tid: 21, oid: 21 }),
    fill('xyz:MU', 30, -2, 1), fill('io:MU', 30, 2, -1.0001),
  ], []);
  assert.deepEqual(events.map(e => [e.before, e.after, e.reduceOnly]), [[1, -2, null]]);
  assert.equal(summary.bySymbol.MU.unmatched.asymmetric, 4);
  assert.deepEqual(summary.bySymbol.MU.end, { xyz: -1, io: 0.9999 });
});
