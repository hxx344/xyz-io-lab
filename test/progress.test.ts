import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { Readable, Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import type { Server } from 'node:http';
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { makeTempDir, removeTempDir } from './helpers/temp-dir.ts';
import { PORT, PROGRESS_PORT, LAB_SYMBOLS, exportServer, progressServer, progressState,
  type Round, type Update } from '../src/reference-capture.ts';
import { openSpool } from '../src/reference-spool.ts';
import { channelCovers, replayRound, reportWindow } from '../tools/lab-report.ts';

const host = '100.74.2.1', peer = '100.74.2.2', loopback = '127.0.0.1';
const updateFor = (generation: number): Update => ({ generation, task: 1234, revision: 0, published: 4, stage: 'sync', round: null });
const started = Date.now() - 300_000;

test('签名通道必须同时追上运行版和服务器最近接受的发布号', () => {
  assert.equal(channelCovers({ version: 4, lastPublished: 6 }, 5), false);
  assert.equal(channelCovers({ version: 6, lastPublished: 4 }, 5), false);
  assert.equal(channelCovers({ version: 4, lastPublished: 6 }, 6), true);
  assert.equal(channelCovers({ version: 4, lastPublished: 0 }, 5), true);
});

function fixture(t: TestContext) {
  const dir = makeTempDir('iteration-');
  const spool = openSpool(dir, 4);
  t.after(() => { try { spool.close(); } finally { removeTempDir(dir); } });
  let stats: Record<string, unknown> | undefined;
  const restart = () => progressState(dir, 4, spool.reader, () => stats);
  const local = restart();
  return { dir, spool, restart, local, setStats(v: Record<string, unknown>) { stats = v; },
    server: exportServer(dir, 4, host, peer, spool.reader, undefined, local, () => true),
    platform: progressServer(local) };
}

// 同一份真实处理器，模拟不同来源地址，避免打开正式端口。
async function call(server: Server, args: {
  local?: boolean; remote?: string; url?: string; post?: unknown; origin?: string; len?: number; hostHeader?: string; complete?: boolean;
} = {}) {
  const dest = args.local ? loopback : host, from = args.local ? loopback : peer;
  const body = args.post === undefined ? undefined : Buffer.from(JSON.stringify(args.post));
  const req = Object.assign(Readable.from(body ? [body] : []), {
    url: args.url ?? (body ? '/v1/result' : '/v1/progress'), method: body ? 'POST' : 'GET',
    complete: args.complete ?? true, aborted: false,
    headers: { host: args.hostHeader ?? dest + ':' + (args.local ? PROGRESS_PORT : PORT), 'x-xyz-lab': '1', origin: args.origin,
      'content-type': 'application/json', 'content-length': String(args.len ?? body?.length ?? 0) },
    socket: { localAddress: dest, remoteAddress: args.remote ?? from },
  });
  let status = 200;
  const chunks: Buffer[] = [];
  const res = Object.assign(new Writable({ write(chunk, _, done) { chunks.push(chunk); done(); } }), {
    setHeader() {}, writeHead(code: number) { status = code; return this; },
  });
  const done = finished(res);
  server.emit('request', req, res);
  await done;
  const raw = Buffer.concat(chunks).toString();
  return { status, raw, data: raw ? JSON.parse(raw) : null };
}

test('回环只输出七个标的摘要。拒绝原片、回传、非本机、Origin 和主机名替换', async t => {
  const from = Date.UTC(2026, 11, 12, 1) - 15_000;
  let now = from;
  t.mock.method(Date, 'now', () => now);
  const { server, platform, setStats, local } = fixture(t);
  const initial = updateFor(local.generation);
  const first = await call(platform, { local: true });
  assert.equal((await call(platform, { local: true, url: '/v1/timing' })).status, 403);
  assert.deepEqual(first.data, { schema: 1, version: 4, startedAt: from, segments: 0, bytes: 0,
    lastSealMs: null, stream: null, iteration: null });
  now += 15_000;
  const legs = Object.fromEntries(LAB_SYMBOLS.flatMap((s, i) => [['xyz:' + s, { messages: 4 + i, advances: 3, value: 'secret' }],
    ['io:' + s, { messages: 2, advances: 2 }]]));
  setStats({ from, to: now, elapsedMs: 15_000, cpuSystemUs: 50_000, cpuUserUs: 100_000, rssBytes: 1e8,
    legs: { ...legs, 'private.address': { messages: 1 } },
    pairs: Object.fromEntries(LAB_SYMBOLS.map((s, i) => ['xyz:' + s + '|entropy:' + s, { samples: 2, gaps: i ? {} : { stale: 11 } }])) });
  assert.equal(local.update(initial), 200);
  // 服务仍在运行 v4，允许上报已发布 v5，但回放必须来自当前运行版。
  const expected = JSON.parse(readFileSync(new URL('./fixtures/xyz-lab-v1.json', import.meta.url), 'utf8'));
  const [replay, speed] = expected.iteration.rounds;
  const put = async (post: Update) => (await call(server, { post })).status;
  assert.equal(await put({ ...initial, revision: 1, stage: 'done', round: speed }), 200);
  const done = { ...initial, revision: 2, published: 5, stage: 'done' } as const;
  assert.equal(await put({ ...done, round: { ...replay, version: 5 } }), 409);
  assert.equal(await put({ ...done, round: replay }), 200);
  assert.equal(await put({ ...initial, revision: 3 }), 409);
  const result = await call(platform, { local: true });
  assert.equal(result.status, 200);
  assert.deepEqual(result.data, expected);
  assert.deepEqual(result.data, (await call(server)).data);
  assert.doesNotMatch(result.raw, /secret|private|address|\.gz|\.json|100\.74/);
  for (const args of [{ url: '/v1/index' }, { url: '/v1/segments/a' }, { post: initial }, { remote: peer },
    { origin: 'http://example.test' }, { hostHeader: 'example.test:18744' }]) {
    assert.equal((await call(platform, { ...args, local: true })).status, 403);
  }
});

test('只接受指定设备的短完整回传，丢应答重发幂等，迟到和恶意字段不覆盖，重启保留', async t => {
  const { server, local, restart } = fixture(t);
  const initial = updateFor(local.generation);
  const put = async (post: unknown) => (await call(server, { post })).status;
  for (const options of [{ remote: '100.74.2.3' }, { origin: 'http://example.test' }, { hostHeader: 'localhost' }]) {
    assert.equal((await call(server, { ...options, post: initial })).status, 403);
  }
  assert.equal((await call(server, { post: initial, len: 4097 })).status, 413);
  assert.equal((await call(server, { post: initial, complete: false })).status, 400);
  assert.equal(await put({ ...initial, private: 42 }), 400);
  assert.equal(await put({ ...initial, stage: 'other' }), 400);
  assert.equal(await put(initial), 200);
  assert.equal(await put(initial), 200);
  assert.equal(await put({ ...initial, stage: 'blocked' }), 409);
  // 相同旧修订、刚读取到新修订的两个并发调用都不能抢写或误用已收到的回执。
  for (const revision of [0, 1]) assert.equal(await put({ ...initial, revision, task: 2222 }), 409);
  assert.equal(await put({ ...initial, revision: 1, task: 2222, stage: 'blocked' }), 409);
  const speed = { kind: 'performance', version: 3, from: started, to: started + 1000,
    samples: 7, beforeMs: 25, afterMs: 4 } as const;
  const completed = { ...initial, stage: 'done', revision: 1, round: speed };
  for (const round of [{ ...speed, extra: 'private' }, { ...speed, beforeMs: -2 }, { ...speed, from: 0 },
    { ...speed, to: Date.now() + 50_000 }, { ...speed, version: 5 }, false, 0, '', null]) {
    assert.equal(await put({ ...completed, round }), 400);
  }
  // 即使磁盘上的修订号一致，旧进程的写入也不能落在新进程上。
  const other = restart();
  assert.equal(other.update({ ...initial, revision: 1, stage: 'done', round: speed }), 409);
  assert.equal(await put(completed), 200);
  assert.equal(await put(completed), 200);
  assert.equal(await put(initial), 409);
  assert.equal(await put({ ...completed, revision: 2, round: { ...speed, to: started + 900 } }), 409);
  assert.equal(await put({ ...completed, revision: 2, published: 3 }), 409);
  assert.equal(local.view().iteration!.revision, 2);
  assert.deepEqual(restart().view().iteration, local.view().iteration);
  for (let i = 2; i < 15; i++) assert.equal(await put({ ...completed, revision: i, round: { ...speed, to: speed.to + i } }), 200);
  const recovered = restart(), restored = recovered.view();
  assert.equal(restored.iteration!.rounds.length, 8);
  assert.deepEqual(restored.iteration!.rounds.map(r => r.to - speed.to), [14, 13, 12, 11, 10, 9, 8, 7]);
  assert.deepEqual((await call(progressServer(recovered), { local: true })).data, restored);
});

test('展示回放使用当前运行期完整分片、固定参数和真实接收时间，缺口与无开仓不虚构收益', async t => {
  const { dir, spool, local, platform } = fixture(t);
  spool.write({ kind: 'connect', observedAt: started });
  const at = started + 500;
  spool.write({ kind: 'sample', observedAt: at, receivedAt: at, decisionAt: at, t: at, ratio: 1, symbol: 'xyz:MU|entropy:MU',
    aReceivedAt: at, bReceivedAt: at, aDepthAt: at - 10, bDepthAt: at - 10, aAt: at - 10, bAt: at - 10,
    aBid1k: 99, aAsk1k: 101, bBid1k: 100, bAsk1k: 102, aBid0: 99, aAsk0: 101, bBid0: 100, bAsk0: 102 });
  spool.write({ kind: 'gap', observedAt: at + 1000, symbol: 'xyz:MU|entropy:MU', reason: 'stale' });
  spool.close();
  const initial = updateFor(local.generation);
  const init = { generation: local.generation, startedAt: started, lastTo: started + 1, version: 4, lastPublished: 4, localReady: true, revision: 1 };
  const result = { latest: spool.reader.index().files.at(-1), storage: dir, version: 4,
    serverAt: Date.now(), remaining: 0, truncated: false } as Parameters<typeof reportWindow>[1];
  const { from, to } = reportWindow(init, result);
  assert.equal(from, started + 1);
  assert.equal(reportWindow({ ...init, startedAt: started - 120_000_000, lastTo: null }, result).from, to - 86_400_000);
  assert.equal(to, at + 1000);
  for (const extra of [{ remaining: 1 }, { truncated: true }, { latest: null }, { version: 5 }, { serverAt: started }]) {
    assert.throws(() => reportWindow(init, { ...result, ...extra }));
  }
  assert.throws(() => reportWindow({ ...init, lastTo: to }, result));
  assert.throws(() => replayRound(dir, from, to, 3));
  // 尚未封口的下一片从同一毫秒开始。保留末毫秒后，两个分片的断点均在下一窗口内。
  const next = openSpool(dir, 4);
  next.write({ kind: 'gap', observedAt: to, symbol: 'xyz:MU|entropy:MU', reason: 'depth' });
  next.write({ kind: 'disconnect', observedAt: to + 100 });
  next.close();
  const later = reportWindow({ ...init, lastTo: to }, { ...result, latest: next.reader.index().files.at(-1)! });
  assert.equal(later.from, to);
  const earlier = replayRound(dir, from, to, 4);
  assert.equal(earlier.kind, 'replay');
  assert.equal(earlier.pairs[4].gaps, 0);
  const follow = replayRound(dir, later.from, later.to, 4);
  assert.equal(follow.kind, 'replay');
  assert.equal(follow.pairs[4].gaps, 3); // 两个缺口和重启。
  const replay = replayRound(dir, from, later.to, 4);
  assert.equal(replay.kind, 'replay');
  assert.equal(replay.pairs[4].samples, 1);
  assert.equal(replay.pairs[4].gaps, 3);
  assert.ok(replay.pairs.every(p => !p.signals && p.netUsd === null && p.drawdownUsd === null));
  const done = (round: Round) => local.update({ ...initial, stage: 'done', round });
  const fake = (change: object): Round => ({ ...replay, pairs: replay.pairs.map((p, i) => i === 4 ? { ...p, ...change } : p) });
  for (const change of [{ netUsd: 0, drawdownUsd: 0 }, { netUsd: -1, drawdownUsd: 2, signals: 1, entries: 1 },
    { symbol: 'NVDA' }, { address: 'private' }, { entries: 1 }]) assert.throws(() => done(fake(change)));
  assert.equal(done(replay), 200);
  assert.deepEqual((await call(platform, { local: true })).data.iteration.rounds[0], replay);
  for (let i = 1; i <= 10; i++) assert.equal(local.update({ ...initial, revision: i, stage: 'done', round: {
    kind: 'performance', version: 4, from: started, to: started + i, samples: 1, beforeMs: 2, afterMs: 1,
  } }), 200);
  const restored = progressState(dir, 4, next.reader);
  assert.deepEqual(restored.view().iteration!.rounds.at(-1), replay);
  assert.equal(restored.update({ ...updateFor(restored.generation), revision: 11, stage: 'done',
    round: { ...replay, to: replay.to - 1 } }), 409);
});

test('展示记录异常时拒绝覆盖并保留原片，采集与索引仍独立工作', async t => {
  const { dir, spool, restart, local } = fixture(t);
  const file = join(dir, 'progress-v1.json');
  const speed = { kind: 'performance', version: 3, from: started, to: started + 1000, samples: 7, beforeMs: 25, afterMs: 4 };
  const broken = (rounds: unknown[]) => JSON.stringify({ revision: 3, at: Date.now(), stage: 'done', published: 4, rounds });
  const replay = { kind: 'replay', version: 4, from: started, to: started + 1000,
    pairs: LAB_SYMBOLS.map(symbol => ({ symbol, samples: 1, gaps: 0, signals: 0, entries: 0, netUsd: null, drawdownUsd: null })) };
  for (const bytes of [broken([replay, { ...replay, to: replay.to - 1 }]), broken([]), broken([speed, { ...speed, to: speed.to + 1 }]), 'damaged']) {
    writeFileSync(file, bytes);
    const state = restart();
    assert.equal(state.update(updateFor(state.generation)), 503);
    assert.throws(() => state.view());
    const source = exportServer(dir, 4, host, peer, spool.reader, undefined, state);
    assert.equal((await call(progressServer(state), { local: true })).status, 503);
    assert.equal((await call(source)).status, 503);
    assert.equal((await call(source, { url: '/v1/index' })).status, 200);
    assert.equal(readFileSync(file, 'utf8'), bytes);
  }
  assert.equal(local.update(updateFor(local.generation)), 503);
  spool.write({ kind: 'connect', observedAt: started });
  spool.close();
  assert.equal(spool.reader.index().spool.segments, 1);
  assert.equal(readFileSync(file, 'utf8'), 'damaged');
});
test('先前迭代的收件时间超前时不投影，服务器时钟追平后自动恢复', async t => {
  const { dir, restart } = fixture(t);
  const at = Date.now() + 60_000;
  writeFileSync(join(dir, 'progress-v1.json'), JSON.stringify({ revision: 3, at, stage: 'review', published: 4, rounds: [] }));
  const state = restart();
  const server = progressServer(state);
  assert.equal((await call(server, { local: true })).status, 503);
  t.mock.method(Date, 'now', () => at);
  assert.equal((await call(server, { local: true })).status, 200);
  assert.equal(state.view().iteration!.at, at);
});
