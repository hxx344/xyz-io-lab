import { createHash, randomBytes, randomInt } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { pipeline } from 'node:stream';
import { setImmediate as yieldToStream } from 'node:timers/promises';
import { SEGMENT, openSpool, segmentReader } from './reference-spool.ts';
import { startStream } from './reference-stream.ts';
import { readTimingFills, timingFills, timingMatch, type TimingRow } from './reference-observe.ts';
import type { InfoRequest } from './reference-history.ts';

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

// 与采集进程同寿命。重绑专网端口时仍使用同一个修订号和同一份内存快照。
export function progressState(dir: string, version: number, reader: Reader, metrics?: () => Record<string, unknown> | undefined) {
  const startedAt = Date.now(), store = storeProgress(dir, reader, version);
  const research = storeResearch(dir, reader, version, store);
  return {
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
  const body = JSON.stringify(progress.view(req.headers['x-xyz-research'] === '1'));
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
  server.maxConnections = 4;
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
    if (!authorized(req, LOCAL, LOCAL, PROGRESS_PORT) || req.method !== 'GET' || req.url !== '/v1/progress') {
      res.writeHead(403).end(); return;
    }
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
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

// 只接受指定设备直接发来的请求，不信任转发头。没有配置时不开端口。
export function exportServer(dir: string, version: number, host: string, peer: string,
  reader = segmentReader(dir), metrics?: () => Record<string, unknown> | undefined,
  progress = progressState(dir, version, reader, metrics), localReady = () => false) {
  if (!tailAddress(host) || !tailAddress(peer) || host === peer) throw Error('专网地址无效');
  return limitedServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (!authorized(req, host, peer, PORT)) { res.writeHead(403).end(); return; }
    if (req.method === 'POST' && (req.url === '/v1/result' || req.url === '/v1/research')) {
      void receiveProgress(req, res, progress); return;
    }
    if (req.method !== 'GET') { res.writeHead(403).end(); return; }
    try {
      if (!req.url || req.url.length > MAX_PATH) { res.writeHead(404).end(); return; }
      if (req.url === '/v1/progress') {
        res.setHeader('X-XYZ-Local', localReady() ? '1' : '0');
        res.setHeader('X-XYZ-Generation', progress.generation);
        try { sendProgress(req, res, progress); } catch { res.writeHead(503).end(); }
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
        if (telemetry.stream?.comparison && !validTelemetry({ ...telemetry })) {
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
  let stop: () => void;
  try {
    stop = startStream(reference, row => spool.write(row), () => process.kill(process.pid, 'SIGTERM'),
      peer ? metrics => { latest = metrics; } : undefined, true);
  } catch (err) { spool.close(); throw err; }
  const timer = peer ? setInterval(serve, 30_000) : undefined;
  if (peer) serve();
  return () => {
    clearInterval(timer);
    closeLocal();
    shutdown();
    try { stop(); } finally { spool.close(); }
  };
}
