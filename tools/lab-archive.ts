// 本机专用。原始 gzip 保持不变，SQLite 管理时间范围和每个分片的列式压缩块。
// 服务端没有这个文件，所有现场证据均来自已校验的服务器分片。
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, lstatSync, openSync, readdirSync, renameSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync, gzipSync } from 'node:zlib';
import { eventKind, listSegments, MAX_RAW_BYTES, readSegment, SEGMENT } from '../src/reference-spool.ts';

const MIB = 1024 * 1024;
export const HOT_LIMIT = 1024 * MIB, ARCHIVE_LIMIT = 4096 * MIB;
const APP = 0x58595a49;
const DB = 'columns-v1.sqlite';
export type LabRow = Record<string, unknown> & { kind: string; observedAt: number; version: number };
type Block = { keys: string[]; columns: unknown[][] };
type Stored = { name: string; lo: number; hi: number; digest: string; payload: Uint8Array };

function safeFile(path: string) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1n)) throw Error('归档路径须为单链接普通文件');
  return stat;
}

function checkedPath(dir: string, name: string) {
  if (!lstatSync(dir).isDirectory()) throw Error('本地归档目录异常');
  const path = join(dir, name);
  for (const suffix of ['-journal', '-wal', '-shm']) safeFile(path + suffix);
  safeFile(path);
  return path;
}

// 进程退出时 SQLite 自动释放写锁。不在下载期间锁住离线读取用的归档。
export function syncLock(root: string, source: string) {
  if (!/^[a-f0-9]{64}$/.test(source)) throw Error('缓存来源无效');
  const lock = new DatabaseSync(checkedPath(root, source + '.sync.lock'), { timeout: 0 });
  try { lock.exec('BEGIN IMMEDIATE'); return lock; }
  catch { lock.close(); throw Error('本机同步锁不可用或该来源正在同步'); }
}

function archiveError(err: unknown): never {
  if ((err as { errcode?: number })?.errcode === 13) throw Error('列式归档已满，保留原片，请扩容或转存');
  throw err;
}

function open(dir: string, readOnly: boolean, limit = ARCHIVE_LIMIT) {
  const path = checkedPath(dir, DB);
  const old = safeFile(path);
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly, timeout: 2000 });
    db.exec('PRAGMA trusted_schema = OFF');
    if (!old?.size && !readOnly) {
      db.exec(`BEGIN IMMEDIATE;
        PRAGMA application_id = ${APP};
        CREATE TABLE blocks (
          name TEXT PRIMARY KEY, lo INTEGER NOT NULL, hi INTEGER NOT NULL,
          digest TEXT NOT NULL, payload BLOB NOT NULL, CHECK(lo <= hi)
        ) WITHOUT ROWID;
        CREATE INDEX intervals ON blocks(hi,lo);
        COMMIT`);
    }
    if (db.prepare('PRAGMA application_id').get()?.application_id !== APP) throw Error('无法识别本地归档');
    if (!readOnly) {
      const size = Number(db.prepare('PRAGMA page_size').get()?.page_size);
      const pages = Math.floor(limit / size);
      if (!Number.isSafeInteger(pages) || pages < 1 || Number(db.prepare('PRAGMA page_count').get()?.page_count) > pages) {
        throw Error('本机列式归档已达容量上限');
      }
      db.exec('PRAGMA synchronous = FULL; PRAGMA max_page_count = ' + pages);
    }
    // 时间范围在排除块之前也须有独立依据。两个窄索引分开查询，任一侧漏片即停止。
    const schema = db.prepare('PRAGMA user_version').get()?.user_version;
    if (schema === 0 && !readOnly) {
      db.exec('BEGIN IMMEDIATE');
      if (db.prepare('PRAGMA integrity_check(1)').get()?.integrity_check !== 'ok') throw Error('旧归档索引校验失败');
      db.exec(`CREATE TABLE spans(name TEXT PRIMARY KEY,lo INTEGER NOT NULL,hi INTEGER NOT NULL) WITHOUT ROWID;
        CREATE INDEX span_intervals ON spans(hi,lo)`);
      // 直接使用已经过摘要验证的主表值。仅再查三个元数据字段时 SQLite 会复用旧索引。
      const put = db.prepare('INSERT INTO spans(name,lo,hi) VALUES (?,?,?)');
      for (const block of db.prepare('SELECT * FROM blocks').iterate()) {
        unpack(block as Stored);
        put.run(block.name, block.lo, block.hi);
      }
      db.exec('PRAGMA user_version=1; COMMIT');
    } else if (schema !== 1) throw Error('本地归档版本不兼容，请先重建索引');
    return db;
  } catch (err) { db?.close(); archiveError(err); }
}

export function validateRow(row: LabRow) {
  if (!eventKind(row?.kind) || !Number.isSafeInteger(row.observedAt) || row.observedAt < 0 || row.observedAt >= 1e13
    || !Number.isSafeInteger(row.version) || row.version < 1 || Object.hasOwn(row, '__proto__')
    || Object.keys(row).length > 96) throw Error('无效事件');
  if (row.kind === 'gap' && row.occurrences !== undefined) {
    const { firstObservedAt: start, lastObservedAt: end, occurrences: n } = row;
    if (typeof start !== 'number' || !Number.isSafeInteger(start) || typeof end !== 'number' || !Number.isSafeInteger(end)
      || start < 0 || start > end || end > row.observedAt || typeof n !== 'number' || !Number.isSafeInteger(n) || n < 1) {
      throw Error('合并缺口时间无效');
    }
    return start;
  }
  return row.observedAt;
}

function raw(dir: string, name: string) {
  const source = new TextDecoder('utf-8', { fatal: true }).decode(gunzipSync(readSegment(dir, name), { maxOutputLength: MAX_RAW_BYTES }));
  if (!source.endsWith('\n') || !source.trim()) throw Error('分片未封口');
  const rows: LabRow[] = source.trimEnd().split('\n').map(line => JSON.parse(line));
  return rows;
}

function checksum(name: string, lo: number, hi: number, payload: Uint8Array) {
  return createHash('sha256').update(JSON.stringify([name, lo, hi])).update(payload).digest('hex');
}

// 字段集合相同的事件共用布局。顺序列保留跨类型的相对位置，缺少字段与显式 null 不混用。
function pack(name: string, rows: LabRow[]) {
  const layouts = new Map<string, number>(), blocks: Block[] = [], order: number[] = [];
  let lo = Infinity, hi = -Infinity;
  for (const row of rows) {
    lo = Math.min(lo, validateRow(row));
    hi = Math.max(hi, row.observedAt);
    const keys = Object.keys(row), id = JSON.stringify(keys);
    let n = layouts.get(id);
    if (n === undefined) {
      if (blocks.length >= 256) throw Error('未知的分片字段布局');
      n = blocks.length;
      layouts.set(id, n);
      blocks.push({ keys, columns: keys.map(() => []) });
    }
    order.push(n);
    const { columns } = blocks[n];
    for (let i = 0; i < keys.length; i++) columns[i].push(row[keys[i]]);
  }
  const text = JSON.stringify({ order, blocks });
  if (Buffer.byteLength(text) > 8 * MIB) throw Error('列式分片过大');
  const payload = gzipSync(text, { level: 3 });
  return { name, lo, hi, payload, digest: checksum(name, lo, hi, payload) };
}

function unpack({ name, lo, hi, payload, digest }: Stored) {
  if (!SEGMENT.test(name) || checksum(name, lo, hi, payload) !== digest) throw Error('本地列式归档校验失败');
  const { order, blocks }: { order: number[]; blocks: Block[] } =
    JSON.parse(gunzipSync(payload, { maxOutputLength: 8 * MIB }).toString('utf8'));
  const cursors = blocks.map(() => 0);
  return order.map(n => {
    const { keys, columns } = blocks[n], row: Record<string, unknown> = {}, i = cursors[n]++;
    for (let k = 0; k < keys.length; k++) row[keys[k]] = columns[k][i];
    return row as LabRow;
  });
}

export function hotBytes(dir: string, files = listSegments(dir)) {
  // 强杀可能遗留旧版和本版 .part。计入限额，不凭名称删除未验证的文件。
  const parts = readdirSync(dir).filter(s => /^\.[0-9a-f]{32}\.part$/.test(s) || /^\d{13}-[0-9a-f]{16}-[0-9a-f]{64}\.jsonl\.gz\.\d+\.part$/.test(s));
  return files.concat(parts).reduce((n, name) => n + lstatSync(join(dir, name)).size, 0);
}

export function archiveSegments(dir: string, options: {
  // 只有完成同步的来源才允许收回热副本。未传该参数时只建索引。
  retained?: ReadonlySet<string>; targetBytes?: number; limitBytes?: number;
} = {}) {
  const original = lstatSync(dir, { bigint: true });
  const files = listSegments(dir);
  const db = open(dir, false, options.limitBytes);
  let added = 0, released = 0;
  try {
    const exists = db.prepare('SELECT 1 FROM blocks WHERE name=?');
    const put = db.prepare('INSERT INTO blocks(name,lo,hi,digest,payload) VALUES (?,?,?,?,?)');
    const putSpan = db.prepare('INSERT INTO spans(name,lo,hi) VALUES (?,?,?)');
    const get = db.prepare('SELECT b.* FROM blocks b JOIN spans s USING(name,lo,hi) WHERE b.name=?');
    // 每组独立提交，异常中止只需从未入库的分片继续。
    for (let i = 0; i < files.length; i += 64) {
      db.exec('BEGIN IMMEDIATE');
      for (const name of files.slice(i, i + 64)) {
        if (exists.get(name)) continue;
        const block = pack(name, raw(dir, name));
        put.run(name, block.lo, block.hi, block.digest, block.payload);
        putSpan.run(name, block.lo, block.hi);
        added++;
      }
      db.exec('COMMIT');
    }
    let hot = hotBytes(dir, files);
    const target = options.targetBytes ?? HOT_LIMIT / 2;
    const cutoff = Date.now() - 72 * 3600_000;
    if (options.retained) for (const name of files) {
      if (options.retained.has(name)) continue;
      const block = get.get(name) as Stored;
      if (!block) throw Error('归档时间索引不一致，已保留原片');
      if (hot <= target && block.hi >= cutoff) continue;
      const path = join(dir, name), before = safeFile(path);
      if (!before || JSON.stringify(unpack(block)) !== JSON.stringify(raw(dir, name))) throw Error('归档回读不一致，已保留原片');
      const after = safeFile(path), current = lstatSync(dir, { bigint: true });
      if (!current.isDirectory() || original.dev !== current.dev || original.ino !== current.ino
        || !after || before.dev !== after.dev || before.ino !== after.ino || before.ctimeNs !== after.ctimeNs) {
        throw Error('热缓存已变动，停止清理');
      }
      unlinkSync(path);
      hot -= Number(before.size);
      released++;
    }
    return { added, released, hotBytes: hot, archiveBytes: lstatSync(join(dir, DB)).size,
      hotLimitBytes: HOT_LIMIT, archiveLimitBytes: options.limitBytes ?? ARCHIVE_LIMIT };
  } catch (err) { archiveError(err); }
  finally { db.close(); }
}

export function readWindow(dir: string, from: number, to: number, consume: (row: LabRow) => void) {
  const files = readdirSync(dir).filter(name => SEGMENT.test(name)).sort();
  const db = safeFile(join(dir, DB)) ? open(dir, true) : null;
  let rows = 0;
  try {
    db?.exec('BEGIN');
    const indexed = db?.prepare('SELECT name,lo,hi FROM blocks INDEXED BY intervals WHERE hi >= ? AND lo < ?').all(from, to) ?? [];
    const names = new Set(indexed.map(r => String(r.name)));
    if (db) {
      const check = db.prepare('SELECT name,lo,hi FROM spans INDEXED BY span_intervals WHERE hi >= ? AND lo < ?').all(from, to);
      const bounds = new Map(check.map(r => [r.name, r]));
      if (bounds.size !== indexed.length || indexed.some(r => bounds.get(r.name)?.lo !== r.lo || bounds.get(r.name)?.hi !== r.hi)) {
        throw Error('归档时间索引不一致，已停止回放');
      }
    }
    // 首次同步、旧客户端或未完全提交的批次还可能只有原片。查询冷热重叠区，避免重复回放。
    const known = new Set(db && files.length ? db.prepare('SELECT name FROM blocks WHERE name >= ?').all(files[0]).map(r => String(r.name)) : []);
    for (const name of files) if (!known.has(name)) names.add(name);
    const get = db?.prepare('SELECT * FROM blocks WHERE name=?');
    for (const name of [...names].sort()) {
      const block = get?.get(name) as Stored | undefined;
      const events = block ? unpack(block) : raw(dir, name);
      for (const row of events) {
        const first = validateRow(row);
        if (first >= to || row.observedAt < from) continue;
        if (row.kind === 'gap' && typeof row.lastObservedAt === 'number' && row.lastObservedAt < from) continue;
        consume(row);
        rows++;
      }
    }
    return { indexed: indexed.length, decoded: names.size, rows };
  } finally { db?.close(); }
}

function unlinkQuiet(path: string) {
  try { unlinkSync(path); } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

function lockTargetForDir(resolved: string) {
  const name = basename(resolved);
  if (/^[a-f0-9]{64}$/.test(name)) return { root: dirname(resolved), source: name };
  return { root: resolved, source: createHash('sha256').update(resolved).digest('hex') };
}

function verifyBlocksAndSpans(db: DatabaseSync) {
  if (db.prepare('PRAGMA integrity_check(1)').get()?.integrity_check !== 'ok') {
    throw Error('本地归档完整性校验失败，停止剪枝');
  }
  const blocks = db.prepare('SELECT name, lo, hi FROM blocks ORDER BY name').all();
  const spans = db.prepare('SELECT name, lo, hi FROM spans ORDER BY name').all();
  if (blocks.length !== spans.length) throw Error('归档时间索引不一致，停止剪枝');
  for (let i = 0; i < blocks.length; i++) {
    if (blocks[i].name !== spans[i].name || blocks[i].lo !== spans[i].lo || blocks[i].hi !== spans[i].hi) {
      throw Error('归档时间索引不一致，停止剪枝');
    }
  }
  return blocks.length;
}

function verifyBlockChecksum(block: Stored) {
  if (!SEGMENT.test(block.name) || typeof block.lo !== 'number' || typeof block.hi !== 'number'
    || !Number.isSafeInteger(block.lo) || !Number.isSafeInteger(block.hi) || block.lo > block.hi
    || checksum(block.name, block.lo, block.hi, block.payload) !== block.digest) {
    throw Error('本地列式归档校验失败');
  }
}

export function pruneArchive(dir: string, cutoffMs: number, options: { limitBytes?: number } = {}) {
  if (!Number.isSafeInteger(cutoffMs) || cutoffMs < 0 || cutoffMs >= 1e13) throw Error('剪枝截止时间无效');
  const resolved = resolve(dir);
  const originalDir = lstatSync(resolved, { bigint: true });
  if (!originalDir.isDirectory()) throw Error('本地归档目录异常');
  const { root: lockRoot, source: lockSource } = lockTargetForDir(resolved);
  const lock = syncLock(lockRoot, lockSource);
  let src: DatabaseSync | undefined;
  let tmp: DatabaseSync | undefined;
  let tempPath: string | undefined;
  try {
    const dbPath = checkedPath(resolved, DB);
    const beforeDb = safeFile(dbPath);
    if (!beforeDb || beforeDb.size === 0n) {
      return { pruned: 0, kept: 0, beforeBytes: Number(beforeDb?.size ?? 0n), afterBytes: Number(beforeDb?.size ?? 0n), cutoffMs };
    }
    const limit = options.limitBytes ?? ARCHIVE_LIMIT;
    src = open(resolved, true);
    src.exec('BEGIN');
    const total = verifyBlocksAndSpans(src);
    let kept = 0, pruned = 0;
    for (const row of src.prepare('SELECT name, lo, hi, digest, payload FROM blocks ORDER BY name').iterate()) {
      const block = row as Stored;
      verifyBlockChecksum(block);
      if (block.hi >= cutoffMs) kept++;
      else pruned++;
    }
    if (kept + pruned !== total) throw Error('归档块数量不一致，停止剪枝');
    if (pruned === 0) {
      return { pruned: 0, kept, beforeBytes: Number(beforeDb.size), afterBytes: Number(beforeDb.size), cutoffMs };
    }

    tempPath = join(resolved, '.' + randomBytes(16).toString('hex') + '.sqlite.part');
    const fd = openSync(tempPath, 'wx', 0o600);
    closeSync(fd);
    const tempInitial = lstatSync(tempPath, { bigint: true });
    tmp = new DatabaseSync(tempPath, { timeout: 2000 });
    tmp.exec('PRAGMA trusted_schema = OFF');
    const pageSize = Number(tmp.prepare('PRAGMA page_size').get()?.page_size);
    const pages = Math.floor(limit / pageSize);
    if (!Number.isSafeInteger(pages) || pages < 1) throw Error('本机列式归档容量参数无效');
    tmp.exec(`BEGIN IMMEDIATE;
      PRAGMA application_id = ${APP};
      CREATE TABLE blocks (
        name TEXT PRIMARY KEY, lo INTEGER NOT NULL, hi INTEGER NOT NULL,
        digest TEXT NOT NULL, payload BLOB NOT NULL, CHECK(lo <= hi)
      ) WITHOUT ROWID;
      CREATE INDEX intervals ON blocks(hi,lo);
      CREATE TABLE spans(name TEXT PRIMARY KEY,lo INTEGER NOT NULL,hi INTEGER NOT NULL) WITHOUT ROWID;
      CREATE INDEX span_intervals ON spans(hi,lo);
      PRAGMA user_version = 1;
      COMMIT`);
    tmp.exec('PRAGMA synchronous = FULL; PRAGMA max_page_count = ' + pages);

    const put = tmp.prepare('INSERT INTO blocks(name,lo,hi,digest,payload) VALUES (?,?,?,?,?)');
    const putSpan = tmp.prepare('INSERT INTO spans(name,lo,hi) VALUES (?,?,?)');
    tmp.exec('BEGIN IMMEDIATE');
    let copied = 0;
    for (const row of src.prepare('SELECT name, lo, hi, digest, payload FROM blocks WHERE hi >= ? ORDER BY name').iterate(cutoffMs)) {
      const block = row as Stored;
      verifyBlockChecksum(block);
      put.run(block.name, block.lo, block.hi, block.digest, block.payload);
      putSpan.run(block.name, block.lo, block.hi);
      copied++;
    }
    tmp.exec('COMMIT');
    if (copied !== kept) throw Error('剪枝写入数量不一致，已放弃替换');

    const verifiedCount = verifyBlocksAndSpans(tmp);
    if (verifiedCount !== kept) throw Error('剪枝后索引数量不一致，已放弃替换');
    for (const row of tmp.prepare('SELECT name, lo, hi, digest, payload FROM blocks ORDER BY name').iterate()) {
      verifyBlockChecksum(row as Stored);
    }

    src.close();
    src = undefined;
    tmp.close();
    tmp = undefined;

    const currentDir = lstatSync(resolved, { bigint: true });
    const currentDb = safeFile(dbPath);
    const currentTemp = safeFile(tempPath);
    if (!currentDir.isDirectory() || currentDir.dev !== originalDir.dev || currentDir.ino !== originalDir.ino
      || !currentDb || currentDb.dev !== beforeDb.dev || currentDb.ino !== beforeDb.ino
      || currentDb.size !== beforeDb.size || currentDb.ctimeNs !== beforeDb.ctimeNs
      || !currentTemp || currentTemp.dev !== tempInitial.dev || currentTemp.ino !== tempInitial.ino) {
      throw Error('归档文件在剪枝期间已变动，已放弃替换');
    }
    for (const suffix of ['-journal', '-wal', '-shm']) {
      safeFile(dbPath + suffix);
      unlinkQuiet(tempPath + suffix);
    }
    renameSync(tempPath, dbPath);
    tempPath = undefined;
    const afterBytes = Number(lstatSync(dbPath, { bigint: true }).size);
    return { pruned, kept, beforeBytes: Number(beforeDb.size), afterBytes, cutoffMs };
  } catch (err) {
    try { src?.close(); } catch { /* ignore */ }
    src = undefined;
    try { tmp?.close(); } catch { /* ignore */ }
    tmp = undefined;
    if (tempPath) {
      for (const suffix of ['', '-journal', '-wal', '-shm']) {
        try { unlinkQuiet(tempPath + suffix); } catch { /* ignore */ }
      }
    }
    archiveError(err);
  } finally {
    try { src?.close(); } catch { /* ignore */ }
    try { tmp?.close(); } catch { /* ignore */ }
    lock.close();
  }
}

if (import.meta.main) {
  try {
    if (process.argv[2] === '--prune-before') {
      const rawMs = process.argv[3], target = process.argv[4];
      if (!rawMs || !target || !/^\d{1,13}$/.test(rawMs) || process.argv.length > 5) {
        console.error('用法: node tools/lab-archive.ts --prune-before <ms> <dir>');
        process.exitCode = 1;
      } else {
        console.log(JSON.stringify(pruneArchive(resolve(target), Number(rawMs))));
      }
    } else if (process.argv[2] && process.argv.length === 3 && !process.argv[2].startsWith('-')) {
      console.log(JSON.stringify(archiveSegments(resolve(process.argv[2]))));
    } else {
      console.error('用法: node tools/lab-archive.ts <dir> | --prune-before <ms> <dir>');
      process.exitCode = 1;
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
