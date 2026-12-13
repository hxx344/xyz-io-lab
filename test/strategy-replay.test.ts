import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { CARRY_V2_DEFAULT, simulateCarryV2 } from '../src/reference-replay.ts';
import type { FundingPoint } from '../src/reference-types.ts';
import {
  extractFundingFromSamples,
  formatReplayReport,
  loadFundingFile,
  mergeFundingMaps,
  runBaselineR17,
  runStrategyReplay,
  summarizeReferenceFills,
  type ReplayRow,
} from '../tools/lab-strategy-replay.ts';

const HOUR = 3_600_000;
const MIN = 60_000;
const BASE_HOUR = 1_800_000_000_000 - (1_800_000_000_000 % HOUR); // 精确整点毫秒

function makeTempDir(prefix: string, t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

interface SynthSampleOpts {
  symbol?: string;
  midA?: number;
  basisBp?: number;      // (midB - midA) / mid * 10000
  baABp?: number;        // xyz bid-ask 宽度 (bp)
  baBBp?: number;        // io bid-ask 宽度 (bp)
  walk1kBp?: number;     // 顶档到 1k 档额外滑点 (bp)
  aFund?: number | null;
  bFund?: number | null;
  skewMs?: number;
  bboSz?: number;
}

function makeSampleRow(t: number, opts: SynthSampleOpts = {}): ReplayRow {
  const sym = opts.symbol ?? 'NVDA';
  const midA = opts.midA ?? 100;
  const basisBp = opts.basisBp ?? 0;
  const midB = midA * (1 + basisBp / 10_000);
  const halfA = midA * ((opts.baABp ?? 0.4) / 20_000);
  const halfB = midB * ((opts.baBBp ?? 0.6) / 20_000);
  const walkA = midA * ((opts.walk1kBp ?? 0.2) / 10_000);
  const walkB = midB * ((opts.walk1kBp ?? 0.3) / 10_000);
  const skew = opts.skewMs ?? 0;
  const aAt = t - Math.max(0, skew);
  const bAt = t - Math.max(0, -skew);
  const row: ReplayRow = {
    kind: 'sample',
    version: 18,
    symbol: `xyz:${sym}|entropy:${sym}`,
    ratio: 1,
    t,
    observedAt: t,
    receivedAt: t,
    decisionAt: t,
    aReceivedAt: t,
    bReceivedAt: t,
    aAt,
    bAt,
    aDepthAt: aAt,
    bDepthAt: bAt,
    aIndex: midA,
    bIndex: midB,
    aBid0: midA - halfA,
    aAsk0: midA + halfA,
    aBid1k: midA - halfA - walkA,
    aAsk1k: midA + halfA + walkA,
    bBid0: midB - halfB,
    bAsk0: midB + halfB,
    bBid1k: midB - halfB - walkB,
    bAsk1k: midB + halfB + walkB,
    bookSource: 'l2',
  };
  if (opts.bboSz !== undefined) {
    row.aBid0Sz = opts.bboSz;
    row.aAsk0Sz = opts.bboSz;
    row.bBid0Sz = opts.bboSz;
    row.bAsk0Sz = opts.bboSz;
  }
  if (opts.aFund !== undefined && opts.aFund !== null && opts.bFund !== undefined && opts.bFund !== null) {
    row.aFund = opts.aFund;
    row.bFund = opts.bFund;
    row.ctxAt = t;
  }
  return row;
}

/** 构造预热段（默认 6 分钟、每秒 1 帧，带轻量噪声使 sigma 稳定且不误开仓）。 */
function pushWarmup(
  rows: ReplayRow[],
  startMs: number,
  durationMs: number,
  opts: { symbol?: string; baseBasisBp?: number; noiseBp?: number; stepMs?: number; aFund?: number; bFund?: number } = {},
) {
  const stepMs = opts.stepMs ?? 10_000;
  const base = opts.baseBasisBp ?? 0;
  const noise = opts.noiseBp ?? 0.5;
  let k = 0;
  for (let t = startMs; t < startMs + durationMs; t += stepMs, k++) {
    const wave = Math.sin(k * 0.7) * noise;
    rows.push(makeSampleRow(t, {
      symbol: opts.symbol,
      basisBp: base + wave,
      aFund: opts.aFund,
      bFund: opts.bFund,
    }));
  }
}

test('策略回放严格确定性：相同输入两次运行产生完全一致的矩阵与消融结果', () => {
  const rows: ReplayRow[] = [];
  const t0 = BASE_HOUR + 5 * MIN;
  pushWarmup(rows, t0, 7 * MIN, { symbol: 'DRAM', baseBasisBp: 12, noiseBp: 0.6, aFund: 0, bFund: 0.0001 });
  // 构造两轮可自然平仓的偏离 + 回归脉冲
  let t = t0 + 7 * MIN;
  for (let cycle = 0; cycle < 2; cycle++) {
    for (let i = 0; i < 6; i++, t += 1_000) {
      rows.push(makeSampleRow(t, { symbol: 'DRAM', basisBp: 21, aFund: 0, bFund: 0.0001 }));
    }
    for (let i = 0; i < 8; i++, t += 1_000) {
      rows.push(makeSampleRow(t, { symbol: 'DRAM', basisBp: 11, aFund: 0, bFund: 0.0001 }));
    }
    for (let i = 0; i < 5; i++, t += 10_000) {
      rows.push(makeSampleRow(t, { symbol: 'DRAM', basisBp: 12, aFund: 0, bFund: 0.0001 }));
    }
  }

  const r1 = runStrategyReplay({
    symbols: ['DRAM'],
    rows,
    feeTiers: [0.864, 0.8208],
    delaysMs: [0, 150],
    clipUsd: 100,
  });
  const r2 = runStrategyReplay({
    symbols: ['DRAM'],
    rows,
    feeTiers: [0.864, 0.8208],
    delaysMs: [0, 150],
    clipUsd: 100,
  });

  assert.deepEqual(r1.matrix, r2.matrix);
  assert.deepEqual(r1.fundingCushionAblation, r2.fundingCushionAblation);
  assert.deepEqual(r1.referenceBenchmark, r2.referenceBenchmark);
  const cv2 = r1.matrix.find(m => m.strategy === 'carry-v2' && m.feeBps === 0.864 && m.delayMs === 0)!;
  assert.ok(cv2.entries >= 2, `预期至少 2 次入场，实际 ${cv2.entries}`);
  assert.equal(cv2.naturalCloses, cv2.entries);
  assert.ok(cv2.netWithRebateUsd > 0);
});

test('严格无前视（Zero-Lookahead）：篡改截止时刻之后的行情与资金费不得改变先前的开平仓决策', () => {
  const rows: ReplayRow[] = [];
  const t0 = BASE_HOUR + 10 * MIN;
  pushWarmup(rows, t0, 6 * MIN, { symbol: 'NVDA', baseBasisBp: 2, noiseBp: 0.5 });
  let t = t0 + 6 * MIN;
  // 构造明确开仓与自然平仓，结束于 tCut 之前
  for (let i = 0; i < 5; i++, t += 1_000) rows.push(makeSampleRow(t, { symbol: 'NVDA', basisBp: 12 }));
  for (let i = 0; i < 6; i++, t += 1_000) rows.push(makeSampleRow(t, { symbol: 'NVDA', basisBp: 1 }));
  const tCut = t;
  // 截断前的最后平稳帧
  rows.push(makeSampleRow(tCut, { symbol: 'NVDA', basisBp: 2 }));

  const fundingBase: Record<string, FundingPoint[]> = {
    NVDA: [
      { at: BASE_HOUR, aRate: 0.00005, bRate: 0.0001 },
      { at: BASE_HOUR + HOUR, aRate: 0.00005, bRate: 0.0001 },
    ],
  };

  // 只看 <= tCut 的历史
  const resPrefix = simulateCarryV2({
    symbols: ['NVDA'],
    rows,
    fundingBySymbol: fundingBase,
    config: { maxLayers: 1 },
    feeBps: 0.864,
    delayMs: 0,
    forceCloseAtEnd: false,
  });
  assert.equal(resPrefix.ledger.entries, 1);
  assert.equal(resPrefix.ledger.naturalCloses, 1);

  // 追加 tCut 之后的极端未来资金费，检验在 tCut 之前产出的结果完全不受未来污染
  const futureMutatedFunding: Record<string, FundingPoint[]> = {
    NVDA: [
      { at: BASE_HOUR, aRate: 0.00005, bRate: 0.0001 },
      { at: BASE_HOUR + HOUR, aRate: -0.05, bRate: 0.09 }, // 未来整点极端费率
    ],
  };
  const resFutureFunding = simulateCarryV2({
    symbols: ['NVDA'],
    rows,
    fundingBySymbol: futureMutatedFunding,
    config: { maxLayers: 1 },
    feeBps: 0.864,
    delayMs: 0,
    forceCloseAtEnd: false,
  });
  assert.deepEqual(resFutureFunding.ledger, resPrefix.ledger, '未来整点资金费不得前视泄露到整点之前');

  // 对比 r17 基线：tCut 之前的截断回放同样不受未来资金费影响
  const r17a = runBaselineR17({ symbols: ['NVDA'], rows, fundingBySymbol: fundingBase, feeBps: 0.864, delayMs: 0, forceCloseAtEnd: false });
  const r17b = runBaselineR17({ symbols: ['NVDA'], rows, fundingBySymbol: futureMutatedFunding, feeBps: 0.864, delayMs: 0, forceCloseAtEnd: false });
  assert.deepEqual(r17a, r17b);

  // 在 tCut 后追加剧烈未来波动（+80bp 跳空），验证截断至 <= tCut 时全链路完全一致
  const extendedRows: ReplayRow[] = [
    ...rows,
    makeSampleRow(tCut + 2_000, { symbol: 'NVDA', basisBp: 80 }),
    makeSampleRow(tCut + 3_000, { symbol: 'NVDA', basisBp: -60 }),
  ];
  const resSliced = simulateCarryV2({
    symbols: ['NVDA'],
    rows: extendedRows.filter(r => r.observedAt <= tCut),
    fundingBySymbol: fundingBase,
    config: { maxLayers: 1 },
    feeBps: 0.864,
    delayMs: 0,
    forceCloseAtEnd: false,
  });
  assert.deepEqual(resSliced.ledger, resPrefix.ledger);
});

test('整点资金费结算精度 + 130% IO 返佣拆解（80% 自返 + 50% 邀请）+ 新旧分片资金费合并', () => {
  const rows: ReplayRow[] = [];
  const nextHour = BASE_HOUR + HOUR;
  // 从 nextHour - 12min 开始预热到 nextHour - 5min，随后在 nextHour - 3min 开仓并跨整点持有到 nextHour + 2min 平仓
  pushWarmup(rows, nextHour - 12 * MIN, 7 * MIN, { symbol: 'EWY', baseBasisBp: 1, noiseBp: 0.4 });
  let t = nextHour - 5 * MIN;
  // 连续 4 帧显著正基差（buyXyz：做多 xyz、做空 io，收 bRate - aRate）
  for (let i = 0; i < 4; i++, t += 1_000) rows.push(makeSampleRow(t, { symbol: 'EWY', basisBp: 12 }));
  // 保持轻微正基差，不触发早平，稳定跨过 nextHour
  for (let m = nextHour - 4 * MIN; m <= nextHour + 1 * MIN; m += 30_000) {
    rows.push(makeSampleRow(m, { symbol: 'EWY', basisBp: 9 }));
  }
  // 跨过整点后回归平仓
  for (let i = 0; i < 5; i++) {
    rows.push(makeSampleRow(nextHour + 2 * MIN + i * 1_000, { symbol: 'EWY', basisBp: 1 }));
  }

  // 注入带 +17ms 抖动的真实风格资金费（验证归一化后精准匹配整点）
  const fundingBySymbol: Record<string, FundingPoint[]> = {
    EWY: [
      { at: BASE_HOUR + 17, aRate: 0.0001, bRate: 0.0006 },  // +5 bp/h
      { at: nextHour + 17, aRate: 0.0001, bRate: 0.0006 },   // 整点结算 +5 bp => $100 * 5bp = +$0.05
    ],
  };

  const report = runStrategyReplay({
    symbols: ['EWY'],
    rows,
    fundingBySymbol,
    feeTiers: [0.864],
    delaysMs: [0],
    clipUsd: 100,
  });

  const cell = report.matrix.find(m => m.strategy === 'carry-v2')!;
  assert.ok(cell.entries >= 1);
  assert.equal(cell.naturalCloses, cell.entries);
  // 1 层 $100 跨 1 个整点收 +5bp 约 +$0.05（多层按实际持仓名义成比例）
  const expectedMinFund = 0.045 * cell.entries;
  assert.ok(cell.fundingUsd >= expectedMinFund, `资金费未按整点结算：${cell.fundingUsd}`);
  // 130% IO 返佣精确校验：self(80%) + referral(50%) = rebate130
  assert.ok(Math.abs((cell.selfRebateUsd + cell.referralRebateUsd) - cell.rebate130Usd) < 1e-5);
  assert.ok(Math.abs((cell.ioTurnoverUsd * 0.864 / 10_000 * 1.3) - cell.rebate130Usd) < 1e-5);
  assert.ok(Math.abs((cell.cashNetUsd + cell.rebate130Usd) - cell.netWithRebateUsd) < 1e-5);

  // 验证 mergeFundingMaps 官方实结优先，分片样本仅补齐官方缺失的整点
  const extraHour = nextHour + HOUR;
  const mixedRows = [
    makeSampleRow(nextHour - 10_000, { symbol: 'EWY', basisBp: 1, aFund: 0.0002, bFund: 0.0009 }),
    makeSampleRow(extraHour - 20_000, { symbol: 'EWY', basisBp: 1, aFund: 0.0001, bFund: 0.0003 }),
  ];
  const fromSamples = extractFundingFromSamples(mixedRows, ['EWY']);
  const merged = mergeFundingMaps(['EWY'], fromSamples, fundingBySymbol);
  assert.equal(merged.EWY.length, 3);
  assert.equal(merged.EWY[0].at, BASE_HOUR);
  assert.equal(merged.EWY[0].bRate, 0.0006); // 官方实结
  assert.equal(merged.EWY[1].at, nextHour);
  assert.equal(merged.EWY[1].bRate, 0.0006); // 官方实结优先，不被样本 0.0009 覆盖
  assert.equal(merged.EWY[2].at, extraHour);
  assert.equal(merged.EWY[2].bRate, 0.0003); // 官方缺失整点由分片整点前样本补齐
});

test('P1 #7 回归：extractFundingFromSamples 严禁采集整点后下一小时预测费率、不倒填小时起点且官方实结优先', () => {
  const settleHour = BASE_HOUR + HOUR; // 01:00:00
  const rows: ReplayRow[] = [
    // 00:30:00 小时中部样本：不得倒填回 00:00:00（零前视）
    makeSampleRow(BASE_HOUR + 30 * MIN, { symbol: 'NVDA', basisBp: 1, aFund: 0, bFund: 0.0099 }),
    // 00:54:59 距整点超过 5 分钟：不得采纳
    makeSampleRow(settleHour - 301_000, { symbol: 'NVDA', basisBp: 1, aFund: 0, bFund: 0.0088 }),
    // 00:59:45 整点前 15 秒真实待结费率：+0.0005
    makeSampleRow(settleHour - 15_000, { symbol: 'NVDA', basisBp: 1, aFund: 0, bFund: 0.0005 }),
    // 01:00:05 整点后 5 秒（Hyperliquid 已切换为下一小时预测费率）：-0.0004，严禁归到 01:00！
    makeSampleRow(settleHour + 5_000, { symbol: 'NVDA', basisBp: 1, aFund: 0, bFund: -0.0004 }),
  ];

  // 1) 仅提取样本时：01:00 必须严格取 00:59:45 的 +0.0005，绝不被 01:00:05 的 -0.0004 覆盖，且不倒填 00:00
  const extracted = extractFundingFromSamples(rows, ['NVDA']);
  assert.deepEqual(extracted.NVDA, [{ at: settleHour, aRate: 0, bRate: 0.0005 }]);

  // 2) R3 审查 PoC 完整回归：官方 01:00 实结 +0.0005 + 00:59:45 样本 +0.0005 + 01:00:05 样本 -0.0004 -> 必为 +0.0005
  const official: Record<string, FundingPoint[]> = {
    NVDA: [{ at: settleHour, aRate: 0, bRate: 0.0005 }],
  };
  const mergedPoc = mergeFundingMaps(['NVDA'], extracted, official);
  assert.deepEqual(mergedPoc.NVDA, [{ at: settleHour, aRate: 0, bRate: 0.0005 }]);

  // 3) 即使整点前估算样本与官方实结存在偏差，合并后也必须严格采用官方实结费率
  const driftedSample = extractFundingFromSamples([
    makeSampleRow(settleHour - 5_000, { symbol: 'NVDA', basisBp: 1, aFund: 0, bFund: -0.0004 }),
  ], ['NVDA']);
  const mergedOfficialWins = mergeFundingMaps(['NVDA'], driftedSample, official);
  assert.deepEqual(mergedOfficialWins.NVDA, [{ at: settleHour, aRate: 0, bRate: 0.0005 }]);
});

test('资费安全垫与跨整点留仓消融（ON vs OFF）：正套息临近整点留仓多收整点资费', () => {
  const nextHour = BASE_HOUR + HOUR;
  const rows: ReplayRow[] = [];
  const aFund = 0.0000;
  const bFund = 0.0004; // buyXyz 正套息 +4.0 bp/h

  // 1. 预热期：nextHour - 35min ~ nextHour - 28min，稳定基差 6bp，低噪声（sigma ≈ 1.0bp）
  pushWarmup(rows, nextHour - 35 * MIN, 7 * MIN, {
    symbol: 'SOXL', baseBasisBp: 6, noiseBp: 0.4, aFund, bFund,
  });

  // 2. 在 nextHour - 27min（距整点 27min，尚未进入 25min 安全垫窗口）构造强开仓信号（ON 与 OFF 同步开仓 1 层）
  //    execOpen ≈ 13 - 1 = 12.0 bp
  let t = nextHour - 27 * MIN;
  for (let i = 0; i < 4; i++, t += 1_000) {
    rows.push(makeSampleRow(t, { symbol: 'SOXL', basisBp: 13.0, aFund, bFund }));
  }
  // 维持中间基差直到 nextHour - 12min（edgeNet < 0，不触发早平）
  for (let m = nextHour - 25 * MIN; m <= nextHour - 12 * MIN; m += 60_000) {
    rows.push(makeSampleRow(m, { symbol: 'SOXL', basisBp: 11.5, aFund, bFund }));
  }

  // 3. 在 nextHour - 10min（距整点 10min <= holdFundingWindowMin=15min）：
  //    基差回落到 7.2bp（devBp ≈ +1.2bp < statBranch 1.5bp，平仓后不会二次重开）：
  //    execClose ≈ -8.2bp => edgeNet ≈ 12.0 - 8.2 - 1.21 = +2.59bp
  //    OFF 目标 baseCloseTarget ≈ 1.98bp -> 立即平仓离场（收 0 资金费）
  //    ON  目标 effCloseTarget = 1.98 + 4.0 = 5.98bp -> 进入 holding_for_funding 留仓吃整点资费！
  for (let i = 0; i < 6; i++) {
    rows.push(makeSampleRow(nextHour - 10 * MIN + i * 1_000, { symbol: 'SOXL', basisBp: 7.2, aFund, bFund }));
  }

  // 4. 维持到跨过整点 nextHour（ON 收到 +4bp = +$0.04 整点资金费），整点后 1min（imminentFundingBp=0）正常自然平仓
  for (let m = nextHour - 9 * MIN; m <= nextHour; m += 60_000) {
    rows.push(makeSampleRow(m, { symbol: 'SOXL', basisBp: 7.2, aFund, bFund }));
  }
  for (let i = 0; i < 5; i++) {
    rows.push(makeSampleRow(nextHour + 1 * MIN + i * 1_000, { symbol: 'SOXL', basisBp: 7.2, aFund, bFund }));
  }

  const fundingBySymbol: Record<string, FundingPoint[]> = {
    SOXL: [
      { at: BASE_HOUR, aRate: aFund, bRate: bFund },
      { at: nextHour, aRate: aFund, bRate: bFund },
    ],
  };

  const report = runStrategyReplay({
    symbols: ['SOXL'],
    rows,
    fundingBySymbol,
    feeTiers: [0.864],
    delaysMs: [0],
    clipUsd: 100,
    carryV2Config: { maxLayers: 1 },
  });

  const abl = report.fundingCushionAblation[0];
  assert.equal(abl.on.entries, 1, 'ON 应正常开仓 1 笔');
  assert.equal(abl.off.entries, 1, 'OFF 应同步开仓 1 笔');
  assert.equal(abl.on.naturalCloses, 1, 'ON 跨整点后应自然平仓');
  assert.equal(abl.off.naturalCloses, 1, 'OFF 整点前提前平仓');
  assert.equal(abl.off.fundingUsd, 0, 'OFF 在整点前提前离场，错失整点资金费');
  assert.ok(abl.on.fundingUsd > 0.03, `ON 应留仓吃满 +4bp 正资金费，实际 ${abl.on.fundingUsd}`);
  assert.ok(abl.deltaFundingUsd > 0.03, `ON 相对 OFF 资费增量应 > +$0.03，实际 ${abl.deltaFundingUsd}`);
  assert.ok(abl.deltaNetWithRebateUsd > 0.03, `ON 含返佣净利应显著高于 OFF，Δ=${abl.deltaNetWithRebateUsd}`);
  assert.ok(abl.deltaCashNetUsd > 0.03, `ON 纯现金净利也应显著高于 OFF，Δ=${abl.deltaCashNetUsd}`);
});

test('资费安全垫消融（ON vs OFF）：25->15min 临近整点正套息开仓安全垫提升捕捉效率', () => {
  const nextHour = BASE_HOUR + HOUR;
  const rows: ReplayRow[] = [];
  const aFund = 0.0000;
  const bFund = 0.0004; // buyXyz 正套息 +4.0 bp/h（ON 在 <=15min 时 settleCushionBp=+4.0bp > kappaBp=+3.0bp）

  // 预热至 nextHour - 12min（进入满额 15min 安全垫窗口），fairBasisBp ≈ 5.0bp, sigma = 1.0bp（噪声 ±0.35bp 均不触发）
  pushWarmup(rows, nextHour - 20 * MIN, 8 * MIN, {
    symbol: 'EWY', baseBasisBp: 5.0, noiseBp: 0.35, aFund, bFund,
  });

  // 在 nextHour - 10min 出现中等正偏离 basis = 6.1bp（devBp ≈ +1.1bp）：
  // OFF: statBranch = 1.5 * 1.0 = 1.5bp -> devBp=1.1 < 1.5 被挡住（0 入场）
  // ON : statBranch = max(0.5*1.0, 1.5 - 4.0) = 0.5bp, costBranch = 0.06bp, cashMargin ≈ +0.59 >= -0.5 -> 成功开仓并跨整点收资费！
  for (let i = 0; i < 4; i++) {
    rows.push(makeSampleRow(nextHour - 10 * MIN + i * 1_000, { symbol: 'EWY', basisBp: 6.1, aFund, bFund }));
  }
  for (let m = nextHour - 8 * MIN; m <= nextHour; m += 60_000) {
    rows.push(makeSampleRow(m, { symbol: 'EWY', basisBp: 6.1, aFund, bFund }));
  }
  // 整点后 2min 温和回归至 4.0bp 自然平仓
  for (let i = 0; i < 5; i++) {
    rows.push(makeSampleRow(nextHour + 2 * MIN + i * 1_000, { symbol: 'EWY', basisBp: 4.0, aFund, bFund }));
  }

  const fundingBySymbol: Record<string, FundingPoint[]> = {
    EWY: [
      { at: BASE_HOUR, aRate: aFund, bRate: bFund },
      { at: nextHour, aRate: aFund, bRate: bFund },
    ],
  };
  const report = runStrategyReplay({
    symbols: ['EWY'],
    rows,
    fundingBySymbol,
    feeTiers: [0.864],
    delaysMs: [0],
    clipUsd: 100,
    carryV2Config: { maxLayers: 1 },
  });
  const abl = report.fundingCushionAblation[0];
  assert.equal(abl.off.entries, 0, 'OFF 无安全垫时中等偏离被统计门槛挡住');
  assert.equal(abl.on.entries, 1, 'ON 借助 25->15min 资费安全垫成功捕捉高套息机会');
  assert.equal(abl.on.naturalCloses, 1);
  assert.ok(abl.on.fundingUsd > 0.03);
  assert.ok(abl.on.netWithRebateUsd > 0.02);
  assert.ok(abl.deltaNetWithRebateUsd > 0.02);
});

test('资费安全垫消融（ON vs OFF）：负套息临近整点放宽平仓门槛，提前逃顶免扣大额负资金费', () => {
  const nextHour = BASE_HOUR + HOUR;
  const rows: ReplayRow[] = [];
  // 开仓时先给零套息，使 ON/OFF 在 nextHour - 27min 同步开多 xyz / 空 io；随后资金费翻为 -3.5 bp/h 强负套息
  pushWarmup(rows, nextHour - 35 * MIN, 7 * MIN, {
    symbol: 'NBIS', baseBasisBp: 2, noiseBp: 0.4, aFund: 0, bFund: 0,
  });

  let t = nextHour - 27 * MIN;
  for (let i = 0; i < 4; i++, t += 1_000) {
    rows.push(makeSampleRow(t, { symbol: 'NBIS', basisBp: 11, aFund: 0, bFund: 0 }));
  }

  // 资金费反转为强负套息：aRate = +0.00035, bRate = 0 => buyXyz 套息 = -3.5 bp/h
  const negA = 0.00035;
  const negB = 0;
  for (let m = nextHour - 24 * MIN; m <= nextHour - 12 * MIN; m += 60_000) {
    rows.push(makeSampleRow(m, { symbol: 'NBIS', basisBp: 9.5, aFund: negA, bFund: negB }));
  }

  // 在 nextHour - 8min（距整点 8min <= 15min），价差回落到 basis=7.8bp：
  // 此时 edgeNet ≈ +1.0bp：低于常规 baseCloseTarget(~1.89bp)，但高于放宽后的 effCloseTarget = baseCloseTarget - 2.0bp！
  for (let i = 0; i < 6; i++) {
    rows.push(makeSampleRow(nextHour - 8 * MIN + i * 1_000, { symbol: 'NBIS', basisBp: 7.8, aFund: negA, bFund: negB }));
  }
  // 整点时维持 7.8bp，整点后 2min 彻底回归到 2bp 让 OFF 也平仓
  rows.push(makeSampleRow(nextHour, { symbol: 'NBIS', basisBp: 7.8, aFund: negA, bFund: negB }));
  for (let i = 0; i < 5; i++) {
    rows.push(makeSampleRow(nextHour + 2 * MIN + i * 1_000, { symbol: 'NBIS', basisBp: 4.0, aFund: negA, bFund: negB }));
  }

  const fundingBySymbol: Record<string, FundingPoint[]> = {
    NBIS: [
      { at: BASE_HOUR, aRate: 0, bRate: 0 },
      { at: nextHour, aRate: negA, bRate: negB },
    ],
  };

  const report = runStrategyReplay({
    symbols: ['NBIS'],
    rows,
    fundingBySymbol,
    feeTiers: [0.864],
    delaysMs: [0],
    clipUsd: 100,
    carryV2Config: { maxLayers: 1 },
  });

  const abl = report.fundingCushionAblation[0];
  assert.equal(abl.on.entries, 1);
  assert.equal(abl.off.entries, 1);
  // ON 借负套息提前逃离窗口（negFundingReliefBp）在整点前平仓，免交 -3.5bp 负资金费；OFF 硬扛过整点被扣资金费
  assert.equal(abl.on.fundingUsd, 0, `ON 应在负套息整点前平仓避免扣费，实际 ${abl.on.fundingUsd}`);
  assert.ok(abl.off.fundingUsd < -0.025, `OFF 应承担负资金费，实际 ${abl.off.fundingUsd}`);
  assert.ok(abl.deltaFundingUsd > 0.025);
});

test('风控不饿死正常信号 & 结构单边基差破局（carry-v2 破解 r17 零自然平仓死锁）', () => {
  const rows: ReplayRow[] = [];
  const t0 = BASE_HOUR + 5 * MIN;
  // 模拟 DRAM/NBIS 典型结构正基差（长期围绕 +15bp 波动，绝不过零！）：
  // r17 要求反向价差过零才能平仓 -> 0% 自然平仓死锁；carry-v2 去均值锚定 +15bp，轻松完成多轮自然平仓。
  pushWarmup(rows, t0, 7 * MIN, { symbol: 'DRAM', baseBasisBp: 15, noiseBp: 0.7, aFund: 0, bFund: 0.0001 });
  let t = t0 + 7 * MIN;
  for (let cycle = 0; cycle < 4; cycle++) {
    // 平滑推进偏离与回归（每 250ms 一帧，模拟真实 L2 流且不制造单帧 >6bp 跳空）
    for (const bp of [18, 21, 23, 23, 23, 23, 20, 17, 15, 14, 14, 14, 14, 15]) {
      rows.push(makeSampleRow(t, { symbol: 'DRAM', basisBp: bp, aFund: 0, bFund: 0.0001 }));
      t += 1_000;
    }
    for (let i = 0; i < 4; i++, t += 15_000) rows.push(makeSampleRow(t, { symbol: 'DRAM', basisBp: 15, aFund: 0, bFund: 0.0001 }));
  }

  const report = runStrategyReplay({
    symbols: ['DRAM'],
    rows,
    feeTiers: [0.864],
    delaysMs: [150],
    clipUsd: 100,
  });

  const r17 = report.matrix.find(c => c.strategy === 'r17')!;
  const cv2 = report.matrix.find(c => c.strategy === 'carry-v2')!;
  // r17 确实入场但无法过零自然平仓
  assert.ok(r17.entries >= 1);
  assert.equal(r17.naturalCloses, 0, '结构正基差未过零，r17 陷入 0 自然平死锁');
  // carry-v2 保持充沛交易活性（不饿死）且 100% 自然平仓 + 0 腿折损 + 严格正收益
  assert.ok(cv2.entries >= 3, `默认风控不得饿死正常信号，实际入场 ${cv2.entries}`);
  assert.equal(cv2.naturalCloseRate, 1);
  assert.equal(cv2.legAborts, 0);
  assert.ok(cv2.netWithRebateUsd > 0);
  assert.ok(cv2.netWithRebateUsd > r17.netWithRebateUsd);
  // 验证表格格式化包含所有关键章节
  const rendered = formatReplayReport(report);
  assert.ok(rendered.includes('主对标矩阵'));
  assert.ok(rendered.includes('资费安全垫'));
  assert.ok(rendered.includes('分品种对比'));
  assert.ok(rendered.includes('参考地址'));
});

test('参考地址成交基准汇总、离线资金费文件解析与异常输入边界', t => {
  const dir = makeTempDir('lab-sim-test-', t);
  const rows: ReplayRow[] = [
    { kind: 'order', observedAt: BASE_HOUR + 100, at: BASE_HOUR + 100, coin: 'xyz:NVDA', oid: 10, reduceOnly: false },
    { kind: 'order', observedAt: BASE_HOUR + 100, at: BASE_HOUR + 100, coin: 'io:NVDA', oid: 11, reduceOnly: false },
    // 盘口 stale 缺口不得清空 reduceOnly 标记
    { kind: 'gap', observedAt: BASE_HOUR + 110, symbol: 'xyz:NVDA|entropy:NVDA', reason: 'stale' },
    // isSnapshot: true 历史快照成交应被忽略
    { kind: 'fill', observedAt: BASE_HOUR + 115, at: BASE_HOUR + 115, isSnapshot: true, coin: 'xyz:NVDA', oid: 9, tid: 99, pos: 0, qty: 1, price: 100, feeUsd: 0.5, realizedPnlUsd: 5, side: 'buy' },
    { kind: 'fill', observedAt: BASE_HOUR + 120, at: BASE_HOUR + 120, isSnapshot: false, coin: 'xyz:NVDA', oid: 10, tid: 101, pos: 0, qty: 2, price: 100, feeUsd: 0.01728, realizedPnlUsd: 0, side: 'buy' },
    { kind: 'fill', observedAt: BASE_HOUR + 120, at: BASE_HOUR + 120, isSnapshot: false, coin: 'io:NVDA', oid: 11, tid: 102, pos: 0, qty: 2, price: 100.1, feeUsd: 0.01730, realizedPnlUsd: 0.2, side: 'sell' },
    // 重复 tid 应自动去重
    { kind: 'fill', observedAt: BASE_HOUR + 121, at: BASE_HOUR + 120, isSnapshot: false, coin: 'io:NVDA', oid: 11, tid: 102, pos: 0, qty: 2, price: 100.1, feeUsd: 0.01730, realizedPnlUsd: 0.2, side: 'sell' },
  ];

  const bench = summarizeReferenceFills(rows, ['NVDA']);
  assert.equal(bench.fills, 2);
  assert.equal(bench.matchedEvents, 1);
  assert.equal(bench.orders.regular, 2);
  assert.ok(Math.abs(bench.rebate130Usd - 0.01730 * 1.3) < 1e-6);
  assert.ok(Math.abs(bench.cashNetExclFundingUsd - (0.2 - 0.01728 - 0.01730)) < 1e-6);

  // 离线资金费文件两种格式解析
  const nativeFile = join(dir, 'funding-native.json');
  writeFileSync(nativeFile, JSON.stringify({
    NVDA: [{ at: BASE_HOUR + 17, aRate: 0.0001, bRate: 0.0002 }],
  }));
  const loadedNative = loadFundingFile(nativeFile, ['NVDA']);
  assert.deepEqual(loadedNative.NVDA, [{ at: BASE_HOUR, aRate: 0.0001, bRate: 0.0002 }]);

  const rawFile = join(dir, 'funding-raw.json');
  writeFileSync(rawFile, JSON.stringify({
    NVDA: {
      xyz: [{ time: BASE_HOUR + 12, fundingRate: '0.00015' }],
      io: [{ time: BASE_HOUR + 19, fundingRate: '0.00035' }],
    },
  }));
  const loadedRaw = loadFundingFile(rawFile, ['NVDA']);
  assert.deepEqual(loadedRaw.NVDA, [{ at: BASE_HOUR, aRate: 0.00015, bRate: 0.00035 }]);

  // 空数据安全返回，无效参数抛 RangeError
  const emptyReport = runStrategyReplay({ symbols: ['NVDA'], rows: [], feeTiers: [0.864], delaysMs: [0] });
  assert.equal(emptyReport.from, null);
  assert.equal(emptyReport.matrix[0].entries, 0);
  assert.throws(() => runStrategyReplay({ symbols: [], rows: [] }), RangeError);
  assert.throws(() => runStrategyReplay({ symbols: ['NVDA'], rows: [], feeTiers: [-1] }), RangeError);
  assert.throws(() => runStrategyReplay({ symbols: ['NVDA'], rows: [], delaysMs: [-5] }), RangeError);
  assert.throws(() => runStrategyReplay({ symbols: ['NVDA'], rows: [], clipUsd: 0 }), RangeError);
});
