// 本地只取回服务端已封口的数据，既不发送 API 令牌也不访问交易所。
import { createHash, randomBytes } from 'node:crypto';
import { get } from 'node:http';
import {
  closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { BATCH, BATCH_PATH, PORT, tailAddress, validTelemetry } from '../src/reference-capture.ts';
import { MAX_INDEX_FILES, MAX_RAW_BYTES, MAX_SEGMENT_BYTES, SEGMENT, readSegment } from '../src/reference-spool.ts';
import { archiveSegments, HOT_LIMIT, hotBytes, syncLock, validateRow } from './lab-archive.ts';
import { labHost } from './lab-host.ts';
import { syncTiming } from './lab-timing.ts';

const MAX_INDEX_BYTES = 1024 * 1024;
const MAX_LOG_BYTES = 128 * 1024 * 1024;
const MAX_EVENTS_BYTES = 262_144;
const MAX_MONITOR_BYTES = 32 * 1024;
const MAX_METRICS_BYTES = 16 * 1024;
const MAX_SHADOW_BYTES = 32 * 1024;
const MAX_EVENTS_PAGES = 64;
const EVENTS_PAGE_LIMIT = 200;
const TAIL_DEDUPE_LIMIT = 2048;
const TAIL_READ_BYTES = 2 * 1024 * 1024;
const WATCH_DEFAULT_SEC = 180, WATCH_MIN_SEC = 15, WATCH_MAX_SEC = 3600;
const EVENTS_FILE = 'ladder-events.jsonl';
const EVENTS_CURSOR_FILE = 'ladder-events-cursor.json';
const SNAPSHOTS_FILE = 'snapshots.jsonl';
const BOOT_ID_RE = /^[0-9a-f]{12}$/;
const CURSOR_RE = /^([0-9a-f]{12}):(0|[1-9]\d{0,11})$/;
const hasHexPrefix = (text: string) => text.includes('0x') || text.includes('0X');
const utf8 = new TextDecoder('utf-8', { fatal: true });
const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
type Index = {
  version: number; at: number; files: string[]; truncated: boolean; telemetry?: Record<string, unknown>;
  batch?: { version: number; maxFiles: number; maxBytes: number }; sizes?: number[];
};
export type OptionalResponse = { ok: true; status: number; body: Buffer } | { ok: false; reason: 'oversize' | 'network' };
export type OptionalReader = (host: string, path: string, maxBytes: number) => Promise<OptionalResponse>;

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

export function requestOptional(host: string, path: string, maxBytes: number): Promise<OptionalResponse> {
  return new Promise<OptionalResponse>(resolve => {
    let settled = false;
    const finish = (value: OptionalResponse) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const req = get({
      host, port: PORT, path, agent: false, maxHeaderSize: 4096,
      headers: { 'X-XYZ-Lab': '1' }, signal: AbortSignal.timeout(15_000),
    }, res => {
      const status = res.statusCode ?? 0;
      if (status === 400 || status === 403 || status === 404 || status === 503) {
        res.destroy();
        finish({ ok: true, status, body: Buffer.alloc(0) });
        return;
      }
      if (status !== 200) {
        res.destroy();
        finish({ ok: false, reason: 'network' });
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      res.on('error', () => finish({ ok: false, reason: 'network' }));
      res.on('data', (block: Buffer) => {
        bytes += block.length;
        if (bytes > maxBytes) {
          res.destroy();
          finish({ ok: false, reason: 'oversize' });
          return;
        }
        chunks.push(block);
      });
      res.on('end', () => {
        if (!res.complete) finish({ ok: false, reason: 'network' });
        else finish({ ok: true, status: 200, body: Buffer.concat(chunks, bytes) });
      });
    });
    req.on('upgrade', (_, socket) => { socket.destroy(); finish({ ok: false, reason: 'network' }); });
    req.on('error', () => finish({ ok: false, reason: 'network' }));
  });
}

function assertRegularOrMissing(path: string) {
  const st = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (st && (!st.isFile() || st.nlink !== 1n)) throw Error('本地缓存文件异常');
  return st;
}

class LogLimitError extends Error {}

function appendJsonlLines(storage: string, filename: string, lines: string[], verifyDirectory: () => void) {
  if (!lines.length) return 0;
  const payload = Buffer.from(lines.join('\n') + '\n', 'utf8');
  verifyDirectory();
  const path = join(storage, filename);
  const before = assertRegularOrMissing(path);
  if (Number(before?.size ?? 0n) + payload.length > MAX_LOG_BYTES) throw new LogLimitError('本地日志已达上限');
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(path, flags, 0o600);
  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.nlink !== 1n || (before && (st.dev !== before.dev || st.ino !== before.ino))) {
      throw Error('本地缓存文件已变更');
    }
    if (Number(st.size) + payload.length > MAX_LOG_BYTES) throw new LogLimitError('本地日志已达上限');
    writeFileSync(fd, payload);
    fsyncSync(fd);
    return payload.length;
  } finally { closeSync(fd); }
}

function writeAtomicJson(storage: string, filename: string, data: unknown, verifyDirectory: () => void) {
  verifyDirectory();
  const target = join(storage, filename);
  assertRegularOrMissing(target);
  const bytes = Buffer.from(JSON.stringify(data) + '\n', 'utf8');
  const part = join(storage, '.' + randomBytes(16).toString('hex') + '.json.part');
  const fd = openSync(part, 'wx', 0o600);
  const initial = fstatSync(fd, { bigint: true });
  try {
    try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
    verifyDirectory();
    const st = lstatSync(part, { bigint: true });
    if (!st.isFile() || st.nlink !== 1n || st.dev !== initial.dev || st.ino !== initial.ino
      || st.size !== BigInt(bytes.length)) throw Error('本地缓存文件已变更');
    assertRegularOrMissing(target);
    renameSync(part, target);
  } catch (error) {
    verifyDirectory();
    const st = lstatSync(part, { bigint: true, throwIfNoEntry: false });
    if (st?.dev === initial.dev && st.ino === initial.ino) unlinkSync(part);
    throw error;
  }
}

type CursorState = {
  cursor: string | null; bootId: string | null; seq: number; totalAppended: number; gaps: number;
};

function readCursorState(storage: string, verifyDirectory: () => void): CursorState {
  verifyDirectory();
  const path = join(storage, EVENTS_CURSOR_FILE);
  const before = assertRegularOrMissing(path);
  if (!before || before.size === 0n) return { cursor: null, bootId: null, seq: 0, totalAppended: 0, gaps: 0 };
  if (before.size > 64 * 1024) throw Error('事件游标文件异常');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let raw: Buffer;
  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.nlink !== 1n || st.dev !== before.dev || st.ino !== before.ino || st.size !== before.size) {
      throw Error('事件游标文件已变更');
    }
    raw = Buffer.alloc(Number(st.size));
    for (let off = 0; off < raw.length;) {
      const n = readSync(fd, raw, off, raw.length - off, off);
      if (!n) break;
      off += n;
    }
  } finally { closeSync(fd); }
  const parsed = JSON.parse(utf8.decode(raw)) as Record<string, unknown>;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.schema !== 1) {
    throw Error('事件游标格式无效');
  }
  let cursor: string | null = null, bootId: string | null = null, seq = 0;
  if (typeof parsed.cursor === 'string' && CURSOR_RE.test(parsed.cursor)) {
    const m = CURSOR_RE.exec(parsed.cursor)!;
    cursor = parsed.cursor;
    bootId = m[1];
    seq = Number(m[2]);
  } else if (typeof parsed.bootId === 'string' && BOOT_ID_RE.test(parsed.bootId)
    && typeof parsed.seq === 'number' && Number.isSafeInteger(parsed.seq) && parsed.seq >= 0) {
    bootId = parsed.bootId;
    seq = parsed.seq;
    cursor = `${bootId}:${seq}`;
  }
  const totalAppended = typeof parsed.totalAppended === 'number' && Number.isSafeInteger(parsed.totalAppended) && parsed.totalAppended >= 0
    ? parsed.totalAppended : 0;
  const gaps = typeof parsed.gaps === 'number' && Number.isSafeInteger(parsed.gaps) && parsed.gaps >= 0
    ? parsed.gaps : 0;
  return { cursor, bootId, seq, totalAppended, gaps };
}

function trackRecentKey(seen: Set<string>, key: string) {
  if (seen.has(key)) return;
  seen.add(key);
  if (seen.size > TAIL_DEDUPE_LIMIT) {
    const oldest = seen.values().next().value;
    if (oldest !== undefined) seen.delete(oldest);
  }
}

function loadRecentEventKeys(storage: string, verifyDirectory: () => void): Set<string> {
  verifyDirectory();
  const seen = new Set<string>();
  const path = join(storage, EVENTS_FILE);
  const before = assertRegularOrMissing(path);
  if (!before || before.size === 0n) return seen;
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  let buf: Buffer;
  let offset: number;
  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.nlink !== 1n || st.dev !== before.dev || st.ino !== before.ino) {
      throw Error('本地缓存文件已变更');
    }
    const size = Number(st.size);
    offset = Math.max(0, size - TAIL_READ_BYTES);
    const len = size - offset;
    buf = Buffer.alloc(len);
    for (let done = 0; done < len;) {
      const n = readSync(fd, buf, done, len - done, offset + done);
      if (!n) break;
      done += n;
    }
  } finally { closeSync(fd); }
  let text = buf.toString('utf8');
  if (offset > 0) {
    const nl = text.indexOf('\n');
    text = nl >= 0 ? text.slice(nl + 1) : '';
  }
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const row = JSON.parse(line) as Record<string, unknown>;
      if (row && typeof row === 'object' && typeof row.bootId === 'string' && BOOT_ID_RE.test(row.bootId)
        && typeof row.seq === 'number' && Number.isSafeInteger(row.seq) && row.seq >= 1) {
        trackRecentKey(seen, `${row.bootId}:${row.seq}`);
      }
    } catch { /* 跳过受损尾行 */ }
  }
  return seen;
}

type EventsPayload = {
  schema: 1; at: number; bootId: string; headSeq: number; cursor: string | null;
  truncated: boolean; hasMore: boolean;
  events: Array<Record<string, unknown> & { schema: 1; bootId: string; seq: number; ts: number; type: string }>;
};

function parseEventsPage(body: Buffer): EventsPayload | null {
  let text: string;
  try { text = utf8.decode(body); } catch { return null; }
  if (hasHexPrefix(text)) return null;
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return null; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.schema !== 1 || typeof r.at !== 'number' || !Number.isSafeInteger(r.at) || r.at < 0
    || typeof r.bootId !== 'string' || !BOOT_ID_RE.test(r.bootId)
    || typeof r.headSeq !== 'number' || !Number.isSafeInteger(r.headSeq) || r.headSeq < 0
    || (r.cursor !== null && (typeof r.cursor !== 'string' || !CURSOR_RE.test(r.cursor)))
    || typeof r.truncated !== 'boolean' || typeof r.hasMore !== 'boolean'
    || !Array.isArray(r.events) || r.events.length > EVENTS_PAGE_LIMIT) return null;
  for (const ev of r.events) {
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return null;
    const e = ev as Record<string, unknown>;
    if (e.schema !== 1 || typeof e.bootId !== 'string' || !BOOT_ID_RE.test(e.bootId)
      || typeof e.seq !== 'number' || !Number.isSafeInteger(e.seq) || e.seq < 1
      || typeof e.ts !== 'number' || !Number.isSafeInteger(e.ts) || e.ts <= 0
      || typeof e.type !== 'string' || !e.type.length || e.type.length > 64) return null;
  }
  return r as EventsPayload;
}

export type LadderEventsSyncResult = {
  status: 'ok' | 'unsupported' | 'unavailable' | 'partial' | 'rejected' | 'limit';
  pages: number; appended: number; deduped: number; gaps: number;
  cursor: string | null; hasMore: boolean;
};

export async function syncLadderEvents(
  host: string,
  storage: string,
  verifyDirectory: () => void,
  readOptional: OptionalReader = requestOptional,
  deadlineMs = performance.now() + 240_000,
): Promise<LadderEventsSyncResult> {
  const state = readCursorState(storage, verifyDirectory);
  const seen = loadRecentEventKeys(storage, verifyDirectory);
  let { cursor, totalAppended, gaps: totalGaps } = state;
  let pages = 0, appended = 0, deduped = 0, gaps = 0, hasMore = false;

  for (let p = 0; p < MAX_EVENTS_PAGES && performance.now() < deadlineMs; p++) {
    const query = cursor ? `after=${cursor}&limit=${EVENTS_PAGE_LIMIT}` : `limit=${EVENTS_PAGE_LIMIT}`;
    const res = await readOptional(host, '/v1/ladder/events?' + query, MAX_EVENTS_BYTES);
    if (!res.ok) {
      return { status: pages > 0 ? 'partial' : 'unavailable', pages, appended, deduped, gaps, cursor, hasMore };
    }
    if (res.status === 403 || res.status === 404) {
      return { status: pages > 0 ? 'partial' : 'unsupported', pages, appended, deduped, gaps, cursor, hasMore: false };
    }
    if (res.status !== 200) {
      return { status: pages > 0 ? 'partial' : 'unavailable', pages, appended, deduped, gaps, cursor, hasMore };
    }
    const page = parseEventsPage(res.body);
    if (!page) {
      return { status: 'rejected', pages, appended, deduped, gaps, cursor, hasMore };
    }
    const lines: string[] = [];
    const newKeys: string[] = [];
    const prevCursor = cursor;
    const firstEv = page.events[0];
    const lastEv = page.events.at(-1);
    const advancedCursor = page.cursor ?? (lastEv ? `${lastEv.bootId}:${lastEv.seq}` : cursor);
    const nextCursor = firstEv ? `${firstEv.bootId}:${firstEv.seq}` : advancedCursor;
    const emitGap = page.truncated && !(page.events.length === 0 && (nextCursor === prevCursor || advancedCursor === prevCursor));
    if (emitGap) {
      const gapLine = JSON.stringify({
        schema: 1, kind: 'sync_gap', ts: Date.now(), reason: 'cursor_evicted', prevCursor, nextCursor,
      });
      if (hasHexPrefix(gapLine)) return { status: 'rejected', pages, appended, deduped, gaps, cursor, hasMore };
      lines.push(gapLine);
    }
    let pageAppended = 0;
    for (const ev of page.events) {
      const key = `${ev.bootId}:${ev.seq}`;
      if (seen.has(key)) { deduped++; continue; }
      const line = JSON.stringify(ev);
      if (hasHexPrefix(line)) return { status: 'rejected', pages, appended, deduped, gaps, cursor, hasMore };
      lines.push(line);
      newKeys.push(key);
      pageAppended++;
    }
    try {
      appendJsonlLines(storage, EVENTS_FILE, lines, verifyDirectory);
    } catch (err) {
      if (err instanceof LogLimitError) {
        return { status: 'limit', pages, appended, deduped, gaps, cursor, hasMore: true };
      }
      throw err;
    }
    for (const key of newKeys) trackRecentKey(seen, key);
    appended += pageAppended;
    totalAppended += pageAppended;
    if (emitGap) { gaps++; totalGaps++; }
    pages++;
    hasMore = page.hasMore;
    if (advancedCursor !== cursor || emitGap || pageAppended > 0) {
      const m = advancedCursor ? CURSOR_RE.exec(advancedCursor) : null;
      writeAtomicJson(storage, EVENTS_CURSOR_FILE, {
        schema: 1,
        cursor: advancedCursor,
        bootId: m ? m[1] : null,
        seq: m ? Number(m[2]) : 0,
        updatedAt: Date.now(),
        totalAppended,
        gaps: totalGaps,
      }, verifyDirectory);
      cursor = advancedCursor;
    }
    if (!hasMore) break;
    if (advancedCursor === prevCursor && page.events.length === 0) break;
  }
  return { status: 'ok', pages, appended, deduped, gaps, cursor, hasMore };
}

type EndpointState = 'ok' | 'unsupported' | 'unavailable' | 'rejected';

async function fetchJsonEndpoint(
  host: string, path: string, maxBytes: number, readOptional: OptionalReader,
): Promise<{ status: EndpointState; value: Record<string, unknown> | null }> {
  const res = await readOptional(host, path, maxBytes);
  if (!res.ok) return { status: 'unavailable', value: null };
  if (res.status === 403 || res.status === 404) return { status: 'unsupported', value: null };
  if (res.status !== 200) return { status: 'unavailable', value: null };
  let text: string;
  try { text = utf8.decode(res.body); } catch { return { status: 'rejected', value: null }; }
  if (hasHexPrefix(text)) return { status: 'rejected', value: null };
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return { status: 'rejected', value: null }; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { status: 'rejected', value: null };
  return { status: 'ok', value: parsed as Record<string, unknown> };
}

export type SnapshotResult = {
  status: 'ok' | 'unsupported' | 'unavailable' | 'rejected' | 'limit';
  capturedAt: number; written: boolean; bytes: number;
  endpoints: { monitor: EndpointState; metrics: EndpointState; shadow: EndpointState };
};

export async function captureSnapshot(
  host: string,
  storage: string,
  verifyDirectory: () => void,
  readOptional: OptionalReader = requestOptional,
  meta?: { serverAt?: number | null; version?: number | null },
): Promise<SnapshotResult> {
  const capturedAt = Date.now();
  const [monitor, metrics, shadow] = await Promise.all([
    fetchJsonEndpoint(host, '/v1/monitor', MAX_MONITOR_BYTES, readOptional),
    fetchJsonEndpoint(host, '/v1/ladder/metrics', MAX_METRICS_BYTES, readOptional),
    fetchJsonEndpoint(host, '/v1/shadow', MAX_SHADOW_BYTES, readOptional),
  ]);
  const endpoints = { monitor: monitor.status, metrics: metrics.status, shadow: shadow.status };
  if (!monitor.value && !metrics.value && !shadow.value) {
    const statuses = [monitor.status, metrics.status, shadow.status];
    const status = statuses.includes('rejected') ? 'rejected'
      : statuses.includes('unavailable') ? 'unavailable' : 'unsupported';
    return { status, capturedAt, written: false, bytes: 0, endpoints };
  }
  const num = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) ? v : null;
  const version = meta?.version ?? num(monitor.value?.version);
  const serverAt = meta?.serverAt ?? num(monitor.value?.at) ?? num(metrics.value?.at) ?? num(shadow.value?.at);
  const line = JSON.stringify({
    schema: 1, capturedAt, serverAt, version,
    monitor: monitor.value, metrics: metrics.value, shadow: shadow.value,
  });
  if (hasHexPrefix(line)) {
    return { status: 'rejected', capturedAt, written: false, bytes: 0, endpoints };
  }
  try {
    const bytes = appendJsonlLines(storage, SNAPSHOTS_FILE, [line], verifyDirectory);
    return { status: 'ok', capturedAt, written: true, bytes, endpoints };
  } catch (err) {
    if (err instanceof LogLimitError) return { status: 'limit', capturedAt, written: false, bytes: 0, endpoints };
    throw err;
  }
}

export async function syncSnapshotsOnly(
  host: string,
  root = join(homedir(), '.cache/xyz-io-lab/sources'),
  readOptional: OptionalReader = requestOptional,
) {
  if (!tailAddress(host)) throw Error('需要指定服务器的 Tailscale IPv4');
  if (!isAbsolute(root)) throw Error('本地缓存目录须为绝对路径');
  const resolvedRoot = resolve(root), source = digest(host);
  const storage = join(resolvedRoot, source);
  const verifyDirectory = prepareStorage(storage);
  const lock = syncLock(resolvedRoot, source);
  try {
    const ladderEvents = await syncLadderEvents(host, storage, verifyDirectory, readOptional);
    const snapshot = await captureSnapshot(host, storage, verifyDirectory, readOptional);
    return { mode: 'snapshots-only' as const, storage, at: Date.now(), ladderEvents, snapshot };
  } finally { lock.close(); }
}

export async function syncConfigured(
  host: string,
  root = join(homedir(), '.cache/xyz-io-lab/sources'),
  read = request,
  readOptional: OptionalReader = requestOptional,
) {
  if (!tailAddress(host)) throw Error('需要指定服务器的 Tailscale IPv4');
  if (!isAbsolute(root)) throw Error('本地缓存目录须为绝对路径');
  const resolvedRoot = resolve(root), source = digest(host);
  const storage = join(resolvedRoot, source);
  const verifyDirectory = prepareStorage(storage);
  const lock = syncLock(resolvedRoot, source);
  let result: Awaited<ReturnType<typeof transfer>>;
  let ladderEvents: LadderEventsSyncResult, snapshot: SnapshotResult;
  try {
    result = await transfer(host, storage, verifyDirectory, read);
    ladderEvents = await syncLadderEvents(host, storage, verifyDirectory, readOptional);
    snapshot = await captureSnapshot(host, storage, verifyDirectory, readOptional, {
      serverAt: result.serverAt, version: result.version,
    });
  } finally { lock.close(); }
  const timing = await syncTiming(host, result.version);
  return { ...result, timing, ladderEvents, snapshot };
}

// 单独看两路盘口，只读索引，不下载分片、领取轮次或读取测时文件。
export async function readBookComparison(host = labHost(), read = request) {
  if (!tailAddress(host)) throw Error('无效设备');
  const index = parseIndex(await read(host, '/v1/index'));
  const stream = index.telemetry?.stream as Record<string, unknown> | undefined;
  return { version: index.version, serverAt: index.at, asOf: stream?.to ?? null, comparison: stream?.comparison ?? null };
}

export type SyncCliArgs = {
  mode: 'sync' | 'comparison' | 'snapshots-only';
  hostArg: string | undefined;
  watchSec: number | null;
};

function parseWatchSeconds(raw: string): number {
  if (!/^\d{1,5}$/.test(raw)) throw Error('--watch 间隔须为 15..3600 秒的整数');
  const sec = Number(raw);
  if (!Number.isSafeInteger(sec) || sec < WATCH_MIN_SEC || sec > WATCH_MAX_SEC) {
    throw Error('--watch 间隔须为 15..3600 秒的整数');
  }
  return sec;
}

export function parseSyncArgs(argv: string[]): SyncCliArgs {
  let comparison = false, snapshotsOnly = false, watchSec: number | null = null, hostArg: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--comparison') {
      comparison = true;
    } else if (arg === '--snapshots-only') {
      snapshotsOnly = true;
    } else if (arg === '--watch') {
      if (watchSec !== null) throw Error('重复指定 --watch');
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-') && !tailAddress(next)) {
        watchSec = parseWatchSeconds(next);
        i++;
      } else {
        watchSec = WATCH_DEFAULT_SEC;
      }
    } else if (arg.startsWith('--watch=')) {
      if (watchSec !== null) throw Error('重复指定 --watch');
      watchSec = parseWatchSeconds(arg.slice('--watch='.length));
    } else if (arg.startsWith('-')) {
      throw Error('未知参数: ' + arg);
    } else if (hostArg === undefined) {
      hostArg = arg;
    } else {
      throw Error('多余的位置参数: ' + arg);
    }
  }
  if (comparison && (snapshotsOnly || watchSec !== null || hostArg !== undefined)) {
    throw Error('--comparison 不能与其他参数同时使用');
  }
  return {
    mode: comparison ? 'comparison' : snapshotsOnly ? 'snapshots-only' : 'sync',
    hostArg,
    watchSec,
  };
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function runWatchLoop(
  intervalSec: number,
  tick: () => Promise<unknown>,
  options: {
    signal?: AbortSignal;
    log?: (line: string) => void;
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  } = {},
) {
  const ac = options.signal ? null : new AbortController();
  const signal = options.signal ?? ac!.signal;
  const log = options.log ?? (line => console.log(line));
  const sleep = options.sleep ?? sleepAbortable;
  let count = 0;
  while (!signal.aborted) {
    count++;
    try {
      const result = await tick();
      log(JSON.stringify({ ok: true, tick: count, at: Date.now(), result }));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log(JSON.stringify({ ok: false, tick: count, at: Date.now(), error: message }));
    }
    if (signal.aborted) break;
    await sleep(intervalSec * 1000, signal);
  }
  return count;
}

if (import.meta.main) {
  try {
    const parsed = parseSyncArgs(process.argv.slice(2));
    if (parsed.mode === 'comparison') {
      console.log(JSON.stringify(await readBookComparison()));
    } else {
      const host = labHost(parsed.hostArg);
      const runOnce = () => parsed.mode === 'snapshots-only' ? syncSnapshotsOnly(host) : syncConfigured(host);
      if (parsed.watchSec !== null) {
        const ac = new AbortController();
        const stop = () => ac.abort();
        process.on('SIGINT', stop);
        process.on('SIGTERM', stop);
        try {
          await runWatchLoop(parsed.watchSec, runOnce, { signal: ac.signal });
        } finally {
          process.off('SIGINT', stop);
          process.off('SIGTERM', stop);
        }
      } else {
        const result = await runOnce();
        console.log(JSON.stringify(result));
        if ('remaining' in result && (result.remaining || result.truncated || !result.latest)) {
          process.exitCode = 2;
        }
      }
    }
  } catch (err) {
    const limit = err instanceof Error && /^(列式归档已满|本机热缓存已满|本机列式归档已达容量上限)/.test(err.message);
    console.error(limit ? '本机缓存或归档已满，需扩容或转存。已保留现有数据。' : '未完成取回，请核实采集服务、指定设备和本地缓存');
    process.exitCode = 1;
  }
}
