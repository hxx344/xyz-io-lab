import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { listSegments, openSpool, readSegment } from '../src/reference-spool.ts';
import { windowReport } from '../tools/lab-window.ts';
import { makeTempDir } from './helpers/temp-dir.ts';
import { deflateRawSync, gunzipSync } from 'node:zlib';
import { validTelemetry } from '../src/reference-capture.ts';
import { startStream } from '../src/reference-stream.ts';

const NOW = 1_800_000_000_000;
const user = '0x' + 'a'.repeat(40);
const level = (px: string, sz = '20') => ({ px, sz, n: 1 });
const levels = [[level('100', '2'), level('99')], [level('101')]];

function capture(t: TestContext, stuck?: () => void, onMetrics?: Parameters<typeof startStream>[3], compare = false,
  reference: string | null = user) {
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
  const stop = startStream(reference, row => rows.push(row), stuck, onMetrics, compare);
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

function dual(t: TestContext) {
  const metrics: Record<string, unknown>[] = [];
  const fixture = capture(t, undefined, m => metrics.push(m), true);
  const shadow = fixture.sockets[1];
  shadow.onopen!();
  const snapshot = (coin: string, time = Date.now(), depth = levels) =>
    shadow.frame('l2', { s: { coin, time, levels: depth } });
  const report = () => {
    const latest = metrics.at(-1)!;
    assert.ok(validTelemetry({ spool: { segments: 4096 }, stream: latest }));
    return JSON.parse(JSON.stringify(latest)).comparison;
  };
  return { ...fixture, metrics, shadow, snapshot, report };
}
const noChanges = (c: string, t = Date.now()) => ({ c, t, r: [[], []], l: [[], []] });
const zipped = (packet: unknown) => deflateRawSync(JSON.stringify(packet)).toString('base64');

test('独立执行器只读 NVDA 两腿，两路核实改善后才能切换增量', t => {
  const { first, sockets, of } = capture(t,undefined,undefined,true,null);
  const shadow = sockets[1];
  shadow.onopen!();
  const coins = ['xyz:NVDA','io:NVDA'];
  assert.deepEqual(first.sent.map(s=>s.subscription),coins.map(coin=>({type:'l2Book',coin})));
  assert.deepEqual(shadow.sent.map(s=>s.subscription),coins.map(c=>({type:'l2',c})));
  first.book('xyz:MU'); first.book('io:MU');
  for (const coin of coins) { first.book(coin); shadow.frame('l2',{s:{coin,time:NOW,levels}}); }
  for (let i=1;i<=4;i++) {
    seconds(t,1);
    if(i<4) for(const coin of coins) first.book(coin);
    for (const coin of coins) shadow.frame('l2',{u:noChanges(coin)});
  }
  assert.deepEqual(of('sample').map(s=>s.bookSource),Array(4).fill('l2Book'));
  t.mock.timers.tick(1);
  shadow.frame('l2',{u:noChanges(coins[0])});
  assert.equal(of('sample').at(-1)?.bookSource,'l2');
  assert.ok(of('sample').every(s=>s.symbol==='xyz:NVDA|entropy:NVDA'));
});

test('对照连接只读十四腿，删旧下标后按价更新，双向乱序到达仅按同源毫秒比对', t => {
  const { shadow, first, snapshot, of, report, rows } = dual(t);
  assert.equal(shadow.sent.length, 14);
  assert.deepEqual(shadow.sent, first.sent.slice(2).map(({ subscription: s }) =>
    ({ method: 'subscribe', subscription: { type: 'l2', c: s.coin } })));
  const base = [[level('100'), level('99'), level('98'), level('97')], [level('101'), level('102')]];
  first.frame('l2Book', { time: NOW, coin: 'xyz:MU', levels: base });
  snapshot('xyz:MU', NOW, base);
  snapshot('io:MU');
  first.book('io:MU');
  t.mock.timers.tick(1100);
  const changed = [[level('100', '5'), level('99.5'), level('98')], [level('101'), level('102', '10')]];
  const packet = { c: 'xyz:MU', t: Date.now(), r: [[1, 3], []],
    l: [[{ p: '99.5', s: '20' }, { p: '100.0', s: '5' }], [{ p: '102', s: '10' }]] };
  shadow.frame('l2', { c: zipped(packet) });
  first.frame('l2Book', { time: Date.now(), coin: 'xyz:MU', levels: changed });
  first.book('io:MU');
  shadow.frame('l2', { u: noChanges('io:MU') });
  assert.equal(of('sample').length, 2);
  t.mock.timers.tick(1100);
  shadow.frame('l2', { u: noChanges('io:MU') });
  first.book('io:MU', Date.now() - 1);
  t.mock.timers.tick(12_800);
  const c = report(), a = c.legs['xyz:MU'], b = c.legs['io:MU'];
  assert.deepEqual([a.initial.full, a.checked.exact, a.checked.best, a.checked.full, a.checked.sameDepth], [1, 1, 1, 1, 1]);
  assert.deepEqual([b.checked.exact, b.checked.full, c.plain, c.compressed, c.errors.resets], [1, 1, 2, 1, 0]);
  assert.deepEqual(c.pairs.MU, { l2: 2, l2Book: 2 });
  assert.ok(!JSON.stringify(c).includes(user));
  assert.ok(!JSON.stringify(rows).includes('comparison'));
});

test('缺少基线使对照失效，主连接不清空半边盘口', t => {
  const { shadow, first, sockets, snapshot, of, stop } = dual(t);
  first.book('xyz:MU');
  shadow.frame('l2', { u: noChanges('xyz:MU') });
  assert.ok(shadow.closed);
  snapshot('io:MU'); // 已退役
  first.book('io:MU');
  assert.equal(of('sample').length, 1);
  assert.deepEqual(of('gap'), []);
  seconds(t, 3);
  const second = sockets[2];
  second.onopen!();
  second.frame('l2', { u: noChanges('io:MU') });
  assert.ok(second.closed);
  stop();
  seconds(t, 60);
  assert.equal(sockets.length, 3);
});

for (const [why, change] of Object.entries({
  '坏压缩': { c: 'broken@@' },
  '解压超限': { c: zipped({ ...noChanges('xyz:MU', NOW + 1), padding: 'x'.repeat(70000) }) },
  '重复删除': { u: { ...noChanges('xyz:MU', NOW + 1), r: [[1, 1], []] } },
  '删除越界': { u: { ...noChanges('xyz:MU', NOW + 1), r: [[2], []] } },
  '交叉': { u: { ...noChanges('xyz:MU', NOW + 1), l: [[{ p: '102', s: '1' }], []] } },
  '数量为零': { u: { ...noChanges('xyz:MU', NOW + 1), l: [[{ p: '100', s: '0' }], []] } },
  '旧时间': { u: noChanges('xyz:MU', NOW - 1) },
  '重复时间': { u: noChanges('xyz:MU', NOW) },
  '未来时间': { u: noChanges('xyz:MU', NOW + 2) },
})) test('对照丢弃异常增量并重新订阅 ' + why, t => {
  const { shadow, snapshot, first, of } = dual(t);
  snapshot('xyz:MU');
  t.mock.timers.tick(1);
  shadow.frame('l2', change);
  assert.ok(shadow.closed);
  assert.ok(!first.closed);
  assert.deepEqual(of('gap'), []);
});

test('同源盘口数量不一致即使穿档价相同也中断旁路，主流仍按原快照写入', t => {
  const { first, shadow, snapshot, of, report } = dual(t);
  snapshot('xyz:MU');
  t.mock.timers.tick(1);
  first.book('xyz:MU');
  shadow.frame('l2', { u: { ...noChanges('xyz:MU'), l: [[], [{ p: '101', s: '21' }]] } });
  first.book('io:MU');
  assert.equal(of('sample').length, 1);
  assert.ok(shadow.closed);
  t.mock.timers.tick(14999);
  const c = report(), counts = c.legs['xyz:MU'].checked;
  assert.deepEqual([c.errors.mismatch, counts.exact, counts.best, counts.full, counts.sameDepth], [1, 1, 0, 0, 1]);
});

test('对照首个一秒巡检不能拆开两腿，开通未满两秒时与原流口径相同', t => {
  const { first, snapshot, report } = dual(t);
  t.mock.timers.tick(950);
  first.book('xyz:MU'); snapshot('xyz:MU');
  t.mock.timers.tick(100);
  first.book('io:MU'); snapshot('io:MU');
  t.mock.timers.tick(13_950);
  assert.deepEqual(report().pairs.MU, { l2Book: 1, l2: 1 });
});

for (const mainFirst of [false, true]) test('同源冲突不贡献有效配对，旧流先到=' + mainFirst, t => {
  const { first, snapshot, report, shadow } = dual(t);
  first.book('xyz:MU'); snapshot('xyz:MU');
  if (mainFirst) first.book('io:MU');
  snapshot('io:MU', NOW, [[level('100', '20')], [level('101')]]);
  if (!mainFirst) first.book('io:MU');
  assert.ok(shadow.closed);
  seconds(t, 15);
  const c = report();
  assert.equal(c.errors.mismatch, 1);
  assert.equal(c.legs['io:MU'].l2.usable, 0);
  assert.deepEqual(c.pairs.MU, { l2Book: 1, l2: 0 });
});

test('增量链不因过期中断，过期、深度不足、双腿错时、每秒限频均不产生假样本', t => {
  const { first, shadow, snapshot, report, metrics, of } = dual(t);
  first.frame('userFills', { user, fills: [] });
  snapshot('xyz:MU', NOW - 2000);
  snapshot('io:MU', NOW - 1000);
  const diff = (coin: string, at: number) => shadow.frame('l2', { u: noChanges(coin, at) });
  diff('xyz:MU', NOW - 1999);
  diff('io:MU', NOW);
  diff('xyz:MU', NOW);
  t.mock.timers.tick(1);
  diff('xyz:MU', NOW + 1);
  diff('io:MU', NOW + 1);
  snapshot('xyz:EWY', NOW, [[level('100', '9')], [level('101')]]);
  snapshot('io:EWY');
  snapshot('xyz:DRAM', NOW - 1100);
  snapshot('io:DRAM');
  t.mock.timers.tick(14_999);
  const c = report();
  assert.deepEqual([c.pairs.MU.l2, c.pairs.EWY.l2, c.pairs.DRAM.l2, c.pairs.MU.l2Book], [1, 0, 0, 0]);
  assert.equal(c.legs['xyz:MU'].l2.fresh, 3);
  assert.equal(c.legs['xyz:EWY'].l2.usable, 0);
  assert.equal(of('sample').length, 0);
  const firstBucket = JSON.stringify(metrics[0]);
  first.book('xyz:MU');
  diff('xyz:MU', Date.now()); diff('io:MU', Date.now());
  seconds(t, 15);
  assert.equal(report().pairs.MU.l2, 2);
  assert.equal(JSON.stringify(metrics[0]), firstBucket);
});

function qualified(t: TestContext, split = false) {
  const f = dual(t), { first, shadow, snapshot, of } = f;
  first.frame('userFills', { user, fills: [] });
  const diff = (key: string, at = Date.now()) => shadow.frame('l2', { u: noChanges(key, at) });
  const both = () => { diff('xyz:MU'); diff('io:MU'); };
  first.book('xyz:MU'); first.book('io:MU');
  snapshot('xyz:MU'); snapshot('io:MU');
  for (let i = 0; i < 3; i++) {
    seconds(t, 1);
    first.book('xyz:MU'); first.book('io:MU');
    both();
  }
  // 两腿三次增量都命中，数量尚未改善。
  assert.equal(of('gap').filter(x => x.reason === 'l2_start').length, 0);
  t.mock.timers.tick(split ? 1950 : 1000);
  both();
  assert.equal(of('gap').filter(x => x.reason === 'l2_start').length, 1);
  assert.deepEqual(of('sample').map(x => x.bookSource), Array(4).fill('l2Book'));
  // 触发切源的 IO 是新半边，此前的 XYZ 不能复用。
  t.mock.timers.tick(split ? 100 : 1);
  diff('xyz:MU');
  assert.equal(of('sample').at(-1)?.bookSource, 'l2');
  return { ...f, diff, both };
}

test('切换后的两条新腿跨过巡检仍能配对，时间保留实际接收值', t => {
  const { of } = qualified(t, true);
  const sample = of('sample').at(-1)!;
  assert.deepEqual([sample.aReceivedAt, sample.bReceivedAt, sample.t], [NOW + 5050, NOW + 4950, NOW + 5050]);
  assert.deepEqual(of('gap').filter(g => g.symbol === mu).map(g => g.reason), ['l2_start']);
});

test('准入分腿核实，单腿证据不足不能靠另一腿或首幅凑数', t => {
  const { first, shadow, snapshot, of, report } = dual(t);
  first.book('xyz:MU'); first.book('io:MU');
  snapshot('xyz:MU'); snapshot('io:MU');
  for (let i = 1; i <= 6; i++) {
    seconds(t, 1);
    first.book('xyz:MU');
    if (i < 3) first.book('io:MU');
    shadow.frame('l2', { u: noChanges('xyz:MU') });
    shadow.frame('l2', { u: noChanges('io:MU') });
  }
  seconds(t, 9);
  const c = report();
  assert.ok(c.pairs.MU.l2 > c.pairs.MU.l2Book);
  assert.deepEqual([c.routing.MU.xyzMatches, c.routing.MU.ioMatches, c.routing.MU.primary], [6, 2, 0]);
  assert.ok(of('sample').every(x => x.bookSource === 'l2Book'));
});

test('增量主源只写同源双腿，旧流不干扰巡检，实际计数独立于候选', t => {
  const { both, first, of, report, shadow } = qualified(t);
  for (let i = 0; i < 10; i++) {
    seconds(t, 1);
    both();
    if (!i) { first.book('xyz:MU'); first.book('io:MU'); }
  }
  first.book('xyz:EWY'); first.book('io:EWY');
  assert.equal(of('sample').at(-1)?.bookSource, 'l2Book');
  assert.deepEqual(of('gap').filter(g => g.symbol === mu).map(g => g.reason), ['l2_start']);
  seconds(t, 1);
  const c = report(), m = c.routing.MU;
  assert.deepEqual([m.primary, m.l2, m.l2Book, m.blocked], [1, 11, 4, 0]);
  assert.equal(c.pairs.MU.l2Book, 5);
  assert.equal(of('sample').filter(s => s.symbol === mu).length, m.l2 + m.l2Book);
  assert.ok(!shadow.closed);
});

test('单腿静默两秒后只用完整新快照，增量恢复时不挪用旧腿', t => {
  const { diff, first, of } = qualified(t);
  seconds(t, 1); diff('xyz:MU');
  seconds(t, 1);
  first.book('io:MU');
  assert.equal(of('sample').length, 5);
  first.book('xyz:MU');
  assert.equal(of('sample').length, 6);
  assert.equal(of('sample').at(-1)?.bookSource, 'l2Book');
  assert.ok(of('gap').some(x => x.reason === 'l2_fallback'));
  seconds(t, 1);
  diff('xyz:MU');
  assert.equal(of('sample').length, 6);
  diff('io:MU');
  assert.equal(of('sample').length, 6);
  t.mock.timers.tick(1);
  diff('xyz:MU');
  assert.equal(of('sample').at(-1)?.bookSource, 'l2');
});

test('坏增量撤掉半边，回退不复用已采源时，旧连接回调失效，重连不能继承准入', t => {
  const { shadow, first, of, diff, sockets, report } = qualified(t);
  seconds(t, 1); diff('xyz:MU');
  shadow.frame('l2', { c: 'broken@@' });
  assert.ok(shadow.closed);
  first.book('io:MU'); first.book('xyz:MU');
  assert.equal(of('sample').length, 5);
  t.mock.timers.tick(1); first.book('xyz:MU');
  assert.equal(of('sample').at(-1)?.bookSource, 'l2Book');
  seconds(t, 3);
  const next = sockets.at(-1)!;
  assert.notEqual(next, shadow);
  next.onopen!();
  for (const coin of ['xyz:MU', 'io:MU']) {
    next.frame('l2', { s: { coin, time: Date.now(), levels } });
    diff(coin);
  }
  seconds(t, 7);
  assert.equal(of('sample').length, 6);
  const c = report();
  assert.deepEqual([c.routing.MU.primary, c.routing.MU.xyzMatches, c.errors.invalid], [0, 0, 1]);
});

test('账户连接断开后不写增量，重连前收到的半边不能进入新样本', t => {
  const { first, both, sockets, of, report } = qualified(t);
  first.onerror!();
  seconds(t, 1); both();
  const next = sockets.at(-1)!;
  next.onopen!();
  seconds(t, 1); both();
  assert.equal(of('sample').length, 5);
  next.book('xyz:MU'); next.book('io:MU');
  assert.equal(of('sample').at(-1)?.bookSource, 'l2Book');
  seconds(t, 9);
  assert.equal(report().routing.MU.primary, 0);
});

test('迟到同源冲突锁定标的，区间缺口能跨分片使原样本窗口失效', t => {
  const { first, rows, of, report, shadow } = qualified(t);
  const at = Date.now(), n = rows.length;
  t.mock.timers.tick(100);
  first.frame('l2Book', { coin: 'xyz:MU', time: at, levels: [[level('100')], [level('101')]] });
  assert.ok(shadow.closed);
  const g = of('gap').find(g => g.reason === 'l2_conflict')!;
  assert.deepEqual([g.firstObservedAt, g.lastObservedAt, g.observedAt], [at, at + 100, at + 100]);
  const dir = makeTempDir('lab-l2-', t);
  const a = openSpool(dir, 10); a.write(rows[n - 1]); a.close();
  const b = openSpool(dir, 10); b.write(g); b.close();
  const result = windowReport(dir, 'MU', at, at + 1);
  assert.deepEqual([result.samples, result.gaps], [1, 1]);
  seconds(t, 11);
  const c = report();
  assert.deepEqual([c.errors.mismatch, c.routing.MU.blocked, c.routing.MU.primary], [1, 1, 0]);
});

test('增量先发现墙钟回拨也清空正式盘口并退出增量', t => {
  const { shadow, of, diff } = qualified(t);
  t.mock.timers.setTime(NOW + 3900);
  diff('xyz:MU');
  assert.ok(shadow.closed);
  assert.equal(of('gap').filter(g => g.reason === 'clock_rollback').length, 1);
  assert.equal(of('sample').length, 5);
});

test('增量主源写入失败不能被当成坏包吞下', t => {
  const { both, rows, shadow } = qualified(t);
  seconds(t, 1);
  const push = rows.push;
  rows.push = () => { throw Error('spool write failed'); };
  try { assert.throws(both, /spool write failed/); } finally { rows.push = push; }
  assert.ok(!shadow.closed);
});

for (const event of ['disconnect', 'burst', 'account']) test('已写样本在有效期内保留独立同源核验 ' + event, t => {
  const { first, of, diff, sockets, shadow, report } = qualified(t);
  const at = Date.now();
  let main = first;
  if (event === 'burst') {
    for (let i = 0; i < 20; i++) { t.mock.timers.tick(4); diff('xyz:MU'); }
  } else if (event === 'disconnect') {
    t.mock.timers.tick(20);
    shadow.onclose!();
  } else {
    first.onclose!();
    seconds(t, 1);
    main = sockets.at(-1)!;
    main.onopen!();
  }
  t.mock.timers.tick(100);
  main.frame('l2Book', { coin: 'xyz:MU', time: at, levels: [[level('100')], [level('101')]] });
  const mark = of('gap').find(g => g.reason === 'l2_conflict');
  assert.deepEqual([mark?.firstObservedAt, mark?.lastObservedAt], [at, Date.now()]);
  seconds(t, 4);
  const next = sockets.at(-1)!;
  next.onopen!();
  assert.equal(next.sent.length, 12);
  assert.ok(next.sent.every(x => !JSON.stringify(x).includes(':MU')));
  next.frame('l2', { s: { coin: 'xyz:EWY', time: Date.now(), levels } });
  seconds(t, 7);
  const c = report();
  assert.deepEqual([c.errors.mismatch, c.errors.resets, c.routing.MU.blocked, c.legs['xyz:EWY'].snapshots], [1, 1, 1, 1]);
});

test('先开的快照连接的限频不能影响共同观察期，两路均可配四组时不切换', t => {
  const reports: Record<string, unknown>[] = [];
  const { first, sockets, of } = capture(t, undefined, x => reports.push(x), true);
  const shadow = sockets[1];
  first.book('xyz:MU'); first.book('io:MU');
  t.mock.timers.tick(100);
  shadow.onopen!();
  for (const coin of ['xyz:MU', 'io:MU']) {
    first.book(coin);
    shadow.frame('l2', { s: { coin, time: Date.now(), levels } });
  }
  for (let i = 0; i < 3; i++) {
    seconds(t, 1);
    for (const coin of ['xyz:MU', 'io:MU']) {
      first.book(coin);
      shadow.frame('l2', { u: noChanges(coin) });
    }
  }
  t.mock.timers.tick(1);
  shadow.frame('l2', { u: noChanges('xyz:MU') });
  assert.equal(of('gap').filter(g => g.reason === 'l2_start').length, 0);
  seconds(t, 12);
  const { routing, pairs } = JSON.parse(JSON.stringify(reports[0])).comparison;
  assert.deepEqual(pairs.MU, { l2Book: 5, l2: 4 });
  assert.equal(routing.MU.l2Book, 4);
});

test('第 6 可选参数支持 Expand11、250ms 落盘、PairContext 附着与 0ms onBook 推送', t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval', 'setTimeout'], now: NOW });
  const original = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket')!;
  const sockets: { onopen?: () => void; onmessage?: (e: { data: string }) => void; sent: { method: string; subscription?: { type: string; coin?: string; c?: string } }[]; close(): void; frame(ch: string, d: unknown): void }[] = [];
  class Socket {
    onopen?: () => void;
    onclose?: () => void;
    onerror?: () => void;
    onmessage?: (e: { data: string }) => void;
    sent: { method: string; subscription?: { type: string; coin?: string; c?: string } }[] = [];
    static CLOSED = 3;
    readyState = 1;
    constructor() { sockets.push(this); }
    close() { this.onclose?.(); }
    send(payload: string) { this.sent.push(JSON.parse(payload)); }
    frame(channel: string, data: unknown) { this.onmessage?.({ data: JSON.stringify({ channel, data }) }); }
  }
  Object.defineProperty(globalThis, 'WebSocket', { value: Socket, configurable: true });
  t.after(() => { Object.defineProperty(globalThis, 'WebSocket', original); });

  const rows: Record<string, unknown>[] = [];
  const ticks: unknown[] = [];
  const ctxMap = new Map([['AAPL', {
    at: NOW, aMark: 200.1, bMark: 200.2, aOracle: 200.0, bOracle: 200.05,
    aFund: 0.0001, bFund: 0.0003, aIsolated: false, bIsolated: true, aGrowth: true, bGrowth: true,
  }]]);
  const stop = startStream(user, r => rows.push(r), undefined, undefined, false, {
    symbols: ['NVDA', 'AAPL'],
    sampleIntervalMs: 250,
    context: () => ctxMap,
    onBook: tick => ticks.push(tick),
  });
  t.after(stop);
  const ws = sockets[0];
  ws.onopen!();
  const coins = ws.sent.filter(m => m.subscription?.type === 'l2Book').map(m => m.subscription!.coin).sort();
  assert.deepEqual(coins, ['io:AAPL', 'io:NVDA', 'xyz:AAPL', 'xyz:NVDA']);

  ws.frame('l2Book', { coin: 'xyz:AAPL', time: NOW, levels });
  ws.frame('l2Book', { coin: 'io:AAPL', time: NOW, levels });
  assert.equal(ticks.length, 1);
  assert.equal(rows.filter(r => r.kind === 'sample').length, 1);
  const s = rows.find(r => r.kind === 'sample')!;
  assert.deepEqual([s.aIndex, s.bIndex, s.aFund, s.bFund, s.aBid0Sz, s.bAsk0Sz], [200.0, 200.05, 0.0001, 0.0003, 2, 20]);

  // 50ms 后单腿推进：onBook 立即 0ms 触发，但 sample 受 250ms 限频暂不落盘
  t.mock.timers.tick(50);
  ws.frame('l2Book', { coin: 'xyz:AAPL', time: NOW + 50, levels });
  assert.equal(ticks.length, 2);
  assert.equal(rows.filter(r => r.kind === 'sample').length, 1);

  // 满 250ms 且双腿刷新：sample 落盘第 2 条
  t.mock.timers.tick(200);
  ws.frame('l2Book', { coin: 'xyz:AAPL', time: NOW + 250, levels });
  ws.frame('l2Book', { coin: 'io:AAPL', time: NOW + 250, levels });
  assert.equal(rows.filter(r => r.kind === 'sample').length, 2);
});
