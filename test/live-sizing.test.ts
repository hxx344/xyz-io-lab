import assert from 'node:assert/strict';
import test from 'node:test';
import { formatUnits, parseUnits, planEntry, planExit, type Book, type Capacity } from '../live/sizing.ts';

const now = 1_800_000_000_000;
const book = (bid: string, ask: string): Book => ({ time: now, at: now, bid, ask, bidSize: '10', askSize: '10' });
const capacity = (markPx = '200'): Capacity => ({
  leverage: 1, availableToTrade: ['1200.0284740031', '1200.0'], maxTradeSzs: ['6.0000000013', '6'], markPx,
});
const fixture = () => ({
  now, freeUsdc: '1000',
  markets: { xyz: { asset: 110002, szDecimals: 3 }, io: { asset: 120003, szDecimals: 3 } },
  books: { xyz: book('199.98', '200'), io: book('200.04', '200.06') },
  capacity: { xyz: capacity(), io: capacity() },
});

test('十进制解析保留符号和最低位，签名字段去尾零，拒绝隐式舍入和回显', () => {
  assert.equal(parseUnits('-0.00000001000'), -1n);
  assert.equal(parseUnits('+009007199254740993.12345678000'), 900719925474099312345678n);
  assert.equal(formatUnits(parseUnits('-0012.340000000')), '-12.34');
  assert.equal(formatUnits(parseUnits('-0.0000')), '0');
  for (const n of [0n, -1n, 10n, -100_000_000n, 900719925474099312345678n]) {
    assert.equal(parseUnits(formatUnits(n)), n);
  }
  for (const s of ['0.000000001', '1e-6', ' 5', '1.', 'NaN', 'raw-data', '1\n', '', 10 as unknown as string]) {
    assert.throws(() => parseUnits(s), { message: 'INVALID_DECIMAL' });
  }
});

test('按可成交价差选择方向，固定腿序，按四笔限价与费用计往返损失', () => {
  const input = fixture();
  assert.deepEqual(planEntry(input), {
    cap: '15', estimatedLoss: '0.20943998',
    orders: [
      { dex: 'xyz', asset: 110002, buy: true, price: '200.1', size: '0.074', reduceOnly: false },
      { dex: 'io', asset: 120003, buy: false, price: '199.94', size: '0.074', reduceOnly: false },
    ],
  });
  // Both directions lose on entry, yet the better direction is still selected.
  input.books.io = book('199.96', '199.99');
  assert.deepEqual(planEntry(input).orders.map(o => o.buy), [false, true]);
});

test('按统一可用额向下取 1.5%，最高价格留改善空间，向下对齐共同步长', () => {
  const input = fixture();
  input.freeUsdc = '1001';
  assert.equal(planEntry(input).orders[0].size, '0.074', '0.075 按现价未超额，但缺少 10bp 余量');
  input.freeUsdc = '1000.12345678';
  input.capacity.io.markPx = '225';
  input.markets.xyz.szDecimals = 2;
  const plan = planEntry(input);
  assert.equal(plan.cap, '15.00185185');
  assert.deepEqual(plan.orders.map(o => o.size), ['0.06', '0.06']);
  assert.throws(() => planEntry({ ...input, freeUsdc: '0' }), { message: 'NOTIONAL_TOO_SMALL' });
});

test('按每腿可成交价和委托限价检查最低 10 USDC，不能抬量', () => {
  const input = fixture();
  for (const freeUsdc of ['666.66666666', '667', '669']) {
    assert.throws(() => planEntry({ ...input, freeUsdc }), { message: 'NOTIONAL_TOO_SMALL' });
  }
  input.freeUsdc = '669';
  input.books.io = book('200.10', '200.11');
  assert.deepEqual(planEntry(input).orders.map(o => [o.size, o.price]), [['0.05', '200.1'], ['0.05', '200']]);
});

test('任一腿杠杆异常、无效资产、标记价或倒挂盘口均拒绝', () => {
  for (const dex of ['xyz', 'io'] as const) {
    const input = fixture();
    input.capacity[dex].leverage = 2;
    assert.throws(() => planEntry(input), { message: 'INVALID_LEVERAGE' });
    input.capacity[dex] = capacity('0');
    assert.throws(() => planEntry(input), { message: 'INVALID_MARK' });
    input.capacity[dex] = capacity();
    input.books[dex] = book('201', '200');
    assert.throws(() => planEntry(input), { message: 'INVALID_BOOK' });
  }
  const input = fixture();
  input.markets.io.asset = input.markets.xyz.asset;
  assert.throws(() => planEntry(input), { message: 'INVALID_MARKET' });
  for (const szDecimals of [-1, 0.1, 7]) {
    const invalid = fixture();
    invalid.markets.io.szDecimals = szDecimals;
    assert.throws(() => planEntry(invalid), { message: 'INVALID_MARKET' });
  }
});

test('任一侧深度、可交易量或可用额不足均拒绝，超精度额度不得向上取整', () => {
  for (const dex of ['xyz', 'io'] as const) {
    for (const side of ['bidSize', 'askSize'] as const) {
      const input = fixture();
      input.books[dex][side] = '0.07399999';
      assert.throws(() => planEntry(input), { message: 'INSUFFICIENT_DEPTH' });
    }
    for (const k of [0, 1]) {
      const input = fixture();
      input.capacity[dex].maxTradeSzs[k] = '0.0739999999';
      assert.throws(() => planEntry(input), { message: 'INSUFFICIENT_CAPACITY' });
      input.capacity[dex].maxTradeSzs[k] = '0.0740000001';
      input.capacity[dex].availableToTrade[k] = '14.8118399999';
      assert.throws(() => planEntry(input), { message: 'INSUFFICIENT_CAPACITY' });
    }
  }
});

test('双腿均核查交易所时间、接收时间和相互时差，边界可用', () => {
  const check = (xyz: Partial<Book>, io: Partial<Book> = {}) => {
    const input = fixture();
    Object.assign(input.books.xyz, xyz);
    Object.assign(input.books.io, io);
    return planEntry(input);
  };
  assert.doesNotThrow(() => check({ time: now + 250 }));
  assert.doesNotThrow(() => check({ time: now - 2_000, at: now - 1_000 }, { time: now - 1_000 }));
  for (const stale of [{ time: now + 251 }, { time: now - 2_001 }, { at: now - 2_001 }, { at: now - 251 },
    { time: NaN }, { at: now + 251 }]) {
    assert.throws(() => check(stale), { message: 'STALE_BOOK' });
  }
  assert.throws(() => check({ time: now - 1_001 }), { message: 'BOOK_SKEW' });
  assert.throws(() => check({ time: now - 1_001, at: now - 1_001 }, { time: now - 1_001 }), { message: 'BOOK_SKEW' });
});

test('两盘可用额只取较小值，预留每笔 30 bp 后达到 1 USDC 拒绝', () => {
  const input = fixture();
  input.capacity = { xyz: capacity('100'), io: capacity('100') };
  input.books = { xyz: book('99.899', '100.1'), io: book('99.899', '100.1') };
  input.capacity.xyz.availableToTrade[0] = '500.0000000001';
  assert.throws(() => planEntry(input), { message: 'INSUFFICIENT_CAPACITY' });
  input.capacity.xyz.availableToTrade[0] = '800.0000000001';
  assert.equal(planEntry(input).cap, '12');
  for (const d of [input.capacity.xyz, input.capacity.io]) d.availableToTrade = ['10000','10000'];
  // 两盘各损失 0.30 加两次手续费 0.60。0.555 单位为 0.999，下一步长就超限。
  assert.equal(planEntry({ ...input, freeUsdc: '3710' }).estimatedLoss, '0.999');
  for (const freeUsdc of ['3720', '9000']) {
    assert.throws(() => planEntry({ ...input, freeUsdc }), { message: 'LOSS_LIMIT' });
  }
});

test('部分成交单腿按净仓反向只减，数量不向上取整，忽略双侧深度与入场最低额', () => {
  const { markets, books } = fixture();
  const thin = { ...books.xyz, askSize: '0', bidSize: '0.0001' };
  const exit = (qty: string, attempt: number) => planExit('xyz', markets.xyz, thin, now, qty, attempt);
  assert.deepEqual(exit('0.00199999', 0), {
    dex: 'xyz', asset: 110002, buy: false, price: '199.89', size: '0.001', reduceOnly: true,
  });
  assert.deepEqual([0, 1, 2].map(n => exit('-0.001', n).price), ['200.1', '200.3', '200.6']);
  assert.deepEqual([0, 1, 2].map(n => exit('0.001', n).price), ['199.89', '199.69', '199.39']);
  const buy = planExit('io', markets.io, books.io, now, '-0.3335', 0);
  assert.deepEqual([buy.dex, buy.buy, buy.reduceOnly, buy.size], ['io', true, true, '0.333']);
  for (const qty of ['0', '-0.00099999']) assert.throws(() => exit(qty, 0), { message: 'INVALID_POSITION' });
  for (const n of [-1, 0.5, 3, NaN]) assert.throws(() => exit('1', n), { message: 'INVALID_ATTEMPT' });
  assert.throws(() => planExit('io', markets.io, books.io, now + 2_001, '-1', 0), { message: 'STALE_BOOK' });
});

test('按限价所在数量级、永续小数位与整数例外向内取整，不为成交突破 5bp', () => {
  const price = (szDecimals: number, bid: string, ask: string, qty = '-1') =>
    planExit('io', { asset: 120003, szDecimals }, book(bid, ask), now, qty, 0).price;
  assert.equal(price(0, '123455', '123456'), '123517');
  assert.equal(price(2, '9.9998', '9.9999'), '10.004');
  assert.equal(price(1, '0.01233', '0.01234'), '0.01234');
  assert.equal(price(3, '100.01', '100.1', '1'), '99.96');
  assert.equal(price(6, '100', '101'), '101');
  assert.throws(() => price(6, '100', '100.01'), { message: 'UNMARKETABLE_LIMIT' });
});
