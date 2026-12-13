import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CARRY_V2_DEFAULT, EXPAND_SYMBOLS, carryV2BookMetrics, carryV2Costs, carryV2FundingCushion,
  createCarryV2Estimator, createCarryV2Shadow, evaluateCarryV2Signal, simulateCarryV2,
} from '../src/reference-replay.ts';
import type { CarryV2Layer, LiveBookTick, PairContext } from '../src/reference-types.ts';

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
    depthWalk?: number;
    bboSz?: number;
    aAt?: number;
    bAt?: number;
    ctx?: PairContext | null;
    book?: 'l2' | 'l2Book';
  } = {},
): LiveBookTick {
  const aMid = opts.aMid ?? 100;
  const hs = opts.halfSpread ?? 0.005; // 1bp spread per leg => 2bp BA_rt
  const walk = opts.depthWalk ?? 0;
  const sz = opts.bboSz ?? 5; // $500 at top of book => clip = min(100, 0.7*500) = $100
  const aAt = opts.aAt ?? at;
  const bAt = opts.bAt ?? at;
  return {
    symbol: opts.symbol ?? 'NVDA',
    observedAt: at,
    aAt, bAt, aReceivedAt: at, bReceivedAt: at,
    aBid0: aMid - hs, aAsk0: aMid + hs, aBid0Sz: sz, aAsk0Sz: sz,
    aBid1k: aMid - hs - walk, aAsk1k: aMid + hs + walk,
    bBid0: ioMid - hs, bAsk0: ioMid + hs, bBid0Sz: sz, bAsk0Sz: sz,
    bBid1k: ioMid - hs - walk, bAsk1k: ioMid + hs + walk,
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

test('CARRY_V2_DEFAULT 常量、11 标的清单与双口径费率公式准确', () => {
  assert.equal(EXPAND_SYMBOLS.length, 11);
  assert.deepEqual([...EXPAND_SYMBOLS.slice(0, 7)], ['NVDA', 'DRAM', 'SNDK', 'EWY', 'MU', 'SOXL', 'NBIS']);
  assert.deepEqual([...EXPAND_SYMBOLS.slice(7)], ['SKHX', 'GOOGL', 'META', 'AAPL']);
  assert.equal(CARRY_V2_DEFAULT.confirmFrames, 2);
  assert.equal(CARRY_V2_DEFAULT.minConfirmMs, 0);
  assert.equal(CARRY_V2_DEFAULT.skewThresholdMs, 600);
  assert.equal(CARRY_V2_DEFAULT.skewConfirmMs, 600);
  assert.equal(CARRY_V2_DEFAULT.fastConfirmExcessBp, 2.0);
  assert.equal(CARRY_V2_DEFAULT.cbThreshold, 4);
  assert.deepEqual([...CARRY_V2_DEFAULT.cbCooldownMs], [15_000, 60_000, 300_000]);
  assert.equal(CARRY_V2_DEFAULT.liqGuardPct, 12);
  assert.equal(CARRY_V2_DEFAULT.liqReducePct, 8);
  assert.equal(CARRY_V2_DEFAULT.fundingCushionEnabled, true);

  const costs = carryV2Costs();
  assert.ok(Math.abs(costs.rtCashBp - 3.456) < 1e-12);
  assert.ok(Math.abs(costs.rtNetBp - 1.2096) < 1e-12);
  const ideal = carryV2Costs(0.8208, 1.30);
  assert.ok(Math.abs(ideal.rtCashBp - 3.2832) < 1e-12);
  assert.ok(Math.abs(ideal.rtNetBp - 1.14912) < 1e-12);
});

test('严格无前视：当帧决策仅见前序 EWMA，决策后再更新因果 fairBasisBp；>30m 断流重置，单帧 stale 不重置', () => {
  const est = createCarryV2Estimator('NVDA');
  const lastWarm = warmEstimator(est, BASE, 100);
  const before = est.snapshot();
  assert.equal(before.warmed, true);
  assert.equal(before.fairBasisBp, 0);

  // 注入一个 +15bp 尖峰，该帧决策看到的 fairBasisBp 必须仍为 0（不含本帧基差）
  const spikeAt = lastWarm + 10_000;
  const dec = evaluateCarryV2Signal(est, makeTick(spikeAt, 100.15), { layers: [] });
  assert.equal(dec.fairBasisBp, 0);
  assert.ok(dec.devBp !== null && dec.devBp > 14);
  // 决策后 fairBasisBp 才朝 +15bp 微幅推进
  assert.ok((est.snapshot().fairBasisBp ?? 0) > 0);

  // 单帧 stale（tick.aAt 过旧被 carryV2BookMetrics 拒绝）不重置 EWMA
  const fairAfterSpike = est.snapshot().fairBasisBp!;
  const stale = est.step(makeTick(spikeAt + 5_000, 100, { aAt: spikeAt + 2_500 }), { layers: [] });
  assert.equal(stale.reason, 'invalid');
  assert.equal(est.snapshot().fairBasisBp, fairAfterSpike);
  assert.equal(est.snapshot().warmed, true);

  // 超过 30 分钟断流触发重置，重回预热
  const afterGap = est.step(makeTick(spikeAt + 31 * 60_000, 100.20), { layers: [] });
  assert.equal(afterGap.reason, 'warming');
  assert.equal(est.snapshot().samples, 1);
  assert.equal(est.snapshot().warmed, false);
});

test('确认机制：双腿同步 K=2 零人工延时、强信号快确认、重复帧不计数、双腿错时>600ms 须跨帧>=600ms', () => {
  const est = createCarryV2Estimator('NVDA');
  const t0 = warmEstimator(est, BASE, 100);

  // 中等信号（超过阈值不足 2bp）：帧 1 confirming，重复同源帧不推进，帧 2 立即 open_confirmed（0ms 延时要求）
  // BA_rt=2, walk=0, rtNet=1.2096, m0=1.8 => openThreshold = 5.0096bp; ioMid=100.06 => basisBp ≈ 5.998bp (excess ≈ 0.99bp < 2bp)
  const f1 = est.step(makeTick(t0 + 1_000, 100.06), { layers: [] });
  assert.equal(f1.action, 'hold');
  assert.equal(f1.reason, 'confirming');
  assert.equal(f1.confirmCount, 1);

  // 重复同源时间帧不递增 confirmCount
  const dup = est.step(makeTick(t0 + 1_100, 100.06, { aAt: t0 + 1_000, bAt: t0 + 1_000 }), { layers: [] });
  assert.equal(dup.action, 'hold');
  assert.equal(dup.confirmCount, 1);

  // 50ms 后新源帧即确认开仓（无需等待 1500ms）
  const f2 = est.step(makeTick(t0 + 1_150, 100.06), { layers: [] });
  assert.equal(f2.action, 'open');
  assert.equal(f2.reason, 'open_confirmed');
  assert.equal(f2.confirmCount, 2);

  // 强信号（excess >= 2bp）且双腿同步（skew <= 600ms）：单帧快速确认
  const estFast = createCarryV2Estimator('NVDA');
  const tf = warmEstimator(estFast, BASE, 100);
  const strong = estFast.step(makeTick(tf + 1_000, 100.12), { layers: [] }); // ~12bp >> 5.01 + 2.0
  assert.equal(strong.action, 'open');
  assert.equal(strong.reason, 'open_confirmed');
  assert.equal(strong.confirmCount, 1);

  // 双腿错时 skew=700ms > 600ms：即使强信号也不能快确认，必须跨帧 >= 600ms
  const estSkew = createCarryV2Estimator('NVDA');
  const ts = warmEstimator(estSkew, BASE, 100);
  const s1 = estSkew.step(makeTick(ts + 1_000, 100.15, { aAt: ts + 1_000, bAt: ts + 300 }), { layers: [] });
  assert.equal(s1.action, 'hold');
  assert.equal(s1.reason, 'confirming');
  // 200ms 后第 2 帧但耗时不足 600ms -> 仍 confirming
  const s2 = estSkew.step(makeTick(ts + 1_200, 100.15, { aAt: ts + 1_200, bAt: ts + 500 }), { layers: [] });
  assert.equal(s2.action, 'hold');
  assert.equal(s2.reason, 'confirming');
  // 达到 600ms 后第 3 帧 -> 放行开仓
  const s3 = estSkew.step(makeTick(ts + 1_650, 100.15, { aAt: ts + 1_650, bAt: ts + 950 }), { layers: [] });
  assert.equal(s3.action, 'open');
  assert.equal(s3.reason, 'open_confirmed');
});

test('临近资费结算安全垫：25→15m 线性生效、同一小时不重复计入、正套息末 15m 暂留收息、负套息提早退场', () => {
  const nextHour = Date.UTC(2026, 11, 13, 1, 0, 0);
  // 距整点 30 分钟：安全垫为 0
  const f30 = carryV2FundingCushion(nextHour - 30 * 60_000, 3.5);
  assert.equal(f30.wSettle, 0);
  assert.equal(f30.settleCushionBp, 0);
  assert.equal(f30.effCarryCreditBp, 3.0); // kappaBp = clamp(8*3.5, -3, 3) = 3.0
  assert.equal(f30.imminentFundingBp, 0);

  // 距整点 20 分钟：线性权重 0.5
  const f20 = carryV2FundingCushion(nextHour - 20 * 60_000, 2.0);
  assert.ok(Math.abs(f20.wSettle - 0.5) < 1e-9);
  assert.ok(Math.abs(f20.settleCushionBp - 1.0) < 1e-9);
  assert.equal(f20.effCarryCreditBp, 3.0); // max(3.0, 1.0) 不重复计入

  // 距整点 10 分钟，高正套息 +3.5 bp/h：wSettle=1, settleCushion=3.5 > kappa=3.0，imminentFunding=3.5
  const f10Pos = carryV2FundingCushion(nextHour - 10 * 60_000, 3.5);
  assert.equal(f10Pos.wSettle, 1);
  assert.equal(f10Pos.settleCushionBp, 3.5);
  assert.equal(f10Pos.effCarryCreditBp, 3.5);
  assert.equal(f10Pos.imminentFundingBp, 3.5);
  assert.equal(f10Pos.negFundingReliefBp, 0);

  // 距整点 10 分钟，负套息 -2.5 bp/h：提前离场减压上限 2.0bp
  const f10Neg = carryV2FundingCushion(nextHour - 10 * 60_000, -2.5);
  assert.equal(f10Neg.settleCushionBp, -2.5);
  assert.equal(f10Neg.imminentFundingBp, 0);
  assert.equal(f10Neg.negFundingReliefBp, 2.0);

  // 实盘/影子决策验证：末 15m 持有正套息仓位，常规目标已达但未超 imminentFundingBp -> holding_for_funding
  const est = createCarryV2Estimator('NVDA');
  const warmEnd = warmEstimator(est, nextHour - 16 * 60_000, 100);
  const holdAt = warmEnd + 2 * 60_000; // 距整点 ~9 分钟（在末 15 分钟窗口内）
  const layer: CarryV2Layer = {
    id: 1, side: 'buyXyz', entryAt: holdAt - 600_000, qty: 1, clipUsd: 100,
    xyzEntryPx: 100, ioEntryPx: 100.04, execOpenBp: 4.0, accruedFundingUsd: 0, lastFundingHour: nextHour,
  };
  // 平仓时 ioMid=100.00 => execCloseBp ≈ -1.0bp (spread 1bp/leg)，edgeNetBp ≈ 4.0 - 1.0 - 1.21 = 1.79bp
  // 稍微有利一点 ioMid=99.99 => execCloseBp ≈ 0bp => edgeNetBp ≈ 2.79bp >= baseCloseTarget(2.0bp)，但 < 2.0 + 2.5 = 4.5bp
  const posCarryCtx = makeCtx(holdAt, 0, 0.00025); // +2.5 bp/h buyXyz carry
  const holdDec = est.step(makeTick(holdAt, 99.99, { ctx: posCarryCtx }), { layers: [layer] });
  assert.equal(holdDec.action, 'hold');
  assert.equal(holdDec.reason, 'holding_for_funding');
  assert.equal(holdDec.holdingForFunding, true);
  assert.ok(holdDec.imminentFundingBp > 2.0);

  // 同一时间窗口若变为负套息 -2.0 bp/h：negFundingReliefBp = 2.0bp，effCloseTarget 降至 0bp，直接确认平仓避开负资费
  const negCarryCtx = makeCtx(holdAt + 2_000, 0.00020, 0); // -2.0 bp/h buyXyz carry
  const exit1 = est.step(makeTick(holdAt + 2_000, 100.00, { ctx: negCarryCtx }), { layers: [layer] });
  // edgeNetBp ≈ 1.79bp vs effCloseTarget ≈ 0bp -> excess ~1.79bp (confirming or fast close)
  const exit2 = exit1.action === 'close' ? exit1 : est.step(makeTick(holdAt + 3_000, 100.00, { ctx: negCarryCtx }), { layers: [layer] });
  assert.equal(exit2.action, 'close');
  assert.equal(exit2.reason, 'close_confirmed');
});

test('熔断与逐仓强平保护：连续 4 次单腿/预言机异常才熔断，常规 IOC 不触发；逐仓 <12% 禁开、<8% 紧急减仓，全仓不受影响', () => {
  const est = createCarryV2Estimator('NVDA');
  const t0 = warmEstimator(est, BASE, 100);
  // 3 次拒单不触发熔断（阈值 4）
  est.recordReject(t0 + 100, 'singleLeg');
  est.recordReject(t0 + 200, 'oracle');
  est.recordReject(t0 + 300, 'singleLeg');
  assert.equal(est.snapshot().cbUntil, null);
  // 第 4 次触发第一档 15s 冷却
  est.recordReject(t0 + 400, 'singleLeg');
  assert.equal(est.snapshot().cbUntil, t0 + 400 + 15_000);
  const blocked = est.step(makeTick(t0 + 1_000, 100.20), { layers: [] });
  assert.equal(blocked.action, 'hold');
  assert.equal(blocked.reason, 'circuit');
  // 冷却结束后恢复正常
  const resumed = est.step(makeTick(t0 + 16_000, 100.20), { layers: [] });
  assert.equal(resumed.action, 'open');

  // 逐仓 liqGuardPct=12 禁开，liqReducePct=8 强制减仓
  const isoCtx = makeCtx(t0 + 20_000, 0, 0, true);
  const liqBlock = est.step(makeTick(t0 + 20_000, 100.20, { ctx: isoCtx }), { layers: [], liqDistPct: 11.5 });
  assert.equal(liqBlock.action, 'hold');
  assert.equal(liqBlock.reason, 'liqguard');

  const layer: CarryV2Layer = {
    id: 1, side: 'buyXyz', entryAt: t0, qty: 1, clipUsd: 100,
    xyzEntryPx: 100, ioEntryPx: 100.1, execOpenBp: 10, accruedFundingUsd: 0, lastFundingHour: BASE + HOUR,
  };
  const liqReduce = est.step(makeTick(t0 + 21_000, 100.20, { ctx: isoCtx }), { layers: [layer], liqDistPct: 7.5 });
  assert.equal(liqReduce.action, 'close');
  assert.equal(liqReduce.reason, 'liqguard');

  // 全仓（isIsolated=false）即使 liqDistPct=5% 也不误伤
  const crossCtx = makeCtx(t0 + 22_000, 0, 0, false);
  const crossOpen = est.step(makeTick(t0 + 22_000, 100.20, { ctx: crossCtx }), { layers: [], liqDistPct: 5.0 });
  assert.equal(crossOpen.action, 'open');
});

test('24/7 双口径影子账本：保守 0.864bp/150ms vs 理想 0.8208bp/0ms，80%+50%=130% 返佣，<=16 KiB 持久化重启还原', () => {
  const shadow = createCarryV2Shadow(['NVDA', 'MU'], { startedAt: BASE });
  let t = BASE;
  for (let i = 0; i < 32; i++) {
    t = BASE + i * 10_000;
    shadow.onTick(makeTick(t, 100));
  }
  // 制造 +15bp 偏离并持续超过 150ms，让保守账本和理想账本双双开仓
  shadow.onTick(makeTick(t + 1_000, 100.15));
  shadow.onTick(makeTick(t + 1_250, 100.15));
  // 回归并反向过零，让双账本自然平仓
  shadow.onTick(makeTick(t + 2_000, 99.98));
  shadow.onTick(makeTick(t + 2_250, 99.98));

  const view = shadow.view(t + 2_250);
  assert.equal(view.policy, 'carry-v2');
  assert.equal(view.conservative.feeBps, 0.864);
  assert.equal(view.conservative.delayMs, 150);
  assert.equal(view.ideal.feeBps, 0.8208);
  assert.equal(view.ideal.delayMs, 0);
  assert.ok(view.conservative.entries >= 1 && view.conservative.naturalCloses >= 1);
  assert.ok(view.ideal.entries >= 1 && view.ideal.naturalCloses >= 1);
  // 130% 返佣 = 80% 自返 + 50% 推荐
  const c = view.conservative;
  assert.ok(Math.abs(c.selfRebateUsd + c.referralRebateUsd - c.expectedRebateUsd) < 1e-5);
  assert.ok(Math.abs(c.cashNetUsd + c.expectedRebateUsd - c.netWithRebateUsd) < 1e-5);

  const saved = shadow.exportState();
  assert.ok(Buffer.byteLength(saved) <= 16 * 1024);
  const restored = createCarryV2Shadow(['NVDA', 'MU'], { startedAt: BASE });
  assert.equal(restored.importState(saved), true);
  const rv = restored.view(t + 2_250);
  assert.equal(rv.restarts, 1);
  assert.equal(rv.conservative.entries, c.entries);
  assert.equal(rv.conservative.naturalCloses, c.naturalCloses);
  assert.equal(rv.conservative.netWithRebateUsd, c.netWithRebateUsd);
  assert.equal(rv.startedAt, BASE);
  assert.equal(restored.importState('{"bad":true}'), false);
});

test('R3 P1 回归：shadow.importState 全量预校验原子提交，拒绝损坏层与半途脏数据、绝不注入 NaN，且 11 品种×5 层双账本<=16 KiB', () => {
  // 1. 构造 11 品种×5 层（双账本共 110 层）满载影子快照，验证紧凑序列化稳定 < 16 KiB 且无损还原
  const full = createCarryV2Shadow(EXPAND_SYMBOLS, { startedAt: BASE });
  let t = BASE;
  for (let i = 0; i < 31; i++) {
    t = BASE + i * 10_000;
    for (const sym of EXPAND_SYMBOLS) full.onTick(makeTick(t, 100, { symbol: sym }));
  }
  // 连续 5 档加仓（每次把 ioMid 拉高让所有 11 品种都开满 5 层，两账本均开仓）
  for (let layer = 1; layer <= 5; layer++) {
    const spike = 100 + 0.12 + layer * 0.08;
    t += 1_000;
    for (const sym of EXPAND_SYMBOLS) full.onTick(makeTick(t, spike, { symbol: sym }));
    t += 200;
    for (const sym of EXPAND_SYMBOLS) full.onTick(makeTick(t, spike, { symbol: sym }));
  }
  const fullView = full.view(t);
  assert.equal(fullView.conservative.openLayers, 55, '11 品种应满载 55 层');
  assert.equal(fullView.ideal.openLayers, 55, '理想对照应满载 55 层');
  const fullRaw = full.exportState();
  const fullBytes = Buffer.byteLength(fullRaw);
  assert.ok(fullBytes <= 16 * 1024, `满载 110 层双账本应 <= 16 KiB，实际 ${fullBytes} B`);
  const parsedFull = JSON.parse(fullRaw);
  assert.ok(parsedFull.ideal, '满载 110 层仍保留 ideal 账本不裁剪');

  const restored = createCarryV2Shadow(EXPAND_SYMBOLS, { startedAt: BASE + 999_999 });
  assert.equal(restored.importState(fullRaw), true);
  const rv = restored.view(t);
  assert.equal(rv.startedAt, BASE, 'importState 应准确还原 startedAt');
  assert.equal(rv.restarts, 1);
  assert.equal(rv.conservative.openLayers, 55);
  assert.equal(rv.ideal.openLayers, 55);
  assert.ok(!Number.isNaN(rv.conservative.mtmWithRebateUsd));

  // 2. 损坏层 / 半途 null 行 / 坏 estimator / 坏 ideal 均拒绝且原子不留脏状态
  const clean = createCarryV2Shadow(EXPAND_SYMBOLS, { startedAt: BASE + 5_000 });
  const beforeClean = JSON.stringify(clean.view(t));

  // 2a. 损坏 layer（坏 qty / 负价格 / 非法 side）
  const badLayerObj = structuredClone(parsedFull);
  badLayerObj.conservative.s[0][2][0][3] = -1; // qty < 0
  assert.equal(clean.importState(JSON.stringify(badLayerObj)), false);
  assert.equal(JSON.stringify(clean.view(t)), beforeClean);

  const badLayerSide = structuredClone(parsedFull);
  badLayerSide.conservative.s[0][2][0][1] = 2; // invalid side code
  assert.equal(clean.importState(JSON.stringify(badLayerSide)), false);
  assert.equal(JSON.stringify(clean.view(t)), beforeClean);

  const badLayerLegacy = {
    schema: 1, policy: 'carry-v2', startedAt: BASE, restarts: 2, gapMs: 100, ticks: 50, lastContextAt: null,
    conservative: {
      nextLayerId: 2, portPeakNo: 0, portDdNo: 0, portPeakWith: 0, portDdWith: 0,
      symbols: [{
        s: 'NVDA',
        e: { fairBasisBp: 0, madBasisBp: 1, samples: 5, firstAt: BASE, lastAt: BASE + 1000, lastFillAAt: 0, lastFillBAt: 0, cbUntil: null, cbStage: 0 },
        l: [{ id: 1, side: 'buyXyz', entryAt: BASE, qty: 'bad', clipUsd: 100, xyzEntryPx: 100, ioEntryPx: 100, execOpenBp: 5, accruedFundingUsd: 0, lastFundingHour: BASE + HOUR }],
        m: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      }],
    },
  };
  assert.equal(clean.importState(JSON.stringify(badLayerLegacy)), false);
  assert.equal(JSON.stringify(clean.view(t)), beforeClean);

  // 2b. 半途 null 行（第 0 品种合法、第 1 品种 null）-> 绝不部分提交 restarts/ticks/NVDA
  const midNull = structuredClone(parsedFull);
  midNull.conservative.s[1] = null;
  assert.equal(clean.importState(JSON.stringify(midNull)), false);
  assert.equal(clean.view(t).restarts, 0);
  assert.equal(clean.view(t).ticks, 0);
  assert.equal(clean.view(t).conservative.openLayers, 0);

  // 2c. conservative 合法但 ideal 损坏 -> 整体回滚
  const badIdeal = structuredClone(parsedFull);
  badIdeal.ideal.s[0][1][4] = BASE - 100; // lastAt < firstAt
  assert.equal(clean.importState(JSON.stringify(badIdeal)), false);
  assert.equal(clean.view(t).restarts, 0);
  assert.equal(clean.view(t).conservative.openLayers, 0);

  // 2d. estimator.importState 直接拒绝非法时间戳组合且保留原状
  const est = createCarryV2Estimator('NVDA');
  assert.equal(est.importState({
    fairBasisBp: 1, madBasisBp: 0.5, samples: 10, firstAt: null, lastAt: null,
    lastFillAAt: 0, lastFillBAt: 0, cbUntil: null, cbStage: 0,
  }), false);
  assert.equal(est.snapshot().samples, 0);
});

test('simulateCarryV2 离线统一仿真支持归档行格式与严格因果资金费率', () => {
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
  rows.push(mkRow(at + 2_000, 100.16));
  // 跨过整点收取资金费
  const pastHour = Date.UTC(2026, 11, 13, 1, 1, 0);
  rows.push(mkRow(pastHour, 99.98));
  rows.push(mkRow(pastHour + 1_000, 99.98));

  const res = simulateCarryV2({
    symbols: ['NVDA'],
    rows,
    fundingBySymbol: { NVDA: [{ at: Date.UTC(2026, 11, 13, 1, 0, 0), aRate: 0, bRate: 0.0005 }] },
    delayMs: 150,
  });
  assert.equal(res.policy, 'carry-v2');
  assert.ok(res.ledger.entries >= 1);
  assert.ok(res.ledger.naturalCloses >= 1);
  assert.ok(res.ledger.fundingUsd > 0, '跨整点持有 buyXyz 且 bRate > aRate 应收到正资金费');
  assert.ok(res.ledger.expectedRebateUsd > 0);
  assert.ok(res.ledger.netWithRebateUsd > res.ledger.cashNetUsd);
  // 检验非法盘口被过滤
  assert.equal(carryV2BookMetrics(makeTick(BASE, 100, { aAt: BASE + 10 })), null);
});
