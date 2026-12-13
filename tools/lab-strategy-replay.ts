// 标准化离线策略回放与对标工具：直接复用 src/reference-replay.ts 生产级算法（零分叉），
// 输出双费率 × 多延迟 × r17 基线 vs carry-v2（含资费安全垫/跨整点留仓消融）与同期参考地址对照。
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LAB_SYMBOLS } from '../src/reference-capture.ts';
import { analyzeInventory } from '../src/reference-inventory.ts';
import {
  CARRY_V2_DEFAULT,
  EXPAND_SYMBOLS,
  carryV2Config,
  carryV2Costs,
  rollingBands,
  simulateCarryV2,
  type BandRow,
  type Bands,
} from '../src/reference-replay.ts';
import { SEGMENT } from '../src/reference-spool.ts';
import type {
  CarryV2Config,
  CarryV2Side,
  CarryV2SimResult,
  FundingPoint,
  ReferenceFill,
} from '../src/reference-types.ts';
import { readWindow, type LabRow } from './lab-archive.ts';
import { labHost } from './lab-host.ts';
import {
  dexCoinName,
  fetchFundingHistory,
  isBookOnlyGapReason,
  normalizeFundingHour,
} from './lab-window.ts';

const HOUR_MS = 3_600_000;
const DEFAULT_FEE_TIERS = [0.864, 0.8208] as const;
const DEFAULT_DELAYS_MS = [0, 150, 500, 1000] as const;
const DEFAULT_CLIP_USD = 100;
const DEFAULT_EQUITY_USD = CARRY_V2_DEFAULT.equityUsd;

const round6 = (v: number) => Math.round(v * 1e6) / 1e6;
const round4 = (v: number) => Math.round(v * 1e4) / 1e4;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const finiteNum = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) ? v : null;
const positiveNum = (v: number | null): v is number => v !== null && Number.isFinite(v) && v > 0;
const safeTs = (v: number) => Number.isSafeInteger(v) && v >= 0;

export type ReplayRow = Record<string, unknown> & { kind: string; observedAt: number };

export interface SymbolReplaySummary {
  symbol: string;
  entries: number;
  naturalCloses: number;
  forcedCloses: number;
  legAborts: number;
  openLayers: number;
  naturalCloseRate: number | null;
  grossUsd: number;
  fundingUsd: number;
  feesUsd: number;
  cashNetUsd: number;
  rebate130Usd: number;
  selfRebateUsd: number;
  referralRebateUsd: number;
  netWithRebateUsd: number;
  maxDrawdownNoRebateUsd: number;
  maxDrawdownWithRebateUsd: number;
}

export interface StrategyCellSummary {
  strategy: string;
  feeBps: number;
  delayMs: number;
  clipUsd: number;
  equityUsd: number;
  from: number | null;
  to: number | null;
  durationHours: number;
  entries: number;
  naturalCloses: number;
  forcedCloses: number;
  openLayers: number;
  naturalCloseRate: number | null;
  legAborts: number;
  grossUsd: number;
  fundingUsd: number;
  feesUsd: number;
  cashNetUsd: number;
  rebate130Usd: number;
  selfRebateUsd: number;
  referralRebateUsd: number;
  netWithRebateUsd: number;
  maxDrawdownNoRebateUsd: number;
  maxDrawdownWithRebateUsd: number;
  returnToDrawdownWithRebate: number | null;
  sharpeWithRebate: number | null;
  sharpeNoRebate: number | null;
  turnoverUsd: number;
  ioTurnoverUsd: number;
  turnoverMultiple: number;
  symbols: SymbolReplaySummary[];
}

export interface FundingCushionAblationRow {
  feeBps: number;
  delayMs: number;
  on: StrategyCellSummary;
  off: StrategyCellSummary;
  deltaEntries: number;
  deltaNaturalCloseRate: number | null;
  deltaFundingUsd: number;
  deltaCashNetUsd: number;
  deltaNetWithRebateUsd: number;
  deltaMaxDrawdownWithRebateUsd: number;
  deltaSharpeWithRebate: number | null;
}

export interface ReferenceSymbolBenchmark {
  symbol: string;
  fills: number;
  xyzFills: number;
  ioFills: number;
  matchedEvents: number;
  xyzNotionalUsd: number;
  ioNotionalUsd: number;
  xyzFeesUsd: number;
  ioFeesUsd: number;
  realizedPnlUsd: number;
  cashNetExclFundingUsd: number;
  rebate130Usd: number;
  netWithRebateExclFundingUsd: number;
}

export interface ReferenceAccountBenchmark {
  fills: number;
  otherSymbolFills: number;
  xyzFills: number;
  ioFills: number;
  matchedEvents: number;
  unmatchedFills: number;
  orders: { reduceOnly: number; regular: number; unknown: number };
  xyzNotionalUsd: number;
  ioNotionalUsd: number;
  totalNotionalUsd: number;
  xyzFeesUsd: number;
  ioFeesUsd: number;
  totalFeesUsd: number;
  realizedPnlUsd: number;
  cashNetExclFundingUsd: number;
  rebate130Usd: number;
  netWithRebateExclFundingUsd: number;
  note: string;
  bySymbol: ReferenceSymbolBenchmark[];
}

export interface FundingCoverageSummary {
  source: 'samples' | 'file' | 'api' | 'mixed' | 'none';
  samplePoints: number;
  externalPoints: number;
  mergedPoints: number;
  expectedHours: number;
  coveredBySymbol: Record<string, number>;
}

export interface StrategyReplayOptions {
  symbols: readonly string[];
  rows: readonly ReplayRow[];
  fundingBySymbol?: ReadonlyMap<string, readonly FundingPoint[]> | Readonly<Record<string, readonly FundingPoint[]>>;
  feeTiers?: readonly number[];
  delaysMs?: readonly number[];
  clipUsd?: number;
  equityUsd?: number;
  carryV2Config?: Partial<CarryV2Config>;
  includeConfirm3Check?: boolean;
  forceCloseAtEnd?: boolean;
  ioRebateRatio?: number;
}

export interface StrategyReplayReport {
  schema: 1;
  generatedAt: number;
  archiveDir: string | null;
  from: number | null;
  to: number | null;
  durationHours: number;
  totalRows: number;
  validSampleRows: number;
  symbols: string[];
  clipUsd: number;
  equityUsd: number;
  feeTiers: number[];
  delaysMs: number[];
  carryV2Config: CarryV2Config;
  funding: FundingCoverageSummary;
  matrix: StrategyCellSummary[];
  fundingCushionAblation: FundingCushionAblationRow[];
  referenceBenchmark: ReferenceAccountBenchmark;
}

// ==================== 资金费解析与归一化（官方 fundingHistory 实结优先，新分片整点前 aFund/bFund 补齐） ====================

export function normalizeFundingMap(
  source: ReadonlyMap<string, readonly FundingPoint[]> | Readonly<Record<string, readonly FundingPoint[]>> | undefined,
): Map<string, FundingPoint[]> {
  const out = new Map<string, FundingPoint[]>();
  if (!source) return out;
  const entries = source instanceof Map ? [...source.entries()] : Object.entries(source);
  for (const [sym, list] of entries) {
    if (!Array.isArray(list)) continue;
    const byHour = new Map<number, FundingPoint>();
    for (const p of list) {
      const at = normalizeFundingHour(p?.at);
      if (at !== null && Number.isFinite(p.aRate) && Number.isFinite(p.bRate)) {
        byHour.set(at, { at, aRate: p.aRate, bRate: p.bRate });
      }
    }
    if (byHour.size) out.set(sym, [...byHour.values()].sort((a, b) => a.at - b.at));
  }
  return out;
}

/**
 * 从 r18+ 新分片样本的 aFund / bFund 字段提取整点资金费估计值。
 * Hyperliquid 过整点即切换为下一小时预测费率，因此严禁采集整点之后（at > H）的样本，
 * 仅接受 [H - 300_000, H] 内最接近整点 H 的样本，且不将小时内较晚样本倒填回小时起点（零前视）。
 */
export function extractFundingFromSamples(
  rows: readonly ReplayRow[],
  symbols: readonly string[],
): Record<string, FundingPoint[]> {
  const wanted = new Set(symbols);
  const bySym = new Map<string, Map<number, { dist: number; point: FundingPoint }>>();
  for (const s of symbols) bySym.set(s, new Map());

  for (const row of rows) {
    if (row.kind !== 'sample') continue;
    const symRaw = typeof row.symbol === 'string' ? row.symbol : '';
    const m = /^xyz:([^|]+)\|entropy:([^|]+)$/.exec(symRaw);
    if (!m || m[1] !== m[2] || !wanted.has(m[1])) continue;
    const aFund = finiteNum(row.aFund);
    const bFund = finiteNum(row.bFund);
    if (aFund === null || bFund === null) continue;
    const at = finiteNum(row.ctxAt) ?? finiteNum(row.observedAt);
    if (at === null || !safeTs(at)) continue;

    // 仅取不晚于整点且距整点 <= 5 分钟的样本（[H - 300_000, H]）
    const settleHour = Math.ceil(at / HOUR_MS) * HOUR_MS;
    const dist = settleHour - at;
    if (dist < 0 || dist > 300_000) continue;

    const bucket = bySym.get(m[1])!;
    const prev = bucket.get(settleHour);
    if (!prev || dist < prev.dist) {
      bucket.set(settleHour, { dist, point: { at: settleHour, aRate: aFund, bRate: bFund } });
    }
  }

  const out: Record<string, FundingPoint[]> = {};
  for (const sym of symbols) {
    const map = bySym.get(sym)!;
    out[sym] = [...map.values()].map(v => v.point).sort((a, b) => a.at - b.at);
  }
  return out;
}

/**
 * 合并官方外部资金费（Hyperliquid fundingHistory 或离线实结文件）与分片内估算资金费。
 * 官方实结费率（externalFunding）始终优先；分片内 aFund/bFund 仅用于补齐官方缺失的整点。
 */
export function mergeFundingMaps(
  symbols: readonly string[],
  sampleFunding: Readonly<Record<string, readonly FundingPoint[]>>,
  externalFunding: ReadonlyMap<string, readonly FundingPoint[]> | Readonly<Record<string, readonly FundingPoint[]>> | undefined,
): Record<string, FundingPoint[]> {
  const ext = normalizeFundingMap(externalFunding);
  const samp = normalizeFundingMap(sampleFunding);
  const out: Record<string, FundingPoint[]> = {};
  for (const sym of symbols) {
    const merged = new Map<number, FundingPoint>();
    for (const p of samp.get(sym) ?? []) merged.set(p.at, p);
    for (const p of ext.get(sym) ?? []) merged.set(p.at, p);
    out[sym] = [...merged.values()].sort((a, b) => a.at - b.at);
  }
  return out;
}

/**
 * 支持两种离线资金费文件格式：
 * 1) 原生 FundingPoint 表：`{ "NVDA": [{ "at": 1797..., "aRate": ..., "bRate": ... }] }`
 * 2) 原始 fundingHistory 归档：`{ "NVDA": { "xyz": [{ "time", "fundingRate" }], "io": [...] } }`
 *    或 `{ "xyz:NVDA": [...], "io:NVDA": [...] }`
 */
export function loadFundingFile(
  filePath: string,
  symbols: readonly string[],
  from?: number,
  to?: number,
): Record<string, FundingPoint[]> {
  const raw = JSON.parse(readFileSync(resolve(filePath), 'utf8')) as Record<string, unknown>;
  const lo = from !== undefined ? Math.floor((from - HOUR_MS) / HOUR_MS) * HOUR_MS : -Infinity;
  const hi = to !== undefined ? Math.ceil((to + HOUR_MS) / HOUR_MS) * HOUR_MS : Infinity;
  const out: Record<string, FundingPoint[]> = {};

  function parseCoinRows(arr: unknown): Map<number, number> {
    const map = new Map<number, number>();
    if (!Array.isArray(arr)) return map;
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const t = Number(rec.time ?? rec.at);
      const r = Number(rec.fundingRate ?? rec.rate);
      const h = normalizeFundingHour(t);
      if (h !== null && h >= lo && h <= hi && Number.isFinite(r)) map.set(h, r);
    }
    return map;
  }

  for (const sym of symbols) {
    const entry = raw[sym];
    const points: FundingPoint[] = [];
    if (Array.isArray(entry)) {
      const byHour = new Map<number, FundingPoint>();
      for (const item of entry) {
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const h = normalizeFundingHour(Number(rec.at ?? rec.time));
        const aRate = Number(rec.aRate);
        const bRate = Number(rec.bRate);
        if (h !== null && h >= lo && h <= hi && Number.isFinite(aRate) && Number.isFinite(bRate)) {
          byHour.set(h, { at: h, aRate, bRate });
        }
      }
      points.push(...[...byHour.values()].sort((a, b) => a.at - b.at));
    } else if (entry && typeof entry === 'object') {
      const rec = entry as Record<string, unknown>;
      const aMap = parseCoinRows(rec.xyz ?? rec.a);
      const bMap = parseCoinRows(rec.io ?? rec.b);
      for (const h of [...aMap.keys()].sort((x, y) => x - y)) {
        const aRate = aMap.get(h);
        const bRate = bMap.get(h);
        if (aRate !== undefined && bRate !== undefined) points.push({ at: h, aRate, bRate });
      }
    } else {
      const aMap = parseCoinRows(raw[dexCoinName('xyz', sym)]);
      const bMap = parseCoinRows(raw[dexCoinName('io', sym)]);
      for (const h of [...aMap.keys()].sort((x, y) => x - y)) {
        const aRate = aMap.get(h);
        const bRate = bMap.get(h);
        if (aRate !== undefined && bRate !== undefined) points.push({ at: h, aRate, bRate });
      }
    }
    out[sym] = points;
  }
  return out;
}

// ==================== r17 基线回放（复用生产 rollingBands，与 carry-v2 严格同口径记账） ====================

interface R17Layer {
  side: CarryV2Side;
  entryAt: number;
  qty: number;
  clipUsd: number;
  xyzEntryPx: number;
  ioEntryPx: number;
  lastFundingHour: number;
}

interface R17Pending {
  action: 'open' | 'close';
  side: CarryV2Side;
  triggeredAt: number;
  readyAt: number;
  expiresAt: number;
  clipUsd: number;
  bands: Bands;
}

interface R17Quote {
  symbol: string;
  observedAt: number;
  aBid0: number; aAsk0: number; aBid0Sz: number; aAsk0Sz: number; aBid1k: number; aAsk1k: number;
  bBid0: number; bAsk0: number; bBid0Sz: number; bAsk0Sz: number; bBid1k: number; bAsk1k: number;
  aRef: number; bRef: number;
  aFund: number | null; bFund: number | null;
}

function parseR17Quote(row: ReplayRow): R17Quote | null {
  const symRaw = typeof row.symbol === 'string' ? row.symbol : '';
  const m = /^xyz:([^|]+)\|entropy:([^|]+)$/.exec(symRaw);
  if (!m || m[1] !== m[2]) return null;
  const observedAt = finiteNum(row.observedAt) ?? finiteNum(row.t);
  const aAt = finiteNum(row.aAt), bAt = finiteNum(row.bAt);
  const aBid0 = finiteNum(row.aBid0), aAsk0 = finiteNum(row.aAsk0), aBid1k = finiteNum(row.aBid1k), aAsk1k = finiteNum(row.aAsk1k);
  const bBid0 = finiteNum(row.bBid0), bAsk0 = finiteNum(row.bAsk0), bBid1k = finiteNum(row.bBid1k), bAsk1k = finiteNum(row.bAsk1k);
  if (observedAt === null || aAt === null || bAt === null
    || !safeTs(observedAt) || !safeTs(aAt) || !safeTs(bAt)
    || aAt > observedAt || bAt > observedAt
    || observedAt - Math.min(aAt, bAt) >= 2_000 || Math.abs(aAt - bAt) > 1_000) return null;
  if (!positiveNum(aBid0) || !positiveNum(aAsk0) || !positiveNum(aBid1k) || !positiveNum(aAsk1k)
    || !positiveNum(bBid0) || !positiveNum(bAsk0) || !positiveNum(bBid1k) || !positiveNum(bAsk1k)) return null;
  if (!(aBid1k <= aBid0 && aBid0 <= aAsk0 && aAsk0 <= aAsk1k)) return null;
  if (!(bBid1k <= bBid0 && bBid0 <= bAsk0 && bAsk0 <= bAsk1k)) return null;
  const aIdx = finiteNum(row.aIndex), bIdx = finiteNum(row.bIndex);
  const aMark = finiteNum(row.aMark), bMark = finiteNum(row.bMark);
  return {
    symbol: m[1], observedAt,
    aBid0, aAsk0, aBid0Sz: finiteNum(row.aBid0Sz) ?? 0, aAsk0Sz: finiteNum(row.aAsk0Sz) ?? 0, aBid1k, aAsk1k,
    bBid0, bAsk0, bBid0Sz: finiteNum(row.bBid0Sz) ?? 0, bAsk0Sz: finiteNum(row.bAsk0Sz) ?? 0, bBid1k, bAsk1k,
    aRef: positiveNum(aIdx) ? aIdx : positiveNum(aMark) ? aMark : (aBid0 + aAsk0) / 2,
    bRef: positiveNum(bIdx) ? bIdx : positiveNum(bMark) ? bMark : (bBid0 + bAsk0) / 2,
    aFund: finiteNum(row.aFund), bFund: finiteNum(row.bFund),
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

function r17FillPrices(q: R17Quote, side: CarryV2Side, isOpen: boolean, clipUsd: number) {
  const xyzBuy = isOpen ? side === 'buyXyz' : side === 'sellXyz';
  const ioBuy = !xyzBuy;
  const xyzPx = effectiveLegPrice(xyzBuy ? q.aAsk0 : q.aBid0, xyzBuy ? q.aAsk1k : q.aBid1k, xyzBuy ? q.aAsk0Sz : q.aBid0Sz, clipUsd, xyzBuy);
  const ioPx = effectiveLegPrice(ioBuy ? q.bAsk0 : q.bBid0, ioBuy ? q.bAsk1k : q.bBid1k, ioBuy ? q.bAsk0Sz : q.bBid0Sz, clipUsd, ioBuy);
  return { xyzPx, ioPx };
}

function hourlySharpe(hourlyEquities: readonly number[]): number | null {
  if (hourlyEquities.length < 3) return null;
  const rets: number[] = [];
  for (let i = 1; i < hourlyEquities.length; i++) rets.push(hourlyEquities[i] - hourlyEquities[i - 1]);
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / (rets.length - 1);
  if (variance <= 1e-18) return null;
  return round4((mean / Math.sqrt(variance)) * Math.sqrt(24 * 365));
}

export interface BaselineR17Input {
  symbols: readonly string[];
  rows: readonly ReplayRow[];
  fundingBySymbol?: ReadonlyMap<string, readonly FundingPoint[]> | Readonly<Record<string, readonly FundingPoint[]>>;
  feeBps?: number;
  delayMs?: number;
  clipUsd?: number;
  equityUsd?: number;
  ioRebateRatio?: number;
  ioSelfRebateRatio?: number;
  ioReferralRebateRatio?: number;
  forceCloseAtEnd?: boolean;
  name?: string;
  precomputedBands?: readonly (BandRow | null)[];
}

export function precomputeR17Bands(symbols: readonly string[], rows: readonly ReplayRow[]): (BandRow | null)[] {
  const tracker = rollingBands(symbols);
  const idxByKey = new Map(symbols.map((s, i) => [`xyz:${s}|entropy:${s}`, i]));
  const out: (BandRow | null)[] = new Array(rows.length).fill(null);
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    tracker.record(row);
    if (row.kind !== 'sample' || typeof row.symbol !== 'string') continue;
    const idx = idxByKey.get(row.symbol);
    if (idx === undefined) continue;
    const bandRow = tracker.view(row.observedAt).pairs[idx];
    if (bandRow && tracker.valid(bandRow) && bandRow.observedAt === row.observedAt
      && bandRow.sellXyz !== null && bandRow.buyXyz !== null) {
      out[i] = bandRow;
    }
  }
  return out;
}

/**
 * 生产级 r17（percentile-v1）基线回放：
 * 直接复用 src/reference-replay.ts 的 rollingBands（1h 分位数 p80/p93/p98）+ ladder/strategy.ts 的
 * 4bp 纯现金门槛与过零 LIFO 平仓，并采用与 simulateCarryV2 100% 相同的费用、资金费、130% 返佣、回撤与 Sharpe 口径。
 */
export function runBaselineR17(input: BaselineR17Input): StrategyCellSummary {
  const feeBps = input.feeBps ?? CARRY_V2_DEFAULT.feeBps;
  const delayMs = input.delayMs ?? 150;
  const clipUsd = input.clipUsd ?? DEFAULT_CLIP_USD;
  const equityUsd = input.equityUsd ?? DEFAULT_EQUITY_USD;
  const ioRebateRatio = input.ioRebateRatio ?? CARRY_V2_DEFAULT.ioRebateRatio;
  const ioSelfRebateRatio = input.ioSelfRebateRatio ?? CARRY_V2_DEFAULT.ioSelfRebateRatio;
  const ioReferralRebateRatio = input.ioReferralRebateRatio ?? CARRY_V2_DEFAULT.ioReferralRebateRatio;

  const precomputed = input.precomputedBands ?? precomputeR17Bands(input.symbols, input.rows);
  const normFunding = normalizeFundingMap(input.fundingBySymbol);
  const ratesBySymbol = new Map<string, Map<number, FundingPoint>>();
  for (const [sym, pts] of normFunding) {
    const m = new Map<number, FundingPoint>();
    for (const p of pts) m.set(p.at, p);
    ratesBySymbol.set(sym, m);
  }

  const list = input.symbols.map((symbol, idx) => ({
    symbol,
    idx,
    layers: [] as R17Layer[],
    activeBands: null as Bands | null,
    activeSide: null as CarryV2Side | null,
    closedInCycle: 0,
    pending: null as R17Pending | null,
    lastQuote: null as R17Quote | null,
    entries: 0,
    naturalCloses: 0,
    forcedCloses: 0,
    grossUsd: 0,
    feesUsd: 0,
    ioFeesUsd: 0,
    fundingUsd: 0,
    turnoverUsd: 0,
    ioTurnoverUsd: 0,
    peakNoRebate: 0,
    ddNoRebate: 0,
    peakWithRebate: 0,
    ddWithRebate: 0,
  }));
  const bySymbol = new Map(list.map(s => [s.symbol, s]));
  let portPeakNo = 0, portDdNo = 0, portPeakWith = 0, portDdWith = 0;

  function unrealizedFor(st: typeof list[number]): number {
    if (!st.layers.length || !st.lastQuote) return 0;
    let sum = 0;
    for (const l of st.layers) {
      const { xyzPx, ioPx } = r17FillPrices(st.lastQuote, l.side, false, l.clipUsd);
      sum += l.side === 'buyXyz'
        ? l.qty * ((xyzPx - l.xyzEntryPx) + (l.ioEntryPx - ioPx))
        : l.qty * ((l.xyzEntryPx - xyzPx) + (ioPx - l.ioEntryPx));
    }
    return sum;
  }

  function portfolioMtm() {
    let noReb = 0, withReb = 0;
    for (const st of list) {
      const u = unrealizedFor(st);
      const n = st.grossUsd + st.fundingUsd - st.feesUsd + u;
      noReb += n;
      withReb += n + st.ioFeesUsd * ioRebateRatio;
    }
    return { noReb, withReb };
  }

  function updateDrawdowns(st: typeof list[number]) {
    const u = unrealizedFor(st);
    const noReb = st.grossUsd + st.fundingUsd - st.feesUsd + u;
    const withReb = noReb + st.ioFeesUsd * ioRebateRatio;
    if (noReb > st.peakNoRebate) st.peakNoRebate = noReb;
    if (st.peakNoRebate - noReb > st.ddNoRebate) st.ddNoRebate = st.peakNoRebate - noReb;
    if (withReb > st.peakWithRebate) st.peakWithRebate = withReb;
    if (st.peakWithRebate - withReb > st.ddWithRebate) st.ddWithRebate = st.peakWithRebate - withReb;

    const p = portfolioMtm();
    if (p.noReb > portPeakNo) portPeakNo = p.noReb;
    if (portPeakNo - p.noReb > portDdNo) portDdNo = portPeakNo - p.noReb;
    if (p.withReb > portPeakWith) portPeakWith = p.withReb;
    if (portPeakWith - p.withReb > portDdWith) portDdWith = portPeakWith - p.withReb;
  }

  function settleFunding(st: typeof list[number], untilMs: number, q: R17Quote | null) {
    if (!st.layers.length) return;
    const rateMap = ratesBySymbol.get(st.symbol);
    for (const l of st.layers) {
      while (l.lastFundingHour > 0 && l.lastFundingHour <= untilMs) {
        const hourAt = l.lastFundingHour;
        const exact = rateMap?.get(hourAt);
        const aRate = exact ? exact.aRate : q?.aFund ?? null;
        const bRate = exact ? exact.bRate : q?.bFund ?? null;
        if (aRate !== null && bRate !== null && q) {
          const signedQty = l.side === 'buyXyz' ? l.qty : -l.qty;
          st.fundingUsd += signedQty * (q.bRef * bRate - q.aRef * aRate);
        }
        l.lastFundingHour += HOUR_MS;
      }
    }
  }

  function executeFill(
    st: typeof list[number],
    action: 'open' | 'close',
    side: CarryV2Side,
    q: R17Quote,
    orderClipUsd: number,
    bands: Bands | null,
    forced: boolean,
  ) {
    const { xyzPx, ioPx } = r17FillPrices(q, side, action === 'open', orderClipUsd);
    if (action === 'open') {
      const qty = orderClipUsd / Math.max(xyzPx, ioPx);
      const xVol = qty * xyzPx;
      const iVol = qty * ioPx;
      const feeX = xVol * feeBps / 10_000;
      const feeI = iVol * feeBps / 10_000;
      st.layers.push({
        side,
        entryAt: q.observedAt,
        qty,
        clipUsd: orderClipUsd,
        xyzEntryPx: xyzPx,
        ioEntryPx: ioPx,
        lastFundingHour: (Math.floor(q.observedAt / HOUR_MS) + 1) * HOUR_MS,
      });
      if (!st.activeBands && bands) st.activeBands = bands;
      if (!st.activeSide) st.activeSide = side;
      st.entries++;
      st.feesUsd += feeX + feeI;
      st.ioFeesUsd += feeI;
      st.turnoverUsd += xVol + iVol;
      st.ioTurnoverUsd += iVol;
    } else if (st.layers.length) {
      const layer = st.layers.pop()!;
      const xVol = layer.qty * xyzPx;
      const iVol = layer.qty * ioPx;
      const feeX = xVol * feeBps / 10_000;
      const feeI = iVol * feeBps / 10_000;
      const pnl = layer.side === 'buyXyz'
        ? layer.qty * ((xyzPx - layer.xyzEntryPx) + (layer.ioEntryPx - ioPx))
        : layer.qty * ((layer.xyzEntryPx - xyzPx) + (ioPx - layer.ioEntryPx));
      st.grossUsd += pnl;
      st.feesUsd += feeX + feeI;
      st.ioFeesUsd += feeI;
      st.turnoverUsd += xVol + iVol;
      st.ioTurnoverUsd += iVol;
      if (forced) {
        st.forcedCloses++;
      } else {
        st.naturalCloses++;
        st.closedInCycle++;
      }
      if (st.layers.length === 0) {
        st.activeBands = null;
        st.activeSide = null;
        st.closedInCycle = 0;
      }
    }
    updateDrawdowns(st);
  }

  let from: number | null = null;
  let to: number | null = null;
  let nextHourMark = 0;
  const hourlyNoReb: number[] = [];
  const hourlyWithReb: number[] = [];

  for (let rowIdx = 0; rowIdx < input.rows.length; rowIdx++) {
    const row = input.rows[rowIdx];
    const at = row.observedAt;
    if (from === null || at < from) from = at;
    if (to === null || at > to) to = at;
    if (nextHourMark === 0) nextHourMark = (Math.floor(at / HOUR_MS) + 1) * HOUR_MS;
    while (at >= nextHourMark) {
      const p = portfolioMtm();
      hourlyNoReb.push(p.noReb);
      hourlyWithReb.push(p.withReb);
      nextHourMark += HOUR_MS;
    }

    if (row.kind !== 'sample') continue;
    const q = parseR17Quote(row);
    if (!q) continue;
    const st = bySymbol.get(q.symbol);
    if (!st) continue;
    st.lastQuote = q;
    settleFunding(st, q.observedAt, q);

    if (st.pending) {
      if (q.observedAt > st.pending.expiresAt) {
        st.pending = null;
      } else if (q.observedAt >= st.pending.readyAt) {
        const order = st.pending;
        st.pending = null;
        executeFill(st, order.action, order.side, q, order.clipUsd, order.bands, false);
      }
    }

    if (!st.pending) {
      const bandRow = precomputed[rowIdx];
      if (bandRow && bandRow.sellXyz !== null && bandRow.buyXyz !== null) {
        // 1) 优先检查过零平仓（LIFO）
        if (st.layers.length > 0 && st.activeBands && st.activeSide) {
          const opp: CarryV2Side = st.activeSide === 'buyXyz' ? 'sellXyz' : 'buyXyz';
          const closeIdx = Math.min(st.closedInCycle, st.activeBands.close.length - 1);
          const closeEdge = bandRow[opp]!;
          if (closeEdge + 1e-10 >= st.activeBands.close[closeIdx]) {
            if (delayMs <= 0) {
              executeFill(st, 'close', st.activeSide, q, st.layers[st.layers.length - 1].clipUsd, st.activeBands, false);
            } else {
              st.pending = {
                action: 'close',
                side: st.activeSide,
                triggeredAt: q.observedAt,
                readyAt: q.observedAt + delayMs,
                expiresAt: q.observedAt + 2_000,
                clipUsd: st.layers[st.layers.length - 1].clipUsd,
                bands: st.activeBands,
              };
            }
          }
        } else if (bandRow.bands && bandRow.samples >= 30 && st.closedInCycle === 0) {
          // 2) 空仓开首层
          const bands = bandRow.bands;
          const side: CarryV2Side = bandRow.sellXyz > bandRow.buyXyz ? 'sellXyz' : 'buyXyz';
          const openEdge = bandRow[side]!;
          if (openEdge + 1e-10 >= bands.open[0] && (openEdge + bands.close[0]) * 9999 > 40000) {
            if (delayMs <= 0) {
              executeFill(st, 'open', side, q, clipUsd, bands, false);
            } else {
              st.pending = {
                action: 'open',
                side,
                triggeredAt: q.observedAt,
                readyAt: q.observedAt + delayMs,
                expiresAt: q.observedAt + 2_000,
                clipUsd,
                bands,
              };
            }
          }
        }
        // 3) 已有仓且本轮未平仓时，可沿同向继续加档至 3 档
        if (!st.pending && st.layers.length > 0 && st.activeBands && st.activeSide
          && st.closedInCycle === 0 && st.layers.length < st.activeBands.open.length) {
          const lvl = st.layers.length;
          const openEdge = bandRow[st.activeSide]!;
          if (openEdge + 1e-10 >= st.activeBands.open[lvl] && (openEdge + st.activeBands.close[0]) * 9999 > 40000) {
            if (delayMs <= 0) {
              executeFill(st, 'open', st.activeSide, q, clipUsd, st.activeBands, false);
            } else {
              st.pending = {
                action: 'open',
                side: st.activeSide,
                triggeredAt: q.observedAt,
                readyAt: q.observedAt + delayMs,
                expiresAt: q.observedAt + 2_000,
                clipUsd,
                bands: st.activeBands,
              };
            }
          }
        }
      }
    }
    updateDrawdowns(st);
  }

  if (to !== null && input.forceCloseAtEnd !== false) {
    for (const st of list) {
      st.pending = null;
      if (!st.lastQuote) continue;
      settleFunding(st, to, st.lastQuote);
      while (st.layers.length) {
        const l = st.layers[st.layers.length - 1];
        executeFill(st, 'close', l.side, st.lastQuote, l.clipUsd, st.activeBands, true);
      }
    }
  }

  const endMtm = portfolioMtm();
  hourlyNoReb.push(endMtm.noReb);
  hourlyWithReb.push(endMtm.withReb);

  let entries = 0, naturalCloses = 0, forcedCloses = 0, openLayers = 0;
  let grossUsd = 0, fundingUsd = 0, feesUsd = 0, ioFeesUsd = 0, turnoverUsd = 0, ioTurnoverUsd = 0;

  const symbols: SymbolReplaySummary[] = list.map(st => {
    const cashNet = st.grossUsd + st.fundingUsd - st.feesUsd;
    const rebate = st.ioFeesUsd * ioRebateRatio;
    const selfReb = st.ioFeesUsd * ioSelfRebateRatio;
    const refReb = st.ioFeesUsd * ioReferralRebateRatio;
    entries += st.entries;
    naturalCloses += st.naturalCloses;
    forcedCloses += st.forcedCloses;
    openLayers += st.layers.length;
    grossUsd += st.grossUsd;
    fundingUsd += st.fundingUsd;
    feesUsd += st.feesUsd;
    ioFeesUsd += st.ioFeesUsd;
    turnoverUsd += st.turnoverUsd;
    ioTurnoverUsd += st.ioTurnoverUsd;
    return {
      symbol: st.symbol,
      entries: st.entries,
      naturalCloses: st.naturalCloses,
      forcedCloses: st.forcedCloses,
      legAborts: 0,
      openLayers: st.layers.length,
      naturalCloseRate: st.entries > 0 ? round4(st.naturalCloses / st.entries) : null,
      grossUsd: round6(st.grossUsd),
      fundingUsd: round6(st.fundingUsd),
      feesUsd: round6(st.feesUsd),
      cashNetUsd: round6(cashNet),
      rebate130Usd: round6(rebate),
      selfRebateUsd: round6(selfReb),
      referralRebateUsd: round6(refReb),
      netWithRebateUsd: round6(cashNet + rebate),
      maxDrawdownNoRebateUsd: round6(st.ddNoRebate),
      maxDrawdownWithRebateUsd: round6(st.ddWithRebate),
    };
  });

  const cashNetUsd = grossUsd + fundingUsd - feesUsd;
  const rebate130Usd = ioFeesUsd * ioRebateRatio;
  const selfRebateUsd = ioFeesUsd * ioSelfRebateRatio;
  const referralRebateUsd = ioFeesUsd * ioReferralRebateRatio;
  const netWithRebateUsd = cashNetUsd + rebate130Usd;
  const durationHours = from !== null && to !== null && to > from ? round4((to - from) / HOUR_MS) : 0;

  return {
    strategy: input.name ?? 'r17',
    feeBps,
    delayMs,
    clipUsd,
    equityUsd,
    from,
    to,
    durationHours,
    entries,
    naturalCloses,
    forcedCloses,
    openLayers,
    naturalCloseRate: entries > 0 ? round4(naturalCloses / entries) : null,
    legAborts: 0,
    grossUsd: round6(grossUsd),
    fundingUsd: round6(fundingUsd),
    feesUsd: round6(feesUsd),
    cashNetUsd: round6(cashNetUsd),
    rebate130Usd: round6(rebate130Usd),
    selfRebateUsd: round6(selfRebateUsd),
    referralRebateUsd: round6(referralRebateUsd),
    netWithRebateUsd: round6(netWithRebateUsd),
    maxDrawdownNoRebateUsd: round6(portDdNo),
    maxDrawdownWithRebateUsd: round6(portDdWith),
    returnToDrawdownWithRebate: portDdWith > 1e-9 ? round4(netWithRebateUsd / portDdWith) : null,
    sharpeWithRebate: hourlySharpe(hourlyWithReb),
    sharpeNoRebate: hourlySharpe(hourlyNoReb),
    turnoverUsd: round4(turnoverUsd),
    ioTurnoverUsd: round4(ioTurnoverUsd),
    turnoverMultiple: equityUsd > 0 ? round4(turnoverUsd / equityUsd) : 0,
    symbols,
  };
}

function carryResultToSummary(strategy: string, res: CarryV2SimResult): StrategyCellSummary {
  const l = res.ledger;
  return {
    strategy,
    feeBps: res.feeBps,
    delayMs: res.delayMs,
    clipUsd: res.config.clipMaxUsd,
    equityUsd: l.equityUsd,
    from: res.from,
    to: res.to,
    durationHours: res.durationHours,
    entries: l.entries,
    naturalCloses: l.naturalCloses,
    forcedCloses: l.forcedCloses,
    openLayers: l.openLayers,
    naturalCloseRate: res.naturalCloseRate,
    legAborts: l.legAborts,
    grossUsd: l.grossUsd,
    fundingUsd: l.fundingUsd,
    feesUsd: l.feesUsd,
    cashNetUsd: l.cashNetUsd,
    rebate130Usd: l.expectedRebateUsd,
    selfRebateUsd: l.selfRebateUsd,
    referralRebateUsd: l.referralRebateUsd,
    netWithRebateUsd: l.netWithRebateUsd,
    maxDrawdownNoRebateUsd: l.maxDrawdownNoRebateUsd,
    maxDrawdownWithRebateUsd: l.maxDrawdownWithRebateUsd,
    returnToDrawdownWithRebate: res.returnToDrawdownWithRebate,
    sharpeWithRebate: res.sharpeWithRebate,
    sharpeNoRebate: res.sharpeNoRebate,
    turnoverUsd: l.turnoverUsd,
    ioTurnoverUsd: l.ioTurnoverUsd,
    turnoverMultiple: res.turnoverMultiple,
    symbols: l.symbols.map(s => ({
      symbol: s.symbol,
      entries: s.entries,
      naturalCloses: s.naturalCloses,
      forcedCloses: s.forcedCloses,
      legAborts: s.legAborts,
      openLayers: s.layers,
      naturalCloseRate: s.entries > 0 ? round4(s.naturalCloses / s.entries) : null,
      grossUsd: s.grossUsd,
      fundingUsd: s.fundingUsd,
      feesUsd: s.feesUsd,
      cashNetUsd: s.cashNetUsd,
      rebate130Usd: s.expectedRebateUsd,
      selfRebateUsd: s.selfRebateUsd,
      referralRebateUsd: s.referralRebateUsd,
      netWithRebateUsd: s.netWithRebateUsd,
      maxDrawdownNoRebateUsd: s.maxDrawdownNoRebateUsd,
      maxDrawdownWithRebateUsd: s.maxDrawdownWithRebateUsd,
    })),
  };
}

// ==================== 同期参考地址（0xde2f...5106）成交基准汇总 ====================

export function summarizeReferenceFills(
  rows: readonly ReplayRow[],
  symbols: readonly string[],
  ioRebateRatio = CARRY_V2_DEFAULT.ioRebateRatio,
): ReferenceAccountBenchmark {
  const wanted = new Set(symbols);
  const flags = new Map<string, boolean | null>();
  const seen = new Map<string, number>();
  const fills: ReferenceFill[] = [];
  let otherSymbolFills = 0;

  type SymAcc = {
    fills: number; xyzFills: number; ioFills: number;
    xyzNotionalUsd: number; ioNotionalUsd: number;
    xyzFeesUsd: number; ioFeesUsd: number; ioPosFeesUsd: number;
    realizedPnlUsd: number;
  };
  const bySym = new Map<string, SymAcc>(symbols.map(s => [s, {
    fills: 0, xyzFills: 0, ioFills: 0, xyzNotionalUsd: 0, ioNotionalUsd: 0,
    xyzFeesUsd: 0, ioFeesUsd: 0, ioPosFeesUsd: 0, realizedPnlUsd: 0,
  }]));

  let prevAt = -1;
  for (const row of rows) {
    if (row.observedAt < prevAt) flags.clear();
    prevAt = row.observedAt;
    if (row.kind === 'connect' || row.kind === 'disconnect') {
      flags.clear();
      continue;
    }
    if (row.kind === 'gap') {
      if (!isBookOnlyGapReason(row.reason)) flags.clear();
      continue;
    }
    if (row.kind !== 'order' && row.kind !== 'fill') continue;
    const coin = typeof row.coin === 'string' ? row.coin : '';
    const oid = finiteNum(row.oid);
    if (!coin || oid === null) continue;
    const key = `${coin}:${oid}`;
    if (row.kind === 'order') {
      if (typeof row.reduceOnly === 'boolean') {
        flags.set(key, flags.has(key) && flags.get(key) !== row.reduceOnly ? null : row.reduceOnly);
      }
      continue;
    }
    if (row.isSnapshot !== false) continue;
    const tid = finiteNum(row.tid);
    const at = finiteNum(row.at);
    const price = finiteNum(row.price);
    const qty = finiteNum(row.qty);
    const pos = finiteNum(row.pos);
    const feeUsd = finiteNum(row.feeUsd);
    const realizedPnlUsd = finiteNum(row.realizedPnlUsd);
    const side = row.side === 'buy' || row.side === 'sell' ? row.side : null;
    if (tid === null || at === null || price === null || qty === null || pos === null
      || feeUsd === null || realizedPnlUsd === null || !side) continue;
    const id = `${coin}:${tid}`;
    if (seen.has(id)) continue;
    seen.set(id, at);

    const m = /^(xyz|io):(.+)$/.exec(coin);
    if (!m) { otherSymbolFills++; continue; }
    const dex = m[1];
    const sym = m[2];
    if (!wanted.has(sym)) { otherSymbolFills++; continue; }

    fills.push({
      coin, at: row.observedAt, oid, tid, price, qty, side, pos, feeUsd, realizedPnlUsd,
      reduceOnly: flags.get(key) ?? null,
    });
    const acc = bySym.get(sym)!;
    const notional = Math.abs(qty) * price;
    acc.fills++;
    if (dex === 'xyz') {
      acc.xyzFills++;
      acc.xyzNotionalUsd += notional;
      acc.xyzFeesUsd += feeUsd;
    } else {
      acc.ioFills++;
      acc.ioNotionalUsd += notional;
      acc.ioFeesUsd += feeUsd;
      if (feeUsd > 0) acc.ioPosFeesUsd += feeUsd;
    }
    acc.realizedPnlUsd += realizedPnlUsd;
  }

  const inv = analyzeInventory(fills, []);
  let totalFills = 0, xyzFills = 0, ioFills = 0, matchedEvents = 0, unmatchedFills = 0;
  let xyzNotionalUsd = 0, ioNotionalUsd = 0, xyzFeesUsd = 0, ioFeesUsd = 0, ioPosFeesUsd = 0, realizedPnlUsd = 0;

  const bySymbol: ReferenceSymbolBenchmark[] = symbols.map(sym => {
    const acc = bySym.get(sym)!;
    const stats = inv.summary.bySymbol[sym];
    const ev = stats?.events;
    const matched = ev ? ev.open + ev.add + ev.reduce + ev.close + ev.flip : 0;
    const unmatched = stats?.unmatchedFills ?? 0;
    const cashNet = acc.realizedPnlUsd - (acc.xyzFeesUsd + acc.ioFeesUsd);
    const rebate130 = acc.ioPosFeesUsd * ioRebateRatio;
    totalFills += acc.fills;
    xyzFills += acc.xyzFills;
    ioFills += acc.ioFills;
    matchedEvents += matched;
    unmatchedFills += unmatched;
    xyzNotionalUsd += acc.xyzNotionalUsd;
    ioNotionalUsd += acc.ioNotionalUsd;
    xyzFeesUsd += acc.xyzFeesUsd;
    ioFeesUsd += acc.ioFeesUsd;
    ioPosFeesUsd += acc.ioPosFeesUsd;
    realizedPnlUsd += acc.realizedPnlUsd;
    return {
      symbol: sym,
      fills: acc.fills,
      xyzFills: acc.xyzFills,
      ioFills: acc.ioFills,
      matchedEvents: matched,
      xyzNotionalUsd: round4(acc.xyzNotionalUsd),
      ioNotionalUsd: round4(acc.ioNotionalUsd),
      xyzFeesUsd: round6(acc.xyzFeesUsd),
      ioFeesUsd: round6(acc.ioFeesUsd),
      realizedPnlUsd: round6(acc.realizedPnlUsd),
      cashNetExclFundingUsd: round6(cashNet),
      rebate130Usd: round6(rebate130),
      netWithRebateExclFundingUsd: round6(cashNet + rebate130),
    };
  });

  const totalFeesUsd = xyzFeesUsd + ioFeesUsd;
  const cashNetExclFundingUsd = realizedPnlUsd - totalFeesUsd;
  const rebate130Usd = ioPosFeesUsd * ioRebateRatio;

  return {
    fills: totalFills,
    otherSymbolFills,
    xyzFills,
    ioFills,
    matchedEvents,
    unmatchedFills,
    orders: inv.summary.orders,
    xyzNotionalUsd: round4(xyzNotionalUsd),
    ioNotionalUsd: round4(ioNotionalUsd),
    totalNotionalUsd: round4(xyzNotionalUsd + ioNotionalUsd),
    xyzFeesUsd: round6(xyzFeesUsd),
    ioFeesUsd: round6(ioFeesUsd),
    totalFeesUsd: round6(totalFeesUsd),
    realizedPnlUsd: round6(realizedPnlUsd),
    cashNetExclFundingUsd: round6(cashNetExclFundingUsd),
    rebate130Usd: round6(rebate130Usd),
    netWithRebateExclFundingUsd: round6(cashNetExclFundingUsd + rebate130Usd),
    note: totalFills === 0
      ? '该时段归档内未录到目标品种的参考地址实时成交'
      : '来自 WS 实录成交（不含参考地址未平仓浮盈与整点资金费流水），返佣按正向 IO 实付手续费 × 130% 估算',
    bySymbol,
  };
}

// ==================== 统一离线仿真主入口（纯函数，零网络，便于单测） ====================

export function runStrategyReplay(
  options: StrategyReplayOptions,
  meta: { archiveDir?: string | null; fundingSource?: FundingCoverageSummary['source']; sampleFundingPoints?: number; externalFundingPoints?: number } = {},
): StrategyReplayReport {
  const symbols = [...options.symbols];
  if (!symbols.length || new Set(symbols).size !== symbols.length
    || symbols.some(s => !/^[A-Za-z0-9._-]{1,32}$/.test(s))) {
    throw new RangeError('无效标的列表');
  }
  const feeTiers = [...(options.feeTiers ?? DEFAULT_FEE_TIERS)];
  const delaysMs = [...(options.delaysMs ?? DEFAULT_DELAYS_MS)];
  const clipUsd = options.clipUsd ?? DEFAULT_CLIP_USD;
  const equityUsd = options.equityUsd ?? DEFAULT_EQUITY_USD;
  const ioRebateRatio = options.ioRebateRatio ?? CARRY_V2_DEFAULT.ioRebateRatio;

  if (!feeTiers.length || feeTiers.some(f => !Number.isFinite(f) || f < 0 || f > 100)) {
    throw new RangeError('无效费率档位');
  }
  if (!delaysMs.length || delaysMs.some(d => !Number.isSafeInteger(d) || d < 0 || d > 60_000)) {
    throw new RangeError('无效延迟档位');
  }
  if (!Number.isFinite(clipUsd) || clipUsd <= 0 || clipUsd > 10_000) {
    throw new RangeError('无效单片金额 clipUsd');
  }
  if (!Number.isFinite(equityUsd) || equityUsd <= 0) {
    throw new RangeError('无效资金规模 equityUsd');
  }

  const baseCfg = carryV2Config({
    ...options.carryV2Config,
    clipMaxUsd: clipUsd,
    clipMinUsd: Math.min(options.carryV2Config?.clipMinUsd ?? CARRY_V2_DEFAULT.clipMinUsd, clipUsd),
    equityUsd,
    ioRebateRatio,
  });

  const sampleFunding = extractFundingFromSamples(options.rows, symbols);
  const mergedFunding = mergeFundingMaps(symbols, sampleFunding, options.fundingBySymbol);

  let from: number | null = null;
  let to: number | null = null;
  let validSampleRows = 0;
  for (const row of options.rows) {
    if (from === null || row.observedAt < from) from = row.observedAt;
    if (to === null || row.observedAt > to) to = row.observedAt;
    if (row.kind === 'sample') validSampleRows++;
  }
  const durationHours = from !== null && to !== null && to > from ? round4((to - from) / HOUR_MS) : 0;

  const samplePtsCount = meta.sampleFundingPoints ?? Object.values(sampleFunding).reduce((n, a) => n + a.length, 0);
  const extPtsCount = meta.externalFundingPoints ?? [...normalizeFundingMap(options.fundingBySymbol).values()].reduce((n, a) => n + a.length, 0);
  const mergedPtsCount = Object.values(mergedFunding).reduce((n, a) => n + a.length, 0);
  const expectedHours = from !== null && to !== null && to > from
    ? Math.max(0, Math.floor(to / HOUR_MS) - Math.floor(from / HOUR_MS) + 1)
    : 0;
  const coveredBySymbol: Record<string, number> = {};
  for (const sym of symbols) coveredBySymbol[sym] = mergedFunding[sym]?.length ?? 0;
  const fundingSource: FundingCoverageSummary['source'] = meta.fundingSource
    ?? (samplePtsCount > 0 && extPtsCount > 0 ? 'mixed'
      : samplePtsCount > 0 ? 'samples'
      : extPtsCount > 0 ? 'file'
      : 'none');

  const matrix: StrategyCellSummary[] = [];
  const fundingCushionAblation: FundingCushionAblationRow[] = [];
  const precomputedR17Bands = precomputeR17Bands(symbols, options.rows);

  for (const feeBps of feeTiers) {
    for (const delayMs of delaysMs) {
      const r17 = runBaselineR17({
        symbols,
        rows: options.rows,
        fundingBySymbol: mergedFunding,
        feeBps,
        delayMs,
        clipUsd,
        equityUsd,
        ioRebateRatio,
        forceCloseAtEnd: options.forceCloseAtEnd,
        name: 'r17',
        precomputedBands: precomputedR17Bands,
      });
      const cv2On = carryResultToSummary('carry-v2', simulateCarryV2({
        symbols,
        rows: options.rows,
        fundingBySymbol: mergedFunding,
        config: { ...baseCfg, fundingCushionEnabled: true },
        feeBps,
        delayMs,
        forceCloseAtEnd: options.forceCloseAtEnd,
        name: 'carry-v2',
      }));
      const cv2Off = carryResultToSummary('carry-v2-nocush', simulateCarryV2({
        symbols,
        rows: options.rows,
        fundingBySymbol: mergedFunding,
        config: { ...baseCfg, fundingCushionEnabled: false },
        feeBps,
        delayMs,
        forceCloseAtEnd: options.forceCloseAtEnd,
        name: 'carry-v2-nocush',
      }));

      matrix.push(r17, cv2On, cv2Off);

      if (options.includeConfirm3Check) {
        const cv2Cf3 = carryResultToSummary('carry-v2-cf3', simulateCarryV2({
          symbols,
          rows: options.rows,
          fundingBySymbol: mergedFunding,
          config: { ...baseCfg, fundingCushionEnabled: true, openConfirmFrames: 3, confirmFrames: 3 },
          feeBps,
          delayMs,
          forceCloseAtEnd: options.forceCloseAtEnd,
          name: 'carry-v2-cf3',
        }));
        matrix.push(cv2Cf3);
      }

      fundingCushionAblation.push({
        feeBps,
        delayMs,
        on: cv2On,
        off: cv2Off,
        deltaEntries: cv2On.entries - cv2Off.entries,
        deltaNaturalCloseRate: cv2On.naturalCloseRate !== null && cv2Off.naturalCloseRate !== null
          ? round4(cv2On.naturalCloseRate - cv2Off.naturalCloseRate) : null,
        deltaFundingUsd: round6(cv2On.fundingUsd - cv2Off.fundingUsd),
        deltaCashNetUsd: round6(cv2On.cashNetUsd - cv2Off.cashNetUsd),
        deltaNetWithRebateUsd: round6(cv2On.netWithRebateUsd - cv2Off.netWithRebateUsd),
        deltaMaxDrawdownWithRebateUsd: round6(cv2On.maxDrawdownWithRebateUsd - cv2Off.maxDrawdownWithRebateUsd),
        deltaSharpeWithRebate: cv2On.sharpeWithRebate !== null && cv2Off.sharpeWithRebate !== null
          ? round4(cv2On.sharpeWithRebate - cv2Off.sharpeWithRebate) : null,
      });
    }
  }

  return {
    schema: 1,
    generatedAt: Date.now(),
    archiveDir: meta.archiveDir ?? null,
    from,
    to,
    durationHours,
    totalRows: options.rows.length,
    validSampleRows,
    symbols,
    clipUsd,
    equityUsd,
    feeTiers,
    delaysMs,
    carryV2Config: baseCfg,
    funding: {
      source: fundingSource,
      samplePoints: samplePtsCount,
      externalPoints: extPtsCount,
      mergedPoints: mergedPtsCount,
      expectedHours,
      coveredBySymbol,
    },
    matrix,
    fundingCushionAblation,
    referenceBenchmark: summarizeReferenceFills(options.rows, symbols, ioRebateRatio),
  };
}

// ==================== 本地归档发现、边界读取与表格格式化 ====================

export function discoverArchiveDir(explicitDir?: string): string {
  if (explicitDir) {
    const resolved = resolve(explicitDir);
    if (!lstatSync(resolved, { throwIfNoEntry: false })?.isDirectory()) {
      throw Error(`归档目录不存在：${resolved}`);
    }
    return resolved;
  }
  const sourcesRoot = join(homedir(), '.cache', 'xyz-io-lab', 'sources');
  try {
    const host = labHost();
    const hashed = createHash('sha256').update(host).digest('hex');
    const candidate = join(sourcesRoot, hashed);
    if (lstatSync(candidate, { throwIfNoEntry: false })?.isDirectory()) return candidate;
  } catch { /* 无 server.txt 时扫描本地缓存来源 */ }

  if (!lstatSync(sourcesRoot, { throwIfNoEntry: false })?.isDirectory()) {
    throw Error(`未找到本机缓存目录：${sourcesRoot}，请传入归档目录路径`);
  }
  const candidates = readdirSync(sourcesRoot)
    .map(name => join(sourcesRoot, name))
    .filter(p => {
      const st = lstatSync(p, { throwIfNoEntry: false });
      if (!st?.isDirectory()) return false;
      return Boolean(lstatSync(join(p, 'columns-v1.sqlite'), { throwIfNoEntry: false })?.isFile())
        || readdirSync(p).some(f => SEGMENT.test(f));
    })
    .sort((a, b) => lstatSync(b).mtimeMs - lstatSync(a).mtimeMs);
  if (!candidates.length) throw Error(`缓存目录 ${sourcesRoot} 下未发现有效分片或归档库`);
  return candidates[0];
}

export function archiveTimeBounds(dir: string): { from: number; to: number } {
  const dbPath = join(dir, 'columns-v1.sqlite');
  let lo = Infinity;
  let hi = -Infinity;
  if (lstatSync(dbPath, { throwIfNoEntry: false })?.isFile()) {
    const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 2000 });
    try {
      const row = db.prepare('SELECT MIN(lo) AS lo, MAX(hi) AS hi FROM spans').get() as { lo?: number; hi?: number } | undefined;
      if (typeof row?.lo === 'number' && Number.isSafeInteger(row.lo)) lo = Math.min(lo, row.lo);
      if (typeof row?.hi === 'number' && Number.isSafeInteger(row.hi)) hi = Math.max(hi, row.hi);
    } finally {
      db.close();
    }
  }
  const segs = readdirSync(dir).filter(f => SEGMENT.test(f)).sort();
  if (segs.length) {
    const firstTs = Number(segs[0].slice(0, 13));
    const lastTs = Number(segs[segs.length - 1].slice(0, 13));
    if (Number.isSafeInteger(firstTs)) lo = Math.min(lo, firstTs);
    if (Number.isSafeInteger(lastTs)) hi = Math.max(hi, lastTs + 3_600_000);
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi < lo) {
    throw Error(`归档目录 ${dir} 为空，无法读取时间边界`);
  }
  return { from: lo, to: hi + 1 };
}

export function detectArchiveSymbols(rows: readonly ReplayRow[]): string[] {
  const found = new Set<string>();
  for (const row of rows) {
    if (row.kind !== 'sample' || typeof row.symbol !== 'string') continue;
    const m = /^xyz:([^|]+)\|entropy:([^|]+)$/.exec(row.symbol);
    if (m && m[1] === m[2]) found.add(m[1]);
  }
  const ordered: string[] = [];
  for (const s of EXPAND_SYMBOLS) if (found.has(s)) ordered.push(s);
  for (const s of found) if (!ordered.includes(s)) ordered.push(s);
  return ordered.length ? ordered : [...LAB_SYMBOLS];
}

function fmtUsd(v: number): string {
  return `${v >= 0 ? '+' : ''}${v.toFixed(3)}`;
}

function fmtPct(v: number | null): string {
  return v === null ? 'n/a' : `${(v * 100).toFixed(1)}%`;
}

function fmtNum(v: number | null, digits = 2): string {
  return v === null ? 'n/a' : `${v >= 0 ? '+' : ''}${v.toFixed(digits)}`;
}

function renderTable(headers: readonly string[], rows: readonly (readonly string[])[], rightAlign: readonly boolean[]): string {
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map(r => r[i].length)));
  const fmtRow = (cells: readonly string[]) => '| ' + cells.map((c, i) =>
    rightAlign[i] ? c.padStart(widths[i]) : c.padEnd(widths[i])).join(' | ') + ' |';
  const sep = '| ' + widths.map((w, i) =>
    rightAlign[i] ? '-'.repeat(Math.max(2, w - 1)) + ':' : ':' + '-'.repeat(Math.max(2, w - 1))).join(' | ') + ' |';
  return [fmtRow(headers), sep, ...rows.map(fmtRow)].join('\n');
}

export function formatReplayReport(report: StrategyReplayReport): string {
  const lines: string[] = [];
  const fromIso = report.from !== null ? new Date(report.from).toISOString() : 'n/a';
  const toIso = report.to !== null ? new Date(report.to).toISOString() : 'n/a';
  const costs0 = carryV2Costs(report.feeTiers[0], report.carryV2Config.ioRebateRatio);

  lines.push('=== XYZ–IO 策略离线回放对标报告 (Production Single-Source TS Engine) ===');
  lines.push(`Window   : ${fromIso} -> ${toIso} (${report.durationHours.toFixed(2)}h, ${report.validSampleRows} samples / ${report.totalRows} rows)`);
  lines.push(`Symbols  : ${report.symbols.join(', ')} (${report.symbols.length})`);
  lines.push(`Sizing   : clip=$${report.clipUsd}/layer, equity=$${report.equityUsd}, rebate=${(report.carryV2Config.ioRebateRatio * 100).toFixed(0)}% IO (RT_cash=${costs0.rtCashBp.toFixed(3)}bp, RT_net=${costs0.rtNetBp.toFixed(3)}bp @ ${report.feeTiers[0]}bp)`);
  lines.push(`Funding  : source=${report.funding.source}, points=${report.funding.mergedPoints} (sample=${report.funding.samplePoints}, external=${report.funding.externalPoints}, expectedHours/sym~${report.funding.expectedHours})`);
  lines.push('');

  lines.push('--- 1. 主对标矩阵（双费率 × 多延迟 × r17 基线 vs carry-v2） ---');
  const mainHeaders = [
    'Strategy', 'Fee(bp)', 'Delay(ms)', 'Entries', 'NatClose%', 'Aborts',
    'Gross($)', 'Fund($)', 'Fee($)', 'CashNet($)', 'Reb130($)', 'Net130($)',
    'MaxDD130($)', 'Ret/DD', 'Sharpe130', 'Turn(x)',
  ];
  const mainAlign = [false, true, true, true, true, true, true, true, true, true, true, true, true, true, true, true];
  const mainRows = report.matrix.map(r => [
    r.strategy,
    r.feeBps.toFixed(4),
    String(r.delayMs),
    String(r.entries),
    fmtPct(r.naturalCloseRate),
    String(r.legAborts),
    fmtUsd(r.grossUsd),
    fmtUsd(r.fundingUsd),
    r.feesUsd.toFixed(3),
    fmtUsd(r.cashNetUsd),
    fmtUsd(r.rebate130Usd),
    fmtUsd(r.netWithRebateUsd),
    `-${r.maxDrawdownWithRebateUsd.toFixed(3)}`,
    fmtNum(r.returnToDrawdownWithRebate, 2),
    fmtNum(r.sharpeWithRebate, 2),
    `${r.turnoverMultiple.toFixed(2)}x`,
  ]);
  lines.push(renderTable(mainHeaders, mainRows, mainAlign));
  lines.push('');

  lines.push('--- 2. 负套息提前离场 & 整点前静默保护消融（fundingCushionEnabled: ON vs OFF，算法 carry-v3.5） ---');
  const ablHeaders = [
    'Fee(bp)', 'Delay(ms)', 'ON Entries', 'OFF Entries',
    'ON Fund($)', 'OFF Fund($)', 'ΔFund($)',
    'ON Net130($)', 'OFF Net130($)', 'ΔNet130($)', 'ΔCash($)', 'ΔSharpe',
  ];
  const ablAlign = [true, true, true, true, true, true, true, true, true, true, true, true];
  const ablRows = report.fundingCushionAblation.map(a => [
    a.feeBps.toFixed(4),
    String(a.delayMs),
    String(a.on.entries),
    String(a.off.entries),
    fmtUsd(a.on.fundingUsd),
    fmtUsd(a.off.fundingUsd),
    fmtUsd(a.deltaFundingUsd),
    fmtUsd(a.on.netWithRebateUsd),
    fmtUsd(a.off.netWithRebateUsd),
    fmtUsd(a.deltaNetWithRebateUsd),
    fmtUsd(a.deltaCashNetUsd),
    fmtNum(a.deltaSharpeWithRebate, 2),
  ]);
  lines.push(renderTable(ablHeaders, ablRows, ablAlign));
  lines.push('');

  // 分品种明细：取首个费率 × 150ms（若无 150ms 则取首个延迟）
  const focusFee = report.feeTiers[0];
  const focusDelay = report.delaysMs.includes(150) ? 150 : report.delaysMs[0];
  const baseCell = report.matrix.find(c => c.strategy === 'r17' && c.feeBps === focusFee && c.delayMs === focusDelay);
  const cv2Cell = report.matrix.find(c => c.strategy === 'carry-v2' && c.feeBps === focusFee && c.delayMs === focusDelay);
  if (baseCell && cv2Cell) {
    lines.push(`--- 3. 分品种对比（fee=${focusFee}bp, delay=${focusDelay}ms：r17 vs carry-v2） ---`);
    const symHeaders = [
      'Symbol', 'r17 Ent/Nat', 'r17 Net130($)',
      'v2 Ent/Nat', 'v2 Abort', 'v2 Fund($)', 'v2 Cash($)', 'v2 Net130($)',
    ];
    const symAlign = [false, true, true, true, true, true, true, true];
    const symRows = report.symbols.map(sym => {
      const b = baseCell.symbols.find(s => s.symbol === sym)!;
      const v = cv2Cell.symbols.find(s => s.symbol === sym)!;
      return [
        sym,
        `${b.entries}/${b.naturalCloses} (${fmtPct(b.naturalCloseRate)})`,
        fmtUsd(b.netWithRebateUsd),
        `${v.entries}/${v.naturalCloses} (${fmtPct(v.naturalCloseRate)})`,
        String(v.legAborts),
        fmtUsd(v.fundingUsd),
        fmtUsd(v.cashNetUsd),
        fmtUsd(v.netWithRebateUsd),
      ];
    });
    lines.push(renderTable(symHeaders, symRows, symAlign));
    lines.push('');
  }

  const ref = report.referenceBenchmark;
  lines.push('--- 4. 同期参考地址（0xde2f...5106）实录成交基准 ---');
  lines.push(`Fills=${ref.fills} (xyz=${ref.xyzFills}, io=${ref.ioFills}, matchedEvents=${ref.matchedEvents}, otherSymbols=${ref.otherSymbolFills})`);
  lines.push(`Notional=$${ref.totalNotionalUsd.toFixed(2)} (xyz=$${ref.xyzNotionalUsd.toFixed(2)}, io=$${ref.ioNotionalUsd.toFixed(2)})`);
  lines.push(`RealizedPnL=${fmtUsd(ref.realizedPnlUsd)}, Fees=${ref.totalFeesUsd.toFixed(3)} (xyz=${ref.xyzFeesUsd.toFixed(3)}, io=${ref.ioFeesUsd.toFixed(3)})`);
  lines.push(`CashNet(excl.fund)=${fmtUsd(ref.cashNetExclFundingUsd)}, Reb130=${fmtUsd(ref.rebate130Usd)}, Net130(excl.fund)=${fmtUsd(ref.netWithRebateExclFundingUsd)}`);
  lines.push(`Note: ${ref.note}`);
  if (ref.fills > 0) {
    const active = ref.bySymbol.filter(s => s.fills > 0);
    if (active.length) {
      const refHeaders = ['Symbol', 'Fills(X/I)', 'Events', 'Notional($)', 'Realized($)', 'Fees($)', 'Reb130($)', 'Net130($)'];
      const refAlign = [false, true, true, true, true, true, true, true];
      lines.push(renderTable(refHeaders, active.map(s => [
        s.symbol,
        `${s.fills}(${s.xyzFills}/${s.ioFills})`,
        String(s.matchedEvents),
        (s.xyzNotionalUsd + s.ioNotionalUsd).toFixed(2),
        fmtUsd(s.realizedPnlUsd),
        (s.xyzFeesUsd + s.ioFeesUsd).toFixed(3),
        fmtUsd(s.rebate130Usd),
        fmtUsd(s.netWithRebateExclFundingUsd),
      ]), refAlign));
    }
  }
  return lines.join('\n');
}

// ==================== CLI 解析与入口 ====================

interface ParsedCliArgs {
  archiveDir?: string;
  from?: number;
  to?: number;
  symbols?: string[];
  expand: boolean;
  clipUsd: number;
  equityUsd: number;
  feeTiers: number[];
  delaysMs: number[];
  fundingFile?: string;
  noFetch: boolean;
  json: boolean;
  withConfirm3: boolean;
  confirmFrames?: number;
}

function parseNumberList(raw: string, flag: string): number[] {
  const vals = raw.split(',').filter(Boolean).map(Number);
  if (!vals.length || vals.some(n => !Number.isFinite(n))) throw Error(`${flag} 参数无效：${raw}`);
  return vals;
}

function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  const out: ParsedCliArgs = {
    expand: false,
    clipUsd: DEFAULT_CLIP_USD,
    equityUsd: DEFAULT_EQUITY_USD,
    feeTiers: [...DEFAULT_FEE_TIERS],
    delaysMs: [...DEFAULT_DELAYS_MS],
    noFetch: false,
    json: false,
    withConfirm3: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw Error(`参数 ${arg} 缺少取值`);
      return argv[++i];
    };
    if (arg === '--json') out.json = true;
    else if (arg === '--no-fetch') out.noFetch = true;
    else if (arg === '--expand') out.expand = true;
    else if (arg === '--with-cf3') out.withConfirm3 = true;
    else if (arg === '--from') out.from = Number(next());
    else if (arg === '--to') out.to = Number(next());
    else if (arg === '--symbols') out.symbols = next().split(',').map(s => s.trim()).filter(Boolean);
    else if (arg === '--clip') out.clipUsd = Number(next());
    else if (arg === '--equity') out.equityUsd = Number(next());
    else if (arg === '--fees') out.feeTiers = parseNumberList(next(), '--fees');
    else if (arg === '--delays') out.delaysMs = parseNumberList(next(), '--delays');
    else if (arg === '--funding-file') out.fundingFile = next();
    else if (arg === '--confirm-frames') out.confirmFrames = Number(next());
    else if (arg === '--help' || arg === '-h') {
      console.log([
        'Usage: npm run sim -- [archiveDir] [options]',
        'Options:',
        '  --from <ms>            Start timestamp (default: archive min)',
        '  --to <ms>              End timestamp (default: archive max)',
        '  --symbols <A,B,...>    Comma-separated symbols (default: auto-detected from archive)',
        '  --expand               Use all 11 EXPAND_SYMBOLS',
        '  --clip <usd>           Max clip per layer in USD (default: 100)',
        '  --equity <usd>         Portfolio equity in USD (default: 2000)',
        '  --fees <f1,f2>         Fee tiers in bp/leg (default: 0.864,0.8208)',
        '  --delays <d1,d2,...>   Latency tiers in ms (default: 0,150,500,1000)',
        '  --funding-file <path>  Local JSON funding cache (avoids network fetch)',
        '  --no-fetch             Do not fetch Hyperliquid fundingHistory on missing hours',
        '  --with-cf3             Also include confirmFrames=3 (strict) sensitivity row',
        '  --confirm-frames <k>   Override carry-v2 confirmFrames',
        '  --json                 Output structured JSON report',
      ].join('\n'));
      process.exit(0);
    } else if (!arg.startsWith('-') && !out.archiveDir) {
      out.archiveDir = arg;
    } else {
      throw Error(`未知参数：${arg}`);
    }
  }
  return out;
}

export async function runArchiveReplayCli(argv: readonly string[], fetcher: typeof fetch = fetch): Promise<StrategyReplayReport> {
  const args = parseCliArgs(argv);
  const archiveDir = discoverArchiveDir(args.archiveDir);
  const bounds = archiveTimeBounds(archiveDir);
  const from = args.from ?? bounds.from;
  const to = args.to ?? bounds.to;
  if (!safeTs(from) || !safeTs(to) || to <= from) throw RangeError(`无效时间窗：[${from}, ${to})`);

  const rows: LabRow[] = [];
  readWindow(archiveDir, from, to, row => { rows.push(row); });
  if (!rows.length) throw Error(`时间窗 [${from}, ${to}) 内未读到任何事件`);

  const symbols = args.symbols ?? (args.expand ? [...EXPAND_SYMBOLS] : detectArchiveSymbols(rows));
  const sampleFunding = extractFundingFromSamples(rows, symbols);
  const samplePoints = Object.values(sampleFunding).reduce((n, a) => n + a.length, 0);

  let externalFunding: Record<string, FundingPoint[]> | undefined;
  let fundingSource: FundingCoverageSummary['source'] = samplePoints > 0 ? 'samples' : 'none';

  const expectedHours = Math.max(1, Math.floor(to / HOUR_MS) - Math.floor(from / HOUR_MS) + 1);
  const missingSymbols = symbols.filter(s => (sampleFunding[s]?.length ?? 0) < expectedHours);

  if (args.fundingFile) {
    externalFunding = loadFundingFile(args.fundingFile, symbols, from, to);
    const extPts = Object.values(externalFunding).reduce((n, a) => n + a.length, 0);
    fundingSource = samplePoints > 0 && extPts > 0 ? 'mixed' : extPts > 0 ? 'file' : fundingSource;
  } else if (missingSymbols.length > 0 && !args.noFetch) {
    externalFunding = await fetchFundingHistory(missingSymbols, from, to, fetcher);
    const extPts = Object.values(externalFunding).reduce((n, a) => n + a.length, 0);
    fundingSource = samplePoints > 0 && extPts > 0 ? 'mixed' : extPts > 0 ? 'api' : fundingSource;
  }

  const externalPoints = externalFunding
    ? Object.values(externalFunding).reduce((n, a) => n + a.length, 0)
    : 0;

  return runStrategyReplay(
    {
      symbols,
      rows,
      fundingBySymbol: externalFunding,
      feeTiers: args.feeTiers,
      delaysMs: args.delaysMs,
      clipUsd: args.clipUsd,
      equityUsd: args.equityUsd,
      includeConfirm3Check: args.withConfirm3,
      ...(args.confirmFrames !== undefined && { carryV2Config: { openConfirmFrames: args.confirmFrames, confirmFrames: args.confirmFrames } }),
    },
    { archiveDir, fundingSource, sampleFundingPoints: samplePoints, externalFundingPoints: externalPoints },
  );
}

if (import.meta.main) {
  try {
    const argv = process.argv.slice(2);
    const jsonMode = argv.includes('--json');
    const report = await runArchiveReplayCli(argv);
    console.log(jsonMode ? JSON.stringify(report, null, 2) : formatReplayReport(report));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
