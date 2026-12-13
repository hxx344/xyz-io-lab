import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportServer, parseMarketContext, PORT, progressServer, progressState, publicExecution, tailAddress } from '../src/reference-capture.ts';
import { listSegments, openSpool, readSegment } from '../src/reference-spool.ts';
import { sync } from '../tools/lab-sync.ts';
import { windowReport } from '../tools/lab-window.ts';
import { BRANCH, files, recorder, sha } from '../tools/lab-update.ts';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'xyz-record-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
}
const host = '100.72.1.1', peer = '100.72.1.2';

test('分片仅限指定接口、设备和请求方式，禁止路径穿越或转发头冒充', t => {
  const dir = fixture(t);
  assert.throws(() => exportServer(dir, 1, '0.0.0.0', peer));
  for (const addr of ['127.0.0.1', '100.63.1.1', '100.128.0.1', '100.69.0.256', 'localhost']) assert.equal(tailAddress(addr), false);
  const spool = openSpool(dir, 1);
  spool.write({ kind: 'connect' });
  spool.close();
  const server = exportServer(dir, 1, host, peer);
  const query = (url: string, remoteAddress = peer, method = 'GET', origin?: string) => {
    const req = { url, method, socket: { localAddress: host, remoteAddress },
      headers: { 'x-xyz-lab': '1', 'x-forwarded-for': peer, host: host + ':' + PORT, origin } };
    let data: unknown, status = 200;
    const res = { setHeader() {}, writeHead(n: number) { status = n; return res; }, end(b: unknown) { data = b; } };
    server.emit('request', req, res);
    return { status, data };
  };
  assert.equal(query('/v1/index', '100.72.1.3').status, 403);
  assert.equal(query('/v1/index', peer, 'GET', 'http://other').status, 403);
  assert.equal(query('/v1/index', peer, 'POST').status, 403);
  assert.equal(query('/v1/segments/../latest.json').status, 404);
  assert.equal(query('/v1/timing', '100.72.1.3').status, 403);
  assert.equal(query('/v1/timing', peer, 'POST').status, 403);
  assert.equal(query('/v1/timing?name=other').status, 404);
  assert.equal(query('/v1/timing/../report.bin').status, 404);
  assert.equal(query('/v1/timing/fills').status, 403);
  assert.equal(query('/v1/timing/fills', peer, 'POST').status, 403);
  assert.equal(query('/v1/timing/fills?at=1').status, 404);
  const { files: names } = JSON.parse(String(query('/v1/index').data));
  assert.equal(names.length, 1);
  assert.deepEqual(query('/v1/segments/' + names[0]).data, readSegment(dir, names[0]));
});

test('增量取回校验内容、拒绝错误清单和坏包，离线回放拒绝快照、迟到的标记与缺口', async t => {
  const dir = fixture(t);
  const src = join(dir, 'server'), spool = openSpool(src, 2);
  const now = Date.now(), fill = { kind: 'fill', price: 100, qty: 1, pos: 0, feeUsd: 0, realizedPnlUsd: 0, at: now };
  spool.write({ ...fill, coin: 'xyz:MU', isSnapshot: true, observedAt: now });
  for (const [i, coin] of ['xyz:MU', 'io:MU'].entries()) {
    spool.write({ ...fill, coin, side: i ? 'sell' : 'buy', isSnapshot: false, observedAt: now + 10, oid: i, tid: i });
    spool.write({ kind: 'order', observedAt: now + 10, at: now, coin, oid: i, reduceOnly: false });
  }
  // 同一时刻接收的标记也要按分片中的原始顺序处理。
  const at = now + 100;
  spool.write({ kind: 'sample', observedAt: at, receivedAt: at, t: at, decisionAt: at, symbol: 'xyz:MU|entropy:MU', ratio: 1,
    aReceivedAt: at - 5, bReceivedAt: at,
    aAt: at - 20, bAt: at - 10, aDepthAt: at - 20, bDepthAt: at - 10, aIndex: null, bIndex: null,
    aAsk0: 100, aBid0: 100, aAsk1k: 100, aBid1k: 100, bAsk0: 100, bBid0: 100, bAsk1k: 100, bBid1k: 100 });
  spool.write({ kind: 'gap', observedAt: at + 1, reason: 'restart' });
  spool.close();
  const names = listSegments(src);
  const index = (files: string[]) => Buffer.from(JSON.stringify({ at, version: 2, files, truncated: false }));
  const read = async (_host: string, path: string) => path === '/v1/index' ? index(names) : readFileSync(join(src, names[0]));
  await assert.rejects(sync(host, dir, async () => index(['../env'])), /清单/);
  await assert.rejects(sync(host, dir, async (_, path) => path === '/v1/index' ? index(names) : Buffer.from('bad')), /摘要/);
  const storage = join(dir, sha(host));
  rmdirSync(storage);
  symlinkSync(src, storage, process.platform === 'win32' ? 'junction' : 'dir');
  try { await assert.rejects(sync(host, dir, read), /缓存目录/); }
  finally { unlinkSync(storage); }
  const result = await sync(host, dir, read);
  assert.equal(result.received, 1);
  assert.equal((await sync(host, dir, read)).reused, 1);
  const window = windowReport(result.storage, 'MU', now, at + 1000);
  assert.deepEqual([window.snapshots, window.samples, window.lagMs.p95, window.orders.unknown], [1, 1, 20, 2]);
  assert.deepEqual([window.xyzLagMs.p95, window.ioLagMs.p95], [15, 10]);
  assert.equal(window.variants[0].entries, 1);
  assert.equal(window.variants[2].entries, 0);
  assert.equal(window.variants[0].netUsd, null);
});

test('同毫秒的在先盘口不可成交，编号跨时刻重复降级，未知标记单列', t => {
  const dir = fixture(t), spool = openSpool(dir, 2);
  const at = Date.now();
  spool.write({ kind: 'sample', observedAt: at, receivedAt: at, t: at, decisionAt: at, symbol: 'xyz:MU|entropy:MU', ratio: 1,
    aReceivedAt: at, bReceivedAt: at, aAt: at, bAt: at, aDepthAt: at, bDepthAt: at, aIndex: null, bIndex: null,
    aAsk0: 100, aBid0: 100, aAsk1k: 100, aBid1k: 100, bAsk0: 100, bBid0: 100, bAsk1k: 100, bBid1k: 100 });
  for (const [i, coin] of ['xyz:MU', 'io:MU'].entries()) {
    spool.write({ kind: 'order', coin, at, observedAt: at, oid: i, reduceOnly: null });
    for (const time of [at, at + 50]) {
      spool.write({ kind: 'fill', coin, at: time, observedAt: time, pos: 0, qty: 1, price: 100, feeUsd: 0, realizedPnlUsd: 0,
        side: i ? 'sell' : 'buy', isSnapshot: false, oid: i, tid: i });
    }
  }
  spool.close();
  const r = windowReport(dir, 'MU', at, at + 100);
  assert.equal(r.variants[0].entries, 0);
  assert.equal(r.variants[0].netUsd, null);
  assert.equal(r.unknownUpdates, 2);
  assert.ok(r.gaps >= 2);
});

test('采集启动核实签名和内容，坏版退回旧版并在停止时封口', async t => {
  const dir = fixture(t);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const bundle = (version: number, broken = false) => {
    const sources = Object.fromEntries(files.map(f => [f, '']));
    sources['reference-capture.ts'] = "import { writeFileSync } from 'node:fs';export function startCapture(dir, n, ready) {return () => { if(n === 1) ready(); writeFileSync(dir+'.closed',String(n)); }}";
    if (broken) sources['reference-capture.ts'] = 'export function startCapture(){ throw Error("stream failed") }';
    const hashes = Object.fromEntries(files.map(name => [name, sha(sources[name])]));
    const body = JSON.stringify({ channel: BRANCH, version, commit: '3'.repeat(40), hashes });
    return { release: { body, signature: sign(null, Buffer.from(body), privateKey).toString('base64') }, sources };
  };
  const active = bundle(2);
  active.sources['reference-capture.ts'] += ';throw Error()';
  const file = join(dir, 'versions.json');
  writeFileSync(file, JSON.stringify({ highest: 2, active }));
  await assert.rejects(recorder(dir, publicKey));
  writeFileSync(file, JSON.stringify({ highest: 2, active, previous: bundle(1) }));
  const stop = await recorder(dir, publicKey);
  assert.equal(existsSync(join(dir, 'segments.closed')), false);
  stop();
  assert.equal(readFileSync(join(dir, 'segments.closed'), 'utf8'), '1');
  for (const version of [2, 3]) {
    // 模拟已返回关闭函数，但尚未封口首个正常样本便崩溃。观察版本仍照常前进。
    writeFileSync(file, JSON.stringify({ highest: version, active: bundle(version), previous: bundle(version - 1) }));
    const failed = await recorder(dir, publicKey);
    writeFileSync(join(dir, 'capture-failed'), String(version));
    failed();
    const recover = await recorder(dir, publicKey);
    recover();
    assert.equal(readFileSync(join(dir, 'segments.closed'), 'utf8'), '1');
  }
  rmSync(join(dir, 'capture-failed'));
  for (const version of [2, 3]) {
    writeFileSync(file, JSON.stringify({ highest: version, active: bundle(version, true), previous: bundle(version - 1, version === 3) }));
    const end = await recorder(dir, publicKey);
    rmSync(join(dir, 'segments.closed'));
    end();
    assert.equal(readFileSync(join(dir, 'segments.closed'), 'utf8'), '1');
  }
  // r5 观察失败回退到 r4 后不再有 previous，但 r4 曾在未封口时异步崩溃。
  const good = join(dir, 'capture-good.json');
  writeFileSync(file, JSON.stringify({ highest: 5, active: bundle(4) }));
  writeFileSync(good, JSON.stringify(bundle(3)));
  writeFileSync(join(dir, 'capture-failed'), '4');
  (await recorder(dir, publicKey))();
  assert.equal(readFileSync(join(dir, 'segments.closed'), 'utf8'), '3');
  // 唯一其他副本毁损时不加载坏内容，允许最后再尝试一次已验签的 r4。
  writeFileSync(good, JSON.stringify(active));
  (await recorder(dir, publicKey))();
  assert.equal(readFileSync(join(dir, 'segments.closed'), 'utf8'), '4');
});

test('GET /v1/shadow 仅限专网对端、不含地址、拒绝回环，且支持 shadow-v1.json 持久化和 metaAndAssetCtxs 解析', t => {
  const dir = fixture(t);
  const spool = openSpool(dir, 18);
  spool.write({ kind: 'connect' });
  spool.close();
  const state = progressState(dir, 18, spool.reader);
  const now = Date.now();
  state.shadow.onTick({
    symbol: 'NVDA', observedAt: now, aAt: now, bAt: now, aReceivedAt: now, bReceivedAt: now,
    aBid0: 100, aAsk0: 100.01, aBid0Sz: 5, aAsk0Sz: 5, aBid1k: 100, aAsk1k: 100.01,
    bBid0: 100, bAsk0: 100.01, bBid0Sz: 5, bAsk0Sz: 5, bBid1k: 100, bAsk1k: 100.01,
    book: 'l2', context: null,
  });
  state.saveShadow();
  assert.equal(existsSync(join(dir, 'shadow-v1.json')), true);
  const reloaded = progressState(dir, 18, spool.reader);
  assert.equal(reloaded.shadow.view(now).restarts, 1);
  assert.equal(reloaded.shadow.view(now).ticks, 1);

  const server = exportServer(dir, 18, host, peer, spool.reader, undefined, reloaded);
  const query = (url: string, remoteAddress = peer, method = 'GET') => {
    const req = { url, method, socket: { localAddress: host, remoteAddress },
      headers: { 'x-xyz-lab': '1', host: host + ':' + PORT } };
    let data: unknown, status = 200;
    const res = { setHeader() {}, writeHead(n: number) { status = n; return res; }, end(b: unknown) { data = b; } };
    server.emit('request', req, res);
    return { status, data };
  };
  assert.equal(query('/v1/shadow', '100.72.1.3').status, 403);
  assert.equal(query('/v1/shadow', peer, 'POST').status, 403);
  const ok = query('/v1/shadow');
  assert.equal(ok.status, 200);
  const body = String(ok.data);
  assert.ok(!body.includes('0x'));
  const parsed = JSON.parse(body);
  assert.equal(parsed.policy, 'carry-v2');
  assert.equal(parsed.conservative.symbols.length, 11);

  // 回环 progressServer 绝不开放 /v1/shadow
  const localSrv = progressServer(reloaded);
  let localStatus = 200;
  localSrv.emit('request', {
    url: '/v1/shadow', method: 'GET',
    socket: { localAddress: '127.0.0.1', remoteAddress: '127.0.0.1' },
    headers: { 'x-xyz-lab': '1', host: '127.0.0.1:18744' },
  }, { setHeader() {}, writeHead(n: number) { localStatus = n; return this; }, end() {} });
  assert.equal(localStatus, 403);

  // metaAndAssetCtxs 解析
  const ctxs = parseMarketContext(
    [{ universe: [{ name: 'xyz:NVDA', onlyIsolated: false, growthMode: 'enabled' }, { name: 'xyz:MU' }] },
      [{ markPx: '120.5', oraclePx: '120.4', funding: '0.0001' }, { markPx: '0', oraclePx: '-5', funding: '0' }]],
    [{ universe: [{ name: 'io:NVDA', marginMode: 'noCross' }] }, [{ markPx: '120.6', oraclePx: '120.5', funding: '0.00025' }]],
    ['NVDA', 'MU'],
    now,
  );
  assert.equal(ctxs.size, 2);
  const nv = ctxs.get('NVDA')!;
  assert.deepEqual([nv.aOracle, nv.bOracle, nv.aFund, nv.bFund, nv.aIsolated, nv.bIsolated, nv.aGrowth],
    [120.4, 120.5, 0.0001, 0.00025, false, true, true]);
  const muCtx = ctxs.get('MU')!;
  assert.deepEqual([muCtx.aMark, muCtx.aOracle, muCtx.aFund], [null, null, 0]);
});

test('publicExecution 支持 carry-v2 5 档、负平仓底线、可选资费垫/延迟字段并拒绝非法输入', () => {
  const now = Date.now();
  const base = {
    schema: 1, at: now - 100, symbol: 'AAPL', state: 'holding', reason: 'holding_for_funding', checkedAt: now - 200,
    rolling: {
      policy: 'carry-v2', samples: 50_000, sourceAt: now - 150, book: 'l2', sellXyz: -1.5, buyXyz: 4.8,
      since: now - 600_000, peakSell: 3.0, peakBuy: 7.5, reached: 10, cost: 2, moved: 1, submitted: 4,
      fairBasisBp: 0.35, sigmaBp: 1.9, carryBph: 2.2, minsToSettle: 10.5, settleCushionBp: 2.2,
      holdingForFunding: true, confirmCount: 2, cbUntil: now + 15_000, liqDistPct: 24.5,
      prepMs: { last: 9.1, p50: 8.4 },
    },
    side: 'buyXyz', layers: 5, bands: { open: [4.2, 5.5, 6.8, 8.1, 9.4], close: [2.0, 1.7, 1.4, 0.2, -0.8] },
    cycles: 12, xyzQty: 2.5, ioQty: -2.5, cashUsdc: 1.2, feeUsdc: 0.5, fundingUsdc: 0.3,
    expectedRebateUsdc: 0.32, selfUsdc: 0.2, referralUsdc: 0.12, receivedUsdc: null,
    lastAction: 'open', lastAt: now - 1000,
  };
  assert.deepEqual(publicExecution(base, now), base);
  assert.equal(publicExecution({ ...base, layers: 6 }, now), null);
  assert.equal(publicExecution({ ...base, rolling: { ...base.rolling, extra: 1 } }, now), null);
  assert.equal(publicExecution({ ...base, rolling: { ...base.rolling, prepMs: { last: 1, p50: 2, bad: 3 } } }, now), null);
  assert.equal(publicExecution({ ...base, rolling: { ...base.rolling, cbUntil: now + 90_000_000 } }, now), null);
});
