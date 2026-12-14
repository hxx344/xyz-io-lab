import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { makeTempDir } from './helpers/temp-dir.ts';
import { MAX_SEGMENT_BYTES, MAX_SPOOL_BYTES, SEGMENT, listSegments, openSpool, readSegment } from '../src/reference-spool.ts';

const T = Date.parse('2026-12-01T00:00:00Z'), MIB = 1024 * 1024;
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const filename = (at: number, digest: string) => `${at}-0000000000000000-${digest}.jsonl.gz`;

function records(dir: string) {
  return listSegments(dir).flatMap(name => {
    const bytes = readSegment(dir, name);
    assert.ok(bytes.length <= 4 * MIB);
    assert.equal(SEGMENT.exec(name)?.[3], hash(bytes));
    const text = gunzipSync(bytes, { maxOutputLength: 3 * MIB }).toString('utf8');
    assert.ok(text.endsWith('\n'));
    return text.trimEnd().split('\n').map(line => JSON.parse(line));
  });
}

test('只有有效双腿样本封口后才能确认回退副本', t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: T });
  const dir = join(makeTempDir('dex-spool-', t), 'segments');
  const promotions: boolean[] = [];
  const spool = openSpool(dir, 3, () => {
    promotions.push(false);
    promotions[promotions.length - 1] = records(dir).some(row => row.kind === 'sample');
  });
  t.after(() => spool.close());
  spool.write({ kind: 'connect' });
  spool.write({ kind: 'gap' });
  t.mock.timers.tick(60_000);
  spool.write({ kind: 'sample' });
  assert.deepEqual(promotions, []);
  t.mock.timers.tick(60_000);
  assert.deepEqual(promotions, [true]);
  spool.close();
});

test('分钟封口，只有完整包可列举，版本不能由记录覆盖，关闭幂等', t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: T });
  const dir = join(makeTempDir('dex-spool-', t), 'segments');
  assert.deepEqual(listSegments(dir), []);
  const spool = openSpool(dir, 3);
  t.after(() => spool.close());
  assert.throws(() => spool.write({ kind: 'account' }), /记录/);
  spool.write({ kind: 'connect', version: 0 });
  t.mock.timers.tick(59_999);
  assert.deepEqual(listSegments(dir), []);
  t.mock.timers.tick(1);
  assert.equal(listSegments(dir).length, 1);
  spool.write({ kind: 'disconnect' });
  spool.close();
  spool.close();
  assert.throws(() => spool.write({ kind: 'order' }), /关闭/);
  assert.deepEqual(records(dir), [
    { kind: 'connect', version: 3, observedAt: T }, { kind: 'disconnect', version: 3, observedAt: T + 60_000 },
  ]);
  assert.deepEqual(readdirSync(dir).sort(), listSegments(dir));
  const name = listSegments(dir)[0];
  for (const invalid of [name.toUpperCase(), '../' + name, name + '\n', name + '.part', name.slice(1)]) assert.ok(!SEGMENT.test(invalid));
});

test('按 UTF-8 字节分包，超长行留缺口，同毫秒与重启续写不覆盖，时钟回拨不重排旧记录', t => {
  t.mock.timers.enable({ apis: ['Date'], now: T });
  const dir = makeTempDir('dex-spool-', t);
  const spool = openSpool(dir, 4);
  const payload = '样'.repeat(600_000);
  for (const n of [1, 2]) spool.write({ kind: 'sample', observedAt: T, n, payload });
  spool.write({ kind: 'fill', observedAt: T + 10, payload: 'x'.repeat(3 * MIB) });
  spool.write({ kind: 'order', observedAt: T + 5, n: 3 });
  spool.close();
  const before = listSegments(dir);
  assert.equal(before.length, 3);
  const next = openSpool(dir, 5);
  next.write({ kind: 'connect', observedAt: T + 5 });
  next.close();
  assert.deepEqual(listSegments(dir).slice(0, 3), before);
  assert.deepEqual(records(dir).map(r => [r.version, r.reason ?? r.n ?? r.kind]),
    [[4, 1], [4, 2], [4, 'row_too_large'], [4, 'clock_rollback'], [4, 3], [5, 'restart'], [5, 'connect']]);
});

test('48 小时过期只清理有匹配摘要的普通分片，保留无关文件、链接和目录', t => {
  t.mock.timers.enable({ apis: ['Date'], now: T });
  const root = makeTempDir('dex-spool-', t), dir = join(root, 'spool');
  const spool = openSpool(dir, 1);
  spool.write({ kind: 'sample' });
  spool.close();
  const [name] = listSegments(dir);
  const content = readFileSync(join(dir, name)), other = join(root, 'other');
  writeFileSync(other, content);
  const hard = filename(T - 1, hash(content)), link = filename(T - 2, hash(content));
  linkSync(other, join(dir, hard));
  symlinkSync(root, join(dir, link), 'junction');
  const wrong = filename(T - 3, 'f'.repeat(64)), folder = filename(T - 4, hash(content));
  mkdirSync(join(dir, folder));
  writeFileSync(join(dir, wrong), content);
  const ordinary = filename(T - 5, hash(Buffer.from('abc')));
  writeFileSync(join(dir, ordinary), 'abc');
  writeFileSync(join(dir, 'unrelated.json'), '留存');
  assert.deepEqual(listSegments(dir), [ordinary, wrong, name]);
  for (const invalid of [hard, link, wrong, folder, ordinary, '../' + name]) assert.throws(() => readSegment(dir, invalid));
  t.mock.timers.setTime(T + 48 * 3_600_000);
  openSpool(dir, 2).close();
  assert.deepEqual(readdirSync(dir).sort(), [hard, link, wrong, folder, ordinary, 'unrelated.json'].sort());
  assert.deepEqual(readFileSync(other), content);
});

test('文件符号链接即使名称和目标摘要相符也不能列出、读取或清理', t => {
  const dir = makeTempDir('dex-spool-', t), target = join(dir, 'target');
  const content = gzipSync('{}\n'), name = filename(Date.now() - 49 * 3_600_000, hash(content));
  writeFileSync(target, content);
  try { symlinkSync(target, join(dir, name), 'file'); } catch (error) {
    if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') return t.skip('本机无创建文件符号链接的权限');
    throw error;
  }
  assert.deepEqual(listSegments(dir), []);
  assert.throws(() => readSegment(dir, name));
  openSpool(dir, 1).close();
  assert.ok(readdirSync(dir).includes(name));
  assert.deepEqual(readFileSync(target), content);
});

test('总量超过 512 MiB 时先释放最早的包', t => {
  t.mock.timers.enable({ apis: ['Date'], now: T });
  const dir = makeTempDir('dex-spool-', t);
  // 用稀疏文件模拟已压缩的占用量，避免真的生成 512 MiB 样本。
  const head = gzipSync('{}\n'), padded = Buffer.alloc(MAX_SEGMENT_BYTES);
  head.copy(padded);
  const digest = hash(padded);
  const maxCount = Math.floor(MAX_SPOOL_BYTES / MAX_SEGMENT_BYTES);
  assert.equal(MAX_SPOOL_BYTES, 512 * MIB);
  assert.equal(maxCount, 128);
  for (let i = 0; i < maxCount + 1; i++) {
    const path = join(dir, filename(T - i, digest));
    writeFileSync(path, head);
    truncateSync(path, padded.length);
  }
  openSpool(dir, 1).close();
  assert.equal(listSegments(dir).length, maxCount);
  assert.equal(listSegments(dir)[0], filename(T - (maxCount - 1), digest));
});

test('归档目录被替换为链接时停止封口，不能向链接目标写入', t => {
  const root = makeTempDir('dex-spool-', t), dir = join(root, 'spool'), elsewhere = join(root, 'outside');
  const spool = openSpool(dir, 1);
  spool.write({ kind: 'sample' });
  renameSync(dir, elsewhere);
  symlinkSync(elsewhere, dir, 'junction');
  try {
    assert.throws(() => spool.close(), /目录/);
    assert.throws(() => openSpool(dir, 2), /目录/);
    assert.deepEqual(readdirSync(elsewhere), []);
  } finally { unlinkSync(dir); }
});
