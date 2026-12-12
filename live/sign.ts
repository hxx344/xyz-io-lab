// Adapted from trading-platform@2db6436 src/live/hyperliquid-signing.ts.
// https://github.com/hyperliquid-dex/hyperliquid-python-sdk/blob/master/hyperliquid/utils/signing.py
import { keccak256, signDigest } from './secp256k1.ts';
export { addressOf } from './secp256k1.ts';

export type WireOrder = {
  asset: number;
  buy: boolean;
  price: string;
  size: string;
  reduceOnly: boolean;
  cloid: string;
};
type Cancel = Pick<WireOrder, 'asset' | 'cloid'>;
type Value = string | boolean | number | Value[] | { [key: string]: Value };

// Only the MessagePack subset used by the actions below. Preserve insertion order.
// The only integers are fixed leverage 1 (positive fixint) and HIP-3 IDs (uint32).
function pack(value: Value): Buffer {
  if (typeof value === 'boolean') return Buffer.of(value ? 0xc3 : 0xc2);
  if (typeof value === 'number') {
    if (value === 1) return Buffer.of(1);
    const bytes = Buffer.alloc(5);
    bytes[0] = 0xce;
    bytes.writeUInt32BE(value, 1);
    return bytes;
  }
  if (typeof value === 'string') {
    const bytes = Buffer.from(value);
    const n = bytes.length;
    if (n > 255) throw new RangeError('签名字段过长');
    return Buffer.concat([n < 32 ? Buffer.of(0xa0 | n) : Buffer.of(0xd9, n), bytes]);
  }
  if (Array.isArray(value)) {
    if (value.length > 15) throw new RangeError('签名列表过长');
    return Buffer.concat([Buffer.of(0x90 | value.length), ...value.map(pack)]);
  }
  const entries = Object.entries(value);
  if (entries.length > 15) throw new RangeError('签名对象过大');
  return Buffer.concat([Buffer.of(0x80 | entries.length), ...entries.flatMap(([k, v]) => [pack(k), pack(v)])]);
}

const hashText = (value: string) => keccak256(Buffer.from(value));
const domainType = hashText('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)');
const chainAndContract = Buffer.alloc(64);
chainAndContract.writeUInt16BE(1337, 30); // uint256 chain ID, then the zero address
const domain = keccak256(Buffer.concat([domainType, hashText('Exchange'), hashText('1'), chainAndContract]));
const agent = hashText('Agent(string source,bytes32 connectionId)');
const mainnet = hashText('a');

function signed(action: Value, nonce: number, expiresAfter: number, key: string): object {
  if (!Number.isSafeInteger(nonce) || nonce <= 0 || !Number.isSafeInteger(expiresAfter) || expiresAfter <= nonce) {
    throw new RangeError('签名时间或有效期无效');
  }
  // uint64 nonce || 00 (no vault) || 00 (expiresAfter marker) || uint64 expiresAfter
  const suffix = Buffer.alloc(18);
  suffix.writeBigUInt64BE(BigInt(nonce));
  suffix.writeBigUInt64BE(BigInt(expiresAfter), 10);
  const connectionId = keccak256(Buffer.concat([pack(action), suffix]));
  const struct = keccak256(Buffer.concat([agent, mainnet, connectionId]));
  const digest = keccak256(Buffer.concat([Buffer.of(0x19, 0x01), domain, struct]));
  return { action, nonce, expiresAfter, signature: signDigest(digest, key) };
}

function encodeBatch<T, U>(items: readonly T[], encode: (item: T) => U): U[] {
  if (!Array.isArray(items)) throw new TypeError('批次格式无效');
  if (items.length === 1) return [encode(items[0])];
  if (items.length === 2) return [encode(items[0]), encode(items[1])];
  throw new RangeError('批次数量无效');
}

// The caller binds the actual XYZ/IO asset IDs.
function checkAsset(asset: number): void {
  if (!Number.isSafeInteger(asset) || asset < 110_000 || asset >= 100_000_000) throw new RangeError('HIP-3 资产编号无效');
}

// The caller verifies ownership of each cloid.
function reference(item: Cancel): Cancel {
  if (!item || typeof item !== 'object') throw new TypeError('订单引用无效');
  const { asset, cloid } = item;
  checkAsset(asset);
  if (typeof cloid !== 'string' || !/^0x[0-9a-f]{32}$/.test(cloid)) throw new TypeError('订单编号无效');
  return { asset, cloid };
}

function decimal(value: string): boolean {
  return typeof value === 'string' && value !== '0' && /^(?:0|[1-9]\d*)(?:\.\d{0,7}[1-9])?$/.test(value);
}

function orderWire(item: WireOrder) {
  const { asset, cloid } = reference(item);
  const { buy, price, size, reduceOnly } = item;
  if (typeof buy !== 'boolean' || typeof reduceOnly !== 'boolean') throw new TypeError('订单方向或减仓标记无效');
  if (!decimal(price) || !decimal(size)) throw new TypeError('价格或数量文本无效');
  return { a: asset, b: buy, p: price, s: size, r: reduceOnly, t: { limit: { tif: 'Ioc' } }, c: cloid };
}

export function signedOrders(orders: readonly WireOrder[], nonce: number, expiresAfter: number, key: string): object {
  const wires = encodeBatch(orders, orderWire);
  const [first, second] = wires;
  if (second && (first.a === second.a || first.c === second.c || first.r !== second.r)) {
    throw new RangeError('订单资产、编号重复或开平混用');
  }
  if (!first.r && (!second || first.b === second.b || first.s !== second.s)) {
    throw new RangeError('开仓必须双腿等量反向');
  }
  return signed({ type: 'order', orders: wires, grouping: 'na' }, nonce, expiresAfter, key);
}

export function signedCancel(cancels: readonly Cancel[], nonce: number, expiresAfter: number, key: string): object {
  const refs = encodeBatch(cancels, reference);
  if (refs.length === 2 && refs[0].cloid === refs[1].cloid) throw new RangeError('撤单编号重复');
  return signed({ type: 'cancelByCloid', cancels: refs }, nonce, expiresAfter, key);
}

export function signedOneX(asset: number, isCross: boolean, nonce: number, expiresAfter: number, key: string): object {
  checkAsset(asset);
  if (typeof isCross !== 'boolean') throw new TypeError('保证金模式无效');
  return signed({ type: 'updateLeverage', asset, isCross, leverage: 1 }, nonce, expiresAfter, key);
}
