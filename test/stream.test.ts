import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { listSegments, openSpool, readSegment } from '../src/reference-spool.ts';
import { windowReport } from '../tools/lab-window.ts';
import { makeTempDir } from './helpers/temp-dir.ts';
import { gunzipSync } from 'node:zlib';
import { startStream } from '../src/reference-stream.ts';

const NOW = 1_800_000_000_000;
const user = '0x' + 'a'.repeat(40);
const level = (px: string, sz = '20') => ({ px, sz, n: 1 });
const levels = [[level('100', '2'), level('99')], [level('101')]];

function capture(t: TestContext, stuck?: () => void, onMetrics?: Parameters<typeof startStream>[3]) {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: NOW });
  const original = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket')!;
  const sockets: Socket[] = [], rows: Record<string, unknown>[] = [];
  class Socket {
    onopen?: () => void;
    onclose?: () => void;
    onerror?: () => void;
    onmessage?: (e: { data: string }) => void;
    sent: { method: string; subscription: { type: string; coin?: string; user?: string } }[] = [];
    static CLOSED = 3;
    readyState = 1;
    closed = false;
    constructor(url: string) { assert.equal(url, 'wss://api.hyperliquid.xyz/ws'); sockets.push(this); }
    close() { this.closed = true; this.onclose?.(); }
    send(payload: string) { this.sent.push(JSON.parse(payload)); }
    frame(channel: string, data: unknown) { this.onmessage?.({ data: JSON.stringify({ channel, data }) }); }
    book(coin: string, time = Date.now()) { this.frame('l2Book', { coin, time, levels }); }
  }
  Object.defineProperty(globalThis, 'WebSocket', { value: Socket, configurable: true });
  t.after(() => { Object.defineProperty(globalThis, 'WebSocket', original); });
  const stop = startStream(user, row => rows.push(row), stuck, onMetrics);
  t.after(stop);
  const first = sockets[0];
  first.onopen!();
  return { rows, sockets, first, stop, of: (kind: string) => rows.filter(row => row.kind === kind) };
}

test('单连接 14 条固定盘口与两条账户订阅，双腿保留源时刻、接收时刻和千美元穿档价', t => {
  const { first, of, sockets } = capture(t);
  assert.equal(sockets.length, 1);
  const subs = first.sent.filter(m => m.method === 'subscribe').map(m => m.subscription);
  const symbols = ['NVDA', 'DRAM', 'SNDK', 'EWY', 'MU', 'SOXL', 'NBIS'];
  assert.deepEqual(subs.filter(s => s.type === 'l2Book').map(s => s.coin).sort(),
    symbols.flatMap(s => ['xyz:' + s, 'io:' + s]).sort());
  assert.deepEqual(subs.filter(s => s.user === user).map(s => s.type).sort(), ['orderUpdates', 'userFills']);
  first.book('xyz:MU', NOW - 100);
  first.book('io:SOXL', NOW - 50);
  first.book('io:UNKNOWN');
  assert.equal(of('sample').length, 0);
  t.mock.timers.tick(20);
  first.book('io:MU', NOW - 50);
  const s = of('sample')[0];
  assert.deepEqual([s.symbol, s.ratio, s.t, s.receivedAt, s.decisionAt, s.observedAt],
    ['xyz:MU|entropy:MU', 1, NOW + 20, NOW + 20, NOW + 20, NOW + 20]);
  assert.deepEqual([s.aReceivedAt, s.bReceivedAt], [NOW, NOW + 20]);
  assert.deepEqual([s.aAt, s.aDepthAt, s.bAt, s.bDepthAt], [NOW - 100, NOW - 100, NOW - 50, NOW - 50]);
  assert.deepEqual([s.aBid0, s.bAsk0, s.aAsk1k, s.bAsk1k, s.aIndex, s.bIndex], [100, 101, 101, 101, null, null]);
  assert.ok(Math.abs(Number(s.aBid1k) - 1000 / (2 + 800 / 99)) < 1e-9);
  t.mock.timers.tick(999);
  first.book('xyz:MU'); first.book('io:MU');
  assert.equal(of('sample').length, 1);
  t.mock.timers.tick(1);
  first.book('xyz:MU'); first.book('io:MU');
  assert.equal(of('sample').length, 2);
});

test('未来、陈旧、错时、逆序、深度差一个单位、坏帧均留证据，清除半幅盘口且缺口限频', t => {
  const { first, of } = capture(t);
  first.book('xyz:MU', NOW + 100);
  first.book('xyz:MU', NOW + 200);
  first.book('io:DRAM', NOW - 2_000);
  first.book('io:EWY', NOW - 1_001); first.book('xyz:EWY');
  first.book('xyz:NVDA', NOW - 10); first.book('xyz:NVDA', NOW - 11); first.book('io:NVDA');
  first.frame('l2Book', { coin: 'io:SNDK', time: NOW, levels: [[level('100', '9.99999999')], [level('101')]] });
  first.book('xyz:SOXL');
  first.onmessage!({ data: 'not json' });
  first.book('io:SOXL');
  assert.deepEqual(of('gap').map(g => g.reason), ['future', 'stale', 'skew', 'reversed', 'depth', 'invalidFrame']);
  assert.equal(of('gap')[0].aLagMs, -100);
  assert.equal(of('gap')[2].skewMs, 1_001);
  assert.equal(of('sample').length, 0);
  first.book('xyz:MU'); first.book('io:MU');
  assert.equal(of('sample').length, 1, '未来时间戳不能污染后续有效帧');
});

test('成交只保留目标公开规范化字段，快照、首次到达与明确的 reduceOnly 可辨别', t => {
  const { first, of, rows } = capture(t);
  const f = { coin: 'xyz:MU', time: NOW - 100, oid: 11, tid: 22, px: '99.1', sz: '1.5', fee: '0.01', feeToken: 'USDC',
    startPosition: '-1.5', closedPnl: '0.1', side: 'B', hash: 'sensitive', cloid: 'private' };
  first.frame('userFills', { user: 'other', fills: [f] });
  first.frame('userFills', { user, isSnapshot: true, fills: [f, { ...f, coin: 'other:MU' }] });
  t.mock.timers.tick(15);
  first.frame('userFills', { user, isSnapshot: false, fills: [f, { ...f, coin: 'io:MU', side: 'A' }] });
  first.frame('userFills', { user, isSnapshot: 'true', fills: [{ ...f, tid: 33 }] });
  first.frame('orderUpdates', [{ user: 'other', order: { ...f, reduceOnly: true }, statusTimestamp: NOW }]);
  first.frame('orderUpdates', [{ order: f, statusTimestamp: NOW }, { order: { ...f, reduceOnly: false }, statusTimestamp: NOW }]);
  assert.deepEqual(of('fill').map(r => [r.coin, r.observedAt, r.isSnapshot, r.side, r.reduceOnly]),
    [['xyz:MU', NOW, true, 'buy', null], ['io:MU', NOW + 15, false, 'sell', null]]);
  assert.deepEqual(of('order'), [null, false].map(reduceOnly =>
    ({ kind: 'order', coin: 'xyz:MU', oid: 11, observedAt: NOW + 15, at: NOW, reduceOnly })));
  for (const forbidden of [user, 'sensitive', 'private', 'cloid', 'hash']) assert.ok(!JSON.stringify(rows).includes(forbidden));
});

test('目标成交列表损坏必须留缺口，其他市场不影响配对', t => {
  const { first, of } = capture(t);
  first.frame('userFills', { user, fills: [{ coin: 'BTC' }] });
  assert.equal(of('gap').length, 0);
  for (const fills of [null, [null], [{}], [{ coin: 'io:' }]]) {
    first.frame('userFills', { user, isSnapshot: false, fills });
    t.mock.timers.tick(1000);
    first.book('xyz:MU'); first.book('io:MU');
  }
  assert.equal(of('gap').filter(g => g.reason === 'invalidFill').length, 4);
});

test('接收两腿间发生时钟回拨，先到的未来价不能进入样本', t => {
  const { first, of } = capture(t);
  first.book('xyz:MU');
  t.mock.timers.setTime(NOW - 100);
  first.book('io:MU');
  assert.equal(of('sample').length, 0);
  assert.equal(of('gap').find(r => r.reason === 'future')?.aLagMs, -100);
  const dir = makeTempDir('lab-rollback-', t), spool = openSpool(dir, 3);
  for (const row of of('connect').concat(of('gap'))) spool.write(row);
  spool.close();
  const text = listSegments(dir).map(n => gunzipSync(readSegment(dir, n)).toString()).join('');
  assert.equal(text.match(/clock_rollback/g)?.length, 1);
});

test('逆序限频期间切入回放仍有缺口，不能用后续合格样本推算净收益', t => {
  const { first, rows } = capture(t);
  first.book('xyz:MU');
  t.mock.timers.tick(10);
  first.book('xyz:MU', NOW - 1);
  t.mock.timers.tick(100);
  first.book('xyz:MU', NOW - 2);
  t.mock.timers.tick(140);
  for (const [i, coin] of ['xyz:MU', 'io:MU'].entries()) {
    first.frame('orderUpdates', [{ order: { coin, oid: i, reduceOnly: false }, statusTimestamp: Date.now() }]);
    first.frame('userFills', { user, isSnapshot: false, fills: [{ coin, time: Date.now(), oid: i, tid: i,
      side: i ? 'A' : 'B', px: '100', sz: '1', fee: '0', startPosition: '0', closedPnl: '0' }] });
  }
  t.mock.timers.tick(50);
  first.book('xyz:MU'); first.book('io:MU');
  const dir = makeTempDir('lab-reversed-', t), spool = openSpool(dir, 3);
  rows.forEach(row => spool.write(row));
  spool.close();
  const report = windowReport(dir, 'MU', NOW + 100, NOW + 1000);
  assert.equal(report.gaps, 1);
  assert.equal(report.variants[0].entries, 1);
  assert.equal(report.edges, false);
  assert.ok(report.variants.every(v => v.netUsd === null));
});

test('两次巡检之间收到已过期同源帧也不能续期或被新样本掩盖', t => {
  const { first, rows } = capture(t);
  first.book('xyz:MU', NOW - 600);
  first.book('io:MU', NOW - 600);
  t.mock.timers.tick(1500);
  first.book('xyz:MU', NOW - 600);
  t.mock.timers.tick(50);
  for (const [i, coin] of ['xyz:MU', 'io:MU'].entries()) {
    first.frame('orderUpdates', [{ order: { coin, oid: i, reduceOnly: false }, statusTimestamp: Date.now() }]);
    first.frame('userFills', { user, isSnapshot: false, fills: [{ coin, time: Date.now(), oid: i, tid: i,
      side: i ? 'A' : 'B', px: '100', sz: '1', fee: '0', startPosition: '0', closedPnl: '0' }] });
  }
  t.mock.timers.tick(50);
  first.book('xyz:MU'); first.book('io:MU');
  const dir = makeTempDir('lab-stale-', t), spool = openSpool(dir, 3);
  rows.forEach(row => spool.write(row));
  spool.close();
  const report = windowReport(dir, 'MU', NOW + 1200, NOW + 1900);
  assert.equal(report.gaps, 1);
  assert.equal(report.variants[0].entries, 1);
  assert.ok(report.variants.every(v => v.netUsd === null));
});

test('断开后旧回调和单腿均失效，退避重订，停止后不再连接或发事件', t => {
  const { first, sockets, rows, of, stop } = capture(t);
  first.book('xyz:MU');
  first.onerror!();
  first.onclose!();
  t.mock.timers.tick(999);
  assert.equal(sockets.length, 1);
  t.mock.timers.tick(1);
  const second = sockets[1];
  second.onopen!();
  second.book('io:MU');
  first.book('xyz:MU');
  assert.equal(of('sample').length, 0);
  second.book('xyz:MU');
  assert.equal(of('sample').length, 1);
  second.close();
  t.mock.timers.tick(1_999);
  assert.equal(sockets.length, 2);
  t.mock.timers.tick(1);
  assert.equal(sockets.length, 3);
  sockets[2].close();
  stop(); stop();
  const count = rows.length;
  t.mock.timers.tick(60_000);
  assert.equal(sockets.length, 3);
  assert.equal(rows.length, count);
});

test('发送应用心跳，只有 pong 不能证明盘口在线，连接超时或主动停止均回收资源', t => {
  const { first, of, sockets, stop } = capture(t);
  t.mock.timers.tick(15_000);
  assert.deepEqual(first.sent.at(-1), { method: 'ping' });
  first.frame('pong', {});
  t.mock.timers.tick(5_000);
  assert.equal(of('disconnect')[0].reason, 'timeout');
  t.mock.timers.tick(1_000);
  assert.equal(sockets.length, 2);
  stop();
  assert.ok(sockets[1].closed);
  t.mock.timers.tick(60_000);
  assert.equal(sockets.length, 2);
});

test('旧连接无关闭应答时通知采集宿主退出重启', t => {
  let resets = 0;
  const { first } = capture(t, () => { resets++; });
  first.onerror!();
  t.mock.timers.tick(4999);
  assert.equal(resets, 0);
  t.mock.timers.tick(1);
  assert.equal(resets, 1);
});

test('盘口始终更新也不能掩盖用户成交订阅未确认', t => {
  const { first, of } = capture(t);
  for (let i = 0; i < 3; i++) {
    first.book('xyz:NVDA');
    t.mock.timers.tick(10_000);
  }
  assert.equal(of('disconnect')[0].reason, 'timeout');
  assert.ok(first.closed);
});

const mu = 'xyz:MU|entropy:MU';
function seconds(t: TestContext, count: number) {
  for (let i = 0; i < count; i++) t.mock.timers.tick(1_000);
}

test('分窗统计真实盘口、推进、负时差和采样，巡检与写出分开计数，诊断不进入分片', t => {
  const reports: Record<string, unknown>[] = [];
  const { first, rows, stop } = capture(t, undefined, m => reports.push(m));
  first.frame('userFills', { user, fills: [] });
  first.frame('orderUpdates', [{ order: { coin: 'xyz:PRIVATE', oid: 55 }, statusTimestamp: NOW }]);
  first.book('io:PRIVATE');
  first.book('xyz:MU', NOW - 50);
  first.book('xyz:MU', NOW - 50);
  first.book('io:MU');
  t.mock.timers.tick(10);
  first.book('xyz:MU', NOW + 20);
  first.book('xyz:MU', NOW - 51);
  first.book('xyz:MU', 0);
  first.book('xyz:MU', NOW);
  first.book('io:NVDA', NOW - 2_000);
  seconds(t, 14);
  assert.equal(reports.length, 0);
  t.mock.timers.tick(990);
  assert.equal(reports.length, 1);
  const json = JSON.stringify(reports[0]);
  for (const key of [user, 'PRIVATE', 'oid', 'reduceOnly']) assert.ok(!json.includes(key));
  const report = JSON.parse(json), leg = report.legs['xyz:MU'];
  assert.deepEqual([report.from, report.to], [NOW, NOW + 15_000]);
  assert.ok(report.cpuUserUs >= 0 && report.cpuSystemUs >= 0 && report.rssBytes > 0 && report.elapsedMs >= 0);
  assert.ok(report.eventLoopMs.count >= 0);
  assert.equal(Object.keys(report.legs).length, 14);
  assert.deepEqual([leg.messages, leg.advances, leg.repeats, leg.reversed, leg.future, leg.invalidTime], [6, 2, 1, 1, 1, 1]);
  assert.deepEqual([leg.intervalMs.min, leg.intervalMs.max, leg.lagMs.min, leg.lagMs.max, leg.lagMs.bins[0]], [0, 10, -10, 61, 1]);
  assert.equal(leg.lagMs.bins.length, report.bucketUpperMs.length + 1);
  assert.equal(report.pairs[mu].samples, 1);
  assert.equal(report.gaps.stale, report.pulseGaps.stale + 1);
  assert.ok(report.gaps.stale >= 14 && report.gapRows.stale === 3);
  assert.ok(report.pairs[mu].gaps.stale > report.pairs[mu].gapRows.stale);
  first.book('xyz:MU', NOW);
  first.book('xyz:SOXL');
  seconds(t, 15);
  const next = JSON.parse(JSON.stringify(reports[1]));
  assert.equal(next.from, report.to);
  assert.deepEqual([next.legs['xyz:MU'].messages, next.legs['xyz:MU'].repeats, next.pairs[mu].samples], [1, 1, 0]);
  assert.equal(JSON.stringify(reports[0]), json);
  assert.ok(rows.every(r => !('rssBytes' in r) && r.kind !== 'metrics'));
  stop();
  seconds(t, 30);
  assert.equal(reports.length, 2);
});

test('缺腿首条立即留证，来源或原因改变分段，恢复前汇总重复次数和实际观察区间', t => {
  const { first, of, rows } = capture(t);
  seconds(t, 4);
  const gaps = () => of('gap').filter(g => g.symbol === mu);
  assert.deepEqual(gaps().map(g => [g.observedAt, g.reason]), [[NOW + 2_000, 'missingLeg']]);
  first.book('io:MU', NOW + 1_500);
  first.book('xyz:MU', NOW + 1_600);
  seconds(t, 2);
  t.mock.timers.tick(50);
  first.book('xyz:MU'); first.book('io:MU');
  assert.deepEqual(gaps().map(g => [g.reason, g.aAt, g.bAt, g.occurrences ?? 1]), [
    ['missingLeg', null, null, 1], ['missingLeg', null, null, 2], ['stale', null, NOW + 1_500, 1],
    ['stale', NOW + 1_600, NOW + 1_500, 1], ['stale', NOW + 1_600, NOW + 1_500, 2],
  ]);
  const end = gaps().at(-1)!;
  assert.deepEqual([end.firstObservedAt, end.lastObservedAt, end.observedAt, end.bLagMs], [NOW + 5_000, NOW + 6_000, NOW + 6_050, 4_500]);
  assert.equal(rows.at(-2), end);
  assert.equal(rows.at(-1)?.kind, 'sample');
});

test('同毫秒的委托与成交前各自封口，其他标的先写出的事件不被插队', t => {
  const { first, rows } = capture(t);
  first.book('xyz:MU'); first.book('io:MU');
  seconds(t, 4);
  const order = (coin: string) => first.frame('orderUpdates', [{ order: { coin, oid: 1, reduceOnly: false }, statusTimestamp: Date.now() }]);
  order('io:NVDA');
  t.mock.timers.tick(10);
  order('xyz:MU');
  t.mock.timers.tick(990);
  seconds(t, 2);
  first.frame('userFills', { user, isSnapshot: false, fills: [{ coin: 'xyz:MU', time: Date.now(), oid: 1, tid: 2,
    px: '100', sz: '1', fee: '0', startPosition: '0', closedPnl: '0', side: 'B' }] });
  assert.deepEqual(rows.filter(r => r.symbol === mu || r.coin === 'xyz:MU').map(r => [r.kind, r.observedAt, r.occurrences]), [
    ['sample', NOW, undefined], ['gap', NOW + 2_000, undefined], ['gap', NOW + 4_010, 2], ['order', NOW + 4_010, undefined],
    ['gap', NOW + 5_000, undefined], ['gap', NOW + 7_000, 2], ['fill', NOW + 7_000, undefined],
  ]);
  assert.ok(rows.every((row, i) => !i || Number(row.observedAt) >= Number(rows[i - 1].observedAt)));
});

test('巡检和全局缺口均作废此前的单腿，重复旧源帧不能补齐', t => {
  const { first, of } = capture(t);
  t.mock.timers.tick(1_900);
  first.book('xyz:MU');
  t.mock.timers.tick(100);
  first.book('io:MU');
  first.book('xyz:MU', NOW + 1_900);
  assert.equal(of('sample').length, 0);
  first.frame('error', {});
  first.book('xyz:MU');
  assert.equal(of('sample').length, 0);
  t.mock.timers.tick(1);
  first.book('io:MU');
  assert.equal(of('sample').length, 1);
});

test('回拨前结清重复缺口，断开、重连和停止都不跨段合并', t => {
  const { first, of, sockets, stop } = capture(t);
  seconds(t, 4);
  t.mock.timers.setTime(NOW + 2_500);
  first.book('xyz:MU');
  const merged = () => of('gap').filter(g => g.symbol === mu && g.occurrences);
  assert.deepEqual([merged()[0].firstObservedAt, merged()[0].lastObservedAt, merged()[0].observedAt], [NOW + 3_000, NOW + 4_000, NOW + 4_000]);
  assert.ok(of('gap').some(g => g.reason === 'clock_rollback' && g.observedAt === NOW + 2_500));
  seconds(t, 5);
  first.close();
  assert.equal(merged().length, 2);
  seconds(t, 1);
  sockets[1].onopen!();
  seconds(t, 4);
  stop(); stop();
  assert.deepEqual(merged().map(g => g.aAt), [null, NOW + 2_500, null]);
  assert.equal(merged()[2].occurrences, 2);
});
