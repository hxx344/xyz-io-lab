import type {
  CarryV2Config, CarryV2Decision, CarryV2EstimatorSnapshot, CarryV2Layer, CarryV2LedgerView,
  CarryV2ShadowView, CarryV2Side, CarryV2SimInput, CarryV2SimResult, CarryV2SymbolView,
  FundingPoint, LiveBookTick, PairContext, ReferenceEvent, ReferenceSample as Sample,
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

// ==================== carry-v2 唯一真相源（只读纯算法，零网络/零密钥/零下单） ====================

export const EXPAND_SYMBOLS = [
  'NVDA', 'DRAM', 'SNDK', 'EWY', 'MU', 'SOXL', 'NBIS', 'SKHX', 'GOOGL', 'META', 'AAPL',
] as const;

export const CARRY_V2_DEFAULT: Readonly<CarryV2Config> = Object.freeze({
  ewmaHalfLifeMin: 240,
  warmupSamples: 30,
  warmupMs: 300_000,
  resetGapMs: 1_800_000,
  carryHours: 8,
  carryMaxBp: 3.0,
  m0Bp: 1.8,
  zOpen: 1.5,
  skewOpen: 0.80,
  t0Bp: 2.0,
  t0PosCarrySigmaMult: 0.8,
  tLayerStepBp: 0.30,
  decayPosBph: 0.05,
  decayNegBph: 0.35,
  floorPosBp: 0.3,
  floorNegBp: -1.0,
  confirmFrames: 2,
  minConfirmMs: 0,
  skewThresholdMs: 600,
  skewConfirmMs: 600,
  fastConfirmExcessBp: 2.0,
  fundingCushionEnabled: true,
  fundingWindowStartMin: 25,
  fundingWindowFullMin: 15,
  holdFundingWindowMin: 15,
  fundingCushionMaxBp: 4.0,
  holdFundingMinCarryBph: 0.15,
  negFundingReliefMaxBp: 2.0,
  maxLayers: 5,
  maxSymbolMarginShare: 0.25,
  bboDepthFraction: 0.70,
  maxIoSlip1kBp: 4.0,
  cashFloorBp: -0.5,
  xyzLimitCushionBp: 5.0,
  ioLimitCushionBp: 6.0,
  feeBps: 0.864,
  ioRebateRatio: 1.30,
  ioSelfRebateRatio: 0.80,
  ioReferralRebateRatio: 0.50,
  cbWindowMs: 60_000,
  cbThreshold: 4,
  cbCooldownMs: [15_000, 60_000, 300_000] as const,
  liqGuardPct: 12,
  liqReducePct: 8,
  clipMinUsd: 10,
  clipMaxUsd: 100,
  equityUsd: 2000,
});

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const round6 = (v: number) => Math.round(v * 1e6) / 1e6;
const round4 = (v: number) => Math.round(v * 1e4) / 1e4;
const num = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) ? v : null;

export function carryV2Config(override?: Partial<CarryV2Config>): CarryV2Config {
  return override ? { ...CARRY_V2_DEFAULT, ...override } : { ...CARRY_V2_DEFAULT };
}

export function carryV2Costs(feeBps = CARRY_V2_DEFAULT.feeBps, ioRebateRatio = CARRY_V2_DEFAULT.ioRebateRatio) {
  return {
    feeBps,
    ioRebateRatio,
    rtCashBp: 4 * feeBps,
    rtNetBp: 2 * feeBps * (2 - ioRebateRatio),
  };
}

export function carryV2FundingCushion(nowMs: number, carryBph: number, cfg: CarryV2Config = CARRY_V2_DEFAULT) {
  const mod = ((nowMs % HOUR) + HOUR) % HOUR;
  const msToFunding = HOUR - mod;
  const minsToSettle = msToFunding / 60_000;
  const span = Math.max(1e-6, cfg.fundingWindowStartMin - cfg.fundingWindowFullMin);
  const wSettle = cfg.fundingCushionEnabled
    ? clamp((cfg.fundingWindowStartMin - minsToSettle) / span, 0, 1)
    : 0;
  const kappaBp = clamp(cfg.carryHours * carryBph, -cfg.carryMaxBp, cfg.carryMaxBp);
  const settleCushionBp = clamp(wSettle * carryBph, -cfg.fundingCushionMaxBp, cfg.fundingCushionMaxBp);
  // 同一小时不重复计入：正方向取 max，负方向取 min。
  const effCarryCreditBp = carryBph >= 0
    ? Math.max(kappaBp, settleCushionBp)
    : Math.min(kappaBp, settleCushionBp);
  const inHoldWindow = cfg.fundingCushionEnabled && minsToSettle <= cfg.holdFundingWindowMin;
  const wHold = inHoldWindow ? (wSettle > 0 ? wSettle : 1) : 0;
  const imminentFundingBp = inHoldWindow && carryBph > cfg.holdFundingMinCarryBph
    ? clamp(wHold * carryBph, 0, cfg.fundingCushionMaxBp)
    : 0;
  const negFundingReliefBp = inHoldWindow && carryBph < -cfg.holdFundingMinCarryBph
    ? clamp(wHold * Math.abs(carryBph), 0, cfg.negFundingReliefMaxBp)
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

function effectiveClipAndPrices(tick: LiveBookTick, side: CarryV2Side, isOpen: boolean, cfg: CarryV2Config, fixedClipUsd?: number) {
  // 开仓 buyXyz => Buy XYZ (aAsk), Sell IO (bBid)；平仓 buyXyz => Sell XYZ (aBid), Buy IO (bAsk)
  const xyzBuy = isOpen ? side === 'buyXyz' : side === 'sellXyz';
  const ioBuy = !xyzBuy;
  const ioBboPx = ioBuy ? tick.bAsk0 : tick.bBid0;
  const ioBboSz = ioBuy ? tick.bAsk0Sz : tick.bBid0Sz;
  const xyzBboPx = xyzBuy ? tick.aAsk0 : tick.aBid0;
  const xyzBboSz = xyzBuy ? tick.aAsk0Sz : tick.aBid0Sz;
  const clipUsd = fixedClipUsd !== undefined
    ? fixedClipUsd
    : ioBboSz > 0
      ? clamp(cfg.bboDepthFraction * ioBboSz * ioBboPx, cfg.clipMinUsd, cfg.clipMaxUsd)
      : cfg.clipMaxUsd;
  const xyzPx = effectiveLegPrice(xyzBboPx, xyzBuy ? tick.aAsk1k : tick.aBid1k, xyzBboSz, clipUsd, xyzBuy);
  const ioPx = effectiveLegPrice(ioBboPx, ioBuy ? tick.bAsk1k : tick.bBid1k, ioBboSz, clipUsd, ioBuy);
  const execSpreadBp = xyzBuy ? (ioPx / xyzPx - 1) * 10_000 : (xyzPx / ioPx - 1) * 10_000;
  const walkXyzBp = Math.abs(xyzPx - xyzBboPx) / xyzBboPx * 10_000;
  const walkIoBp = Math.abs(ioPx - ioBboPx) / ioBboPx * 10_000;
  const xyzLimitPx = xyzBuy ? xyzBboPx * (1 + cfg.xyzLimitCushionBp / 10_000) : xyzBboPx * (1 - cfg.xyzLimitCushionBp / 10_000);
  const ioLimitPx = ioBuy ? ioBboPx * (1 + cfg.ioLimitCushionBp / 10_000) : ioBboPx * (1 - cfg.ioLimitCushionBp / 10_000);
  return {
    xyzBuy, ioBuy, clipUsd, xyzBboPx, ioBboPx, xyzPx, ioPx, execSpreadBp,
    walkBp: walkXyzBp + walkIoBp, xyzLimitPx, ioLimitPx,
  };
}

export interface CarryV2EvalContext {
  layers: readonly CarryV2Layer[];
  equityUsd?: number;
  allowOpen?: boolean;
  liqDistPct?: number | null;
  isIsolated?: boolean;
}

export interface CarryV2EstimatorPersisted {
  fairBasisBp: number | null;
  madBasisBp: number;
  samples: number;
  firstAt: number | null;
  lastAt: number | null;
  lastFillAAt: number;
  lastFillBAt: number;
  cbUntil: number | null;
  cbStage: number;
}

type CompactEstimatorTuple = [
  number | null, number, number, number | null, number | null, number, number, number | null, number,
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
  ];
}

function parseEstimatorState(raw: unknown): CarryV2EstimatorPersisted | null {
  let fairBasisBp: unknown, madBasisBp: unknown, samples: unknown, firstAt: unknown, lastAt: unknown;
  let lastFillAAt: unknown, lastFillBAt: unknown, cbUntil: unknown, cbStage: unknown;
  if (Array.isArray(raw)) {
    if (raw.length !== 9) return null;
    [fairBasisBp, madBasisBp, samples, firstAt, lastAt, lastFillAAt, lastFillBAt, cbUntil, cbStage] = raw;
  } else if (raw && typeof raw === 'object') {
    const o = raw as Record<string, unknown>;
    ({ fairBasisBp, madBasisBp, samples, firstAt, lastAt, lastFillAAt, lastFillBAt, cbUntil, cbStage } = o);
  } else {
    return null;
  }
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
  return {
    fairBasisBp, madBasisBp, samples, firstAt, lastAt, lastFillAAt, lastFillBAt, cbUntil, cbStage,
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

export function createCarryV2Estimator(symbol: string, override?: Partial<CarryV2Config>) {
  const cfg = carryV2Config(override);
  const costs = carryV2Costs(cfg.feeBps, cfg.ioRebateRatio);
  const tauMs = cfg.ewmaHalfLifeMin * 60_000;

  let fairBasisBp: number | null = null;
  let madBasisBp = 0;
  let samples = 0;
  let firstAt: number | null = null;
  let lastAt: number | null = null;
  let lastBasisBp: number | null = null;
  let lastBaRtBp: number | null = null;
  let lastCarryBuyBph = 0;
  let prevAAt = 0;
  let prevBAt = 0;

  let confirmKind: 'open' | 'close' | null = null;
  let confirmSide: CarryV2Side | null = null;
  let confirmCount = 0;
  let confirmSinceAt: number | null = null;

  let lastFillAAt = 0;
  let lastFillBAt = 0;
  let rejectTimes: number[] = [];
  let cbUntil: number | null = null;
  let cbStage = 0;

  function clearConfirm() {
    confirmKind = null;
    confirmSide = null;
    confirmCount = 0;
    confirmSinceAt = null;
  }

  function reset(full: boolean) {
    clearConfirm();
    if (full) {
      fairBasisBp = null;
      madBasisBp = 0;
      samples = 0;
      firstAt = null;
      lastAt = null;
      lastBasisBp = null;
      lastBaRtBp = null;
      prevAAt = 0;
      prevBAt = 0;
    }
  }

  function sigmaBp() {
    return Math.max(1.0, 1.4826 * madBasisBp);
  }

  function isWarmed(nowMs: number) {
    return fairBasisBp !== null && firstAt !== null && samples >= cfg.warmupSamples && nowMs - firstAt >= cfg.warmupMs;
  }

  function updateBasis(tick: LiveBookTick, m: CarryV2BookMetrics) {
    const t = tick.observedAt;
    if (lastAt !== null && t < lastAt) return;
    if (lastAt !== null && t - lastAt > cfg.resetGapMs) reset(true);
    const advanced = tick.aAt > prevAAt || tick.bAt > prevBAt || samples === 0;
    if (!advanced) return;
    if (fairBasisBp === null) {
      fairBasisBp = m.basisBp;
      madBasisBp = 0;
      firstAt = t;
      samples = 1;
    } else {
      const dt = Math.max(0, t - (lastAt ?? t));
      const alpha = dt > 0 ? 1 - Math.pow(2, -dt / tauMs) : 0;
      fairBasisBp = fairBasisBp + alpha * (m.basisBp - fairBasisBp);
      madBasisBp = madBasisBp + alpha * (Math.abs(m.basisBp - fairBasisBp) - madBasisBp);
      samples++;
    }
    lastAt = t;
    lastBasisBp = m.basisBp;
    lastBaRtBp = m.baRt;
    prevAAt = Math.max(prevAAt, tick.aAt);
    prevBAt = Math.max(prevBAt, tick.bAt);
  }

  function carryBuyBphOf(ctx: PairContext | null) {
    if (!ctx || !Number.isFinite(ctx.aFund) || !Number.isFinite(ctx.bFund) || ctx.aFund === null || ctx.bFund === null) {
      return 0;
    }
    return (ctx.bFund - ctx.aFund) * 10_000;
  }

  function checkConfirm(
    kind: 'open' | 'close', side: CarryV2Side, nowMs: number, skewMs: number, excessBp: number, advanced: boolean,
  ) {
    if (confirmKind === kind && confirmSide === side) {
      if (advanced) confirmCount++;
    } else {
      confirmKind = kind;
      confirmSide = side;
      confirmCount = 1;
      confirmSinceAt = nowMs;
    }
    const elapsedMs = confirmSinceAt !== null ? nowMs - confirmSinceAt : 0;
    const reqMs = skewMs > cfg.skewThresholdMs ? Math.max(cfg.minConfirmMs, cfg.skewConfirmMs) : cfg.minConfirmMs;
    const fastOk = skewMs <= cfg.skewThresholdMs && excessBp >= cfg.fastConfirmExcessBp && reqMs === 0;
    const ok = fastOk || (confirmCount >= cfg.confirmFrames && elapsedMs >= reqMs);
    return { ok, count: confirmCount, elapsedMs };
  }

  function hold(
    reason: CarryV2Decision['reason'],
    extra: Partial<CarryV2Decision> = {},
  ): CarryV2Decision {
    return {
      action: 'hold', reason, side: null, layerIndex: 0, clipUsd: 0,
      xyzRefPx: null, ioRefPx: null, xyzLimitPx: null, ioLimitPx: null,
      basisBp: lastBasisBp, fairBasisBp, sigmaBp: sigmaBp(), devBp: null,
      thresholdBp: null, execOpenBp: null, execCloseBp: null, edgeNetBp: null,
      carryBph: 0, carryCreditBp: 0, minsToSettle: 60, settleCushionBp: 0,
      imminentFundingBp: 0, holdingForFunding: false,
      baRtBp: lastBaRtBp, walkBp: null, ioSlip1kBp: null,
      confirmCount, confirmElapsedMs: 0,
      ...extra,
    };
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
    const sig = sigmaBp();
    const carryBuy = carryBuyBphOf(tick.context);
    lastCarryBuyBph = carryBuy;
    const layers = ctxState.layers;
    const count = layers.length;
    const warmed = isWarmed(t);
    const baseTiming = carryV2FundingCushion(t, count ? (layers[0].side === 'buyXyz' ? carryBuy : -carryBuy) : carryBuy, cfg);

    // 1. 逐仓强平距离紧急减仓（仅作用于 isolated/noCross 危险仓位，绝不误伤 cross 腿）
    const isolated = ctxState.isIsolated ?? Boolean(tick.context?.aIsolated || tick.context?.bIsolated);
    if (isolated && count > 0 && ctxState.liqDistPct != null && Number.isFinite(ctxState.liqDistPct) && ctxState.liqDistPct < cfg.liqReducePct) {
      const topLayer = layers[count - 1];
      const px = effectiveClipAndPrices(tick, topLayer.side, false, cfg, topLayer.clipUsd);
      if (mutateConfirm) clearConfirm();
      return {
        action: 'close', reason: 'liqguard', side: topLayer.side, layerIndex: count - 1, clipUsd: px.clipUsd,
        xyzRefPx: px.xyzBboPx, ioRefPx: px.ioBboPx, xyzLimitPx: px.xyzLimitPx, ioLimitPx: px.ioLimitPx,
        basisBp: m.basisBp, fairBasisBp, sigmaBp: sig, devBp: null, thresholdBp: null,
        execOpenBp: topLayer.execOpenBp, execCloseBp: px.execSpreadBp, edgeNetBp: null,
        carryBph: topLayer.side === 'buyXyz' ? carryBuy : -carryBuy,
        carryCreditBp: baseTiming.effCarryCreditBp,
        minsToSettle: baseTiming.minsToSettle, settleCushionBp: baseTiming.settleCushionBp,
        imminentFundingBp: baseTiming.imminentFundingBp, holdingForFunding: false,
        baRtBp: m.baRt, walkBp: px.walkBp,
        ioSlip1kBp: topLayer.side === 'buyXyz' ? m.slip1kIoSellXyz : m.slip1kIoBuyXyz,
        confirmCount: 0, confirmElapsedMs: 0,
      };
    }

    // 2. 新帧刷新门控（必须双腿出现严格更晚的源时间才发下一单）
    if (tick.aAt <= lastFillAAt || tick.bAt <= lastFillBAt) {
      return hold('refresh_wait', {
        basisBp: m.basisBp, baRtBp: m.baRt,
        minsToSettle: baseTiming.minsToSettle, settleCushionBp: baseTiming.settleCushionBp,
      });
    }

    // 3. 优先评估 LIFO 平仓（持仓即便在重预热期或停开期也允许平仓）
    if (count > 0) {
      const layer = layers[count - 1];
      const side = layer.side;
      const carryD = side === 'buyXyz' ? carryBuy : -carryBuy;
      const fc = carryV2FundingCushion(t, carryD, cfg);
      const px = effectiveClipAndPrices(tick, side, false, cfg, layer.clipUsd);
      const ageH = Math.max(0, (t - layer.entryAt) / HOUR);
      const fundingBp = layer.clipUsd > 0 ? layer.accruedFundingUsd / layer.clipUsd * 10_000 : 0;
      const edgeNetBp = layer.execOpenBp + px.execSpreadBp + fundingBp - costs.rtNetBp;
      const posCarry = carryD > 0.02;
      const baseT0 = posCarry && count === 1 && warmed
        ? Math.max(cfg.t0Bp, cfg.t0PosCarrySigmaMult * sig)
        : cfg.t0Bp;
      const decayBph = posCarry ? cfg.decayPosBph : cfg.decayNegBph;
      const floorBp = posCarry ? cfg.floorPosBp : cfg.floorNegBp;
      const baseCloseTarget = Math.max(floorBp, baseT0 - cfg.tLayerStepBp * (count - 1) - decayBph * ageH);
      const effCloseTarget = baseCloseTarget + fc.imminentFundingBp - fc.negFundingReliefBp;

      if (edgeNetBp >= effCloseTarget) {
        const excess = edgeNetBp - effCloseTarget;
        const conf = mutateConfirm
          ? checkConfirm('close', side, t, m.skewMs, excess, advanced)
          : { ok: false, count: confirmCount, elapsedMs: 0 };
        if (conf.ok) {
          if (mutateConfirm) clearConfirm();
          return {
            action: 'close', reason: 'close_confirmed', side, layerIndex: count - 1, clipUsd: px.clipUsd,
            xyzRefPx: px.xyzBboPx, ioRefPx: px.ioBboPx, xyzLimitPx: px.xyzLimitPx, ioLimitPx: px.ioLimitPx,
            basisBp: m.basisBp, fairBasisBp, sigmaBp: sig,
            devBp: fairBasisBp !== null ? (side === 'buyXyz' ? 1 : -1) * (m.basisBp - fairBasisBp) : null,
            thresholdBp: effCloseTarget, execOpenBp: layer.execOpenBp, execCloseBp: px.execSpreadBp, edgeNetBp,
            carryBph: carryD, carryCreditBp: fc.effCarryCreditBp,
            minsToSettle: fc.minsToSettle, settleCushionBp: fc.settleCushionBp,
            imminentFundingBp: fc.imminentFundingBp, holdingForFunding: false,
            baRtBp: m.baRt, walkBp: px.walkBp,
            ioSlip1kBp: side === 'buyXyz' ? m.slip1kIoSellXyz : m.slip1kIoBuyXyz,
            confirmCount: conf.count, confirmElapsedMs: conf.elapsedMs,
          };
        }
        return hold('confirming', {
          side, layerIndex: count - 1, basisBp: m.basisBp, baRtBp: m.baRt,
          thresholdBp: effCloseTarget, execOpenBp: layer.execOpenBp, execCloseBp: px.execSpreadBp, edgeNetBp,
          carryBph: carryD, carryCreditBp: fc.effCarryCreditBp,
          minsToSettle: fc.minsToSettle, settleCushionBp: fc.settleCushionBp,
          imminentFundingBp: fc.imminentFundingBp, holdingForFunding: false,
          confirmCount: conf.count, confirmElapsedMs: conf.elapsedMs,
        });
      }
      // 临近正套息整点：已达常规目标但暂留收资费
      if (fc.imminentFundingBp > 0 && edgeNetBp >= baseCloseTarget) {
        if (mutateConfirm && confirmKind === 'close') clearConfirm();
        return hold('holding_for_funding', {
          side, layerIndex: count - 1, basisBp: m.basisBp, baRtBp: m.baRt,
          thresholdBp: effCloseTarget, execOpenBp: layer.execOpenBp, execCloseBp: px.execSpreadBp, edgeNetBp,
          carryBph: carryD, carryCreditBp: fc.effCarryCreditBp,
          minsToSettle: fc.minsToSettle, settleCushionBp: fc.settleCushionBp,
          imminentFundingBp: fc.imminentFundingBp, holdingForFunding: true,
        });
      }
    }

    // 4. 开仓 / 加仓检查
    if (!warmed || fairBasisBp === null) {
      if (mutateConfirm) clearConfirm();
      return hold('warming', {
        basisBp: m.basisBp, baRtBp: m.baRt,
        minsToSettle: baseTiming.minsToSettle, settleCushionBp: baseTiming.settleCushionBp,
      });
    }
    if (ctxState.allowOpen === false) {
      if (mutateConfirm) clearConfirm();
      return hold('below_threshold', {
        basisBp: m.basisBp, baRtBp: m.baRt,
        minsToSettle: baseTiming.minsToSettle, settleCushionBp: baseTiming.settleCushionBp,
      });
    }
    if (cbUntil !== null && t < cbUntil) {
      if (mutateConfirm) clearConfirm();
      return hold('circuit', {
        basisBp: m.basisBp, baRtBp: m.baRt,
        minsToSettle: baseTiming.minsToSettle, settleCushionBp: baseTiming.settleCushionBp,
      });
    }
    if (isolated && ctxState.liqDistPct != null && Number.isFinite(ctxState.liqDistPct) && ctxState.liqDistPct < cfg.liqGuardPct) {
      if (mutateConfirm) clearConfirm();
      return hold('liqguard', {
        basisBp: m.basisBp, baRtBp: m.baRt,
        minsToSettle: baseTiming.minsToSettle, settleCushionBp: baseTiming.settleCushionBp,
      });
    }
    if (count >= cfg.maxLayers) {
      if (mutateConfirm) clearConfirm();
      return hold('max_layers', {
        side: layers[0].side, layerIndex: count, basisBp: m.basisBp, baRtBp: m.baRt,
        minsToSettle: baseTiming.minsToSettle, settleCushionBp: baseTiming.settleCushionBp,
      });
    }

    const rawDevBuy = m.basisBp - fairBasisBp;
    const candSide: CarryV2Side = count > 0 ? layers[0].side : rawDevBuy >= 0 ? 'buyXyz' : 'sellXyz';
    const d = candSide === 'buyXyz' ? 1 : -1;
    const devBp = d * rawDevBuy;
    const carryD = d * carryBuy;
    const fc = carryV2FundingCushion(t, carryD, cfg);
    const ioSlip1kBp = candSide === 'buyXyz' ? m.slip1kIoBuyXyz : m.slip1kIoSellXyz;

    if (ioSlip1kBp > cfg.maxIoSlip1kBp) {
      if (mutateConfirm) clearConfirm();
      return hold('slip1k_guard', {
        side: candSide, layerIndex: count, basisBp: m.basisBp, baRtBp: m.baRt, devBp,
        carryBph: carryD, carryCreditBp: fc.effCarryCreditBp, ioSlip1kBp,
        minsToSettle: fc.minsToSettle, settleCushionBp: fc.settleCushionBp,
      });
    }

    const px = effectiveClipAndPrices(tick, candSide, true, cfg);
    const equityUsd = ctxState.equityUsd ?? cfg.equityUsd;
    const usedMarginUsd = layers.reduce((sum, l) => sum + l.clipUsd, 0);
    if (equityUsd > 0 && usedMarginUsd + px.clipUsd > equityUsd * cfg.maxSymbolMarginShare + 1e-9) {
      if (mutateConfirm) clearConfirm();
      return hold('margin_cap', {
        side: candSide, layerIndex: count, clipUsd: px.clipUsd, basisBp: m.basisBp, baRtBp: m.baRt, devBp,
        carryBph: carryD, carryCreditBp: fc.effCarryCreditBp, ioSlip1kBp,
        minsToSettle: fc.minsToSettle, settleCushionBp: fc.settleCushionBp,
      });
    }

    // 开仓四重门控（含临近资费结算安全垫，不重复计算同一小时）
    const costBranch = m.baRt + px.walkBp + costs.rtNetBp + cfg.m0Bp - fc.effCarryCreditBp;
    const statBranch = Math.max(0.5 * sig, cfg.zOpen * sig - fc.settleCushionBp);
    const openThreshold = Math.max(costBranch, statBranch) + count * cfg.skewOpen * sig;

    if (devBp < openThreshold) {
      if (mutateConfirm) clearConfirm();
      return hold('below_threshold', {
        side: candSide, layerIndex: count, clipUsd: px.clipUsd, basisBp: m.basisBp, baRtBp: m.baRt,
        devBp, thresholdBp: openThreshold, execOpenBp: px.execSpreadBp, walkBp: px.walkBp, ioSlip1kBp,
        carryBph: carryD, carryCreditBp: fc.effCarryCreditBp,
        minsToSettle: fc.minsToSettle, settleCushionBp: fc.settleCushionBp,
      });
    }
    // 门控 2：结构/套息方向防逆势
    if (px.execSpreadBp + fc.effCarryCreditBp < 0) {
      if (mutateConfirm) clearConfirm();
      return hold('structural_gate', {
        side: candSide, layerIndex: count, clipUsd: px.clipUsd, basisBp: m.basisBp, baRtBp: m.baRt,
        devBp, thresholdBp: openThreshold, execOpenBp: px.execSpreadBp, walkBp: px.walkBp, ioSlip1kBp,
        carryBph: carryD, carryCreditBp: fc.effCarryCreditBp,
        minsToSettle: fc.minsToSettle, settleCushionBp: fc.settleCushionBp,
      });
    }
    // 门控 3：纯现金安全底线（含临近资费结算真实整点现金安全垫）
    const cashMarginBp = devBp - m.baRt - px.walkBp + fc.effCarryCreditBp - costs.rtCashBp;
    if (cashMarginBp < cfg.cashFloorBp) {
      if (mutateConfirm) clearConfirm();
      return hold('cash_floor', {
        side: candSide, layerIndex: count, clipUsd: px.clipUsd, basisBp: m.basisBp, baRtBp: m.baRt,
        devBp, thresholdBp: openThreshold, execOpenBp: px.execSpreadBp, walkBp: px.walkBp, ioSlip1kBp,
        carryBph: carryD, carryCreditBp: fc.effCarryCreditBp,
        minsToSettle: fc.minsToSettle, settleCushionBp: fc.settleCushionBp,
      });
    }
    // 门控 4：持续性确认（双腿同步时默认无人工延时，强信号可快速确认）
    const excessBp = devBp - openThreshold;
    const conf = mutateConfirm
      ? checkConfirm('open', candSide, t, m.skewMs, excessBp, advanced)
      : { ok: false, count: confirmCount, elapsedMs: 0 };
    if (!conf.ok) {
      return hold('confirming', {
        side: candSide, layerIndex: count, clipUsd: px.clipUsd, basisBp: m.basisBp, baRtBp: m.baRt,
        devBp, thresholdBp: openThreshold, execOpenBp: px.execSpreadBp, walkBp: px.walkBp, ioSlip1kBp,
        carryBph: carryD, carryCreditBp: fc.effCarryCreditBp,
        minsToSettle: fc.minsToSettle, settleCushionBp: fc.settleCushionBp,
        confirmCount: conf.count, confirmElapsedMs: conf.elapsedMs,
      });
    }
    if (mutateConfirm) clearConfirm();
    return {
      action: 'open', reason: 'open_confirmed', side: candSide, layerIndex: count, clipUsd: px.clipUsd,
      xyzRefPx: px.xyzBboPx, ioRefPx: px.ioBboPx, xyzLimitPx: px.xyzLimitPx, ioLimitPx: px.ioLimitPx,
      basisBp: m.basisBp, fairBasisBp, sigmaBp: sig, devBp, thresholdBp: openThreshold,
      execOpenBp: px.execSpreadBp, execCloseBp: null, edgeNetBp: cashMarginBp,
      carryBph: carryD, carryCreditBp: fc.effCarryCreditBp,
      minsToSettle: fc.minsToSettle, settleCushionBp: fc.settleCushionBp,
      imminentFundingBp: 0, holdingForFunding: false,
      baRtBp: m.baRt, walkBp: px.walkBp, ioSlip1kBp,
      confirmCount: conf.count, confirmElapsedMs: conf.elapsedMs,
    };
  }

  function step(tick: LiveBookTick, ctxState: CarryV2EvalContext): CarryV2Decision {
    const decision = evaluateOnly(tick, ctxState, true);
    // 严格无前视：仅在当帧决策完成后，才把本帧基差更新进因果 EWMA。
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

  // 绝不因常规 IOC 零成交触发；仅真实单腿成交或 oracleRejected 循环才计入熔断。
  function recordReject(nowMs: number, _kind: 'singleLeg' | 'oracle') {
    rejectTimes = rejectTimes.filter(at => nowMs - at <= cfg.cbWindowMs);
    rejectTimes.push(nowMs);
    if (rejectTimes.length >= cfg.cbThreshold) {
      const wait = cfg.cbCooldownMs[Math.min(cbStage, cfg.cbCooldownMs.length - 1)];
      cbUntil = Math.max(cbUntil ?? 0, nowMs + wait);
      cbStage = Math.min(cbStage + 1, cfg.cbCooldownMs.length - 1);
      rejectTimes = [];
      clearConfirm();
    }
  }

  function recordCleanFill() {
    cbStage = 0;
  }

  function snapshot(): CarryV2EstimatorSnapshot {
    return {
      symbol,
      warmed: lastAt !== null ? isWarmed(lastAt) : false,
      samples, firstAt, lastAt, fairBasisBp, madBasisBp, sigmaBp: sigmaBp(),
      basisBp: lastBasisBp, baRtBp: lastBaRtBp, carryBuyBph: lastCarryBuyBph,
      confirmKind, confirmSide, confirmCount, confirmSinceAt, cbUntil, cbStage,
    };
  }

  function exportState(): CarryV2EstimatorPersisted {
    return { fairBasisBp, madBasisBp, samples, firstAt, lastAt, lastFillAAt, lastFillBAt, cbUntil, cbStage };
  }

  function importState(saved: CarryV2EstimatorPersisted): boolean {
    const parsed = parseEstimatorState(saved);
    if (!parsed) return false;
    fairBasisBp = parsed.fairBasisBp;
    madBasisBp = parsed.madBasisBp;
    samples = parsed.samples;
    firstAt = parsed.firstAt;
    lastAt = parsed.lastAt;
    lastFillAAt = parsed.lastFillAAt;
    lastFillBAt = parsed.lastFillBAt;
    cbUntil = parsed.cbUntil;
    cbStage = parsed.cbStage;
    clearConfirm();
    return true;
  }

  return {
    symbol, config: cfg, costs, step, peek, updateBasis, markOrderBook,
    recordReject, recordCleanFill, reset, snapshot, exportState, importState,
  };
}

export type CarryV2Estimator = ReturnType<typeof createCarryV2Estimator>;

export function evaluateCarryV2Signal(estimator: CarryV2Estimator, tick: LiveBookTick, ctxState: CarryV2EvalContext) {
  return estimator.step(tick, ctxState);
}

// ==================== 24/7 只读影子账本 & 离线统一仿真引擎 ====================

interface PendingOrder {
  action: 'open' | 'close';
  side: CarryV2Side;
  triggeredAt: number;
  readyAt: number;
  expiresAt: number;
  clipUsd: number;
  xyzRefPx: number;
  ioRefPx: number;
  xyzLimitPx: number;
  ioLimitPx: number;
}

interface ShadowSymbolLedger {
  symbol: string;
  estimator: CarryV2Estimator;
  layers: CarryV2Layer[];
  pending: PendingOrder | null;
  lastTick: LiveBookTick | null;
  lastDecision: CarryV2Decision | null;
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
) {
  const effectiveCfg = carryV2Config({ ...cfg, feeBps });
  const list: ShadowSymbolLedger[] = symbols.map(symbol => ({
    symbol,
    estimator: createCarryV2Estimator(symbol, effectiveCfg),
    layers: [],
    pending: null,
    lastTick: null,
    lastDecision: null,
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
  let portPeakNo = 0, portDdNo = 0, portPeakWith = 0, portDdWith = 0;

  function unrealizedFor(st: ShadowSymbolLedger, tick: LiveBookTick | null): number {
    if (!st.layers.length || !tick) return 0;
    let total = 0;
    for (const l of st.layers) {
      const px = effectiveClipAndPrices(tick, l.side, false, effectiveCfg, l.clipUsd);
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
        } else if (tick?.context && tick.context.aFund !== null && tick.context.bFund !== null) {
          aRate = tick.context.aFund;
          bRate = tick.context.bFund;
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
    forced = false,
  ) {
    const px = effectiveClipAndPrices(tick, side, action === 'open', effectiveCfg, clipUsd);
    if (!forced && xyzLimitPx !== null && ioLimitPx !== null) {
      const xyzOk = px.xyzBuy ? px.xyzPx <= xyzLimitPx + 1e-12 : px.xyzPx >= xyzLimitPx - 1e-12;
      const ioOk = px.ioBuy ? px.ioPx <= ioLimitPx + 1e-12 : px.ioPx >= ioLimitPx - 1e-12;
      if (!xyzOk && !ioOk) return; // 双腿 IOC 零成交，不计熔断
      if (xyzOk !== ioOk) {
        // 单腿折损：立刻平掉已成单腿并触发熔断计数
        st.legAborts++;
        const qty = clipUsd / Math.max(px.xyzPx, px.ioPx);
        const legSpread = xyzOk ? Math.abs(tick.aAsk0 - tick.aBid0) : Math.abs(tick.bAsk0 - tick.bBid0);
        const legPx = xyzOk ? px.xyzPx : px.ioPx;
        const legVol = qty * legPx * 2;
        const legFee = legVol * feeBps / 10_000;
        st.grossUsd -= qty * legSpread;
        st.feesUsd += legFee;
        if (!xyzOk) st.ioFeesUsd += legFee;
        st.turnoverUsd += legVol;
        if (!xyzOk) st.ioTurnoverUsd += legVol;
        st.estimator.recordReject(tick.observedAt, 'singleLeg');
        st.estimator.markOrderBook(tick.aAt, tick.bAt);
        updateDrawdowns(st);
        return;
      }
    }

    if (action === 'open') {
      const qty = px.clipUsd / Math.max(px.xyzPx, px.ioPx);
      const xVol = qty * px.xyzPx;
      const iVol = qty * px.ioPx;
      const feeX = xVol * feeBps / 10_000;
      const feeI = iVol * feeBps / 10_000;
      const slipX = px.xyzBuy ? px.xyzPx - xyzRefPx : xyzRefPx - px.xyzPx;
      const slipI = px.ioBuy ? px.ioPx - ioRefPx : ioRefPx - px.ioPx;
      st.layers.push({
        id: nextLayerId++,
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
    } else if (st.layers.length) {
      const layer = st.layers.pop()!;
      const xVol = layer.qty * px.xyzPx;
      const iVol = layer.qty * px.ioPx;
      const feeX = xVol * feeBps / 10_000;
      const feeI = iVol * feeBps / 10_000;
      const pnl = layer.side === 'buyXyz'
        ? layer.qty * ((px.xyzPx - layer.xyzEntryPx) + (layer.ioEntryPx - px.ioPx))
        : layer.qty * ((layer.xyzEntryPx - px.xyzPx) + (px.ioPx - layer.ioEntryPx));
      const slipX = px.xyzBuy ? px.xyzPx - xyzRefPx : xyzRefPx - px.xyzPx;
      const slipI = px.ioBuy ? px.ioPx - ioRefPx : ioRefPx - px.ioPx;
      st.grossUsd += pnl;
      st.feesUsd += feeX + feeI;
      st.ioFeesUsd += feeI;
      if (!forced) st.execSlipUsd += layer.qty * (slipX + slipI);
      st.turnoverUsd += xVol + iVol;
      st.ioTurnoverUsd += iVol;
      if (forced) st.forcedCloses++;
      else st.naturalCloses++;
    }
    if (!forced) {
      st.estimator.markOrderBook(tick.aAt, tick.bAt);
      st.estimator.recordCleanFill();
    }
    updateDrawdowns(st);
  }

  function onTick(tick: LiveBookTick, rateMap?: ReadonlyMap<number, FundingPoint>) {
    const st = bySymbol.get(tick.symbol);
    if (!st) return;
    st.lastTick = tick;
    settleLayerFunding(st, tick.observedAt, tick, rateMap);

    // 若有在途延迟单，先在到达帧检查成交与限价
    if (st.pending) {
      if (tick.observedAt > st.pending.expiresAt) {
        st.pending = null;
      } else if (tick.observedAt >= st.pending.readyAt) {
        const order = st.pending;
        st.pending = null;
        executeFill(
          st, order.action, order.side, tick, order.clipUsd,
          order.xyzRefPx, order.ioRefPx, order.xyzLimitPx, order.ioLimitPx, false,
        );
      }
    }

    if (!st.pending) {
      const dec = st.estimator.step(tick, { layers: st.layers, equityUsd: effectiveCfg.equityUsd, allowOpen: true });
      st.lastDecision = dec;
      if ((dec.action === 'open' || dec.action === 'close') && dec.side && dec.xyzRefPx !== null && dec.ioRefPx !== null) {
        if (delayMs <= 0) {
          executeFill(
            st, dec.action, dec.side, tick, dec.clipUsd,
            dec.xyzRefPx, dec.ioRefPx, dec.xyzLimitPx, dec.ioLimitPx, false,
          );
        } else {
          st.pending = {
            action: dec.action,
            side: dec.side,
            triggeredAt: tick.observedAt,
            readyAt: tick.observedAt + delayMs,
            expiresAt: tick.observedAt + 2_000,
            clipUsd: dec.clipUsd,
            xyzRefPx: dec.xyzRefPx,
            ioRefPx: dec.ioRefPx,
            xyzLimitPx: dec.xyzLimitPx ?? dec.xyzRefPx,
            ioLimitPx: dec.ioLimitPx ?? dec.ioRefPx,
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
    } else if (symbol) {
      bySymbol.get(symbol)?.estimator.reset(false);
    } else {
      for (const st of list) st.estimator.reset(false);
    }
  }

  function forceCloseAll(untilMs: number, ratesBySymbol?: ReadonlyMap<string, ReadonlyMap<number, FundingPoint>>) {
    for (const st of list) {
      st.pending = null;
      if (!st.lastTick) continue;
      settleLayerFunding(st, untilMs, st.lastTick, ratesBySymbol?.get(st.symbol));
      while (st.layers.length) {
        const l = st.layers[st.layers.length - 1];
        const px = effectiveClipAndPrices(st.lastTick, l.side, false, effectiveCfg, l.clipUsd);
        executeFill(st, 'close', l.side, st.lastTick, l.clipUsd, px.xyzBboPx, px.ioBboPx, null, null, true);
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
    for (const st of list) {
      st.estimator.reset(true);
      st.layers = [];
      st.pending = null;
      st.entries = st.naturalCloses = st.forcedCloses = st.legAborts = 0;
      st.grossUsd = st.feesUsd = st.ioFeesUsd = st.fundingUsd = st.execSlipUsd = 0;
      st.turnoverUsd = st.ioTurnoverUsd = 0;
      st.peakNoRebate = st.ddNoRebate = st.peakWithRebate = st.ddWithRebate = 0;
    }
    for (const row of plan.rows) {
      row.st.estimator.importState(row.est);
      row.st.layers = row.layers;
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
        basisBp: s.basisBp, fairBasisBp: s.fairBasisBp, sigmaBp: s.sigmaBp,
        carryBuyBph: s.carryBuyBph, settleCushionBp: s.settleCushionBp, holdingForFunding: s.holdingForFunding,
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
      schema: 1, policy: 'carry-v2', startedAt, restarts, gapMs, ticks, lastContextAt,
      conservative: conservative.exportState(),
      ideal: ideal.exportState(),
    });
    if (Buffer.byteLength(payload) > 16 * 1024) {
      return JSON.stringify({
        schema: 1, policy: 'carry-v2', startedAt, restarts, gapMs, ticks, lastContextAt,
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
      if (o.schema !== 1 || o.policy !== 'carry-v2') return false;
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
  const runner = createLedgerRunner(input.name ?? 'carry-v2', input.symbols, cfg, feeBps, delayMs);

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
  };
}
