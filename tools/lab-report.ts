// 本机按服务器封口的时间窗口回放。专网回传仅写展示摘要，不传文件、账户或委托。
import { randomInt } from 'node:crypto';
import { request } from 'node:http';
import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { LAB_SYMBOLS, PORT, tailAddress, type ResearchUpdate, type Round, type Stage, type Update } from '../src/reference-capture.ts';
import { MAX_RAW_BYTES, readSegment } from '../src/reference-spool.ts';
import { syncConfigured, type sync } from './lab-sync.ts';
import { windowReports } from './lab-window.ts';
import { channelUrl, manifest, MAX_VERSION } from './lab-update.ts';
import { labRounds } from './lab-rounds.ts';
import { labHost } from './lab-host.ts';

export async function publishedVersion() {
  const res = await fetch(channelUrl, { redirect: 'error', signal: AbortSignal.timeout(15_000) });
  if (!res.ok || !res.body) throw Error('无法核对签名通道');
  let body = '';
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for await (const block of res.body) {
    body += decoder.decode(block, { stream: true });
    if (body.length > 8192) throw Error('签名通道异常');
  }
  return manifest(JSON.parse(body + decoder.decode())).version;
}

// 与同步器一致，只直连指定设备。请求不携带本机代理、平台登录或更新凭据。
async function exchange(host: string, input?: Update | ResearchUpdate, research = false) {
  if (!tailAddress(host)) throw Error('专网主机无效');
  const body = input && Buffer.from(JSON.stringify(input));
  const headers = { 'X-XYZ-Lab': '1', ...(research && { 'X-XYZ-Research': '1' }),
    ...(body && { 'Content-Type': 'application/json', 'Content-Length': body.length }) };
  const path = body ? (research ? '/v1/research' : '/v1/result') : '/v1/progress';
  return new Promise<{ data: Buffer; localReady: boolean; generation: number }>((resolve, reject) => {
    const req = request({ host, port: PORT, agent: false, headers, signal: AbortSignal.timeout(research ? 2500 : 15_000),
      method: body ? 'POST' : 'GET', path }, res => {
      if (res.statusCode !== 200) { res.destroy(); reject(Error('迭代摘要请求失败')); return; }
      const blocks: Buffer[] = [];
      let bytes = 0;
      res.on('error', reject);
      res.on('data', (block: Buffer) => {
        bytes += block.length;
        if (bytes > 32 * 1024) { res.destroy(Error('迭代摘要超长')); return; }
        blocks.push(block);
      });
      res.on('end', () => res.complete ? resolve({ data: Buffer.concat(blocks),
        generation: Number(res.headers['x-xyz-generation']), localReady: res.headers['x-xyz-local'] === '1' })
        : reject(Error('摘要未收齐')));
    });
    req.on('error', reject);
    req.end(body);
  });
}

export function researchExchange(host: string, input?: ResearchUpdate) {
  return exchange(host, input, true);
}

export async function getProgress(host = labHost()) {
  const { data, localReady, generation } = await exchange(host);
  const view = JSON.parse(data.toString());
  const version = (n: number) => Number.isSafeInteger(n) && n >= 1 && n <= MAX_VERSION;
  if (!Number.isSafeInteger(generation) || generation < 1 || view.schema !== 1 || !version(view.version) || !Number.isSafeInteger(view.startedAt)
    || (view.iteration !== null && (!Number.isSafeInteger(view.iteration.revision) || !version(view.iteration.published)
      || !Array.isArray(view.iteration.rounds)))) {
    throw Error('不支持该摘要版本');
  }
  const last = view.iteration?.rounds.find((r: Round) => r.kind === 'replay');
  if (last && !Number.isSafeInteger(last.to)) throw Error('非法窗口');
  return { generation, localReady, version: Number(view.version), startedAt: Number(view.startedAt),
    revision: Number(view.iteration?.revision ?? 0), lastPublished: Number(view.iteration?.published ?? 0),
    lastTo: last ? Number(last.to) : null };
}

function evaluate(storage: string, from: number, to: number, version: number, calibration?: Parameters<typeof windowReports>[4]) {
  const { scan, reports } = windowReports(storage, [...LAB_SYMBOLS], from, to, calibration);
  if (!scan.rows || reports.some(r => r.versions.length !== 1 || r.versions[0] !== version)) throw Error('窗口为空或跨采集版本');
  const round: Round = { kind: 'replay', from, to, version, pairs: reports.map(report => {
    // 固定展示一组，不使用事后最优参数。0 次开仓不提供可比较的收益。
    const score = report.variants.find(v => v.mode === 'guarded' && v.slipBps === 3)!;
    const complete = score.entries > 0 && score.signals > 0 && report.samples > 0 && !report.gaps && !report.holes
      && !report.edges && score.netUsd !== null && score.maxDrawdownUsd !== null;
    return { symbol: report.symbol, samples: report.samples, gaps: report.gaps, signals: score.signals, entries: score.entries,
      netUsd: complete ? score.netUsd : null, drawdownUsd: complete ? score.maxDrawdownUsd : null };
  }) };
  return { round, calibrated: reports.find(r => r.symbol === 'NVDA')?.calibrated };
}

export function replayRound(storage: string, from: number, to: number, version: number): Round {
  return evaluate(storage, from, to, version).round;
}

export function channelCovers(remote: { version: number; lastPublished: number }, published: number) {
  return published >= Math.max(remote.version, remote.lastPublished);
}

// 仅启用指挥轮次的本机要求领到在途实验。未启用时独立 CLI 仍能使用。
export function reportGuard(dir = join(homedir(), '.cache/xyz-io-lab'), actor = process.env.CODEX_THREAD_ID ?? '') {
  function current() {
    const path = join(dir, 'rotation.json');
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isFile() || stat.nlink !== 1) throw Error('轮次配置异常');
    const state = labRounds(dir, actor, ['status']);
    if (actor !== state.owner || !state.running || state.pending) throw Error('非当班会话或没有在途实验');
    return state.generation + '/' + state.running;
  }
  const initial = current();
  return () => {
    if (current() !== initial) throw Error('实验已切换，停止回传');
  };
}

export async function publisher(host: string) {
  const verifyOwner = reportGuard();
  const [initial, published] = await Promise.all([getProgress(host), publishedVersion()]);
  const task = randomInt(1, 1e13);
  let revision = initial.revision;
  if (!channelCovers(initial, published)) throw Error('通道尚未刷新');
  async function send(stage: Stage, round: Round | null = null) {
    verifyOwner();
    await exchange(host, { generation: initial.generation, task, revision, published, stage, round });
    revision++;
  }
  return { initial, published, send };
}

export function reportWindow(initial: Awaited<ReturnType<typeof getProgress>>, result: Awaited<ReturnType<typeof sync>>) {
  const { latest, storage, version } = result;
  if (result.remaining || result.truncated || !latest || initial.version !== version) throw Error('同步未闭合或发生升级');
  const records = gunzipSync(readSegment(storage, latest), { maxOutputLength: MAX_RAW_BYTES }).toString().trimEnd();
  const last = JSON.parse(records.slice(records.lastIndexOf('\n') + 1));
  // 大小封口可能将同一毫秒分到下一片。等看到更晚时间再计入这一毫秒。
  const to = last.observedAt;
  const from = Math.max(initial.startedAt, initial.lastTo ?? 0);
  if (last.version !== version || !Number.isSafeInteger(to) || to > result.serverAt || to <= from) {
    throw Error('没有当前运行期的新完整窗口');
  }
  // 展示窗口至多一天。离线更久时保留时间缺口，不用这份摘要推进独立的收益验证游标。
  return { from: Math.max(from, to - 86_400_000), to };
}

async function run(host: string, bounds: string[]) {
  const { initial, published, send } = await publisher(host);
  await send('sync');
  try {
    const synced = await syncConfigured(host);
    const range = reportWindow(initial, synced);
    const [from, to] = bounds.length === 0 ? [range.from, range.to] : bounds.map(Number);
    if (bounds.length && (bounds.length !== 2 || from < range.from || to > range.to)) throw Error('时段不在本轮封口区间');
    await send('replay');
    const { round, calibrated } = evaluate(synced.storage, from, to, synced.version, synced.timing?.calibration);
    await send('review');
    const current = await getProgress(host);
    if (current.generation !== initial.generation || current.version !== initial.version || current.startedAt !== initial.startedAt || current.revision !== initial.revision + 3) {
      throw Error('运行期或迭代修订号变化');
    }
    await send('done', round);
    return { published, localReady: current.localReady, received: synced.received, reused: synced.reused, round,
      timing: synced.timing?.state, calibrated };
  } catch (error) {
    // 修订号有冲突时服务器拒绝覆盖新轮次。保留最后一组完整结果。
    await send('blocked').catch(() => {});
    throw error;
  }
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await run(labHost(process.argv[2]), process.argv.slice(3))));
  } catch {
    console.error('未完成展示回传，请核对原型版本、新分片、单日窗口和签名通道。收益游标不变。');
    process.exitCode = 1;
  }
}
