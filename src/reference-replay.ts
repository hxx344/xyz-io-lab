import type { FundingPoint, ReferenceEvent, ReferenceSample as Sample } from './reference-types.ts';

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
