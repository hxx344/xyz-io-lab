import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

export const SEGMENT = /^(\d{13})-([0-9a-f]{16})-([0-9a-f]{64})\.jsonl\.gz$/;
const KINDS = new Set(['sample', 'gap', 'fill', 'order', 'connect', 'disconnect']);
const MINUTE = 60_000, MIB = 1024 * 1024;
export const MAX_SEGMENT_BYTES = 4 * MIB, MAX_RAW_BYTES = 3 * MIB, MAX_INDEX_FILES = 4096, MAX_SPOOL_BYTES = 512 * MIB;
export const eventKind = (kind: unknown) => typeof kind === 'string' && KINDS.has(kind);
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');

function directory(dir: string) {
  if (!isAbsolute(dir)) throw Error('研究归档须使用绝对路径');
  const stat = lstatSync(resolve(dir), { bigint: true, throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw Error('研究归档须为普通目录');
  return stat;
}

function segments(dir: string) {
  if (!directory(dir)) return [];
  return readdirSync(dir).sort().flatMap(name => {
    const match = SEGMENT.exec(name);
    if (!match) return [];
    const stat = lstatSync(join(dir, name), { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.nlink !== 1 || stat.size > MAX_SEGMENT_BYTES) return [];
    return [{ name, at: Number(match[1]), size: stat.size }];
  });
}

export function listSegments(dir: string): string[] {
  return segments(dir).map(s => s.name);
}

class InvalidSegment extends Error {}

export function readSegment(dir: string, name: string) {
  const match = SEGMENT.exec(name);
  if (!match || match[0] !== name || !directory(dir)) throw new InvalidSegment('分片名称或目录无效');
  const path = join(dir, name);
  // Windows 没有 O_NOFOLLOW。先拒绝链接，打开后核对仍是同一个、没有其他硬链接的普通文件。
  const before = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!before?.isFile() || before.nlink !== 1n || before.size > MAX_SEGMENT_BYTES) throw new InvalidSegment('无效分片');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.size !== before.size || stat.dev !== before.dev || stat.ino !== before.ino) {
      throw new InvalidSegment('分片已变更');
    }
    const bytes = Buffer.alloc(Number(stat.size));
    for (let offset = 0; offset < bytes.length;) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!n) throw new InvalidSegment('分片读取不完整');
      offset += n;
    }
    if (bytes[0] !== 0x1f || bytes[1] !== 0x8b || bytes[2] !== 8 || digest(bytes) !== match[3]) {
      throw new InvalidSegment('分片格式或摘要错误');
    }
    return bytes;
  } finally { closeSync(fd); }
}

/** 采集时复用单写者的清单，真正发出每片前仍逐一校验目录、文件身份与摘要。 */
export function segmentReader(dir: string, current?: () => {
  files: ReturnType<typeof segments>; compressedBytes: number; pendingBytes: number; lastSealMs: number | null;
}) {
  const root = directory(dir);
  if (!root) throw Error('研究归档目录不存在');
  const checkDirectory = () => {
    const stat = directory(dir);
    if (!stat || stat.dev !== root.dev || stat.ino !== root.ino) throw Error('研究归档目录已变更');
  };
  return {
    checkDirectory,
    index() {
      checkDirectory();
      const live = current?.(), files = live?.files ?? segments(dir), listed = files.slice(-MAX_INDEX_FILES);
      const spool = { segments: files.length, compressedBytes: live?.compressedBytes ?? files.reduce((n, f) => n + f.size, 0),
        pendingBytes: live?.pendingBytes ?? null, lastSealMs: live?.lastSealMs ?? null };
      return { files: listed.map(f => f.name), sizes: listed.map(f => f.size), truncated: files.length > MAX_INDEX_FILES, spool };
    },
    read(name: string) {
      checkDirectory();
      return readSegment(dir, name);
    },
  };
}

/** 单写者。只在首次打开时扫描目录，之后按封口顺序滚动保留。 */
export function openSpool(dir: string, version: number, onSampleSealed?: () => void) {
  if (!Number.isSafeInteger(version) || version < 1) throw Error('无效的采集版本');
  if (!directory(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const reader = segmentReader(dir, () => ({ files, compressedBytes: used, pendingBytes: bytes, lastSealMs }));
  const files = segments(dir);
  reader.checkDirectory();
  let used = files.reduce((n, f) => n + f.size, 0);
  let last = files.at(-1);
  let previous = last?.at;
  let start = 0, bytes = 0, closed = false, hasSample = false;
  const lines: Buffer[] = [];
  let gap = last ? 'restart' : '';
  let lastSealMs: number | null = null;

  function trim() {
    const cutoff = Date.now() - 48 * 60 * MINUTE;
    while (files.length && (files[0].at <= cutoff || used > MAX_SPOOL_BYTES)) {
      const { name, size } = files[0];
      // 目录里可能有别的文件。链接、被替换的内容和只有文件名相像的文件都保留。
      try {
        readSegment(dir, name);
        unlinkSync(join(dir, name));
      } catch (error) {
        if (!(error instanceof InvalidSegment) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      used -= size;
      files.shift();
    }
  }

  function seal() {
    reader.checkDirectory();
    if (bytes) {
      const started = performance.now();
      const data = gzipSync(Buffer.concat(lines, bytes), { level: 1 });
      if (data.length > MAX_SEGMENT_BYTES) throw Error('研究分片压缩后超限');
      // 同毫秒分包、换版或墙钟回拨时，在上一分片之后续排，不改记录自身的接收时间。
      const at = Math.max(start, last?.at ?? 0);
      const seq = last && at === last.at ? BigInt('0x' + SEGMENT.exec(last.name)![2]) + 1n : 0n;
      const name = `${String(at).padStart(13, '0')}-${seq.toString(16).padStart(16, '0')}-${digest(data)}.jsonl.gz`;
      const path = join(dir, name);
      if (!SEGMENT.test(name) || lstatSync(path, { throwIfNoEntry: false })) throw Error('研究分片名称冲突');
      const temp = join(dir, '.' + randomBytes(16).toString('hex') + '.part');
      const fd = openSync(temp, 'wx', 0o600);
      try {
        try { writeFileSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
        renameSync(temp, path);
      } catch (error) {
        unlinkSync(temp);
        throw error;
      }
      last = { name, at, size: data.length };
      files.push(last);
      used += data.length;
      lastSealMs = Math.round((performance.now() - started) * 100) / 100;
      lines.length = bytes = 0;
      if (hasSample) {
        hasSample = false;
        onSampleSealed?.();
      }
    }
    trim();
  }

  function push(line: Buffer, at: number) {
    if (bytes && (at < start || at - start >= MINUTE || bytes + line.length > MAX_RAW_BYTES)) seal();
    if (!bytes) start = at;
    lines.push(line);
    bytes += line.length;
  }

  const encode = (row: Record<string, unknown>, observedAt: number) =>
    Buffer.from(JSON.stringify({ ...row, version, observedAt }) + '\n');
  trim();
  const timer = setInterval(() => {
    try { seal(); } catch {
      // 暂留未封口数据，下一次收到记录时先重试，仍失败则交由采集进程处理。
      gap = 'archive_failed';
      process.emitWarning('研究分片封口失败');
    }
  }, MINUTE).unref();
  return {
    reader,
    write(row: Record<string, unknown>) {
      if (closed) throw Error('研究归档已关闭');
      const at = row.observedAt ?? Date.now();
      if (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0 || at >= 1e13
        || !eventKind(row.kind)) throw Error('无效的研究记录');
      if (gap === 'archive_failed') seal();
      const rollback = previous !== undefined && at < previous;
      if (rollback && bytes) seal();
      if (gap || (rollback && !(row.kind === 'gap' && row.reason === 'clock_rollback'))) {
        push(encode({ kind: 'gap', reason: gap || 'clock_rollback' }, at), at);
        gap = '';
      }
      previous = at;
      const line = encode(row, at);
      if (line.length > MAX_RAW_BYTES) {
        push(encode({ kind: 'gap', reason: 'row_too_large' }, at), at);
        return;
      }
      push(line, at);
      if (row.kind === 'sample') hasSample = true;
    },
    close() {
      if (closed) return;
      clearInterval(timer);
      seal();
      closed = true;
    },
  };
}
