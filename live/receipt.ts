import {
  createCipheriv, createDecipheriv, createHash, createPublicKey, diffieHellman,
  generateKeyPairSync, hkdfSync, randomBytes, type KeyObject,
} from 'node:crypto';
import { chmodSync, lstatSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { check, type LiveResult } from './common.ts';
import { safeResult } from './report.ts';

const magic = Buffer.from('XYZ-TIME-1\n');
const spki = Buffer.from('302a300506032b656e032100', 'hex');
const hash = (b: Buffer) => createHash('sha256').update(b).digest();
const pub = (key: KeyObject) => key.export({ type: 'spki', format: 'der' }).subarray(-32);
const dir = '/run/xyz-io-timing';
function derive(peer: Buffer, key: KeyObject, recipient: Buffer, release: string) {
  check(peer.length === 32 && /^[0-9a-f]{64}$/.test(release), 'RECEIVER_FORMAT');
  const publicKey = createPublicKey({ key: Buffer.concat([spki, peer]), format: 'der', type: 'spki' });
  const value = diffieHellman({ privateKey: key, publicKey });
  check(value.length === 32 && !value.equals(Buffer.alloc(32)), 'RECEIVER_INVALID');
  try {
    return Buffer.from(hkdfSync('sha256', value, hash(recipient), Buffer.concat([magic, Buffer.from(release, 'hex')]), 32));
  } finally { value.fill(0); }
}

// 原机只取得接收公钥。协议版本、收件人和人工核验的发行包摘要绑定在同一条消息上。
export function sender(address: string, release: string) {
  const recipient = Buffer.from(address, 'base64url');
  check(recipient.length === 32 && recipient.toString('base64url') === address, 'RECEIVER_FORMAT');
  const { privateKey, publicKey } = generateKeyPairSync('x25519');
  const key = derive(recipient, privateKey, recipient, release);
  let used = false;
  return (result: LiveResult) => {
    check(!used, 'ALREADY_SEALED');
    used = true;
    const iv = randomBytes(12);
    const prefix = Buffer.concat([magic, hash(recipient), pub(publicKey), iv]);
    const seal = createCipheriv('aes-256-gcm', key, iv);
    key.fill(0);
    seal.setAAD(prefix);
    const plain = JSON.stringify({ at: Date.now(), result: safeResult(result) });
    const box = Buffer.concat([prefix, seal.update(plain, 'utf8'), seal.final(), seal.getAuthTag()]);
    check(box.length <= 128 * 1024, 'RECEIPT_OVERSIZE');
    return box;
  };
}

export function publishReceipt(box: Buffer) {
  const d = lstatSync(dir);
  check(d.isDirectory() && d.uid === 0 && (d.mode & 0o7777) === 0o755, 'RECEIPT_DIR');
  const tmp = join(dir, '.' + randomBytes(12).toString('hex'));
  writeFileSync(tmp, box, { mode: 0o600, flag: 'wx', flush: true });
  chmodSync(tmp, 0o644);
  renameSync(tmp, join(dir, 'report.bin'));
  return hash(box).toString('hex');
}

export function receiver(release: string) {
  check(/^[0-9a-f]{64}$/.test(release), 'BUNDLE_DIGEST');
  const { privateKey, publicKey } = generateKeyPairSync('x25519');
  const recipient = pub(publicKey), prefix = Buffer.concat([magic, hash(recipient)]);
  const since = Date.now();
  let seen = false;
  return {
    address: recipient.toString('base64url'),
    read(box: Buffer) {
      if (!box.subarray(0, prefix.length).equals(prefix)) return;
      const pos = prefix.length;
      check(!seen && box.length > pos + 60 && box.length <= 128 * 1024, 'STALE_RECEIPT');
      const key = derive(box.subarray(pos, pos + 32), privateKey, recipient, release);
      const open = createDecipheriv('aes-256-gcm', key, box.subarray(pos + 32, pos + 44));
      key.fill(0);
      open.setAAD(box.subarray(0, pos + 44));
      open.setAuthTag(box.subarray(-16));
      const data = JSON.parse(Buffer.concat([open.update(box.subarray(pos + 44, -16)), open.final()]).toString('utf8'));
      check(Number.isSafeInteger(data.at) && data.at >= since - 30000 && data.at <= Date.now() + 30000, 'RECEIPT_CLOCK');
      const result = safeResult(data.result);
      seen = true;
      return { at: data.at, release, digest: hash(box).toString('hex'), result };
    },
  };
}
