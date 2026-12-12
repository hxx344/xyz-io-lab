import assert from 'node:assert/strict';
import test from 'node:test';
import { addressOf, signedCancel, signedOneX, signedOrders, type WireOrder } from '../live/sign.ts';
import { signDigest } from '../live/secp256k1.ts';

// Public example from hyperliquid-python-sdk/tests/signing_test.py. No funded key.
const key = '0x' + '0123456789'.repeat(6) + '0123';
const nonce = 1_700_000_000_123;
const expiresAfter = nonce + 3_000;
const left: WireOrder = { asset: 110003, buy: true, price: '182.35', size: '0.5', reduceOnly: false, cloid: '0x' + 'ab'.repeat(16) };
const right: WireOrder = { asset: 200005, buy: false, price: '182.4', size: '0.5', reduceOnly: false, cloid: '0x' + 'cd'.repeat(16) };
const close = { ...left, buy: false, reduceOnly: true, size: '0.00000001' };
const sign = (orders: readonly WireOrder[]) => signedOrders(orders, nonce, expiresAfter, key);

test('公开 SDK 向量的地址、签名与恢复位', () => {
  assert.equal(addressOf(key), '0x14791697260e4c9a71f18484c9f997b308e59325');
  assert.equal(addressOf(key.slice(2)), addressOf(key));
  // Mainnet SDK plain order vector (Gtc, no cloid) at the digest level only.
  const digest = Buffer.from('a5cfed1f2d7948de30aecacc7fea3c5e05c1e759020e96239847879b906f801e', 'hex');
  assert.deepEqual(signDigest(digest, key), {
    r: '0xd65369825a9df5d80099e513cce430311d7d26ddf477f5b3a33d2806b100d78e',
    s: '0x2b54116ff64054968aa237c20ca9ff68000f977c93289157748a3162b6ea940e',
    v: 28,
  });
});

// These fixed signatures were computed independently using Python msgpack,
// PyCryptodome Keccak/RFC6979 and affine secp256k1, checked against the SDK above.
test('双腿等量反向 IOC 的主网签名覆盖两腿、顺序、nonce 和 expiresAfter', () => {
  const orders = [{ ...left, builder: {}, tif: 'Gtc' }, right];
  const body = sign(orders);
  const signature = {
    r: '0xf1d5a5c06fdc45825d8363cfcaf27c415f3ed4ac82abbb6f3240696c9dd2e9a8',
    s: '0x6d8735b6360598dd83001f86b538dc52db8f087e9c1855ad55abdee391f07fae',
    v: 27,
  };
  assert.deepEqual(body, {
    action: {
      type: 'order',
      orders: [
        { a: 110003, b: true, p: '182.35', s: '0.5', r: false, t: { limit: { tif: 'Ioc' } }, c: left.cloid },
        { a: 200005, b: false, p: '182.4', s: '0.5', r: false, t: { limit: { tif: 'Ioc' } }, c: right.cloid },
      ],
      grouping: 'na',
    },
    nonce, expiresAfter, signature,
  });
  for (const changed of [
    sign([right, left]),
    sign([left, { ...right, price: '182.45' }]),
    signedOrders(orders, nonce + 1, expiresAfter, key),
    signedOrders(orders, nonce, expiresAfter + 1, key),
  ]) {
    assert.notDeepEqual(Reflect.get(changed, 'signature'), signature);
  }
});

test('只减仓允许按实际成交单腿或双腿不等量处理', () => {
  assert.deepEqual(sign([close]), {
    action: {
      type: 'order',
      orders: [{ a: 110003, b: false, p: '182.35', s: '0.00000001', r: true, t: { limit: { tif: 'Ioc' } }, c: left.cloid }],
      grouping: 'na',
    },
    nonce, expiresAfter,
    signature: {
      r: '0xea03223ed3d2de7c7eebcd7ee278f872859d8e0b3a97147a18858cb27137f431',
      s: '0x3ee46b22c9a3bf5e091bd8d7f925481e9bcbcf4b6916b32366b72d2120af26a0',
      v: 28,
    },
  });
  const body = sign([close, { ...right, buy: true, reduceOnly: true }]);
  const { orders } = Reflect.get(body, 'action');
  assert.deepEqual(orders.map((o: { r: boolean; s: string }) => [o.r, o.s]), [[true, '0.00000001'], [true, '0.5']]);
});

test('撤销只编码 asset 和 cloid，主网签名绑定有效期', () => {
  const body = signedCancel([left, right], nonce, expiresAfter, key);
  assert.deepEqual(body, {
    action: { type: 'cancelByCloid', cancels: [{ asset: 110003, cloid: left.cloid }, { asset: 200005, cloid: right.cloid }] },
    nonce, expiresAfter,
    signature: {
      r: '0xfe76465f30294aaf698f048209f41f1af5c26440d89f62b59783f1821e1d4d58',
      s: '0x3fdeb422efaa26a9db795c38576f1fdd4264457b96c80a3f5db2e641744d4343',
      v: 27,
    },
  });
  assert.doesNotThrow(() => signedCancel([left], nonce, expiresAfter, key));
  for (const cancels of [[], [left, left], [left, right, left]]) {
    assert.throws(() => signedCancel(cancels, nonce, expiresAfter, key));
  }
});

test('1 倍设置按 SDK 字段顺序签名，全仓和逐仓均使用单字节杠杆值', () => {
  // Independently encoded with Python msgpack and signed as above.
  for (const { asset, isCross, signature } of [
    {
      asset: 110_000, isCross: true,
      signature: {
        r: '0x41dbdae919111a37de22266a0908051c68cf6948b1782d375c70f7cb162add23',
        s: '0x73319158e7b330c5e9e6b0d8594dc20e38bfce8b27b8b8dae1474a6392cb65d2',
        v: 27,
      },
    },
    {
      asset: 99_999_999, isCross: false,
      signature: {
        r: '0xc3b5fdb3e3e84642357560121f547b6a9d335ba8b9b14a34b75d0bd91d60f5c7',
        s: '0x3228af576a539069775842e7026f9207c6aa14235bcfd303e4a0bc19fe779c75',
        v: 27,
      },
    },
  ]) {
    assert.deepEqual(signedOneX(asset, isCross, nonce, expiresAfter, key), {
      action: { type: 'updateLeverage', asset, isCross, leverage: 1 },
      nonce, expiresAfter, signature,
    });
  }
  for (const bad of [0, 1, 'false', 'cross', null, undefined, {}]) {
    assert.throws(() => signedOneX(left.asset, bad as boolean, nonce, expiresAfter, key), TypeError);
  }
});

test('拒绝单腿开仓、混合开平、重复腿、同向或不等量开仓及畸形批次', () => {
  for (const orders of [
    [], [left], [left, right, close], [close, right], [left, { ...right, reduceOnly: true }],
    [left, { ...right, asset: left.asset }], [left, { ...right, cloid: left.cloid }],
    [left, { ...right, buy: true }], [left, { ...right, size: '1' }], new Array<WireOrder>(2),
  ]) assert.throws(() => sign(orders));
});

test('拒绝非 HIP-3 编号、非规范十进制、错误标志和格式不符的 cloid', () => {
  for (const asset of [1, 100000, 109999, 100000000, 100000010, 110000.5, NaN, Infinity]) {
    assert.throws(() => sign([{ ...close, asset }]));
    assert.throws(() => signedCancel([{ ...left, asset }], nonce, expiresAfter, key));
    assert.throws(() => signedOneX(asset, true, nonce, expiresAfter, key), RangeError);
  }
  for (const cloid of ['', left.cloid.slice(2), left.cloid + '0', left.cloid.replace('a', 'A'), left.cloid + '\n']) {
    assert.throws(() => sign([{ ...close, cloid }]));
    assert.throws(() => signedCancel([{ ...left, cloid }], nonce, expiresAfter, key));
  }
  for (const bad of ['', '0', '0.0', '01', '-1', '+1', '.5', '1.', '2.10', '1e-8', '0.000000001', ' 1', '1\n', 1, true]) {
    for (const name of ['price', 'size']) assert.throws(() => sign([{ ...close, [name]: bad }]));
  }
  for (const name of ['buy', 'reduceOnly']) {
    for (const bad of [0, 1, 'false', null]) assert.throws(() => sign([{ ...close, [name]: bad }]));
  }
});

test('拒绝无效时间和密钥，报错不带调用参数', () => {
  for (const [n, expiry] of [
    [0, expiresAfter], [nonce, nonce], [nonce, nonce - 1], [nonce + 0.5, expiresAfter],
    [nonce, expiresAfter + 0.5], [NaN, expiresAfter], [nonce, Infinity], [nonce, 2 ** 53],
  ]) {
    assert.throws(() => signedOrders([left, right], n, expiry, key));
    assert.throws(() => signedCancel([left], n, expiry, key));
    assert.throws(() => signedOneX(left.asset, false, n, expiry, key));
  }
  for (const bad of ['invalid-key-sentinel', key + '\n', '0'.repeat(64), 'f'.repeat(64)]) {
    for (const call of [
      () => addressOf(bad),
      () => signedOrders([close], nonce, expiresAfter, bad),
      () => signedOneX(left.asset, true, nonce, expiresAfter, bad),
    ]) {
      assert.throws(call, (error: Error) => error instanceof TypeError && !error.message.includes(bad));
    }
  }
  const marker = 'hidden-parameter';
  assert.throws(() => sign([{ ...close, price: marker }]), (error: Error) => !error.message.includes(marker));
  assert.throws(() => signedCancel([{ ...left, cloid: marker }], nonce, expiresAfter, key),
    (error: Error) => !error.message.includes(marker));
});
