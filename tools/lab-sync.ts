// 本地只取回服务端已封口的数据，既不发送 API 令牌也不访问交易所。
import { createHash, randomBytes } from 'node:crypto';
import { get } from 'node:http';
import { closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { BATCH, BATCH_PATH, PORT, tailAddress, validTelemetry } from '../src/reference-capture.ts';
import { MAX_INDEX_FILES, MAX_RAW_BYTES, MAX_SEGMENT_BYTES, SEGMENT, readSegment } from '../src/reference-spool.ts';
import { archiveSegments, HOT_LIMIT, hotBytes, syncLock, validateRow } from './lab-archive.ts';
import { labHost } from './lab-host.ts';
import { syncTiming } from './lab-timing.ts';

const MAX_INDEX_BYTES = 1024 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true });
const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
type Index = {
  version: number; at: number; files: string[]; truncated: boolean; telemetry?: Record<string, unknown>;
  batch?: { version: number; maxFiles: number; maxBytes: number }; sizes?: number[];
};

function request(host: string, path: string) {
  const limit = path === '/v1/index' ? MAX_INDEX_BYTES : path.startsWith(BATCH_PATH) ? BATCH.maxBytes : MAX_SEGMENT_BYTES;
  return new Promise<Buffer>((resolve, reject) => {
    const req = get({ host, port: PORT, path, agent: false, headers: { 'X-XYZ-Lab': '1' }, signal: AbortSignal.timeout(15_000) }, res => {
      if (res.statusCode !== 200) { res.destroy(); reject(Error('服务器未提供分片')); return; }
      const chunks: Buffer[] = [];
      let bytes = 0;
      res.on('error', reject);
      res.on('data', (block: Buffer) => {
        bytes += block.length;
        if (bytes > limit) { res.destroy(Error('分片超限')); return; }
        chunks.push(block);
      });
      res.on('end', () => res.complete ? resolve(Buffer.concat(chunks, bytes)) : reject(Error('应答不完整')));
    });
    req.on('error', reject);
  });
}

function parseIndex(body: Buffer): Index {
  if (body.length > MAX_INDEX_BYTES) throw Error('服务器清单超限');
  const index: Index = JSON.parse(utf8.decode(body));
  if (!Number.isSafeInteger(index?.version) || index.version < 1 || !Number.isSafeInteger(index.at) || index.at < 0
    || !Array.isArray(index.files) || index.files.length > MAX_INDEX_FILES || typeof index.truncated !== 'boolean'
    || !index.files.every((s, i) => typeof s === 'string' && SEGMENT.exec(s)?.[0] === s && (!i || index.files[i - 1] < s))
    || (index.telemetry !== undefined && !validTelemetry(index.telemetry))) throw Error('服务器清单无效');
  const { batch, sizes, files } = index;
  if (batch !== undefined || sizes !== undefined) {
    if (batch?.version !== BATCH.version || !Number.isSafeInteger(batch.maxFiles) || batch.maxFiles < 1 || batch.maxFiles > BATCH.maxFiles
      || !Number.isSafeInteger(batch.maxBytes) || batch.maxBytes < 1 || batch.maxBytes > BATCH.maxBytes
      || !Array.isArray(sizes) || sizes.length !== files.length || !sizes.every((n, i) => Number.isSafeInteger(n)
        && n > 0 && n <= MAX_SEGMENT_BYTES && n + 4 + files[i].length <= batch.maxBytes)) throw Error('服务器批量清单无效');
  }
  return index;
}

function validate(name: string, bytes: Buffer) {
  if (bytes.length > MAX_SEGMENT_BYTES || digest(bytes) !== SEGMENT.exec(name)![3]) throw Error('分片超限或摘要错误');
  const text = utf8.decode(gunzipSync(bytes, { maxOutputLength: MAX_RAW_BYTES }));
  if (!text.endsWith('\n') || text.length < 2) throw Error('分片未封口');
  for (let start = 0; start < text.length;) {
    const end = text.indexOf('\n', start);
    validateRow(JSON.parse(text.slice(start, end)));
    start = end + 1;
  }
}

function prepareStorage(storage: string) {
  // 新建目录前先检查每层路径，避免沿已有的符号链接或 junction 创建缓存。
  const paths: string[] = [];
  for (let path = storage; ; path = dirname(path)) {
    paths.unshift(path);
    if (path === dirname(path)) break;
  }
  for (const path of paths) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) mkdirSync(path, { mode: 0o700 });
    else if (!stat.isDirectory()) throw Error('本地缓存目录异常');
  }
  const initial = paths.slice(-2).map(path => ({ path, stat: lstatSync(path, { bigint: true }) }));
  return () => {
    for (const { path, stat } of initial) {
      const now = lstatSync(path, { bigint: true });
      if (!now.isDirectory() || now.dev !== stat.dev || now.ino !== stat.ino) throw Error('本地缓存目录异常');
    }
  };
}

export async function sync(host: string, root: string, read = request) {
  if (!tailAddress(host)) throw Error('需要指定服务器的 Tailscale IPv4');
  if (!isAbsolute(root)) throw Error('本地缓存目录须为绝对路径');
  const storage = join(resolve(root), digest(host));
  const verifyDirectory = prepareStorage(storage);
  const lock = syncLock(resolve(root), digest(host));
  try { return await transfer(host, storage, verifyDirectory, read); }
  finally { lock.close(); }
}

async function transfer(host: string, storage: string, verifyDirectory: () => void, read: typeof request) {
  const index = parseIndex(await read(host, '/v1/index'));
  verifyDirectory();
  const retained = !index.truncated && index.files.length ? new Set(index.files) : undefined;
  const initialBytes = hotBytes(storage);
  let received = 0, reused = 0, batchRequests = 0, singleRequests = 0, receivedBytes = 0;
  const end = performance.now() + 240_000;
  const missing: number[] = [];
  for (const [i, name] of index.files.entries()) {
    if (performance.now() >= end) break;
    if (!lstatSync(join(storage, name), { throwIfNoEntry: false })) { missing.push(i); continue; }
    const local = readSegment(storage, name);
    if (index.sizes && local.length !== index.sizes[i]) throw Error('分片长度与清单不符');
    reused++;
  }

  function save(name: string, bytes: Buffer) {
    validate(name, bytes);
    verifyDirectory();
    if (initialBytes + receivedBytes + bytes.length > HOT_LIMIT) throw Error('本机热缓存已满，保留已验证分片');
    const file = join(storage, name), part = join(storage, '.' + randomBytes(16).toString('hex') + '.part');
    const fd = openSync(part, 'wx', 0o600);
    const initial = fstatSync(fd, { bigint: true });
    try {
      try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
      verifyDirectory();
      const stat = lstatSync(part, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || stat.dev !== initial.dev || stat.ino !== initial.ino
        || stat.size !== BigInt(bytes.length) || lstatSync(file, { throwIfNoEntry: false })) throw Error('本地缓存文件已变更');
      renameSync(part, file);
    } catch (error) {
      verifyDirectory();
      const stat = lstatSync(part, { bigint: true, throwIfNoEntry: false });
      if (stat?.dev === initial.dev && stat.ino === initial.ino) unlinkSync(part);
      throw error;
    }
    received++;
    receivedBytes += bytes.length;
  }

  const { batch, sizes } = index;
  for (let start = 0; start < missing.length && performance.now() < end;) {
    if (!batch || !sizes) {
      const name = index.files[missing[start++]];
      singleRequests++;
      save(name, await read(host, '/v1/segments/' + name));
      continue;
    }
    const names: string[] = [];
    let total = 0;
    while (start + names.length < missing.length && names.length < batch.maxFiles) {
      const i = missing[start + names.length], name = index.files[i];
      const next = total + 4 + name.length + sizes[i];
      if (next > batch.maxBytes) break;
      names.push(name);
      total = next;
    }
    batchRequests++;
    const body = await read(host, BATCH_PATH + names.join(','));
    if (body.length > total) throw Error('批量分片超长');
    let offset = 0;
    for (const name of names) {
      const payload = offset + 4 + name.length, size = sizes[missing[start]];
      if (payload + size > body.length || body.readUInt32BE(offset) !== size
        || !body.subarray(offset + 4, payload).equals(Buffer.from(name))) throw Error('批量分片不完整或顺序错误');
      save(name, body.subarray(payload, payload + size));
      offset = payload + size;
      start++;
    }
  }
  verifyDirectory();
  const archive = archiveSegments(storage, { retained: index.files.length === received + reused ? retained : undefined });
  return { storage, serverAt: index.at, version: index.version, received, reused, truncated: index.truncated,
    telemetry: index.telemetry ?? null, batchRequests, singleRequests, receivedBytes, archive,
    remaining: index.files.length - received - reused, latest: index.files.at(-1) ?? null };
}

export async function syncConfigured(host: string) {
  const result = await sync(host, join(homedir(), '.cache/xyz-io-lab/sources'));
  const timing = await syncTiming(host, result.version);
  return { ...result, timing };
}

// 单独看两路盘口，只读索引，不下载分片、领取轮次或读取测时文件。
export async function readBookComparison(host = labHost(), read = request) {
  if (!tailAddress(host)) throw Error('无效设备');
  const index = parseIndex(await read(host, '/v1/index'));
  const stream = index.telemetry?.stream as Record<string, unknown> | undefined;
  return { version: index.version, serverAt: index.at, asOf: stream?.to ?? null, comparison: stream?.comparison ?? null };
}

if (import.meta.main) {
  try {
    if (process.argv[2] === '--comparison') {
      console.log(JSON.stringify(await readBookComparison()));
    } else {
      const result = await syncConfigured(labHost(process.argv[2]));
      console.log(JSON.stringify(result));
      if (result.remaining || result.truncated || !result.latest) process.exitCode = 2;
    }
  } catch (err) {
    const limit = err instanceof Error && /^(列式归档已满|本机热缓存已满|本机列式归档已达容量上限)/.test(err.message);
    console.error(limit ? '本机缓存或归档已满，需扩容或转存。已保留现有数据。' : '未完成取回，请核实采集服务、指定设备和本地缓存');
    process.exitCode = 1;
  }
}
