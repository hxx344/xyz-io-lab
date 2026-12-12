import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { summary } from '../live/report.ts';
import type { LiveResult, Mark } from '../live/common.ts';
import { observeTiming, timingReply } from '../src/reference-capture.ts';
import { timingFills } from '../src/reference-observe.ts';
import { auditTiming, checkedTiming, receiptEvidence, reconcileTiming, timingStatus } from '../tools/lab-timing.ts';
import { sensitivity } from '../tools/lab-window.ts';
import { makeTempDir } from './helpers/temp-dir.ts';

const at = 1_800_000_100_000, digest = 'a'.repeat(64);
const context = () => ({ at, digest });
const settings = { xyz: '0x' + '1'.repeat(40), io: '0x' + '1'.repeat(40), reference: '0x' + '2'.repeat(40) };
const rows = ['xyz', 'io'].flatMap((leg, i) => [0, 1].map(j => ({
  time: at - 1400 + 800 * j, coin: leg + ':NVDA', side: i === j ? 'B' : 'A', px: String(20 + j), sz: '1',
  fee: i && j ? '-0.01' : '0.02', feeToken: 'USDC', closedPnl: j ? (i ? '-1' : '1') : '0',
  startPosition: j ? (i ? '-1' : '1') : '0', tid: j + 10, oid: j + 100, user: settings.xyz, secret: 'private',
})));

function fixture() {
  const trace: Mark[] = [];
  for (const seq of [1, 2]) {
    const mark = (name: Mark['name'], us: number, dex?: Mark['dex'], source?: number) => {
      trace.push({ name, seq, us: us + seq * 800000, at: at - 2500 + 800 * seq + Math.floor(us / 1000), dex, source });
    };
    for (const dex of ['xyz','io'] as const) mark('book', 10, dex);
    mark('dispatch', 11011);
    for (const dex of ['xyz','io'] as const) mark('orderConfirmed', 500000, dex, rows[seq-1].time);
    for (const dex of ['xyz','io'] as const) mark('fillPush', 550000, dex, rows[seq-1].time);
  }
  trace.push({ name: 'flat', at: at - 20, us: 2480000, seq: 0 });
  const result: LiveResult = { status: 'FLAT', reason: 'VERIFIED', consumed: true, halt: false, fillCount: 4,
    entryFills: 2, exitFills: 2, feeUsdc: '0.05', netUsdc: '-0.05', fundingUsdc: '0', qty: '1', capUsdc: '30', trace };
  return { at, digest, release: 'b'.repeat(64), result, summary: JSON.parse(JSON.stringify(summary(result))) };
}

test('同毫秒各腿分开，负费进入现金，只有正的 IO 手续费计提两项返还', () => {
  const e = receiptEvidence(fixture());
  const result = reconcileTiming(e, rows.toReversed());
  assert.deepEqual([result.legs.xyz.feeUsdc, result.legs.io.feeUsdc, result.legs.io.positiveFeeUsdc], ['0.04', '0.01', '0.02']);
  assert.deepEqual([result.grossUsdc, result.cashNetUsdc, result.expectedSelfUsdc, result.expectedReferrerUsdc,
    result.expectedNetUsdc, result.settledNetUsdc], ['0', '-0.05', '0.016', '0.01', '-0.024', null]);
  assert.deepEqual(result.breakEvenMovePerUnit, { cash: 0.05, expected: 0.024 });
  assert.doesNotMatch(JSON.stringify(result), /private|oid|tid|0x/);
  const zero = rows.map((r, i) => i < 2 ? r : { ...r, fee: '0' });
  assert.equal(reconcileTiming({ ...e, cash: -4000000n, fee: 4000000n }, zero).expectedRebateUsdc, '0');
  for (const patch of [{ time: at - 1377 }, { side: 'A' }, { feeToken: 'HYPE' }, { fee: '0.01999' },
    { sz: '0.9' }, { px: '21' }, { closedPnl: '0.001' }]) {
    assert.throws(() => reconcileTiming(e, [{ ...rows[0], ...patch }, ...rows.slice(1)]));
  }
  for (const patch of [{ consumed: false }, { status: 'LOCKED' }, { reason: 'PUSH_MISSING' },
    { fundingUsdc: null }, { fillCount: 5 }, { trace: fixture().result.trace.slice(0, -2) }]) {
    const message = fixture();
    Object.assign(message.result, patch);
    message.summary = JSON.parse(JSON.stringify(summary(message.result)));
    assert.throws(() => receiptEvidence(message));
  }
});

test('观察限同一自有账户及密文短窗，原机按证据复用，错版、错回执和旧观察不返回明细', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: at + 1000 });
  const dir = makeTempDir('timing-observe-', t);
  let requests = 0;
  const request = async (body: object) => {
    requests++;
    assert.deepEqual(body, { type: 'userFillsByTime', user: settings.xyz, startTime: at - 10000, endTime: at, aggregateByTime: false });
    return rows;
  };
  for (const s of [{ ...settings, io: undefined }, { ...settings, io: settings.reference }, { ...settings, reference: settings.xyz }]) {
    assert.equal(await observeTiming(s, dir, context, request), null);
  }
  assert.equal(await observeTiming(settings, dir, () => null, request), null);
  assert.equal(requests, 0);
  const timing = await observeTiming(settings, dir, context, request);
  assert.ok(timing?.state === 'available');
  assert.doesNotMatch(JSON.stringify(timing), /user|oid|tid|0x|private/);
  const match = receiptEvidence(fixture()).match;
  assert.equal(timing.match, match);
  writeFileSync(join(dir, 'latest.json'), JSON.stringify({ version: 8, checkedAt: Date.now(), ok: true,
    observation: { ok: true, data: { timing, accounts: 'private' } } }));
  assert.deepEqual(await observeTiming(settings, dir, context, request), timing);
  assert.equal(requests, 1);
  assert.deepEqual(timingReply(dir, 8, match, context), { state: 'available', at, rows: timing.rows });
  assert.deepEqual(timingReply(dir, 8, digest, context), { state: 'conflict' });
  assert.deepEqual(timingReply(dir, 9, match, context), { state: 'pending' });
  assert.deepEqual(timingReply(dir, 8, match, () => ({ at, digest: 'c'.repeat(64) })), { state: 'pending' });
  t.mock.timers.tick(900001);
  assert.deepEqual(timingReply(dir, 8, match, context), { state: 'pending' });
});

test('缺笔、超页、平仓起点、时间、本人归属或成交编号冲突不采纳', async t => {
  const dir = makeTempDir('timing-incomplete-', t);
  for (const invalid of [rows.slice(1), Array(500).fill(rows[0]), ...[
    { startPosition: '0' }, { time: at + 1 }, { tid: rows[0].tid }, { user: settings.reference }, { liquidation: true },
  ].map(p => [rows[0], { ...rows[1], ...p }, ...rows.slice(2)])]) {
    assert.deepEqual(await observeTiming(settings, dir, context, async () => invalid), { state: 'incomplete' });
  }
});

test('同步失败可重试，核准后无重复下载或写入，原始凭据冲突时停用校准', async t => {
  const base = makeTempDir('timing-local-', t), dir = join(base, 'timing');
  mkdirSync(dir);
  const path = join(dir, 'one-' + digest + '.json');
  const save = (name: string, data: unknown) => writeFileSync(name, JSON.stringify(data));
  const file = join(dir, 'nvda-accounting.json');
  save(path, fixture());
  let attempts = 0;
  const fetch = async (match: string) => {
    attempts++;
    assert.equal(match, receiptEvidence(fixture()).match);
    if (attempts === 1) throw Error('offline');
    return { state: 'available' as const, at, rows: timingFills(rows, at, true).rows };
  };
  assert.equal(await auditTiming(base, fetch), null);
  save(join(base, 'display-trial.json'), { state: 'flat', at });
  assert.equal((await auditTiming(base, fetch))?.state, 'unavailable');
  assert.equal((await auditTiming(base, fetch))?.state, 'verified');
  assert.deepEqual(timingStatus(base), { state: 'verified', remote: 'available' });
  const first = statSync(file, { bigint: true });
  assert.equal((await auditTiming(base, fetch))?.state, 'verified');
  assert.equal(attempts, 2);
  assert.equal(statSync(file, { bigint: true }).ino, first.ino);
  assert.doesNotMatch(readFileSync(file, 'utf8'), /private|oid|tid|0x/);
  const derived = JSON.parse(readFileSync(file, 'utf8'));
  derived.accounting.rows[0].fee = '0.01';
  derived.accounting.rows[2].fee = '0.03';
  save(file, derived);
  assert.equal(timingStatus(base)?.state, 'conflict');
  assert.equal(checkedTiming(base)?.calibration, undefined);
  assert.equal((await auditTiming(base, fetch))?.state, 'verified');
  assert.ok(checkedTiming(base)?.calibration);
  const legacy = { schema: 1, source: 'user-verified-server-evidence', at, settledRebateUsdc: null,
    fields: ['coin','time','side','sz','px','fee','closedPnl'],
    rows: rows.map(r => [r.coin, r.time, r.side, r.sz, r.px, r.fee, r.closedPnl]) };
  save(join(dir, 'nvda-fees-verified.json'), legacy);
  assert.equal((await auditTiming(base, fetch))?.state, 'verified');
  legacy.rows[0][5] = '0.01';
  legacy.rows[2][5] = '0.03';
  save(join(dir, 'nvda-fees-verified.json'), legacy);
  assert.equal(timingStatus(base)?.state, 'conflict');
  assert.equal(checkedTiming(base)?.calibration, undefined);
  assert.equal((await auditTiming(base, fetch))?.state, 'conflict');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).accounting, null);
  assert.equal(attempts, 2);
});

test('延迟向上取整，按分腿成交额计费，深度缺口和窗口外推送不估收益', () => {
  const profile = reconcileTiming(receiptEvidence(fixture()), rows).calibration;
  const event = (at: number, before: number, after: number) => ({ at, symbol: 'NVDA', before, after,
    aPrice: 100, bPrice: 100, reduceOnly: false });
  const sample = (t: number, b: number) => ({ t, receivedAt: t, decisionAt: t, ratio: 1, symbol: 'xyz:NVDA|entropy:NVDA',
    aAt: t, bAt: t, aDepthAt: t, bDepthAt: t, aIndex: 100, bIndex: b, aBid0: 100, aAsk0: 100, aBid1k: 100, aAsk1k: 100,
    bBid0: b, bAsk0: b, bBid1k: b, bAsk1k: b });
  const input = { symbol: 'NVDA', mode: 'guarded' as const, from: 100, to: 900, maxAgeMs: 2000, clipUsd: 300,
    events: [event(100,0,1), event(400,1,0)], samples: [sample(111,99), sample(112,100), sample(412,98)],
    delayMs: 1, feeBps: 0.864, slipBps: 3, funding: [] };
  const [a,b,c] = sensitivity(input, profile, false);
  assert.deepEqual([a.delayMs, b.delayMs, c.delayMs], [12,500,550]);
  const cost = (600 * 0.04 + 594 * 0.01) / 41 + 1194 * 0.0003;
  assert.ok(Math.abs(a.cashNetUsd! - (6 - cost)) < 1e-9);
  assert.ok(Math.abs(a.expectedBreakEvenGrossUsd! - (cost - 594 * 0.026 / 41)) < 1e-9);
  assert.deepEqual([b.cashNetUsd,c.cashNetUsd,sensitivity(input, profile, true)[0].expectedNetUsd], [null,null,null]);
});
