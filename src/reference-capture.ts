import { randomBytes, randomInt } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { pipeline } from 'node:stream';
import { setImmediate as yieldToStream } from 'node:timers/promises';
import { SEGMENT, openSpool, segmentReader } from './reference-spool.ts';
import { startStream } from './reference-stream.ts';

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

function readIteration(path: string): Iteration | null {
  const before = lstatSync(path, { throwIfNoEntry: false });
  if (!before) return null;
  if (!before.isFile() || before.nlink !== 1 || before.size > VIEW_LIMIT) throw Error('摘要文件无效');
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== before.size || stat.dev !== before.dev || stat.ino !== before.ino) throw Error('摘要文件已变更');
    const data = Buffer.alloc(stat.size);
    if (readSync(fd, data) !== data.length) throw Error('读取摘要失败');
    const it: Iteration = JSON.parse(data.toString());
    fields(it, 'at published revision rounds stage');
    if (!positive(it.revision) || !positive(it.at) || !positive(it.published) || !stages.includes(it.stage)
      || !Array.isArray(it.rounds) || it.rounds.length > 8) throw Error('摘要无效');
    if (it.stage === 'done' && !it.rounds.length) throw Error('缺少迭代结果');
    for (const [i, r] of it.rounds.entries()) {
      validateRound(r, it.at, it.published);
      if (it.rounds.slice(0, i).some(newer => newer.kind === r.kind &&
        (newer.to < r.to || (newer.to === r.to && newer.from === r.from) || (r.kind === 'replay' && newer.from < r.to)))) throw Error('历史窗口无效');
    }
    return it;
  } finally { closeSync(fd); }
}

function recent(rounds: Round[], round: Round) {
  const list = [round, ...rounds.filter(r => r.kind !== round.kind || r.from !== round.from || r.to !== round.to)];
  // 两类各留最新一条，不能因另一类的密集更新而丢掉回放窗口的截止时间。
  if (list.length > 8) list.splice(list[8].kind !== round.kind && list.slice(0, 8).every(r => r.kind === round.kind) ? 7 : 8, 1);
  return list;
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
      accepted = receipt;
      active = stage === 'done' || stage === 'blocked' ? null : { task, until: performance.now() + 600_000 };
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
  return {
    generation: store.generation, update: store.update,
    view() {
      const { spool } = reader.index();
      return { schema: 1 as const, version, startedAt, segments: spool.segments, bytes: spool.compressedBytes,
        lastSealMs: spool.lastSealMs, stream: publicStream(metrics?.()), iteration: store.read() };
    },
  };
}
type Progress = ReturnType<typeof progressState>;

function sendProgress(res: ServerResponse, progress: Progress) {
  const body = JSON.stringify(progress.view());
  if (Buffer.byteLength(body) > VIEW_LIMIT) throw Error('摘要超长');
  res.setHeader('Content-Type', 'application/json');
  res.end(body);
}

async function receiveProgress(req: IncomingMessage, res: ServerResponse, progress: Progress) {
  try {
    const length = Number(req.headers['content-length']);
    if (req.headers['content-type'] !== 'application/json' || req.headers['transfer-encoding'] !== undefined
      || !positive(length) || length > POST_LIMIT) { res.writeHead(413).end(); return; }
    const blocks: Buffer[] = [];
    let received = 0;
    for await (const chunk of req) {
      received += chunk.length;
      if (received > length) throw Error('超长');
      blocks.push(chunk);
    }
    if (received !== length || !req.complete || req.aborted) throw Error('未收齐');
    const input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(blocks)));
    res.writeHead(progress.update(input)).end();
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
    try { sendProgress(res, progress); } catch { res.writeHead(503).end(); }
  });
}

// 只透传 root 写出的限定长度密文。目录和文件均是固定路径，原型没有解密、签名或写入权限。
export function timingBox(dir = '/run/xyz-io-timing', owner = 0) {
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
    return bytes;
  } finally { closeSync(fd); }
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
    if (req.method === 'POST' && req.url === '/v1/result') { void receiveProgress(req, res, progress); return; }
    if (req.method !== 'GET') { res.writeHead(403).end(); return; }
    try {
      if (!req.url || req.url.length > MAX_PATH) { res.writeHead(404).end(); return; }
      if (req.url === '/v1/progress') {
        res.setHeader('X-XYZ-Local', localReady() ? '1' : '0');
        res.setHeader('X-XYZ-Generation', progress.generation);
        try { sendProgress(res, progress); } catch { res.writeHead(503).end(); }
      } else if (req.url === '/v1/timing') {
        res.setHeader('Content-Type', 'application/octet-stream');
        res.end(timingBox());
      } else if (req.url === '/v1/index') {
        const { spool, ...index } = reader.index();
        const telemetry = { spool, stream: metrics?.() ?? null };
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
      peer ? metrics => { latest = metrics; } : undefined);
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
