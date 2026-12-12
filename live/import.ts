import {
  closeSync, constants, fstatSync, lstatSync, openSync, readSync, type BigIntStats,
} from 'node:fs';
import { dirname, resolve } from 'node:path';

type Paths = { accountFile: string; keysFile: string; rootUid: number };
const installed: Paths = {
  accountFile: '/opt/xyz-io-lab/accounts.env',
  keysFile: '/var/lib/trading-platform-dex/live-keys.json',
  rootUid: 0,
};
const windows = process.platform === 'win32';
const stat = (path: string) => lstatSync(path, { bigint: true });

function same(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.uid === b.uid && a.gid === b.gid && a.mode === b.mode;
}

// 先逐级拒绝链接和可被其他用户替换的目录，再检查文件。只在合成测试中允许经过 /tmp。
function source(path: string, uid: number, limit: number, rootUid: number, fixture: boolean) {
  if (resolve(path) !== path) throw Error();
  const parent = dirname(path), chain: string[] = [];
  for (let dir = parent; ; dir = dirname(dir)) {
    chain.unshift(dir);
    if (dir === dirname(dir)) break;
  }
  const dirs = chain.map(dir => {
    const info = stat(dir);
    if (!info.isDirectory()) throw Error();
    if (!windows) {
      const owner = dir === parent ? uid : rootUid;
      const system = fixture && dir !== parent && info.uid === 0n;
      const sticky = system && (info.mode & 0o1000n) !== 0n;
      if ((!system && info.uid !== BigInt(owner)) || (!sticky && (info.mode & 0o022n))) throw Error();
    }
    return info;
  });
  const file = stat(path);
  if (!file.isFile() || file.nlink !== 1n || file.size <= 0n || file.size > BigInt(limit) ||
      (!windows && (file.uid !== BigInt(uid) || (file.mode & 0o7777n) !== 0o600n))) throw Error();
  const matches = (now: BigIntStats) => same(file, now) && file.nlink === now.nlink &&
    file.size === now.size && file.mtimeNs === now.mtimeNs && file.ctimeNs === now.ctimeNs;
  // 不比较目录时间戳。其他文件的更新不改变路径身份。
  const current = () => chain.every((dir, i) => same(dirs[i], stat(dir))) && matches(stat(path));
  function read(beforeRead?: () => void) {
    const bytes = Buffer.alloc(Number(file.size) + 1);
    const flags = windows ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK | constants.O_NOCTTY;
    const fd = openSync(path, constants.O_RDONLY | flags);
    try {
      if (!matches(fstatSync(fd, { bigint: true })) || !current()) throw Error();
      // 到这里仅打开并核对了描述符。必须等上层同步完成一次性占用才能读第一个字节。
      beforeRead?.();
      if (!matches(fstatSync(fd, { bigint: true })) || !current()) throw Error();
      let count = 0;
      while (count < bytes.length) {
        const n = readSync(fd, bytes, count, bytes.length - count, null);
        if (!n) break;
        count += n;
      }
      if (count !== bytes.length - 1 || !matches(fstatSync(fd, { bigint: true })) || !current()) throw Error();
      return new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, count));
    } finally {
      bytes.fill(0);
      closeSync(fd);
    }
  }
  return { read, current };
}

function account(text: string) {
  const match = /^XYZ_REFERENCE=(0x[0-9a-fA-F]{40})\nXYZ_ACCOUNT=(0x[0-9a-fA-F]{40})\nIO_ACCOUNT=(0x[0-9a-fA-F]{40})\n?$/.exec(text);
  if (!match) throw Error();
  const user = match[2].toLowerCase();
  if (user !== match[3].toLowerCase() || user === match[1].toLowerCase() || /^0x0+$/.test(user)) throw Error();
  return user;
}

function fields(value: unknown, allowed: string[]): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !allowed.includes(key))) throw Error();
}

function wallet(value: unknown, user: string) {
  fields(value, ['address', 'privateKey']);
  const { address, privateKey } = value;
  if (typeof address !== 'string' || address.toLowerCase() !== user ||
      typeof privateKey !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(privateKey) ||
      /^0x0+$/.test(privateKey)) throw Error();
  return privateKey.toLowerCase();
}

function credential(text: string, user: string) {
  const keys: unknown = JSON.parse(text);
  fields(keys, ['version', 'entropy', 'xyz', 'lighter', 'rh', 'entropy_scalp']);
  // 旧服务只写无空白的地址、密钥和整数。拒绝重复键和转义字段造成的歧义。
  if (keys.version !== 1 || JSON.stringify(keys) !== text.replace(/[ \t\r\n]/g, '')) throw Error();
  if (Object.hasOwn(keys, 'xyz')) wallet(keys.xyz, user);
  return wallet(keys.entropy, user);
}

/** 第一阶段只读公开地址。正式入口只传入已验证的 DEX 服务 UID，paths 限合成测试。 */
export function openImport(dexUid: number, paths?: Paths) {
  let issue = 'IMPORT_UID';
  try {
    if (!Number.isSafeInteger(dexUid) || dexUid <= 0 || dexUid >= 0xffffffff || (windows && !paths)) throw Error();
    const { accountFile, keysFile, rootUid } = paths ?? installed;
    issue = 'IMPORT_ACCOUNTS';
    const accounts = source(accountFile, rootUid, 512, rootUid, !!paths);
    const user = account(accounts.read());
    let keys: ReturnType<typeof source> | undefined;
    // 观察到吊销后即使原文件又移回原处，也不恢复这次导入。
    let valid = true;
    const current = () => {
      try { valid = valid && accounts.current() && (!keys || keys.current()); } catch { valid = false; }
      return valid;
    };
    function readKey(claim: () => void) {
      if (keys || !current()) throw Error('IMPORT_CHANGED');
      let stage = 'IMPORT_KEYS';
      try {
        keys = source(keysFile, dexUid, 8192, rootUid, !!paths);
        const text = keys.read(() => {
          stage = 'IMPORT_CHANGED';
          if (!current()) throw Error();
          stage = 'IMPORT_GUARD';
          claim();
          stage = 'IMPORT_CHANGED';
          if (!current()) throw Error();
          stage = 'IMPORT_KEYS';
        });
        const key = credential(text, user);
        stage = 'IMPORT_CHANGED';
        if (!current()) throw Error();
        return key;
      } catch {
        valid = false;
        throw Error(stage);
      }
    }
    return { user, readKey, current };
  } catch {
    // 文件系统及 JSON 的异常可能带路径或原文，不能透传或保留 cause。
    throw new Error(issue);
  }
}
