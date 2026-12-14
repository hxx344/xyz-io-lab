import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { linkSync, readFileSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempDir } from './helpers/temp-dir.ts';
import {
  captureSnapshot, parseSyncArgs, runWatchLoop, syncLadderEvents, syncSnapshotsOnly,
  type OptionalReader, type OptionalResponse,
} from '../tools/lab-sync.ts';
import { listSegments } from '../src/reference-spool.ts';
import { hotBytes } from '../tools/lab-archive.ts';

const host = '100.76.2.1';
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const jsonOk = (value: unknown): OptionalResponse => ({ ok: true, status: 200, body: Buffer.from(JSON.stringify(value)) });
const makeEvent = (bootId: string, seq: number, type = 'fill', ts = 1_765_700_000_000 + seq * 1000) => ({
  schema: 1 as const, bootId, seq, ts, type, symbol: 'NVDA', side: 'buyXyz',
});
const readJsonl = (file: string) => readFileSync(file, 'utf8').trimEnd().split('\n').filter(Boolean).map(l => JSON.parse(l));

test('syncLadderEvents 支持多页拉取、重启 bootId 切换、游标持久化且不影响分片列举', async t => {
  const storage = makeTempDir('lab-events-pages-', t);
  const boot1 = 'a1b2c3d4e5f6', boot2 = '112233445566';
  const requested: string[] = [];

  const reader: OptionalReader = async (_host, path, maxBytes) => {
    assert.equal(maxBytes, 262_144);
    requested.push(path);
    if (path === '/v1/ladder/events?limit=200') {
      return jsonOk({
        schema: 1, at: 1_765_700_010_000, bootId: boot1, headSeq: 3,
        cursor: `${boot1}:2`, truncated: false, hasMore: true,
        events: [makeEvent(boot1, 1, 'dispatch'), makeEvent(boot1, 2, 'reconcile')],
      });
    }
    if (path === `/v1/ladder/events?after=${boot1}:2&limit=200`) {
      return jsonOk({
        schema: 1, at: 1_765_700_020_000, bootId: boot1, headSeq: 3,
        cursor: `${boot1}:3`, truncated: false, hasMore: false,
        events: [makeEvent(boot1, 3, 'gate_summary')],
      });
    }
    if (path === `/v1/ladder/events?after=${boot1}:3&limit=200`) {
      return jsonOk({
        schema: 1, at: 1_765_700_090_000, bootId: boot2, headSeq: 2,
        cursor: `${boot2}:2`, truncated: false, hasMore: false,
        events: [makeEvent(boot2, 1, 'boot'), makeEvent(boot2, 2, 'dispatch')],
      });
    }
    throw Error('unexpected path: ' + path);
  };

  const r1 = await syncLadderEvents(host, storage, () => {}, reader);
  assert.deepEqual(r1, {
    status: 'ok', pages: 2, appended: 3, deduped: 0, gaps: 0, cursor: `${boot1}:3`, hasMore: false,
  });

  // 服务端重启切换到 boot2，续拉不丢失
  const r2 = await syncLadderEvents(host, storage, () => {}, reader);
  assert.deepEqual(r2, {
    status: 'ok', pages: 1, appended: 2, deduped: 0, gaps: 0, cursor: `${boot2}:2`, hasMore: false,
  });

  assert.deepEqual(requested, [
    '/v1/ladder/events?limit=200',
    `/v1/ladder/events?after=${boot1}:2&limit=200`,
    `/v1/ladder/events?after=${boot1}:3&limit=200`,
  ]);

  const rows = readJsonl(join(storage, 'ladder-events.jsonl'));
  assert.deepEqual(rows.map(r => `${r.bootId}:${r.seq}`), [
    `${boot1}:1`, `${boot1}:2`, `${boot1}:3`, `${boot2}:1`, `${boot2}:2`,
  ]);
  const savedCursor = JSON.parse(readFileSync(join(storage, 'ladder-events-cursor.json'), 'utf8'));
  assert.equal(savedCursor.schema, 1);
  assert.equal(savedCursor.cursor, `${boot2}:2`);
  assert.equal(savedCursor.bootId, boot2);
  assert.equal(savedCursor.seq, 2);
  assert.equal(savedCursor.totalAppended, 5);
  assert.equal(savedCursor.gaps, 0);

  // 事件文件不干扰市场分片列表与热缓存计数
  assert.deepEqual(listSegments(storage), []);
  assert.equal(hotBytes(storage), 0);
});

test('syncLadderEvents 在 truncated=true 时插入 sync_gap，并利用尾部 2048 条去重恢复崩溃中断', async t => {
  const storage = makeTempDir('lab-events-dedupe-', t);
  const boot = 'abcdef012345';

  // 模拟上次同步写入了 1..3 但崩溃前游标仍停在 1
  const initialLines = [1, 2, 3].map(seq => JSON.stringify(makeEvent(boot, seq))) .join('\n') + '\n';
  writeFileSync(join(storage, 'ladder-events.jsonl'), initialLines, 'utf8');
  writeFileSync(join(storage, 'ladder-events-cursor.json'), JSON.stringify({
    schema: 1, cursor: `${boot}:1`, bootId: boot, seq: 1, updatedAt: Date.now(), totalAppended: 1, gaps: 0,
  }), 'utf8');

  const r1 = await syncLadderEvents(host, storage, () => {}, async (_host, path) => {
    assert.equal(path, `/v1/ladder/events?after=${boot}:1&limit=200`);
    return jsonOk({
      schema: 1, at: Date.now(), bootId: boot, headSeq: 4,
      cursor: `${boot}:4`, truncated: false, hasMore: false,
      events: [makeEvent(boot, 2), makeEvent(boot, 3), makeEvent(boot, 4)],
    });
  });
  assert.equal(r1.status, 'ok');
  assert.equal(r1.appended, 1);
  assert.equal(r1.deduped, 2);
  assert.equal(r1.cursor, `${boot}:4`);

  // 模拟服务端轮转淘汰旧游标 -> truncated: true
  const r2 = await syncLadderEvents(host, storage, () => {}, async (_host, path) => {
    assert.equal(path, `/v1/ladder/events?after=${boot}:4&limit=200`);
    return jsonOk({
      schema: 1, at: Date.now(), bootId: boot, headSeq: 500,
      cursor: `${boot}:500`, truncated: true, hasMore: false,
      events: [makeEvent(boot, 499), makeEvent(boot, 500)],
    });
  });
  assert.equal(r2.status, 'ok');
  assert.equal(r2.appended, 2);
  assert.equal(r2.gaps, 1);
  assert.equal(r2.cursor, `${boot}:500`);

  const rows = readJsonl(join(storage, 'ladder-events.jsonl'));
  assert.equal(rows.length, 7); // 1,2,3,4 + sync_gap + 499,500
  const gap = rows[4];
  assert.equal(gap.schema, 1);
  assert.equal(gap.kind, 'sync_gap');
  assert.equal(gap.reason, 'cursor_evicted');
  assert.equal(gap.prevCursor, `${boot}:4`);
  assert.equal(gap.nextCursor, `${boot}:499`);
  assert.equal(typeof gap.ts, 'number');
  assert.equal(rows[5].seq, 499);
  assert.equal(rows[6].seq, 500);

  // 确认仅去重最近 2048 条：写入 2050 条后再拉取第 1 条与第 2050 条
  const largeDir = makeTempDir('lab-events-2048-', t);
  const lines2050: string[] = [];
  for (let i = 1; i <= 2050; i++) lines2050.push(JSON.stringify(makeEvent(boot, i)));
  writeFileSync(join(largeDir, 'ladder-events.jsonl'), lines2050.join('\n') + '\n', 'utf8');
  const r3 = await syncLadderEvents(host, largeDir, () => {}, async () => jsonOk({
    schema: 1, at: Date.now(), bootId: boot, headSeq: 2051,
    cursor: `${boot}:2051`, truncated: false, hasMore: false,
    // seq=2050 在最近 2048 窗口内应去重；seq=2051 为新事件应追加；seq=1 已滑出 2048 窗口
    events: [makeEvent(boot, 2050), makeEvent(boot, 2051)],
  }));
  assert.equal(r3.deduped, 1);
  assert.equal(r3.appended, 1);
});

test('syncLadderEvents 对 pre-r23 403/404 静默跳过，对 503/超时/0x/坏 JSON/128 MiB 上限/硬链接安全防卫', async t => {
  const storage = makeTempDir('lab-events-errors-', t);
  const boot = 'fedcba987654';

  for (const status of [403, 404]) {
    const r = await syncLadderEvents(host, storage, () => {}, async () => ({ ok: true, status, body: Buffer.alloc(0) }));
    assert.equal(r.status, 'unsupported');
    assert.equal(r.appended, 0);
  }
  for (const reply of [
    { ok: true, status: 503, body: Buffer.alloc(0) } as OptionalResponse,
    { ok: false, reason: 'network' } as OptionalResponse,
    { ok: false, reason: 'oversize' } as OptionalResponse,
  ]) {
    const r = await syncLadderEvents(host, storage, () => {}, async () => reply);
    assert.equal(r.status, 'unavailable');
  }
  for (const badBody of [
    Buffer.from('not-json'),
    Buffer.from(JSON.stringify({ schema: 2, at: 1, bootId: boot, headSeq: 0, cursor: null, truncated: false, hasMore: false, events: [] })),
    Buffer.from(JSON.stringify({
      schema: 1, at: 1, bootId: boot, headSeq: 1, cursor: `${boot}:1`, truncated: false, hasMore: false,
      events: [{ ...makeEvent(boot, 1), leak: '0x123456' }],
    })),
    Buffer.from(JSON.stringify({
      schema: 1, at: 1, bootId: boot, headSeq: 1, cursor: `${boot}:1`, truncated: false, hasMore: false,
      events: [{ ...makeEvent(boot, 1), leak: '0XABCDEF' }],
    })),
  ]) {
    const r = await syncLadderEvents(host, storage, () => {}, async () => ({ ok: true, status: 200, body: badBody }));
    assert.equal(r.status, 'rejected');
  }

  // 128 MiB 稀疏文件触发上限保护而不崩溃
  const fullDir = makeTempDir('lab-events-limit-', t);
  const logPath = join(fullDir, 'ladder-events.jsonl');
  writeFileSync(logPath, '');
  truncateSync(logPath, 128 * 1024 * 1024);
  const rLimit = await syncLadderEvents(host, fullDir, () => {}, async () => jsonOk({
    schema: 1, at: Date.now(), bootId: boot, headSeq: 1,
    cursor: `${boot}:1`, truncated: false, hasMore: false, events: [makeEvent(boot, 1)],
  }));
  assert.equal(rLimit.status, 'limit');
  assert.equal(rLimit.appended, 0);

  // 硬链接拒绝写入
  const linkDir = makeTempDir('lab-events-link-', t);
  const outside = join(storage, 'victim.txt');
  writeFileSync(outside, 'keep');
  linkSync(outside, join(linkDir, 'ladder-events.jsonl'));
  await assert.rejects(syncLadderEvents(host, linkDir, () => {}, async () => jsonOk({
    schema: 1, at: Date.now(), bootId: boot, headSeq: 1,
    cursor: `${boot}:1`, truncated: false, hasMore: false, events: [makeEvent(boot, 1)],
  })), /文件/);
  assert.equal(readFileSync(outside, 'utf8'), 'keep');
});

test('captureSnapshot 并发拉取 monitor/metrics/shadow，容忍单端 403/404，拒绝含 0x 载荷并限制 128 MiB', async t => {
  const storage = makeTempDir('lab-snap-', t);
  const paths: string[] = [];

  // pre-r23 场景：monitor/shadow 200，metrics 404 -> 正常落盘且 metrics=null
  const r1 = await captureSnapshot(host, storage, () => {}, async (_host, path) => {
    paths.push(path);
    if (path === '/v1/monitor') return jsonOk({ version: 22, at: 1_765_700_000_000, live: null });
    if (path === '/v1/ladder/metrics') return { ok: true, status: 404, body: Buffer.alloc(0) };
    if (path === '/v1/shadow') return jsonOk({ schema: 1, policy: 'carry-v2', at: 1_765_700_000_000 });
    throw Error('unexpected: ' + path);
  });
  assert.equal(r1.status, 'ok');
  assert.equal(r1.written, true);
  assert.deepEqual(r1.endpoints, { monitor: 'ok', metrics: 'unsupported', shadow: 'ok' });
  assert.deepEqual(paths.sort(), ['/v1/ladder/metrics', '/v1/monitor', '/v1/shadow']);

  // 含 0x/0X 的端点被拒绝置为 null，不污染 snapshots.jsonl
  const r2 = await captureSnapshot(host, storage, () => {}, async (_host, path) => {
    if (path === '/v1/monitor') return jsonOk({ version: 23, at: 1_765_700_060_000, bad: '0xdeadbeef' });
    if (path === '/v1/ladder/metrics') return jsonOk({ schema: 1, at: 1_765_700_060_000, headSeq: 9 });
    if (path === '/v1/shadow') return jsonOk({ schema: 1, bad: '0XCAFE' });
    throw Error('unexpected');
  });
  assert.equal(r2.status, 'ok');
  assert.equal(r2.written, true);
  assert.deepEqual(r2.endpoints, { monitor: 'rejected', metrics: 'ok', shadow: 'rejected' });

  const snaps = readJsonl(join(storage, 'snapshots.jsonl'));
  assert.equal(snaps.length, 2);
  assert.equal(snaps[0].version, 22);
  assert.equal(snaps[0].metrics, null);
  assert.equal(snaps[1].monitor, null);
  assert.equal(snaps[1].shadow, null);
  assert.equal(snaps[1].metrics.headSeq, 9);
  assert.ok(!readFileSync(join(storage, 'snapshots.jsonl'), 'utf8').includes('0x'));
  assert.ok(!readFileSync(join(storage, 'snapshots.jsonl'), 'utf8').includes('0X'));

  // 全部 404/不可用时不追加空行
  const r3 = await captureSnapshot(host, storage, () => {}, async () => ({ ok: true, status: 404, body: Buffer.alloc(0) }));
  assert.equal(r3.status, 'unsupported');
  assert.equal(r3.written, false);
  assert.equal(readJsonl(join(storage, 'snapshots.jsonl')).length, 2);

  // 128 MiB 限制保护
  const fullDir = makeTempDir('lab-snap-limit-', t);
  const snapPath = join(fullDir, 'snapshots.jsonl');
  writeFileSync(snapPath, '');
  truncateSync(snapPath, 128 * 1024 * 1024);
  const rLimit = await captureSnapshot(host, fullDir, () => {}, async () => jsonOk({ schema: 1, at: 1 }));
  assert.equal(rLimit.status, 'limit');
  assert.equal(rLimit.written, false);
});

test('syncSnapshotsOnly 跳过分片与归档仅拉事件和快照，parseSyncArgs 与 runWatchLoop 支持 --watch / --snapshots-only 及干净退出', async t => {
  const root = makeTempDir('lab-snap-only-', t);
  const boot = '0123456789ab';
  const seenPaths: string[] = [];

  const res = await syncSnapshotsOnly(host, root, async (_h, path) => {
    seenPaths.push(path);
    if (path.startsWith('/v1/ladder/events')) {
      return jsonOk({
        schema: 1, at: 1_765_700_000_000, bootId: boot, headSeq: 1,
        cursor: `${boot}:1`, truncated: false, hasMore: false, events: [makeEvent(boot, 1)],
      });
    }
    if (path === '/v1/ladder/metrics') return jsonOk({ schema: 1, at: 1_765_700_000_000, headSeq: 1 });
    if (path === '/v1/monitor') return jsonOk({ version: 23, at: 1_765_700_000_000 });
    if (path === '/v1/shadow') return jsonOk({ schema: 1, at: 1_765_700_000_000 });
    throw Error('should not request: ' + path);
  });
  assert.equal(res.mode, 'snapshots-only');
  assert.equal(res.storage, join(root, hash(host)));
  assert.equal(res.ladderEvents.appended, 1);
  assert.equal(res.snapshot.written, true);
  assert.ok(!seenPaths.some(p => p === '/v1/index' || p.startsWith('/v1/batch/') || p.startsWith('/v1/segments/')));

  // CLI 参数解析
  assert.deepEqual(parseSyncArgs([]), { mode: 'sync', hostArg: undefined, watchSec: null });
  assert.deepEqual(parseSyncArgs(['100.72.1.1']), { mode: 'sync', hostArg: '100.72.1.1', watchSec: null });
  assert.deepEqual(parseSyncArgs(['--comparison']), { mode: 'comparison', hostArg: undefined, watchSec: null });
  assert.deepEqual(parseSyncArgs(['--watch']), { mode: 'sync', hostArg: undefined, watchSec: 180 });
  assert.deepEqual(parseSyncArgs(['--watch', '45']), { mode: 'sync', hostArg: undefined, watchSec: 45 });
  assert.deepEqual(parseSyncArgs(['--watch=3600', '--snapshots-only', '100.72.1.1']), {
    mode: 'snapshots-only', hostArg: '100.72.1.1', watchSec: 3600,
  });
  assert.deepEqual(parseSyncArgs(['--watch', '100.72.1.1']), {
    mode: 'sync', hostArg: '100.72.1.1', watchSec: 180,
  });
  assert.deepEqual(parseSyncArgs(['--snapshots-only', '--watch', '15']), {
    mode: 'snapshots-only', hostArg: undefined, watchSec: 15,
  });
  for (const bad of [
    ['--watch', '14'],
    ['--watch', '3601'],
    ['--watch=0'],
    ['--watch=abc'],
    ['--watch', '--watch'],
    ['--comparison', '--watch'],
    ['--comparison', '--snapshots-only'],
    ['--unknown'],
    ['100.72.1.1', '100.72.1.2'],
  ]) {
    assert.throws(() => parseSyncArgs(bad), `expected throw for ${JSON.stringify(bad)}`);
  }

  // runWatchLoop 单轮失败不退出，收到 AbortSignal 后立即停止
  const ac = new AbortController();
  const logs: Array<Record<string, unknown>> = [];
  const sleeps: number[] = [];
  let attempt = 0;
  const ticks = await runWatchLoop(30, async () => {
    attempt++;
    if (attempt === 1) throw Error('transient_503');
    return { synced: attempt };
  }, {
    signal: ac.signal,
    log: line => logs.push(JSON.parse(line)),
    sleep: async ms => {
      sleeps.push(ms);
      if (attempt >= 2) ac.abort();
    },
  });
  assert.equal(ticks, 2);
  assert.deepEqual(sleeps, [30_000, 30_000]);
  assert.equal(logs.length, 2);
  assert.equal(logs[0].ok, false);
  assert.equal(logs[0].error, 'transient_503');
  assert.equal(logs[1].ok, true);
  assert.deepEqual(logs[1].result, { synced: 2 });
});

test('syncLadderEvents 遵守单次最多 64 页上限并推进游标', async t => {
  const storage = makeTempDir('lab-events-cap64-', t);
  const boot = '778899aabbcc';
  let seq = 0;
  const r = await syncLadderEvents(host, storage, () => {}, async () => {
    seq++;
    return jsonOk({
      schema: 1, at: 1_765_700_000_000 + seq, bootId: boot, headSeq: 100,
      cursor: `${boot}:${seq}`, truncated: false, hasMore: true,
      events: [makeEvent(boot, seq)],
    });
  });
  assert.equal(r.status, 'ok');
  assert.equal(r.pages, 64);
  assert.equal(r.appended, 64);
  assert.equal(r.hasMore, true);
  assert.equal(r.cursor, `${boot}:64`);
});

test('syncLadderEvents 空日志游标淘汰推进到 bootB:0 且后续轮询无重复 sync_gap，旧端不变游标亦不重复写 gap', async t => {
  const bootA = 'aaaa11112222', bootB = 'bbbb33334444';

  // 场景 1: 空日志游标淘汰 (bootA:42 -> bootB:0 -> 下次轮询不再写 gap)
  const dir1 = makeTempDir('lab-events-empty-evict-', t);
  writeFileSync(join(dir1, 'ladder-events-cursor.json'), JSON.stringify({
    schema: 1, cursor: `${bootA}:42`, bootId: bootA, seq: 42, updatedAt: Date.now(), totalAppended: 42, gaps: 0,
  }), 'utf8');

  const seen1: string[] = [];
  const reader1: OptionalReader = async (_h, path) => {
    seen1.push(path);
    if (path === `/v1/ladder/events?after=${bootA}:42&limit=200`) {
      return jsonOk({
        schema: 1, at: Date.now(), bootId: bootB, headSeq: 0,
        cursor: `${bootB}:0`, truncated: true, hasMore: false, events: [],
      });
    }
    if (path === `/v1/ladder/events?after=${bootB}:0&limit=200`) {
      return jsonOk({
        schema: 1, at: Date.now(), bootId: bootB, headSeq: 0,
        cursor: `${bootB}:0`, truncated: false, hasMore: false, events: [],
      });
    }
    throw Error('unexpected path: ' + path);
  };

  const p1 = await syncLadderEvents(host, dir1, () => {}, reader1);
  assert.deepEqual(p1, {
    status: 'ok', pages: 1, appended: 0, deduped: 0, gaps: 1, cursor: `${bootB}:0`, hasMore: false,
  });
  const p2 = await syncLadderEvents(host, dir1, () => {}, reader1);
  assert.deepEqual(p2, {
    status: 'ok', pages: 1, appended: 0, deduped: 0, gaps: 0, cursor: `${bootB}:0`, hasMore: false,
  });
  assert.deepEqual(seen1, [
    `/v1/ladder/events?after=${bootA}:42&limit=200`,
    `/v1/ladder/events?after=${bootB}:0&limit=200`,
  ]);
  const rows1 = readJsonl(join(dir1, 'ladder-events.jsonl'));
  assert.equal(rows1.length, 1);
  assert.equal(rows1[0].kind, 'sync_gap');
  assert.equal(rows1[0].reason, 'cursor_evicted');
  assert.equal(rows1[0].prevCursor, `${bootA}:42`);
  assert.equal(rows1[0].nextCursor, `${bootB}:0`);
  const cur1 = JSON.parse(readFileSync(join(dir1, 'ladder-events-cursor.json'), 'utf8'));
  assert.equal(cur1.cursor, `${bootB}:0`);
  assert.equal(cur1.bootId, bootB);
  assert.equal(cur1.seq, 0);
  assert.equal(cur1.gaps, 1);

  // 场景 2: 旧端/异常端返回 truncated:true, events:[], cursor 不变 (或 cursor:null) 时绝不重复写 sync_gap
  const dir2 = makeTempDir('lab-events-unchanged-gap-', t);
  writeFileSync(join(dir2, 'ladder-events-cursor.json'), JSON.stringify({
    schema: 1, cursor: `${bootA}:42`, bootId: bootA, seq: 42, updatedAt: Date.now(), totalAppended: 42, gaps: 0,
  }), 'utf8');

  for (const returnedCursor of [`${bootA}:42`, `${bootA}:42`, null]) {
    const r = await syncLadderEvents(host, dir2, () => {}, async (_h, path) => {
      assert.equal(path, `/v1/ladder/events?after=${bootA}:42&limit=200`);
      return jsonOk({
        schema: 1, at: Date.now(), bootId: bootB, headSeq: 0,
        cursor: returnedCursor, truncated: true, hasMore: false, events: [],
      });
    });
    assert.deepEqual(r, {
      status: 'ok', pages: 1, appended: 0, deduped: 0, gaps: 0, cursor: `${bootA}:42`, hasMore: false,
    });
  }
  assert.throws(() => readFileSync(join(dir2, 'ladder-events.jsonl'), 'utf8'), { code: 'ENOENT' });
  const cur2 = JSON.parse(readFileSync(join(dir2, 'ladder-events-cursor.json'), 'utf8'));
  assert.equal(cur2.cursor, `${bootA}:42`);
  assert.equal(cur2.gaps, 0);
});


