// 只在本机记账。心跳由各自的 Codex 会话在应用中操作和核实，工具不修改应用配置。
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { syncLock } from './lab-archive.ts';
import { LAB_SYMBOLS, type Study } from '../src/reference-capture.ts';

type Owner = { owner: string; automationId: string };
type Pending = { ticket: string; successor?: string; automationId?: string };
export type Rotation = Owner & {
  generation: number; limit: number; completed: number; lastTo: number; ids: string[];
  running: string | null; pending: Pending | null; retired: Owner[];
};

const lockName = createHash('sha256').update('xyz-io-lab/rotation').digest('hex');
const uuid = (s: unknown): s is string => typeof s === 'string'
  && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(s);
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;

function validate(s: Rotation) {
  const p = s.pending;
  if (!Array.isArray(s.retired)) throw Error('缺少交接历史');
  const owners = new Set<string>(), tasks = new Set<string>();
  for (const { owner, automationId } of [...s.retired, s]) {
    if (!uuid(owner) || !uuid(automationId) || owners.has(owner) || tasks.has(automationId)) throw Error('会话或心跳已使用');
    owners.add(owner);
    tasks.add(automationId);
  }
  if (!positive(s.generation) || s.generation !== s.retired.length || !positive(s.lastTo) || s.lastTo >= 1e13
    || !positive(s.limit) || !Array.isArray(s.ids) || s.ids.length !== s.completed || s.completed > s.limit
    || s.ids.some(id => !id || typeof id !== 'string') || new Set(s.ids).size !== s.completed
    || (s.running !== null && !uuid(s.running)) || (p !== null) !== (s.completed === s.limit)
    || (p !== null && (s.running || !uuid(p.ticket) || (p.successor !== undefined && (!uuid(p.successor) || owners.has(p.successor)))
      || (p.automationId !== undefined && (!p.successor || !uuid(p.automationId) || tasks.has(p.automationId)))))) {
    throw Error('轮次记录异常，保留原文件');
  }
}

function ledger(dir: string) {
  const raw = readFileSync(join(dir, 'experiments.jsonl'), 'utf8');
  const lines = raw.split('\n');
  if (raw && !raw.endsWith('\n')) throw Error('experiments.jsonl 第 ' + lines.length + ' 行未换行，请先备份并核实尾行');
  return lines.flatMap((line, i) => {
    if (!line.trim()) return [];
    try {
      const row = JSON.parse(line);
      if (row && typeof row === 'object' && !Array.isArray(row)) return [row];
    } catch { /* 保留原件，报告行号 */ }
    throw Error('experiments.jsonl 第 ' + (i + 1) + ' 行损坏，请先备份并按对应明细修复');
  });
}

function completedRow(rows: ReturnType<typeof ledger>, run: string | null, owner: string, generation: number, earliest: number) {
  const matching = rows.filter(row => row.run === run);
  const row = matching[0];
  if (!uuid(run) || matching.length !== 1 || row.owner !== owner || row.generation !== generation || row.source !== 'server'
    || row.status !== 'done' || !positive(row.version) || !positive(row.samples) || typeof row.conclusion !== 'string'
    || !row.conclusion.trim() || !positive(row.from) || !positive(row.to) || row.from < earliest
    || row.to <= row.from || row.to - row.from > 86_400_000 || typeof row.id !== 'string'
    || !/^[a-zA-Z0-9_-]{1,120}$/.test(row.id) || row.file !== row.id + '.json'
    || rows.some(other => other !== row && (other.id === row.id || other.file === row.file))) {
    throw Error('未找到唯一有效的新窗口完成记录');
  }
  return row;
}

function detail(dir: string, row: ReturnType<typeof completedRow>) {
  const path = join(dir, row.file);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8 * 1024 * 1024) throw Error('实验明细文件异常');
  const details = JSON.parse(readFileSync(path, 'utf8'));
  const receipt = details?.progress?.readback;
  const sealed = details?.scan?.latestSealedAt;
  const pairs = details?.replay?.display?.pairs;
  // 以服务器实际回读的完成态和封口时间为准。客户端时间只用于拒绝未来值。
  const keys = ['id', 'file', 'owner', 'generation', 'source', 'status', 'run', 'from', 'to', 'version', 'samples', 'conclusion'];
  if (!details || keys.some(k => details[k] !== row[k]) || receipt?.stage !== 'done' || receipt.pairsIdentical !== true
    || receipt.version !== row.version || receipt.from !== row.from || receipt.to !== row.to
    || !positive(receipt.at) || !positive(sealed) || row.to > sealed || sealed > receipt.at || receipt.at > Date.now()
    || !Array.isArray(pairs) || pairs.length !== LAB_SYMBOLS.length
    || LAB_SYMBOLS.some((symbol, i) => pairs[i]?.symbol !== symbol || !Number.isSafeInteger(pairs[i].samples) || pairs[i].samples < 0)
    || pairs.reduce((total, p) => total + p.samples, 0) !== row.samples) {
    throw Error('实验明细与完成记录不符');
  }
  return details.display as unknown;
}

// 迁移前的早期行没有 run 和 status。只接受交接前从该任已记账编号保存的索引，不补写旧行。
function previousStudies(dir: string, rows: ReturnType<typeof ledger>, owner: string, generation: number, limit: number) {
  const completed = rows.filter(row => row.owner === owner && row.generation === generation && row.source === 'server'
    && row.status === 'done' && uuid(row.run));
  if (completed.length === limit) return { records: completed.sort((a, b) => a.from - b.from), indexed: false };
  const path = join(dir, 'display-baseline.json');
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (completed.length > limit || !info?.isFile() || info.nlink !== 1 || info.size > 256 * 1024) throw Error('前任轮次不完整');
  const index = JSON.parse(readFileSync(path, 'utf8'));
  const ids = index?.ids;
  if (index?.generation !== generation || index.limit !== limit || Object.keys(index).length !== 3
    || !Array.isArray(ids) || ids.length !== limit || new Set(ids).size !== limit
    || ids.some(id => typeof id !== 'string' || !id) || completed.some(row => !ids.includes(row.id))) {
    throw Error('前任索引与账本不符');
  }
  const records = ids.map(id => {
    const matches = rows.filter(row => row.id === id);
    const row = matches[0];
    if (matches.length !== 1 || row.owner !== owner || row.generation !== generation || row.source !== 'server'
      || (row.status !== undefined && row.status !== 'done') || (row.run !== undefined && !uuid(row.run))
      || !positive(row.from) || !positive(row.to) || row.to <= row.from || row.to - row.from > 86_400_000) {
      throw Error('前任索引与窗口不符');
    }
    return row;
  });
  return { records, indexed: true };
}

// 当前任只认已记账的编号。第 0 任未采用这一计数规则，不能据此补齐历史。
export function recentStudies(dir: string, s: Rotation) {
  const rows = ledger(dir);
  const result: (Omit<Study, 'topic' | 'finding' | 'next'> & { id: string; display: unknown })[] = [];
  let upper = s.lastTo;
  for (let generation = s.generation; generation > 0 && result.length < 6; generation--) {
    const current = generation === s.generation;
    const owner = current ? s.owner : s.retired[generation].owner;
    const { records, indexed } = current ? { records: s.ids.map(id => rows.find(row => row.id === id)), indexed: false }
      : previousStudies(dir, rows, owner, generation, s.limit);
    for (let i = records.length - 1; i >= 0; i--) {
      const row = indexed && result.length >= 6 ? records[i] : completedRow(rows, records[i]?.run, owner, generation, 0);
      if (row.to > upper || (!result.length && row.to !== s.lastTo)) throw Error('账本与窗口不符');
      upper = row.from;
      if (result.length < 6) {
        result.push({ generation, round: i + 1, id: row.id as string, version: row.version as number,
          from: row.from as number, to: row.to as number, samples: row.samples as number, display: detail(dir, row) });
      }
    }
  }
  return result;
}

function credit(dir: string, s: Rotation) {
  // 每轮只认领一条已有明细的完成记录。重试不能重新使用实验编号、明细文件或时间窗口。
  const row = completedRow(ledger(dir), s.running, s.owner, s.generation, s.lastTo);
  detail(dir, row);
  s.ids.push(row.id);
  s.lastTo = row.to;
  s.completed++;
  s.running = null;
  if (s.completed === s.limit) s.pending = { ticket: randomUUID() };
}

function change(dir: string, s: Rotation, actor: string, [op, token, id]: string[]) {
  const owner = actor === s.owner;
  if (op === 'begin') {
    if (!owner || token !== s.automationId || s.pending || s.running) throw Error('未接任、正在交接或已有在途实验');
    ledger(dir); // 中断的尾行须先恢复，不能在残行后继续追加。
    s.running = randomUUID();
  } else if (op === 'finish' || op === 'abort') {
    if (!owner || !s.running || s.running !== token) throw Error('没有对应的在途实验');
    if (op === 'finish') credit(dir, s);
    else s.running = null;
  } else {
    const p = s.pending;
    if (!p || token !== p.ticket) throw Error('交接轮次不符');
    if (op === 'bind' && owner && uuid(id) && id !== actor && (!p.successor || p.successor === id)) {
      p.successor = id;
    } else if (op === 'stage' && actor === p.successor && uuid(id) && id !== s.automationId
      && (!p.automationId || p.automationId === id)) {
      p.automationId = id;
    } else if (op === 'accept' && actor === p.successor && p.automationId && id === p.automationId) {
      s.retired.push({ owner: s.owner, automationId: s.automationId });
      s.owner = actor;
      s.automationId = id;
      s.generation++;
      s.completed = 0;
      s.ids = [];
      s.pending = null;
    } else if (op === 'reset' && owner) {
      // 仅当前任核实交接失败且候选未启用时使用。迟到的接班操作不能复用旧票。
      s.pending = { ticket: randomUUID() };
    } else throw Error('交接操作、会话或任务不符');
  }
}

export function withRotation<T>(dir: string, read: (state: Rotation) => T) {
  const lock = syncLock(dir, lockName);
  try {
    const state: Rotation = JSON.parse(readFileSync(join(dir, 'rotation.json'), 'utf8'));
    validate(state);
    return read(state);
  } finally { lock.close(); }
}

export function labRounds(dir: string, actor: string, args: string[]) {
  return withRotation(dir, state => {
    if (args[0] !== 'status') {
      const path = join(dir, 'rotation.json');
      change(dir, state, actor, args);
      validate(state);
      const tmp = path + '.' + randomUUID() + '.tmp';
      writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { flag: 'wx', flush: true, mode: 0o600 });
      renameSync(tmp, path);
    }
    return state;
  });
}

if (import.meta.main) {
  const dir = join(homedir(), '.cache', 'xyz-io-lab'), actor = process.env.CODEX_THREAD_ID ?? '';
  const args = process.argv.slice(2);
  const after = labRounds(dir, actor, args);
  console.log(JSON.stringify(after));
  if (['begin', 'finish', 'abort', 'accept'].includes(args[0])) {
    // 先完成本地记账。展示网络和专网配置均不参与记账，也不延长轮次锁。
    void import('./lab-research.ts').then(({ publishResearch }) =>
      publishResearch(dir, actor, { after, focus: args[0] === 'begin' ? args[2] : undefined }))
      .catch(() => console.error('本地轮次已保存，研究进度未同步。'));
  }
}
