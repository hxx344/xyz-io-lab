import { createHash, randomBytes, randomInt } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createServer, get, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { pipeline } from 'node:stream';
import { setImmediate as yieldToStream } from 'node:timers/promises';
import { SEGMENT, openSpool, segmentReader } from './reference-spool.ts';
import { startStream } from './reference-stream.ts';
import { createCarryV2Shadow, EXPAND_SYMBOLS, rollingBands } from './reference-replay.ts';
import { readTimingFills, timingFills, timingMatch, type TimingRow } from './reference-observe.ts';
import type { InfoRequest } from './reference-history.ts';
import type { PairContext } from './reference-types.ts';

export const PORT = 18743;
export const BATCH = { version: 1, maxFiles: 24, maxBytes: 8 * 1024 * 1024 } as const;
export const BATCH_PATH = '/v1/batch/';
const MAX_PATH = 3072;
export const tailAddress = (ip: string) => isIPv4(ip) && ip.startsWith('100.') && (Number(ip.split('.')[1]) & 192) === 64;
const localAddress = () => networkInterfaces().tailscale0?.find(n => n.family === 'IPv4' && tailAddress(n.address))?.address;

// 只允许有限层级的匿名数值统计，拒绝原始消息、字符串和地址。
export function validTelemetry(value: unknown): value is Record<string, unknown> {
  function numeric(v: unknown, depth: number): boolean {
    if (v === null || typeof v === 'number' && Number.isFinite(v)) return true;
    if (!depth || typeof v !== 'object') return false;
    return Object.entries(v).every(([key, entry]) =>
      /^[a-zA-Z0-9_:.|]{1,48}$/.test(key) && !key.includes('0x') && numeric(entry, depth - 1));
  }
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && numeric(value, 8) && Buffer.byteLength(JSON.stringify(value)) <= 32 * 1024;
}

type Reader = ReturnType<typeof segmentReader>;

function sendBatch(res: ServerResponse, path: string, reader: Reader) {
  const names = path.slice(BATCH_PATH.length).split(',');
  if (names.length > BATCH.maxFiles || names.some(name => !SEGMENT.test(name))) throw Error('批量请求无效');
  const index = reader.index();
  let cursor = 0, total = 0;
  const sizes = names.map(name => {
    const i = index.files.indexOf(name, cursor);
    if (i < 0) throw Error('分片缺失、重复或乱序');
    cursor = i + 1;
    total += 4 + name.length + index.sizes[i];
    if (total > BATCH.maxBytes) throw Error('批量请求超限');
    return index.sizes[i];
  });
  // v1 每帧依次为 4 字节大端压缩长度、固定长度 ASCII 文件名、原始 gzip。背压交给 pipeline。
  async function* frames() {
    for (const [i, name] of names.entries()) {
      if (res.destroyed) return;
      const data = reader.read(name);
      if (data.length !== sizes[i]) throw Error('分片已变更');
      const header = Buffer.alloc(4 + name.length);
      header.writeUInt32BE(data.length);
      header.write(name, 4, 'ascii');
      yield header;
      yield data;
      await yieldToStream();
    }
  }
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Length', total);
  // 滚动清理、校验失败或取回端断开时中断响应，不能把半包写成成功。
  pipeline(frames(), res, () => {});
}

// 九文件通道与平台各自可独立运行。回传只接受一轮结构化的展示数据，不接收任意文本、路径或指令。
export const LAB_SYMBOLS = ['NVDA', 'DRAM', 'SNDK', 'EWY', 'MU', 'SOXL', 'NBIS'] as const;
export const PROGRESS_PORT = 18744;
const LOCAL = '127.0.0.1', POST_LIMIT = 4096, VIEW_LIMIT = 32 * 1024;
const LADDER_PORT = 18745;
const LADDER_METRICS_TIMEOUT_MS = 1200, LADDER_METRICS_MAX_BYTES = 8192;
const LADDER_EVENTS_TIMEOUT_MS = 2000, LADDER_EVENTS_MAX_BYTES = 262_144;
const LADDER_EVENTS_URL = /^\/v1\/ladder\/events(?:\?([^#]{1,128}))?$/;
const LADDER_AFTER = /^[0-9a-f]{12}:(0|[1-9]\d{0,11})$/;
const hasHexPrefix = (text: string) => text.includes('0x') || text.includes('0X');
const stages = ['sync', 'replay', 'review', 'done', 'blocked'] as const;
export type Stage = typeof stages[number];
type Score = { symbol: string; samples: number; gaps: number; signals: number; entries: number;
  netUsd: number | null; drawdownUsd: number | null };
export type Round = { from: number; to: number; version: number } & (
  | { kind: 'replay'; pairs: Score[] }
  | { kind: 'performance'; samples: number; beforeMs: number; afterMs: number }
);
export type Update = { generation: number; task: number; revision: number; published: number; stage: Stage; round: Round | null };
type Iteration = Omit<Update, 'round' | 'generation' | 'task'> & { at: number; rounds: Round[] };
const count = (n: number) => Number.isSafeInteger(n) && n >= 0 && n < 1e13;
const positive = (n: number) => count(n) && n > 0;
function fields(obj: unknown, keys: string) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) || Object.keys(obj).sort().join(' ') !== keys
    || !keys.split(' ').every(k => Object.hasOwn(obj, k))) throw Error('字段无效');
}

// 仅在显式请求时提供经过筛选的短句，旧 v1、真实交易和原始实验记录均保持分离。
export type Study = {
  generation: number; round: number; version: number; from: number; to: number; samples: number;
  topic: string | null; finding: string | null; next: string | null;
};
export type Trial = { at: number; state: 'preparing' | 'released' | 'blocked' | 'unfilled' | 'flat' | 'partial' | 'review' };
export type Research = {
  schema: 1; at: number; generation: number; completed: number; limit: number;
  phase: 'idle' | 'running' | 'handover'; focus: string | null; rows: Study[]; trial: Trial | null;
};
export type ResearchUpdate = {
  generation: number; revision: number; previous: number; board: Omit<Research,'at'>;
};
const RESEARCH_LIMIT = 10 * 1024;
const allowedWords = new Set(['NVDA','DRAM','SNDK','EWY','MU','SOXL','NBIS','XYZ','IO','WS','HTTP','REST','IOC','API','P','bp','ms','s','USDC','USD','CPU','RSS','MiB','GB','r','k']);
export function displayText(value: unknown, max: number) {
  if (value === null) return true;
  if (typeof value !== 'string' || !value.length || value.length > max || value.trim() !== value
    || !/\p{Script=Han}/u.test(value) || /[^\p{Script=Han}a-zA-Z0-9 ，。！？、（）%＋+−–×≥≤≈.·-]/u.test(value)
    || /\d{8}|(?:\d+\.){2}|[.](?!\d)|\b0x|(?:私钥|密钥|密码|令牌|签名串)/iu.test(value)) return false;
  return (value.match(/[a-zA-Z]+/g) ?? []).every(word => allowedWords.has(word));
}

export function validateResearch(r: Research, now: number, maxVersion: number) {
  fields(r, 'at completed focus generation limit phase rows schema trial');
  const { generation, limit, completed, phase, trial, rows } = r;
  const total = (generation - 1) * limit + completed;
  if (r.schema !== 1 || !positive(r.at) || r.at > now || !positive(generation) || generation > 999999
    || !positive(limit) || limit > 1000 || !count(completed) || completed > limit
    || !['idle','running','handover'].includes(phase) || (phase === 'handover') !== (completed === limit)
    || !displayText(r.focus, 48) || (phase !== 'running' && r.focus !== null)
    || !Array.isArray(rows) || rows.length !== Math.min(total, 6)) throw Error('研究进度无效');
  for (const [i, row] of rows.entries()) {
    fields(row, 'finding from generation next round samples to topic version');
    const index = total - i - 1;
    if (row.generation !== Math.floor(index / limit) + 1 || row.round !== index % limit + 1
      || !positive(row.version) || row.version > maxVersion || !positive(row.samples)
      || !positive(row.from) || !positive(row.to) || row.to <= row.from || row.to - row.from > 86_400_000
      || row.to > (rows[i - 1]?.from ?? r.at) || !displayText(row.topic, 48)
      || !displayText(row.finding, 180) || !displayText(row.next, 100)) throw Error('研究窗口无效');
  }
  if (trial !== null) {
    fields(trial, 'at state');
    if (!positive(trial.at) || trial.at > r.at ||
      !['preparing','released','blocked','unfilled','flat','partial','review'].includes(trial.state)) throw Error('测时状态无效');
  }
  if (Buffer.byteLength(JSON.stringify(r)) > RESEARCH_LIMIT) throw Error('研究展示超限');
}

function unchangedStudy(row: Study, previous: Research) {
  const known = previous.rows.find(v => v.generation === row.generation && v.round === row.round);
  return known ? known.from === row.from && known.to === row.to && known.version === row.version && known.samples === row.samples
    : row.from >= (previous.rows[0]?.to ?? 0);
}

function compatible(next: Research, previous: Research | null, iteration: Iteration | null) {
  if (previous) {
    if (next.at < previous.at || next.limit !== previous.limit || next.generation < previous.generation ||
        (next.generation === previous.generation && next.completed < previous.completed) ||
        !next.rows.every(row => unchangedStudy(row, previous))) return false;
    const { trial } = previous;
    if (trial && (!next.trial || next.trial.at < trial.at ||
        (next.trial.at === trial.at && next.trial.state !== trial.state))) return false;
  }
  for (const [index, row] of next.rows.entries()) {
    const match = iteration?.rounds.find(r => r.kind === 'replay' && r.from < row.to && r.to > row.from);
    if (match?.kind === 'replay') {
      if (row.from !== match.from || row.to !== match.to || row.version !== match.version
        || match.pairs.reduce((sum, p) => sum + p.samples, 0) !== row.samples) return false;
    } else if (!index && row.to !== previous?.rows[0]?.to) return false;
  }
  return true;
}

function validateRound(r: Round, at: number, published: number) {
  if (!positive(r.version) || r.version > published || !positive(r.from) || !positive(r.to) || r.to > at
    || r.to <= r.from || r.to - r.from > 86_400_000) throw Error('窗口无效');
  if (r.kind === 'performance') {
    fields(r, 'afterMs beforeMs from kind samples to version');
    if (!positive(r.samples) || ![r.beforeMs, r.afterMs].every(n => Number.isFinite(n) && n > 0 && n < 86_400_000)) throw Error('耗时无效');
    return;
  }
  fields(r, 'from kind pairs to version');
  if (r.kind !== 'replay' || !Array.isArray(r.pairs) || r.pairs.length !== LAB_SYMBOLS.length) throw Error('回放标的无效');
  for (const [i, p] of r.pairs.entries()) {
    fields(p, 'drawdownUsd entries gaps netUsd samples signals symbol');
    if (p.symbol !== LAB_SYMBOLS[i] || ![p.samples, p.gaps, p.signals, p.entries].every(count)
      || p.entries > p.signals || p.entries > p.samples) throw Error('回放计数无效');
    if (p.netUsd === null && p.drawdownUsd === null) continue;
    if (!p.entries || p.gaps || p.netUsd === null || p.drawdownUsd === null || !Number.isFinite(p.netUsd)
      || Math.abs(p.netUsd) >= 1e12 || !Number.isFinite(p.drawdownUsd) || p.drawdownUsd < 0 || p.drawdownUsd >= 1e12) throw Error('回放结果无效');
  }
}

export function readDocument<T>(path: string, validate: (data: T) => void, max = VIEW_LIMIT): T | null {
  const before = lstatSync(path, { throwIfNoEntry: false });
  if (!before) return null;
  if (!before.isFile() || before.nlink !== 1 || before.size > max) throw Error('摘要文件无效');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== before.size || stat.dev !== before.dev || stat.ino !== before.ino) throw Error('摘要文件已变更');
    const data = Buffer.alloc(stat.size);
    if (readSync(fd, data) !== data.length) throw Error('读取摘要失败');
    const parsed: T = JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(data));
    validate(parsed);
    return parsed;
  } finally { closeSync(fd); }
}

function readIteration(path: string): Iteration | null {
  return readDocument<Iteration>(path, it => {
    fields(it, 'at published revision rounds stage');
    if (!positive(it.revision) || !positive(it.at) || !positive(it.published) || !stages.includes(it.stage)
      || !Array.isArray(it.rounds) || it.rounds.length > 8) throw Error('摘要无效');
    if (it.stage === 'done' && !it.rounds.length) throw Error('缺少迭代结果');
    for (const [i, r] of it.rounds.entries()) {
      validateRound(r, it.at, it.published);
      if (it.rounds.slice(0, i).some(newer => newer.kind === r.kind &&
        (newer.to < r.to || (newer.to === r.to && newer.from === r.from) || (r.kind === 'replay' && newer.from < r.to)))) throw Error('历史窗口无效');
    }
  });
}

function recent(rounds: Round[], round: Round) {
  const list = [round, ...rounds.filter(r => r.kind !== round.kind || r.from !== round.from || r.to !== round.to)];
  // 两类各留最新一条，不能因另一类的密集更新而丢掉回放窗口的截止时间。
  if (list.length > 8) list.splice(list[8].kind !== round.kind && list.slice(0, 8).every(r => r.kind === round.kind) ? 7 : 8, 1);
  return list;
}

function writeSummary(dir: string, path: string, reader: Reader, bytes: string) {
  reader.checkDirectory();
  const part = join(dir, '.progress-' + randomBytes(12).toString('hex'));
  const fd = openSync(part, 'wx', 0o600);
  try {
    try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
    reader.checkDirectory();
    renameSync(part, path);
  } catch (err) {
    reader.checkDirectory();
    unlinkSync(part);
    throw err;
  }
}

function storeProgress(dir: string, reader: Reader, version: number) {
  const path = join(dir, 'progress-v1.json');
  // 每次进程启动重新生成。不同轮次不得共用修订应答或抢写执行中的任务。
  const generation = randomInt(1, 1e13);
  let active: { task: number; until: number } | null = null, accepted = '';
  let current: Iteration | null = null, unreadable = false;
  try { reader.checkDirectory(); current = readIteration(path); }
  catch { unreadable = true; console.error('迭代摘要不可读，保留原文件并继续采集'); }
  return {
    generation,
    read() {
      if (unreadable || (current && current.at > Date.now())) throw Error('摘要不可读');
      return current;
    },
    update(input: Update) {
      if (unreadable) return 503;
      const now = Date.now(), previous = current?.revision ?? 0;
      fields(input, 'generation published revision round stage task');
      const { revision, published, stage, round, task } = input;
      if (!count(revision) || !positive(published) || !positive(task) || !stages.includes(stage)
        || (stage === 'done' ? !round || typeof round !== 'object' : round !== null)) return 400;
      if (input.generation !== generation) return 409;
      if (round) validateRound(round, now, published);
      const receipt = JSON.stringify(input);
      if (revision !== previous) return receipt === accepted ? 200 : 409;
      if (active && active.task !== task && performance.now() < active.until) return 409;
      if ((stage === 'blocked' || stage === 'replay' || stage === 'review') && active?.task !== task) return 409;
      if (current && (current.at > now || current.published > published)) return 409;
      const rounds = current?.rounds ?? [];
      if (round && rounds.some(r => r.kind === round.kind && r.to > round.to)) return 409;
      if (round?.kind === 'replay' && (round.version !== version ||
        rounds.some(r => r.kind === 'replay' && r.to > round.from && (r.from !== round.from || r.to !== round.to)))) return 409;
      const next: Iteration = { revision: previous + 1, at: now, stage, published,
        rounds: round ? recent(rounds, round) : rounds };
      const bytes = JSON.stringify(next);
      if (Buffer.byteLength(bytes) > VIEW_LIMIT / 2) return 413;
      reader.checkDirectory();
      try {
        if (JSON.stringify(readIteration(path)) !== JSON.stringify(current)) throw Error('摘要已变化');
      } catch { unreadable = true; return 503; }
      writeSummary(dir, path, reader, bytes);
      accepted = receipt;
      active = stage === 'done' || stage === 'blocked' ? null : { task, until: performance.now() + 600_000 };
      current = next;
      return 200;
    },
  };
}

function storeResearch(dir: string, reader: Reader, version: number, store: ReturnType<typeof storeProgress>) {
  const path = join(dir, 'research-v1.json');
  let current: Research | null = null, damaged = false;
  const read = () => {
    reader.checkDirectory();
    // 落盘格式与当前时钟分离。重启时墙钟暂时落后不等于历史记录损坏。
    return readDocument<Research>(path, data => validateResearch(data, 1e13 - 1, 1e13 - 1));
  };
  try { current = read(); }
  catch { damaged = true; console.error('研究进度不可读，保留原文件，继续行情采集与回放'); }
  return {
    view() {
      if (damaged || !current || current.at > Date.now()) return null;
      const iteration = store.read();
      if (current.rows.some(r => r.version > Math.max(version, iteration?.published ?? 0))
        || !compatible(current, current, iteration)) return null;
      return current;
    },
    update(input: ResearchUpdate) {
      if (damaged) return 503;
      fields(input, 'board generation previous revision');
      fields(input.board, 'completed focus generation limit phase rows schema trial');
      const now = Date.now(), iteration = store.read();
      if (input.generation !== store.generation || input.revision !== (iteration?.revision ?? 0)) return 409;
      const next: Research = { ...input.board, at: now };
      validateResearch(next, now, Math.max(version, iteration?.published ?? 0));
      if (!compatible(next, current, iteration)) return 409;
      try {
        if (JSON.stringify(read()) !== JSON.stringify(current)) throw Error('研究进度有变');
      } catch { damaged = true; return 503; }
      // 同一事件重送不改时间，旧写入与迟到的交班请求不能覆盖新任。
      if (current && JSON.stringify({ ...next, at: current.at }) === JSON.stringify(current)) return 200;
      if (input.previous !== (current?.at ?? 0) || now <= (current?.at ?? 0)) return 409;
      writeSummary(dir, path, reader, JSON.stringify(next));
      current = next;
      return 200;
    },
  };
}

type StreamStats = {
  from: number; to: number; elapsedMs: number; cpuSystemUs: number; cpuUserUs: number; rssBytes: number;
  legs: Record<string, { messages: number; advances: number }>;
  pairs: Record<string, { samples: number; gaps: { stale?: number } }>;
};
function publicStream(stats: Record<string, unknown> | undefined) {
  if (!stats) return null;
  const m = stats as StreamStats;
  return {
    from: m.from, to: m.to, cpuPercent: (m.cpuUserUs + m.cpuSystemUs) / m.elapsedMs / 10, rssBytes: m.rssBytes,
    pairs: LAB_SYMBOLS.map(symbol => {
      const a = m.legs['xyz:' + symbol], b = m.legs['io:' + symbol], pair = m.pairs['xyz:' + symbol + '|entropy:' + symbol];
      return { symbol, xyz: a.messages, io: b.messages, advances: a.advances + b.advances, samples: pair.samples, stale: pair.gaps.stale ?? 0 };
    }),
  };
}

const SHADOW_LIMIT = 16 * 1024;
const MAX_CTX_BYTES = 512 * 1024;
const EXPAND_SET = new Set<string>(EXPAND_SYMBOLS);

function parseDexContext(raw: unknown, dex: 'xyz' | 'io') {
  const out = new Map<string, { mark: number | null; oracle: number | null; fund: number | null; isolated: boolean | null; growth: boolean | null }>();
  if (!Array.isArray(raw) || raw.length < 2) return out;
  const meta = raw[0] as { universe?: unknown } | null;
  const ctxs = raw[1];
  if (!Array.isArray(meta?.universe) || !Array.isArray(ctxs)) return out;
  const n = Math.min(meta.universe.length, ctxs.length);
  const prefix = dex + ':';
  const numStr = (v: unknown) => {
    const x = typeof v === 'string' && /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(v.trim()) ? Number(v) : typeof v === 'number' ? v : NaN;
    return Number.isFinite(x) ? x : null;
  };
  const posNumStr = (v: unknown) => {
    const x = numStr(v);
    return x !== null && x > 0 ? x : null;
  };
  for (let i = 0; i < n; i++) {
    const u = meta.universe[i] as Record<string, unknown> | null;
    const c = ctxs[i] as Record<string, unknown> | null;
    if (!u || !c || typeof u.name !== 'string' || !u.name.startsWith(prefix)) continue;
    const sym = u.name.slice(prefix.length);
    const isolated = u.onlyIsolated === true || u.marginMode === 'noCross' || u.marginMode === 'strictIsolated'
      ? true
      : (u.onlyIsolated === false || u.marginMode === undefined ? false : null);
    const growth = u.growthMode === 'enabled' ? true : u.growthMode === undefined ? null : false;
    out.set(sym, {
      mark: posNumStr(c.markPx), oracle: posNumStr(c.oraclePx), fund: numStr(c.funding), isolated, growth,
    });
  }
  return out;
}

export function parseMarketContext(xyzRaw: unknown, ioRaw: unknown, symbols: readonly string[] = EXPAND_SYMBOLS, now = Date.now()) {
  const aMap = parseDexContext(xyzRaw, 'xyz');
  const bMap = parseDexContext(ioRaw, 'io');
  const result = new Map<string, PairContext>();
  for (const s of symbols) {
    const a = aMap.get(s), b = bMap.get(s);
    if (!a && !b) continue;
    result.set(s, {
      at: now,
      aMark: a?.mark ?? null, bMark: b?.mark ?? null,
      aOracle: a?.oracle ?? null, bOracle: b?.oracle ?? null,
      aFund: a?.fund ?? null, bFund: b?.fund ?? null,
      aIsolated: a?.isolated ?? null, bIsolated: b?.isolated ?? null,
      aGrowth: a?.growth ?? null, bGrowth: b?.growth ?? null,
    });
  }
  return result;
}

async function fetchPublicContext(body: Record<string, unknown>): Promise<unknown> {
  const response = await fetch('https://api.hyperliquid.xyz/info', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok || !response.body) {
    void response.body?.cancel().catch(() => {});
    throw Error('ctx http');
  }
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > MAX_CTX_BYTES) throw Error('ctx size');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8'));
}

function startContextPoller(symbols: readonly string[] = EXPAND_SYMBOLS, request: InfoRequest = fetchPublicContext, intervalMs = 60_000) {
  let latest = new Map<string, PairContext>();
  let busy = false;
  async function poll() {
    if (busy) return;
    busy = true;
    try {
      const [xyzRaw, ioRaw] = await Promise.all([
        request({ type: 'metaAndAssetCtxs', dex: 'xyz' }),
        request({ type: 'metaAndAssetCtxs', dex: 'io' }),
      ]);
      const next = parseMarketContext(xyzRaw, ioRaw, symbols, Date.now());
      if (next.size) latest = next;
    } catch {
      // 上下文查询失败静默跳过，绝不影响主 WS 与采集。
    } finally { busy = false; }
  }
  void poll();
  const timer = setInterval(() => { void poll(); }, intervalMs).unref();
  return {
    map: (): ReadonlyMap<string, PairContext> => latest,
    stop() { clearInterval(timer); },
  };
}

function readShadowRaw(path: string): string | null {
  const before = lstatSync(path, { throwIfNoEntry: false });
  if (!before || !before.isFile() || before.nlink !== 1 || before.size <= 0 || before.size > SHADOW_LIMIT) return null;
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== before.size || stat.dev !== before.dev || stat.ino !== before.ino) return null;
    const data = Buffer.alloc(stat.size);
    if (readSync(fd, data) !== data.length) return null;
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } finally { closeSync(fd); }
}

// 与采集进程同寿命。重绑专网端口时仍使用同一个修订号和同一份内存快照。
export function progressState(dir: string, version: number, reader: Reader, metrics?: () => Record<string, unknown> | undefined) {
  const startedAt = Date.now(), store = storeProgress(dir, reader, version);
  const research = storeResearch(dir, reader, version, store);
  const bands = rollingBands(LAB_SYMBOLS);
  const shadowPath = join(dir, 'shadow-v1.json');
  const shadow = createCarryV2Shadow(EXPAND_SYMBOLS, { startedAt });
  try {
    reader.checkDirectory();
    const saved = readShadowRaw(shadowPath);
    if (saved) shadow.importState(saved);
  } catch { /* 影子快照不可读时以空账本重启，不影响主采集 */ }
  function saveShadow() {
    try {
      const bytes = shadow.exportState();
      if (Buffer.byteLength(bytes) <= SHADOW_LIMIT) writeSummary(dir, shadowPath, reader, bytes);
    } catch { /* 影子落盘失败不影响主采集 */ }
  }
  return {
    bands, shadow, saveShadow,
    generation: store.generation, update: store.update, updateResearch: research.update,
    view(extended = false) {
      const { spool } = reader.index();
      return { schema: 1 as const, version, startedAt, segments: spool.segments, bytes: spool.compressedBytes,
        lastSealMs: spool.lastSealMs, stream: publicStream(metrics?.()), iteration: store.read(),
        ...(extended ? { research: research.view() } : {}) };
    },
  };
}
type Progress = ReturnType<typeof progressState>;

function sendProgress(req: IncomingMessage, res: ServerResponse, progress: Progress) {
  const body = JSON.stringify(req.url === '/v1/bands' ? progress.bands.view(Date.now()) :
    progress.view(req.headers['x-xyz-research'] === '1'));
  if (Buffer.byteLength(body) > VIEW_LIMIT) throw Error('摘要超长');
  res.setHeader('Content-Type', 'application/json');
  res.end(body);
}

async function receiveProgress(req: IncomingMessage, res: ServerResponse, progress: Progress) {
  try {
    const research = req.url === '/v1/research';
    const length = Number(req.headers['content-length']);
    if (req.headers['content-type'] !== 'application/json' || req.headers['transfer-encoding'] !== undefined
      || !positive(length) || length > (research ? RESEARCH_LIMIT + 256 : POST_LIMIT)) { res.writeHead(413).end(); return; }
    const blocks: Buffer[] = [];
    let received = 0;
    for await (const chunk of req) {
      received += chunk.length;
      if (received > length) throw Error('超长');
      blocks.push(chunk);
    }
    if (received !== length || !req.complete || req.aborted) throw Error('未收齐');
    const input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(blocks)));
    res.writeHead(research ? progress.updateResearch(input) : progress.update(input)).end();
  } catch { if (!res.headersSent) res.writeHead(400).end(); }
}

function limitedServer(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer({ requestTimeout: 5000, headersTimeout: 5000, maxHeaderSize: 4096 }, handler);
  server.maxConnections = 12;
  server.maxRequestsPerSocket = 1;
  server.setTimeout(15_000);
  return server;
}

function authorized(req: IncomingMessage, local: string, remote: string, port: number) {
  return req.socket.localAddress === local && req.socket.remoteAddress === remote && req.headers.host === local + ':' + port
    && req.headers.origin === undefined && req.headers['x-xyz-lab'] === '1';
}

// 平台取摘要的独立回环监听。绝不复用可读取原始分片或回传结果的处理器。
export function progressServer(progress: Progress) {
  return limitedServer((req, res) => {
    if (!authorized(req, LOCAL, LOCAL, PROGRESS_PORT) || req.method !== 'GET' ||
      (req.url !== '/v1/progress' && req.url !== '/v1/bands' && req.url !== '/v1/shadow')) {
      res.writeHead(403).end(); return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.url === '/v1/shadow') {
      try {
        const view = progress.shadow?.compactView(Date.now());
        if (!view || typeof view !== 'object' || Array.isArray(view)) { res.writeHead(503).end(); return; }
        const body = JSON.stringify(view);
        if (Buffer.byteLength(body) > VIEW_LIMIT || hasHexPrefix(body)) { res.writeHead(503).end(); return; }
        res.setHeader('Content-Type', 'application/json');
        res.end(body);
      } catch { if (!res.headersSent) res.writeHead(503).end(); }
      return;
    }
    try { sendProgress(req, res, progress); } catch { res.writeHead(503).end(); }
  });
}

// 只透传 root 写出的限定长度密文。目录和文件均是固定路径，原型没有解密、签名或写入权限。
function timingFile(dir: string, owner: number) {
  const d = lstatSync(dir);
  if (!d.isDirectory() || d.uid !== owner || (d.mode & 0o7777) !== 0o755) throw Error('报告目录异常');
  const file = join(dir, 'report.bin');
  const st = lstatSync(file);
  if (!st.isFile() || st.uid !== owner || st.nlink !== 1 || (st.mode & 0o7777) !== 0o644 ||
    st.size < 104 || st.size > 128 * 1024) throw Error('报告文件异常');
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (info.ino !== st.ino || info.dev !== st.dev || !info.isFile() || info.size !== st.size ||
      info.mode !== st.mode || info.uid !== owner || info.nlink !== 1) throw Error('报告已经变化');
    const bytes = Buffer.alloc(info.size);
    if (readSync(fd, bytes, 0, info.size, 0) !== info.size ||
      bytes.subarray(0, 11).toString('ascii') !== 'XYZ-TIME-1\n') throw Error('无效报告');
    return { bytes, written: info.mtimeMs };
  } finally { closeSync(fd); }
}

export function timingBox(dir = '/run/xyz-io-timing', owner = 0) {
  return timingFile(dir, owner).bytes;
}

// 只使用已经存在的归零声明及 root 密文。没有新增启动、解密或读取单次账本的路径。
export function timingContext(state: string, boxDir = '/run/xyz-io-timing', owner = 0) {
  const board = readDocument<Research>(join(state, 'segments', 'research-v1.json'),
    data => validateResearch(data, Date.now(), 1e13 - 1));
  const trial = board?.trial;
  if (trial?.state !== 'flat') return null;
  const { written, bytes } = timingFile(boxDir, owner);
  if (Math.abs(written - trial.at) > 2000 || Date.now() - trial.at > 86_400_000) return null;
  return { at: trial.at, digest: createHash('sha256').update(bytes).digest('hex') };
}

type Context = NonNullable<ReturnType<typeof timingContext>>;
type Timing = { state: 'available'; match: string; rows: TimingRow[] } | { state: 'unavailable' | 'incomplete' };
type Latest = { version: number; ok: boolean; checkedAt: number; observation?: { ok: boolean; data: { timing?: Timing } } };

// latest 由现有更新器原子替换。只重建测时结果，不向专网转发观察报告。
function priorTiming(dir: string, context: Context, version?: number): Timing | null {
  const prior = readDocument<Latest>(join(dir, 'latest.json'), () => {}, 260 * 1024);
  if (prior?.ok !== true || prior.observation?.ok !== true || !positive(prior.checkedAt)
    || prior.checkedAt < context.at || prior.checkedAt > Date.now()
    || (version !== undefined && (prior.version !== version || Date.now() - prior.checkedAt > 900_000))) return null;
  const v = prior.observation.data.timing;
  if (v?.state === 'incomplete' || v?.state === 'unavailable') return { state: v.state };
  if (v?.state !== 'available') return null;
  const fills = timingFills(v.rows, context.at);
  const match = timingMatch(context.digest, context.at, fills);
  return match === v.match ? { state: 'available', match, rows: fills.rows } : null;
}

// 地址只在已有的定时 --observe 进程中可用，附属查询失败不影响主观察或 WS。
export async function observeTiming(settings: { reference: string; xyz?: string; io?: string },
  dir = '/var/lib/xyz-io-lab', context = timingContext, request?: InfoRequest): Promise<Timing | null> {
  const user = settings.xyz?.toLowerCase();
  if (!user || !/^0x[0-9a-f]{40}$/.test(user) || /^0x0+$/.test(user) || user !== settings.io?.toLowerCase()
    || user === settings.reference.toLowerCase()) return null;
  try {
    const anchor = context(dir);
    if (!anchor) return null;
    const prior = priorTiming(dir, anchor);
    if (prior?.state === 'available') return prior;
    let rows: TimingRow[];
    try { rows = await readTimingFills(user, anchor.at, request); }
    catch { return { state: 'incomplete' }; }
    const match = timingMatch(anchor.digest, anchor.at, timingFills(rows, anchor.at));
    return { state: 'available', match, rows };
  } catch { return { state: 'unavailable' }; }
}

export function timingReply(dir: string, version: number, match: string, context = timingContext) {
  const anchor = context(dir);
  if (!anchor) return { state: 'unavailable' };
  const prior = priorTiming(dir, anchor, version);
  if (prior?.state !== 'available') return { state: prior?.state ?? 'pending' };
  if (prior.match !== match) return { state: 'conflict' };
  return { state: 'available', at: anchor.at, rows: prior.rows };
}

// 严格投影。意外字段和不完整回报整份丢弃，不能转发未知字符串或凭据。
export function publicExecution(value: unknown, now: number) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  const at = r.at;
  const rollingRaw = 'rolling' in r && r.rolling && typeof r.rolling === 'object' && !Array.isArray(r.rolling)
    ? r.rolling as Record<string, unknown> : null;
  const isCarryV2 = rollingRaw?.policy === 'carry-v2';
  const amount = (v: unknown) => v === null || typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 1e7;
  const time = (v: unknown) => v === null || typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v <= now;
  const futureTime = (v: unknown) => v === null || typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v <= now + 86_400_000;
  const bounded = (v: unknown, lo: number, hi: number) => v === null || typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
  const legacyBand = (v: unknown): v is number[] => Array.isArray(v) && v.length >= ('rolling' in r ? 1 : 3) && v.length <= 3 &&
    v.every((x, i) => typeof x === 'number' && x > 0 && x <= 1100 && (!i || x > v[i - 1]));
  const v2Band = (v: unknown): v is number[] => Array.isArray(v) && v.length >= 1 && v.length <= 5 &&
    v.every(x => typeof x === 'number' && Number.isFinite(x) && x >= -100 && x <= 1100);
  const validSymbol = isCarryV2 ? (typeof r.symbol === 'string' && EXPAND_SET.has(r.symbol)) : r.symbol === 'NVDA';
  const baseReasons = ['checking', 'stale', 'ready', 'authorization', 'network', 'external', 'settlement', 'limit',
    'unknown', 'quota', 'paused', 'warming', 'blocked', 'loss', 'partial', 'uncertain', 'cost', 'noband'];
  const validReason = baseReasons.some(s => s === r.reason)
    || (isCarryV2 && (r.reason === 'circuit' || r.reason === 'liqguard' || r.reason === 'holding_for_funding'));
  const maxLayers = isCarryV2 ? 5 : 3;
  const validLayers = r.layers === null || (typeof r.layers === 'number' && Number.isSafeInteger(r.layers) && r.layers >= 0 && r.layers <= maxLayers);
  if (r.schema !== 1 || typeof at !== 'number' || !time(at) || now - at > 5000 || !validSymbol ||
    !['waiting', 'watching', 'holding', 'checking', 'halted', 'attention'].some(s => s === r.state) ||
    !validReason ||
    ![null, 'open', 'close', 'reduce'].some(s => s === r.lastAction) || ![null, 'sellXyz', 'buyXyz'].some(s => s === r.side) ||
    !validLayers || !time(r.lastAt) || !time(r.checkedAt) ||
    typeof r.cycles !== 'number' || !Number.isSafeInteger(r.cycles) || r.cycles < 0 || r.cycles > 1e7 || r.receivedUsdc !== null ||
    ![r.xyzQty, r.ioQty, r.cashUsdc, r.feeUsdc, r.fundingUsdc, r.expectedRebateUsdc, r.selfUsdc, r.referralUsdc].every(amount)) return null;
  const b = r.bands as Record<string, unknown> | null;
  if (b !== null) {
    if (!b || typeof b !== 'object' || Array.isArray(b) || Object.keys(b).length !== 2) return null;
    if (isCarryV2) {
      if (!v2Band(b.open) || !v2Band(b.close) || b.open.length !== b.close.length) return null;
    } else if (!legacyBand(b.open) || !legacyBand(b.close) || b.open.length !== b.close.length || b.close.at(-1)! >= b.open[0]) {
      return null;
    }
  }
  let rolling: Record<string, unknown> | undefined;
  if ('rolling' in r) {
    if (!rollingRaw) return null;
    const w = rollingRaw;
    const nonNegInt = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;
    const maxSamples = isCarryV2 ? 1e9 : 3600;
    if ((w.policy !== 'percentile-v1' && w.policy !== 'carry-v2') || ![null, 'l2', 'l2Book'].some(k => w.book === k) ||
      !nonNegInt(w.samples) || w.samples > maxSamples || !time(w.sourceAt) || !time(w.since) ||
      ![w.sellXyz, w.buyXyz, w.peakSell, w.peakBuy].every(v => bounded(v, -1000, 1000)) ||
      [w.sellXyz, w.buyXyz].some(v => (v === null) !== (w.sourceAt === null)) ||
      !nonNegInt(w.reached) || !nonNegInt(w.cost) || !nonNegInt(w.moved) || !nonNegInt(w.submitted) ||
      w.cost + w.moved + w.submitted > w.reached) return null;
    rolling = {
      policy: w.policy, samples: w.samples, sourceAt: w.sourceAt, book: w.book, sellXyz: w.sellXyz,
      buyXyz: w.buyXyz, since: w.since, peakSell: w.peakSell, peakBuy: w.peakBuy,
      reached: w.reached, cost: w.cost, moved: w.moved, submitted: w.submitted,
    };
    if (isCarryV2) {
      if ('fairBasisBp' in w) { if (!bounded(w.fairBasisBp, -1000, 1000)) return null; rolling.fairBasisBp = w.fairBasisBp; }
      if ('sigmaBp' in w) { if (!bounded(w.sigmaBp, 0, 1000)) return null; rolling.sigmaBp = w.sigmaBp; }
      if ('carryBph' in w) { if (!bounded(w.carryBph, -1000, 1000)) return null; rolling.carryBph = w.carryBph; }
      if ('minsToSettle' in w) { if (!bounded(w.minsToSettle, 0, 60)) return null; rolling.minsToSettle = w.minsToSettle; }
      if ('settleCushionBp' in w) { if (!bounded(w.settleCushionBp, -100, 100)) return null; rolling.settleCushionBp = w.settleCushionBp; }
      if ('holdingForFunding' in w) { if (typeof w.holdingForFunding !== 'boolean') return null; rolling.holdingForFunding = w.holdingForFunding; }
      if ('confirmCount' in w) { if (!nonNegInt(w.confirmCount) || w.confirmCount > 1000) return null; rolling.confirmCount = w.confirmCount; }
      if ('cbUntil' in w) { if (!futureTime(w.cbUntil)) return null; rolling.cbUntil = w.cbUntil; }
      if ('liqDistPct' in w) { if (!bounded(w.liqDistPct, 0, 1000)) return null; rolling.liqDistPct = w.liqDistPct; }
      if ('prepMs' in w) {
        if (w.prepMs === null) {
          rolling.prepMs = null;
        } else {
          if (!w.prepMs || typeof w.prepMs !== 'object' || Array.isArray(w.prepMs)) return null;
          const p = w.prepMs as Record<string, unknown>;
          if (Object.keys(p).length !== 2 || !('last' in p) || !('p50' in p)
            || !bounded(p.last, 0, 600_000) || !bounded(p.p50, 0, 600_000)) return null;
          rolling.prepMs = { last: p.last, p50: p.p50 };
        }
      }
    }
    if (Object.keys(w).length !== Object.keys(rolling).length) return null;
  }
  const projected = {
    schema: 1, at, symbol: r.symbol as string, state: r.state, reason: r.reason, checkedAt: r.checkedAt,
    ...(rolling ? { rolling } : {}),
    side: r.side, layers: r.layers, bands: b, cycles: r.cycles, xyzQty: r.xyzQty, ioQty: r.ioQty,
    cashUsdc: r.cashUsdc, feeUsdc: r.feeUsdc, fundingUsdc: r.fundingUsdc, expectedRebateUsdc: r.expectedRebateUsdc,
    selfUsdc: r.selfUsdc, referralUsdc: r.referralUsdc, receivedUsdc: null, lastAction: r.lastAction, lastAt: r.lastAt,
  };
  return Object.keys(r).length === Object.keys(projected).length ? projected : null;
}
async function readExecution() {
  const res = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = get({ hostname: '127.0.0.1', port: 18745, path: '/v1/ladder', agent: false, maxHeaderSize: 4096,
      signal: AbortSignal.timeout(600), headers: { 'X-XYZ-Lab': '1' } }, resolve);
    req.on('error', reject);
    req.on('upgrade', (_, socket) => { socket.destroy(); reject(Error('invalid')); });
  });
  if (res.statusCode !== 200 || res.headers['content-type'] !== 'application/json') { res.destroy(); return null; }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of res) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buf.length;
    if (bytes > 16_384) { res.destroy(); return null; }
    chunks.push(buf);
  }
  return res.complete ? publicExecution(JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')), Date.now()) : null;
}

export function monitorPage(nonce: string) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>XYZ–IO · 三档价差</title>
<style nonce="@nonce">
*{box-sizing:border-box}body{margin:0;background:#f4f6f8;color:#172836;font:14px/1.55 system-ui,"Microsoft YaHei",sans-serif;font-variant-numeric:tabular-nums}
main{max-width:1150px;margin:auto;padding:30px 26px}header,.line{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}
header{margin-bottom:24px}h1,h2,p{margin:0}h1{font-size:23px;letter-spacing:-.6px}h2{font-size:17px}
mark{background:#126156;color:#fff;border-radius:5px;padding:3px 8px;margin-right:10px;font:600 16px monospace}
small,p,header span{color:#526573;font-size:13px}.panel{background:white;border:1px solid #d9e1e6;border-radius:12px;margin-bottom:18px;padding:20px 24px}
#status{background:#f3f6f8;border-radius:20px;font-size:14px;padding:5px 12px;color:#486579;font-weight:600}
#status.ok{color:#06705c;background:#daf6ec}#status.warn{color:#994800;background:#fff0d7}
.grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:20px;margin:19px 0 14px}
b{display:block;font-size:22px;font-weight:600;letter-spacing:-.4px;margin-top:4px;overflow-wrap:anywhere}
.pos{color:#047363}.neg{color:#b53828}#event{border-top:1px solid #e6ebef;padding-top:12px}
#targets{color:#1d3849;font-weight:600;margin-top:8px;word-spacing:1px}#quotes{margin:5px 0}#counts{color:#435b6c}
table{border-spacing:0;width:100%;font-size:14px;white-space:nowrap;text-align:right}
td,th{padding:11px 8px;border-bottom:1px solid #e8eef1}th{font-size:12px;font-weight:500;color:#4c6474;background:#f4f7f9}
td:first-child,th:first-child{text-align:left;font-weight:650;padding-left:12px}
td:first-child{position:sticky;left:0;background:white}tr:first-child td{background:#edf8f5}
tr:last-child td{border:none}.wrap{overflow:auto;margin:15px 0 8px}.old{color:#8a5b22}.hint{font-size:12px}#income{margin:8px 0}
.feeRow{display:flex;align-items:baseline;flex-wrap:wrap;gap:2px 12px;margin:12px 0 4px;padding:9px 12px;background:#f2f6f8;border-radius:6px;font-size:13px}
.feeRow strong{font-size:13px;color:#314b5c}
#freshness{font-size:13px;font-weight:600;white-space:nowrap}
.bandTitle{display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 14px}
.scrollHint{display:none}.hide{display:none}
@media(max-width:760px){#targets{white-space:pre-line;line-height:1.7}.wrap{margin-top:6px}.scrollHint{display:block}main{padding:16px 10px}header{margin:0 4px 14px}h1{font-size:19px}.panel{padding:15px 13px}.grid{grid-template-columns:1fr 1fr;gap:14px 8px}b{font-size:18px}table{font-size:13px}th,td{padding:10px 6px}#status{font-size:12px}header span{font-size:12px}}
</style></head><body><main>
<header><h1><mark>XYZ / IO</mark>三档价差</h1><span id="clock">连接原型机…</span></header>
<section class="panel"><div class="line"><h2>NVDA　实盘执行器</h2><span id="status" role="status">正在核对</span></div>
<p id="targets">等待执行器回报</p>
<p id="quotes"></p><p id="counts" class="hint"></p>
<div class="grid">
<div><small>当前持仓档数</small><b id="layers">—</b></div>
<div><small>XYZ / IO 净数量</small><b id="qty">—</b></div>
<div><small>已实现现金 · USDC</small><b id="cash">—</b></div>
<div><small>已完成往返</small><b id="cycles">—</b></div>
</div><p id="income"></p><p id="event">仓位和盈亏未知</p>
<p class="hint">每档每腿上限 12 USDC · 三档单侧上限 36 · 累计现金亏损 1 停新 · 预计返还不计入现金</p>
</section>
<section id="shadowPanel" class="panel hide"><div class="line"><div class="bandTitle"><h2>影子策略 carry-v2 · 24/7 实时模拟（含 130% IO 返佣）</h2><span id="shadowMeta"></span></div><small id="shadowTiming"></small></div>
<div class="grid">
<div><small>保守账本含返佣 MTM · USDC</small><b id="shadowConsMtm">—</b></div>
<div><small>保守账本纯现金 · USDC</small><b id="shadowConsCash">—</b></div>
<div><small>预计 130% IO 返佣 · USDC</small><b id="shadowRebate">—</b></div>
<div><small>理想对照含返佣 MTM · USDC</small><b id="shadowIdealMtm">—</b></div>
</div><p id="shadowStats" class="hint"></p>
<div class="wrap" tabindex="0" role="region" aria-label="影子策略品种明细"><table id="shadowTable"><thead><tr><th>品种</th><th>基差/均值/σ</th><th>套息/安全垫</th><th>仓位/层数</th><th>开/平/单腿</th><th>纯现金</th><th>含返佣 MTM</th></tr></thead><tbody id="shadowRows"></tbody></table></div>
</section>
<section class="panel"><div class="line"><div class="bandTitle"><h2>滚动价差带 · 采集估计</h2><span id="freshness">等待采集连接</span></div><small>近 1 小时 · 单位 bp · 仅 NVDA 参与实盘</small></div>
<div class="feeRow"><strong>NVDA 费用试算</strong><span id="feeCheck">等待采集报价</span></div>
<p class="hint">假设反向在首档平仓，开平买入金额相同，四笔手续费各 1 bp。未核实顶档可成交量，不含滑点、资金费和返还。</p>
<small class="scrollHint">左右滑动查看开平档位和样本数</small>
<div class="wrap" tabindex="0" role="region" aria-label="七个品种采集报价，可横向滚动"><table><thead><tr><th>品种</th><th>行情年龄</th><th>卖 XYZ</th><th>买 XYZ</th><th>开仓 1 / 2 / 3</th><th>过零平仓 1 / 2 / 3</th><th>此前样本</th></tr></thead><tbody id="rows"></tbody></table></div>
<p><strong>开仓最多三档。</strong>按双腿各 1,000 美元深度取此前样本的 P80、P93、P98，向下取到 0.01 bp。剔除低于 0.04 bp 的值，合并相同值，剩余最低值为首档。</p>
<p class="hint">旧样本移出一小时窗口时，档位也可能变化。开仓后锁定本轮档位，反向过零逐档平仓。</p>
<p class="hint">价差为 0 表示平价，微正、微负表示绝对值小于 0.0001 bp 的非零价差。报价满 2 秒隐藏，缺失值以 — 表示。</p>
<p class="hint">两路各自采样，实盘以上方执行器为准。至少 30 组并跨 5 分钟才定档。</p>
</section></main>
<script nonce="@nonce">
const el=id=>document.getElementById(id), put=(id,s)=>{el(id).textContent=s};
const n=(v,d=8)=>v==null?'—':v.toLocaleString('en-US',{maximumFractionDigits:d});
function spreadText(v){
  if(!Number.isFinite(v))return '—';
  if(v===0)return '0';
  if(Math.abs(v)<0.0001)return v>0?'微正':'微负';
  return n(v,Math.abs(v)<0.01?4:2);
}
const time=t=>t?new Date(t+28800000).toISOString().slice(5,19).replace('T',' '):'—';
const bands=v=>v?v.map(x=>x.toFixed(2)).join(' / '):'未定档';
const states={waiting:'等待',watching:'等待开仓',holding:'持仓中',checking:'核账中',halted:'已停新',attention:'需核查'};
const causes={checking:'核账中',authorization:'等待钱包授权',warming:'积累样本',stale:'等待新报价',settlement:'损益待核',limit:'额度或金额受限',unknown:'成交待核',quota:'请求额度不足',paused:'手动停新',blocked:'账户或服务检查未通过',loss:'达到现金停开线',partial:'部分成交或持仓异常',uncertain:'回报曾中断'};
const actions={open:'开仓',close:'平仓',reduce:'异常减仓'};
causes.external='其他仓单占用，停止加仓';causes.network='交易所连接中断';
causes.cost='已触档，预计不足以覆盖手续费';causes.noband='正价差不足以定档';
causes.circuit='单腿/预言机异常熔断冷却';causes.liqguard='逐仓强平距离保护';causes.holding_for_funding='临近正资费整点暂留收息';
let aging;
function drawShadow(s){
  const panel=el('shadowPanel'), rows=el('shadowRows');
  if(!s){panel.className='panel hide';put('shadowMeta','');put('shadowTiming','');put('shadowConsMtm','—');put('shadowConsCash','—');put('shadowRebate','—');put('shadowIdealMtm','—');put('shadowStats','');if(rows&&typeof rows.replaceChildren==='function')rows.replaceChildren();return}
  panel.className='panel';
  const c=s.conservative,id=s.ideal;
  put('shadowMeta','帧数 '+n(s.ticks)+' · 重启 '+n(s.restarts)+' · 距整点 '+(s.minsToSettle==null?'—':n(s.minsToSettle,1)+' 分钟'));
  put('shadowTiming',(s.algoVersion?'算法 '+s.algoVersion+' · ':'')+'保守 0.864bp/150ms vs 理想 0.8208bp/0ms'+(s.contextAt?' · 资金费更新 '+time(s.contextAt):' · 资金费待同步'));
  put('shadowConsMtm',n(c?.mtmWithRebateUsd,4));el('shadowConsMtm').className=c?.mtmWithRebateUsd>0?'pos':c?.mtmWithRebateUsd<0?'neg':'';
  put('shadowConsCash',n(c?.cashNetUsd,4));el('shadowConsCash').className=c?.cashNetUsd>0?'pos':c?.cashNetUsd<0?'neg':'';
  put('shadowRebate',n(c?.expectedRebateUsd,4));
  put('shadowIdealMtm',n(id?.mtmWithRebateUsd,4));el('shadowIdealMtm').className=id?.mtmWithRebateUsd>0?'pos':id?.mtmWithRebateUsd<0?'neg':'';
  put('shadowStats',c?'开仓 '+n(c.entries)+' · 自然平 '+n(c.naturalCloses)+' · 单腿中止 '+n(c.legAborts)+' · 在仓 '+n(c.openLayers)+' 层（'+n(c.inventoryUsd,1)+' USDC） · 资金费 '+n(c.fundingUsd,4)+' · 成交额 '+n(c.turnoverUsd,1)+' · 最大回撤 '+n(c.maxDrawdownWithRebateUsd,4):'');
  if(rows&&typeof rows.replaceChildren==='function'&&typeof rows.insertRow==='function'){
    rows.replaceChildren();
    for(const sym of s.symbols??[]){
      const tr=rows.insertRow();
      const bText=(sym.basisBp==null?'—':n(sym.basisBp,2))+' / '+(sym.fairBasisBp==null?'—':n(sym.fairBasisBp,2))+' / '+n(sym.sigmaBp,2);
      const cText=n(sym.carryBuyBph,2)+' bp/h · 垫 '+n(sym.settleCushionBp,2)+(sym.holdingForFunding?' · 收息':'');
      const pText=sym.layers?(sym.side==='sellXyz'?'空XYZ ':'多XYZ ')+sym.layers+'层 · '+n(sym.inventoryUsd,0):'空仓';
      const vals=[sym.symbol,bText,cText,pText,n(sym.entries)+' / '+n(sym.naturalCloses)+' / '+n(sym.legAborts),n(sym.cashNetUsd,4),n(sym.mtmWithRebateUsd,4)];
      vals.forEach((v,i)=>{
        const cell=tr.insertCell();cell.textContent=v;
        if(i===6)cell.className=sym.mtmWithRebateUsd>0?'pos':sym.mtmWithRebateUsd<0?'neg':'';
      });
    }
  }
}
function draw(data,since=performance.now()){
  clearTimeout(aging);
  const l=data?.live, msg=l&&causes[l.reason];
  put('clock',data?'采集 r'+data.version+'　北京时间 '+time(data.at):'连接中断，已隐藏旧数据');
  // ready 是上一次检查的原因字段。只有 watching 才同时具备可用报价与档位。
  const waiting=l?.state==='waiting'&&l.reason==='ready';
  const label=!l?'执行器未连接':waiting?(l.bands?'等待执行器有效报价':'等待执行器定档'):
    states[l.state]+(msg&&msg!==states[l.state]?' · '+msg:'');
  put('status',data?label:'连接中断');
  el('status').className=!l||['attention','halted'].includes(l.state)?'warn':
    l.state==='watching'&&l.reason==='ready'?'ok':'';
  const w=l?.rolling, isV2=w?.policy==='carry-v2', mode=w?(isV2?'Carry-v2 自适应':'动态分位'):'旧版固定加点';
  put('targets',l?mode+'　'+(l.side?(l.side==='sellXyz'?'空 XYZ / 多 IO':'多 XYZ / 空 IO')+' · 本轮锁定':'执行器估计')+'\\n开 '+bands(l.bands?.open)+' bp\\n平 '+bands(l.bands?.close)+' bp':'仓位和盈亏未知');
  const v2Extra=isV2?('　均值 '+(w.fairBasisBp==null?'—':n(w.fairBasisBp,2))+' bp　σ '+(w.sigmaBp==null?'—':n(w.sigmaBp,2))+' bp　套息 '+(w.carryBph==null?'—':n(w.carryBph,2))+' bp/h　资费垫 '+(w.settleCushionBp==null?'—':n(w.settleCushionBp,2))+' bp'+(w.minsToSettle==null?'':'（距整点 '+n(w.minsToSettle,1)+'m）')+(w.holdingForFunding?' · 收息暂留':'')+(w.prepMs?.p50!=null?'　准备延迟 p50 '+n(w.prepMs.p50,1)+' ms':'')):'';
  put('counts',w?'本次启动以来　触及开档 '+n(w.reached)+' 组　费用不足 '+n(w.cost)+'　报价复核未过 '+n(w.moved)+'　开仓发单 '+n(w.submitted)+' 组（非成交）'+(isV2?v2Extra:'　往返手续费预算 4 bp'):'');
  put('layers',l?.layers==null?'—':l.layers+' / '+(l.bands?.open.length??'—'));
  put('qty',l?.xyzQty==null?'—':n(l.xyzQty)+' / '+n(l.ioQty));
  put('cycles',n(l?.cycles));put('cash',n(l?.cashUsdc));el('cash').className=l?.cashUsdc>0?'pos':l?.cashUsdc<0?'neg':'';
  put('income',l?'手续费 '+n(l.feeUsdc)+'　资金费 '+n(l.fundingUsdc)+'　预计返还 '+n(l.expectedRebateUsdc,9)+'（自返 '+n(l.selfUsdc,9)+'，推荐 '+n(l.referralUsdc,9)+'）　实收未知':'');
  put('event',l?'核账 '+time(l.checkedAt)+'　最近委托 '+(l.lastAction?actions[l.lastAction]+' '+time(l.lastAt):'暂无'):'尚未取得独立执行器回报');
  drawShadow(data?.shadow);
  drawRows(data,since);
}
// 仅用采集端本次报价和档位试算，与上方执行器独立。费用比较与 coversFees 一致。
function feeEstimate(p,fresh){
  if(!fresh)return '暂无新鲜报价';
  if(!p.bands)return p.samples<30||p.observedAt-p.since<300000?'采集预热中':'未定档';
  if(!Number.isFinite(p.sellXyz)||!Number.isFinite(p.buyXyz))return '缺少双腿报价';
  const side=p.sellXyz>p.buyXyz?'sellXyz':'buyXyz';
  const level=p.bands.open.filter(x=>p[side]+1e-10>=x).length;
  if(!level)return '千美元深度未达首档';
  const hit=(side==='sellXyz'?'卖':'买')+' XYZ · 千美元深度达第 '+level+' 档';
  const top=p.top?.[side], target=p.bands.close[0];
  if(!Number.isFinite(top)||!Number.isFinite(target))return hit+' · 费用未知';
  // 四笔均按买入名义及相应卖出溢价计费。先比较原始精度，再格式化差额。
  const net=((top+target)*9999-40000)/10000;
  const amount=Math.abs(net)<0.001?'小于 0.001':'约 '+n(Math.abs(net),3);
  const result=net===0?'刚好抵费，无余量':(net>0?'抵费后余量':'费用缺口')+amount+' bp';
  return hit+' · 同向顶档 '+n(top,4)+' bp + 反向首平 '+n(target,2)+' bp · '+result;
}
function drawRows(data,since){
  const list=el('rows');list.replaceChildren();
  const elapsed=performance.now()-since;
  let expire=Infinity, estimate=data?'缺少 NVDA 报价':'等待采集连接';
  const l=data?.live,w=l?.rolling;
  if(w){
    const age=w.sourceAt==null?null:data.at-w.sourceAt+elapsed, fresh=age!==null&&age>=0&&age<2000;
    if(fresh)expire=Math.min(expire,2000-age);
    const q=fresh?'卖 XYZ '+spreadText(w.sellXyz)+' / 买 XYZ '+spreadText(w.buyXyz)+' bp':age===null?'等待双腿报价':'报价过期';
    const peak=w.peakSell==null||w.peakBuy==null?'':'　此前最高 '+spreadText(Math.max(w.peakSell,w.peakBuy))+' bp';
    const source=w.book==='l2'?'增量':w.book==='l2Book'?'快照':'待接入';
    const flat=!l.side&&l.layers===0&&l.xyzQty===0&&l.ioQty===0;
    const dev=w.policy==='carry-v2'?(Number.isFinite(w.fairBasisBp)?Math.abs((w.buyXyz-w.sellXyz)/2-w.fairBasisBp):null):Math.max(w.sellXyz,w.buyXyz);
    const gap=fresh&&flat&&l.bands&&dev!==null?l.bands.open[0]-dev:null;
    const delta=gap===null?'':gap<=1e-10?'　达到首档':'　距首档 '+(gap<0.01?'<0.01':gap.toFixed(2))+' bp';
    put('quotes',q+delta+'　'+source+' · '+n(w.samples)+' 组'+peak);
    if(!fresh&&l.state==='watching'&&l.reason==='ready'){
      el('status').className='';
      put('status','等待执行器有效报价');
    }
  }else put('quotes',l?'执行器仍按旧规则运行，下方动态档位仅供对照。':'');
  el('quotes').className=l&&!w?'old':'';
  const pairs=data?.pairs??[];
  let count=0;
  for(const p of pairs){
    // 源时间晚于服务器快照时，本帧始终无效，不能靠浏览器计时变为新鲜。
    const missing=p.sourceAt==null;
    const invalid=!missing&&(!Number.isSafeInteger(p.sourceAt)||p.sourceAt<=0||p.sourceAt>data.at);
    const age=missing||invalid?null:data.at-p.sourceAt+elapsed;
    const fresh=age!==null&&age>=0&&age<2000&&Number.isFinite(p.sellXyz)&&Number.isFinite(p.buyXyz);
    if(fresh){count++;expire=Math.min(expire,2000-age)}
    if(p.symbol==='NVDA')estimate=feeEstimate(p,fresh);
    const tr=list.insertRow();
    const ageText=invalid?'时间异常':missing?'缺失':fresh?Math.floor(age)+' ms':
      age>=2000?(age/1000).toFixed(1)+' 秒 · 过期':'报价不全';
    const values=[p.symbol,ageText,fresh?spreadText(p.sellXyz):'—',fresh?spreadText(p.buyXyz):'—',bands(p.bands?.open),bands(p.bands?.close),n(p.samples)];
    values.forEach((v,i)=>{
      const c=tr.insertCell();c.textContent=v;
      if(!fresh&&i===1)c.className='old';
      if(fresh&&((i===2&&p.sellXyz>0)||(i===3&&p.buyXyz>0)))c.className='pos';
    });
  }
  put('feeCheck',estimate);
  const empty=data?'暂无采集品种':'等待采集连接';
  put('freshness',!pairs.length?empty:'新鲜报价 '+count+' / '+pairs.length+(count?'':' · 已连接'));
  el('freshness').className=count?'':'old';
  if(!list.rows.length){const c=list.insertRow().insertCell();c.colSpan=7;c.textContent=empty}
  if(isFinite(expire))aging=setTimeout(()=>drawRows(data,since),Math.ceil(expire));
}
let timer,seq=0;
async function refresh(){
  const id=++seq, since=performance.now(); clearTimeout(timer); if(document.hidden){draw(null);return}
  try{
    const res=await fetch('/v1/monitor',{headers:{'X-XYZ-Lab':'1'},cache:'no-store',redirect:'error',signal:AbortSignal.timeout(2400)});
    if(!res.ok)throw Error();const data=await res.json();if(id===seq)draw(data,since);
  }catch{if(id===seq)draw(null)}
  if(id===seq)timer=setTimeout(refresh,1500);
}
document.addEventListener('visibilitychange',refresh);refresh();
</script></body></html>`.replaceAll('@nonce',nonce);
}

export type LadderProxyResult = { ok: true; status: number; body: string } | { ok: false };
export type LadderProxy = (path: string, timeoutMs: number, maxBytes: number) => Promise<LadderProxyResult>;

export function parseLadderEventsQuery(url: string): string | null {
  const m = LADDER_EVENTS_URL.exec(url);
  if (!m) return null;
  if (m[1] === undefined) return '/v1/events';
  let after: string | undefined, limit: number | undefined;
  for (const pair of m[1].split('&')) {
    const eq = pair.indexOf('=');
    if (eq <= 0 || pair.indexOf('=', eq + 1) !== -1) return null;
    const key = pair.slice(0, eq), val = pair.slice(eq + 1);
    if (key === 'after') {
      if (after !== undefined || !LADDER_AFTER.test(val)) return null;
      after = val;
    } else if (key === 'limit') {
      if (limit !== undefined || !/^[1-9]\d{0,2}$/.test(val)) return null;
      const n = Number(val);
      if (!Number.isSafeInteger(n) || n < 1 || n > 200) return null;
      limit = n;
    } else {
      return null;
    }
  }
  const qs: string[] = [];
  if (after !== undefined) qs.push('after=' + after);
  if (limit !== undefined) qs.push('limit=' + limit);
  return qs.length ? '/v1/events?' + qs.join('&') : '/v1/events';
}

export async function fetchLadderLoopback(path: string, timeoutMs: number, maxBytes: number, port = LADDER_PORT): Promise<LadderProxyResult> {
  try {
    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = get({ hostname: LOCAL, port, path, agent: false, maxHeaderSize: 4096,
        signal: AbortSignal.timeout(timeoutMs), headers: { 'X-XYZ-Lab': '1' } }, resolve);
      req.on('error', reject);
      req.on('upgrade', (_, socket) => { socket.destroy(); reject(Error('invalid')); });
    });
    const status = res.statusCode ?? 0;
    if (status === 403 || status === 404) { res.destroy(); return { ok: true, status, body: '' }; }
    if (status !== 200) { res.destroy(); return { ok: false }; }
    const ct = res.headers['content-type'];
    if (ct !== undefined && ct.split(';')[0].trim().toLowerCase() !== 'application/json') {
      res.destroy(); return { ok: false };
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of res) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buf.length;
      if (bytes > maxBytes) { res.destroy(); return { ok: false }; }
      chunks.push(buf);
    }
    if (!res.complete) return { ok: false };
    const body = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes));
    return { ok: true, status: 200, body };
  } catch { return { ok: false }; }
}

function sendLadderProxy(res: ServerResponse, promise: Promise<LadderProxyResult>, maxBytes: number, requireEvents: boolean) {
  void promise.then(result => {
    if (res.destroyed || res.headersSent) return;
    if (!result.ok) { res.writeHead(503).end(); return; }
    if (result.status === 403 || result.status === 404) { res.writeHead(404).end(); return; }
    if (result.status !== 200 || Buffer.byteLength(result.body) > maxBytes || hasHexPrefix(result.body)) {
      res.writeHead(503).end(); return;
    }
    let parsed: unknown;
    try { parsed = JSON.parse(result.body); } catch { res.writeHead(503).end(); return; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { res.writeHead(503).end(); return; }
    const obj = parsed as Record<string, unknown>;
    if (obj.schema !== 1 || (requireEvents && !Array.isArray(obj.events))) { res.writeHead(503).end(); return; }
    res.setHeader('Content-Type', 'application/json');
    res.end(result.body);
  }, () => {
    if (!res.destroyed && !res.headersSent) res.writeHead(503).end();
  });
}

// 只接受指定设备直接发来的请求，不信任转发头。没有配置时不开端口。
export function exportServer(dir: string, version: number, host: string, peer: string,
  reader = segmentReader(dir), metrics?: () => Record<string, unknown> | undefined,
  progress = progressState(dir, version, reader, metrics), localReady = () => false,
  ladderProxy: LadderProxy = fetchLadderLoopback) {
  if (!tailAddress(host) || !tailAddress(peer) || host === peer) throw Error('专网地址无效');
  return limitedServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (req.method === 'GET' && req.url === '/monitor' && req.socket.localAddress === host &&
      req.socket.remoteAddress === peer && req.headers.host === host + ':' + PORT && req.headers.origin === undefined) {
      const nonce = randomBytes(20).toString('base64');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Content-Security-Policy', "default-src 'none'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; script-src 'nonce-" + nonce + "'; style-src 'nonce-" + nonce + "'");
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.end(monitorPage(nonce)); return;
    }
    if (!authorized(req, host, peer, PORT)) { res.writeHead(403).end(); return; }
    if (req.method === 'POST' && (req.url === '/v1/result' || req.url === '/v1/research')) {
      void receiveProgress(req, res, progress); return;
    }
    if (req.method !== 'GET') { res.writeHead(403).end(); return; }
    try {
      if (!req.url || req.url.length > MAX_PATH) { res.writeHead(404).end(); return; }
      if (req.url === '/v1/progress' || req.url === '/v1/bands') {
        res.setHeader('X-XYZ-Local', localReady() ? '1' : '0');
        res.setHeader('X-XYZ-Generation', progress.generation);
        try { sendProgress(req, res, progress); } catch { res.writeHead(503).end(); }
      } else if (req.url === '/v1/shadow') {
        let body = JSON.stringify(progress.shadow.view(Date.now()));
        if (Buffer.byteLength(body) > VIEW_LIMIT) body = JSON.stringify(progress.shadow.compactView(Date.now()));
        if (Buffer.byteLength(body) > VIEW_LIMIT) { res.writeHead(503).end(); return; }
        res.setHeader('Content-Type', 'application/json');
        res.end(body);
      } else if (req.url === '/v1/monitor') {
        res.setHeader('Content-Type', 'application/json');
        void readExecution().catch(() => null).then(live => {
          if (!res.destroyed) {
            res.end(JSON.stringify({ version, ...progress.bands.view(Date.now()), live, shadow: progress.shadow.compactView(Date.now()) }));
          }
        });
      } else if (req.url === '/v1/ladder/metrics') {
        sendLadderProxy(res, ladderProxy('/v1/metrics', LADDER_METRICS_TIMEOUT_MS, LADDER_METRICS_MAX_BYTES), LADDER_METRICS_MAX_BYTES, false);
      } else if (req.url === '/v1/ladder/events' || req.url.startsWith('/v1/ladder/events?') || req.url.startsWith('/v1/ladder/events#')) {
        const upstream = parseLadderEventsQuery(req.url);
        if (!upstream) { res.writeHead(400).end(); return; }
        sendLadderProxy(res, ladderProxy(upstream, LADDER_EVENTS_TIMEOUT_MS, LADDER_EVENTS_MAX_BYTES), LADDER_EVENTS_MAX_BYTES, true);
      } else if (req.url === '/v1/timing') {
        res.setHeader('Content-Type', 'application/octet-stream');
        res.end(timingBox());
      } else if (req.url === '/v1/timing/fills') {
        const match = req.headers['x-xyz-match'];
        if (typeof match !== 'string' || !/^[a-f0-9]{64}$/.test(match)) { res.writeHead(403).end(); return; }
        reader.checkDirectory();
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(timingReply(dirname(dir), version, match)));
      } else if (req.url === '/v1/index') {
        const { spool, ...index } = reader.index();
        const telemetry = { spool, stream: metrics?.() ?? null };
        if (telemetry.stream?.comparison && (!validTelemetry({ ...telemetry }) || Buffer.byteLength(JSON.stringify(telemetry)) > 30 * 1024)) {
          const { comparison: _comparison, ...base } = telemetry.stream;
          telemetry.stream = base;
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ version, at: Date.now(), ...index, batch: BATCH, telemetry: validTelemetry(telemetry) ? telemetry : { spool } }));
      } else if (req.url.startsWith(BATCH_PATH)) {
        sendBatch(res, req.url, reader);
      } else if (req.url.startsWith('/v1/segments/')) {
        res.setHeader('Content-Type', 'application/octet-stream');
        res.end(reader.read(req.url.slice('/v1/segments/'.length)));
      } else res.writeHead(404).end();
    } catch { res.writeHead(404).end(); }
  });
}

export function startCapture(dir: string, version: number, onSampleSealed?: () => void) {
  const reference = process.env.XYZ_REFERENCE;
  const peer = process.env.XYZ_PEER;
  if (!reference || !/^0x[a-fA-F0-9]{40}$/.test(reference) || (peer && !tailAddress(peer))) throw Error('采集参数错误');
  const spool = openSpool(dir, version, onSampleSealed);
  let server: Server | undefined, local: Server | undefined;
  let latest: Record<string, unknown> | undefined;
  const progress = peer ? progressState(dir, version, spool.reader, () => latest) : undefined;
  function closeLocal() {
    const previous = local;
    local = undefined;
    previous?.closeAllConnections();
    previous?.close();
  }
  function shutdown() {
    const previous = server;
    server = undefined;
    previous?.closeAllConnections();
    previous?.close();
  }
  function refresh() {
    const host = localAddress();
    const bound = server?.address();
    if (server && (!host || (bound && typeof bound !== 'string' && bound.address !== host))) shutdown();
    if (!server && peer && host && host !== peer) {
      const next = exportServer(dir, version, host, peer, spool.reader, () => latest, progress, () => !!local?.listening);
      server = next;
      next.on('error', () => {
        if (server === next) shutdown();
        console.error('研究分片暂不可取回，采集继续');
      });
      next.listen(PORT, host);
    }
  }
  function serve() {
    if (progress && !local) {
      try {
        const next = progressServer(progress);
        local = next;
        next.on('error', () => {
          if (local === next) closeLocal();
          console.error('平台暂不可读迭代摘要，采集继续');
        });
        next.listen(PROGRESS_PORT, LOCAL);
      } catch { closeLocal(); }
    }
    try { refresh(); } catch {
      shutdown();
      console.error('暂时无法读取专网接口，采集继续');
    }
  }
  const ctxPoller = startContextPoller(EXPAND_SYMBOLS);
  let stop: () => void;
  try {
    stop = startStream(reference, row => {
      spool.write(row);
      progress?.bands.record(row);
      if (progress && (row.kind === 'gap' || row.kind === 'disconnect' || row.kind === 'connect')) {
        try {
          const sym = typeof row.symbol === 'string' ? row.symbol.split('|')[0].replace(/^xyz:/, '') : null;
          const reason = typeof row.reason === 'string' ? row.reason : String(row.kind);
          const at = typeof row.observedAt === 'number' ? row.observedAt : Date.now();
          progress.shadow.onGap(sym || null, reason, at);
        } catch { /* 影子异常不中断主采集 */ }
      }
    }, () => process.kill(process.pid, 'SIGTERM'),
      peer ? metrics => { latest = metrics; } : undefined, true, {
        symbols: EXPAND_SYMBOLS,
        sampleIntervalMs: 250,
        context: ctxPoller.map,
        onBook: progress ? tick => {
          try { progress.shadow.onTick(tick); } catch { /* 影子异常不中断主采集 */ }
        } : undefined,
      });
  } catch (err) { ctxPoller.stop(); spool.close(); throw err; }
  const timer = peer ? setInterval(serve, 30_000) : undefined;
  const shadowTimer = progress ? setInterval(() => progress.saveShadow(), 60_000).unref() : undefined;
  if (peer) serve();
  return () => {
    clearInterval(timer);
    clearInterval(shadowTimer);
    ctxPoller.stop();
    progress?.saveShadow();
    closeLocal();
    shutdown();
    try { stop(); } finally { spool.close(); }
  };
}
