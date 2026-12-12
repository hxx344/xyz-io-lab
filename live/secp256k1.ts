// Adapted from trading-platform@2db6436 src/core/secp256k1.ts (Keccak, RFC 6979, low-s ECDSA).
// Node's native curve code computes kG. BigInt arithmetic is still NOT constant-time.
// Use only inside the isolated, one-shot local signer. No remote signing interface.
import { createECDH, createHmac } from 'node:crypto';

// 24 个 Keccak-f[1600] 轮常数的低/高 32 位拆分，消除 BigInt 循环分配。
const ROUND_CONSTANTS = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n, 0x000000000000808bn, 0x0000000080000001n,
  0x8000000080008081n, 0x8000000000008009n, 0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n, 0x8000000000008002n, 0x8000000000000080n,
  0x000000000000800an, 0x800000008000000an, 0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];
const RC_LO = Uint32Array.from(ROUND_CONSTANTS, c => Number(c & 0xffffffffn));
const RC_HI = Uint32Array.from(ROUND_CONSTANTS, c => Number((c >> 32n) & 0xffffffffn));
/** Rho rotation of lane x + 5y. */
const ROTATIONS = [0, 1, 62, 28, 27, 36, 44, 6, 55, 20, 3, 10, 43, 25, 39, 41, 45, 15, 21, 8, 18, 2, 61, 56, 14];
const PI_TARGET = new Int32Array(25);
for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) PI_TARGET[x + 5 * y] = (y + 5 * ((2 * x + 3 * y) % 5)) * 2;
const RATE = 136;
function permute(state: Uint32Array): void {
  const colLo = new Uint32Array(5), colHi = new Uint32Array(5), moved = new Uint32Array(50);
  for (let round = 0; round < 24; round++) {
    for (let x = 0; x < 5; x++) {
      const i = x * 2;
      colLo[x] = state[i]! ^ state[i + 10]! ^ state[i + 20]! ^ state[i + 30]! ^ state[i + 40]!;
      colHi[x] = state[i + 1]! ^ state[i + 11]! ^ state[i + 21]! ^ state[i + 31]! ^ state[i + 41]!;
    }
    for (let x = 0; x < 5; x++) {
      const x1 = (x + 1) % 5, x4 = (x + 4) % 5;
      const rLo = (colLo[x1]! << 1) | (colHi[x1]! >>> 31);
      const rHi = (colHi[x1]! << 1) | (colLo[x1]! >>> 31);
      const mixLo = colLo[x4]! ^ rLo, mixHi = colHi[x4]! ^ rHi;
      for (let y = 0; y < 50; y += 10) {
        const idx = x * 2 + y;
        state[idx] ^= mixLo;
        state[idx + 1] ^= mixHi;
      }
    }
    for (let i = 0; i < 25; i++) {
      const lo = state[i * 2]!, hi = state[i * 2 + 1]!, rot = ROTATIONS[i]!, dst = PI_TARGET[i]!;
      if (rot === 0) {
        moved[dst] = lo;
        moved[dst + 1] = hi;
      } else if (rot < 32) {
        moved[dst] = (lo << rot) | (hi >>> (32 - rot));
        moved[dst + 1] = (hi << rot) | (lo >>> (32 - rot));
      } else if (rot === 32) {
        moved[dst] = hi;
        moved[dst + 1] = lo;
      } else {
        const s = rot - 32;
        moved[dst] = (hi << s) | (lo >>> (32 - s));
        moved[dst + 1] = (lo << s) | (hi >>> (32 - s));
      }
    }
    for (let y = 0; y < 50; y += 10) {
      for (let x = 0; x < 5; x++) {
        const i = y + x * 2, i1 = y + ((x + 1) % 5) * 2, i2 = y + ((x + 2) % 5) * 2;
        state[i] = moved[i]! ^ (~moved[i1]! & moved[i2]!);
        state[i + 1] = moved[i + 1]! ^ (~moved[i1 + 1]! & moved[i2 + 1]!);
      }
    }
    state[0] ^= RC_LO[round]!;
    state[1] ^= RC_HI[round]!;
  }
}

export function keccak256(input: Uint8Array): Uint8Array {
  const padded = new Uint8Array(Math.ceil((input.length + 1) / RATE) * RATE);
  padded.set(input);
  padded[input.length] = padded[input.length]! | 0x01;
  padded[padded.length - 1] = padded[padded.length - 1]! | 0x80;
  const state = new Uint32Array(50);
  const view = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
  for (let offset = 0; offset < padded.length; offset += RATE) {
    for (let lane = 0; lane < RATE / 8; lane++) {
      const idx = lane * 2;
      state[idx] ^= view.getUint32(offset + lane * 8, true);
      state[idx + 1] ^= view.getUint32(offset + lane * 8 + 4, true);
    }
    permute(state);
  }
  const out = new Uint8Array(32), result = new DataView(out.buffer);
  for (let lane = 0; lane < 4; lane++) {
    result.setUint32(lane * 8, state[lane * 2]!, true);
    result.setUint32(lane * 8 + 4, state[lane * 2 + 1]!, true);
  }
  return out;
}

const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

const mod = (value: bigint, modulus: bigint): bigint => { const rest = value % modulus; return rest < 0n ? rest + modulus : rest; };
function inverse(value: bigint, modulus: bigint): bigint {
  let low = mod(value, modulus), high = modulus, lowCoefficient = 1n, highCoefficient = 0n;
  if (low === 0n) throw new RangeError('no inverse');
  while (low > 1n) {
    const quotient = high / low;
    [low, high] = [high - quotient * low, low];
    [lowCoefficient, highCoefficient] = [highCoefficient - quotient * lowCoefficient, lowCoefficient];
  }
  return mod(lowCoefficient, modulus);
}

const toBytes = (value: bigint): Buffer => Buffer.from(value.toString(16).padStart(64, '0'), 'hex');
const toBigInt = (bytes: Uint8Array): bigint => BigInt('0x' + Buffer.from(bytes).toString('hex'));

function privateScalar(privateKey: string): bigint {
  if (typeof privateKey !== 'string' || !/^(0x)?[0-9a-fA-F]{64}$/.test(privateKey)) throw new TypeError('私钥格式无效');
  const scalar = BigInt('0x' + privateKey.replace(/^0x/, ''));
  if (scalar === 0n || scalar >= N) throw new TypeError('私钥超出范围');
  return scalar;
}

function multiplyG(scalar: bigint): Buffer {
  const ec = createECDH('secp256k1');
  const bytes = toBytes(scalar);
  try {
    ec.setPrivateKey(bytes);
    return ec.getPublicKey(undefined, 'uncompressed').subarray(1);
  } finally {
    bytes.fill(0);
  }
}

export function addressOf(privateKey: string): string {
  const point = multiplyG(privateScalar(privateKey));
  return '0x' + Buffer.from(keccak256(point).subarray(12)).toString('hex');
}

/** RFC 6979 deterministic nonce for a 32-byte digest, HMAC-SHA256. */
function deterministicNonce(digest: Uint8Array, scalar: bigint): bigint {
  const hmac = (key: Uint8Array, ...data: Uint8Array[]): Uint8Array => {
    const mac = createHmac('sha256', key);
    for (const part of data) mac.update(part);
    return mac.digest();
  };
  const secret = toBytes(scalar), reduced = toBytes(mod(toBigInt(digest), N));
  let v: Uint8Array = new Uint8Array(32).fill(1), k: Uint8Array = new Uint8Array(32);
  try {
    k = hmac(k, v, Uint8Array.of(0), secret, reduced);
    v = hmac(k, v);
    k = hmac(k, v, Uint8Array.of(1), secret, reduced);
    v = hmac(k, v);
  } finally {
    secret.fill(0);
  }
  for (;;) {
    v = hmac(k, v);
    const candidate = toBigInt(v);
    if (candidate > 0n && candidate < N) return candidate;
    k = hmac(k, v, Uint8Array.of(0));
    v = hmac(k, v);
  }
}

export function signDigest(digest: Uint8Array, privateKey: string): { r: string; s: string; v: number } {
  if (digest.length !== 32) throw new TypeError('摘要必须为 32 字节');
  const scalar = privateScalar(privateKey), nonce = deterministicNonce(digest, scalar);
  const point = multiplyG(nonce);
  const r = toBigInt(point.subarray(0, 32));
  let s = mod(inverse(nonce, N) * (toBigInt(digest) + r * scalar), N);
  // The wire format can represent only recovery IDs 0 and 1.
  if (r === 0n || r >= N || s === 0n) throw new RangeError('签名失败');
  let parity = point[63]! & 1;
  if (s > N / 2n) { s = N - s; parity ^= 1; }
  return { r: '0x' + toBytes(r).toString('hex'), s: '0x' + toBytes(s).toString('hex'), v: 27 + parity };
}
