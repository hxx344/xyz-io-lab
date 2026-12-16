import assert from 'node:assert/strict';
import test from 'node:test';
import { publicExecution } from '../src/reference-capture.ts';
import {
  CARRY_ALGO_VERSION, CARRY_V2_DEFAULT, LIVE_NVDA_REPLAY_CONFIG, carryV2Config, carryV2DisplayBands,
  carryV2DynamicLimitBps, createCarryV2Shadow, simulateCarryV2,
} from '../src/reference-replay.ts';
import type { CarryV2Config, CarryV2Side, FundingPoint, LiveBookTick, PairContext } from '../src/reference-types.ts';
import { formatUnits, parseUnits, type Market, type Pair } from '../live/sizing.ts';
import type { availability } from '../live/venue.ts';
import {
  createLadderEstimator, decideCarryV2, LADDER_CARRY_V2_CONFIG, limitUnits,
  prepare, tickToBooks, type Cycle,
} from '../ladder/strategy.ts';
import type { LayerMeta } from '../ladder/store.ts';

const HOUR = 3_600_000;
const MIN = 60_000;
const BASE = Date.UTC(2026, 11, 13, 0, 10, 0); // 00:10:00 UTC（距整点 50m）

// 实盘 NVDA $12×3 统一对拍参数（Replay / Shadow / Live 三端严格共用同一配置）
const LIVE_CFG: Readonly<CarryV2Config> = Object.freeze(carryV2Config({
  ...LADDER_CARRY_V2_CONFIG,
  maxLayers: 3,
  clipMinUsd: 10,
  clipMaxUsd: 12,
  equityUsd: 800,
}));

const NVDA_MARKETS: Pair<Market> = {
  xyz: { asset: 110_000, szDecimals: 3 },
  io: { asset: 120_000, szDecimals: 3 },
};

function makeFunds(markPx = '185'): Awaited<ReturnType<typeof availability>> {
  const cap = {
    leverage: 1,
    markPx,
    availableToTrade: ['800', '800'] as [string, string],
    maxTradeSzs: ['100', '100'] as [string, string],
  };
  return { freeUsdc: '800', capacity: { xyz: cap, io: cap } } as unknown as Awaited<ReturnType<typeof availability>>;
}

function makeCtx(at: number, aFund = 0, bFund = 0, isolated = false): PairContext {
  return {
    at, aMark: 185, bMark: 185, aOracle: 185, bOracle: 185,
    aFund, bFund, aIsolated: isolated, bIsolated: isolated, aGrowth: true, bGrowth: true,
  };
}

interface TickOpts {
  aMid?: number;
  basisBp?: number;
  baABp?: number;
  baBBp?: number;
  xyzWalkBp?: number;
  ioWalkBp?: number;
  xyzBboSz?: number;
  ioBboSz?: number;
  aAt?: number;
  bAt?: number;
  aFund?: number;
  bFund?: number;
  isolated?: boolean;
}

function makeTickAndRow(at: number, opts: TickOpts = {}) {
  const aMid = opts.aMid ?? 185;
  const basisBp = opts.basisBp ?? 0;
  const bMid = aMid * (1 + basisBp / 10_000);
  const hsA = aMid * ((opts.baABp ?? 1.0) / 20_000);
  const hsB = bMid * ((opts.baBBp ?? 1.0) / 20_000);
  const walkA = aMid * ((opts.xyzWalkBp ?? 0) / 10_000);
  const walkB = bMid * ((opts.ioWalkBp ?? 0) / 10_000);
  const szA = opts.xyzBboSz ?? 2.0; // ~$370 顶档 => 0.42 * 370 = $155 >> $12
  const szB = opts.ioBboSz ?? 2.0;
  const aAt = opts.aAt ?? at;
  const bAt = opts.bAt ?? at;
  const aFund = opts.aFund ?? 0;
  const bFund = opts.bFund ?? 0;
  const ctx = makeCtx(at, aFund, bFund, opts.isolated ?? false);
  const tick: LiveBookTick = {
    symbol: 'NVDA',
    observedAt: at,
    aAt, bAt, aReceivedAt: at, bReceivedAt: at,
    aBid0: aMid - hsA, aAsk0: aMid + hsA, aBid0Sz: szA, aAsk0Sz: szA,
    aBid1k: aMid - hsA - walkA, aAsk1k: aMid + hsA + walkA,
    bBid0: bMid - hsB, bAsk0: bMid + hsB, bBid0Sz: szB, bAsk0Sz: szB,
    bBid1k: bMid - hsB - walkB, bAsk1k: bMid + hsB + walkB,
    book: 'l2',
    context: ctx,
  };
  const row: Record<string, unknown> & { kind: string; observedAt: number } = {
    kind: 'sample',
    observedAt: at, t: at, receivedAt: at, decisionAt: at, aReceivedAt: at, bReceivedAt: at,
    symbol: 'xyz:NVDA|entropy:NVDA', ratio: 1,
    aAt, bAt, aDepthAt: aAt, bDepthAt: bAt,
    aIndex: aMid, bIndex: bMid, aMark: aMid, bMark: bMid,
    aBid0: tick.aBid0, aAsk0: tick.aAsk0, aBid0Sz: szA, aAsk0Sz: szA, aBid1k: tick.aBid1k, aAsk1k: tick.aAsk1k,
    bBid0: tick.bBid0, bAsk0: tick.bAsk0, bBid0Sz: szB, bAsk0Sz: szB, bBid1k: tick.bBid1k, bAsk1k: tick.bAsk1k,
    aFund, bFund, ctxAt: at, bookSource: 'l2',
  };
  return { tick, row };
}

function makeWarmStream(startAt: number, count = 32, stepMs = 10_000, baseOpts: TickOpts = {}) {
  const ticks: LiveBookTick[] = [];
  const rows: (Record<string, unknown> & { kind: string; observedAt: number })[] = [];
  let at = startAt;
  for (let i = 0; i < count; i++) {
    at = startAt + i * stepMs;
    const item = makeTickAndRow(at, baseOpts);
    ticks.push(item.tick);
    rows.push(item.row);
  }
  return { ticks, rows, endAt: at };
}

interface LiveStepEvent {
  at: number;
  kind: 'open' | 'close';
  side: CarryV2Side;
  reason: string;
  urgent: boolean;
  limitCushionBp: number;
  thresholdBp: number | null;
  xyzLimitPx: string;
  ioLimitPx: string;
}

/** 驱动实盘执行器策略层（decideCarryV2 + prepare + 0ms 撮合记账），与 Replay / Shadow 同源对拍。 */
function runLiveStrategyPath(
  ticks: readonly LiveBookTick[],
  cfg: CarryV2Config = LIVE_CFG,
  fundingPoints: readonly FundingPoint[] = [],
) {
  const est = createLadderEstimator('NVDA', cfg);
  const funds = makeFunds('185');
  const rateMap = new Map<number, FundingPoint>(fundingPoints.map(p => [p.at, p]));
  let current: Cycle | null = null;
  let layersMeta: LayerMeta[] = [];
  let flatUntilMs = 0;
  let seq = 0;
  const events: LiveStepEvent[] = [];
  const decisions: ReturnType<typeof decideCarryV2>[] = [];

  for (const tick of ticks) {
    // 整点因果资金费累计（与 Replay/Shadow 完全对齐）
    for (const m of layersMeta) {
      while (m.lastFundingHour > 0 && m.lastFundingHour <= tick.observedAt) {
        const pt = rateMap.get(m.lastFundingHour);
        const aRate = pt ? pt.aRate : (tick.context?.aFund ?? null);
        const bRate = pt ? pt.bRate : (tick.context?.bFund ?? null);
        if (aRate !== null && bRate !== null) {
          const signedQty = m.side === 'buyXyz' ? Number(m.qty) : -Number(m.qty);
          m.fundingUsd += signedQty * (((tick.bBid0 + tick.bAsk0) / 2) * bRate - ((tick.aBid0 + tick.aAsk0) / 2) * aRate);
        }
        m.lastFundingHour += HOUR;
      }
    }

    const res = decideCarryV2({
      estimator: est,
      tick,
      current,
      layersMeta,
      now: tick.observedAt,
      allowOpen: tick.observedAt >= flatUntilMs,
      equityUsd: cfg.equityUsd,
      liqDistPct: null,
      isIsolated: Boolean(tick.context?.aIsolated || tick.context?.bIsolated),
    });
    decisions.push(res);

    if (!res.signal) continue;
    const books = tickToBooks(tick);
    const orders = prepare(
      res.signal,
      current,
      books,
      NVDA_MARKETS,
      tick.observedAt,
      funds,
      0n,
      cfg,
      { layersMeta },
    );
    const xyzOrd = orders.find(o => o.dex === 'xyz')!;
    const ioOrd = orders.find(o => o.dex === 'io')!;
    const side: CarryV2Side = res.decision.side!;
    events.push({
      at: tick.observedAt,
      kind: res.signal.kind,
      side,
      reason: res.decision.reason,
      urgent: Boolean(res.signal.urgent),
      limitCushionBp: res.decision.limitCushionBp,
      thresholdBp: res.decision.thresholdBp,
      xyzLimitPx: xyzOrd.price,
      ioLimitPx: ioOrd.price,
    });

    seq++;
    if (res.signal.kind === 'open') {
      const xyzPx = xyzOrd.buy ? tick.aAsk0 : tick.aBid0;
      const ioPx = ioOrd.buy ? tick.bAsk0 : tick.bBid0;
      const qtyNum = Number(xyzOrd.size);
      const notional = qtyNum * Math.max(xyzPx, ioPx);
      if (!current) {
        current = {
          bands: res.signal.bands,
          side,
          rescues: 0,
          intent: {
            version: 1,
            identity: 'parity',
            markets: NVDA_MARKETS,
            at: tick.observedAt,
            cap: '36',
            estimatedLoss: '0',
            groups: [],
            attempts: { xyz: 0, io: 0 },
            halt: false,
            done: false,
            observed: { xyz: {}, io: {} },
            conflicts: { xyz: false, io: false },
          },
        };
      }
      current.intent.groups.push({
        seq, kind: 'entry', nonce: tick.observedAt, expiresAfter: tick.observedAt + 3000,
        orders: orders.map((o, i) => ({ ...o, cloid: `0x${(seq * 10 + i).toString(16).padStart(32, '0')}` })),
      });
      layersMeta.push({
        entryAt: tick.observedAt,
        side,
        qty: xyzOrd.size,
        notionalUsd: notional,
        openEdgeBp: side === 'buyXyz' ? (ioPx / xyzPx - 1) * 10_000 : (xyzPx / ioPx - 1) * 10_000,
        xyzEntryPx: xyzPx,
        ioEntryPx: ioPx,
        fundingUsd: 0,
        lastFundingHour: (Math.floor(tick.observedAt / HOUR) + 1) * HOUR,
        filled: true,
      });
    } else {
      layersMeta.pop();
      if (layersMeta.length === 0) {
        current = null;
        if (cfg.postFlatCooldownMs > 0) flatUntilMs = tick.observedAt + cfg.postFlatCooldownMs;
      }
    }
    est.markOrderBook(tick.aAt, tick.bAt);
    const tripped = est.recordFillSlippage(tick.observedAt, 0);
    if (!tripped) est.recordCleanFill();
  }
  return { est, events, decisions, openLayers: layersMeta.length };
}

function runThreeWay(
  ticks: readonly LiveBookTick[],
  rows: readonly (Record<string, unknown> & { kind: string; observedAt: number })[],
  cfg: CarryV2Config = LIVE_CFG,
  fundingPoints: readonly FundingPoint[] = [],
) {
  const replay = simulateCarryV2({
    symbols: ['NVDA'],
    rows,
    fundingBySymbol: fundingPoints.length ? { NVDA: fundingPoints } : undefined,
    config: cfg,
    feeBps: cfg.feeBps,
    delayMs: 0,
    forceCloseAtEnd: false,
  });
  const shadow = createCarryV2Shadow(['NVDA'], {
    startedAt: ticks[0]?.observedAt ?? BASE,
    config: cfg,
    conservativeFeeBps: cfg.feeBps,
    conservativeDelayMs: 0,
    idealFeeBps: cfg.feeBps,
    idealDelayMs: 0,
  });
  for (const tick of ticks) shadow.onTick(tick);
  const shadowView = shadow.view(ticks.at(-1)?.observedAt ?? BASE);
  const live = runLiveStrategyPath(ticks, cfg, fundingPoints);
  return { replay, shadow, shadowView, live };
}

test('r25 同毫秒先后到达两腿和仅收到同步帧的估计一致，错时帧不能延长预热状态', () => {
  const live = createLadderEstimator(), paired = createLadderEstimator();
  for (let i = 0; i < 48; i++) {
    const at = BASE + 500 * i;
    const full = makeTickAndRow(at, { basisBp: i < 24 ? 0 : 10 }).tick;
    if (i) {
      const half = makeTickAndRow(at, { bAt: at - 500, basisBp: -12 }).tick;
      live.step(half, { layers: [] });
    }
    live.step(full, { layers: [] });
    paired.step(full, { layers: [] });
  }
  assert.deepEqual(live.exportState(), paired.exportState());
  const last = live.snapshot().lastAt!;
  for (const at of [last + 20 * MIN, last + 31 * MIN]) {
    live.step(makeTickAndRow(at, { aAt: at - 1 }).tick, { layers: [] });
  }
  assert.equal(live.snapshot().samples, 0);
  assert.equal(live.snapshot().lastAt, null);
  live.step(makeTickAndRow(last + 31 * MIN).tick, { layers: [] });
  assert.equal(live.snapshot().samples, 1);
});

test('三端同源对拍 1：预热、1ms 错时帧跳过不丢确认、多轮开平仓（Replay / Shadow / Live 逐位一致）', () => {
  assert.equal(LIVE_NVDA_REPLAY_CONFIG.syncSkewMs, LIVE_CFG.syncSkewMs);
  const { ticks, rows, endAt } = makeWarmStream(BASE, 32, 10_000);
  const push = (at: number, opts: TickOpts) => {
    const item = makeTickAndRow(at, opts);
    ticks.push(item.tick);
    rows.push(item.row);
  };

  // 第 1 轮：满足确认时间的强信号只差 1ms，也要等待下一同步帧。
  push(endAt + 1_000, { basisBp: 12 });
  push(endAt + 1_550, { basisBp: 12, bAt: endAt + 1_549 });
  push(endAt + 1_650, { basisBp: 12 });
  // 2.5s 后回归 0bp（毛利 ~10bp >= 4.8bp）三端同帧自然平仓
  push(endAt + 4_200, { basisBp: 0 });
  // 平空 3s 冷静窗后，第 2 轮反向 -12bp 开空 XYZ 再回归平仓
  push(endAt + 8_000, { basisBp: -12 });
  push(endAt + 8_600, { basisBp: -12 });
  push(endAt + 11_000, { basisBp: 0 });

  const { replay, shadowView, live } = runThreeWay(ticks, rows);
  assert.equal(replay.algoVersion, CARRY_ALGO_VERSION);
  assert.equal(shadowView.algoVersion, CARRY_ALGO_VERSION);
  assert.equal(replay.ledger.entries, 2);
  assert.equal(shadowView.conservative.entries, 2);
  assert.equal(live.events.filter(e => e.kind === 'open').length, 2);
  assert.equal(replay.ledger.naturalCloses, 2);
  assert.equal(shadowView.conservative.naturalCloses, 2);
  assert.equal(live.events.filter(e => e.kind === 'close').length, 2);
  assert.equal(replay.ledger.openLayers, 0);
  assert.equal(shadowView.conservative.openLayers, 0);
  assert.equal(live.openLayers, 0);

  // 校验异步帧严格返回 skew_skip 且不递增也不清零 confirmCount
  const skewDec = live.decisions[33].decision;
  assert.equal(skewDec.reason, 'skew_skip');
  assert.equal(skewDec.confirmCount, 1);
  // 校验第 1 轮开 buyXyz、第 2 轮开 sellXyz，且均带 11bp 动态缓冲
  assert.deepEqual(
    live.events.map(e => `${e.kind}:${e.side}:${e.limitCushionBp}:${e.urgent}`),
    ['open:buyXyz:11:false', 'close:buyXyz:11:false', 'open:sellXyz:11:false', 'close:sellXyz:11:false'],
  );
});

test('三端同源对拍 2：#39 重复同源帧绝不递增 confirmCount 也不误触多帧开仓', () => {
  const { ticks, rows, endAt } = makeWarmStream(BASE, 32, 10_000);
  const push = (at: number, opts: TickOpts) => {
    const item = makeTickAndRow(at, opts);
    ticks.push(item.tick);
    rows.push(item.row);
  };

  // 帧 1 触发 confirming_open (confirmCount=1)
  push(endAt + 1_000, { basisBp: 14 });
  // 连续 3 帧重复同源时间（跨越 700ms >= 500ms），三端均不得开仓
  push(endAt + 1_200, { basisBp: 14, aAt: endAt + 1_000, bAt: endAt + 1_000 });
  push(endAt + 1_450, { basisBp: 14, aAt: endAt + 1_000, bAt: endAt + 1_000 });
  push(endAt + 1_700, { basisBp: 14, aAt: endAt + 1_000, bAt: endAt + 1_000 });

  const beforeAdvance = runThreeWay(ticks, rows);
  assert.equal(beforeAdvance.replay.ledger.entries, 0);
  assert.equal(beforeAdvance.shadowView.conservative.entries, 0);
  assert.equal(beforeAdvance.live.events.length, 0);
  assert.equal(beforeAdvance.live.decisions.at(-1)!.decision.confirmCount, 1);

  // 追加新源推进帧 -> 三端同帧同步开仓
  push(endAt + 1_800, { basisBp: 14 });
  const afterAdvance = runThreeWay(ticks, rows);
  assert.equal(afterAdvance.replay.ledger.entries, 1);
  assert.equal(afterAdvance.shadowView.conservative.entries, 1);
  assert.equal(afterAdvance.live.events.length, 1);
  assert.equal(afterAdvance.live.decisions.at(-1)!.decision.confirmCount, 2);
});

test('三端同源对拍 3：纯因果微结构准入五重拦截（baB / baRt / spreadSpike / slip1k / 双腿薄深 0.42）', () => {
  const { ticks, rows, endAt } = makeWarmStream(BASE, 32, 10_000);
  const pushPair = (at: number, opts: TickOpts) => {
    for (const dt of [0, 600]) {
      const item = makeTickAndRow(at + dt, { basisBp: 16, ...opts });
      ticks.push(item.tick);
      rows.push(item.row);
    }
  };
  // 1) baB = 6.5bp > 6.0
  pushPair(endAt + 2_000, { baBBp: 6.5 });
  // 2) baRt = 10.5bp > 10.0（baA=5.5, baB=5.0）
  pushPair(endAt + 6_000, { baABp: 5.5, baBBp: 5.0 });
  // 3) spreadSpike: normalBa=2bp, baRt=4.4bp > 2.0*2bp
  pushPair(endAt + 10_000, { baABp: 2.2, baBBp: 2.2 });
  // 4) xyzSlip1k = 5.0bp > 4.5bp
  pushPair(endAt + 14_000, { xyzWalkBp: 5.0 });
  // 5) 双腿薄深度：xyzBboSz=0.10 ($18.5) => 0.42*18.5=$7.77 < clipMinUsd($10)
  pushPair(endAt + 18_000, { xyzBboSz: 0.10, ioBboSz: 2.0 });

  const { replay, shadowView, live } = runThreeWay(ticks, rows);
  assert.equal(replay.ledger.entries, 0);
  assert.equal(shadowView.conservative.entries, 0);
  assert.equal(live.events.length, 0);

  // 显式核实 Live prepare() 同样对薄深 XYZ 腿抛 INSUFFICIENT_DEPTH（三端同源）
  const thinTick = makeTickAndRow(endAt + 22_000, { basisBp: 16, xyzBboSz: 0.10, ioBboSz: 2.0 }).tick;
  assert.throws(
    () => prepare(
      { kind: 'open', side: 'buyXyz', level: 0, threshold: 4, bands: { open: [4, 5, 6], close: [4.8, 4.6, 4.4] } },
      null,
      tickToBooks(thinTick),
      NVDA_MARKETS,
      endAt + 22_000,
      makeFunds('185'),
      0n,
      LIVE_CFG,
    ),
    /INSUFFICIENT_DEPTH/,
  );
});

test('三端同源对拍 4：整点前 6m 静默保护（低套息拦截 / 高套息>=1bp/h 放行）与负套息禁加层', () => {
  const nextHour = Date.UTC(2026, 11, 13, 1, 0, 0);
  const { ticks, rows } = makeWarmStream(nextHour - 12 * MIN, 32, 10_000);
  const push = (at: number, opts: TickOpts) => {
    const item = makeTickAndRow(at, opts);
    ticks.push(item.tick);
    rows.push(item.row);
  };
  // T-4m（<=6m）零套息 -> 三端零开仓
  push(nextHour - 4 * MIN, { basisBp: 14, aFund: 0, bFund: 0 });
  push(nextHour - 4 * MIN + 600, { basisBp: 14, aFund: 0, bFund: 0 });
  const blocked = runThreeWay(ticks, rows);
  assert.equal(blocked.replay.ledger.entries, 0);
  assert.equal(blocked.shadowView.conservative.entries, 0);
  assert.equal(blocked.live.events.length, 0);

  // T-3m 出现高正套息 +1.5bp/h（>=1.0bp/h）-> 三端放行开第 1 层
  push(nextHour - 3 * MIN, { basisBp: 14, aFund: 0, bFund: 0.00015 });
  push(nextHour - 3 * MIN + 600, { basisBp: 14, aFund: 0, bFund: 0.00015 });
  // 随后套息反转为 -0.3bp/h（<-0.15bp/h）且偏离拉大至 +20bp -> 三端均禁止加第 2 层
  push(nextHour - 2 * MIN, { basisBp: 20, aFund: 0.00003, bFund: 0 });
  push(nextHour - 2 * MIN + 600, { basisBp: 20, aFund: 0.00003, bFund: 0 });

  const after = runThreeWay(ticks, rows);
  assert.equal(after.replay.ledger.entries, 1);
  assert.equal(after.shadowView.conservative.entries, 1);
  assert.equal(after.live.events.filter(e => e.kind === 'open').length, 1);
});

test('三端同源对拍 5：Fix-02 动态 IOC 限价带宽（11–18bp 常规 / 20bp 紧急）与 NVDA $185 买<=12/卖>=10 精确对齐', () => {
  // 验证窄点差 2bp (11bp)、中宽点差 10bp (12.5bp -> 13n)、高宽点差 16bp (18bp) 与紧急 20bp
  assert.equal(carryV2DynamicLimitBps(2, LIVE_CFG, false), 11);
  assert.equal(carryV2DynamicLimitBps(10, LIVE_CFG, false), 12.5);
  assert.equal(carryV2DynamicLimitBps(16, LIVE_CFG, false), 18);
  assert.equal(carryV2DynamicLimitBps(2, LIVE_CFG, true), 20);

  // 在 baRt=9.8bp（baA=4.4, baB=5.4，落在 <=10bp 准入线内，动态带宽 9.8+2.5=12.3bp -> 12n）下触发三端开仓，验证限价精确对齐
  const { ticks, rows, endAt } = makeWarmStream(BASE, 32, 10_000, { baABp: 4.4, baBBp: 5.4 });
  for (const dt of [1_000, 1_600]) {
    const item = makeTickAndRow(endAt + dt, { basisBp: 16, baABp: 4.4, baBBp: 5.4 });
    ticks.push(item.tick);
    rows.push(item.row);
  }
  const { replay, shadowView, live } = runThreeWay(ticks, rows);
  assert.equal(replay.ledger.entries, 1);
  assert.equal(shadowView.conservative.entries, 1);
  assert.equal(live.events.length, 1);
  const openEv = live.events[0];
  assert.ok(Math.abs(openEv.limitCushionBp - 12.3) < 1e-6, `预期动态缓冲 12.3bp，实际 ${openEv.limitCushionBp}`);

  const lastTick = ticks[ticks.length - 1];
  const expectedXyzLim = formatUnits(limitUnits(parseUnits(lastTick.aAsk0.toFixed(8).replace(/\.?0+$/, '')), NVDA_MARKETS.xyz, true, 12n));
  const expectedIoLim = formatUnits(limitUnits(parseUnits(lastTick.bBid0.toFixed(8).replace(/\.?0+$/, '')), NVDA_MARKETS.io, false, 12n));
  assert.equal(openEv.xyzLimitPx, expectedXyzLim);
  assert.equal(openEv.ioLimitPx, expectedIoLim);

  // 极端常规 18bp 带宽下 NVDA $185 仍满足买腿限价额 <= $12、卖腿限价额 >= $10
  const wideTick = makeTickAndRow(endAt + 5_000, { basisBp: 16, baABp: 5, baBBp: 5 }).tick;
  const wideOrders = prepare(
    {
      kind: 'open', side: 'buyXyz', level: 0, threshold: 4, bands: { open: [4, 5, 6], close: [4.8, 4.6, 4.4] },
      decision: { ...live.decisions.at(-1)!.decision, limitCushionBp: 18 },
    },
    null, tickToBooks(wideTick), NVDA_MARKETS, endAt + 5_000, makeFunds('185'), 0n, LIVE_CFG,
  );
  for (const o of wideOrders) {
    const ntl = Number(o.size) * Number(o.price);
    assert.ok(ntl <= 12 + 1e-9, `买/卖限价名义不得超 12 USDC，实际 ${ntl}`);
    if (!o.buy) assert.ok(ntl >= 10 - 1e-9, `卖腿按限价计名义不得低于 10 USDC，实际 ${ntl}`);
  }
});

test('三端同源对拍 6：正套息达标即平（无 holding_for_funding）与负套息末 15m 提前让利（三端同帧一致）', () => {
  const nextHour = Date.UTC(2026, 11, 13, 1, 0, 0);
  // 场景 A：正套息 +3bp/h，末 10m 达标立即平仓
  const pos = makeWarmStream(nextHour - 25 * MIN, 32, 10_000, { aFund: 0, bFund: 0.0003 });
  const pushPos = (at: number, basisBp: number) => {
    const item = makeTickAndRow(at, { basisBp, aFund: 0, bFund: 0.0003 });
    pos.ticks.push(item.tick);
    pos.rows.push(item.row);
  };
  pushPos(nextHour - 18 * MIN, 12);
  pushPos(nextHour - 18 * MIN + 600, 12);
  pushPos(nextHour - 10 * MIN, 4); // grossNow ≈ 6bp >= 4.8bp
  const resPos = runThreeWay(pos.ticks, pos.rows);
  assert.equal(resPos.replay.ledger.naturalCloses, 1);
  assert.equal(resPos.shadowView.conservative.naturalCloses, 1);
  assert.equal(resPos.live.events.filter(e => e.kind === 'close').length, 1);
  assert.equal(resPos.live.decisions.some(d => d.decision.holdingForFunding), false);

  // 场景 B：负套息 -2.5bp/h，末 10m gross ≈ 3.2bp 借 2.0bp 让利提前在整点前平仓
  const neg = makeWarmStream(nextHour - 25 * MIN, 32, 10_000, { aFund: 0, bFund: 0 });
  const pushNeg = (at: number, basisBp: number, aFund = 0) => {
    const item = makeTickAndRow(at, { basisBp, aFund, bFund: 0 });
    neg.ticks.push(item.tick);
    neg.rows.push(item.row);
  };
  pushNeg(nextHour - 18 * MIN, 12, 0);
  pushNeg(nextHour - 18 * MIN + 600, 12, 0);
  pushNeg(nextHour - 10 * MIN, 6.8, 0.00025); // grossNow ≈ 11 - 6.8 - 1 = 3.2bp >= 4.8 - 2.0 = 2.8bp
  const resNeg = runThreeWay(neg.ticks, neg.rows);
  assert.equal(resNeg.replay.ledger.naturalCloses, 1);
  assert.equal(resNeg.shadowView.conservative.naturalCloses, 1);
  assert.equal(resNeg.live.events.filter(e => e.kind === 'close').length, 1);
  assert.equal(resNeg.live.events[1].at, nextHour - 10 * MIN);
});

test('三端同源对拍 7：确认制 MTM 硬止损（3 帧/2000ms + urgent 20bp + 5m 同向冷却，不受 skew 阻塞）', () => {
  const { ticks, rows, endAt } = makeWarmStream(BASE, 32, 10_000);
  const push = (at: number, opts: TickOpts) => {
    const item = makeTickAndRow(at, opts);
    ticks.push(item.tick);
    rows.push(item.row);
  };
  // 开仓 buyXyz（basis=+12bp）
  push(endAt + 1_000, { basisBp: 12 });
  push(endAt + 1_600, { basisBp: 12 });
  // 持仓 12 分钟后（>=0.15h）出现 -22bp MTM 浮亏（basis 飙升至 +35bp），故意夹带 skew=900ms 验证紧急止损不受 syncSkewMs 阻塞
  const stopT = endAt + 12 * MIN;
  push(stopT, { basisBp: 35, aAt: stopT, bAt: stopT - 900 });            // 帧 1 confirming_stop
  push(stopT + 1_000, { basisBp: 35, aAt: stopT + 1_000, bAt: stopT + 100 }); // 帧 2 confirming_stop
  push(stopT + 2_100, { basisBp: 35, aAt: stopT + 2_100, bAt: stopT + 1_200 }); // 帧 3 >=2000ms -> mtm_stop!
  // 止损后 2 分钟（<5m 冷却）再次给出同向 buyXyz 偏离 -> 三端均屏蔽重开
  push(stopT + 2 * MIN, { basisBp: 40 });
  push(stopT + 2 * MIN + 600, { basisBp: 40 });

  const { replay, shadowView, live } = runThreeWay(ticks, rows);
  assert.equal(replay.ledger.entries, 1);
  assert.equal(replay.ledger.naturalCloses, 1);
  assert.equal(shadowView.conservative.entries, 1);
  assert.equal(shadowView.conservative.naturalCloses, 1);
  assert.equal(live.events.length, 2);
  const stopEv = live.events[1];
  assert.equal(stopEv.kind, 'close');
  assert.equal(stopEv.reason, 'mtm_stop');
  assert.equal(stopEv.urgent, true);
  assert.equal(stopEv.limitCushionBp, 20);
  assert.equal(stopEv.at, stopT + 2_100);
});

test('三端同源对拍 8：时间老化强平（中性/负套息 4h，2 帧/250ms 确认 + urgent 20bp）', () => {
  const { ticks, rows, endAt } = makeWarmStream(BASE, 32, 10_000);
  const push = (at: number, opts: TickOpts) => {
    const item = makeTickAndRow(at, opts);
    ticks.push(item.tick);
    rows.push(item.row);
  };
  push(endAt + 1_000, { basisBp: 12 });
  push(endAt + 1_600, { basisBp: 12 });
  // 每 20 分钟续帧保持不超 30m 断流重置窗，同时保持 basis=12bp（未达止盈也未达 -15bp 止损）
  for (let m = 20; m <= 240; m += 20) {
    push(endAt + 1_600 + m * MIN, { basisBp: 12 });
  }
  // 满 4h+1m 时连续 2 帧跨 300ms -> 三端同步触发 time_stop
  const ageT = endAt + 1_600 + 241 * MIN;
  push(ageT, { basisBp: 12 });
  push(ageT + 300, { basisBp: 12 });

  const { replay, shadowView, live } = runThreeWay(ticks, rows);
  assert.equal(replay.ledger.entries, 1);
  assert.equal(replay.ledger.naturalCloses, 1);
  assert.equal(shadowView.conservative.entries, 1);
  assert.equal(shadowView.conservative.naturalCloses, 1);
  const closeEv = live.events.find(e => e.kind === 'close');
  assert.ok(closeEv);
  assert.equal(closeEv.reason, 'time_stop');
  assert.equal(closeEv.urgent, true);
  assert.equal(closeEv.limitCushionBp, 20);
  assert.equal(closeEv.at, ageT + 300);
});

test('三端同源对拍 9：成交后净逆向滑点保护（平行跳价 0bp 不误杀 vs 真实价差恶化 >10bp 触发熔断）', () => {
  // 1) 平行跳涨 +8bp（aMid 与 bMid 同涨 8bp，basisBp 不变，在 11bp 动态限价内成交且 net adverseSlipBp=0bp -> 绝不误触发熔断）
  const par = makeWarmStream(BASE, 32, 10_000);
  const pushPar = (at: number, opts: TickOpts) => {
    const item = makeTickAndRow(at, opts);
    par.ticks.push(item.tick);
    par.rows.push(item.row);
  };
  pushPar(par.endAt + 1_000, { basisBp: 12, aMid: 185 });
  pushPar(par.endAt + 1_600, { basisBp: 12, aMid: 185 }); // 触发 150ms 延迟开仓
  pushPar(par.endAt + 1_800, { basisBp: 12, aMid: 185 * 1.0008 }); // 底层平行跳涨 +8bp 成交
  const resPar = simulateCarryV2({
    symbols: ['NVDA'], rows: par.rows, config: LIVE_CFG, feeBps: 0.864, delayMs: 150, forceCloseAtEnd: false,
  });
  assert.equal(resPar.ledger.entries, 1);
  assert.equal(resPar.ledger.legAborts, 0);
  assert.equal(resPar.ledger.symbols[0].cbUntil, null, '平行跳价 net adverseSlip=0bp 绝不误触发熔断');

  // 2) 真实价差在 150ms 延迟内恶化 12bp（aAsk +6bp 且 bBid -6bp -> 两腿仍在 11bp 限价内成交，但 net adverseSlip=+12bp > 10bp -> 立刻熔断 30s！）
  const adv = makeWarmStream(BASE, 32, 10_000);
  const pushAdv = (at: number, opts: TickOpts) => {
    const item = makeTickAndRow(at, opts);
    adv.ticks.push(item.tick);
    adv.rows.push(item.row);
  };
  pushAdv(adv.endAt + 1_000, { basisBp: 14, aMid: 185 });
  pushAdv(adv.endAt + 1_600, { basisBp: 14, aMid: 185 }); // 决策时刻 basis=+14bp
  // 150ms 到达帧：XYZ 涨 +6bp、IO 跌 -6bp（basis 骤降至 +2bp，仍落于 ±11bp 限价内，但净逆向价差滑点 = +12bp > 10bp！）
  pushAdv(adv.endAt + 1_800, { basisBp: 2, aMid: 185 * 1.0006 });

  const resAdvReplay = simulateCarryV2({
    symbols: ['NVDA'], rows: adv.rows, config: LIVE_CFG, feeBps: 0.864, delayMs: 150, forceCloseAtEnd: false,
  });
  const advShadow = createCarryV2Shadow(['NVDA'], {
    startedAt: BASE, config: LIVE_CFG, conservativeFeeBps: 0.864, conservativeDelayMs: 150,
  });
  for (const t of adv.ticks) advShadow.onTick(t);
  const resAdvShadow = advShadow.view(adv.endAt + 1_800);

  assert.equal(resAdvReplay.ledger.entries, 1);
  assert.equal(resAdvReplay.ledger.legAborts, 0);
  assert.equal(resAdvReplay.ledger.symbols[0].cbUntil, adv.endAt + 1_800 + 30_000);
  assert.equal(resAdvShadow.conservative.symbols[0].cbUntil, adv.endAt + 1_800 + 30_000);
});

test('三端同源对拍 10：18745/v1/ladder 线协议严格投影（publicExecution）与 /v1/shadow algoVersion 契约', () => {
  const { ticks, rows, endAt } = makeWarmStream(BASE, 32, 10_000);
  const { shadow, live } = runThreeWay(ticks, rows);
  const lastTick = ticks[ticks.length - 1];
  const bands = carryV2DisplayBands(live.est, lastTick, []);
  assert.ok(bands && bands.open.length === 3 && bands.close.length === 3);

  const snap = live.est.snapshot();
  const wireSample = {
    schema: 1,
    at: endAt,
    symbol: 'NVDA',
    state: 'watching',
    reason: 'ready',
    checkedAt: endAt - 500,
    rolling: {
      policy: 'carry-v2',
      samples: snap.samples,
      sourceAt: endAt,
      book: 'l2',
      sellXyz: -2.0,
      buyXyz: -2.0,
      since: snap.firstAt,
      peakSell: 0,
      peakBuy: 0,
      reached: 0,
      cost: 0,
      moved: 0,
      submitted: 0,
      fairBasisBp: snap.fairBasisBp,
      sigmaBp: snap.sigmaBp,
      carryBph: snap.carryBuyBph,
      minsToSettle: 44.8,
      settleCushionBp: 0,
      holdingForFunding: false,
      confirmCount: snap.confirmCount,
      cbUntil: snap.cbUntil,
      liqDistPct: null,
      prepMs: { last: 2.1, p50: 1.8 },
    },
    side: null,
    layers: 0,
    bands,
    cycles: 0,
    xyzQty: 0,
    ioQty: 0,
    cashUsdc: 0,
    feeUsdc: 0,
    fundingUsdc: 0,
    expectedRebateUsdc: 0,
    selfUsdc: 0,
    referralUsdc: 0,
    receivedUsdc: null,
    lastAction: null,
    lastAt: null,
  };
  const projected = publicExecution(wireSample, endAt + 100);
  assert.ok(projected !== null, '18745/v1/ladder 回报必须 100% 通过 publicExecution 严格白名单投影');
  assert.equal((projected.rolling as Record<string, unknown>).policy, 'carry-v2');
  assert.equal(CARRY_V2_DEFAULT.maxLayers, 3);

  const compact = shadow.compactView(endAt);
  assert.equal(compact.policy, 'carry-v2');
  assert.equal(compact.algoVersion, CARRY_ALGO_VERSION);
  assert.ok(Buffer.byteLength(JSON.stringify(compact)) <= 16 * 1024);
});

test('三端同源对拍 11：gateDetail / wouldPassEdge 逐帧一致与 recentFillSlips 重启后滚动熔断一致', () => {
  const { ticks, rows, endAt } = makeWarmStream(BASE, 32, 10_000);
  const push = (at: number, opts: TickOpts) => {
    const item = makeTickAndRow(at, opts);
    ticks.push(item.tick);
    rows.push(item.row);
  };
  // 依次触发 baB_guard、baRt_guard、slip1k_guard、depth_below_min（均伴随大偏离 wouldPassEdge=true）与正常开平
  push(endAt + 1_000, { basisBp: 16, baABp: 1, baBBp: 7 });
  push(endAt + 2_000, { basisBp: 16, baABp: 5.5, baBBp: 5.5 });
  push(endAt + 3_000, { basisBp: 16, xyzWalkBp: 6 });
  push(endAt + 4_000, { basisBp: 16, xyzBboSz: 0.05 });
  push(endAt + 5_000, { basisBp: 16 });
  push(endAt + 5_600, { basisBp: 16 });
  push(endAt + 8_000, { basisBp: 2 });

  const replayDetails: Array<{ at: number; reason: string; gateDetail?: string; wouldPassEdge?: boolean }> = [];
  const replay = simulateCarryV2({
    symbols: ['NVDA'], rows, config: LIVE_CFG, feeBps: 0.864, delayMs: 0, forceCloseAtEnd: false,
    collectGateSummary: true,
    onDecision: (_sym, tick, decision) => {
      replayDetails.push({
        at: tick.observedAt,
        reason: decision.reason,
        gateDetail: decision.gateDetail,
        wouldPassEdge: decision.wouldPassEdge,
      });
    },
  });
  const live = runLiveStrategyPath(ticks, LIVE_CFG);
  assert.equal(replayDetails.length, live.decisions.length);
  for (let i = 0; i < replayDetails.length; i++) {
    const r = replayDetails[i];
    const l = live.decisions[i];
    assert.equal(r.at, ticks[i].observedAt);
    assert.equal(r.reason, l.decision.reason, `帧 #${i} reason 必须一致`);
    assert.equal(r.gateDetail, l.decision.gateDetail, `帧 #${i} gateDetail 必须一致`);
    assert.equal(r.wouldPassEdge, l.decision.wouldPassEdge, `帧 #${i} wouldPassEdge 必须一致`);
  }
  assert.ok((replay.gateSummary?.portfolio.slip1k_guard?.wouldPassEdge ?? 0) >= 1);
  assert.ok((replay.gateSummary?.portfolio.depth_below_min?.wouldPassEdge ?? 0) >= 1);

  // 验证 Live estimator exportState -> importState 保留 recentFillSlips 并完整还原 3 笔滑窗熔断
  const est1 = createLadderEstimator('NVDA', LIVE_CFG);
  for (const t of ticks.slice(0, 32)) est1.step(t, { layers: [] });
  assert.equal(est1.recordFillSlippage(endAt + 100, 6.5), false);
  assert.equal(est1.recordFillSlippage(endAt + 200, 6.5), false);
  const est2 = createLadderEstimator('NVDA', LIVE_CFG);
  assert.equal(est2.importState(est1.exportState()), true);
  assert.equal(est2.recordFillSlippage(endAt + 300, 6.5), true);
  assert.equal(est2.snapshot().cbUntil, endAt + 300 + 30_000);
});
