import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { linkSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { makeTempDir } from './helpers/temp-dir.ts';
import { archiveSegments, hotBytes, readWindow, syncLock, type LabRow } from '../tools/lab-archive.ts';
import { windowReport, windowReports } from '../tools/lab-window.ts';
import { listSegments, openSpool } from '../src/reference-spool.ts';

const T = Date.now();
const quote = (sym: string, t: number) => ({
  kind: 'sample', symbol: 'xyz:' + sym + '|entropy:' + sym, t, receivedAt: t, decisionAt: t, observedAt: t,
  aAt: t, aDepthAt: t, aReceivedAt: t, aAsk0: 101, aBid0: 100, aAsk1k: 101, aBid1k: 100, aIndex: null,
  bAt: t, bDepthAt: t, bReceivedAt: t, bAsk0: 100, bBid0: 99, bAsk1k: 100, bBid1k: 99, bIndex: null, ratio: 1,
});

test('冷热回放一致，跨标的、同毫秒和缺失字段保持原始顺序，窄窗口只解压相交片', t => {
  const dir = makeTempDir('lab-index-', t);
  const spool = openSpool(dir, 2);
  const at = T + 60000;
  spool.write(quote('MU', T));
  for (const [i, coin] of ['xyz:MU', 'io:MU'].entries()) {
    spool.write({ kind: 'order', observedAt: at, at, coin, oid: i, reduceOnly: false });
    spool.write({ kind: 'fill', coin, observedAt: at, at, isSnapshot: false, oid: i, tid: i, pos: 0, qty: 1, price: 100,
      feeUsd: 0, realizedPnlUsd: 0, side: i ? 'sell' : 'buy' });
  }
  spool.write(quote('MU', at + 1));
  spool.write(quote('NVDA', at + 2));
  spool.write({ kind: 'gap', symbol: 'xyz:NVDA|entropy:NVDA', observedAt: at + 3 });
  spool.write(quote('MU', at + 60000));
  spool.close();
  const symbols = ['MU', 'NVDA'];
  const before = symbols.map(s => windowReport(dir, s, at, at + 100));
  assert.equal(before[0].variants[2].entries, 1);
  assert.deepEqual(before.map(r => r.gaps), [0, 1]);
  assert.equal(archiveSegments(dir).added, 3);
  const current = windowReports(dir, symbols, at, at + 100);
  assert.deepEqual(current.reports, before);
  assert.deepEqual(current.scan, { indexed: 1, decoded: 1, rows: 7 });
  const names = listSegments(dir);
  const result = archiveSegments(dir, { targetBytes: 0, retained: new Set([names[2]]) });
  assert.deepEqual([result.added, result.released, result.hotBytes], [0, 2, statSync(join(dir, names[2])).size]);
  assert.deepEqual(listSegments(dir), [names[2]]);
  assert.deepEqual(windowReports(dir, symbols, at, at + 100), current);
  const later = openSpool(dir, 3);
  later.write(quote('MU', at + 61000));
  later.close();
  const mixed = windowReports(dir, symbols, at, at + 62000);
  assert.deepEqual(mixed.reports.map(r => r.samples), [3, 1]);
  assert.deepEqual(mixed.reports[0].versions, [2, 3]);
  assert.ok(mixed.reports.every(r => r.gaps > 0 && r.variants.every(v => v.netUsd === null)));
  assert.equal(archiveSegments(dir).added, 1);
  assert.deepEqual(windowReports(dir, symbols, at, at + 62000).reports, mixed.reports);
  assert.throws(() => windowReports(dir, ['MU', 'MU'], at, at + 100));
});

test('按接收时间定位时钟回拨，合并的缺口跨窗口仍能阻止收益误报', t => {
  const dir = makeTempDir('lab-clock-', t);
  const spool = openSpool(dir, 3);
  spool.write(quote('MU', T + 10000));
  spool.write(quote('MU', T));
  spool.write({ kind: 'gap', reason: 'stale', symbol: 'xyz:MU|entropy:MU',
    observedAt: T + 18000, firstObservedAt: T + 2000, lastObservedAt: T + 16000, occurrences: 15 });
  spool.close();
  assert.ok(listSegments(dir).every(name => Number(name.slice(0, 13)) > T));
  archiveSegments(dir, { retained: new Set(), targetBytes: 0 });
  assert.equal(windowReport(dir, 'MU', T, T + 1000).samples, 1);
  assert.equal(windowReport(dir, 'MU', T + 4500, T + 9000).gaps, 1);
  assert.equal(windowReport(dir, 'MU', T + 16500, T + 17000).gaps, 0);
  assert.equal(windowReport(dir, 'MU', T + 1000, T + 2000).gaps, 0);
});

test('时间边界被改到窗口之外也必须报错，不能靠同名热片掩盖索引损坏', t => {
  const dir = makeTempDir('lab-bounds-', t);
  const spool = openSpool(dir, 3);
  spool.write(quote('MU', T - 1));
  spool.write({ kind: 'gap', observedAt: T, reason: 'missingLeg' });
  spool.write(quote('MU', T + 60000));
  spool.close();
  archiveSegments(dir);
  const names = listSegments(dir);
  assert.equal(windowReport(dir, 'MU', T, T + 61000).gaps, 1);
  const db = new DatabaseSync(join(dir, 'columns-v1.sqlite'));
  try { db.prepare('UPDATE blocks SET hi=lo WHERE name=?').run(names[0]); }
  finally { db.close(); }
  assert.throws(() => windowReport(dir, 'MU', T, T + 61000), /时间索引/);
  assert.throws(() => archiveSegments(dir, { targetBytes: 0, retained: new Set() }), /时间索引/);
  assert.deepEqual(listSegments(dir), names);
});

test('旧库升级拒绝只损坏时间索引页的副本，完整旧库能保留窗口边界断点', t => {
  const dir = makeTempDir('lab-upgrade-', t), path = join(dir, 'columns-v1.sqlite');
  const end = 1_800_000_000_001;
  const spool = openSpool(dir, 2);
  spool.write(quote('MU', end - 1));
  spool.write({ kind: 'gap', observedAt: end, reason: 'restart' });
  spool.close();
  archiveSegments(dir);
  const db = new DatabaseSync(path);
  let page: Buffer, start: number, size: number;
  try {
    db.exec('DROP TABLE spans; PRAGMA user_version=0');
    size = Number(db.prepare('PRAGMA page_size').get()?.page_size);
    start = (Number(db.prepare("SELECT rootpage FROM sqlite_schema WHERE name='intervals'").get()?.rootpage) - 1) * size;
  } finally { db.close(); }
  const good = readFileSync(path), damaged = Buffer.from(good), hi = Buffer.alloc(6);
  page = damaged.subarray(start, start + size);
  hi.writeUIntBE(end, 0, 6);
  const offset = page.indexOf(hi);
  assert.ok(offset > 0);
  page[offset + 5] ^= 1;
  writeFileSync(path, damaged);
  assert.throws(() => archiveSegments(dir, { retained: new Set(), targetBytes: 0 }), /旧归档索引校验失败/);
  assert.equal(listSegments(dir).length, 1);
  writeFileSync(path, good);
  assert.equal(archiveSegments(dir, { retained: new Set(), targetBytes: 0 }).released, 1);
  assert.equal(windowReport(dir, 'MU', end, end + 1).gaps, 1);
});

test('归档中已满两秒或腿间相差超过一秒的盘口留缺口，合法边界可用', t => {
  const dir = makeTempDir('lab-age-', t), spool = openSpool(dir, 3);
  for (const [i, [a, b]] of [[2000, 1500], [1500, 499], [1500, 500]].entries()) {
    const at = T + i;
    spool.write({ ...quote('MU', at), aAt: at - a, bAt: at - b, aDepthAt: at - a, bDepthAt: at - b });
  }
  spool.close();
  archiveSegments(dir);
  const r = windowReport(dir, 'MU', T, T + 10);
  assert.deepEqual([r.gaps, r.samples], [2, 1]);
  assert.ok(r.variants.every(v => v.netUsd === null));
});

test('强杀遗留的临时文件计入热缓存，不按文件名删除', t => {
  const dir = makeTempDir('lab-parts-', t);
  const path = join(dir, '.' + '0'.repeat(32) + '.part');
  writeFileSync(path, 'saved');
  writeFileSync(join(dir, T + '-0000000000000000-' + 'f'.repeat(64) + '.jsonl.gz.455.part'), 'legacy');
  assert.equal(hotBytes(dir), 11);
  assert.equal(archiveSegments(dir, { targetBytes: 0, retained: new Set() }).hotBytes, 11);
  assert.equal(readFileSync(path, 'utf8'), 'saved');
});

test('建索引时容量不足明确提示归档已满，不影响释放额度后继续建库', t => {
  const dir = makeTempDir('lab-init-limit-', t);
  const memory = new DatabaseSync(':memory:');
  const size = Number(memory.prepare('PRAGMA page_size').get()?.page_size);
  memory.close();
  assert.throws(() => archiveSegments(dir, { limitBytes: 3 * size }), /列式归档已满/);
  assert.equal(archiveSegments(dir).added, 0);
});

test('坏归档或硬链接不覆盖原件，容量不足保留所有热分片，重试可以继续', t => {
  const dir = makeTempDir('lab-space-', t);
  const path = join(dir, 'columns-v1.sqlite');
  const spool = openSpool(dir, 3);
  spool.write({ kind: 'order', observedAt: T, payload: randomBytes(80_000).toString('hex') });
  spool.close();
  const names = listSegments(dir);
  assert.throws(() => archiveSegments(dir, { retained: new Set(), targetBytes: 0, limitBytes: 32 * 1024 }), /已满|上限/);
  assert.deepEqual(listSegments(dir), names);
  assert.equal(archiveSegments(dir).added, 1);
  const db = new DatabaseSync(path);
  try { db.exec("UPDATE blocks SET digest='bad'"); } finally { db.close(); }
  assert.throws(() => archiveSegments(dir, { retained: new Set(), targetBytes: 0 }), /校验/);
  assert.throws(() => windowReport(dir, 'MU', T, T + 10), /校验/);
  assert.deepEqual(listSegments(dir), names);
  const elsewhere = makeTempDir('lab-path-', t);
  const other = join(dir, 'file');
  writeFileSync(other, 'private');
  linkSync(other, join(elsewhere, 'columns-v1.sqlite'));
  assert.throws(() => archiveSegments(elsewhere), /单链接/);
  assert.equal(readFileSync(other, 'utf8'), 'private');
});

test('同一来源拒绝重叠同步，锁释放后恢复，单片的字段 null 和缺省不丢失', t => {
  const dir = makeTempDir('lab-lock-', t);
  const lock = syncLock(dir, 'a'.repeat(64));
  try { assert.throws(() => syncLock(dir, 'a'.repeat(64)), /同步/); } finally { lock.close(); }
  syncLock(dir, 'a'.repeat(64)).close();
  const spool = openSpool(dir, 2);
  for (const extra of [{ x: null }, {}, { x: 3 }]) spool.write({ kind: 'gap', observedAt: T, ...extra });
  spool.close();
  archiveSegments(dir, { retained: new Set(), targetBytes: 0 });
  const rows: LabRow[] = [];
  readWindow(dir, T, T + 1, r => rows.push(r));
  assert.deepEqual(rows.map(r => [Object.hasOwn(r, 'x'), r.x]), [[true, null], [false, undefined], [true, 3]]);
});

test('新增采样可选字段与旧分片混合冷热归档零破坏，字段缺省与数值完整保真', t => {
  const dir = makeTempDir('lab-optional-fields-', t);
  const s1 = openSpool(dir, 17);
  s1.write(quote('NVDA', T));
  s1.close();
  assert.equal(archiveSegments(dir).added, 1);

  const s2 = openSpool(dir, 18);
  const enriched = {
    ...quote('NVDA', T + 1000),
    aIndex: 100.5, bIndex: 100.4,
    aMark: 100.55, bMark: 100.45,
    aFund: 0.00001, bFund: 0.000025,
    aBid0Sz: 42.5, aAsk0Sz: 38.2,
    bBid0Sz: 19.1, bAsk0Sz: 15.8,
    ctxAt: T + 950,
  };
  s2.write(enriched);
  s2.close();
  assert.equal(archiveSegments(dir, { retained: new Set(), targetBytes: 0 }).added, 1);

  const rows: LabRow[] = [];
  readWindow(dir, T, T + 2000, r => rows.push(r));
  const samples = rows.filter(r => r.kind === 'sample');
  assert.equal(samples.length, 2);
  assert.equal(Object.hasOwn(samples[0], 'aMark'), false);
  assert.equal(Object.hasOwn(samples[0], 'bFund'), false);
  assert.equal(samples[0].aIndex, null);
  assert.equal(samples[1].aMark, 100.55);
  assert.equal(samples[1].bMark, 100.45);
  assert.equal(samples[1].aFund, 0.00001);
  assert.equal(samples[1].bFund, 0.000025);
  assert.equal(samples[1].aBid0Sz, 42.5);
  assert.equal(samples[1].aAsk0Sz, 38.2);
  assert.equal(samples[1].bBid0Sz, 19.1);
  assert.equal(samples[1].bAsk0Sz, 15.8);
  assert.equal(samples[1].ctxAt, T + 950);
});

test('盘口 stale/skew/l2_fallback/missingLeg 缺口不清空 reduceOnly 标记，账户断口与会话重连仍清空', t => {
  const dir = makeTempDir('lab-flags-preserve-', t);
  const base = Math.floor(T / 3_600_000) * 3_600_000 + 100_000;
  const spool = openSpool(dir, 16);
  spool.write(quote('EWY', base));
  // 先收到双腿 orderUpdates (reduceOnly: false)
  spool.write({ kind: 'order', observedAt: base + 10, at: base + 10, coin: 'xyz:EWY', oid: 101, reduceOnly: false });
  spool.write({ kind: 'order', observedAt: base + 10, at: base + 10, coin: 'io:EWY', oid: 102, reduceOnly: false });
  // 中间插入各类盘口缺口（stale/skew/l2_fallback/l2_start/missingLeg）
  for (const [k, reason] of ['stale', 'skew', 'l2_fallback', 'l2_start', 'missingLeg'].entries()) {
    spool.write({ kind: 'gap', observedAt: base + 20 + k, symbol: 'xyz:EWY|entropy:EWY', reason });
  }
  // 紧接着成交到达（成交价与盘口一致，避免 guarded 劣化拦截），应完整保留 reduceOnly: false，不再退化为 unknown
  spool.write({ kind: 'fill', observedAt: base + 40, at: base + 40, isSnapshot: false, coin: 'xyz:EWY',
    oid: 101, tid: 1001, pos: 0, qty: 2, price: 101, feeUsd: 0.01, realizedPnlUsd: 0, side: 'buy' });
  spool.write({ kind: 'fill', observedAt: base + 40, at: base + 40, isSnapshot: false, coin: 'io:EWY',
    oid: 102, tid: 1002, pos: 0, qty: 2, price: 99, feeUsd: 0.01, realizedPnlUsd: 0, side: 'sell' });
  spool.write(quote('EWY', base + 100));

  // 再测试 disconnect 之后旧订单标记必须清空为 unknown
  spool.write({ kind: 'order', observedAt: base + 120, at: base + 120, coin: 'xyz:EWY', oid: 201, reduceOnly: true });
  spool.write({ kind: 'order', observedAt: base + 120, at: base + 120, coin: 'io:EWY', oid: 202, reduceOnly: true });
  spool.write({ kind: 'disconnect', observedAt: base + 130, reason: 'ws_close' });
  spool.write({ kind: 'fill', observedAt: base + 140, at: base + 140, isSnapshot: false, coin: 'xyz:EWY',
    oid: 201, tid: 2001, pos: 2, qty: 2, price: 100, feeUsd: 0.01, realizedPnlUsd: 0, side: 'sell' });
  spool.write({ kind: 'fill', observedAt: base + 140, at: base + 140, isSnapshot: false, coin: 'io:EWY',
    oid: 202, tid: 2002, pos: -2, qty: 2, price: 100, feeUsd: 0.01, realizedPnlUsd: 0, side: 'buy' });
  spool.write(quote('EWY', base + 200));
  spool.close();

  const r = windowReport(dir, 'EWY', base, base + 250);
  // 第一对成交 (oid 101/102) 保留 reduceOnly: false -> guarded 模式成功识别并入场 1 次
  assert.equal(r.orders.regular, 2);
  // 第二对成交 (oid 201/202) 跨 disconnect 标记被清空 -> unknown = 2
  assert.equal(r.orders.unknown, 2);
  // gaps 仍如实累计（5 次盘口缺口 + 1 次 disconnect）
  assert.equal(r.gaps, 6);
  const guarded = r.variants.find(v => v.mode === 'guarded' && v.slipBps === 1)!;
  assert.equal(guarded.entries, 1);
  // 因存在缺口，netUsd 仍谨慎返回 null
  assert.equal(guarded.netUsd, null);
});

test('windowReports 支持注入 fundingBySymbol 与 130% IO 返佣拆解且默认无参完全兼容', t => {
  const dir = makeTempDir('lab-funding-rebate-', t);
  const hour = Math.floor(T / 3_600_000) * 3_600_000;
  const from = hour - 1000;
  const to = hour + 1500;
  const spool = openSpool(dir, 17);
  spool.write(quote('MU', from + 100));
  spool.write({ kind: 'order', observedAt: from + 200, at: from + 200, coin: 'xyz:MU', oid: 1, reduceOnly: false });
  spool.write({ kind: 'order', observedAt: from + 200, at: from + 200, coin: 'io:MU', oid: 2, reduceOnly: false });
  spool.write({ kind: 'fill', observedAt: from + 200, at: from + 200, isSnapshot: false, coin: 'xyz:MU',
    oid: 1, tid: 1, pos: 0, qty: 1, price: 100, feeUsd: 0, realizedPnlUsd: 0, side: 'buy' });
  spool.write({ kind: 'fill', observedAt: from + 200, at: from + 200, isSnapshot: false, coin: 'io:MU',
    oid: 2, tid: 2, pos: 0, qty: 1, price: 100, feeUsd: 0, realizedPnlUsd: 0, side: 'sell' });
  spool.write(quote('MU', from + 300));
  spool.write(quote('MU', hour));
  spool.write(quote('MU', to - 100));
  spool.close();

  // 默认不传 options：跨整点缺少 funding，netUsd 为 null 且无额外 rebate 字段
  const plain = windowReport(dir, 'MU', from, to);
  assert.equal(Object.hasOwn(plain, 'fundingPoints'), false);
  assert.equal(plain.variants[0].fundingUsd, null);
  assert.equal(Object.hasOwn(plain.variants[0], 'rebate130Usd'), false);

  // 注入整点 funding（带 17ms 抖动测试归一化）并开启 includeRebate
  const withFund = windowReport(dir, 'MU', from, to, {
    fundingBySymbol: { MU: [{ at: hour + 17, aRate: 0.0001, bRate: 0.0005 }] },
    includeRebate: true,
  });
  assert.equal(withFund.fundingPoints, 1);
  const v = withFund.variants[0] as typeof withFund.variants[0] & {
    ioFeeUsd?: number; rebate130Usd?: number; netWithRebateUsd?: number | null;
  };
  assert.equal(v.fundingHours, 1);
  assert.ok(v.fundingUsd !== null && v.fundingUsd > 0);
  assert.ok(typeof v.ioFeeUsd === 'number' && v.ioFeeUsd > 0);
  assert.ok(typeof v.rebate130Usd === 'number' && Math.abs(v.rebate130Usd - v.ioFeeUsd * 1.3) < 1e-12);
  assert.ok(v.netUsd !== null && typeof v.netWithRebateUsd === 'number');
  assert.ok(Math.abs(v.netWithRebateUsd - (v.netUsd + v.rebate130Usd)) < 1e-12);
});
