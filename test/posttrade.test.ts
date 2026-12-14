import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import {
  classifyNySession,
  containsHex0x,
  formatPostTradeMarkdown,
  isInsideGitRepo,
  parseTimeArg,
  runPostTradeAnalysis,
  runPostTradeCli,
  sanitizeNoHex0x,
  type ControlSnapshotRecord,
  type RawLadderEvent,
} from '../tools/lab-posttrade.ts';

const MIN = 60_000;
const HOUR = 3_600_000;
// 2026-12-14 14:20:00 UTC = 09:20:00 EST (US Pre-Market -> 09:30 US Open -> 10:30 US Regular RTH)
const BASE = Date.UTC(2026, 11, 14, 14, 20, 0);

function makeSampleRow(
  at: number,
  symbol: string,
  opts: {
    aMid?: number;
    basisBp?: number;
    baABp?: number;
    baBBp?: number;
    sz?: number;
    aFund?: number;
    bFund?: number;
    book?: 'l2' | 'l2Book';
    lagMs?: number;
  } = {},
) {
  const aMid = opts.aMid ?? 185;
  const basisBp = opts.basisBp ?? 0;
  const bMid = aMid * (1 + basisBp / 10_000);
  const hsA = aMid * ((opts.baABp ?? 1.0) / 20_000);
  const hsB = bMid * ((opts.baBBp ?? 1.0) / 20_000);
  const sz = opts.sz ?? 5;
  const srcAt = at - (opts.lagMs ?? 20);
  return {
    kind: 'sample',
    version: 1,
    observedAt: at,
    t: at,
    receivedAt: at,
    decisionAt: at,
    symbol: `xyz:${symbol}|entropy:${symbol}`,
    ratio: 1,
    book: opts.book ?? 'l2',
    aAt: srcAt,
    bAt: srcAt,
    aDepthAt: srcAt,
    bDepthAt: srcAt,
    aIndex: aMid,
    bIndex: bMid,
    aBid0: aMid - hsA,
    aAsk0: aMid + hsA,
    aBid1k: aMid - hsA,
    aAsk1k: aMid + hsA,
    bBid0: bMid - hsB,
    bAsk0: bMid + hsB,
    bBid1k: bMid - hsB,
    bAsk1k: bMid + hsB,
    aBid0Sz: sz,
    aAsk0Sz: sz,
    bBid0Sz: sz,
    bAsk0Sz: sz,
    ctxAt: at,
    aFund: opts.aFund ?? 0,
    bFund: opts.bFund ?? 0.0001,
  };
}

function writeTestSegment(dir: string, firstAt: number, rows: readonly Record<string, unknown>[], tag = '0000000000000001') {
  const raw = rows.map(r => JSON.stringify(r)).join('\n') + '\n';
  const gz = gzipSync(Buffer.from(raw, 'utf8'));
  const sha = createHash('sha256').update(gz).digest('hex');
  const name = `${String(firstAt).padStart(13, '0')}-${tag}-${sha}.jsonl.gz`;
  writeFileSync(join(dir, name), gz);
  return name;
}

function writeSplitTestSegments(dir: string, rows: readonly Record<string, unknown>[]) {
  const split = Date.UTC(2026, 11, 14, 15, 20, 0);
  const part1 = rows.filter(r => Number(r.observedAt) < split);
  const part2 = rows.filter(r => Number(r.observedAt) >= split);
  if (part1.length) writeTestSegment(dir, Number(part1[0].observedAt), part1, '0000000000000001');
  if (part2.length) writeTestSegment(dir, Number(part2[0].observedAt), part2, '0000000000000002');
}

function buildSyntheticSessionRows() {
  const rows: Record<string, unknown>[] = [];
  // 1) 预热 32 帧（14:20 -> 14:25:10 UTC, US Pre-Market）覆盖 NVDA & MU
  let t = BASE;
  for (let i = 0; i < 32; i++) {
    t = BASE + i * 10_000;
    rows.push(makeSampleRow(t, 'NVDA', { basisBp: 0, lagMs: 15 }));
    rows.push(makeSampleRow(t, 'MU', { aMid: 110, basisBp: 0, lagMs: 25 }));
  }

  // 2) 14:31:00 UTC (09:31 EST, US Open): 被 baB_guard 拦截的大偏离帧（用于门控机会加权 60s/5m Markout 验证）
  const guardAt = Date.UTC(2026, 11, 14, 14, 31, 0);
  rows.push(makeSampleRow(guardAt, 'NVDA', { basisBp: 18, baABp: 1, baBBp: 8 }));
  // 60s 后和 5m 后回归到 0bp（说明 baB_guard 拦下的是正收益机会，可验证前瞻 markout 计算）
  rows.push(makeSampleRow(guardAt + 60_500, 'NVDA', { basisBp: 0 }));
  rows.push(makeSampleRow(guardAt + 300_500, 'NVDA', { basisBp: 0 }));

  // 3) 14:40:00 UTC (US Open, 第 1 轮开平仓 — 位于 IS 前半段)
  const open1 = Date.UTC(2026, 11, 14, 14, 40, 0);
  rows.push(makeSampleRow(open1, 'NVDA', { basisBp: 16 }));
  rows.push(makeSampleRow(open1 + 600, 'NVDA', { basisBp: 16 })); // 开仓触发
  rows.push(makeSampleRow(open1 + 800, 'NVDA', { basisBp: 16 })); // 150ms 延迟成交帧
  // 成交后 1s / 5s / 30s / 60s / 5m 逐步回归（Markout 严格为正！）
  rows.push(makeSampleRow(open1 + 2_000, 'NVDA', { basisBp: 12 })); // +1s
  rows.push(makeSampleRow(open1 + 6_000, 'NVDA', { basisBp: 8 }));  // +5s
  rows.push(makeSampleRow(open1 + 31_000, 'NVDA', { basisBp: 4 })); // +30s
  rows.push(makeSampleRow(open1 + 61_000, 'NVDA', { basisBp: 1 })); // +60s
  const close1 = open1 + 65_000;
  rows.push(makeSampleRow(close1, 'NVDA', { basisBp: 0 }));         // 自然平仓触发
  rows.push(makeSampleRow(close1 + 200, 'NVDA', { basisBp: 0 }));   // 延迟成交帧
  rows.push(makeSampleRow(open1 + 301_000, 'NVDA', { basisBp: 0 })); // +5m
  rows.push(makeSampleRow(open1 + 901_000, 'NVDA', { basisBp: 0 })); // +15m

  // 4) 插入一个 gap 行验证数据完整性统计
  const gapAt = Date.UTC(2026, 11, 14, 15, 0, 0);
  rows.push({
    kind: 'gap', version: 1, observedAt: gapAt + 5_000,
    firstObservedAt: gapAt, lastObservedAt: gapAt + 5_000, occurrences: 1,
    symbol: 'xyz:NVDA|entropy:NVDA', reason: 'ws_reconnect',
  });

  // 5) 15:35:00 UTC (10:35 EST, US Regular RTH — 位于 OOS 后半段)，先继续保持热态再完成第 2 轮
  const oosStart = Date.UTC(2026, 11, 14, 15, 25, 0);
  for (let i = 0; i < 32; i++) {
    const tt = oosStart + i * 10_000;
    rows.push(makeSampleRow(tt, 'NVDA', { basisBp: 0, lagMs: 20 }));
    rows.push(makeSampleRow(tt, 'MU', { aMid: 110, basisBp: 0, lagMs: 30 }));
  }
  const open2 = Date.UTC(2026, 11, 14, 15, 40, 0);
  rows.push(makeSampleRow(open2, 'NVDA', { basisBp: 15 }));
  rows.push(makeSampleRow(open2 + 600, 'NVDA', { basisBp: 15 }));
  rows.push(makeSampleRow(open2 + 800, 'NVDA', { basisBp: 15 }));
  rows.push(makeSampleRow(open2 + 65_000, 'NVDA', { basisBp: 0 }));
  rows.push(makeSampleRow(open2 + 65_200, 'NVDA', { basisBp: 0 }));
  // MU 也跑出一轮完整交易以验证 11 标的榜单排名
  rows.push(makeSampleRow(open2 + 10_000, 'MU', { aMid: 110, basisBp: 16 }));
  rows.push(makeSampleRow(open2 + 10_600, 'MU', { aMid: 110, basisBp: 16 }));
  rows.push(makeSampleRow(open2 + 10_800, 'MU', { aMid: 110, basisBp: 16 }));
  rows.push(makeSampleRow(open2 + 80_000, 'MU', { aMid: 110, basisBp: 0 }));
  rows.push(makeSampleRow(open2 + 80_200, 'MU', { aMid: 110, basisBp: 0 }));
  rows.push(makeSampleRow(Date.UTC(2026, 11, 14, 16, 10, 0), 'NVDA', { basisBp: 0 }));

  rows.sort((a, b) => Number(a.observedAt) - Number(b.observedAt));
  return { rows, guardAt, open1, close1, open2 };
}

test('NYC 时段 DST 分类（EST vs EDT）、时间参数解析与零 0x 脱敏工具准确', () => {
  // 冬令时 EST (UTC-5)：2026-12-14 14:35 UTC = 09:35 EST -> US Open
  assert.equal(classifyNySession(Date.UTC(2026, 11, 14, 14, 35, 0)), 'US Open');
  assert.equal(classifyNySession(Date.UTC(2026, 11, 14, 13, 0, 0)), 'US Pre-Market');
  assert.equal(classifyNySession(Date.UTC(2026, 11, 14, 16, 0, 0)), 'US Regular RTH');
  assert.equal(classifyNySession(Date.UTC(2026, 11, 14, 22, 0, 0)), 'US After-Hours');
  assert.equal(classifyNySession(Date.UTC(2026, 11, 14, 3, 0, 0)), 'Asia/Off-Hours');
  // 周六归入 Asia/Off-Hours
  assert.equal(classifyNySession(Date.UTC(2026, 11, 12, 15, 0, 0)), 'Asia/Off-Hours');
  // 夏令时 EDT (UTC-4)：2026-07-14 13:35 UTC = 09:35 EDT -> US Open
  assert.equal(classifyNySession(Date.UTC(2026, 6, 14, 13, 35, 0)), 'US Open');

  assert.equal(parseTimeArg('1797258000000'), 1797258000000);
  assert.equal(parseTimeArg('1797258000'), 1797258000000);
  assert.equal(parseTimeArg('2026-12-14T14:20:00Z'), Date.UTC(2026, 11, 14, 14, 20, 0));

  assert.equal(containsHex0x('clean text 12345'), false);
  assert.equal(containsHex0x('leaked 0xde2f000000000000000000000000000000005106'), true);
  assert.equal(containsHex0x('leaked 0XDEADBEEF1234'), true);
  assert.equal(containsHex0x('bare 0X'), true);
  assert.equal(containsHex0x(sanitizeNoHex0x('addr=0xdeadbeef1234 upper=0XDEADBEEF bare=0X')), false);
});

test('端到端 7 大板块复盘（r23 完整遥测 + snapshots + HL 交叉核对 + --sweep + 零 0x 落盘）', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'xyz-posttrade-full-'));
  const archiveDir = join(workDir, 'archive');
  const outDir = join(workDir, 'report-out');
  const fillsPath = join(workDir, 'fills.json');
  try {
    const { mkdirSync } = await import('node:fs');
    mkdirSync(archiveDir, { recursive: true });
    const { rows, open1, close1, open2 } = buildSyntheticSessionRows();
    writeSplitTestSegments(archiveDir, rows);

    // 构造 r23 ladder-events.jsonl（含全部 6 类事件 + sync_gap + 重复 seq + 坏行 + 故意注入的 0x 字符串测试脱敏）
    const openAt = open1 + 600;
    const xyzRefOpen = 185 * (1 + 0.5 / 10_000);
    const ioRefOpen = 185 * (1 + 16 / 10_000) * (1 - 0.5 / 10_000);
    const xyzFillOpen = xyzRefOpen * (1 + 1.0 / 10_000); // +1bp adverse
    const ioFillOpen = ioRefOpen * (1 - 0.5 / 10_000);   // +0.5bp adverse -> net +1.5bp
    const xyzLimOpen = xyzRefOpen * (1 + 11 / 10_000);
    const ioLimOpen = ioRefOpen * (1 - 11 / 10_000);

    const xyzRefClose = 185 * (1 - 0.5 / 10_000);
    const ioRefClose = 185 * (1 + 0.5 / 10_000);

    const ladderEvents: RawLadderEvent[] = [
      {
        schema: 1, bootId: 'a1b2c3d4e5f6', seq: 1, ts: openAt, type: 'dispatch',
        symbol: 'NVDA', cycleId: 1, groupSeq: 1, action: 'open', kind: 'entry',
        triggerReason: 'open_confirmed', side: 'buyXyz', layerIndex: 0, urgent: false,
        qty: 0.06, limitCushionBp: 11, xyzRefPx: xyzRefOpen, ioRefPx: ioRefOpen,
        xyzLimitPx: xyzLimOpen, ioLimitPx: ioLimOpen, expectedExecSpreadBp: 15.0,
        aAt: openAt - 15, bAt: openAt - 12, decisionMs: 0.8, signMs: 1.2, walMs: 0.4,
        sendMs: 25, headersMs: 90, ackMs: 115,
        acks: [{ dex: 'xyz', buy: true, state: 'filled', oid: 1001, size: 0.06, rejectCode: null }],
        features: { basisBp: 16, fairBasisBp: 0, sigmaBp: 1.2, baRtBp: 2.0, carryBph: 1.0 },
      },
      // 刻意重复 seq=1 测试去重
      {
        schema: 1, bootId: 'a1b2c3d4e5f6', seq: 1, ts: openAt, type: 'dispatch',
        symbol: 'NVDA', cycleId: 1, groupSeq: 1, action: 'open', kind: 'entry',
        triggerReason: 'open_confirmed', side: 'buyXyz', qty: 0.06, limitCushionBp: 11,
      },
      {
        schema: 1, bootId: 'a1b2c3d4e5f6', seq: 2, ts: openAt + 180, type: 'reconcile',
        symbol: 'NVDA', cycleId: 1, groupSeq: 1, action: 'open', kind: 'entry',
        reconcileMs: 42, outcome: 'full', isBalanced: true, activeLayers: 1,
        legs: {
          xyz: { filledQty: 0.06, vwapPx: xyzFillOpen, feeUsdc: 0.00096, tids: [50001], firstFillAt: openAt + 120, lastFillAt: openAt + 120 },
          io: { filledQty: 0.06, vwapPx: ioFillOpen, feeUsdc: 0.00096, tids: [50002], firstFillAt: openAt + 145, lastFillAt: openAt + 145 },
        },
        legFillDeltaMs: 25, xyzRefPx: xyzRefOpen, ioRefPx: ioRefOpen,
        xyzSlipBp: 1.0, ioSlipBp: 0.5, adverseSlipBp: 1.5, realizedExecSpreadBp: 13.5,
      },
      // 平仓：故意给出偏高 IO 手续费（>1.5bp）触发 feeAnomaly 检测，并在 triggerReason 混入 0x 地址检测脱敏
      {
        schema: 1, bootId: 'a1b2c3d4e5f6', seq: 3, ts: close1, type: 'dispatch',
        symbol: 'NVDA', cycleId: 1, groupSeq: 2, action: 'close', kind: 'exit',
        triggerReason: 'close_confirmed_0xdeadbeef1234567890abcdef1234567890abcdef',
        side: 'buyXyz', layerIndex: 0, urgent: false,
        qty: 0.06, limitCushionBp: 11, xyzRefPx: xyzRefClose, ioRefPx: ioRefClose,
        xyzLimitPx: xyzRefClose * (1 - 11 / 10_000), ioLimitPx: ioRefClose * (1 + 11 / 10_000),
        expectedExecSpreadBp: -1.0, aAt: close1 - 10, bAt: close1 - 10,
        decisionMs: 0.7, signMs: 1.1, walMs: 0.3, sendMs: 22, headersMs: 85, ackMs: 110,
        features: { basisBp: 0, fairBasisBp: 0, sigmaBp: 1.2, baRtBp: 2.0, carryBph: 1.0 },
      },
      {
        schema: 1, bootId: 'a1b2c3d4e5f6', seq: 4, ts: close1 + 170, type: 'reconcile',
        symbol: 'NVDA', cycleId: 1, groupSeq: 2, action: 'close', kind: 'exit',
        reconcileMs: 38, outcome: 'full', isBalanced: true, activeLayers: 0,
        legs: {
          xyz: { filledQty: 0.06, vwapPx: xyzRefClose, feeUsdc: 0.00096, tids: [50003], firstFillAt: close1 + 110, lastFillAt: close1 + 110 },
          io: { filledQty: 0.06, vwapPx: ioRefClose, feeUsdc: 0.0035, tids: [50004], firstFillAt: close1 + 130, lastFillAt: close1 + 130 }, // ~3.15bp > 1.5bp -> feeAnomaly!
        },
        legFillDeltaMs: 20, xyzRefPx: xyzRefClose, ioRefPx: ioRefClose,
        xyzSlipBp: 0, ioSlipBp: 0, adverseSlipBp: 0, realizedExecSpreadBp: -1.0,
      },
      {
        schema: 1, bootId: 'a1b2c3d4e5f6', seq: 5, ts: close1 + 200, type: 'cycle_close',
        symbol: 'NVDA', cycleId: 1, openAt, closeAt: close1 + 170, durationMs: close1 + 170 - openAt,
        side: 'buyXyz', maxLayers: 1, entries: 1, exits: 1, misses: 0, rescues: 0,
        grossUsdc: 0.015, feeUsdc: 0.00638, fundingUsdc: 0.0005, positiveIoUsdc: 0.00446,
        expectedRebateUsdc: 0.005798, cashDeltaUsdc: 0.00912,
      },
      // 第 2 轮开仓被实盘 IOC zero_miss（用于验证 Fix-02 zero_miss 率 + 三端对拍 replay_only 归因！）
      {
        schema: 1, bootId: 'a1b2c3d4e5f6', seq: 6, ts: open2 + 600, type: 'dispatch',
        symbol: 'NVDA', cycleId: 2, groupSeq: 1, action: 'open', kind: 'entry',
        triggerReason: 'open_confirmed', side: 'buyXyz', qty: 0.06, limitCushionBp: 12.0,
        acks: [{ dex: 'io', buy: false, state: 'rejected', rejectCode: 'iocCancel' }],
      },
      {
        schema: 1, bootId: 'a1b2c3d4e5f6', seq: 7, ts: open2 + 750, type: 'reconcile',
        symbol: 'NVDA', cycleId: 2, groupSeq: 1, action: 'open', kind: 'entry',
        outcome: 'zero_miss', isBalanced: true, activeLayers: 0,
        legs: { xyz: { filledQty: 0 }, io: { filledQty: 0 } },
      },
      {
        schema: 1, bootId: 'a1b2c3d4e5f6', seq: 8, ts: open1 + 10_000, type: 'gate_summary',
        symbol: 'NVDA', windowMs: 60_000, ticks: 50, syncTicks: 48,
        byReason: { baB_guard: 3, below_threshold: 45 },
      },
      {
        schema: 1, bootId: 'a1b2c3d4e5f6', seq: 9, ts: open2 + 1_000, type: 'circuit',
        symbol: 'NVDA', trigger: 'adverse_slippage', cbStage: 1, cbUntil: open2 + 31_000,
        adverseSlipBp: 11.2, recent3Slips: [1.5, 0, 11.2],
      },
      {
        schema: 1, bootId: 'a1b2c3d4e5f6', seq: 10, ts: BASE + 1_000, type: 'lifecycle',
        symbol: 'NVDA', event: 'start', layers: 0, cycles: 0, cashUsdc: 0,
      },
      {
        schema: 1, kind: 'sync_gap', ts: open2 + 50_000, reason: 'cursor_evicted',
      },
    ];
    writeFileSync(
      join(archiveDir, 'ladder-events.jsonl'),
      ladderEvents.map(e => JSON.stringify(e)).join('\n') + '\n{broken-json-line\n',
      'utf8',
    );

    // 构造 snapshots.jsonl（首尾两帧验证控制面 Shadow 增量 & 分品种 delta）
    const snaps: ControlSnapshotRecord[] = [
      {
        schema: 1, capturedAt: BASE, version: 23,
        shadow: {
          conservative: {
            entries: 10, naturalCloses: 8, legAborts: 0, grossUsd: 1.0, fundingUsd: 0.1, feesUsd: 0.2,
            cashNetUsd: 0.9, netWithRebateUsd: 1.05,
            symbols: [{ symbol: 'NVDA', netWithRebateUsd: 0.6 }, { symbol: 'MU', netWithRebateUsd: 0.45 }],
          },
          ideal: { entries: 11, naturalCloses: 9, legAborts: 0, grossUsd: 1.2, fundingUsd: 0.1, feesUsd: 0.19, cashNetUsd: 1.11, netWithRebateUsd: 1.25 },
        },
      },
      {
        schema: 1, capturedAt: Date.UTC(2026, 11, 14, 16, 10, 0), version: 23,
        shadow: {
          conservative: {
            entries: 13, naturalCloses: 11, legAborts: 0, grossUsd: 1.45, fundingUsd: 0.12, feesUsd: 0.25,
            cashNetUsd: 1.32, netWithRebateUsd: 1.52,
            symbols: [{ symbol: 'NVDA', netWithRebateUsd: 0.85 }, { symbol: 'MU', netWithRebateUsd: 0.67 }],
          },
          ideal: { entries: 14, naturalCloses: 12, legAborts: 0, grossUsd: 1.65, fundingUsd: 0.12, feesUsd: 0.24, cashNetUsd: 1.53, netWithRebateUsd: 1.72 },
        },
      },
    ];
    writeFileSync(join(archiveDir, 'snapshots.jsonl'), snaps.map(s => JSON.stringify(s)).join('\n') + '\n', 'utf8');

    // 构造 HL 实盘成交 JSON（与 reconcile tids 50001..50004 100% 交叉核对）
    const hlRaw = [
      { coin: 'xyz:NVDA', time: openAt + 120, px: String(xyzFillOpen), sz: '0.06', side: 'B', oid: 1001, tid: 50001, fee: '0.00096', closedPnl: '0', startPosition: '0' },
      { coin: 'io:NVDA', time: openAt + 145, px: String(ioFillOpen), sz: '0.06', side: 'A', oid: 1002, tid: 50002, fee: '0.00096', closedPnl: '0', startPosition: '0' },
      { coin: 'xyz:NVDA', time: close1 + 110, px: String(xyzRefClose), sz: '0.06', side: 'A', oid: 1003, tid: 50003, fee: '0.00096', closedPnl: '0.005', startPosition: '0.06' },
      { coin: 'io:NVDA', time: close1 + 130, px: String(ioRefClose), sz: '0.06', side: 'B', oid: 1004, tid: 50004, fee: '0.0035', closedPnl: '0.010', startPosition: '-0.06' },
    ];
    writeFileSync(fillsPath, JSON.stringify(hlRaw), 'utf8');

    const { report, markdown, outDir: writtenDir } = await runPostTradeCli([
      archiveDir,
      '--symbol', 'NVDA',
      '--fills-file', fillsPath,
      '--no-fetch',
      '--actual-rebate', '0.005',
      '--sweep',
      '--out', outDir,
    ], { nowMs: Date.UTC(2026, 11, 14, 16, 15, 0) });

    assert.equal(writtenDir, outDir);
    assert.ok(existsSync(join(outDir, 'report.md')));
    assert.ok(existsSync(join(outDir, 'report.json')));

    // 安全红线：report.md & report.json 绝对不含任何 0x 前缀且纯 LF
    const mdDisk = readFileSync(join(outDir, 'report.md'), 'utf8');
    const jsonDisk = readFileSync(join(outDir, 'report.json'), 'utf8');
    assert.equal(containsHex0x(mdDisk), false, 'report.md 绝不能残留 0x');
    assert.equal(containsHex0x(jsonDisk), false, 'report.json 绝不能残留 0x');
    assert.equal(mdDisk.includes('\r'), false, 'report.md 应为纯 LF');
    assert.equal(markdown, mdDisk);

    // Section 1: Integrity
    assert.equal(report.section1Integrity.gapRows, 1);
    assert.equal(report.section1Integrity.ladderEvents.present, true);
    assert.equal(report.section1Integrity.ladderEvents.bootCount, 1);
    assert.equal(report.section1Integrity.ladderEvents.syncGaps, 1);
    assert.equal(report.section1Integrity.ladderEvents.parseErrors, 1);
    assert.equal(report.section1Integrity.ladderEvents.byType.dispatch, 3); // seq=1 已去重
    assert.equal(report.section1Integrity.snapshots.total, 2);
    assert.equal(report.section1Integrity.hlHistory.crossCheckRate, 1);

    // Section 2: Per-Fill & Per-Cycle PnL
    assert.equal(report.section2Pnl.liveFillCount, 2);
    assert.equal(report.section2Pnl.liveCycleCount, 1);
    assert.equal(report.section2Pnl.feeAnomalyCount, 1);
    assert.equal(report.section2Pnl.totals.actualRebateUsdc, 0.005);
    assert.ok(report.section2Pnl.totals.net130Usdc > report.section2Pnl.totals.net80Usdc);
    assert.equal(report.section2Pnl.latencyWaterfallMs.liveMedianRttMs, 113); // median(ackMs=[110, 115]) = 112.5 -> 113（绝不重复累加 sendMs）
    assert.equal(report.section2Pnl.fills[0].fillAt, openAt + 145); // 取双腿 lastFillAt 最大值，不被较慢 rec.ts (openAt+180) 覆盖
    assert.equal(report.section2Pnl.fills[0].netAdverseSlipBp, 1.5);
    assert.ok(report.section2Pnl.fills[0].limitHeadroomBp !== null && report.section2Pnl.fills[0].limitHeadroomBp > 8);

    // Section 3: Post-Fill Markout（第 1 笔买进后基差从 +16bp 回归至 0bp，60s/5m Markout 必为正！）
    const liveOpenMk = report.section3Markouts.live.find(c => c.cohort === 'open');
    assert.ok(liveOpenMk && liveOpenMk.trades === 1);
    const h60 = liveOpenMk.horizons.find(h => h.horizon === '60s')!;
    assert.equal(h60.samples, 1);
    assert.ok(h60.spreadMidMeanBp !== null && h60.spreadMidMeanBp > 10, `60s mid markout 应 >10bp，实际 ${h60.spreadMidMeanBp}`);
    assert.ok(h60.execExitMeanBp !== null && h60.execExitMeanBp > 8);

    // Section 4: Three-Way Diff + Live Shadow Delta
    assert.ok(report.section4ThreeWay.replayRuns.length >= 3);
    assert.equal(report.section4ThreeWay.liveShadowDelta.available, true);
    assert.equal(report.section4ThreeWay.liveShadowDelta.conservative?.entries, 3);
    assert.ok(report.section4ThreeWay.alignment.matchedCount >= 2, '第 1 轮开/平仓必须精确对拍');
    const zeroMissReplayOnly = report.section4ThreeWay.alignment.unmatched.find(
      u => u.who === 'replay_only' && u.attribution === 'live_ioc_zero_miss_or_single_leg',
    );
    assert.ok(zeroMissReplayOnly, '第 2 轮实盘 zero_miss 必须被准确归因为 live_ioc_zero_miss_or_single_leg');

    // Section 5: Gate Funnel & Fix-02
    const baBGate = report.section5GatesAndFix02.gates.find(g => g.gateDetail === 'baB_guard');
    assert.ok(baBGate && baBGate.replayWouldPassEdgeTicks >= 1 && baBGate.liveTicks === 3);
    assert.ok(baBGate.fwd60sSamples >= 1 && (baBGate.fwd60sMeanExecBp ?? 0) > 5);
    assert.equal(report.section5GatesAndFix02.fix02.zeroMissCount, 1);
    assert.equal(report.section5GatesAndFix02.fix02.rejectCodes.iocCancel, 1);
    assert.equal(report.section5GatesAndFix02.slippageBreaker.circuitTripsByTrigger.adverse_slippage, 1);

    // Section 6: Sessions & Multi-Symbol Leaderboard
    const usOpen = report.section6RegimesAndSymbols.nySessions.find(s => s.regime === 'US Open');
    assert.ok(usOpen && usOpen.liveFills === 2 && usOpen.replayEntries >= 1);
    const nvdaRow = report.section6RegimesAndSymbols.symbolLeaderboard.find(r => r.symbol === 'NVDA');
    const muRow = report.section6RegimesAndSymbols.symbolLeaderboard.find(r => r.symbol === 'MU');
    assert.ok(nvdaRow && nvdaRow.shadowDeltaNet130Usd === 0.25);
    assert.ok(muRow && muRow.shadowDeltaNet130Usd === 0.22);

    // Section 7: Walk-Forward Sweep (50% IS / 50% OOS)
    assert.equal(report.section7Sweep.enabled, true);
    assert.ok(report.section7Sweep.splitAt !== null);
    assert.ok(report.section7Sweep.variants.length >= 30);
    assert.ok(report.section7Sweep.variants.some(v => v.param === 'openBaseEdgeBp' && v.isDefault));
    assert.ok(report.section7Sweep.variants.some(v => v.param === 'minLimitCushionBp' && v.isDefault));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('pre-r23 降级模式：无 ladder-events/snapshots 时仍可通过 --fills-file 重建逐笔滑点、Markout 与三端对拍', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'xyz-posttrade-prer23-'));
  const archiveDir = join(workDir, 'archive');
  const outDir = join(workDir, 'report-out');
  const fillsPath = join(workDir, 'fills.json');
  try {
    const { mkdirSync } = await import('node:fs');
    mkdirSync(archiveDir, { recursive: true });
    const { rows, open1, close1 } = buildSyntheticSessionRows();
    writeSplitTestSegments(archiveDir, rows);

    const openAt = open1 + 600;
    const hlFills = [
      { coin: 'xyz:NVDA', at: openAt + 100, price: 185.02, qty: 0.06, side: 'buy', oid: 1, tid: 11, pos: 0, feeUsd: 0.0009, realizedPnlUsd: 0, reduceOnly: false },
      { coin: 'io:NVDA', at: openAt + 120, price: 185.27, qty: 0.06, side: 'sell', oid: 2, tid: 12, pos: 0, feeUsd: 0.0009, realizedPnlUsd: 0, reduceOnly: false },
      { coin: 'xyz:NVDA', at: close1 + 100, price: 184.99, qty: 0.06, side: 'sell', oid: 3, tid: 13, pos: 0.06, feeUsd: 0.0009, realizedPnlUsd: -0.0018, reduceOnly: true },
      { coin: 'io:NVDA', at: close1 + 125, price: 185.01, qty: 0.06, side: 'buy', oid: 4, tid: 14, pos: -0.06, feeUsd: 0.0009, realizedPnlUsd: 0.0156, reduceOnly: true },
    ];
    writeFileSync(fillsPath, JSON.stringify({ fills: hlFills, funding: [] }), 'utf8');

    const { report } = await runPostTradeCli([
      archiveDir, '--fills-file', fillsPath, '--no-fetch', '--out', outDir,
    ]);
    assert.equal(report.section1Integrity.ladderEvents.present, false);
    assert.equal(report.section1Integrity.snapshots.present, false);
    assert.equal(report.section2Pnl.liveFillCount, 2);
    assert.equal(report.section2Pnl.fills[0].source, 'hl_fills');
    assert.ok(report.section2Pnl.fills[0].decisionSpreadBp !== null);
    assert.ok(report.section2Pnl.fills[0].netAdverseSlipBp !== null);
    assert.ok(report.section4ThreeWay.alignment.matchedCount >= 2);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test('安全红线：--own-account 绝不泄露 0x 地址，且拒绝将 --out 写入 Git 仓库目录内', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'xyz-posttrade-sec-'));
  const archiveDir = join(workDir, 'archive');
  const outDir = join(workDir, 'safe-out');
  const repoOut = join(process.cwd(), '.tmp-forbidden-posttrade-out');
  const fakeAddr = '0x111122223333444455556666777788889999aaaa';
  try {
    const { mkdirSync } = await import('node:fs');
    mkdirSync(archiveDir, { recursive: true });
    const { rows, open1 } = buildSyntheticSessionRows();
    writeSplitTestSegments(archiveDir, rows);

    // 1. 拒绝写入 Git 仓库内
    assert.equal(isInsideGitRepo(repoOut), true);
    await assert.rejects(
      () => runPostTradeCli([archiveDir, '--no-fetch', '--out', repoOut]),
      /拒绝将盘后报告写入 Git 仓库目录内/,
    );
    assert.equal(existsSync(repoOut), false);

    // 2. 传入 --own-account（使用本地 mock infoRequest，零网络）：验证输出绝对不含地址或任何 0x
    const mockInfo = async (body: Record<string, unknown>) => {
      if (body.type === 'userFillsByTime') {
        return [
          { coin: 'xyz:NVDA', time: open1 + 700, px: '185.01', sz: '0.06', side: 'B', oid: 10, tid: 100, fee: '0.0009', feeToken: 'USDC', closedPnl: '0', startPosition: '0' },
          { coin: 'io:NVDA', time: open1 + 710, px: '185.28', sz: '0.06', side: 'A', oid: 11, tid: 101, fee: '0.0009', feeToken: 'USDC', closedPnl: '0', startPosition: '0' },
        ];
      }
      return [];
    };
    const { report, markdown } = await runPostTradeCli(
      [archiveDir, '--own-account', fakeAddr, '--out', outDir],
      {
        infoRequest: mockInfo,
        fetcher: async () => new Response(JSON.stringify([]), { status: 200 }),
      },
    );
    assert.equal(report.section1Integrity.hlHistory.present, true);
    assert.equal(report.section1Integrity.hlHistory.fills, 2);
    const mdText = readFileSync(join(outDir, 'report.md'), 'utf8');
    const jsText = readFileSync(join(outDir, 'report.json'), 'utf8');
    assert.equal(mdText.toLowerCase().includes(fakeAddr.slice(2)), false);
    assert.equal(jsText.toLowerCase().includes(fakeAddr.slice(2)), false);
    assert.equal(containsHex0x(mdText), false);
    assert.equal(containsHex0x(jsText), false);
    assert.equal(containsHex0x(formatPostTradeMarkdown(runPostTradeAnalysis({
      rows: rows as never, from: BASE, to: BASE + 2 * HOUR, primarySymbol: 'NVDA', symbols: ['NVDA'],
    }))), false);
    assert.ok(markdown.includes('## 7. 严格因果 Walk-Forward 参数敏感性扫描'));
  } finally {
    rmSync(workDir, { recursive: true, force: true });
    rmSync(repoOut, { recursive: true, force: true });
  }
});

test('R3 P2/P3 回归：bookSource 识别、负 legFillDeltaMs 绝对值、0-based rescueAttempt、compactView 顶层 symbols、reconcile.side 与字符串 qty/size', () => {
  // 1. 样本使用真实归档字段 bookSource（无 row.book）及缺省回退 l2Book
  const r1 = { ...makeSampleRow(BASE, 'NVDA', { basisBp: 0 }), bookSource: 'l2' } as Record<string, unknown>;
  delete r1.book;
  const r2 = { ...makeSampleRow(BASE + 10_000, 'NVDA', { basisBp: 0 }), bookSource: 'l2Book' } as Record<string, unknown>;
  delete r2.book;
  const r3 = { ...makeSampleRow(BASE + 20_000, 'NVDA', { basisBp: 0 }) } as Record<string, unknown>;
  delete r3.book; // 既无 bookSource 也无 book -> 必须默认 'l2Book'，不得虚报 l2Share=100%

  const events: RawLadderEvent[] = [
    // 0-based rescueAttempt=0、字符串 qty & acks[].size、uppercase 0X 脱敏
    {
      schema: 1, bootId: 'abcdef123456', seq: 1, ts: BASE + 5_000, type: 'dispatch',
      symbol: 'NVDA', cycleId: 9, groupSeq: 1, action: 'reduce', kind: 'exit',
      triggerReason: 'rescue_0XDEADBEEF', side: 'sellXyz', rescueAttempt: 0,
      qty: '0.060', ackMs: 88, sendMs: 20,
      acks: [{ dex: 'xyz', buy: true, state: 'filled', oid: 901, size: '0.060', rejectCode: null }],
    },
    {
      schema: 1, bootId: 'abcdef123456', seq: 2, ts: BASE + 5_500, type: 'reconcile',
      symbol: 'NVDA', cycleId: 9, groupSeq: 1, action: 'reduce', kind: 'exit',
      side: 'sellXyz', outcome: 'full', legFillDeltaMs: -27,
      legs: {
        xyz: { filledQty: 0.06, vwapPx: 185.01, feeUsdc: 0.0009, firstFillAt: BASE + 5_140, lastFillAt: BASE + 5_140 },
        io: { filledQty: 0.06, vwapPx: 185.00, feeUsdc: 0.0009, firstFillAt: BASE + 5_113, lastFillAt: BASE + 5_113 },
      },
    },
    // 无对应 dispatch 的孤立 reconcile（窗口边界/sync_gap 场景）：必须读取 rec.side='sellXyz'，缺 lastFillAt 回退 rec.ts
    {
      schema: 1, bootId: 'abcdef123456', seq: 3, ts: BASE + 15_000, type: 'reconcile',
      symbol: 'NVDA', cycleId: 10, groupSeq: 1, action: 'open', kind: 'entry',
      side: 'sellXyz', outcome: 'full',
      legs: {
        xyz: { filledQty: 0.06, vwapPx: 185.00, feeUsdc: 0.0009 },
        io: { filledQty: 0.06, vwapPx: 185.02, feeUsdc: 0.0009 },
      },
    },
  ];

  // compactView() 格式快照：symbols 在顶层 shadow.symbols 而非 shadow.conservative.symbols
  const compactSnaps: ControlSnapshotRecord[] = [
    {
      schema: 1, capturedAt: BASE,
      shadow: {
        conservative: { entries: 1, naturalCloses: 1, legAborts: 0, grossUsd: 0.1, fundingUsd: 0, feesUsd: 0.02, cashNetUsd: 0.08, netWithRebateUsd: 0.10 },
        symbols: [{ symbol: 'NVDA', netWithRebateUsd: 0.10 }],
      },
    },
    {
      schema: 1, capturedAt: BASE + 25_000,
      shadow: {
        conservative: { entries: 2, naturalCloses: 2, legAborts: 0, grossUsd: 0.25, fundingUsd: 0, feesUsd: 0.04, cashNetUsd: 0.21, netWithRebateUsd: 0.26 },
        symbols: [{ symbol: 'NVDA', netWithRebateUsd: 0.26 }],
      },
    },
  ];

  const report = runPostTradeAnalysis({
    rows: [r1, r2, r3] as never,
    from: BASE,
    to: BASE + 30_000,
    primarySymbol: 'NVDA',
    symbols: ['NVDA'],
    ladderEvents: events,
    ladderEventsPresent: true,
    snapshots: compactSnaps,
    snapshotsPresent: true,
  });

  // bookSource: 1/3 为 'l2'，2/3 为 'l2Book'
  assert.equal(report.section1Integrity.perSymbol[0].l2Share, 0.3333);
  // 第 1 笔：0-based rescueAttempt=0 -> isRescue=true，负 legFillDeltaMs=-27 -> 无符号 27，fillAt 取 max(5140, 5113)=5140 而非 rec.ts=5500，RTT 仅取 ackMs=88
  assert.equal(report.section2Pnl.fills.length, 2);
  assert.equal(report.section2Pnl.fills[0].isRescue, true);
  assert.equal(report.section2Pnl.fills[0].legFillGapMs, 27);
  assert.equal(report.section2Pnl.fills[0].fillAt, BASE + 5_140);
  assert.equal(report.section2Pnl.latencyWaterfallMs.liveMedianRttMs, 88);
  // 第 2 笔：无 dispatch 时读取 rec.side='sellXyz'，缺 lastFillAt 回退 rec.ts=BASE+15_000
  assert.equal(report.section2Pnl.fills[1].side, 'sellXyz');
  assert.equal(report.section2Pnl.fills[1].fillAt, BASE + 15_000);
  // compactView 顶层 shadow.symbols 增量精确提取：0.26 - 0.10 = 0.16
  assert.equal(report.section6RegimesAndSymbols.symbolLeaderboard[0].shadowDeltaNet130Usd, 0.16);
  // 零 0x/0X 校验（含大写 0XDEADBEEF）
  const md = formatPostTradeMarkdown(report);
  assert.equal(containsHex0x(md), false);
  assert.equal(containsHex0x(JSON.stringify(report)), false);
});
