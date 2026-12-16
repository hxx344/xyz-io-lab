import type {
  CarryAlgoVersion, CarryV2Config, CarryV2Decision, CarryV2EstimatorSnapshot, CarryV2GateCount,
  CarryV2GateDetail, CarryV2Layer, CarryV2LedgerView, CarryV2ShadowView, CarryV2Side, CarryV2SimInput,
  CarryV2SimResult, CarryV2SimTradeEvent, CarryV2SymbolView, FundingPoint, LiveBookTick, PairContext,
  ReferenceEvent, ReferenceSample as Sample,
} from './reference-types.ts';

interface ReplayInput {
  symbol: string; events: readonly ReferenceEvent[]; samples: readonly Sample[]; funding: readonly FundingPoint[];
  from: number; to: number; feeBps: number; slipBps: number; delayMs: number; maxAgeMs: number; clipUsd: number;
  mode: 'direction' | 'inventory' | 'guarded';
  onTrade?: (xyzUsd: number, ioUsd: number) => void;
}

const HOUR = 3_600_000;
const positive = (x: number | null): x is number => x !== null && Number.isFinite(x) && x > 0;
const timestamp = (x: number) => Number.isSafeInteger(x) && x >= 0;

// XYZ 和 IO 都是行情流腿。只用对齐时的四个 1k 档，不拿 Rx 一档填缺失的深度。
function quote(s: Sample, maxAgeMs: number) {
  const at = s.decisionAt ?? s.receivedAt;
  const legs = [s.aAt, s.bAt, s.aDepthAt ?? s.aAt, s.bDepthAt ?? s.bAt];
  const oldest = Math.min(...legs);
  if (s.ratio !== 1 || ![s.t, s.receivedAt, at, ...legs].every(timestamp)
    || at < s.receivedAt || s.receivedAt < s.t || Math.max(...legs) > s.t || at - oldest > maxAgeMs
    || ![s.aBid0, s.aAsk0, s.bBid0, s.bAsk0].every(positive)
    || !positive(s.aBid1k) || !positive(s.aAsk1k) || !positive(s.bBid1k) || !positive(s.bAsk1k)
    || !(s.aBid1k <= s.aBid0 && s.aBid0 <= s.aAsk0 && s.aAsk0 <= s.aAsk1k)
    || !(s.bBid1k <= s.bBid0 && s.bBid0 <= s.bAsk0 && s.bAsk0 <= s.bAsk1k)) return null;
  return { at, oldest, s, aBid: s.aBid1k, aAsk: s.aAsk1k, bBid: s.bBid1k, bAsk: s.bAsk1k };
}
type Quote = NonNullable<ReturnType<typeof quote>>;
type Signal = ReferenceEvent & { broken?: true };

export type Bands = { open: number[]; close: number[] };
type Tick = { at: number; sell: number; buy: number };
export type BandRow = { symbol: string; observedAt: number | null; sourceAt: number | null; samples: number;
  sellXyz: number | null; buyXyz: number | null; bands: Bands | null;
  peakSell?: number; peakBuy?: number; since?: number; top?: { sellXyz: number; buyXyz: number };
  book?: 'l2' | 'l2Book' };

// 阈值只来自前序样本。向下量化到 0.01 bp，避免展示和执行因向上取整而越过历史高点。
function empiricalBands(previous: Tick[]): Bands | null {
  const sorted = previous.map(t => Math.max(0, t.sell, t.buy)).sort((a,b) => a - b);
  const ranks = [80,93,98].map(p => Math.floor(sorted[Math.ceil(sorted.length * p / 100)-1] * 100 + 1e-8));
  // 同一个价格不能因并列分位数重复加仓。太小而不能产生三个非零平档时不造出价差。
  const cents = [...new Set(ranks.filter(v => v >= 4))];
  if (!cents.length) return null;
  return { open: cents.map(v => v / 100), close: cents.map((_,i) => Math.round(cents[0] * (i+1)/4) / 100) };
}

// 不平移零轴。开/平两方向都以实际卖腿价格除以买腿价格，正数表示可捕获的毛价差。
export function spreads(xBid: number, xAsk: number, iBid: number, iAsk: number) {
  if (![xBid,xAsk,iBid,iAsk].every(positive) || xAsk < xBid || iAsk < iBid) throw Error('无效盘口');
  return { sellXyz: (xBid / iAsk - 1) * 10000, buyXyz: (iBid / xAsk - 1) * 10000 };
}

export function rollingBands(symbols: readonly string[]) {
  const empty = (symbol: string): BandRow => ({ symbol, observedAt: null, sourceAt: null, samples: 0,
    sellXyz: null, buyXyz: null, bands: null });
  const pairs = symbols.map(symbol => ({ symbol, key: 'xyz:' + symbol + '|entropy:' + symbol,
    samples: [] as Tick[], lastX: 0, lastI: 0, row: empty(symbol), epoch: {} }));
  const validity = new WeakMap<BandRow, object>();
  function invalidate(p: typeof pairs[number], reset: boolean) {
    p.epoch = {};
    if (reset) { p.samples.length = 0; p.row = empty(p.symbol); }
    else p.row = { ...p.row, sourceAt: null, sellXyz: null, buyXyz: null, top: undefined, book: undefined };
  }
  function record(event: Record<string, unknown>) {
    if (event.kind === 'connect' || event.kind === 'disconnect' || (event.kind === 'gap' && !event.symbol)) {
      for (const p of pairs) invalidate(p, true);
      return;
    }
    const p = pairs.find(item => item.key === event.symbol);
    if (p && event.kind === 'gap') {
      // 切源或单腿不再可用立即作废在途信号，冲突还需废弃历史窗口。
      invalidate(p, event.reason === 'l2_conflict');
      return;
    }
    if (!p || event.kind !== 'sample') return;
    const s = event as unknown as Sample;
    const q = quote(s, 1999);
    if (!q || q.at !== s.t || q.at !== event.observedAt || s.aAt !== s.aDepthAt || s.bAt !== s.bDepthAt ||
      s.aAt <= p.lastX || s.bAt <= p.lastI || Math.abs(s.aAt - s.bAt) > 1000 ||
      (p.row.observedAt !== null && q.at - p.row.observedAt < 1000)) return;
    const { sellXyz, buyXyz } = spreads(q.aBid, q.aAsk, q.bBid, q.bAsk);
    if (Math.max(Math.abs(sellXyz), Math.abs(buyXyz)) > 1000) return;
    const points = p.samples;
    if (points.length && q.at - points.at(-1)!.at > 60_000) points.length = 0;
    while (points.length && points[0].at < q.at - HOUR) points.shift();
    const bands = points.length >= 30 && q.at - points[0].at >= 300_000 ? empiricalBands(points) : null;
    p.row = { symbol: p.symbol, observedAt: q.at, sourceAt: q.oldest, samples: points.length, sellXyz, buyXyz, bands,
      top: spreads(s.aBid0!, s.aAsk0!, s.bBid0!, s.bAsk0!), book: event.bookSource === 'l2' ? 'l2' : 'l2Book',
      ...(points.length ? { since: points[0].at, peakSell: Math.max(...points.map(t => t.sell)),
        peakBuy: Math.max(...points.map(t => t.buy)) } : {}) };
    validity.set(p.row, p.epoch);
    points.push({ at: q.at, sell: sellXyz, buy: buyXyz });
    p.lastX = s.aAt; p.lastI = s.bAt;
  }
  return { record, valid: (row: BandRow) => pairs.some(p => p.symbol === row.symbol && validity.get(row) === p.epoch),
    view: (now: number) => ({ schema: 1, at: now, pairs: pairs.map(p =>
    p.row.observedAt !== null && (now < p.row.observedAt || now - p.row.observedAt > 60_000) ? empty(p.symbol) : p.row) }) };
}

function action(batch: ReferenceEvent[], qty: number, mode: ReplayInput['mode']) {
  const last = batch[batch.length - 1];
  const direction = Math.sign(last.after - last.before);
  if (mode === 'direction') {
    // 对照组只看成交方向。同帧出现相反信号，已有仓则先平，空仓不做往返。
    const mixed = batch.some(e => Math.sign(e.after - e.before) !== direction);
    return { exit: qty !== 0 && (mixed || qty * direction < 0), open: !qty && !mixed ? direction : 0 };
  }
  // 固定单片，跟到目标首次缩仓就退出整片。同帧只可能按最终明确新增的反向仓位翻仓。
  const exit = qty !== 0 && batch.some(e => e.after * qty <= 0 || (e.after - e.before) * qty < 0);
  const open = last.reduceOnly === false && last.after * direction > 0 && qty * direction <= 0 ? direction : 0;
  return { exit, open };
}

/**
 * 从空仓回放 [from,to)。两腿按同帧 1k VWAP 同时足量成交，不模拟排队、部分成交或单腿敞口。
 * 两项成本均按每腿每次原始成交额计。期末强平仅作估值，不计入自然平仓 closed。
 */
export function replayReference(input: ReplayInput) {
  const { symbol, from, to, mode, feeBps, slipBps, delayMs, maxAgeMs, clipUsd } = input;
  if (![from, to, delayMs, maxAgeMs].every(timestamp) || to <= from || !positive(clipUsd) || clipUsd > 1_000
    || ![feeBps, slipBps].every(n => Number.isFinite(n) && n >= 0)) throw new RangeError('无效的回放时间、单片金额或成本');

  const key = `xyz:${symbol}|entropy:${symbol}`;
  const events: Signal[] = [];
  let invalidEvents = 0, brokenChain = 0, pendingSignals = 0;
  for (const e of input.events) {
    if (e.symbol !== symbol || e.at < from || e.at >= to) continue;
    if (e.at + delayMs >= to) { pendingSignals++; continue; }
    const prev = events.at(-1);
    if (!timestamp(e.at) || (prev && e.at < prev.at) || !Number.isFinite(e.before) || !Number.isFinite(e.after)
      || e.before === e.after || !positive(e.aPrice) || !positive(e.bPrice)) { invalidEvents++; continue; }
    if (prev && prev.after !== e.before) {
      brokenChain++;
      events.push({ ...e, broken: true }); // 仓位断链，即使纯方向组也只允许退出
    } else events.push(e);
  }
  const rates = new Map<number, FundingPoint | null>();
  for (const r of input.funding) {
    if (r.at < from || r.at >= to || r.at % HOUR !== 0) continue;
    rates.set(r.at, rates.has(r.at) || !Number.isFinite(r.aRate) || !Number.isFinite(r.bRate) ? null : r);
  }

  let qty = 0, entrySpread = 0, gross = 0, turnover = 0, funding = 0, peak = 0, drawdown = 0;
  let entries = 0, closed = 0, rejectedOpens = 0, insufficientDepth = 0, heldGaps = 0;
  let nextHour = 0, missingFunding = 0, fundingHours = 0, midpointFundingHours = 0;
  let terminal: Quote | null = null;
  const cost = (volume: number) => volume * (feeBps + slipBps) / 10_000;

  // 整点先给旧仓结算，再按信号交易。绝不用整点后的第一帧倒填估值。
  function settle(until: number, current: Quote | null) {
    if (!qty) return;
    for (; nextHour <= until; nextHour += HOUR) {
      const r = rates.get(nextHour);
      const q = current?.at === nextHour ? current : terminal;
      if (!r || !q || nextHour - q.oldest > maxAgeMs) { missingFunding++; continue; }
      const s = q.s;
      if (!positive(s.aIndex) || !positive(s.bIndex)) midpointFundingHours++;
      const a = positive(s.aIndex) ? s.aIndex : (s.aBid0 + s.aAsk0) / 2;
      const b = positive(s.bIndex) ? s.bIndex : (s.bBid0 + s.bAsk0) / 2;
      funding += qty * (b * r.bRate - a * r.aRate);
      fundingHours++;
      mark(q);
    }
  }

  function mark(q: Quote, close = false) {
    const a = qty > 0 ? q.aBid : q.aAsk;
    const b = qty > 0 ? q.bAsk : q.bBid;
    const volume = Math.abs(qty) * (a + b);
    if (Math.abs(qty) * Math.max(a, b) > 1_000) return false;
    const pnl = qty * (a - b - entrySpread);
    const equity = gross + pnl + funding - cost(turnover + volume);
    peak = Math.max(peak, equity);
    drawdown = Math.max(drawdown, peak - equity);
    if (close) {
      input.onTrade?.(Math.abs(qty) * a, Math.abs(qty) * b);
      gross += pnl; turnover += volume; qty = 0;
    }
    return true;
  }

  let cursor = 0, matchedSignals = 0, invalidSamples = 0, validSamples = 0, unverifiedDepth = 0;
  let lastSampleAt = -1, lastAvailableAt = -1;
  const high = { aAt: -1, bAt: -1, aDepthAt: -1, bDepthAt: -1 };
  for (const s of input.samples) {
    if (s.symbol !== key || s.t < from || s.t >= to || s.receivedAt >= to || (s.decisionAt ?? 0) >= to) continue;
    const at = s.decisionAt ?? s.receivedAt;
    let reversed = s.t <= lastSampleAt || at <= lastAvailableAt;
    for (const field of ['aAt', 'bAt', 'aDepthAt', 'bDepthAt'] as const) {
      const seen = s[field];
      if (seen == null || !timestamp(seen) || !timestamp(s.t) || seen > s.t) continue;
      if (seen < high[field]) reversed = true;
      else high[field] = seen;
    }
    // 不可成交的帧同样推进时间，防止后到的旧价补成一笔本已错过的交易。
    if (timestamp(s.t)) lastSampleAt = Math.max(lastSampleAt, s.t);
    if (timestamp(at)) lastAvailableAt = Math.max(lastAvailableAt, at);
    const q = quote(s, maxAgeMs);
    if (reversed || !q || q.oldest < from) {
      invalidSamples++;
      if (qty && terminal) {
        heldGaps++;
        if (timestamp(at)) settle(at - 1, null);
      }
      terminal = null;
      continue;
    }
    validSamples++;
    if (s.aDepthAt == null || s.bDepthAt == null) unverifiedDepth++;
    if (qty && terminal && q.at - terminal.oldest > maxAgeMs) heldGaps++;
    settle(q.at, q);
    terminal = q;
    const batch: Signal[] = [];
    while (cursor < events.length && events[cursor].at + delayMs <= q.oldest) {
      const e = events[cursor++];
      if (q.at - (e.at + delayMs) <= maxAgeMs) batch.push(e);
    }
    matchedSignals += batch.length;
    if (!mark(q)) { insufficientDepth++; continue; }
    if (!batch.length) continue;
    const { exit, open } = action(batch, qty, mode);
    const exited = exit ? Math.abs(qty) : 0;
    if (exit) { mark(q, true); closed++; }
    // 较新的信号已到但慢腿还没更新时不追旧开仓，减险照常。
    const e = batch[batch.length - 1];
    if (!open || qty || e.broken || (cursor < events.length && events[cursor].at + delayMs <= q.at)) continue;
    const a = open > 0 ? q.aAsk : q.aBid;
    const b = open > 0 ? q.bBid : q.bAsk;
    const deterioration = open * (a / b / (e.aPrice / e.bPrice) - 1) * 10_000;
    if (mode === 'guarded' && deterioration > 2 + 1e-9) { rejectedOpens++; continue; }
    // 翻仓时平旧和开新吃同一侧，合计也不能超过已知的 1k 深度。
    const amount = clipUsd / Math.max(a, b);
    if (exited * Math.max(a, b) + clipUsd > 1_000) { insufficientDepth++; continue; }
    qty = open * amount;
    entrySpread = a - b;
    input.onTrade?.(amount * a, amount * b);
    turnover += amount * (a + b);
    entries++;
    nextHour = (Math.floor(q.at / HOUR) + 1) * HOUR;
    if (!mark(q)) insufficientDepth++;
  }
  settle(to - 1, null);
  const endQty = qty;
  const forcedExit = !!qty && !!terminal && to - terminal.oldest <= maxAgeMs && mark(terminal, true);
  const missedSignals = events.length - matchedSignals;
  const complete = !missedSignals && !invalidEvents && !brokenChain && !heldGaps && !insufficientDepth && !unverifiedDepth;
  const matchedNetUsd = qty || missingFunding || !validSamples || (events.length && !matchedSignals)
    ? null : gross + funding - cost(turnover);
  const netUsd = complete ? matchedNetUsd : null;
  return {
    mode, signals: events.length, matchedSignals, missedSignals, pendingSignals, invalidEvents, brokenChain, validSamples, invalidSamples,
    entries, closed, rejectedOpens, insufficientDepth, unverifiedDepth, heldGaps, endQty, forcedExit, terminalAt: forcedExit ? terminal!.at : null,
    grossUsd: qty ? null : gross, feesUsd: turnover * feeBps / 10_000, slippageUsd: turnover * slipBps / 10_000,
    fundingHours, midpointFundingHours, missingFunding, fundingUsd: missingFunding ? null : funding,
    matchedNetUsd, netUsd, maxDrawdownUsd: netUsd === null ? null : drawdown,
  };
}

// ==================== carry-v2（算法 carry-v3.5）唯一真相源（只读纯算法，零网络/零密钥/零下单） ====================

export const CARRY_ALGO_VERSION: CarryAlgoVersion = 'carry-v3.5';

export const EXPAND_SYMBOLS = [
  'NVDA', 'DRAM', 'SNDK', 'EWY', 'MU', 'SOXL', 'NBIS', 'SKHX', 'GOOGL', 'META', 'AAPL',
] as const;

/** NVDA 实盘与对齐回放共用。按交易所源时间配对，不要求本机同时收到。 */
export const LIVE_NVDA_SYNC_SKEW_MS = 0;

/** 与实盘 NVDA $12×3 执行器对齐的离线回放预设（含 6s 平仓后冷静窗）。 */
export const LIVE_NVDA_REPLAY_CONFIG: Readonly<Partial<CarryV2Config>> = Object.freeze({
  syncSkewMs: LIVE_NVDA_SYNC_SKEW_MS,
  maxLayers: 3,
  clipMinUsd: 10,
  clipMaxUsd: 12,
  equityUsd: 800,
  postFlatCooldownMs: 6_000,
});

export const CARRY_V2_DEFAULT: Readonly<CarryV2Config> = Object.freeze({
  // 冻结 carry-v3.5 核心参数（严禁二次调参）
  ewmaHalfLifeMin: 60,
  minSigmaBp: 0.8,
  warmupSamples: 30,
  warmupMs: 180_000,
  resetGapMs: 1_800_000,
  syncSkewMs: 750,

  maxBaBOpenBp: 6.0,
  maxBaRtOpenBp: 10.0,
  maxSpreadSpikeMult: 2.0,
  maxSlip1kBp: 4.5,
  maxClipWalkBp: 2.0,

  openBaseEdgeBp: 2.4,
  baRtWeight: 1.0,
  openSigmaMult: 1.2,
  openLayerStepBp: 1.0,
  preHourNoOpenMin: 6,
  noStackNegCarryBph: 0.15,
  causalCarryCredit: false,
  carryPersistHours: 3,
  carryPersistMinBph: 0.15,
  carryPersistMult: 1.5,
  carryMaxCreditBp: 2.0,
  negFundingGuardMin: 15,
  negFundingMinBph: 0.25,
  negFundingReliefMaxBp: 2.0,

  openConfirmFrames: 2,
  openMinConfirmMs: 500,
  closeConfirmFrames: 1,
  closeMinConfirmMs: 0,
  maxConfirmGapMs: 8_000,
  maxConfirmMidMoveBp: 8.0,
  minActionIntervalMs: 2_000,
  postFlatCooldownMs: 3_000,
  minLimitCushionBp: 11.0,
  maxLimitCushionBp: 18.0,
  limitBaMult: 1.0,
  urgentLimitCushionBp: 20.0,

  closeGrossTargetBp: 4.8,
  closeLayerStepBp: 0.2,
  decayPosBph: 0.30,
  decayNegBph: 0.70,
  closeGrossFloorPosBp: 1.2,
  closeGrossFloorNegBp: 0.2,
  maxHoldPosHours: 8.0,
  maxHoldNegHours: 4.0,
  stopLossMtmBp: 15.0,
  stopMinAgeHours: 0.15,
  stopCooldownMs: 300_000,

  maxLayers: 3,
  maxSymbolMarginShare: 0.30,
  maxPortfolioMarginShare: 0.90,
  crossVenueMarginMult: 2.0,
  bboDepthFraction: 0.42,
  feeBps: 0.864,
  ioRebateRatio: 1.30,
  ioSelfRebateRatio: 0.80,
  ioReferralRebateRatio: 0.50,
  cbWindowMs: 60_000,
  cbThreshold: 3,
  cbCooldownMs: [30_000, 120_000, 300_000] as const,
  maxSingleFillSlipBp: 10.0,
  maxRollingFillSlipBp: 6.0,
  slipWindowFills: 3,
  liqGuardPct: 12,
  liqReducePct: 8,
  clipMinUsd: 15,
  clipMaxUsd: 100,
  equityUsd: 2000,

  // 向后兼容字段（供消融与既有展示过渡使用）
  fundingCushionEnabled: true,
  carryHours: 0,
  carryMaxBp: 0,
  m0Bp: 2.4,
  zOpen: 1.2,
  skewOpen: 1.0,
  t0Bp: 4.8,
  t0PosCarrySigmaMult: 0,
  tLayerStepBp: 0.2,
  floorPosBp: 1.2,
  floorNegBp: 0.2,
  confirmFrames: 2,
  minConfirmMs: 500,
  skewThresholdMs: 750,
  skewConfirmMs: 750,
  fastConfirmExcessBp: 0,
  fundingWindowStartMin: 15,
  fundingWindowFullMin: 15,
  holdFundingWindowMin: 15,
  fundingCushionMaxBp: 2.0,
  holdFundingMinCarryBph: 0.25,
  maxIoSlip1kBp: 4.5,
  cashFloorBp: 0,
  xyzLimitCushionBp: 11.0,
  ioLimitCushionBp: 11.0,
});

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const round6 = (v: number) => Math.round(v * 1e6) / 1e6;
const round4 = (v: number) => Math.round(v * 1e4) / 1e4;
const round2 = (v: number) => Math.round(v * 100) / 100;
const num = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) ? v : null;

export function carryV2Config(override?: Partial<CarryV2Config>): CarryV2Config {
  if (!override) return { ...CARRY_V2_DEFAULT };
  const merged: CarryV2Config = { ...CARRY_V2_DEFAULT, ...override };
  // 兼容旧覆写键（仅当调用方显式传旧键且未传新键时同步映射）
  if (override.confirmFrames !== undefined && override.openConfirmFrames === undefined) {
    merged.openConfirmFrames = override.confirmFrames;
  }
  if (override.minConfirmMs !== undefined && override.openMinConfirmMs === undefined) {
    merged.openMinConfirmMs = override.minConfirmMs;
  }
  return merged;
}

export function carryV2Costs(feeBps = CARRY_V2_DEFAULT.feeBps, ioRebateRatio = CARRY_V2_DEFAULT.ioRebateRatio) {
  return {
    feeBps,
    ioRebateRatio,
    rtCashBp: 4 * feeBps,
    rtNetBp: 2 * feeBps * (2 - ioRebateRatio),
  };
}

/** Fix-02 策略唯一真相源动态 IOC 限价带宽（常规 11–18bp，紧急 20bp），三端同源调用。 */
export function carryV2DynamicLimitBps(
  baRtBp: number,
  cfg: Pick<CarryV2Config, 'minLimitCushionBp' | 'maxLimitCushionBp' | 'limitBaMult' | 'urgentLimitCushionBp'> = CARRY_V2_DEFAULT,
  urgent = false,
): number {
  if (urgent) return cfg.urgentLimitCushionBp;
  const ba = Number.isFinite(baRtBp) && baRtBp >= 0 ? baRtBp : 0;
  return clamp(Math.max(cfg.minLimitCushionBp, ba * cfg.limitBaMult + 2.5), cfg.minLimitCushionBp, cfg.maxLimitCushionBp);
}

export function carryV2FundingCushion(nowMs: number, carryBph: number, cfg: CarryV2Config = CARRY_V2_DEFAULT) {
  const mod = ((nowMs % HOUR) + HOUR) % HOUR;
  const msToFunding = HOUR - mod;
  const minsToSettle = msToFunding / 60_000;
  const wSettle = cfg.fundingCushionEnabled && cfg.causalCarryCredit
    ? clamp((35 - minsToSettle) / 20, 0, 1)
    : 0;
  // carry-v3.5 废除 8h 虚账与 holding_for_funding，仅保留负套息临近整点提前平仓让利。
  const kappaBp = 0;
  const settleCushionBp = cfg.fundingCushionEnabled && cfg.causalCarryCredit
    ? clamp(wSettle * carryBph, -cfg.carryMaxCreditBp, cfg.carryMaxCreditBp)
    : 0;
  const effCarryCreditBp = settleCushionBp;
  const imminentFundingBp = 0;
  const negFundingReliefBp = cfg.fundingCushionEnabled
    && minsToSettle <= cfg.negFundingGuardMin
    && carryBph <= -cfg.negFundingMinBph
    ? clamp(Math.abs(carryBph), 0, cfg.negFundingReliefMaxBp)
    : 0;
  return {
    msToFunding, minsToSettle, wSettle, kappaBp, settleCushionBp,
    effCarryCreditBp, imminentFundingBp, negFundingReliefBp,
  };
}

export interface CarryV2BookMetrics {
  mA: number; mB: number; m: number;
  baA: number; baB: number; baRt: number;
  basisBp: number;
  sellXyzTop: number; buyXyzTop: number;
  sellXyz1k: number; buyXyz1k: number;
  slip1kIoBuyXyz: number; slip1kIoSellXyz: number;
  slip1kXyzBuyXyz: number; slip1kXyzSellXyz: number;
  skewMs: number;
}

export function carryV2BookMetrics(tick: LiveBookTick): CarryV2BookMetrics | null {
  if (![tick.observedAt, tick.aAt, tick.bAt].every(timestamp)) return null;
  const oldest = Math.min(tick.aAt, tick.bAt);
  const skewMs = Math.abs(tick.aAt - tick.bAt);
  if (tick.aAt > tick.observedAt || tick.bAt > tick.observedAt || tick.observedAt - oldest >= 2_000 || skewMs > 1_000) return null;
  if (![tick.aBid0, tick.aAsk0, tick.aBid1k, tick.aAsk1k, tick.bBid0, tick.bAsk0, tick.bBid1k, tick.bAsk1k].every(positive)) return null;
  if (!(tick.aBid1k <= tick.aBid0 && tick.aBid0 <= tick.aAsk0 && tick.aAsk0 <= tick.aAsk1k)) return null;
  if (!(tick.bBid1k <= tick.bBid0 && tick.bBid0 <= tick.bAsk0 && tick.bAsk0 <= tick.bAsk1k)) return null;
  const mA = (tick.aBid0 + tick.aAsk0) / 2;
  const mB = (tick.bBid0 + tick.bAsk0) / 2;
  const m = (mA + mB) / 2;
  const baA = (tick.aAsk0 - tick.aBid0) / mA * 10_000;
  const baB = (tick.bAsk0 - tick.bBid0) / mB * 10_000;
  const baRt = baA + baB;
  const basisBp = (mB - mA) / m * 10_000;
  if (!Number.isFinite(basisBp) || Math.abs(basisBp) > 1000) return null;
  const top = spreads(tick.aBid0, tick.aAsk0, tick.bBid0, tick.bAsk0);
  const d1k = spreads(tick.aBid1k, tick.aAsk1k, tick.bBid1k, tick.bAsk1k);
  return {
    mA, mB, m, baA, baB, baRt, basisBp,
    sellXyzTop: top.sellXyz, buyXyzTop: top.buyXyz,
    sellXyz1k: d1k.sellXyz, buyXyz1k: d1k.buyXyz,
    slip1kIoBuyXyz: (tick.bBid0 - tick.bBid1k) / mB * 10_000,
    slip1kIoSellXyz: (tick.bAsk1k - tick.bAsk0) / mB * 10_000,
    slip1kXyzBuyXyz: (tick.aAsk1k - tick.aAsk0) / mA * 10_000,
    slip1kXyzSellXyz: (tick.aBid0 - tick.aBid1k) / mA * 10_000,
    skewMs,
  };
}

function effectiveLegPrice(bboPx: number, vwap1kPx: number, bboSz: number, clipUsd: number, buy: boolean): number {
  if (bboSz > 0) {
    const bboUsd = bboSz * bboPx;
    if (bboUsd >= clipUsd) return bboPx;
    const frac = clamp((clipUsd - bboUsd) / Math.max(1, 1_000 - bboUsd), 0, 1);
    return buy ? bboPx + frac * (vwap1kPx - bboPx) : bboPx - frac * (bboPx - vwap1kPx);
  }
  const frac = Math.min(1, clipUsd / 1_000);
  return buy ? bboPx + frac * (vwap1kPx - bboPx) : bboPx - frac * (bboPx - vwap1kPx);
}

function effectiveClipAndPrices(
  tick: LiveBookTick,
  side: CarryV2Side,
  isOpen: boolean,
  cfg: CarryV2Config,
  limitCushionBp: number,
  fixedClipUsd?: number,
  maxClipCapUsd?: number,
) {
  // 开仓 buyXyz => Buy XYZ (aAsk), Sell IO (bBid)；平仓 buyXyz => Sell XYZ (aBid), Buy IO (bAsk)
  const xyzBuy = isOpen ? side === 'buyXyz' : side === 'sellXyz';
  const ioBuy = !xyzBuy;
  const ioBboPx = ioBuy ? tick.bAsk0 : tick.bBid0;
  const ioBboSz = ioBuy ? tick.bAsk0Sz : tick.bBid0Sz;
  const xyzBboPx = xyzBuy ? tick.aAsk0 : tick.aBid0;
  const xyzBboSz = xyzBuy ? tick.aAsk0Sz : tick.aBid0Sz;
  const ioBboUsd = ioBboSz > 0 ? ioBboSz * ioBboPx : null;
  const xyzBboUsd = xyzBboSz > 0 ? xyzBboSz * xyzBboPx : null;
  const hardCap = maxClipCapUsd !== undefined ? Math.min(cfg.clipMaxUsd, maxClipCapUsd) : cfg.clipMaxUsd;

  let clipUsd: number;
  if (fixedClipUsd !== undefined) {
    clipUsd = fixedClipUsd;
  } else if (ioBboUsd !== null) {
    const avail = xyzBboUsd !== null ? Math.min(ioBboUsd, xyzBboUsd) : ioBboUsd;
    clipUsd = cfg.bboDepthFraction * avail < cfg.clipMinUsd
      ? 0
      : clamp(cfg.bboDepthFraction * avail, cfg.clipMinUsd, hardCap);
  } else {
    clipUsd = hardCap >= cfg.clipMinUsd ? hardCap : 0;
  }
  if (fixedClipUsd === undefined && clipUsd < cfg.clipMinUsd) clipUsd = 0;

  const evalClip = clipUsd > 0 ? clipUsd : cfg.clipMinUsd;
  const xyzPx = effectiveLegPrice(xyzBboPx, xyzBuy ? tick.aAsk1k : tick.aBid1k, xyzBboSz, evalClip, xyzBuy);
  const ioPx = effectiveLegPrice(ioBboPx, ioBuy ? tick.bAsk1k : tick.bBid1k, ioBboSz, evalClip, ioBuy);
  const execSpreadBp = xyzBuy ? (ioPx / xyzPx - 1) * 10_000 : (xyzPx / ioPx - 1) * 10_000;
  const walkXyzBp = Math.abs(xyzPx - xyzBboPx) / xyzBboPx * 10_000;
  const walkIoBp = Math.abs(ioPx - ioBboPx) / ioBboPx * 10_000;
  const xyzLimitPx = xyzBuy ? xyzPx * (1 + limitCushionBp / 10_000) : xyzPx * (1 - limitCushionBp / 10_000);
  const ioLimitPx = ioBuy ? ioPx * (1 + limitCushionBp / 10_000) : ioPx * (1 - limitCushionBp / 10_000);
  const mA = (tick.aBid0 + tick.aAsk0) / 2;
  const mB = (tick.bBid0 + tick.bAsk0) / 2;
  const ioSlip1kBp = ioBuy ? (tick.bAsk1k - tick.bAsk0) / mB * 10_000 : (tick.bBid0 - tick.bBid1k) / mB * 10_000;
  const xyzSlip1kBp = xyzBuy ? (tick.aAsk1k - tick.aAsk0) / mA * 10_000 : (tick.aBid0 - tick.aBid1k) / mA * 10_000;
  return {
    xyzBuy, ioBuy, clipUsd, ioBboUsd, xyzBboUsd, ioSlip1kBp, xyzSlip1kBp,
    xyzBboPx, ioBboPx, xyzPx, ioPx, execSpreadBp,
    walkBp: walkXyzBp + walkIoBp, xyzLimitPx, ioLimitPx,
  };
}

export interface CarryV2EvalContext {
  layers: readonly CarryV2Layer[];
  equityUsd?: number;
  portfolioLockedUsd?: number;
  allowOpen?: boolean;
  liqDistPct?: number | null;
  isIsolated?: boolean;
}

export interface CarryV2EstimatorPersisted {
  algoVersion?: CarryAlgoVersion;
  fairBasisBp: number | null;
  madBasisBp: number;
  samples: number;
  firstAt: number | null;
  lastAt: number | null;
  lastFillAAt: number;
  lastFillBAt: number;
  cbUntil: number | null;
  cbStage: number;
  // carry-v3.5 连续时间无偏分母与冷却状态（可选，保持新旧 state.json 双向兼容）
  fairDen?: number;
  madDen?: number;
  baNum?: number;
  baDen?: number;
  lastActionAt?: number;
  stopCooldownUntil?: number;
  stopCooldownSide?: CarryV2Side | null;
  recentFillSlips?: number[];
}

type CompactEstimatorTuple = [
  number | null, number, number, number | null, number | null, number, number, number | null, number,
  number, number, number, number, number,
];
type CompactLayerTuple = [
  number, 0 | 1, number, number, number, number, number, number, number, number,
];

const finiteIn = (v: unknown, lo: number, hi: number): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
const safeIntIn = (v: unknown, lo: number, hi: number): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= lo && v <= hi;

function encodeEstimatorTuple(e: CarryV2EstimatorPersisted): CompactEstimatorTuple {
  return [
    e.fairBasisBp === null ? null : round4(e.fairBasisBp),
    round4(e.madBasisBp),
    e.samples,
    e.firstAt,
    e.lastAt,
    e.lastFillAAt,
    e.lastFillBAt,
    e.cbUntil,
    e.cbStage,
    round6(e.fairDen ?? 0),
    round6(e.madDen ?? 0),
    round6(e.baNum ?? 0),
    round6(e.baDen ?? 0),
    e.lastActionAt ?? 0,
  ];
}

function parseEstimatorState(raw: unknown): CarryV2EstimatorPersisted | null {
  let algoVersion: unknown;
  let fairBasisBp: unknown, madBasisBp: unknown, samples: unknown, firstAt: unknown, lastAt: unknown;
  let lastFillAAt: unknown, lastFillBAt: unknown, cbUntil: unknown, cbStage: unknown;
  let fairDen: unknown, madDen: unknown, baNum: unknown, baDen: unknown, lastActionAt: unknown;
  let stopCooldownUntil: unknown, stopCooldownSide: unknown, recentFillSlips: unknown;
  if (Array.isArray(raw)) {
    if (raw.length === 14) {
      [
        fairBasisBp, madBasisBp, samples, firstAt, lastAt, lastFillAAt, lastFillBAt, cbUntil, cbStage,
        fairDen, madDen, baNum, baDen, lastActionAt,
      ] = raw;
      algoVersion = CARRY_ALGO_VERSION;
    } else if (raw.length === 9) {
      [fairBasisBp, madBasisBp, samples, firstAt, lastAt, lastFillAAt, lastFillBAt, cbUntil, cbStage] = raw;
    } else {
      return null;
    }
  } else if (raw && typeof raw === 'object') {
    const o = raw as Record<string, unknown>;
    ({
      algoVersion, fairBasisBp, madBasisBp, samples, firstAt, lastAt, lastFillAAt, lastFillBAt, cbUntil, cbStage,
      fairDen, madDen, baNum, baDen, lastActionAt, stopCooldownUntil, stopCooldownSide, recentFillSlips,
    } = o);
  } else {
    return null;
  }
  if (algoVersion !== undefined && algoVersion !== CARRY_ALGO_VERSION) return null;
  if (fairBasisBp !== null && !finiteIn(fairBasisBp, -1000, 1000)) return null;
  if (!finiteIn(madBasisBp, 0, 1000)) return null;
  if (!safeIntIn(samples, 0, 1e12)) return null;
  if (firstAt !== null && !(typeof firstAt === 'number' && timestamp(firstAt))) return null;
  if (lastAt !== null && !(typeof lastAt === 'number' && timestamp(lastAt))) return null;
  if (samples === 0) {
    if (fairBasisBp !== null || firstAt !== null || lastAt !== null) return null;
  } else {
    if (fairBasisBp === null || firstAt === null || lastAt === null || lastAt < firstAt) return null;
  }
  if (typeof lastFillAAt !== 'number' || !timestamp(lastFillAAt)) return null;
  if (typeof lastFillBAt !== 'number' || !timestamp(lastFillBAt)) return null;
  if (cbUntil !== null && !(typeof cbUntil === 'number' && timestamp(cbUntil))) return null;
  if (!safeIntIn(cbStage, 0, 10)) return null;
  if (fairDen !== undefined && !finiteIn(fairDen, 0, 1e6)) return null;
  if (madDen !== undefined && !finiteIn(madDen, 0, 1e6)) return null;
  if (baNum !== undefined && !finiteIn(baNum, 0, 1e9)) return null;
  if (baDen !== undefined && !finiteIn(baDen, 0, 1e6)) return null;
  if (lastActionAt !== undefined && !(typeof lastActionAt === 'number' && timestamp(lastActionAt))) return null;
  if (stopCooldownUntil !== undefined && !(typeof stopCooldownUntil === 'number' && timestamp(stopCooldownUntil))) return null;
  if (stopCooldownSide !== undefined && stopCooldownSide !== null && stopCooldownSide !== 'buyXyz' && stopCooldownSide !== 'sellXyz') {
    return null;
  }
  if (recentFillSlips !== undefined) {
    if (!Array.isArray(recentFillSlips) || recentFillSlips.length > 16
      || !recentFillSlips.every(v => finiteIn(v, -1000, 1000))) {
      return null;
    }
  }
  return {
    ...(algoVersion !== undefined ? { algoVersion } : {}),
    fairBasisBp, madBasisBp, samples, firstAt, lastAt, lastFillAAt, lastFillBAt, cbUntil, cbStage,
    ...(fairDen !== undefined ? { fairDen } : {}),
    ...(madDen !== undefined ? { madDen } : {}),
    ...(baNum !== undefined ? { baNum } : {}),
    ...(baDen !== undefined ? { baDen } : {}),
    ...(lastActionAt !== undefined ? { lastActionAt } : {}),
    ...(stopCooldownUntil !== undefined ? { stopCooldownUntil } : {}),
    ...(stopCooldownSide !== undefined ? { stopCooldownSide } : {}),
    ...(recentFillSlips !== undefined ? { recentFillSlips: [...recentFillSlips] } : {}),
  };
}

function encodeLayerTuple(l: CarryV2Layer): CompactLayerTuple {
  return [
    l.id, l.side === 'sellXyz' ? 1 : 0, l.entryAt,
    round6(l.qty), round4(l.clipUsd), round6(l.xyzEntryPx), round6(l.ioEntryPx),
    round4(l.execOpenBp), round6(l.accruedFundingUsd), l.lastFundingHour,
  ];
}

function parseLayer(raw: unknown): CarryV2Layer | null {
  let id: unknown, side: unknown, entryAt: unknown, qty: unknown, clipUsd: unknown;
  let xyzEntryPx: unknown, ioEntryPx: unknown, execOpenBp: unknown, accruedFundingUsd: unknown, lastFundingHour: unknown;
  if (Array.isArray(raw)) {
    if (raw.length !== 10) return null;
    [id, side, entryAt, qty, clipUsd, xyzEntryPx, ioEntryPx, execOpenBp, accruedFundingUsd, lastFundingHour] = raw;
    if (side === 0) side = 'buyXyz';
    else if (side === 1) side = 'sellXyz';
    else return null;
  } else if (raw && typeof raw === 'object') {
    const o = raw as Record<string, unknown>;
    ({ id, side, entryAt, qty, clipUsd, xyzEntryPx, ioEntryPx, execOpenBp, accruedFundingUsd, lastFundingHour } = o);
  } else {
    return null;
  }
  if (!safeIntIn(id, 1, 1e12)) return null;
  if (side !== 'buyXyz' && side !== 'sellXyz') return null;
  if (typeof entryAt !== 'number' || !timestamp(entryAt) || entryAt <= 0) return null;
  if (!finiteIn(qty, 1e-12, 1e9)) return null;
  if (!finiteIn(clipUsd, 1e-6, 1e7)) return null;
  if (!finiteIn(xyzEntryPx, 1e-12, 1e7)) return null;
  if (!finiteIn(ioEntryPx, 1e-12, 1e7)) return null;
  if (!finiteIn(execOpenBp, -10_000, 10_000)) return null;
  if (!finiteIn(accruedFundingUsd, -1e7, 1e7)) return null;
  if (typeof lastFundingHour !== 'number' || !timestamp(lastFundingHour) || lastFundingHour <= 0 || lastFundingHour % HOUR !== 0) {
    return null;
  }
  return { id, side, entryAt, qty, clipUsd, xyzEntryPx, ioEntryPx, execOpenBp, accruedFundingUsd, lastFundingHour };
}

export function createCarryV2Estimator(
  symbol: string,
  override?: Partial<CarryV2Config>,
  settledRatesMap?: ReadonlyMap<number, FundingPoint>,
) {
  const cfg = carryV2Config(override);
  const costs = carryV2Costs(cfg.feeBps, cfg.ioRebateRatio);
  const hlMs = Math.max(60_000, cfg.ewmaHalfLifeMin * 60_000);

  // 连续时间无偏因果估计器（对 250ms / 1000ms 采样率严格不变）
  let fairNum = 0, fairDen = 0;
  let madNum = 0, madDen = 0;
  let baNum = 0, baDen = 0;
  let samples = 0;
  let firstAt: number | null = null;
  let lastAt: number | null = null;
  let lastBasisBp: number | null = null;
  let lastBaRtBp: number | null = null;
  let lastCarryBuyBph = 0;
  let prevAAt = 0;
  let prevBAt = 0;

  let confirmKind: 'open' | 'close' | 'stop' | null = null;
  let confirmSide: CarryV2Side | null = null;
  let confirmCount = 0;
  let confirmSinceAt: number | null = null;
  let confirmLastAt: number | null = null;
  let confirmStartMid: number | null = null;

  let lastFillAAt = 0;
  let lastFillBAt = 0;
  let lastActionAt = 0;
  let rejectTimes: number[] = [];
  let recentFillSlips: number[] = [];
  let cbUntil: number | null = null;
  let cbStage = 0;
  let stopCooldownUntil = 0;
  let stopCooldownSide: CarryV2Side | null = null;

  function clearConfirm() {
    confirmKind = null;
    confirmSide = null;
    confirmCount = 0;
    confirmSinceAt = null;
    confirmLastAt = null;
    confirmStartMid = null;
  }

  function reset(full: boolean) {
    clearConfirm();
    if (full) {
      fairNum = fairDen = 0;
      madNum = madDen = 0;
      baNum = baDen = 0;
      samples = 0;
      firstAt = null;
      lastAt = null;
      lastBasisBp = null;
      lastBaRtBp = null;
      prevAAt = 0;
      prevBAt = 0;
    }
  }

  const fairBasis = () => (fairDen > 0 ? fairNum / fairDen : null);
  const madBasis = () => (madDen > 0 ? madNum / madDen : 0);
  const ewmaBaRt = () => (baDen > 0 ? baNum / baDen : null);
  const sigmaBp = () => Math.max(cfg.minSigmaBp, madDen > 0 ? 1.4826 * (madNum / madDen) : 1.0);
  const isWarmed = (nowMs: number) =>
    fairDen > 0 && firstAt !== null && samples >= cfg.warmupSamples && nowMs - firstAt >= cfg.warmupMs;

  function updateBasis(tick: LiveBookTick, m: CarryV2BookMetrics) {
    const t = tick.observedAt;
    if (lastAt !== null && t < lastAt) return;
    if (lastAt !== null && t - lastAt > cfg.resetGapMs) reset(true);
    const advanced = samples === 0 || tick.aAt > prevAAt || tick.bAt > prevBAt;
    if (!advanced) return;

    // 严格同步时，首个错时帧也不能给 EWMA 播种或提前启动预热时钟。
    if (samples === 0 && cfg.syncSkewMs === 0 && m.skewMs !== 0) return;
    const dt = lastAt !== null ? Math.max(0, t - lastAt) : 0;
    if (m.skewMs <= cfg.syncSkewMs || fairDen === 0) {
      const dtEff = samples === 0 ? 1_000 : clamp(dt, 250, 60_000);
      const dec = dt > 0 ? Math.pow(2, -dt / hlMs) : 1;
      const w = 1 - Math.pow(2, -dtEff / hlMs);
      const priorFair = fairBasis();
      if (priorFair !== null) {
        madNum = madNum * dec + w * Math.abs(m.basisBp - priorFair);
        madDen = madDen * dec + w;
      }
      fairNum = fairNum * dec + w * m.basisBp;
      fairDen = fairDen * dec + w;
      baNum = baNum * dec + w * m.baRt;
      baDen = baDen * dec + w;
      if (firstAt === null) firstAt = t;
      samples++;
    }
    lastAt = t;
    lastBasisBp = m.basisBp;
    lastBaRtBp = m.baRt;
    prevAAt = Math.max(prevAAt, tick.aAt);
    prevBAt = Math.max(prevBAt, tick.bAt);
  }

  function liveCarryBuyBphOf(ctx: PairContext | null): number | null {
    if (!ctx || ctx.aFund === null || ctx.bFund === null || !Number.isFinite(ctx.aFund) || !Number.isFinite(ctx.bFund)) {
      return null;
    }
    return (ctx.bFund - ctx.aFund) * 10_000;
  }

  function causalCarry(tick: LiveBookTick, side: CarryV2Side) {
    const t = tick.observedAt;
    const mod = ((t % HOUR) + HOUR) % HOUR;
    const minsToSettle = (HOUR - mod) / 60_000;
    const sign = side === 'buyXyz' ? 1 : -1;
    const liveBuyBph = liveCarryBuyBphOf(tick.context);
    const liveBph = liveBuyBph !== null ? sign * liveBuyBph : null;

    let persistMinBph = 0;
    if (settledRatesMap && cfg.carryPersistHours > 0) {
      const lastSettled = Math.floor(t / HOUR) * HOUR;
      const vals: number[] = [];
      for (let k = 0; k < cfg.carryPersistHours; k++) {
        const pt = settledRatesMap.get(lastSettled - k * HOUR);
        if (!pt) break;
        vals.push(sign * (pt.bRate - pt.aRate) * 10_000);
      }
      if (vals.length === cfg.carryPersistHours) {
        const minV = Math.min(...vals);
        const maxV = Math.max(...vals);
        if (minV >= cfg.carryPersistMinBph) persistMinBph = minV;
        else if (maxV <= -cfg.carryPersistMinBph) persistMinBph = maxV;
      }
    }

    const effCarryBph = liveBph ?? persistMinBph;
    let creditBp = 0;
    if (cfg.fundingCushionEnabled && cfg.causalCarryCredit) {
      const wSettle = clamp((35 - minsToSettle) / 20, 0, 1);
      const settleBp = liveBph !== null ? clamp(wSettle * liveBph, -cfg.carryMaxCreditBp, cfg.carryMaxCreditBp) : 0;
      const persistBp = persistMinBph !== 0 ? clamp(persistMinBph * cfg.carryPersistMult, -cfg.carryMaxCreditBp, cfg.carryMaxCreditBp) : 0;
      if (liveBph !== null) {
        if (settleBp >= 0 && persistBp >= 0) creditBp = Math.max(settleBp, persistBp);
        else if (settleBp <= 0 && persistBp <= 0) creditBp = Math.min(settleBp, persistBp);
        else creditBp = settleBp;
      } else {
        creditBp = persistBp;
      }
    }

    const negReliefBp = cfg.fundingCushionEnabled
      && minsToSettle <= cfg.negFundingGuardMin
      && effCarryBph <= -cfg.negFundingMinBph
      ? clamp(Math.abs(effCarryBph), 0, cfg.negFundingReliefMaxBp)
      : 0;
    return { creditBp, effCarryBph, minsToSettle, negReliefBp };
  }

  // #39 强制 advanced 帧推进语义：重复同源时间帧不递增 confirmCount、不误触确认、也不破坏在途计数。
  function checkConfirm(
    kind: 'open' | 'close' | 'stop',
    side: CarryV2Side,
    t: number,
    midPx: number,
    reqFrames: number,
    reqMs: number,
    advanced: boolean,
  ) {
    if (confirmKind === kind && confirmSide === side && confirmLastAt !== null && t - confirmLastAt <= cfg.maxConfirmGapMs) {
      if (!advanced) {
        return { ok: false, count: confirmCount, elapsedMs: confirmSinceAt !== null ? t - confirmSinceAt : 0, midMoveReset: false };
      }
      if (kind === 'open' && confirmStartMid !== null && Math.abs(midPx - confirmStartMid) / confirmStartMid * 10_000 > cfg.maxConfirmMidMoveBp) {
        confirmCount = 1;
        confirmSinceAt = t;
        confirmLastAt = t;
        confirmStartMid = midPx;
        return { ok: false, count: 1, elapsedMs: 0, midMoveReset: true };
      }
      confirmCount++;
      confirmLastAt = t;
    } else {
      if (!advanced) {
        return { ok: false, count: confirmCount, elapsedMs: confirmSinceAt !== null ? t - confirmSinceAt : 0, midMoveReset: false };
      }
      confirmKind = kind;
      confirmSide = side;
      confirmCount = 1;
      confirmSinceAt = t;
      confirmLastAt = t;
      confirmStartMid = midPx;
    }
    const elapsedMs = confirmSinceAt !== null ? t - confirmSinceAt : 0;
    return { ok: confirmCount >= reqFrames && elapsedMs >= reqMs, count: confirmCount, elapsedMs, midMoveReset: false };
  }

  function hold(
    reason: CarryV2Decision['reason'] & CarryV2GateDetail,
    extra: Partial<CarryV2Decision> = {},
  ): CarryV2Decision {
    return {
      action: 'hold', reason, gateDetail: reason, wouldPassEdge: false, urgent: false, side: null, layerIndex: 0, clipUsd: 0,
      xyzRefPx: null, ioRefPx: null, xyzLimitPx: null, ioLimitPx: null, limitCushionBp: 0,
      basisBp: lastBasisBp, fairBasisBp: fairBasis(), sigmaBp: sigmaBp(), devBp: null,
      thresholdBp: null, execOpenBp: null, execCloseBp: null, edgeNetBp: null,
      carryBph: 0, carryCreditBp: 0, minsToSettle: 60, settleCushionBp: 0,
      imminentFundingBp: 0, holdingForFunding: false,
      baRtBp: lastBaRtBp, walkBp: null, ioSlip1kBp: null,
      confirmCount, confirmElapsedMs: 0,
      ...extra,
    };
  }

  function wouldAnySidePassEdge(
    tick: LiveBookTick,
    m: CarryV2BookMetrics,
    fair: number | null,
    sig: number,
    normalBa: number,
    layers: readonly CarryV2Layer[],
    t: number,
    equityUsd: number,
    maxClipByMargin?: number,
  ): boolean {
    if (fair === null || !isWarmed(t) || Math.abs(m.basisBp - fair) < 1.0) return false;
    const count = layers.length;
    const sides: CarryV2Side[] = count > 0 ? [layers[0].side] : ['buyXyz', 'sellXyz'];
    const exitHalfBa = cfg.baRtWeight * 0.5 * Math.min(m.baRt, normalBa);
    const clipCap = equityUsd > 0 && maxClipByMargin !== undefined && maxClipByMargin > 0 ? maxClipByMargin : undefined;
    for (const sd of sides) {
      const d = sd === 'buyXyz' ? 1 : -1;
      if (d * (m.basisBp - fair) < 1.0) continue;
      const cc = causalCarry(tick, sd);
      const pxE = effectiveClipAndPrices(tick, sd, true, cfg, cfg.minLimitCushionBp, undefined, clipCap);
      const edNow = pxE.execSpreadBp - d * fair;
      const reqEdge = Math.max(
        1.0,
        Math.max(exitHalfBa + cfg.openBaseEdgeBp, cfg.openSigmaMult * sig) + count * cfg.openLayerStepBp - cc.creditBp,
      );
      if (edNow >= reqEdge) return true;
    }
    return false;
  }

  function evaluateOnly(tick: LiveBookTick, ctxState: CarryV2EvalContext, mutateConfirm: boolean): CarryV2Decision {
    const m = carryV2BookMetrics(tick);
    if (!m) {
      if (mutateConfirm) clearConfirm();
      return hold('invalid');
    }
    const t = tick.observedAt;
    if (lastAt !== null && t - lastAt > cfg.resetGapMs && mutateConfirm) reset(true);
    const advanced = samples === 0 || tick.aAt > prevAAt || tick.bAt > prevBAt;

    const fair = fairBasis();
    const normalBa = ewmaBaRt() ?? m.baRt;
    const sig = sigmaBp();
    const liveBuy = liveCarryBuyBphOf(tick.context);
    if (liveBuy !== null) lastCarryBuyBph = liveBuy;
    else if (tick.context) lastCarryBuyBph = 0;

    const layers = ctxState.layers;
    const count = layers.length;
    const baseSide: CarryV2Side = count > 0 ? layers[0].side : 'buyXyz';
    const baseCarry = causalCarry(tick, baseSide);
    const baseHoldExtra: Partial<CarryV2Decision> = {
      basisBp: m.basisBp, fairBasisBp: fair, sigmaBp: sig, baRtBp: m.baRt,
      carryBph: baseCarry.effCarryBph, carryCreditBp: baseCarry.creditBp,
      minsToSettle: baseCarry.minsToSettle, settleCushionBp: baseCarry.creditBp,
    };

    // 1. 逐仓强平距离紧急减仓（最高优先级，绕过 syncSkewMs 与 minActionIntervalMs）
    const isolated = ctxState.isIsolated ?? Boolean(tick.context?.aIsolated || tick.context?.bIsolated);
    if (isolated && count > 0 && ctxState.liqDistPct != null && Number.isFinite(ctxState.liqDistPct) && ctxState.liqDistPct < cfg.liqReducePct) {
      const top = layers[count - 1];
      const urgentCushion = carryV2DynamicLimitBps(m.baRt, cfg, true);
      const pxU = effectiveClipAndPrices(tick, top.side, false, cfg, urgentCushion, top.clipUsd);
      const cc = causalCarry(tick, top.side);
      if (mutateConfirm) { clearConfirm(); lastActionAt = t; }
      return {
        action: 'close', reason: 'liqguard', gateDetail: 'liqguard', wouldPassEdge: false, urgent: true, side: top.side, layerIndex: count - 1, clipUsd: pxU.clipUsd,
        xyzRefPx: pxU.xyzBboPx, ioRefPx: pxU.ioBboPx, xyzLimitPx: pxU.xyzLimitPx, ioLimitPx: pxU.ioLimitPx,
        limitCushionBp: urgentCushion,
        basisBp: m.basisBp, fairBasisBp: fair, sigmaBp: sig, devBp: null, thresholdBp: null,
        execOpenBp: top.execOpenBp, execCloseBp: pxU.execSpreadBp, edgeNetBp: null,
        carryBph: cc.effCarryBph, carryCreditBp: cc.creditBp,
        minsToSettle: cc.minsToSettle, settleCushionBp: cc.creditBp,
        imminentFundingBp: 0, holdingForFunding: false,
        baRtBp: m.baRt, walkBp: pxU.walkBp, ioSlip1kBp: pxU.ioSlip1kBp,
        confirmCount: 0, confirmElapsedMs: 0,
      };
    }

    // 2. 成交后新帧等待与动作最小间隔节流
    if (tick.aAt <= lastFillAAt || tick.bAt <= lastFillBAt) {
      return hold('refresh_wait', baseHoldExtra);
    }
    if (lastActionAt > 0 && t - lastActionAt < cfg.minActionIntervalMs) {
      return hold('action_interval', baseHoldExtra);
    }

    // 3. 紧急 MTM 硬止损 / 库存老化退场（不受 syncSkewMs 限制，确保风险及时出清）
    if (count > 0) {
      const top = layers[count - 1];
      const side = top.side;
      const ageH = Math.max(0, (t - top.entryAt) / HOUR);
      const cc = causalCarry(tick, side);
      const isPosCarry = cc.effCarryBph >= 0.15;
      const maxHold = isPosCarry ? cfg.maxHoldPosHours : cfg.maxHoldNegHours;
      const urgentCushion = carryV2DynamicLimitBps(m.baRt, cfg, true);
      const pxU = effectiveClipAndPrices(tick, side, false, cfg, urgentCushion, top.clipUsd);
      const mtmGrossUsd = side === 'buyXyz'
        ? top.qty * ((pxU.xyzPx - top.xyzEntryPx) + (top.ioEntryPx - pxU.ioPx))
        : top.qty * ((top.xyzEntryPx - pxU.xyzPx) + (pxU.ioPx - top.ioEntryPx));
      const openFeeUsd = top.qty * (top.xyzEntryPx + top.ioEntryPx) * cfg.feeBps / 10_000;
      const mtmBp = top.clipUsd > 0 ? ((mtmGrossUsd + top.accruedFundingUsd - openFeeUsd) / top.clipUsd) * 10_000 : 0;

      const hitStop = ageH >= cfg.stopMinAgeHours && mtmBp <= -cfg.stopLossMtmBp && m.baRt <= 1.6 * normalBa;
      const hitAge = ageH >= maxHold && m.baRt <= 1.8 * normalBa;
      if (hitStop || hitAge) {
        const reqF = hitStop ? 3 : 2;
        const reqMs = hitStop ? 2_000 : 250;
        const conf = mutateConfirm
          ? checkConfirm('stop', side, t, m.m, reqF, reqMs, advanced)
          : { ok: false, count: confirmCount, elapsedMs: 0 };
        if (conf.ok) {
          if (mutateConfirm) {
            if (hitStop) {
              stopCooldownUntil = t + cfg.stopCooldownMs;
              stopCooldownSide = side;
            }
            clearConfirm();
            lastActionAt = t;
          }
          return {
            action: 'close', reason: hitStop ? 'mtm_stop' : 'time_stop', gateDetail: hitStop ? 'mtm_stop' : 'time_stop', wouldPassEdge: false, urgent: true,
            side, layerIndex: count - 1, clipUsd: top.clipUsd,
            xyzRefPx: pxU.xyzBboPx, ioRefPx: pxU.ioBboPx, xyzLimitPx: pxU.xyzLimitPx, ioLimitPx: pxU.ioLimitPx,
            limitCushionBp: urgentCushion,
            basisBp: m.basisBp, fairBasisBp: fair, sigmaBp: sig,
            devBp: fair !== null ? (side === 'buyXyz' ? 1 : -1) * (m.basisBp - fair) : null,
            thresholdBp: hitStop ? -cfg.stopLossMtmBp : 0,
            execOpenBp: top.execOpenBp, execCloseBp: pxU.execSpreadBp, edgeNetBp: mtmBp,
            carryBph: cc.effCarryBph, carryCreditBp: cc.creditBp,
            minsToSettle: cc.minsToSettle, settleCushionBp: cc.creditBp,
            imminentFundingBp: 0, holdingForFunding: false,
            baRtBp: m.baRt, walkBp: pxU.walkBp, ioSlip1kBp: pxU.ioSlip1kBp,
            confirmCount: conf.count, confirmElapsedMs: conf.elapsedMs,
          };
        }
        return hold(hitStop ? 'confirming_stop' : 'confirming_time_stop', {
          ...baseHoldExtra, side, layerIndex: count - 1,
          thresholdBp: hitStop ? -cfg.stopLossMtmBp : 0,
          execOpenBp: top.execOpenBp, execCloseBp: pxU.execSpreadBp, edgeNetBp: mtmBp,
          carryBph: cc.effCarryBph, minsToSettle: cc.minsToSettle,
          confirmCount: conf.count, confirmElapsedMs: conf.elapsedMs,
        });
      }
    }

    // 4. 常规决策严格在双腿同步帧评估（异步帧跳过但不清零确认计数）
    if (m.skewMs > cfg.syncSkewMs) {
      const equityForDiag = ctxState.equityUsd ?? cfg.equityUsd;
      return hold('skew_skip', {
        ...baseHoldExtra,
        wouldPassEdge: wouldAnySidePassEdge(tick, m, fair, sig, normalBa, layers, t, equityForDiag),
      });
    }

    // 5. 常规 LIFO 止盈（毛利+已结资费目标，含负套息临近整点让利；废除 holding_for_funding）
    if (count > 0) {
      const top = layers[count - 1];
      const side = top.side;
      const ageH = Math.max(0, (t - top.entryAt) / HOUR);
      const cc = causalCarry(tick, side);
      const isPosCarry = cc.effCarryBph >= 0.15;
      const decay = isPosCarry ? cfg.decayPosBph : cfg.decayNegBph;
      const floorGross = isPosCarry ? cfg.closeGrossFloorPosBp : cfg.closeGrossFloorNegBp;
      const fundBp = top.clipUsd > 0 ? (top.accruedFundingUsd / top.clipUsd) * 10_000 : 0;
      const tgtGross = Math.max(
        floorGross,
        cfg.closeGrossTargetBp - cfg.closeLayerStepBp * (count - 1) - decay * ageH - cc.negReliefBp,
      );

      const closeCushion = carryV2DynamicLimitBps(m.baRt, cfg, false);
      const pxC = effectiveClipAndPrices(tick, side, false, cfg, closeCushion, top.clipUsd);
      const grossNowBp = side === 'buyXyz'
        ? ((pxC.xyzPx - top.xyzEntryPx) + (top.ioEntryPx - pxC.ioPx)) / top.xyzEntryPx * 10_000
        : ((top.xyzEntryPx - pxC.xyzPx) + (pxC.ioPx - top.ioEntryPx)) / top.ioEntryPx * 10_000;

      if (grossNowBp + fundBp >= tgtGross && m.baRt <= cfg.maxSpreadSpikeMult * normalBa) {
        const reqF = cfg.closeConfirmFrames;
        const reqMs = cfg.closeMinConfirmMs;
        const conf = reqF <= 1 && reqMs <= 0
          ? { ok: true, count: 1, elapsedMs: 0 }
          : (mutateConfirm
              ? checkConfirm('close', side, t, m.m, reqF, reqMs, advanced)
              : { ok: false, count: confirmCount, elapsedMs: 0 });
        if (conf.ok) {
          if (mutateConfirm) { clearConfirm(); lastActionAt = t; }
          return {
            action: 'close', reason: 'close_confirmed', gateDetail: 'close_confirmed', wouldPassEdge: false, urgent: false,
            side, layerIndex: count - 1, clipUsd: top.clipUsd,
            xyzRefPx: pxC.xyzBboPx, ioRefPx: pxC.ioBboPx, xyzLimitPx: pxC.xyzLimitPx, ioLimitPx: pxC.ioLimitPx,
            limitCushionBp: closeCushion,
            basisBp: m.basisBp, fairBasisBp: fair, sigmaBp: sig,
            devBp: fair !== null ? (side === 'buyXyz' ? 1 : -1) * (m.basisBp - fair) : null,
            thresholdBp: tgtGross, execOpenBp: top.execOpenBp, execCloseBp: pxC.execSpreadBp,
            edgeNetBp: grossNowBp + fundBp - costs.rtNetBp,
            carryBph: cc.effCarryBph, carryCreditBp: cc.creditBp,
            minsToSettle: cc.minsToSettle, settleCushionBp: cc.creditBp,
            imminentFundingBp: 0, holdingForFunding: false,
            baRtBp: m.baRt, walkBp: pxC.walkBp, ioSlip1kBp: pxC.ioSlip1kBp,
            confirmCount: conf.count, confirmElapsedMs: conf.elapsedMs,
          };
        }
        return hold('confirming_close', {
          ...baseHoldExtra, side, layerIndex: count - 1, thresholdBp: tgtGross,
          execOpenBp: top.execOpenBp, execCloseBp: pxC.execSpreadBp,
          edgeNetBp: grossNowBp + fundBp - costs.rtNetBp,
          carryBph: cc.effCarryBph, minsToSettle: cc.minsToSettle,
          confirmCount: conf.count, confirmElapsedMs: conf.elapsedMs,
        });
      }
    }

    // 6. 开仓 / 加仓检查
    const equityUsd = ctxState.equityUsd ?? cfg.equityUsd;
    if (!isWarmed(t) || fair === null) {
      if (mutateConfirm) clearConfirm();
      return hold('warming', baseHoldExtra);
    }
    if (ctxState.allowOpen === false) {
      if (mutateConfirm) clearConfirm();
      return hold('cooldown', {
        ...baseHoldExtra,
        wouldPassEdge: wouldAnySidePassEdge(tick, m, fair, sig, normalBa, layers, t, equityUsd),
      });
    }
    if (cbUntil !== null && t < cbUntil) {
      if (mutateConfirm) clearConfirm();
      return hold('circuit', {
        ...baseHoldExtra,
        wouldPassEdge: wouldAnySidePassEdge(tick, m, fair, sig, normalBa, layers, t, equityUsd),
      });
    }
    if (isolated && ctxState.liqDistPct != null && Number.isFinite(ctxState.liqDistPct) && ctxState.liqDistPct < cfg.liqGuardPct) {
      if (mutateConfirm) clearConfirm();
      return hold('liqguard', {
        ...baseHoldExtra,
        wouldPassEdge: wouldAnySidePassEdge(tick, m, fair, sig, normalBa, layers, t, equityUsd),
      });
    }
    if (count >= cfg.maxLayers) {
      if (mutateConfirm) clearConfirm();
      return hold('max_layers', {
        ...baseHoldExtra, side: layers[0].side, layerIndex: count,
        wouldPassEdge: wouldAnySidePassEdge(tick, m, fair, sig, normalBa, layers, t, equityUsd),
      });
    }

    // 纯因果微结构准入（无硬编码标的黑名单）
    if (cfg.maxBaBOpenBp > 0 && m.baB > cfg.maxBaBOpenBp) {
      if (mutateConfirm) clearConfirm();
      return hold('baB_guard', {
        ...baseHoldExtra,
        wouldPassEdge: wouldAnySidePassEdge(tick, m, fair, sig, normalBa, layers, t, equityUsd),
      });
    }
    if (cfg.maxBaRtOpenBp > 0 && m.baRt > cfg.maxBaRtOpenBp) {
      if (mutateConfirm) clearConfirm();
      return hold('baRt_guard', {
        ...baseHoldExtra,
        wouldPassEdge: wouldAnySidePassEdge(tick, m, fair, sig, normalBa, layers, t, equityUsd),
      });
    }
    if (m.baRt > cfg.maxSpreadSpikeMult * normalBa) {
      if (mutateConfirm) clearConfirm();
      return hold('spread_spike', {
        ...baseHoldExtra,
        wouldPassEdge: wouldAnySidePassEdge(tick, m, fair, sig, normalBa, layers, t, equityUsd),
      });
    }

    // 2× 跨所单标 + 组合保证金预算
    const marginMult = Math.max(1, cfg.crossVenueMarginMult);
    const symLocked = layers.reduce((sum, l) => sum + l.clipUsd * marginMult, 0);
    const portLocked = ctxState.portfolioLockedUsd ?? symLocked;
    const portAvail = cfg.maxPortfolioMarginShare * equityUsd - portLocked;
    const symAvail = cfg.maxSymbolMarginShare * equityUsd - symLocked;
    const maxClipByMargin = Math.min(portAvail, symAvail) / marginMult;
    if (equityUsd > 0 && maxClipByMargin < cfg.clipMinUsd) {
      if (mutateConfirm) clearConfirm();
      return hold('margin_cap', {
        ...baseHoldExtra, layerIndex: count,
        wouldPassEdge: wouldAnySidePassEdge(tick, m, fair, sig, normalBa, layers, t, equityUsd),
      });
    }

    const allowedSides: CarryV2Side[] = count > 0 ? [layers[0].side] : ['buyXyz', 'sellXyz'];
    const exitHalfBa = cfg.baRtWeight * 0.5 * Math.min(m.baRt, normalBa);
    const openCushion = carryV2DynamicLimitBps(m.baRt, cfg, false);

    let best: {
      side: CarryV2Side; clipUsd: number; score: number;
      reqEdge: number; devBp: number; execSpreadBp: number; walkBp: number; ioSlip1kBp: number;
      cc: ReturnType<typeof causalCarry>;
    } | null = null;
    let diagSide: CarryV2Side = allowedSides[0];
    let diagReqEdge = Math.max(1.0, Math.max(exitHalfBa + cfg.openBaseEdgeBp, cfg.openSigmaMult * sig) + count * cfg.openLayerStepBp);
    let diagGate: CarryV2GateDetail = 'below_threshold';
    let diagWouldPass = false;
    let bestBlockedDev = -Infinity;

    for (const sd of allowedSides) {
      const d = sd === 'buyXyz' ? 1 : -1;
      const devBp = d * (m.basisBp - fair);
      const cc = causalCarry(tick, sd);
      const reqEdge = Math.max(
        1.0,
        Math.max(exitHalfBa + cfg.openBaseEdgeBp, cfg.openSigmaMult * sig) + count * cfg.openLayerStepBp - cc.creditBp,
      );

      let earlyBlock: CarryV2GateDetail | null = null;
      if (t < stopCooldownUntil && stopCooldownSide === sd) earlyBlock = 'stop_cooldown';
      else if (cfg.fundingCushionEnabled && cfg.preHourNoOpenMin > 0 && cc.minsToSettle <= cfg.preHourNoOpenMin && cc.effCarryBph < 1.0) {
        earlyBlock = 'pre_hour_no_open';
      } else if (count > 0 && cc.effCarryBph < -cfg.noStackNegCarryBph) {
        earlyBlock = 'neg_carry_no_stack';
      }
      if (earlyBlock) {
        let pass = false;
        if (devBp >= 1.0) {
          const pxDiag = effectiveClipAndPrices(tick, sd, true, cfg, cfg.minLimitCushionBp, undefined, equityUsd > 0 ? maxClipByMargin : undefined);
          pass = pxDiag.execSpreadBp - d * fair >= reqEdge;
        }
        if (pass && !diagWouldPass) {
          diagWouldPass = true;
          bestBlockedDev = devBp;
          diagGate = earlyBlock;
        } else if (devBp >= bestBlockedDev && (!diagWouldPass || pass)) {
          bestBlockedDev = devBp;
          diagGate = earlyBlock;
        }
        continue;
      }

      const pxE = effectiveClipAndPrices(tick, sd, true, cfg, cfg.minLimitCushionBp, undefined, equityUsd > 0 ? maxClipByMargin : undefined);
      const edNow = pxE.execSpreadBp - d * fair;
      let depthBlock: CarryV2GateDetail | null = null;
      if (pxE.clipUsd < cfg.clipMinUsd) depthBlock = 'depth_below_min';
      else if (pxE.xyzSlip1kBp > cfg.maxSlip1kBp || pxE.ioSlip1kBp > cfg.maxSlip1kBp) depthBlock = 'slip1k_guard';
      else if (pxE.walkBp > cfg.maxClipWalkBp) depthBlock = 'walk_guard';
      if (depthBlock) {
        const pass = edNow >= reqEdge;
        if (pass && !diagWouldPass) {
          diagWouldPass = true;
          bestBlockedDev = devBp;
          diagGate = depthBlock;
        } else if (devBp >= bestBlockedDev && (!diagWouldPass || pass)) {
          bestBlockedDev = devBp;
          diagGate = depthBlock;
        }
        continue;
      }

      if (devBp >= 0) { diagSide = sd; diagReqEdge = reqEdge; }
      if (edNow >= reqEdge) {
        const score = edNow + cc.creditBp;
        if (!best || score > best.score) {
          best = {
            side: sd, clipUsd: pxE.clipUsd, score, reqEdge, devBp,
            execSpreadBp: pxE.execSpreadBp, walkBp: pxE.walkBp, ioSlip1kBp: pxE.ioSlip1kBp, cc,
          };
        }
      } else if (devBp >= bestBlockedDev && !diagWouldPass) {
        bestBlockedDev = devBp;
        diagGate = 'below_threshold';
      }
    }

    if (!best) {
      if (mutateConfirm) clearConfirm();
      const d = diagSide === 'buyXyz' ? 1 : -1;
      const cc = causalCarry(tick, diagSide);
      return hold('below_threshold', {
        ...baseHoldExtra, side: diagSide, layerIndex: count,
        gateDetail: diagGate, wouldPassEdge: diagWouldPass,
        devBp: d * (m.basisBp - fair), thresholdBp: diagReqEdge,
        carryBph: cc.effCarryBph, carryCreditBp: cc.creditBp,
        minsToSettle: cc.minsToSettle, settleCushionBp: cc.creditBp,
      });
    }

    const conf = mutateConfirm
      ? checkConfirm('open', best.side, t, m.m, cfg.openConfirmFrames, cfg.openMinConfirmMs, advanced)
      : { ok: false, count: confirmCount, elapsedMs: 0, midMoveReset: false };
    if (!conf.ok) {
      return hold('confirming_open', {
        ...baseHoldExtra, side: best.side, layerIndex: count, clipUsd: best.clipUsd,
        gateDetail: conf.midMoveReset ? 'confirm_mid_move' : 'confirming_open',
        wouldPassEdge: true,
        devBp: best.devBp, thresholdBp: best.reqEdge, execOpenBp: best.execSpreadBp,
        walkBp: best.walkBp, ioSlip1kBp: best.ioSlip1kBp,
        carryBph: best.cc.effCarryBph, carryCreditBp: best.cc.creditBp,
        minsToSettle: best.cc.minsToSettle, settleCushionBp: best.cc.creditBp,
        confirmCount: conf.count, confirmElapsedMs: conf.elapsedMs,
      });
    }
    if (mutateConfirm) { clearConfirm(); lastActionAt = t; }

    const pxOrd = effectiveClipAndPrices(tick, best.side, true, cfg, openCushion, best.clipUsd);
    return {
      action: 'open', reason: 'open_confirmed', gateDetail: 'open_confirmed', wouldPassEdge: true, urgent: false,
      side: best.side, layerIndex: count, clipUsd: pxOrd.clipUsd,
      xyzRefPx: pxOrd.xyzBboPx, ioRefPx: pxOrd.ioBboPx, xyzLimitPx: pxOrd.xyzLimitPx, ioLimitPx: pxOrd.ioLimitPx,
      limitCushionBp: openCushion,
      basisBp: m.basisBp, fairBasisBp: fair, sigmaBp: sig,
      devBp: best.devBp, thresholdBp: best.reqEdge,
      execOpenBp: pxOrd.execSpreadBp, execCloseBp: null, edgeNetBp: best.score - costs.rtCashBp,
      carryBph: best.cc.effCarryBph, carryCreditBp: best.cc.creditBp,
      minsToSettle: best.cc.minsToSettle, settleCushionBp: best.cc.creditBp,
      imminentFundingBp: 0, holdingForFunding: false,
      baRtBp: m.baRt, walkBp: pxOrd.walkBp, ioSlip1kBp: pxOrd.ioSlip1kBp,
      confirmCount: conf.count, confirmElapsedMs: conf.elapsedMs,
    };
  }

  function step(tick: LiveBookTick, ctxState: CarryV2EvalContext): CarryV2Decision {
    const decision = evaluateOnly(tick, ctxState, true);
    // 严格无前视：仅在当帧决策完成后，才把本帧基差更新进连续时间因果 EWMA。
    const m = carryV2BookMetrics(tick);
    if (m) updateBasis(tick, m);
    return decision;
  }

  function peek(tick: LiveBookTick, ctxState: CarryV2EvalContext): CarryV2Decision {
    return evaluateOnly(tick, ctxState, false);
  }

  function markOrderBook(aAt: number, bAt: number) {
    lastFillAAt = Math.max(lastFillAAt, aAt);
    lastFillBAt = Math.max(lastFillBAt, bAt);
    clearConfirm();
  }

  function tripCircuit(nowMs: number) {
    const wait = cfg.cbCooldownMs[Math.min(cbStage, cfg.cbCooldownMs.length - 1)];
    cbUntil = Math.max(cbUntil ?? 0, nowMs + wait);
    cbStage = Math.min(cbStage + 1, cfg.cbCooldownMs.length - 1);
    rejectTimes = [];
    recentFillSlips = [];
    clearConfirm();
  }

  // 绝不因常规 IOC 零成交触发；仅真实单腿折损、预言机拒单或滑点越线才计入熔断。
  function recordReject(nowMs: number, _kind: 'singleLeg' | 'oracle' | 'slippage' = 'singleLeg') {
    rejectTimes = rejectTimes.filter(at => nowMs - at <= cfg.cbWindowMs);
    rejectTimes.push(nowMs);
    if (rejectTimes.length >= cfg.cbThreshold) {
      tripCircuit(nowMs);
    }
  }

  /**
   * 成交后净逆向价差滑点护栏（三端同源，#45/#46 锁定契约）：
   * - 仅在常规干净双腿成交调用（绝不对中止/追平调用）；
   * - 返回 true 表示触发三级熔断冷却，调用方仅在 !tripped 时再调用 recordCleanFill()。
   */
  function recordFillSlippage(nowMs: number, adverseSlipBp: number): boolean {
    if (!Number.isFinite(adverseSlipBp)) return false;
    const clampedSlipBp = clamp(adverseSlipBp, -1000, 1000);
    if (cfg.slipWindowFills > 0) {
      recentFillSlips.push(clampedSlipBp);
      while (recentFillSlips.length > cfg.slipWindowFills) recentFillSlips.shift();
    }
    const singleBreach = cfg.maxSingleFillSlipBp > 0 && clampedSlipBp > cfg.maxSingleFillSlipBp;
    const rollingBreach = cfg.maxRollingFillSlipBp > 0
      && cfg.slipWindowFills > 0
      && recentFillSlips.length >= cfg.slipWindowFills
      && (recentFillSlips.reduce((a, b) => a + b, 0) / recentFillSlips.length) > cfg.maxRollingFillSlipBp;
    if (singleBreach || rollingBreach) {
      tripCircuit(nowMs);
      return true;
    }
    return false;
  }

  // 仅重置熔断阶梯，绝不清空 recentFillSlips（确保滚动 3 笔均值滑点护栏可累积）。
  function recordCleanFill() {
    cbStage = 0;
  }

  function snapshot(): CarryV2EstimatorSnapshot {
    return {
      algoVersion: CARRY_ALGO_VERSION,
      symbol,
      warmed: lastAt !== null ? isWarmed(lastAt) : false,
      samples, firstAt, lastAt,
      fairBasisBp: fairBasis(), madBasisBp: madBasis(), sigmaBp: sigmaBp(),
      basisBp: lastBasisBp, baRtBp: lastBaRtBp, ewmaBaRtBp: ewmaBaRt(),
      carryBuyBph: lastCarryBuyBph,
      confirmKind, confirmSide, confirmCount, confirmSinceAt, cbUntil, cbStage,
    };
  }

  function exportState(): CarryV2EstimatorPersisted {
    return {
      algoVersion: CARRY_ALGO_VERSION,
      fairBasisBp: fairBasis(),
      madBasisBp: madBasis(),
      samples, firstAt, lastAt, lastFillAAt, lastFillBAt, cbUntil, cbStage,
      fairDen: round6(fairDen),
      madDen: round6(madDen),
      baNum: round6(baNum),
      baDen: round6(baDen),
      lastActionAt,
      stopCooldownUntil,
      stopCooldownSide,
      recentFillSlips: recentFillSlips.map(v => round4(clamp(v, -1000, 1000))),
    };
  }

  function importState(saved: CarryV2EstimatorPersisted): boolean {
    const parsed = parseEstimatorState(saved);
    if (!parsed) return false;
    const fDen = parsed.fairDen !== undefined ? parsed.fairDen : (parsed.samples > 0 ? 1 : 0);
    const mDen = parsed.madDen !== undefined ? parsed.madDen : (parsed.samples > 1 ? 1 : 0);
    fairDen = parsed.fairBasisBp !== null ? fDen : 0;
    fairNum = parsed.fairBasisBp !== null ? parsed.fairBasisBp * fairDen : 0;
    madDen = mDen;
    madNum = parsed.madBasisBp * madDen;
    baDen = parsed.baDen ?? 0;
    baNum = parsed.baNum ?? 0;
    samples = parsed.samples;
    firstAt = parsed.firstAt;
    lastAt = parsed.lastAt;
    lastFillAAt = parsed.lastFillAAt;
    lastFillBAt = parsed.lastFillBAt;
    lastActionAt = parsed.lastActionAt ?? 0;
    cbUntil = parsed.cbUntil;
    cbStage = parsed.cbStage;
    stopCooldownUntil = parsed.stopCooldownUntil ?? 0;
    stopCooldownSide = parsed.stopCooldownSide ?? null;
    recentFillSlips = parsed.recentFillSlips
      ? (cfg.slipWindowFills > 0 ? parsed.recentFillSlips.slice(-cfg.slipWindowFills) : [])
      : [];
    clearConfirm();
    return true;
  }

  return {
    symbol, config: cfg, costs, step, peek, updateBasis, markOrderBook,
    recordReject, recordFillSlippage, recordCleanFill, reset, snapshot, exportState, importState,
  };
}

export type CarryV2Estimator = ReturnType<typeof createCarryV2Estimator>;

export function evaluateCarryV2Signal(estimator: CarryV2Estimator, tick: LiveBookTick, ctxState: CarryV2EvalContext) {
  return estimator.step(tick, ctxState);
}

/** 生成符合 18745/v1/ladder publicExecution 契约的 carry-v3.5 动态开/平档位展示（值域 [-100, 1000]）。 */
export function carryV2DisplayBands(
  estimator: CarryV2Estimator,
  tick: LiveBookTick,
  layers: readonly CarryV2Layer[],
  activeSide?: CarryV2Side | null,
): Bands | null {
  const snap = estimator.snapshot();
  if (!snap.warmed || snap.fairBasisBp === null) return null;
  const m = carryV2BookMetrics(tick);
  if (!m) return null;
  const cfg = estimator.config;
  const sig = snap.sigmaBp;
  const normalBa = snap.ewmaBaRtBp ?? m.baRt;
  const rawDevBuy = m.basisBp - snap.fairBasisBp;
  const side: CarryV2Side = activeSide ?? (layers.length ? layers[0].side : (rawDevBuy >= 0 ? 'buyXyz' : 'sellXyz'));
  const d = side === 'buyXyz' ? 1 : -1;
  const carryBuy = tick.context && tick.context.aFund !== null && tick.context.bFund !== null
    ? (tick.context.bFund - tick.context.aFund) * 10_000
    : snap.carryBuyBph;
  const carryD = d * carryBuy;
  const fc = carryV2FundingCushion(tick.observedAt, carryD, cfg);
  const exitHalfBa = cfg.baRtWeight * 0.5 * Math.min(m.baRt, normalBa);
  const baseOpen = Math.max(exitHalfBa + cfg.openBaseEdgeBp, cfg.openSigmaMult * sig);
  const isPosCarry = carryD >= 0.15;
  const floorGross = isPosCarry ? cfg.closeGrossFloorPosBp : cfg.closeGrossFloorNegBp;
  const n = Math.max(1, Math.min(5, cfg.maxLayers));
  const open: number[] = [];
  const close: number[] = [];
  for (let i = 0; i < n; i++) {
    open.push(clamp(round2(Math.max(1.0, baseOpen + i * cfg.openLayerStepBp - fc.effCarryCreditBp)), -100, 1000));
    close.push(clamp(round2(Math.max(floorGross, cfg.closeGrossTargetBp - cfg.closeLayerStepBp * i - fc.negFundingReliefBp)), -100, 1000));
  }
  return { open, close };
}

// ==================== 24/7 只读影子账本 & 离线统一仿真引擎 ====================

interface PendingOrder {
  action: 'open' | 'close';
  side: CarryV2Side;
  triggerReason: CarryV2Decision['reason'];
  triggeredAt: number;
  readyAt: number;
  expiresAt: number;
  clipUsd: number;
  xyzRefPx: number;
  ioRefPx: number;
  xyzLimitPx: number;
  ioLimitPx: number;
  limitCushionBp: number;
  basisBp: number | null;
  fairBasisBp: number | null;
  sigmaBp: number;
  baRtBp: number | null;
  carryBph: number;
}

interface LedgerRunnerHooks {
  onTrade?: (event: CarryV2SimTradeEvent) => void;
  onDecision?: (symbol: string, tick: LiveBookTick, decision: CarryV2Decision) => void;
}

interface ShadowSymbolLedger {
  symbol: string;
  estimator: CarryV2Estimator;
  layers: CarryV2Layer[];
  pending: PendingOrder | null;
  lastTick: LiveBookTick | null;
  lastDecision: CarryV2Decision | null;
  lastPreHourFund: { hourAt: number; aRate: number; bRate: number } | null;
  flatUntilMs: number;
  entries: number;
  naturalCloses: number;
  forcedCloses: number;
  legAborts: number;
  grossUsd: number;
  feesUsd: number;
  ioFeesUsd: number;
  fundingUsd: number;
  execSlipUsd: number;
  turnoverUsd: number;
  ioTurnoverUsd: number;
  peakNoRebate: number;
  ddNoRebate: number;
  peakWithRebate: number;
  ddWithRebate: number;
}

function createLedgerRunner(
  name: string,
  symbols: readonly string[],
  cfg: CarryV2Config,
  feeBps: number,
  delayMs: number,
  ratesBySymbol?: ReadonlyMap<string, ReadonlyMap<number, FundingPoint>>,
  hooks?: LedgerRunnerHooks,
) {
  const effectiveCfg = carryV2Config({ ...cfg, feeBps });
  const marginMult = Math.max(1, effectiveCfg.crossVenueMarginMult);
  const list: ShadowSymbolLedger[] = symbols.map(symbol => ({
    symbol,
    estimator: createCarryV2Estimator(symbol, effectiveCfg, ratesBySymbol?.get(symbol)),
    layers: [],
    pending: null,
    lastTick: null,
    lastDecision: null,
    lastPreHourFund: null,
    flatUntilMs: 0,
    entries: 0,
    naturalCloses: 0,
    forcedCloses: 0,
    legAborts: 0,
    grossUsd: 0,
    feesUsd: 0,
    ioFeesUsd: 0,
    fundingUsd: 0,
    execSlipUsd: 0,
    turnoverUsd: 0,
    ioTurnoverUsd: 0,
    peakNoRebate: 0,
    ddNoRebate: 0,
    peakWithRebate: 0,
    ddWithRebate: 0,
  }));
  const bySymbol = new Map(list.map(s => [s.symbol, s]));
  let nextLayerId = 1;
  let totalLockedMargin = 0;
  let portPeakNo = 0, portDdNo = 0, portPeakWith = 0, portDdWith = 0;

  function unrealizedFor(st: ShadowSymbolLedger, tick: LiveBookTick | null): number {
    if (!st.layers.length || !tick) return 0;
    let total = 0;
    for (const l of st.layers) {
      const px = effectiveClipAndPrices(tick, l.side, false, effectiveCfg, effectiveCfg.minLimitCushionBp, l.clipUsd);
      total += l.side === 'buyXyz'
        ? l.qty * ((px.xyzPx - l.xyzEntryPx) + (l.ioEntryPx - px.ioPx))
        : l.qty * ((l.xyzEntryPx - px.xyzPx) + (px.ioPx - l.ioEntryPx));
    }
    return total;
  }

  function updateDrawdowns(st: ShadowSymbolLedger) {
    const unrl = unrealizedFor(st, st.lastTick);
    const cashNo = st.grossUsd + st.fundingUsd - st.feesUsd + unrl;
    const withReb = cashNo + st.ioFeesUsd * effectiveCfg.ioRebateRatio;
    if (cashNo > st.peakNoRebate) st.peakNoRebate = cashNo;
    if (st.peakNoRebate - cashNo > st.ddNoRebate) st.ddNoRebate = st.peakNoRebate - cashNo;
    if (withReb > st.peakWithRebate) st.peakWithRebate = withReb;
    if (st.peakWithRebate - withReb > st.ddWithRebate) st.ddWithRebate = st.peakWithRebate - withReb;

    let portNo = 0, portWith = 0;
    for (const item of list) {
      const u = unrealizedFor(item, item.lastTick);
      const n = item.grossUsd + item.fundingUsd - item.feesUsd + u;
      portNo += n;
      portWith += n + item.ioFeesUsd * effectiveCfg.ioRebateRatio;
    }
    if (portNo > portPeakNo) portPeakNo = portNo;
    if (portPeakNo - portNo > portDdNo) portDdNo = portPeakNo - portNo;
    if (portWith > portPeakWith) portPeakWith = portWith;
    if (portPeakWith - portWith > portDdWith) portDdWith = portPeakWith - portWith;
  }

  function settleLayerFunding(st: ShadowSymbolLedger, untilMs: number, tick: LiveBookTick | null, rateMap?: ReadonlyMap<number, FundingPoint>) {
    if (!st.layers.length) return;
    for (const l of st.layers) {
      while (l.lastFundingHour > 0 && l.lastFundingHour <= untilMs) {
        const hourAt = l.lastFundingHour;
        let aRate: number | null = null;
        let bRate: number | null = null;
        const exact = rateMap?.get(hourAt);
        if (exact) {
          aRate = exact.aRate;
          bRate = exact.bRate;
        } else if (st.lastPreHourFund && st.lastPreHourFund.hourAt === hourAt) {
          aRate = st.lastPreHourFund.aRate;
          bRate = st.lastPreHourFund.bRate;
        }
        if (aRate !== null && bRate !== null && tick) {
          const aRef = tick.context?.aOracle ?? tick.context?.aMark ?? (tick.aBid0 + tick.aAsk0) / 2;
          const bRef = tick.context?.bOracle ?? tick.context?.bMark ?? (tick.bBid0 + tick.bAsk0) / 2;
          const signedQty = l.side === 'buyXyz' ? l.qty : -l.qty;
          const deltaUsd = signedQty * (bRef * bRate - aRef * aRate);
          l.accruedFundingUsd += deltaUsd;
          st.fundingUsd += deltaUsd;
        }
        l.lastFundingHour += HOUR;
      }
    }
  }

  interface FillMeta {
    triggerReason: CarryV2Decision['reason'] | 'force_end';
    triggeredAt: number;
    basisBp: number | null;
    fairBasisBp: number | null;
    sigmaBp: number;
    baRtBp: number | null;
    carryBph: number;
  }

  function executeFill(
    st: ShadowSymbolLedger,
    action: 'open' | 'close',
    side: CarryV2Side,
    tick: LiveBookTick,
    clipUsd: number,
    xyzRefPx: number,
    ioRefPx: number,
    xyzLimitPx: number | null,
    ioLimitPx: number | null,
    limitCushionBp: number,
    forced = false,
    meta?: FillMeta,
  ) {
    const px = effectiveClipAndPrices(tick, side, action === 'open', effectiveCfg, limitCushionBp, clipUsd);
    const evReason = meta?.triggerReason ?? (forced ? 'force_end' : (action === 'open' ? 'open_confirmed' : 'close_confirmed'));
    const evTrigAt = meta?.triggeredAt ?? tick.observedAt;
    const snapForEv = hooks?.onTrade && !meta ? st.estimator.snapshot() : null;
    const evBasis = meta ? meta.basisBp : snapForEv?.basisBp ?? null;
    const evFair = meta ? meta.fairBasisBp : snapForEv?.fairBasisBp ?? null;
    const evSigma = meta ? meta.sigmaBp : snapForEv?.sigmaBp ?? 0;
    const evBaRt = meta ? meta.baRtBp : snapForEv?.baRtBp ?? null;
    const evCarry = meta ? meta.carryBph : snapForEv?.carryBuyBph ?? 0;

    if (!forced && xyzLimitPx !== null && ioLimitPx !== null) {
      const xyzOk = px.xyzBuy ? px.xyzPx <= xyzLimitPx + 1e-12 : px.xyzPx >= xyzLimitPx - 1e-12;
      const ioOk = px.ioBuy ? px.ioPx <= ioLimitPx + 1e-12 : px.ioPx >= ioLimitPx - 1e-12;
      if (!xyzOk && !ioOk) {
        hooks?.onTrade?.({
          symbol: st.symbol, action, outcome: 'ioc_zero_miss', triggerReason: evReason, side,
          layerId: null, layerCountAfter: st.layers.length,
          triggeredAt: evTrigAt, filledAt: tick.observedAt, delayMs, clipUsd, qty: 0,
          xyzRefPx, ioRefPx, xyzLimitPx, ioLimitPx, limitCushionBp,
          xyzFillPx: null, ioFillPx: null, execSpreadBp: null, adverseSlipBp: null,
          grossUsd: 0, feeUsd: 0, ioFeeUsd: 0, fundingUsd: 0, holdMs: null,
          basisBp: evBasis, fairBasisBp: evFair, sigmaBp: evSigma, baRtBp: evBaRt, carryBph: evCarry,
        });
        return; // 双腿 IOC 零成交，不计熔断
      }
      if (xyzOk !== ioOk) {
        // 单腿折损：立刻平掉已成单腿并触发单腿熔断计数（不调用 recordFillSlippage / recordCleanFill）
        st.legAborts++;
        const qty = clipUsd / Math.max(px.xyzPx, px.ioPx);
        const legSpread = xyzOk ? Math.abs(tick.aAsk0 - tick.aBid0) : Math.abs(tick.bAsk0 - tick.bBid0);
        const legPx = xyzOk ? px.xyzPx : px.ioPx;
        const legVol = qty * legPx * 2;
        const legFee = legVol * feeBps / 10_000;
        const abortGross = -qty * legSpread;
        st.grossUsd += abortGross;
        st.feesUsd += legFee;
        if (!xyzOk) st.ioFeesUsd += legFee;
        st.turnoverUsd += legVol;
        if (!xyzOk) st.ioTurnoverUsd += legVol;
        st.estimator.recordReject(tick.observedAt, 'singleLeg');
        st.estimator.markOrderBook(tick.aAt, tick.bAt);
        updateDrawdowns(st);
        hooks?.onTrade?.({
          symbol: st.symbol, action, outcome: 'leg_abort', triggerReason: evReason, side,
          layerId: null, layerCountAfter: st.layers.length,
          triggeredAt: evTrigAt, filledAt: tick.observedAt, delayMs, clipUsd, qty,
          xyzRefPx, ioRefPx, xyzLimitPx, ioLimitPx, limitCushionBp,
          xyzFillPx: xyzOk ? px.xyzPx : null, ioFillPx: ioOk ? px.ioPx : null,
          execSpreadBp: null, adverseSlipBp: null,
          grossUsd: abortGross, feeUsd: legFee, ioFeeUsd: !xyzOk ? legFee : 0, fundingUsd: 0, holdMs: null,
          basisBp: evBasis, fairBasisBp: evFair, sigmaBp: evSigma, baRtBp: evBaRt, carryBph: evCarry,
        });
        return;
      }
    }

    let adverseSlipBp: number | null = null;
    if (action === 'open') {
      const symUsed = st.layers.reduce((sum, l) => sum + l.clipUsd * marginMult, 0);
      if (
        effectiveCfg.equityUsd > 0 &&
        (symUsed + px.clipUsd * marginMult > effectiveCfg.equityUsd * effectiveCfg.maxSymbolMarginShare + 1e-9 ||
          totalLockedMargin + px.clipUsd * marginMult > effectiveCfg.equityUsd * effectiveCfg.maxPortfolioMarginShare + 1e-9)
      ) {
        return;
      }
      const qty = px.clipUsd / Math.max(px.xyzPx, px.ioPx);
      const xVol = qty * px.xyzPx;
      const iVol = qty * px.ioPx;
      const feeX = xVol * feeBps / 10_000;
      const feeI = iVol * feeBps / 10_000;
      const slipX = px.xyzBuy ? px.xyzPx - xyzRefPx : xyzRefPx - px.xyzPx;
      const slipI = px.ioBuy ? px.ioPx - ioRefPx : ioRefPx - px.ioPx;
      if (!forced && xyzRefPx > 0 && ioRefPx > 0) {
        adverseSlipBp = (slipX / xyzRefPx + slipI / ioRefPx) * 10_000;
      }
      const layerId = nextLayerId++;
      totalLockedMargin += px.clipUsd * marginMult;
      st.layers.push({
        id: layerId,
        side,
        entryAt: tick.observedAt,
        qty,
        clipUsd: px.clipUsd,
        xyzEntryPx: px.xyzPx,
        ioEntryPx: px.ioPx,
        execOpenBp: px.execSpreadBp,
        accruedFundingUsd: 0,
        lastFundingHour: (Math.floor(tick.observedAt / HOUR) + 1) * HOUR,
      });
      st.entries++;
      st.feesUsd += feeX + feeI;
      st.ioFeesUsd += feeI;
      st.execSlipUsd += qty * (slipX + slipI);
      st.turnoverUsd += xVol + iVol;
      st.ioTurnoverUsd += iVol;
      hooks?.onTrade?.({
        symbol: st.symbol, action: 'open', outcome: 'fill', triggerReason: evReason, side,
        layerId, layerCountAfter: st.layers.length,
        triggeredAt: evTrigAt, filledAt: tick.observedAt, delayMs, clipUsd: px.clipUsd, qty,
        xyzRefPx, ioRefPx, xyzLimitPx, ioLimitPx, limitCushionBp,
        xyzFillPx: px.xyzPx, ioFillPx: px.ioPx, execSpreadBp: px.execSpreadBp, adverseSlipBp,
        grossUsd: 0, feeUsd: feeX + feeI, ioFeeUsd: feeI, fundingUsd: 0, holdMs: null,
        basisBp: evBasis, fairBasisBp: evFair, sigmaBp: evSigma, baRtBp: evBaRt, carryBph: evCarry,
      });
    } else if (st.layers.length) {
      const layer = st.layers.pop()!;
      totalLockedMargin = Math.max(0, totalLockedMargin - layer.clipUsd * marginMult);
      const xVol = layer.qty * px.xyzPx;
      const iVol = layer.qty * px.ioPx;
      const feeX = xVol * feeBps / 10_000;
      const feeI = iVol * feeBps / 10_000;
      const pnl = layer.side === 'buyXyz'
        ? layer.qty * ((px.xyzPx - layer.xyzEntryPx) + (layer.ioEntryPx - px.ioPx))
        : layer.qty * ((layer.xyzEntryPx - px.xyzPx) + (px.ioPx - layer.ioEntryPx));
      const slipX = px.xyzBuy ? px.xyzPx - xyzRefPx : xyzRefPx - px.xyzPx;
      const slipI = px.ioBuy ? px.ioPx - ioRefPx : ioRefPx - px.ioPx;
      if (!forced && xyzRefPx > 0 && ioRefPx > 0) {
        adverseSlipBp = (slipX / xyzRefPx + slipI / ioRefPx) * 10_000;
      }
      st.grossUsd += pnl;
      st.feesUsd += feeX + feeI;
      st.ioFeesUsd += feeI;
      if (!forced) st.execSlipUsd += layer.qty * (slipX + slipI);
      st.turnoverUsd += xVol + iVol;
      st.ioTurnoverUsd += iVol;
      if (forced) st.forcedCloses++;
      else st.naturalCloses++;
      if (!forced && st.layers.length === 0 && effectiveCfg.postFlatCooldownMs > 0) {
        st.flatUntilMs = tick.observedAt + effectiveCfg.postFlatCooldownMs;
      }
      hooks?.onTrade?.({
        symbol: st.symbol, action: 'close', outcome: forced ? 'forced_close' : 'fill', triggerReason: evReason, side,
        layerId: layer.id, layerCountAfter: st.layers.length,
        triggeredAt: evTrigAt, filledAt: tick.observedAt, delayMs: forced ? 0 : delayMs, clipUsd: layer.clipUsd, qty: layer.qty,
        xyzRefPx, ioRefPx, xyzLimitPx, ioLimitPx, limitCushionBp,
        xyzFillPx: px.xyzPx, ioFillPx: px.ioPx, execSpreadBp: px.execSpreadBp, adverseSlipBp,
        grossUsd: pnl, feeUsd: feeX + feeI, ioFeeUsd: feeI, fundingUsd: layer.accruedFundingUsd,
        holdMs: Math.max(0, tick.observedAt - layer.entryAt),
        basisBp: evBasis, fairBasisBp: evFair, sigmaBp: evSigma, baRtBp: evBaRt, carryBph: evCarry,
      });
    }
    if (!forced) {
      st.estimator.markOrderBook(tick.aAt, tick.bAt);
      // #45/#46 锁定契约：先评估成交后净逆向滑点护栏，仅在未触发熔断时调用 recordCleanFill()。
      const tripped = adverseSlipBp !== null
        ? st.estimator.recordFillSlippage(tick.observedAt, adverseSlipBp)
        : false;
      if (!tripped) st.estimator.recordCleanFill();
    }
    updateDrawdowns(st);
  }

  function onTick(tick: LiveBookTick, rateMap?: ReadonlyMap<number, FundingPoint>) {
    const st = bySymbol.get(tick.symbol);
    if (!st) return;
    if (tick.context && tick.context.aFund !== null && tick.context.bFund !== null) {
      const nextHour = (Math.floor(tick.observedAt / HOUR) + 1) * HOUR;
      st.lastPreHourFund = { hourAt: nextHour, aRate: tick.context.aFund, bRate: tick.context.bFund };
    }
    st.lastTick = tick;
    settleLayerFunding(st, tick.observedAt, tick, rateMap);

    // 若有在途延迟单，先在到达帧检查成交与双侧限价
    if (st.pending) {
      if (tick.observedAt > st.pending.expiresAt) {
        st.pending = null;
      } else if (tick.observedAt >= st.pending.readyAt) {
        const order = st.pending;
        st.pending = null;
        executeFill(
          st, order.action, order.side, tick, order.clipUsd,
          order.xyzRefPx, order.ioRefPx, order.xyzLimitPx, order.ioLimitPx, order.limitCushionBp, false,
          {
            triggerReason: order.triggerReason, triggeredAt: order.triggeredAt,
            basisBp: order.basisBp, fairBasisBp: order.fairBasisBp, sigmaBp: order.sigmaBp,
            baRtBp: order.baRtBp, carryBph: order.carryBph,
          },
        );
      }
    }

    if (!st.pending) {
      const dec = st.estimator.step(tick, {
        layers: st.layers,
        equityUsd: effectiveCfg.equityUsd,
        portfolioLockedUsd: totalLockedMargin,
        allowOpen: tick.observedAt >= st.flatUntilMs,
      });
      st.lastDecision = dec;
      hooks?.onDecision?.(st.symbol, tick, dec);
      if ((dec.action === 'open' || dec.action === 'close') && dec.side && dec.xyzRefPx !== null && dec.ioRefPx !== null) {
        if (delayMs <= 0) {
          executeFill(
            st, dec.action, dec.side, tick, dec.clipUsd,
            dec.xyzRefPx, dec.ioRefPx, dec.xyzLimitPx, dec.ioLimitPx, dec.limitCushionBp, false,
            {
              triggerReason: dec.reason, triggeredAt: tick.observedAt,
              basisBp: dec.basisBp, fairBasisBp: dec.fairBasisBp, sigmaBp: dec.sigmaBp,
              baRtBp: dec.baRtBp, carryBph: dec.carryBph,
            },
          );
        } else {
          st.pending = {
            action: dec.action,
            side: dec.side,
            triggerReason: dec.reason,
            triggeredAt: tick.observedAt,
            readyAt: tick.observedAt + delayMs,
            expiresAt: tick.observedAt + 2_000,
            clipUsd: dec.clipUsd,
            xyzRefPx: dec.xyzRefPx,
            ioRefPx: dec.ioRefPx,
            xyzLimitPx: dec.xyzLimitPx ?? dec.xyzRefPx,
            ioLimitPx: dec.ioLimitPx ?? dec.ioRefPx,
            limitCushionBp: dec.limitCushionBp,
            basisBp: dec.basisBp,
            fairBasisBp: dec.fairBasisBp,
            sigmaBp: dec.sigmaBp,
            baRtBp: dec.baRtBp,
            carryBph: dec.carryBph,
          };
        }
      }
    } else {
      // 在途延迟期间仍需推进因果 EWMA 防止丢帧
      const m = carryV2BookMetrics(tick);
      if (m) st.estimator.updateBasis(tick, m);
    }
    updateDrawdowns(st);
  }

  function onGap(symbol: string | null, reason: string) {
    if (reason === 'l2_conflict') {
      if (symbol) bySymbol.get(symbol)?.estimator.reset(true);
      else for (const st of list) st.estimator.reset(true);
    } else if (!symbol || reason === 'connect' || reason === 'disconnect' || reason === 'timeout' || reason === 'closed') {
      if (symbol) bySymbol.get(symbol)?.estimator.reset(false);
      else for (const st of list) st.estimator.reset(false);
    }
  }

  function forceCloseAll(untilMs: number, ratesMap?: ReadonlyMap<string, ReadonlyMap<number, FundingPoint>>) {
    for (const st of list) {
      st.pending = null;
      if (!st.lastTick) continue;
      settleLayerFunding(st, untilMs, st.lastTick, ratesMap?.get(st.symbol));
      while (st.layers.length) {
        const l = st.layers[st.layers.length - 1];
        const px = effectiveClipAndPrices(st.lastTick, l.side, false, effectiveCfg, effectiveCfg.urgentLimitCushionBp, l.clipUsd);
        executeFill(st, 'close', l.side, st.lastTick, l.clipUsd, px.xyzBboPx, px.ioBboPx, null, null, effectiveCfg.urgentLimitCushionBp, true);
      }
    }
  }

  function view(nowMs: number): CarryV2LedgerView {
    let entries = 0, naturalCloses = 0, forcedCloses = 0, legAborts = 0, openLayers = 0;
    let inventoryUsd = 0, turnoverUsd = 0, ioTurnoverUsd = 0;
    let grossUsd = 0, feesUsd = 0, ioFeesUsd = 0, fundingUsd = 0, execSlipUsd = 0, unrealizedUsd = 0;

    const symViews: CarryV2SymbolView[] = list.map(st => {
      const snap = st.estimator.snapshot();
      const dec = st.lastDecision;
      const tick = st.lastTick;
      const inv = st.layers.reduce((a, l) => a + l.clipUsd, 0);
      const oldestEntry = st.layers.length ? Math.min(...st.layers.map(l => l.entryAt)) : null;
      const holdHours = oldestEntry !== null ? Math.max(0, (nowMs - oldestEntry) / HOUR) : 0;
      const unrl = unrealizedFor(st, tick);
      const cashNet = st.grossUsd + st.fundingUsd - st.feesUsd;
      const selfReb = st.ioFeesUsd * effectiveCfg.ioSelfRebateRatio;
      const refReb = st.ioFeesUsd * effectiveCfg.ioReferralRebateRatio;
      const expReb = st.ioFeesUsd * effectiveCfg.ioRebateRatio;
      const netWithReb = cashNet + expReb;
      const side = st.layers.length ? st.layers[0].side : null;
      const activeCarry = side === 'sellXyz' ? -snap.carryBuyBph : snap.carryBuyBph;
      const fc = carryV2FundingCushion(nowMs, activeCarry, effectiveCfg);

      entries += st.entries;
      naturalCloses += st.naturalCloses;
      forcedCloses += st.forcedCloses;
      legAborts += st.legAborts;
      openLayers += st.layers.length;
      inventoryUsd += inv;
      turnoverUsd += st.turnoverUsd;
      ioTurnoverUsd += st.ioTurnoverUsd;
      grossUsd += st.grossUsd;
      feesUsd += st.feesUsd;
      ioFeesUsd += st.ioFeesUsd;
      fundingUsd += st.fundingUsd;
      execSlipUsd += st.execSlipUsd;
      unrealizedUsd += unrl;

      return {
        symbol: st.symbol,
        warmed: snap.warmed,
        samples: snap.samples,
        sourceAt: tick ? Math.min(tick.aAt, tick.bAt) : null,
        book: tick?.book ?? null,
        basisBp: snap.basisBp !== null ? round4(snap.basisBp) : null,
        fairBasisBp: snap.fairBasisBp !== null ? round4(snap.fairBasisBp) : null,
        sigmaBp: round4(snap.sigmaBp),
        carryBuyBph: round4(snap.carryBuyBph),
        minsToSettle: round4(fc.minsToSettle),
        settleCushionBp: round4(fc.settleCushionBp),
        holdingForFunding: Boolean(dec?.holdingForFunding),
        aIsolated: tick?.context?.aIsolated ?? null,
        bIsolated: tick?.context?.bIsolated ?? null,
        side,
        layers: st.layers.length,
        inventoryUsd: round4(inv),
        holdHours: round4(holdHours),
        openThresholdBp: dec?.action !== 'close' && dec?.thresholdBp != null ? round4(dec.thresholdBp) : null,
        closeThresholdBp: st.layers.length && dec?.thresholdBp != null ? round4(dec.thresholdBp) : null,
        confirmCount: snap.confirmCount,
        cbUntil: snap.cbUntil,
        entries: st.entries,
        naturalCloses: st.naturalCloses,
        forcedCloses: st.forcedCloses,
        legAborts: st.legAborts,
        grossUsd: round6(st.grossUsd),
        feesUsd: round6(st.feesUsd),
        fundingUsd: round6(st.fundingUsd),
        execSlipUsd: round6(st.execSlipUsd),
        cashNetUsd: round6(cashNet),
        expectedRebateUsd: round6(expReb),
        selfRebateUsd: round6(selfReb),
        referralRebateUsd: round6(refReb),
        netWithRebateUsd: round6(netWithReb),
        unrealizedUsd: round6(unrl),
        mtmNoRebateUsd: round6(cashNet + unrl),
        mtmWithRebateUsd: round6(netWithReb + unrl),
        maxDrawdownNoRebateUsd: round6(st.ddNoRebate),
        maxDrawdownWithRebateUsd: round6(st.ddWithRebate),
      };
    });

    const cashNetUsd = grossUsd + fundingUsd - feesUsd;
    const expectedRebateUsd = ioFeesUsd * effectiveCfg.ioRebateRatio;
    const selfRebateUsd = ioFeesUsd * effectiveCfg.ioSelfRebateRatio;
    const referralRebateUsd = ioFeesUsd * effectiveCfg.ioReferralRebateRatio;
    const netWithRebateUsd = cashNetUsd + expectedRebateUsd;
    return {
      name,
      feeBps,
      delayMs,
      equityUsd: effectiveCfg.equityUsd,
      entries,
      naturalCloses,
      forcedCloses,
      legAborts,
      openLayers,
      inventoryUsd: round4(inventoryUsd),
      turnoverUsd: round4(turnoverUsd),
      ioTurnoverUsd: round4(ioTurnoverUsd),
      grossUsd: round6(grossUsd),
      feesUsd: round6(feesUsd),
      fundingUsd: round6(fundingUsd),
      execSlipUsd: round6(execSlipUsd),
      cashNetUsd: round6(cashNetUsd),
      expectedRebateUsd: round6(expectedRebateUsd),
      selfRebateUsd: round6(selfRebateUsd),
      referralRebateUsd: round6(referralRebateUsd),
      netWithRebateUsd: round6(netWithRebateUsd),
      unrealizedUsd: round6(unrealizedUsd),
      mtmNoRebateUsd: round6(cashNetUsd + unrealizedUsd),
      mtmWithRebateUsd: round6(netWithRebateUsd + unrealizedUsd),
      maxDrawdownNoRebateUsd: round6(portDdNo),
      maxDrawdownWithRebateUsd: round6(portDdWith),
      symbols: symViews,
    };
  }

  function exportState() {
    return {
      n: nextLayerId,
      p: [round6(portPeakNo), round6(portDdNo), round6(portPeakWith), round6(portDdWith)] as const,
      s: list.map(st => [
        st.symbol,
        encodeEstimatorTuple(st.estimator.exportState()),
        st.layers.map(encodeLayerTuple),
        [
          st.entries, st.naturalCloses, st.forcedCloses, st.legAborts,
          round6(st.grossUsd), round6(st.feesUsd), round6(st.ioFeesUsd), round6(st.fundingUsd), round6(st.execSlipUsd),
          round4(st.turnoverUsd), round4(st.ioTurnoverUsd),
          round6(st.peakNoRebate), round6(st.ddNoRebate), round6(st.peakWithRebate), round6(st.ddWithRebate),
        ],
      ] as const),
    };
  }

  interface StagedLedgerImport {
    nextLayerId: number;
    portPeakNo: number;
    portDdNo: number;
    portPeakWith: number;
    portDdWith: number;
    rows: {
      st: ShadowSymbolLedger;
      est: CarryV2EstimatorPersisted;
      layers: CarryV2Layer[];
      metrics: number[];
    }[];
  }

  function prepareImport(raw: unknown): StagedLedgerImport | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const obj = raw as Record<string, unknown>;
    const compact = 's' in obj && Array.isArray(obj.s);
    const nextId = compact ? obj.n : obj.nextLayerId;
    if (!safeIntIn(nextId, 1, 1e12)) return null;
    let pNo: unknown, dNo: unknown, pWith: unknown, dWith: unknown;
    if (compact) {
      if (!Array.isArray(obj.p) || obj.p.length !== 4) return null;
      [pNo, dNo, pWith, dWith] = obj.p;
    } else {
      ({ portPeakNo: pNo, portDdNo: dNo, portPeakWith: pWith, portDdWith: dWith } = obj);
    }
    if (!finiteIn(pNo, -1e9, 1e9) || !finiteIn(dNo, 0, 1e9) || !finiteIn(pWith, -1e9, 1e9) || !finiteIn(dWith, 0, 1e9)) {
      return null;
    }
    const rawRows = compact ? obj.s : obj.symbols;
    if (!Array.isArray(rawRows)) return null;
    const seen = new Set<string>();
    const rows: StagedLedgerImport['rows'] = [];
    for (const item of rawRows) {
      let sym: unknown, rawEst: unknown, rawLayers: unknown, rawMetrics: unknown;
      if (compact) {
        if (!Array.isArray(item) || item.length !== 4) return null;
        [sym, rawEst, rawLayers, rawMetrics] = item;
      } else {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
        const r = item as Record<string, unknown>;
        ({ s: sym, e: rawEst, l: rawLayers, m: rawMetrics } = r);
      }
      if (typeof sym !== 'string' || !sym || seen.has(sym)) return null;
      seen.add(sym);
      const est = parseEstimatorState(rawEst);
      if (!est) return null;
      if (!Array.isArray(rawLayers) || rawLayers.length > effectiveCfg.maxLayers) return null;
      const layers: CarryV2Layer[] = [];
      for (const rawL of rawLayers) {
        const parsedL = parseLayer(rawL);
        if (!parsedL) return null;
        if (layers.length && parsedL.side !== layers[0].side) return null;
        layers.push(parsedL);
      }
      if (!Array.isArray(rawMetrics) || rawMetrics.length !== 15) return null;
      const metrics: number[] = [];
      for (let i = 0; i < 15; i++) {
        const v = rawMetrics[i];
        if (i < 4) {
          if (!safeIntIn(v, 0, 1e12)) return null;
        } else if (i === 5 || i === 6 || i === 9 || i === 10 || i === 12 || i === 14) {
          if (!finiteIn(v, 0, 1e12)) return null;
        } else if (!finiteIn(v, -1e12, 1e12)) {
          return null;
        }
        metrics.push(v as number);
      }
      const st = bySymbol.get(sym);
      if (st) rows.push({ st, est, layers, metrics });
    }
    return {
      nextLayerId: nextId,
      portPeakNo: pNo, portDdNo: dNo, portPeakWith: pWith, portDdWith: dWith,
      rows,
    };
  }

  function applyImport(plan: StagedLedgerImport) {
    nextLayerId = plan.nextLayerId;
    portPeakNo = plan.portPeakNo;
    portDdNo = plan.portDdNo;
    portPeakWith = plan.portPeakWith;
    portDdWith = plan.portDdWith;
    totalLockedMargin = 0;
    for (const st of list) {
      st.estimator.reset(true);
      st.layers = [];
      st.pending = null;
      st.lastPreHourFund = null;
      st.flatUntilMs = 0;
      st.entries = st.naturalCloses = st.forcedCloses = st.legAborts = 0;
      st.grossUsd = st.feesUsd = st.ioFeesUsd = st.fundingUsd = st.execSlipUsd = 0;
      st.turnoverUsd = st.ioTurnoverUsd = 0;
      st.peakNoRebate = st.ddNoRebate = st.peakWithRebate = st.ddWithRebate = 0;
    }
    for (const row of plan.rows) {
      row.st.estimator.importState(row.est);
      row.st.layers = row.layers;
      for (const l of row.layers) totalLockedMargin += l.clipUsd * marginMult;
      [
        row.st.entries, row.st.naturalCloses, row.st.forcedCloses, row.st.legAborts,
        row.st.grossUsd, row.st.feesUsd, row.st.ioFeesUsd, row.st.fundingUsd, row.st.execSlipUsd,
        row.st.turnoverUsd, row.st.ioTurnoverUsd,
        row.st.peakNoRebate, row.st.ddNoRebate, row.st.peakWithRebate, row.st.ddWithRebate,
      ] = row.metrics;
    }
  }

  function importState(saved: unknown): boolean {
    const plan = prepareImport(saved);
    if (!plan) return false;
    applyImport(plan);
    return true;
  }

  return { onTick, onGap, forceCloseAll, view, exportState, prepareImport, applyImport, importState };
}

export interface CarryV2ShadowOptions {
  config?: Partial<CarryV2Config>;
  conservativeFeeBps?: number;
  conservativeDelayMs?: number;
  idealFeeBps?: number;
  idealDelayMs?: number;
  startedAt?: number;
}

export function createCarryV2Shadow(symbols: readonly string[] = EXPAND_SYMBOLS, options: CarryV2ShadowOptions = {}) {
  const cfg = carryV2Config(options.config);
  let startedAt = options.startedAt ?? Date.now();
  const conservative = createLedgerRunner(
    'conservative', symbols, cfg,
    options.conservativeFeeBps ?? cfg.feeBps,
    options.conservativeDelayMs ?? 150,
  );
  const ideal = createLedgerRunner(
    'ideal', symbols, cfg,
    options.idealFeeBps ?? 0.8208,
    options.idealDelayMs ?? 0,
  );
  let restarts = 0;
  let gapMs = 0;
  let ticks = 0;
  let disconnectAt: number | null = null;
  let lastContextAt: number | null = null;

  function onTick(tick: LiveBookTick) {
    if (disconnectAt !== null && tick.observedAt > disconnectAt) {
      gapMs += tick.observedAt - disconnectAt;
      disconnectAt = null;
    }
    if (tick.context?.at) lastContextAt = Math.max(lastContextAt ?? 0, tick.context.at);
    ticks++;
    conservative.onTick(tick);
    ideal.onTick(tick);
  }

  function onGap(symbol: string | null, reason: string, observedAt: number) {
    if (!symbol && (reason === 'disconnect' || reason === 'timeout' || reason === 'closed')) {
      disconnectAt ??= observedAt;
    }
    conservative.onGap(symbol, reason);
    ideal.onGap(symbol, reason);
  }

  function view(nowMs = Date.now()): CarryV2ShadowView {
    return {
      schema: 1,
      policy: 'carry-v2',
      algoVersion: CARRY_ALGO_VERSION,
      at: nowMs,
      startedAt,
      restarts,
      gapMs,
      ticks,
      contextAt: lastContextAt,
      conservative: conservative.view(nowMs),
      ideal: ideal.view(nowMs),
    };
  }

  function compactView(nowMs = Date.now()) {
    const full = view(nowMs);
    const shrink = (l: CarryV2LedgerView) => ({
      name: l.name, feeBps: l.feeBps, delayMs: l.delayMs, equityUsd: l.equityUsd,
      entries: l.entries, naturalCloses: l.naturalCloses, forcedCloses: l.forcedCloses, legAborts: l.legAborts,
      openLayers: l.openLayers, inventoryUsd: l.inventoryUsd, turnoverUsd: l.turnoverUsd,
      grossUsd: l.grossUsd, feesUsd: l.feesUsd, fundingUsd: l.fundingUsd,
      cashNetUsd: l.cashNetUsd, expectedRebateUsd: l.expectedRebateUsd,
      selfRebateUsd: l.selfRebateUsd, referralRebateUsd: l.referralRebateUsd,
      netWithRebateUsd: l.netWithRebateUsd, unrealizedUsd: l.unrealizedUsd,
      mtmNoRebateUsd: l.mtmNoRebateUsd, mtmWithRebateUsd: l.mtmWithRebateUsd,
      maxDrawdownWithRebateUsd: l.maxDrawdownWithRebateUsd,
    });
    return {
      schema: 1 as const,
      policy: 'carry-v2' as const,
      algoVersion: CARRY_ALGO_VERSION,
      at: full.at,
      startedAt: full.startedAt,
      restarts: full.restarts,
      gapMs: full.gapMs,
      ticks: full.ticks,
      contextAt: full.contextAt,
      minsToSettle: round4((HOUR - (((nowMs % HOUR) + HOUR) % HOUR)) / 60_000),
      conservative: shrink(full.conservative),
      ideal: shrink(full.ideal),
      symbols: full.conservative.symbols.map(s => ({
        symbol: s.symbol, warmed: s.warmed, samples: s.samples, sourceAt: s.sourceAt, book: s.book,
        basisBp: s.basisBp !== null ? round4(clamp(s.basisBp, -1000, 1000)) : null,
        fairBasisBp: s.fairBasisBp !== null ? round4(clamp(s.fairBasisBp, -1000, 1000)) : null,
        sigmaBp: round4(clamp(s.sigmaBp, 0, 1000)),
        carryBuyBph: round4(clamp(s.carryBuyBph, -1000, 1000)),
        settleCushionBp: s.settleCushionBp, holdingForFunding: s.holdingForFunding,
        aIsolated: s.aIsolated, bIsolated: s.bIsolated,
        side: s.side, layers: s.layers, inventoryUsd: s.inventoryUsd, holdHours: s.holdHours,
        entries: s.entries, naturalCloses: s.naturalCloses, legAborts: s.legAborts,
        cashNetUsd: s.cashNetUsd, expectedRebateUsd: s.expectedRebateUsd,
        netWithRebateUsd: s.netWithRebateUsd, mtmWithRebateUsd: s.mtmWithRebateUsd,
      })),
    };
  }

  function exportState(): string {
    const payload = JSON.stringify({
      schema: 1, policy: 'carry-v2', algoVersion: CARRY_ALGO_VERSION, startedAt, restarts, gapMs, ticks, lastContextAt,
      conservative: conservative.exportState(),
      ideal: ideal.exportState(),
    });
    if (Buffer.byteLength(payload) > 16 * 1024) {
      return JSON.stringify({
        schema: 1, policy: 'carry-v2', algoVersion: CARRY_ALGO_VERSION, startedAt, restarts, gapMs, ticks, lastContextAt,
        conservative: conservative.exportState(),
      });
    }
    return payload;
  }

  function importState(raw: string): boolean {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
      const o = parsed as Record<string, unknown>;
      // 升级拒绝旧 carry-v2 影子快照（缺 algoVersion），避免旧 5 层账本污染 carry-v3.5 影子指标。
      if (o.schema !== 1 || o.policy !== 'carry-v2' || o.algoVersion !== CARRY_ALGO_VERSION) return false;
      if (typeof o.startedAt !== 'number' || !timestamp(o.startedAt) || o.startedAt <= 0) return false;
      if (!safeIntIn(o.restarts, 0, 1e12) || !safeIntIn(o.gapMs, 0, 1e15) || !safeIntIn(o.ticks, 0, 1e15)) return false;
      if (o.lastContextAt !== null && !(typeof o.lastContextAt === 'number' && timestamp(o.lastContextAt) && o.lastContextAt > 0)) {
        return false;
      }
      const consPlan = conservative.prepareImport(o.conservative);
      if (!consPlan) return false;
      const hasIdeal = 'ideal' in o && o.ideal !== undefined;
      const idealPlan = hasIdeal ? ideal.prepareImport(o.ideal) : null;
      if (hasIdeal && !idealPlan) return false;
      // 全量预校验通过后一次性原子提交，杜绝半途异常遗留脏状态或 NaN。
      startedAt = o.startedAt;
      restarts = o.restarts + 1;
      gapMs = o.gapMs;
      ticks = o.ticks;
      lastContextAt = o.lastContextAt;
      conservative.applyImport(consPlan);
      if (idealPlan) ideal.applyImport(idealPlan);
      return true;
    } catch {
      return false;
    }
  }

  return { onTick, onGap, view, compactView, exportState, importState };
}

export type CarryV2Shadow = ReturnType<typeof createCarryV2Shadow>;

function sampleToLiveTick(row: Record<string, unknown>): LiveBookTick | null {
  const symRaw = typeof row.symbol === 'string' ? row.symbol : '';
  const match = /^xyz:([^|]+)\|entropy:([^|]+)$/.exec(symRaw);
  if (!match || match[1] !== match[2]) return null;
  const symbol = match[1];
  const observedAt = num(row.observedAt) ?? num(row.t);
  const aAt = num(row.aAt), bAt = num(row.bAt);
  const aBid0 = num(row.aBid0), aAsk0 = num(row.aAsk0), aBid1k = num(row.aBid1k), aAsk1k = num(row.aAsk1k);
  const bBid0 = num(row.bBid0), bAsk0 = num(row.bAsk0), bBid1k = num(row.bBid1k), bAsk1k = num(row.bAsk1k);
  if (observedAt === null || aAt === null || bAt === null
    || aBid0 === null || aAsk0 === null || aBid1k === null || aAsk1k === null
    || bBid0 === null || bAsk0 === null || bBid1k === null || bAsk1k === null) return null;
  const aFund = num(row.aFund), bFund = num(row.bFund);
  const aMark = num(row.aMark), bMark = num(row.bMark);
  const aOracle = num(row.aIndex), bOracle = num(row.bIndex);
  const ctxAt = num(row.ctxAt) ?? (aFund !== null || bFund !== null ? observedAt : null);
  const context: PairContext | null = ctxAt !== null ? {
    at: ctxAt, aMark, bMark, aOracle, bOracle, aFund, bFund,
    aIsolated: null, bIsolated: null, aGrowth: null, bGrowth: null,
  } : null;
  return {
    symbol, observedAt, aAt, bAt,
    aReceivedAt: num(row.aReceivedAt) ?? observedAt,
    bReceivedAt: num(row.bReceivedAt) ?? observedAt,
    aBid0, aAsk0, aBid0Sz: num(row.aBid0Sz) ?? 0, aAsk0Sz: num(row.aAsk0Sz) ?? 0, aBid1k, aAsk1k,
    bBid0, bAsk0, bBid0Sz: num(row.bBid0Sz) ?? 0, bAsk0Sz: num(row.bAsk0Sz) ?? 0, bBid1k, bAsk1k,
    book: row.bookSource === 'l2' ? 'l2' : 'l2Book',
    context,
  };
}

function hourlySharpe(hourlyEquities: number[]): number | null {
  if (hourlyEquities.length < 3) return null;
  const rets: number[] = [];
  for (let i = 1; i < hourlyEquities.length; i++) rets.push(hourlyEquities[i] - hourlyEquities[i - 1]);
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / (rets.length - 1);
  if (variance <= 1e-18) return null;
  return round4((mean / Math.sqrt(variance)) * Math.sqrt(24 * 365));
}

export function simulateCarryV2(input: CarryV2SimInput): CarryV2SimResult {
  const cfg = carryV2Config(input.config);
  const feeBps = input.feeBps ?? cfg.feeBps;
  const delayMs = input.delayMs ?? 150;

  const ratesBySymbol = new Map<string, Map<number, FundingPoint>>();
  const sortedRatesBySymbol = new Map<string, readonly FundingPoint[]>();
  const rawFunding = input.fundingBySymbol;
  if (rawFunding) {
    const entries = rawFunding instanceof Map ? [...rawFunding.entries()] : Object.entries(rawFunding);
    for (const [sym, pts] of entries) {
      const m = new Map<number, FundingPoint>();
      const sorted = [...pts].sort((a, b) => a.at - b.at);
      for (const p of sorted) m.set(p.at, p);
      ratesBySymbol.set(sym, m);
      sortedRatesBySymbol.set(sym, sorted);
    }
  }
  const gatePortfolio: Record<string, CarryV2GateCount> | undefined = input.collectGateSummary ? {} : undefined;
  const gateBySymbol: Record<string, Record<string, CarryV2GateCount>> | undefined = input.collectGateSummary
    ? Object.fromEntries(input.symbols.map(s => [s, {}]))
    : undefined;
  const hooks: LedgerRunnerHooks | undefined = (input.onTrade || input.onDecision || input.collectGateSummary)
    ? {
        onTrade: input.onTrade,
        onDecision: (input.onDecision || input.collectGateSummary)
          ? (sym, tick, dec) => {
              if (gatePortfolio && gateBySymbol) {
                const key = dec.gateDetail ?? dec.reason;
                const pass = dec.wouldPassEdge ? 1 : 0;
                const pAcc = gatePortfolio[key] ?? (gatePortfolio[key] = { total: 0, wouldPassEdge: 0 });
                pAcc.total++;
                pAcc.wouldPassEdge += pass;
                const sMap = gateBySymbol[sym] ?? (gateBySymbol[sym] = {});
                const sAcc = sMap[key] ?? (sMap[key] = { total: 0, wouldPassEdge: 0 });
                sAcc.total++;
                sAcc.wouldPassEdge += pass;
              }
              input.onDecision?.(sym, tick, dec);
            }
          : undefined,
      }
    : undefined;
  const runner = createLedgerRunner(input.name ?? 'carry-v2', input.symbols, cfg, feeBps, delayMs, ratesBySymbol, hooks);
  const rateCursor = new Map<string, number>();

  function latestKnownFunding(sym: string, at: number): FundingPoint | null {
    const arr = sortedRatesBySymbol.get(sym);
    if (!arr?.length) return null;
    let i = rateCursor.get(sym) ?? 0;
    while (i + 1 < arr.length && arr[i + 1].at <= at) i++;
    rateCursor.set(sym, i);
    // 严格因果：只取 <= at 的最近已知整点资金费率，绝不使用未来整点费率。
    return arr[i].at <= at ? arr[i] : null;
  }

  let from: number | null = null;
  let to: number | null = null;
  let nextHourMark = 0;
  const hourlyNoReb: number[] = [];
  const hourlyWithReb: number[] = [];

  for (const row of input.rows) {
    const at = row.observedAt;
    if (from === null || at < from) from = at;
    if (to === null || at > to) to = at;
    if (nextHourMark === 0) nextHourMark = (Math.floor(at / HOUR) + 1) * HOUR;
    while (at >= nextHourMark) {
      const snap = runner.view(nextHourMark);
      hourlyNoReb.push(snap.mtmNoRebateUsd);
      hourlyWithReb.push(snap.mtmWithRebateUsd);
      nextHourMark += HOUR;
    }
    if (row.kind === 'connect' || row.kind === 'disconnect') {
      runner.onGap(null, row.kind);
    } else if (row.kind === 'gap') {
      const sym = typeof row.symbol === 'string' ? row.symbol.split('|')[0].replace(/^xyz:/, '') : null;
      runner.onGap(sym || null, typeof row.reason === 'string' ? row.reason : 'gap');
    } else if (row.kind === 'sample') {
      const tick = sampleToLiveTick(row);
      if (!tick) continue;
      if (!tick.context) {
        const known = latestKnownFunding(tick.symbol, tick.observedAt);
        if (known) {
          tick.context = {
            at: known.at, aMark: null, bMark: null, aOracle: null, bOracle: null,
            aFund: known.aRate, bFund: known.bRate,
            aIsolated: null, bIsolated: null, aGrowth: null, bGrowth: null,
          };
        }
      } else if (tick.context.aFund === null || tick.context.bFund === null) {
        const known = latestKnownFunding(tick.symbol, tick.observedAt);
        if (known) {
          tick.context = {
            ...tick.context,
            aFund: tick.context.aFund ?? known.aRate,
            bFund: tick.context.bFund ?? known.bRate,
          };
        }
      }
      runner.onTick(tick, ratesBySymbol.get(tick.symbol));
    }
  }

  if (to !== null && input.forceCloseAtEnd !== false) {
    runner.forceCloseAll(to, ratesBySymbol);
  }
  const finalAt = to ?? Date.now();
  const ledger = runner.view(finalAt);
  hourlyNoReb.push(ledger.mtmNoRebateUsd);
  hourlyWithReb.push(ledger.mtmWithRebateUsd);

  const durationHours = from !== null && to !== null && to > from ? round4((to - from) / HOUR) : 0;
  const naturalCloseRate = ledger.entries > 0 ? round4(ledger.naturalCloses / ledger.entries) : null;
  const returnToDrawdownWithRebate = ledger.maxDrawdownWithRebateUsd > 1e-9
    ? round4(ledger.netWithRebateUsd / ledger.maxDrawdownWithRebateUsd)
    : null;
  const turnoverMultiple = ledger.equityUsd > 0 ? round4(ledger.turnoverUsd / ledger.equityUsd) : 0;

  return {
    policy: 'carry-v2',
    algoVersion: CARRY_ALGO_VERSION,
    config: carryV2Config({ ...cfg, feeBps }),
    feeBps,
    delayMs,
    from,
    to,
    durationHours,
    ledger,
    naturalCloseRate,
    returnToDrawdownWithRebate,
    sharpeWithRebate: hourlySharpe(hourlyWithReb),
    sharpeNoRebate: hourlySharpe(hourlyNoReb),
    turnoverMultiple,
    ...(gatePortfolio && gateBySymbol ? { gateSummary: { portfolio: gatePortfolio, bySymbol: gateBySymbol } } : {}),
  };
}
