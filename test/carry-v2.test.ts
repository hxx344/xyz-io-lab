import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CARRY_ALGO_VERSION, CARRY_V2_DEFAULT, EXPAND_SYMBOLS, LIVE_NVDA_REPLAY_CONFIG,
  carryV2BookMetrics, carryV2Costs,
  carryV2DisplayBands, carryV2DynamicLimitBps, carryV2FundingCushion,
  createCarryV2Estimator, createCarryV2Shadow, evaluateCarryV2Signal, simulateCarryV2,
} from '../src/reference-replay.ts';
import type { CarryV2Decision, CarryV2Layer, CarryV2SimTradeEvent, LiveBookTick, PairContext } from '../src/reference-types.ts';

const HOUR = 3_600_000;
const BASE = Date.UTC(2026, 11, 13, 0, 10, 0); // 00:10:00 UTC (50 min to next settle)

function makeCtx(at: number, aFund = 0, bFund = 0, isolated = false): PairContext {
  return {
    at, aMark: 100, bMark: 100, aOracle: 100, bOracle: 100,
    aFund, bFund, aIsolated: isolated, bIsolated: isolated, aGrowth: true, bGrowth: true,
  };
}

function makeTick(
  at: number,
  ioMid: number,
  opts: {
    symbol?: string;
    aMid?: number;
    halfSpread?: number;
    ioHalfSpread?: number;
    depthWalk?: number;
    xyzDepthWalk?: number;
    ioDepthWalk?: number;
    bboSz?: number;
    xyzBboSz?: number;
    ioBboSz?: number;
    aAt?: number;
    bAt?: number;
    ctx?: PairContext | null;
    book?: 'l2' | 'l2Book';
  } = {},
): LiveBookTick {
  const aMid = opts.aMid ?? 100;
  const hsA = opts.halfSpread ?? 0.005; // 1bp spread on xyz
  const hsB = opts.ioHalfSpread ?? hsA; // 1bp spread on io => 2bp BA_rt
  const walkA = opts.xyzDepthWalk ?? opts.depthWalk ?? 0;
  const walkB = opts.ioDepthWalk ?? opts.depthWalk ?? 0;
  const szA = opts.xyzBboSz ?? opts.bboSz ?? 5; // $500 at top of book => 0.42*500 = $210 -> capped $100
  const szB = opts.ioBboSz ?? opts.bboSz ?? 5;
  const aAt = opts.aAt ?? at;
  const bAt = opts.bAt ?? at;
  return {
    symbol: opts.symbol ?? 'NVDA',
    observedAt: at,
    aAt, bAt, aReceivedAt: at, bReceivedAt: at,
    aBid0: aMid - hsA, aAsk0: aMid + hsA, aBid0Sz: szA, aAsk0Sz: szA,
    aBid1k: aMid - hsA - walkA, aAsk1k: aMid + hsA + walkA,
    bBid0: ioMid - hsB, bAsk0: ioMid + hsB, bBid0Sz: szB, bAsk0Sz: szB,
    bBid1k: ioMid - hsB - walkB, bAsk1k: ioMid + hsB + walkB,
    book: opts.book ?? 'l2',
    context: opts.ctx === undefined ? makeCtx(at) : opts.ctx,
  };
}

function warmEstimator(est: ReturnType<typeof createCarryV2Estimator>, startAt = BASE, ioMid = 100, count = 31) {
  let at = startAt;
  for (let i = 0; i < count; i++) {
    at = startAt + i * 10_000;
    est.step(makeTick(at, ioMid), { layers: [] });
  }
  return at;
}

test('CARRY_V2_DEFAULT（冻结 carry-v3.5）常量、11 标的清单、双口径费率与 Fix-02 动态限价准确', () => {
  assert.equal(CARRY_ALGO_VERSION, 'carry-v3.5');
  assert.equal(EXPAND_SYMBOLS.length, 11);
  assert.deepEqual([...EXPAND_SYMBOLS.slice(0, 7)], ['NVDA', 'DRAM', 'SNDK', 'EWY', 'MU', 'SOXL', 'NBIS']);
  assert.deepEqual([...EXPAND_SYMBOLS.slice(7)], ['SKHX', 'GOOGL', 'META', 'AAPL']);

  assert.equal(CARRY_V2_DEFAULT.ewmaHalfLifeMin, 60);
  assert.equal(CARRY_V2_DEFAULT.warmupSamples, 30);
  assert.equal(CARRY_V2_DEFAULT.warmupMs, 180_000);
  assert.equal(CARRY_V2_DEFAULT.syncSkewMs, 750);
  assert.equal(CARRY_V2_DEFAULT.openConfirmFrames, 2);
  assert.equal(CARRY_V2_DEFAULT.openMinConfirmMs, 500);
  assert.equal(CARRY_V2_DEFAULT.closeConfirmFrames, 1);
  assert.equal(CARRY_V2_DEFAULT.closeGrossTargetBp, 4.8);
  assert.equal(CARRY_V2_DEFAULT.stopLossMtmBp, 15.0);
  assert.equal(CARRY_V2_DEFAULT.maxLayers, 3);
  assert.equal(CARRY_V2_DEFAULT.bboDepthFraction, 0.42);
  assert.equal(CARRY_V2_DEFAULT.causalCarryCredit, false);
  assert.equal(CARRY_V2_DEFAULT.cbThreshold, 3);
  assert.deepEqual([...CARRY_V2_DEFAULT.cbCooldownMs], [30_000, 120_000, 300_000]);
  assert.equal(CARRY_V2_DEFAULT.liqGuardPct, 12);
  assert.equal(CARRY_V2_DEFAULT.liqReducePct, 8);

  const costs = carryV2Costs();
  assert.ok(Math.abs(costs.rtCashBp - 3.456) < 1e-12);
  assert.ok(Math.abs(costs.rtNetBp - 1.2096) < 1e-12);
  const ideal = carryV2Costs(0.8208, 1.30);
  assert.ok(Math.abs(ideal.rtCashBp - 3.2832) < 1e-12);
  assert.ok(Math.abs(ideal.rtNetBp - 1.14912) < 1e-12);

  // Fix-02 动态 IOC 限价带宽：常规 clamp(max(11, baRt*1.0+2.5), 11, 18)，紧急恒为 20bp
  assert.equal(carryV2DynamicLimitBps(2.0), 11.0);
  assert.equal(carryV2DynamicLimitBps(8.5), 11.0);
  assert.ok(Math.abs(carryV2DynamicLimitBps(10.0) - 12.5) < 1e-12);
  assert.equal(carryV2DynamicLimitBps(20.0), 18.0);
  assert.equal(carryV2DynamicLimitBps(2.0, CARRY_V2_DEFAULT, true), 20.0);
});

test('严格无前视无偏 EWMA：决策仅见前序均值；异步帧>750ms 跳过更新且不清确认；>30m 断流重置', () => {
  const est = createCarryV2Estimator('NVDA');
  const lastWarm = warmEstimator(est, BASE, 100);
  const before = est.snapshot();
  assert.equal(before.algoVersion, 'carry-v3.5');
  assert.equal(before.warmed, true);
  assert.equal(before.fairBasisBp, 0);

  // 注入 +15bp 尖峰，该帧决策看到的 fairBasisBp 必须仍为 0（不含本帧基差）
  const spikeAt = lastWarm + 10_000;
  const dec = evaluateCarryV2Signal(est, makeTick(spikeAt, 100.15), { layers: [] });
  assert.equal(dec.fairBasisBp, 0);
  assert.equal(dec.action, 'hold');
  assert.equal(dec.reason, 'confirming_open');
  assert.equal(dec.confirmCount, 1);
  assert.ok(dec.devBp !== null && dec.devBp > 14);
  const fairAfterSpike = est.snapshot().fairBasisBp!;
  assert.ok(fairAfterSpike > 0);

  // 异步帧（skewMs=900 > 750）返回 skew_skip，既不更新 EWMA 也不清零确认计数
  const samplesBeforeSkew = est.snapshot().samples;
  const skewed = est.step(makeTick(spikeAt + 300, 100.50, { aAt: spikeAt + 300, bAt: spikeAt - 600 }), { layers: [] });
  assert.equal(skewed.action, 'hold');
  assert.equal(skewed.reason, 'skew_skip');
  assert.equal(est.snapshot().samples, samplesBeforeSkew);
  assert.equal(est.snapshot().fairBasisBp, fairAfterSpike);
  assert.equal(est.snapshot().confirmCount, 1);

  // 单帧非法 stale 不重置 EWMA
  const stale = est.step(makeTick(spikeAt + 5_000, 100, { aAt: spikeAt + 2_500 }), { layers: [] });
  assert.equal(stale.reason, 'invalid');
  assert.equal(est.snapshot().fairBasisBp, fairAfterSpike);
  assert.equal(est.snapshot().warmed, true);

  // 动态展示档位长度固定为 3 且落于 [-100, 1000]
  const bands = carryV2DisplayBands(est, makeTick(spikeAt + 6_000, 100.05), []);
  assert.ok(bands && bands.open.length === 3 && bands.close.length === 3);
  assert.ok(bands.open[0] < bands.open[1] && bands.open[1] < bands.open[2]);

  // 超过 30 分钟断流触发重置，重回预热
  const afterGap = est.step(makeTick(spikeAt + 31 * 60_000, 100.20), { layers: [] });
  assert.equal(afterGap.reason, 'warming');
  assert.equal(est.snapshot().samples, 1);
  assert.equal(est.snapshot().warmed, false);
});

test('#39 确认机制：K=2 且 >=500ms、废除单帧快确认、重复同源帧绝不递增 confirmCount 也不触发开仓', () => {
  const est = createCarryV2Estimator('NVDA');
  const t0 = warmEstimator(est, BASE, 100);

  // 强信号（+15bp >> reqEdge）：帧 1 必须 confirming_open，绝不单帧快开
  const f1 = est.step(makeTick(t0 + 1_000, 100.15), { layers: [] });
  assert.equal(f1.action, 'hold');
  assert.equal(f1.reason, 'confirming_open');
  assert.equal(f1.confirmCount, 1);

  // 重复同源时间帧（即使时间跨度已超过 500ms）绝不递增 confirmCount、绝不触发开仓
  const dup1 = est.step(makeTick(t0 + 1_200, 100.15, { aAt: t0 + 1_000, bAt: t0 + 1_000 }), { layers: [] });
  assert.equal(dup1.action, 'hold');
  assert.equal(dup1.reason, 'confirming_open');
  assert.equal(dup1.confirmCount, 1);

  const dup2 = est.step(makeTick(t0 + 1_700, 100.15, { aAt: t0 + 1_000, bAt: t0 + 1_000 }), { layers: [] });
  assert.equal(dup2.action, 'hold');
  assert.equal(dup2.reason, 'confirming_open');
  assert.equal(dup2.confirmCount, 1);

  // 推进新源帧但仍在 confirmStart 后 >=500ms（t0+1800）：confirmCount 升至 2 且放行开仓，附带动态 11bp 缓冲
  const f2 = est.step(makeTick(t0 + 1_800, 100.15), { layers: [] });
  assert.equal(f2.action, 'open');
  assert.equal(f2.reason, 'open_confirmed');
  assert.equal(f2.confirmCount, 2);
  assert.equal(f2.limitCushionBp, 11.0);
  assert.equal(f2.urgent, false);

  // 动作最小间隔节流（minActionIntervalMs=2000ms）
  const tooSoon = est.step(makeTick(t0 + 2_500, 100.15), { layers: [] });
  assert.equal(tooSoon.action, 'hold');
  assert.equal(tooSoon.reason, 'action_interval');

  // 确认期间底层中价剧烈跳动 > 8bp -> 重置确认计数为 1（防扫盘期追单）
  const estMove = createCarryV2Estimator('NVDA');
  const tm = warmEstimator(estMove, BASE, 100);
  const m1 = estMove.step(makeTick(tm + 1_000, 100.15, { aMid: 100 }), { layers: [] });
  assert.equal(m1.confirmCount, 1);
  const m2 = estMove.step(makeTick(tm + 1_600, 100.35, { aMid: 100.20 }), { layers: [] }); // mid +20bp > 8bp
  assert.equal(m2.action, 'hold');
  assert.equal(m2.reason, 'confirming_open');
  assert.equal(m2.confirmCount, 1);
});

test('因果资费保护：废除 8h 虚账与 holding_for_funding；保留负套息末 15m 提前平仓让利、整点前 6m 禁开与负套息禁加层', () => {
  const nextHour = Date.UTC(2026, 11, 13, 1, 0, 0);
  // 正套息不再产出 8h kappaBp 或 holding_for_funding 延迟平仓
  const fPos = carryV2FundingCushion(nextHour - 10 * 60_000, 3.5);
  assert.equal(fPos.kappaBp, 0);
  assert.equal(fPos.settleCushionBp, 0);
  assert.equal(fPos.effCarryCreditBp, 0);
  assert.equal(fPos.imminentFundingBp, 0);
  assert.equal(fPos.negFundingReliefBp, 0);

  // 负套息末 15m 触发提前离场让利（上限 2.0bp），窗口外为 0
  const fNegIn = carryV2FundingCushion(nextHour - 10 * 60_000, -2.5);
  const fNegOut = carryV2FundingCushion(nextHour - 20 * 60_000, -2.5);
  assert.equal(fNegIn.negFundingReliefBp, 2.0);
  assert.equal(fNegOut.negFundingReliefBp, 0);

  // 末 10m 持正套息仓达标即平仓（不再 holding_for_funding）
  const est = createCarryV2Estimator('NVDA');
  const warmEnd = warmEstimator(est, nextHour - 16 * 60_000, 100);
  const holdAt = warmEnd + 60_000; // 距整点 10m
  const layer: CarryV2Layer = {
    id: 1, side: 'buyXyz', entryAt: holdAt - 600_000, qty: 1, clipUsd: 100,
    xyzEntryPx: 100, ioEntryPx: 100.06, execOpenBp: 6.0, accruedFundingUsd: 0, lastFundingHour: nextHour,
  };
  const posCarryCtx = makeCtx(holdAt, 0, 0.00025); // +2.5 bp/h
  // ioMid=99.995 => aBid=99.995, bAsk=100.00 => grossNow = (99.995-100)+(100.06-100.00) = +5.5bp >= 4.8bp -> 直接平仓
  const closePos = est.step(makeTick(holdAt, 99.995, { ctx: posCarryCtx }), { layers: [layer] });
  assert.equal(closePos.action, 'close');
  assert.equal(closePos.reason, 'close_confirmed');
  assert.equal(closePos.holdingForFunding, false);

  // 末 10m 持负套息 -2.0bp/h：常规目标 ~4.7bp 降至 ~2.7bp，grossNow ≈ +3.5bp 立即平仓避费
  const estNeg = createCarryV2Estimator('NVDA');
  const wn = warmEstimator(estNeg, nextHour - 16 * 60_000, 100);
  const negAt = wn + 60_000;
  const negCarryCtx = makeCtx(negAt, 0.00020, 0); // -2.0 bp/h
  const closeNeg = estNeg.step(makeTick(negAt, 100.015, { ctx: negCarryCtx }), { layers: [layer] }); // gross ≈ 3.5bp
  assert.equal(closeNeg.action, 'close');
  assert.equal(closeNeg.reason, 'close_confirmed');

  // 整点前 <= 6m 常规套息禁开；正套息 >= 1.0bp/h 例外放行
  const estPre = createCarryV2Estimator('NVDA');
  const wp = warmEstimator(estPre, nextHour - 10 * 60_000, 100);
  const preAt = nextHour - 4 * 60_000; // 距整点 4m <= 6m
  const blockedPre = estPre.step(makeTick(preAt, 100.15, { ctx: makeCtx(preAt, 0, 0) }), { layers: [] });
  assert.equal(blockedPre.action, 'hold');
  assert.equal(blockedPre.reason, 'below_threshold');
  assert.ok(wp < preAt);
  const allowedPre1 = estPre.step(makeTick(preAt + 1_000, 100.15, { ctx: makeCtx(preAt + 1_000, 0, 0.00015) }), { layers: [] });
  assert.equal(allowedPre1.reason, 'confirming_open');
  const allowedPre2 = estPre.step(makeTick(preAt + 1_600, 100.15, { ctx: makeCtx(preAt + 1_600, 0, 0.00015) }), { layers: [] });
  assert.equal(allowedPre2.action, 'open');
});

test('微结构准入、确认制 MTM 硬止损（3 帧/2000ms + 5m 同向冷却）与库存老化时间止损（2 帧/250ms）', () => {
  const est = createCarryV2Estimator('NVDA');
  const t0 = warmEstimator(est, BASE, 100);

  // 1. IO 宽点差 baB > 6bp 拦截；总点差 baRt > 10bp 拦截；双腿 1k 穿档 > 4.5bp 拦截；薄深度拦截
  assert.equal(est.step(makeTick(t0 + 1_000, 100.20, { ioHalfSpread: 0.035 }), { layers: [] }).reason, 'baB_guard');
  assert.equal(est.step(makeTick(t0 + 2_000, 100.20, { halfSpread: 0.03, ioHalfSpread: 0.025 }), { layers: [] }).reason, 'baRt_guard');
  assert.equal(est.step(makeTick(t0 + 3_000, 100.20, { xyzDepthWalk: 0.05 }), { layers: [] }).reason, 'below_threshold');
  assert.equal(est.step(makeTick(t0 + 4_000, 100.20, { xyzBboSz: 0.1 }), { layers: [] }).reason, 'below_threshold'); // 0.42*$10=$4.2 < $15

  // 2. 确认制 MTM 硬止损（age >= 0.15h，mtmBp <= -15bp，3 帧 + >=2000ms）
  const stopLayer: CarryV2Layer = {
    id: 1, side: 'buyXyz', entryAt: t0 - 15 * 60_000, qty: 1, clipUsd: 100,
    xyzEntryPx: 100, ioEntryPx: 100.05, execOpenBp: 5.0, accruedFundingUsd: 0, lastFundingHour: BASE + HOUR,
  };
  // ioMid=100.25 => mtmGross ≈ -21bp, openFee ≈ 1.73bp => mtmBp ≈ -22.7bp <= -15bp
  const s1 = est.step(makeTick(t0 + 10_000, 100.25), { layers: [stopLayer] });
  assert.equal(s1.action, 'hold');
  assert.equal(s1.reason, 'confirming_stop');
  const s2 = est.step(makeTick(t0 + 11_000, 100.25), { layers: [stopLayer] });
  assert.equal(s2.action, 'hold');
  assert.equal(s2.reason, 'confirming_stop');
  const s3 = est.step(makeTick(t0 + 12_100, 100.25), { layers: [stopLayer] });
  assert.equal(s3.action, 'close');
  assert.equal(s3.reason, 'mtm_stop');
  assert.equal(s3.urgent, true);
  assert.equal(s3.limitCushionBp, 20.0);

  // 止损后 5 分钟内同向 buyXyz 被冷却屏蔽
  const cool = est.step(makeTick(t0 + 20_000, 100.20), { layers: [] });
  assert.equal(cool.action, 'hold');
  assert.equal(cool.reason, 'below_threshold');

  // 3. 时间老化止损（负/中性套息 >= 4h，2 帧 + >= 250ms 确认）
  const estAge = createCarryV2Estimator('NVDA');
  const ta = warmEstimator(estAge, BASE, 100);
  const oldLayer: CarryV2Layer = {
    id: 2, side: 'buyXyz', entryAt: ta - 4.5 * HOUR, qty: 1, clipUsd: 100,
    xyzEntryPx: 100, ioEntryPx: 100.04, execOpenBp: 4.0, accruedFundingUsd: 0, lastFundingHour: BASE + HOUR,
  };
  const a1 = estAge.step(makeTick(ta + 1_000, 100.04), { layers: [oldLayer] });
  assert.equal(a1.action, 'hold');
  assert.equal(a1.reason, 'confirming_time_stop');
  const a2 = estAge.step(makeTick(ta + 1_300, 100.04), { layers: [oldLayer] });
  assert.equal(a2.action, 'close');
  assert.equal(a2.reason, 'time_stop');
  assert.equal(a2.urgent, true);
  assert.equal(a2.limitCushionBp, 20.0);
});

test('熔断、#45/#46 成交后净逆向滑点保护与逐仓强平守卫', () => {
  const est = createCarryV2Estimator('NVDA');
  const t0 = warmEstimator(est, BASE, 100);

  // 1. 连续 3 次单腿/预言机拒单触发第一档 30s 冷却（原 v2 为 4 次/15s）
  est.recordReject(t0 + 100, 'singleLeg');
  est.recordReject(t0 + 200, 'oracle');
  assert.equal(est.snapshot().cbUntil, null);
  est.recordReject(t0 + 300, 'singleLeg');
  assert.equal(est.snapshot().cbUntil, t0 + 300 + 30_000);
  const blocked = est.step(makeTick(t0 + 1_000, 100.20), { layers: [] });
  assert.equal(blocked.action, 'hold');
  assert.equal(blocked.reason, 'circuit');

  // 2. #46 滑点滑窗与 recordCleanFill 交互：recordCleanFill 只清 cbStage，绝不清 recentFillSlips！
  const estSlip = createCarryV2Estimator('NVDA');
  const ts = warmEstimator(estSlip, BASE, 100);
  // 平行跳价 net adverse = 0bp 不触发
  assert.equal(estSlip.recordFillSlippage(ts + 1_000, 0), false);
  estSlip.recordCleanFill();
  // 连续 3 笔均值 (7 + 7 + 7)/3 = 7bp > 6bp，即使每笔后都调 recordCleanFill()，第 3 笔仍必须触发 30s 熔断！
  assert.equal(estSlip.recordFillSlippage(ts + 2_000, 7.0), false);
  estSlip.recordCleanFill();
  assert.equal(estSlip.recordFillSlippage(ts + 3_000, 7.0), false);
  estSlip.recordCleanFill();
  assert.equal(estSlip.recordFillSlippage(ts + 4_000, 7.0), true);
  assert.equal(estSlip.snapshot().cbUntil, ts + 4_000 + 30_000);
  assert.equal(estSlip.snapshot().cbStage, 1);

  // 单笔 > 10bp 立即升级至第二档 120s 熔断
  assert.equal(estSlip.recordFillSlippage(ts + 50_000, 11.5), true);
  assert.equal(estSlip.snapshot().cbUntil, ts + 50_000 + 120_000);
  assert.equal(estSlip.snapshot().cbStage, 2);

  // 3. 逐仓 liqGuardPct=12 禁开，liqReducePct=8 紧急 20bp 减仓；全仓不受影响
  const isoCtx = makeCtx(t0 + 40_000, 0, 0, true);
  const liqBlock = est.step(makeTick(t0 + 40_000, 100.20, { ctx: isoCtx }), { layers: [], liqDistPct: 11.5 });
  assert.equal(liqBlock.action, 'hold');
  assert.equal(liqBlock.reason, 'liqguard');

  const layer: CarryV2Layer = {
    id: 1, side: 'buyXyz', entryAt: t0, qty: 1, clipUsd: 100,
    xyzEntryPx: 100, ioEntryPx: 100.1, execOpenBp: 10, accruedFundingUsd: 0, lastFundingHour: BASE + HOUR,
  };
  const liqReduce = est.step(makeTick(t0 + 41_000, 100.20, { ctx: isoCtx }), { layers: [layer], liqDistPct: 7.5 });
  assert.equal(liqReduce.action, 'close');
  assert.equal(liqReduce.reason, 'liqguard');
  assert.equal(liqReduce.urgent, true);
  assert.equal(liqReduce.limitCushionBp, 20.0);

  // 全仓（isIsolated=false）即使 liqDistPct=5% 也不误伤
  const crossCtx = makeCtx(t0 + 45_000, 0, 0, false);
  const c1 = est.step(makeTick(t0 + 45_000, 100.20, { ctx: crossCtx }), { layers: [], liqDistPct: 5.0 });
  assert.equal(c1.reason, 'confirming_open');
  const c2 = est.step(makeTick(t0 + 45_600, 100.20, { ctx: crossCtx }), { layers: [], liqDistPct: 5.0 });
  assert.equal(c2.action, 'open');
});

test('24/7 双口径影子账本（carry-v3.5）：保守 0.864bp/150ms vs 理想 0.8208bp/0ms，<=16 KiB 重启还原并拒绝旧版快照', () => {
  const shadow = createCarryV2Shadow(['NVDA', 'MU'], { startedAt: BASE });
  let t = BASE;
  for (let i = 0; i < 32; i++) {
    t = BASE + i * 10_000;
    shadow.onTick(makeTick(t, 100));
  }
  // 制造 +15bp 偏离并持续 >= 500ms，随后补帧触发保守 150ms 延迟成交
  shadow.onTick(makeTick(t + 1_000, 100.15));
  shadow.onTick(makeTick(t + 1_600, 100.15));
  shadow.onTick(makeTick(t + 1_800, 100.15));
  // 间隔 >= 2000ms 后回归触发双账本自然平仓
  shadow.onTick(makeTick(t + 4_000, 99.98));
  shadow.onTick(makeTick(t + 4_200, 99.98));

  const view = shadow.view(t + 4_200);
  assert.equal(view.policy, 'carry-v2');
  assert.equal(view.algoVersion, 'carry-v3.5');
  assert.equal(view.conservative.feeBps, 0.864);
  assert.equal(view.conservative.delayMs, 150);
  assert.equal(view.ideal.feeBps, 0.8208);
  assert.equal(view.ideal.delayMs, 0);
  assert.ok(view.conservative.entries >= 1 && view.conservative.naturalCloses >= 1);
  assert.ok(view.ideal.entries >= 1 && view.ideal.naturalCloses >= 1);

  const c = view.conservative;
  assert.ok(Math.abs(c.selfRebateUsd + c.referralRebateUsd - c.expectedRebateUsd) < 1e-5);
  assert.ok(Math.abs(c.cashNetUsd + c.expectedRebateUsd - c.netWithRebateUsd) < 1e-5);

  const saved = shadow.exportState();
  assert.ok(Buffer.byteLength(saved) <= 16 * 1024);
  const restored = createCarryV2Shadow(['NVDA', 'MU'], { startedAt: BASE });
  assert.equal(restored.importState(saved), true);
  const rv = restored.view(t + 4_200);
  assert.equal(rv.restarts, 1);
  assert.equal(rv.algoVersion, 'carry-v3.5');
  assert.equal(rv.conservative.entries, c.entries);
  assert.equal(rv.conservative.naturalCloses, c.naturalCloses);
  assert.equal(rv.conservative.netWithRebateUsd, c.netWithRebateUsd);
  assert.equal(rv.startedAt, BASE);
  // 缺少 algoVersion 的旧 carry-v2 影子快照必须被拒绝（防止旧 5 层账本混入 carry-v3.5）
  const legacyNoAlgo = JSON.parse(saved);
  delete legacyNoAlgo.algoVersion;
  assert.equal(restored.importState(JSON.stringify(legacyNoAlgo)), false);
  assert.equal(restored.importState('{"bad":true}'), false);
});

test('R3 P1 回归：shadow.importState 原子提交且 11 品种×3 层满载双账本（66 层）<= 16 KiB', () => {
  const full = createCarryV2Shadow(EXPAND_SYMBOLS, { startedAt: BASE, config: { equityUsd: 10_000 } });
  let t = BASE;
  for (let i = 0; i < 31; i++) {
    t = BASE + i * 10_000;
    for (const sym of EXPAND_SYMBOLS) full.onTick(makeTick(t, 100, { symbol: sym }));
  }
  // 连续 3 档加仓（每次间隔 >= 3s 且满足 500ms 确认 + 150ms 延迟成交）
  for (let layer = 1; layer <= 3; layer++) {
    const spike = 100 + 0.12 + layer * 0.06;
    t += 3_000;
    for (const sym of EXPAND_SYMBOLS) full.onTick(makeTick(t, spike, { symbol: sym }));
    t += 600;
    for (const sym of EXPAND_SYMBOLS) full.onTick(makeTick(t, spike, { symbol: sym }));
    t += 200;
    for (const sym of EXPAND_SYMBOLS) full.onTick(makeTick(t, spike, { symbol: sym }));
  }
  const fullView = full.view(t);
  assert.equal(fullView.conservative.openLayers, 33, '11 品种×3 层应满载 33 层');
  assert.equal(fullView.ideal.openLayers, 33, '理想对照应满载 33 层');
  const fullRaw = full.exportState();
  const fullBytes = Buffer.byteLength(fullRaw);
  assert.ok(fullBytes <= 16 * 1024, `满载 66 层双账本应 <= 16 KiB，实际 ${fullBytes} B`);
  const parsedFull = JSON.parse(fullRaw);
  assert.equal(parsedFull.algoVersion, 'carry-v3.5');
  assert.ok(parsedFull.ideal, '满载 66 层仍保留 ideal 账本不裁剪');

  const restored = createCarryV2Shadow(EXPAND_SYMBOLS, { startedAt: BASE + 999_999, config: { equityUsd: 10_000 } });
  assert.equal(restored.importState(fullRaw), true);
  const rv = restored.view(t);
  assert.equal(rv.startedAt, BASE);
  assert.equal(rv.restarts, 1);
  assert.equal(rv.conservative.openLayers, 33);
  assert.equal(rv.ideal.openLayers, 33);
  assert.ok(!Number.isNaN(rv.conservative.mtmWithRebateUsd));

  // 损坏层 / 半途 null 行 / 坏 ideal 均原子拒绝且不留脏状态
  const clean = createCarryV2Shadow(EXPAND_SYMBOLS, { startedAt: BASE + 5_000, config: { equityUsd: 10_000 } });
  const beforeClean = JSON.stringify(clean.view(t));

  const badLayerQty = structuredClone(parsedFull);
  badLayerQty.conservative.s[0][2][0][3] = -1;
  assert.equal(clean.importState(JSON.stringify(badLayerQty)), false);
  assert.equal(JSON.stringify(clean.view(t)), beforeClean);

  const midNull = structuredClone(parsedFull);
  midNull.conservative.s[1] = null;
  assert.equal(clean.importState(JSON.stringify(midNull)), false);
  assert.equal(clean.view(t).restarts, 0);
  assert.equal(clean.view(t).conservative.openLayers, 0);

  const badIdeal = structuredClone(parsedFull);
  badIdeal.ideal.s[0][1][4] = BASE - 100; // lastAt < firstAt
  assert.equal(clean.importState(JSON.stringify(badIdeal)), false);
  assert.equal(clean.view(t).restarts, 0);

  // estimator.importState 拒绝非法时间戳并保持原状
  const est = createCarryV2Estimator('NVDA');
  assert.equal(est.importState({
    algoVersion: 'carry-v3.5',
    fairBasisBp: 1, madBasisBp: 0.5, samples: 10, firstAt: null, lastAt: null,
    lastFillAAt: 0, lastFillBAt: 0, cbUntil: null, cbStage: 0,
  }), false);
  assert.equal(est.snapshot().samples, 0);
});

test('simulateCarryV2 离线统一仿真支持归档行格式、2× 跨所保证金上限与严格因果资金费率', () => {
  const rows: (Record<string, unknown> & { kind: string; observedAt: number })[] = [];
  const mkRow = (at: number, ioMid: number) => ({
    kind: 'sample', observedAt: at, t: at, receivedAt: at, decisionAt: at,
    symbol: 'xyz:NVDA|entropy:NVDA', ratio: 1,
    aAt: at, bAt: at, aDepthAt: at, bDepthAt: at, aIndex: 100, bIndex: ioMid,
    aBid0: 99.995, aAsk0: 100.005, aBid1k: 99.995, aAsk1k: 100.005,
    bBid0: ioMid - 0.005, bAsk0: ioMid + 0.005, bBid1k: ioMid - 0.005, bAsk1k: ioMid + 0.005,
    aBid0Sz: 5, aAsk0Sz: 5, bBid0Sz: 5, bAsk0Sz: 5,
  });
  let at = BASE;
  for (let i = 0; i < 32; i++) { at = BASE + i * 10_000; rows.push(mkRow(at, 100)); }
  rows.push(mkRow(at + 1_000, 100.16));
  rows.push(mkRow(at + 1_600, 100.16));
  rows.push(mkRow(at + 1_800, 100.16));
  // 跨过整点收取资金费
  const pastHour = Date.UTC(2026, 11, 13, 1, 1, 0);
  rows.push(mkRow(pastHour, 99.98));
  rows.push(mkRow(pastHour + 200, 99.98));

  const res = simulateCarryV2({
    symbols: ['NVDA'],
    rows,
    fundingBySymbol: { NVDA: [{ at: Date.UTC(2026, 11, 13, 1, 0, 0), aRate: 0, bRate: 0.0005 }] },
    delayMs: 150,
  });
  assert.equal(res.policy, 'carry-v2');
  assert.equal(res.algoVersion, 'carry-v3.5');
  assert.ok(res.ledger.entries >= 1);
  assert.ok(res.ledger.naturalCloses >= 1);
  assert.ok(res.ledger.fundingUsd > 0, '跨整点持有 buyXyz 且 bRate > aRate 应收到正资金费');
  assert.ok(res.ledger.expectedRebateUsd > 0);
  assert.ok(res.ledger.netWithRebateUsd > res.ledger.cashNetUsd);
  assert.equal(carryV2BookMetrics(makeTick(BASE, 100, { aAt: BASE + 10 })), null);
});

test('r23 门控细分 gateDetail、wouldPassEdge 与 recentFillSlips 重启持久化（不改变 reason 与交易行为）', () => {
  const nextHour = Date.UTC(2026, 11, 13, 1, 0, 0);

  // 1. LIVE_NVDA_REPLAY_CONFIG 与实盘 NVDA $12×3 + 6s 冷却一致
  assert.equal(LIVE_NVDA_REPLAY_CONFIG.maxLayers, 3);
  assert.equal(LIVE_NVDA_REPLAY_CONFIG.clipMinUsd, 10);
  assert.equal(LIVE_NVDA_REPLAY_CONFIG.clipMaxUsd, 12);
  assert.equal(LIVE_NVDA_REPLAY_CONFIG.equityUsd, 800);
  assert.equal(LIVE_NVDA_REPLAY_CONFIG.postFlatCooldownMs, 6_000);

  // 2. 六大 allowedSides 子门控细分（reason 仍为 below_threshold，gateDetail 精确拆解，wouldPassEdge 准确反映边际达标）
  const est = createCarryV2Estimator('NVDA');
  const t0 = warmEstimator(est, BASE, 100);

  // 2a. slip1k_guard
  const dSlip = est.step(makeTick(t0 + 1_000, 100.20, { xyzDepthWalk: 0.05 }), { layers: [] });
  assert.equal(dSlip.reason, 'below_threshold');
  assert.equal(dSlip.gateDetail, 'slip1k_guard');
  assert.equal(dSlip.wouldPassEdge, true);

  // 2b. depth_below_min
  const dDepth = est.step(makeTick(t0 + 2_000, 100.20, { xyzBboSz: 0.1 }), { layers: [] });
  assert.equal(dDepth.reason, 'below_threshold');
  assert.equal(dDepth.gateDetail, 'depth_below_min');
  assert.equal(dDepth.wouldPassEdge, true);

  // 2c. baB_guard & baRt_guard with wouldPassEdge=true (large edge) vs false (tiny edge)
  const dBaBHigh = est.step(makeTick(t0 + 3_000, 100.20, { ioHalfSpread: 0.035 }), { layers: [] });
  assert.equal(dBaBHigh.reason, 'baB_guard');
  assert.equal(dBaBHigh.gateDetail, 'baB_guard');
  assert.equal(dBaBHigh.wouldPassEdge, true);

  const dBaBLow = est.step(makeTick(t0 + 4_000, 100.002, { ioHalfSpread: 0.035 }), { layers: [] });
  assert.equal(dBaBLow.reason, 'baB_guard');
  assert.equal(dBaBLow.gateDetail, 'baB_guard');
  assert.equal(dBaBLow.wouldPassEdge, false);

  // 2d. pre_hour_no_open
  const estPre = createCarryV2Estimator('NVDA');
  warmEstimator(estPre, nextHour - 10 * 60_000, 100);
  const preAt = nextHour - 4 * 60_000;
  const dPre = estPre.step(makeTick(preAt, 100.20, { ctx: makeCtx(preAt, 0, 0) }), { layers: [] });
  assert.equal(dPre.reason, 'below_threshold');
  assert.equal(dPre.gateDetail, 'pre_hour_no_open');
  assert.equal(dPre.wouldPassEdge, true);

  // 2e. neg_carry_no_stack（持仓 1 层 + 负套息 -0.5bp/h 时禁止加第 2 层）
  const estStack = createCarryV2Estimator('NVDA');
  const ts = warmEstimator(estStack, BASE, 100);
  const existingLayer: CarryV2Layer = {
    id: 1, side: 'buyXyz', entryAt: ts - 60_000, qty: 1, clipUsd: 100,
    xyzEntryPx: 100, ioEntryPx: 100.08, execOpenBp: 8.0, accruedFundingUsd: 0, lastFundingHour: nextHour,
  };
  const dNegStack = estStack.step(
    makeTick(ts + 5_000, 100.25, { ctx: makeCtx(ts + 5_000, 0.00005, 0) }),
    { layers: [existingLayer] },
  );
  assert.equal(dNegStack.reason, 'below_threshold');
  assert.equal(dNegStack.gateDetail, 'neg_carry_no_stack');
  assert.equal(dNegStack.wouldPassEdge, true);

  // 2f. stop_cooldown（MTM 硬止损后 5m 同向冷却）
  const estStop = createCarryV2Estimator('NVDA');
  const tStop = warmEstimator(estStop, BASE, 100);
  const stopLayer: CarryV2Layer = {
    id: 1, side: 'buyXyz', entryAt: tStop - 15 * 60_000, qty: 1, clipUsd: 100,
    xyzEntryPx: 100, ioEntryPx: 100.05, execOpenBp: 5.0, accruedFundingUsd: 0, lastFundingHour: nextHour,
  };
  estStop.step(makeTick(tStop + 10_000, 100.25), { layers: [stopLayer] });
  estStop.step(makeTick(tStop + 11_000, 100.25), { layers: [stopLayer] });
  const stopFire = estStop.step(makeTick(tStop + 12_100, 100.25), { layers: [stopLayer] });
  assert.equal(stopFire.reason, 'mtm_stop');
  assert.equal(stopFire.gateDetail, 'mtm_stop');
  const dStopCool = estStop.step(makeTick(tStop + 20_000, 100.20), { layers: [] });
  assert.equal(dStopCool.reason, 'below_threshold');
  assert.equal(dStopCool.gateDetail, 'stop_cooldown');
  assert.equal(dStopCool.wouldPassEdge, true);

  // 2g. confirm_mid_move（#39 确认窗内中间价漂移 > 4bp 重置确认计数）
  const estMove = createCarryV2Estimator('NVDA');
  const tm = warmEstimator(estMove, BASE, 100);
  const c1 = estMove.step(makeTick(tm + 1_000, 100.16, { aMid: 100 }), { layers: [] });
  assert.equal(c1.reason, 'confirming_open');
  assert.equal(c1.gateDetail, 'confirming_open');
  const c2 = estMove.step(makeTick(tm + 1_600, 100.16 * 1.001, { aMid: 100 * 1.001 }), { layers: [] }); // +10bp mid jump > 4bp
  assert.equal(c2.reason, 'confirming_open');
  assert.equal(c2.gateDetail, 'confirm_mid_move');

  // 3. recentFillSlips 跨重启持久化 + 校验拒绝非法数组 + 向后兼容缺省字段
  const estSlipA = createCarryV2Estimator('NVDA');
  const tsp = warmEstimator(estSlipA, BASE, 100);
  assert.equal(estSlipA.recordFillSlippage(tsp + 1_000, 7.0), false);
  assert.equal(estSlipA.recordFillSlippage(tsp + 2_000, 7.0), false);
  const exported = estSlipA.exportState();
  assert.deepEqual(exported.recentFillSlips, [7, 7]);

  const estSlipB = createCarryV2Estimator('NVDA');
  assert.equal(estSlipB.importState(exported), true);
  // 重启后第 3 笔 7bp 立即拉满 3 笔滑窗均值 7bp > 6bp -> 触发 30s 熔断！
  assert.equal(estSlipB.recordFillSlippage(tsp + 3_000, 7.0), true);
  assert.equal(estSlipB.snapshot().cbUntil, tsp + 3_000 + 30_000);
  assert.equal(estSlipB.snapshot().cbStage, 1);

  // 缺省 recentFillSlips 向后兼容旧版状态文件
  const legacyExport = { ...exported };
  delete legacyExport.recentFillSlips;
  const estLegacy = createCarryV2Estimator('NVDA');
  assert.equal(estLegacy.importState(legacyExport), true);
  assert.equal(estLegacy.recordFillSlippage(tsp + 3_000, 7.0), false); // 旧版无滑窗，第 1 笔不触发

  // 非法 recentFillSlips（超长 >16 或越界 >1000 或 NaN）必须原子拒绝
  const estBad = createCarryV2Estimator('NVDA');
  assert.equal(estBad.importState({ ...exported, recentFillSlips: Array(17).fill(1) }), false);
  assert.equal(estBad.importState({ ...exported, recentFillSlips: [1001] }), false);
  assert.equal(estBad.importState({ ...exported, recentFillSlips: [Number.NaN] }), false);
  assert.equal(estBad.snapshot().samples, 0);

  // R3 P1 #1 回归：异常闪崩滑点 (>1000bp / <-1000bp) 经 recordFillSlippage 钳制至 [-1000, 1000]，
  // 仍触发单笔熔断且 exportState -> importState 绝不会因越界在重启/升级时触发 WRONG_STATE
  const estClamp = createCarryV2Estimator('NVDA');
  const tc = warmEstimator(estClamp, BASE, 100);
  assert.equal(estClamp.recordFillSlippage(tc + 1_000, -1_800), false);
  assert.deepEqual(estClamp.exportState().recentFillSlips, [-1000]);
  assert.equal(estClamp.recordFillSlippage(tc + 2_000, 2_500), true); // 单笔熔断仍正常触发
  const estClampRestore = createCarryV2Estimator('NVDA');
  assert.equal(estClampRestore.importState(estClamp.exportState()), true);

  // 关闭熔断清窗以直接核验正负双侧越界均被钳制为 [1000, -1000] 并通过 importState
  const estClampBoth = createCarryV2Estimator('NVDA', { maxSingleFillSlipBp: 0, maxRollingFillSlipBp: 0 });
  const tcb = warmEstimator(estClampBoth, BASE, 100);
  assert.equal(estClampBoth.recordFillSlippage(tcb + 1_000, 2_500), false);
  assert.equal(estClampBoth.recordFillSlippage(tcb + 2_000, -1_800), false);
  const clampedExport = estClampBoth.exportState();
  assert.deepEqual(clampedExport.recentFillSlips, [1000, -1000]);
  assert.equal(createCarryV2Estimator('NVDA').importState(clampedExport), true);

  // R3 P3 #2 回归：compactView() 钳制极端 >10% (1500bp) 价差脉冲，防止 trading-platform 丢弃整块影子面板
  const spikeShadow = createCarryV2Shadow(['NVDA'], { startedAt: BASE });
  let tk = BASE;
  for (let i = 0; i < 32; i++) {
    tk = BASE + i * 10_000;
    spikeShadow.onTick(makeTick(tk, 100));
  }
  spikeShadow.onTick(makeTick(tk + 1_000, 118, { ctx: makeCtx(tk + 1_000, 0, 0.25) })); // +1800bp basis & +2500bp/h carry
  const compactSpike = spikeShadow.compactView(tk + 1_000);
  const nvdaSym = compactSpike.symbols[0];
  assert.ok(nvdaSym.basisBp !== null && nvdaSym.basisBp >= -1000 && nvdaSym.basisBp <= 1000);
  assert.ok(nvdaSym.fairBasisBp === null || (nvdaSym.fairBasisBp >= -1000 && nvdaSym.fairBasisBp <= 1000));
  assert.ok(nvdaSym.sigmaBp >= 0 && nvdaSym.sigmaBp <= 1000);
  assert.ok(nvdaSym.carryBuyBph >= -1000 && nvdaSym.carryBuyBph <= 1000);
});

test('r23 simulateCarryV2 onTrade/onDecision/collectGateSummary 零行为改动且准确上报事件与门控汇总', () => {
  const rows: (Record<string, unknown> & { kind: string; observedAt: number })[] = [];
  const mkRow = (at: number, ioMid: number, extra: Record<string, unknown> = {}) => ({
    kind: 'sample', observedAt: at, t: at, receivedAt: at, decisionAt: at,
    symbol: 'xyz:NVDA|entropy:NVDA', ratio: 1,
    aAt: at, bAt: at, aDepthAt: at, bDepthAt: at, aIndex: 100, bIndex: ioMid,
    aBid0: 99.995, aAsk0: 100.005, aBid1k: 99.995, aAsk1k: 100.005,
    bBid0: ioMid - 0.005, bAsk0: ioMid + 0.005, bBid1k: ioMid - 0.005, bBid1kSz: 5, bAsk1k: ioMid + 0.005,
    aBid0Sz: 5, aAsk0Sz: 5, bBid0Sz: 5, bAsk0Sz: 5,
    ...extra,
  });
  let at = BASE;
  for (let i = 0; i < 32; i++) { at = BASE + i * 10_000; rows.push(mkRow(at, 100)); }
  // 被 baB_guard 拦截的边际达标帧
  rows.push(mkRow(at + 500, 100.20, { bBid0: 100.16, bAsk0: 100.24, bBid1k: 100.16, bAsk1k: 100.24 }));
  // 正常开仓 + 150ms 延迟成交
  rows.push(mkRow(at + 1_000, 100.16));
  rows.push(mkRow(at + 1_600, 100.16));
  rows.push(mkRow(at + 1_800, 100.16));
  // 正常回归平仓
  rows.push(mkRow(at + 5_000, 99.98));
  rows.push(mkRow(at + 5_200, 99.98));
  // 再次触发开仓但在 150ms 到达帧发生极端双腿跳价（超出 11bp 限价 -> ioc_zero_miss）
  rows.push(mkRow(at + 12_000, 100.16));
  rows.push(mkRow(at + 12_600, 100.16));
  rows.push(mkRow(at + 12_800, 100.16, {
    aBid0: 100.25, aAsk0: 100.26, aBid1k: 100.25, aAsk1k: 100.26,
    bBid0: 99.90, bAsk0: 99.91, bBid1k: 99.90, bAsk1k: 99.91,
  }));

  const baseline = simulateCarryV2({
    symbols: ['NVDA'], rows, config: LIVE_NVDA_REPLAY_CONFIG, feeBps: 0.864, delayMs: 150,
  });
  const trades: CarryV2SimTradeEvent[] = [];
  const decisions: Array<{ at: number; decision: CarryV2Decision }> = [];
  const hooked = simulateCarryV2({
    symbols: ['NVDA'], rows, config: LIVE_NVDA_REPLAY_CONFIG, feeBps: 0.864, delayMs: 150,
    collectGateSummary: true,
    onTrade: ev => { trades.push(ev); },
    onDecision: (_sym, tick, decision) => { decisions.push({ at: tick.observedAt, decision }); },
  });

  // 逐位一致：启用回调与汇总绝不改变仿真账本结果
  assert.deepEqual(hooked.ledger, baseline.ledger);
  assert.equal(baseline.gateSummary, undefined);
  assert.ok(hooked.gateSummary && Object.keys(hooked.gateSummary.portfolio).length > 0);
  assert.equal(decisions.length, rows.length);

  // 验证 gateSummary 统计到 baB_guard 边际达标拦截
  const baBEntry = hooked.gateSummary.portfolio.baB_guard;
  assert.ok(baBEntry && baBEntry.total >= 1 && baBEntry.wouldPassEdge >= 1);
  assert.equal(hooked.gateSummary.bySymbol.NVDA.baB_guard?.total, baBEntry.total);

  // 验证 onTrade 发出 open(fill)、close(fill)、ioc_zero_miss 事件
  const openEv = trades.find(e => e.action === 'open' && e.outcome === 'fill');
  const closeEv = trades.find(e => e.action === 'close' && e.outcome === 'fill');
  const missEv = trades.find(e => e.outcome === 'ioc_zero_miss');
  assert.ok(openEv && openEv.symbol === 'NVDA' && openEv.side === 'buyXyz' && openEv.qty > 0);
  assert.ok(closeEv && closeEv.symbol === 'NVDA' && closeEv.holdMs !== null && closeEv.holdMs > 0);
  assert.ok(missEv && missEv.symbol === 'NVDA' && missEv.action === 'open' && missEv.xyzFillPx === null);
});
