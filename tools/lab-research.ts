// 仅镜像已完成的研究和明确撰写的展示短句。此入口不记账、不发布回放、不访问交易文件。
import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { displayText, validateResearch, type Research, type ResearchUpdate, type Trial } from '../src/reference-capture.ts';
import { syncLock } from './lab-archive.ts';
import { labHost } from './lab-host.ts';
import { researchExchange } from './lab-report.ts';
import { recentStudies, withRotation, type Rotation } from './lab-rounds.ts';

type Transport = (input?: ResearchUpdate) => Promise<{ data: Buffer; generation: number }>;
type Options = { after?: Rotation; focus?: string };

// 仅串行展示请求。轮次变更和焦点落盘不等待网络，覆盖三次 2.5 秒请求与两次有界时钟等待。
const maxClockWait = 1000;
const publication = createHash('sha256').update('xyz-io-lab/research-publication').digest('hex');
async function publicationLock(dir: string) {
  const deadline = performance.now() + 8500 + 2 * maxClockWait;
  let wait = 25;
  for (;;) {
    try { return syncLock(dir, publication); }
    catch (error) {
      const left = deadline - performance.now();
      if (left <= 0) throw error;
      await delay(Math.min(wait, left));
      wait = Math.min(wait * 2, 200);
    }
  }
}

function localFile(dir: string, name: string, max: number) {
  const path = join(dir, name);
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isFile() || info.nlink !== 1 || info.size > max) throw Error('展示文件异常');
  const value = JSON.parse(readFileSync(path, 'utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('展示文件格式错误');
  return value;
}

// 在轮次锁内保存当前 run 的焦点。每次编辑单独编号，旧请求即使晚取到服务器状态也不能覆盖它。
function focusFor(dir: string, state: Rotation, options: Options = {}) {
  const { running } = state;
  if (options.focus !== undefined && (!running || !displayText(options.focus, 48))) throw Error('没有在途轮次或短句无效');
  if (!running) return null;
  const name = 'display-focus.json';
  const cached = localFile(dir, name, 2048);
  const current = cached?.run === running ? cached : null;
  // begin 的通知可能晚于同一 run 的第一次手工更新。
  if (options.focus === undefined || (options.after && current)) return current;
  const next = { run: running, revision: randomUUID(), focus: options.focus };
  const path = join(dir, name), tmp = path + '.' + next.revision + '.tmp';
  writeFileSync(tmp, JSON.stringify(next), { flag: 'wx', mode: 0o600, flush: true });
  renameSync(tmp, path);
  return next;
}

function studies(dir: string, state: Rotation) {
  const notes = localFile(dir, 'display-notes.json', 1024 * 1024) ?? {};
  return recentStudies(dir, state).map(({ id, display, generation, round, version, from, to, samples }) => {
    const source = display ?? (Object.hasOwn(notes, id) ? notes[id] : null);
    if (source != null && (typeof source !== 'object' || Array.isArray(source))) throw Error('展示短句无效');
    return { generation, round, version, from, to, samples,
      topic: source?.topic ?? null, finding: source?.finding ?? null, next: source?.next ?? null };
  });
}

function trialFile(dir: string): Trial | null {
  const value = localFile(dir, 'display-trial.json', 1024);
  if (!value) return null;
  if (Object.keys(value).length !== 2 || !Object.hasOwn(value, 'at') || !Object.hasOwn(value, 'state')) {
    throw Error('测时声明字段无效');
  }
  return { at: value.at, state: value.state };
}

async function readRemote(send: Transport) {
  const { data, generation } = await send();
  const view = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
  const positive = (n: number) => Number.isSafeInteger(n) && n > 0 && n < 1e13;
  if (!positive(generation) || view.schema !== 1 || !positive(view.version) || !Object.hasOwn(view, 'research')
    || (view.iteration !== null && (!positive(view.iteration?.revision) || !positive(view.iteration?.published)))) {
    throw Error('不支持该研究摘要');
  }
  const revision = Number(view.iteration?.revision ?? 0);
  const maxVersion = Math.max(view.version, view.iteration?.published ?? 0);
  const research: Research | null = view.research;
  if (research !== null) {
    // 专网回读可能早于本机时钟追上收件时间。只等待已有响应，绝不重发或放宽时间校验。
    if (positive(research.at)) {
      const ahead = research.at - Date.now();
      if (ahead > 0 && ahead <= maxClockWait) await delay(ahead + 1);
    }
    validateResearch(research, Date.now(), maxVersion);
  }
  return { generation, revision, maxVersion, research };
}

export async function publishResearch(dir: string, actor: string, options: Options = {}, transport?: Transport) {
  const { state, focus } = withRotation(dir, state => {
    if ((state.running && actor !== state.owner) || (options.after && !isDeepStrictEqual(state, options.after))) {
      throw Error('在途轮次归属或进度已变化');
    }
    return { state, focus: focusFor(dir, state, options) };
  });
  // 配置缺失或服务器离线时，焦点已保存在本机，可在本轮内用 sync 重试。
  const send = transport ?? researchExchange.bind(null, labHost());
  const verify = () => withRotation(dir, latest => {
    if (!isDeepStrictEqual(latest, state) || !isDeepStrictEqual(focusFor(dir, latest), focus)) {
      throw Error('本机进度已变化，停止回传');
    }
  });
  const lock = await publicationLock(dir);
  try {
    verify();
    await mirror(dir, state, focus?.focus ?? null, send, verify);
  } finally { lock.close(); }
}

async function mirror(dir: string, state: Rotation, focus: string | null, send: Transport, verify: () => void) {
  const { generation, revision, maxVersion, research } = await readRemote(send);
  const board: ResearchUpdate['board'] = {
    schema: 1, generation: state.generation, completed: state.completed, limit: state.limit,
    phase: state.running ? 'running' : state.pending ? 'handover' : 'idle',
    focus, rows: studies(dir, state), trial: trialFile(dir),
  };
  const now = Date.now();
  validateResearch({ ...board, at: now }, now, maxVersion);
  const prior = research?.trial;
  if (prior && (!board.trial || board.trial.at < prior.at)) board.trial = { at: prior.at, state: prior.state };
  if (prior && board.trial?.at === prior.at && prior.state !== board.trial.state) throw Error('同一时刻的测时声明冲突');

  verify();
  const previous = research?.at ?? 0;
  if (isDeepStrictEqual(research, { ...board, at: previous })) return;
  await send({ generation, revision, previous, board });
  const confirmed = await readRemote(send);
  verify();
  if (confirmed.generation !== generation || confirmed.revision !== revision || !confirmed.research || confirmed.research.at <= previous
    || !isDeepStrictEqual(confirmed.research, { ...board, at: confirmed.research.at })) {
    throw Error('研究进度回读不符');
  }
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    if (!(args[0] === 'sync' && args.length === 1 || args[0] === 'focus' && args.length === 2)) {
      throw Error('请使用 sync 或 focus');
    }
    await publishResearch(join(homedir(), '.cache', 'xyz-io-lab'), process.env.CODEX_THREAD_ID ?? '', { focus: args[1] });
    console.log('研究进度已同步。');
  } catch {
    console.error('研究进度未同步，请核对在途归属、展示短句与服务端状态。');
    process.exitCode = 1;
  }
}
