import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { gunzipSync, gzipSync } from 'node:zlib';
import { makeTempDir } from './helpers/temp-dir.ts';
import { readBookComparison, sync } from '../tools/lab-sync.ts';
import { BATCH, BATCH_PATH, PORT, exportServer } from '../src/reference-capture.ts';
import { MAX_RAW_BYTES, MAX_SEGMENT_BYTES, listSegments, openSpool, readSegment } from '../src/reference-spool.ts';

const host = '100.76.1.1', peer = '100.76.1.2';
const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const json = (data: unknown) => Buffer.from(JSON.stringify(data));
const legacy = (files: string[]) => json({ version: 2, at: Date.now(), truncated: false, files });

// 用真实导出处理器和低水位写流模拟慢设备，不在本机开放监听端口。
async function query(server: Server, url: string, options: { remote?: string; local?: string; host?: string; origin?: string } = {}) {
  const socket = { localAddress: options.local ?? host, remoteAddress: options.remote ?? peer };
  const headers = { host: options.host ?? host + ':' + PORT, 'x-xyz-lab': '1', origin: options.origin };
  let status = 200, length: number | undefined;
  const chunks: Buffer[] = [];
  const res = Object.assign(new Writable({ highWaterMark: 1, write(block, _, done) { chunks.push(block); setImmediate(done); } }), {
    setHeader(key: string, value: number) { if (key === 'Content-Length') length = value; },
    writeHead(n: number) { status = n; return this; },
  });
  const done = finished(res, { cleanup: true });
  server.emit('request', { socket, headers, url, method: 'GET' }, res);
  await done;
  const body = Buffer.concat(chunks);
  if (length !== undefined) assert.equal(body.length, length);
  return { status, body };
}

function fixture(t: TestContext, count = 3) {
  const root = makeTempDir('lab-transfer-', t), src = join(root, 'source'), storage = join(root, hash(host));
  const spool = openSpool(src, 3);
  const at = Date.now() - count * 60_000;
  for (let i = 0; i < count; i++) spool.write({ kind: 'sample', observedAt: at + i * 60_000, n: i });
  spool.close();
  const names = listSegments(src);
  const metrics = { rssBytes: 123, legs: { 'xyz:MU': { messages: 40, repeats: 19, bins: [0, 1, 2] } } };
  const server = exportServer(src, 3, host, peer, spool.reader, () => metrics);
  const paths: string[] = [];
  const read = async (target: string, path: string) => {
    assert.equal(target, host);
    paths.push(path);
    const { status, body } = await query(server, path);
    assert.equal(status, 200);
    return body;
  };
  return { root, src, storage, server, names, read, paths, metrics };
}

test('盘口对照只读一次匿名索引，旧版返回未知，超限时保留原诊断', async t => {
  const { read, paths, metrics } = fixture(t);
  assert.equal((await readBookComparison(host, read)).comparison, null);
  Object.assign(metrics, { to: 100, comparison: { started: 1, pairs: { MU: { l2: 7, l2Book: 1 } } } });
  const result = await readBookComparison(host, read);
  assert.equal(result.asOf, 100);
  assert.deepEqual(result.comparison, { started: 1, pairs: { MU: { l2: 7, l2Book: 1 } } });
  Object.assign(metrics, { comparison: { bins: Array(20000).fill(1) } });
  const fallback = JSON.parse((await read(host, '/v1/index')).toString()).telemetry.stream;
  assert.equal(fallback.comparison, undefined);
  assert.equal(fallback.rssBytes, 123);
  assert.deepEqual(paths, ['/v1/index', '/v1/index', '/v1/index']);
});

test('r2 逐片兼容，按清单仅取缺片，单批至多 24 片，再次同步只读索引', async t => {
  const { root, src, names, paths, read, metrics } = fixture(t, 28);
  const cached = [names[1], names[6]];
  const old = await sync(host, root, async (_, path) =>
    path === '/v1/index' ? legacy(cached) : readSegment(src, path.slice('/v1/segments/'.length)));
  assert.deepEqual([old.received, old.singleRequests, old.batchRequests, old.telemetry], [2, 2, 0, null]);
  const missing = names.filter(name => !cached.includes(name));
  const result = await sync(host, root, read);
  assert.deepEqual(paths, ['/v1/index', BATCH_PATH + missing.slice(0, 24).join(','), BATCH_PATH + missing.slice(24).join(',')]);
  assert.deepEqual([result.received, result.reused, result.batchRequests, result.singleRequests, result.remaining], [26, 2, 2, 0, 0]);
  assert.deepEqual(result.telemetry?.stream, metrics);
  assert.equal(result.receivedBytes, missing.reduce((sum, name) => sum + readSegment(src, name).length, 0));
  assert.deepEqual(listSegments(result.storage), names);
  paths.length = 0;
  assert.equal((await sync(host, root, read)).reused, 28);
  assert.deepEqual(paths, ['/v1/index']);
});

test('只列已封口片，复用单写者清单，主动回拨只留一条标记，诊断不输出字符串和超量字段', async t => {
  const dir = makeTempDir('lab-live-', t), spool = openSpool(dir, 3);
  t.after(() => spool.close());
  let metrics: Record<string, unknown> = { value: 'private' };
  const server = exportServer(dir, 3, host, peer, spool.reader, () => metrics);
  const index = async () => JSON.parse((await query(server, '/v1/index')).body.toString());
  const now = Date.now();
  spool.write({ kind: 'sample', observedAt: now });
  const pending = await index();
  assert.equal(pending.files.length, 0);
  assert.ok(pending.telemetry.spool.pendingBytes > 0);
  assert.equal(pending.telemetry.stream, undefined);
  metrics = { bins: Array(20_000).fill(1) };
  spool.write({ kind: 'gap', reason: 'clock_rollback', observedAt: now - 5 });
  const sealed = await index();
  assert.equal(sealed.files.length, 1);
  assert.equal(sealed.telemetry.spool.compressedBytes, sealed.sizes[0]);
  assert.equal(sealed.telemetry.stream, undefined);
  spool.close();
  const names = listSegments(dir);
  assert.equal(gunzipSync(readSegment(dir, names[1])).toString().match(/clock_rollback/g)?.length, 1);
  writeFileSync(join(dir, names[0].replace(/^\d{13}/, String(now + 5))), readSegment(dir, names[0]));
  assert.deepEqual((await index()).files, names);
});

test('批量路径沿用接口、设备、Host 和来源限制，拒绝越界、乱序、重复、目录替换与硬链接', async t => {
  const { server, src, names, root } = fixture(t, 25);
  const path = BATCH_PATH + names[0];
  for (const options of [{ remote: host }, { local: peer }, { host: 'localhost' }, { origin: 'https://other' }]) {
    assert.equal((await query(server, path, options)).status, 403);
  }
  for (const suffix of ['', '../secrets', 'x'.repeat(4000), names.join(','), names[0] + ',' + names[0],
    names[1] + ',' + names[0], names[0] + '.part', names[0] + '?download']) {
    assert.equal((await query(server, BATCH_PATH + suffix)).status, 404);
  }
  const target = join(root, 'copy');
  linkSync(join(src, names[0]), target);
  await assert.rejects(query(server, path));
  unlinkSync(target);
  renameSync(src, target);
  mkdirSync(src);
  assert.equal((await query(server, '/v1/index')).status, 404);
  assert.equal((await query(server, path)).status, 404);
});

test('限制总字节，批量预算不足时拆分，异常清单不能降级成逐片传输', async t => {
  const { root, src, names, read, paths } = fixture(t);
  const index = JSON.parse((await read(host, '/v1/index')).toString());
  for (const changes of [{ sizes: [] }, { sizes: [-1, 1, 2] }, { files: [names[1], names[0], names[2]] },
    { batch: null }, { batch: { ...BATCH, maxBytes: 1 } }, { batch: { ...BATCH, maxFiles: 25 } },
    { telemetry: { raw: 'private' } }, { telemetry: { bins: Array(20_000).fill(1) } }]) {
    await assert.rejects(sync(host, root, async () => json({ ...index, ...changes })), /清单/);
  }
  const maxBytes = 4 + names[0].length + Math.max(...index.sizes);
  const result = await sync(host, root, async (target, path) => path === '/v1/index'
    ? json({ ...index, batch: { ...BATCH, maxBytes } }) : read(target, path));
  assert.equal(result.batchRequests, names.length);
  assert.equal(paths.length, names.length + 1);
  for (const name of names) truncateSync(join(src, name), MAX_SEGMENT_BYTES);
  assert.equal((await query(exportServer(src, 3, host, peer), BATCH_PATH + names.join(','))).status, 404);
});

test('错片、长度、摘要及尾部损坏均失败，已验前缀保留且可断点续取', async t => {
  const { root, storage, names, read, paths } = fixture(t);
  const index = await read(host, '/v1/index'), batch = await read(host, BATCH_PATH + names.join(','));
  const first = 4 + names[0].length + batch.readUInt32BE(0);
  const swapped = Buffer.from(batch), badSize = Buffer.from(batch), badDigest = Buffer.from(batch);
  swapped.write(names[1], 4);
  badSize.writeUInt32BE(0);
  badDigest[first - 1] ^= 1;
  for (const corrupt of [swapped, badSize, badDigest, Buffer.concat([batch, Buffer.of(0)])]) {
    await assert.rejects(sync(host, root, async (_, path) => path === '/v1/index' ? index : corrupt), /分片/);
    assert.deepEqual(listSegments(storage), []);
  }
  await assert.rejects(sync(host, root, async (_, path) => path === '/v1/index' ? index : batch.subarray(0, first + 5)), /分片/);
  assert.deepEqual(listSegments(storage), names.slice(0, 1));
  paths.length = 0;
  const result = await sync(host, root, read);
  assert.equal(result.reused, 1);
  assert.deepEqual(paths, ['/v1/index', BATCH_PATH + names.slice(1).join(',')]);
});

test('逐片同样拒绝未封口、无效事件、非法 UTF-8 和超限解压结果', async t => {
  const { root, storage } = fixture(t);
  const row = '{"kind":"sample","version":2,"observedAt":1}';
  for (const text of [row, row.replace('sample', 'account') + '\n', row + '\n\n',
    '{"kind":"gap","version":3,"observedAt":1,"occurrences":2,"firstObservedAt":1,"lastObservedAt":2}\n',
    Buffer.concat([Buffer.from(row.slice(0, -1) + ',"field":"'), Buffer.of(255), Buffer.from('"}\n')]),
    row + ' '.repeat(MAX_RAW_BYTES) + '\n']) {
    const bytes = gzipSync(text), name = Date.now() + '-0000000000000000-' + hash(bytes) + '.jsonl.gz';
    await assert.rejects(sync(host, root, async (_, path) => path === '/v1/index' ? legacy([name]) : bytes));
  }
  assert.deepEqual(listSegments(storage), []);
});

test('缓存高于目标时，失败批次不回收原片，完整重试后才清掉已核对的热副本', async t => {
  const { storage, root, read } = fixture(t, 1);
  mkdirSync(storage);
  const time = Date.now() - 74 * 3600_000;
  const bytes = gzipSync(JSON.stringify({ kind: 'gap', version: 2, observedAt: time }) + '\n');
  const name = time + '-0000000000000000-' + hash(bytes) + '.jsonl.gz';
  writeFileSync(join(storage, name), bytes);
  const partial = join(storage, '.' + 'e'.repeat(32) + '.part');
  writeFileSync(partial, '');
  truncateSync(partial, 256 * 1024 * 1024);
  await assert.rejects(sync(host, root, (h, p) => p === '/v1/index' ? read(h, p) : Promise.resolve(Buffer.alloc(1))), /分片/);
  assert.deepEqual(readSegment(storage, name), bytes);
  const result = await sync(host, root, read);
  assert.equal(result.archive.released, 1);
  assert.equal(result.archive.hotBytes, 256 * 1024 * 1024 + result.receivedBytes);
  assert.ok(!listSegments(storage).includes(name));
});

test('取回期间本地目录被替换或目标被占用时停止写入，保留用户文件', async t => {
  const { root, storage, names, read } = fixture(t, 1);
  const target = join(root, 'outside'), old = join(root, 'original');
  mkdirSync(target);
  await assert.rejects(sync(host, root, async (h, path) => {
    if (path !== '/v1/index') {
      renameSync(storage, old);
      symlinkSync(target, storage, 'junction');
    }
    return read(h, path);
  }), /目录/);
  assert.deepEqual(readdirSync(target), []);
  unlinkSync(storage);
  renameSync(old, storage);
  const file = join(storage, names[0]);
  await assert.rejects(sync(host, root, async (h, path) => {
    if (path !== '/v1/index') writeFileSync(file, '保留');
    return read(h, path);
  }), /文件/);
  assert.equal(readFileSync(file, 'utf8'), '保留');
  assert.ok(!readdirSync(storage).some(name => name.endsWith('.part')));
  await assert.rejects(sync(host, root, read), /分片/);
  const alias = join(root, 'alias');
  symlinkSync(target, alias, 'junction');
  await assert.rejects(sync(host, join(alias, 'nested'), read), /目录/);
  assert.deepEqual(readdirSync(target), []);
});
