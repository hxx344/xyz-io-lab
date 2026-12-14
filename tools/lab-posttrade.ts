// 盘后复盘与策略迭代 CLI（本机专用，纯只读分析）：
// 串联行情归档、实盘 exec-events (ladder-events.jsonl)、控制面快照 (snapshots.jsonl) 与账户实盘成交，
// 输出 7 大板块复盘报告（数据完整性、逐笔/逐轮 PnL 拆解、多窗 Markout、三端对拍、门控漏斗与 Fix-02、
// 纽约时段与 11 标的 Phase-2 榜单、严格因果 Walk-Forward 参数扫描）。
// 安全红线：严禁输出或落盘任何 0x 地址/密文；严禁写入 Git 仓库目录内；零外部依赖。
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { readHistory, type InfoRequest } from '../src/reference-history.ts';
import { analyzeInventory } from '../src/reference-inventory.ts';
import {
  CARRY_ALGO_VERSION,
  CARRY_V2_DEFAULT,
  EXPAND_SYMBOLS,
  LIVE_NVDA_REPLAY_CONFIG,
  carryV2Config,
  carryV2Costs,
  simulateCarryV2,
} from '../src/reference-replay.ts';
import type {
  CarryV2Config,
  CarryV2Decision,
  CarryV2GateCount,
  CarryV2Side,
  CarryV2SimResult,
  CarryV2SimTradeEvent,
  FundingPoint,
  LiveBookTick,
  ReferenceFill,
  ReferenceFunding,
} from '../src/reference-types.ts';
import { readWindow, type LabRow } from './lab-archive.ts';
import {
  archiveTimeBounds,
  detectArchiveSymbols,
  discoverArchiveDir,
  extractFundingFromSamples,
  loadFundingFile,
  mergeFundingMaps,
  type ReplayRow,
} from './lab-strategy-replay.ts';
import { fetchFundingHistory } from './lab-window.ts';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const MARKOUT_HORIZONS = [
  { label: '1s', ms: 1_000 },
  { label: '5s', ms: 5_000 },
  { label: '30s', ms: 30_000 },
  { label: '60s', ms: 60_000 },
  { label: '5m', ms: 300_000 },
  { label: '15m', ms: 900_000 },
] as const;

const SESSION_BUCKETS = [
  'Asia/Off-Hours',
  'US Pre-Market',
  'US Open',
  'US Regular RTH',
  'US After-Hours',
] as const;
export type SessionBucket = (typeof SESSION_BUCKETS)[number];

const round2 = (v: number) => Math.round(v * 100) / 100;
const round4 = (v: number) => Math.round(v * 1e4) / 1e4;
const round6 = (v: number) => Math.round(v * 1e6) / 1e6;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const finiteNum = (v: unknown): number | null => typeof v === 'number' && Number.isFinite(v) ? v : null;
const posNum = (v: unknown): number | null => {
  const n = finiteNum(v);
  return n !== null && n > 0 ? n : null;
};

// ==================== 安全红线：零 0x 脱敏与禁止写入 Git 仓库 ====================

const HEX_0X_RE = /0x[0-9a-fA-F]{2,}/gi;

export function containsHex0x(text: string): boolean {
  return /0x/i.test(text);
}

export function sanitizeNoHex0x(text: string): string {
  return text.replace(HEX_0X_RE, '[redacted]').replace(/0x/gi, '[redacted]');
}

function sanitizeDeep<T>(value: T): T {
  if (typeof value === 'string') return sanitizeNoHex0x(value) as T;
  if (Array.isArray(value)) return value.map(item => sanitizeDeep(item)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[sanitizeNoHex0x(k)] = sanitizeDeep(v);
    }
    return out as T;
  }
  return value;
}

export function isInsideGitRepo(targetPath: string): boolean {
  let cur = resolve(targetPath);
  for (;;) {
    if (lstatSync(join(cur, '.git'), { throwIfNoEntry: false })) return true;
    const parent = dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

function assertSafeOutputDir(outDir: string): string {
  const resolved = resolve(outDir);
  if (isInsideGitRepo(resolved)) {
    throw Error(`拒绝将盘后报告写入 Git 仓库目录内：${resolved}（请使用仓库外路径，如 ~/.cache/xyz-io-lab/reports/...）`);
  }
  return resolved;
}

// ==================== 统计与时间工具 ====================

export function quantile(sorted: readonly number[], p: number): number | null {
  if (!sorted.length) return null;
  if (sorted.length === 1) return sorted[0];
  const idx = clamp(p, 0, 1) * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

export interface DistStats {
  count: number;
  mean: number | null;
  p10: number | null;
  p25: number | null;
  p50: number | null;
  p75: number | null;
  p90: number | null;
  p95: number | null;
  p99: number | null;
  max: number | null;
}

export function summarizeDist(values: readonly number[]): DistStats {
  const clean = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!clean.length) {
    return { count: 0, mean: null, p10: null, p25: null, p50: null, p75: null, p90: null, p95: null, p99: null, max: null };
  }
  const mean = clean.reduce((s, v) => s + v, 0) / clean.length;
  return {
    count: clean.length,
    mean: round4(mean),
    p10: round4(quantile(clean, 0.10)!),
    p25: round4(quantile(clean, 0.25)!),
    p50: round4(quantile(clean, 0.50)!),
    p75: round4(quantile(clean, 0.75)!),
    p90: round4(quantile(clean, 0.90)!),
    p95: round4(quantile(clean, 0.95)!),
    p99: round4(quantile(clean, 0.99)!),
    max: round4(clean[clean.length - 1]),
  };
}

const NY_FMT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});

export function classifyNySession(tsMs: number): SessionBucket {
  const parts = NY_FMT.formatToParts(new Date(tsMs));
  const weekday = parts.find(p => p.type === 'weekday')?.value ?? '';
  const hour = Number(parts.find(p => p.type === 'hour')?.value ?? '0');
  const minute = Number(parts.find(p => p.type === 'minute')?.value ?? '0');
  if (weekday === 'Sat' || weekday === 'Sun') return 'Asia/Off-Hours';
  const mins = hour * 60 + minute;
  if (mins >= 240 && mins < 570) return 'US Pre-Market';
  if (mins >= 570 && mins < 630) return 'US Open';
  if (mins >= 630 && mins < 960) return 'US Regular RTH';
  if (mins >= 960 && mins < 1200) return 'US After-Hours';
  return 'Asia/Off-Hours';
}

export function parseTimeArg(raw: string): number {
  const trimmed = raw.trim();
  if (/^\d{10,13}$/.test(trimmed)) {
    const n = Number(trimmed);
    return trimmed.length === 10 ? n * 1000 : n;
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) throw RangeError(`无效时间参数：${raw}`);
  return parsed;
}

function formatUtcStamp(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}`;
}

// ==================== 原始事件类型（兼容 r23 ladder-events.jsonl 与 snapshots.jsonl） ====================

export interface LadderLegReconcile {
  cloidHash?: string | null;
  oid?: number | null;
  placedAt?: number | null;
  statusAt?: number | null;
  firstFillAt?: number | null;
  lastFillAt?: number | null;
  fillCount?: number;
  filledQty?: number;
  vwapPx?: number | null;
  feeUsdc?: number;
  closedPnlUsdc?: number;
  tids?: number[];
  provenZeroRejected?: boolean;
}

export interface LadderDispatchEvent {
  schema?: number;
  bootId?: string;
  seq?: number;
  ts: number;
  monoMs?: number;
  type: 'dispatch';
  symbol?: string;
  cycleId: string | number;
  groupSeq: number;
  action: 'open' | 'close' | 'reduce';
  kind?: 'entry' | 'exit';
  triggerReason?: string | null;
  side: CarryV2Side;
  layerIndex?: number | null;
  urgent?: boolean;
  flatten?: boolean;
  rescueAttempt?: number;
  rescueBranch?: string | null;
  rescueBookSrc?: string | null;
  qty?: string | number | null;
  cloidHash?: { xyz?: string | null; io?: string | null };
  limitCushionBp?: number | null;
  xyzRefPx?: number | null;
  ioRefPx?: number | null;
  xyzLimitPx?: number | null;
  ioLimitPx?: number | null;
  expectedExecSpreadBp?: number | null;
  usingWsTick?: boolean;
  depth1kOk?: boolean;
  book?: string | null;
  aAt?: number | null;
  bAt?: number | null;
  aReceivedAt?: number | null;
  bReceivedAt?: number | null;
  observedAt?: number | null;
  decisionMs?: number | null;
  signMs?: number | null;
  walMs?: number | null;
  prepTotalMs?: number | null;
  sendMs?: number | null;
  headersMs?: number | null;
  ackMs?: number | null;
  reusedSocket?: boolean;
  ackError?: string | null;
  acks?: Array<{ dex?: string; buy?: boolean; state?: string; oid?: number | null; size?: string | number | null; rejectCode?: string | null }>;
  features?: {
    basisBp?: number | null;
    fairBasisBp?: number | null;
    sigmaBp?: number | null;
    devBp?: number | null;
    thresholdBp?: number | null;
    baA?: number | null;
    baB?: number | null;
    baRtBp?: number | null;
    ewmaBaRtBp?: number | null;
    skewMs?: number | null;
    walkBp?: number | null;
    xyzSlip1kBp?: number | null;
    ioSlip1kBp?: number | null;
    carryBph?: number | null;
    aFund?: number | null;
    bFund?: number | null;
    minsToSettle?: number | null;
    negReliefBp?: number | null;
    confirmCount?: number | null;
    confirmElapsedMs?: number | null;
    holdAgeH?: number | null;
    mtmBp?: number | null;
    accruedFundingUsd?: number | null;
    unrealizedUsd?: number | null;
    cbStage?: number | null;
    liqDistPct?: number | null;
  } | null;
}

export interface LadderReconcileEvent {
  schema?: number;
  bootId?: string;
  seq?: number;
  ts: number;
  monoMs?: number;
  type: 'reconcile';
  symbol?: string;
  cycleId: string | number;
  groupSeq: number;
  action: 'open' | 'close' | 'reduce';
  kind?: 'entry' | 'exit';
  side?: CarryV2Side | null;
  reconcileMs?: number | null;
  outcome: 'full' | 'partial' | 'single_leg' | 'zero_miss' | 'rescued' | 'conflict';
  issue?: string | null;
  wasHalted?: boolean;
  isBalanced?: boolean;
  activeLayers?: number;
  netXyz?: number;
  netIo?: number;
  legs?: { xyz?: LadderLegReconcile; io?: LadderLegReconcile };
  legFillDeltaMs?: number | null;
  xyzRefPx?: number | null;
  ioRefPx?: number | null;
  xyzSlipBp?: number | null;
  ioSlipBp?: number | null;
  adverseSlipBp?: number | null;
  slipTripped?: boolean;
  realizedExecSpreadBp?: number | null;
}

export interface LadderCycleCloseEvent {
  schema?: number;
  bootId?: string;
  seq?: number;
  ts: number;
  type: 'cycle_close';
  symbol?: string;
  cycleId: string | number;
  openAt: number;
  closeAt: number;
  durationMs: number;
  side: CarryV2Side;
  maxLayers: number;
  entries: number;
  exits: number;
  misses: number;
  rescues: number;
  wasHalted?: boolean;
  partial?: boolean;
  countedCycle?: boolean;
  cyclesTotal?: number;
  grossUsdc: number;
  feeUsdc: number;
  fundingUsdc: number;
  positiveIoUsdc: number;
  expectedRebateUsdc: number;
  cashDeltaUsdc: number;
  fundingHours?: number;
}

export interface LadderGateSummaryEvent {
  schema?: number;
  bootId?: string;
  seq?: number;
  ts: number;
  type: 'gate_summary';
  symbol?: string;
  windowMs: number;
  ticks: number;
  syncTicks?: number;
  byReason: Record<string, number>;
  fairBasisBp?: number | null;
  sigmaBp?: number | null;
  baRtBp?: number | null;
  ewmaBaRtBp?: number | null;
  carryBph?: number | null;
}

export interface LadderCircuitEvent {
  schema?: number;
  bootId?: string;
  seq?: number;
  ts: number;
  type: 'circuit';
  symbol?: string;
  trigger: 'adverse_slippage' | 'oracle_reject' | 'single_leg' | 'clean_fill_reset' | string;
  cbStage: number;
  cbUntil?: number | null;
  adverseSlipBp?: number | null;
  recent3Slips?: number[];
}

export interface LadderLifecycleEvent {
  schema?: number;
  bootId?: string;
  seq?: number;
  ts: number;
  type: 'lifecycle';
  symbol?: string;
  event: string;
  code?: string | null;
  stop?: string | null;
  layers?: number;
  cycles?: number;
  cashUsdc?: number;
}

export interface LadderSyncGapEvent {
  schema?: number;
  kind: 'sync_gap';
  ts: number;
  reason?: string;
  prevCursor?: unknown;
  nextCursor?: unknown;
}

export type RawLadderEvent =
  | LadderDispatchEvent
  | LadderReconcileEvent
  | LadderCycleCloseEvent
  | LadderGateSummaryEvent
  | LadderCircuitEvent
  | LadderLifecycleEvent
  | LadderSyncGapEvent;

export interface ControlSnapshotRecord {
  schema?: number;
  capturedAt: number;
  serverAt?: number;
  version?: number;
  monitor?: Record<string, unknown> | null;
  metrics?: Record<string, unknown> | null;
  shadow?: Record<string, unknown> | null;
}

// ==================== 内部紧凑行情索引（O(log N) 因果查盘口与前瞻 Markout） ====================

interface MarketPoint {
  observedAt: number;
  aAt: number;
  bAt: number;
  aBid0: number;
  aAsk0: number;
  bBid0: number;
  bAsk0: number;
  aMid: number;
  bMid: number;
  basisBp: number;
  baABp: number;
  baBBp: number;
  baRtBp: number;
  minBboUsd: number | null;
  book: string;
  aFund: number | null;
  bFund: number | null;
  lagMs: number | null;
}

function parseSamplePoint(row: ReplayRow): { symbol: string; point: MarketPoint } | null {
  if (row.kind !== 'sample' || typeof row.symbol !== 'string') return null;
  const m = /^xyz:([^|]+)\|entropy:([^|]+)$/.exec(row.symbol);
  if (!m || m[1] !== m[2]) return null;
  const aBid0 = posNum(row.aBid0);
  const aAsk0 = posNum(row.aAsk0);
  const bBid0 = posNum(row.bBid0);
  const bAsk0 = posNum(row.bAsk0);
  if (aBid0 === null || aAsk0 === null || bBid0 === null || bAsk0 === null) return null;
  if (aAsk0 < aBid0 || bAsk0 < bBid0) return null;
  const aMid = (aBid0 + aAsk0) / 2;
  const bMid = (bBid0 + bAsk0) / 2;
  const baABp = ((aAsk0 - aBid0) / aMid) * 10_000;
  const baBBp = ((bAsk0 - bBid0) / bMid) * 10_000;
  const basisBp = (bMid / aMid - 1) * 10_000;
  const aBid0Sz = posNum(row.aBid0Sz);
  const aAsk0Sz = posNum(row.aAsk0Sz);
  const bBid0Sz = posNum(row.bBid0Sz);
  const bAsk0Sz = posNum(row.bAsk0Sz);
  const minBboUsd = (aBid0Sz !== null && aAsk0Sz !== null && bBid0Sz !== null && bAsk0Sz !== null)
    ? Math.min(aBid0Sz * aBid0, aAsk0Sz * aAsk0, bBid0Sz * bBid0, bAsk0Sz * bAsk0)
    : null;
  const aAt = finiteNum(row.aAt) ?? row.observedAt;
  const bAt = finiteNum(row.bAt) ?? row.observedAt;
  const maxSrc = Math.max(aAt, bAt);
  const lagMs = Number.isFinite(maxSrc) ? Math.max(0, row.observedAt - maxSrc) : null;
  const book = typeof row.bookSource === 'string'
    ? row.bookSource
    : typeof row.book === 'string'
      ? row.book
      : 'l2Book';
  return {
    symbol: m[1],
    point: {
      observedAt: row.observedAt,
      aAt,
      bAt,
      aBid0,
      aAsk0,
      bBid0,
      bAsk0,
      aMid,
      bMid,
      basisBp,
      baABp,
      baBBp,
      baRtBp: baABp + baBBp,
      minBboUsd,
      book,
      aFund: finiteNum(row.aFund),
      bFund: finiteNum(row.bFund),
      lagMs,
    },
  };
}

function lowerBound(arr: readonly MarketPoint[], ts: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid].observedAt < ts) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** 严格因果：查找 observedAt <= ts 且在 [ts - maxLookbackMs, ts] 内最近的一帧行情。 */
function findCausalPoint(arr: readonly MarketPoint[] | undefined, ts: number, maxLookbackMs = 2_000): MarketPoint | null {
  if (!arr?.length) return null;
  const idx = lowerBound(arr, ts + 1) - 1;
  if (idx < 0) return null;
  const pt = arr[idx];
  return ts - pt.observedAt <= maxLookbackMs ? pt : null;
}

/** 查找 [targetTs, targetTs + tolMs] 内最早的一帧行情用于前瞻 Markout。 */
function findForwardPoint(arr: readonly MarketPoint[] | undefined, targetTs: number, tolMs: number): MarketPoint | null {
  if (!arr?.length) return null;
  const idx = lowerBound(arr, targetTs);
  if (idx >= arr.length) return null;
  const pt = arr[idx];
  return pt.observedAt - targetTs <= tolMs ? pt : null;
}

// ==================== 文件解析辅助（JSONL & HL Fills） ====================

export function parseJsonlFile<T>(filePath: string): { items: T[]; parseErrors: number } {
  const text = readFileSync(resolve(filePath), 'utf8');
  const items: T[] = [];
  let parseErrors = 0;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      items.push(JSON.parse(trimmed) as T);
    } catch {
      parseErrors++;
    }
  }
  return { items, parseErrors };
}

export function loadFillsFile(filePath: string): { fills: ReferenceFill[]; funding: ReferenceFunding[] } {
  const raw = JSON.parse(readFileSync(resolve(filePath), 'utf8')) as unknown;
  const toFill = (item: Record<string, unknown>): ReferenceFill | null => {
    const coin = typeof item.coin === 'string' ? item.coin : '';
    if (!/^(xyz|io):[^:]+$/.test(coin)) return null;
    const at = Number(item.at ?? item.time);
    const price = Number(item.price ?? item.px);
    const qty = Number(item.qty ?? item.sz);
    const oid = Number(item.oid);
    const tid = Number(item.tid);
    const feeUsd = Number(item.feeUsd ?? item.fee ?? 0);
    const realizedPnlUsd = Number(item.realizedPnlUsd ?? item.closedPnl ?? 0);
    const pos = Number(item.pos ?? item.startPosition ?? 0);
    const sideRaw = item.side;
    const side: 'buy' | 'sell' | null =
      sideRaw === 'buy' || sideRaw === 'B' ? 'buy'
        : sideRaw === 'sell' || sideRaw === 'A' ? 'sell'
          : null;
    if (!side || !Number.isSafeInteger(at) || at < 0 || !Number.isFinite(price) || price <= 0
      || !Number.isFinite(qty) || qty <= 0 || !Number.isSafeInteger(oid) || !Number.isSafeInteger(tid)
      || !Number.isFinite(feeUsd) || !Number.isFinite(realizedPnlUsd) || !Number.isFinite(pos)) {
      return null;
    }
    const reduceOnly = typeof item.reduceOnly === 'boolean' ? item.reduceOnly : null;
    return { coin, at, oid, tid, price, qty, side, pos, feeUsd, realizedPnlUsd, reduceOnly };
  };
  const toFunding = (item: Record<string, unknown>): ReferenceFunding | null => {
    const d = (item.delta && typeof item.delta === 'object' ? item.delta : item) as Record<string, unknown>;
    const coin = typeof d.coin === 'string' ? d.coin : '';
    if (!/^(xyz|io):[^:]+$/.test(coin)) return null;
    const at = Number(item.at ?? item.time ?? d.at ?? d.time);
    const pos = Number(d.pos ?? d.szi ?? 0);
    const rate = Number(d.rate ?? d.fundingRate ?? 0);
    const amountUsd = Number(d.amountUsd ?? d.usdc ?? 0);
    if (!Number.isSafeInteger(at) || at < 0 || !Number.isFinite(pos) || !Number.isFinite(rate) || !Number.isFinite(amountUsd)) {
      return null;
    }
    return { coin, at, pos, rate, amountUsd };
  };

  const fills: ReferenceFill[] = [];
  const funding: ReferenceFunding[] = [];
  if (Array.isArray(raw)) {
    for (const r of raw) {
      if (r && typeof r === 'object') {
        const parsed = toFill(r as Record<string, unknown>);
        if (parsed) fills.push(parsed);
      }
    }
  } else if (raw && typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj.fills)) {
      for (const r of obj.fills) {
        if (r && typeof r === 'object') {
          const parsed = toFill(r as Record<string, unknown>);
          if (parsed) fills.push(parsed);
        }
      }
    }
    if (Array.isArray(obj.funding)) {
      for (const r of obj.funding) {
        if (r && typeof r === 'object') {
          const parsed = toFunding(r as Record<string, unknown>);
          if (parsed) funding.push(parsed);
        }
      }
    }
  }
  return { fills, funding };
}

// ==================== 报告结构定义（7 大板块） ====================

export interface DecomposedFillRecord {
  source: 'ladder_events' | 'hl_fills';
  symbol: string;
  cycleId: string | null;
  groupSeq: number | null;
  action: 'open' | 'close';
  side: CarryV2Side;
  triggerReason: string | null;
  outcome: string;
  urgent: boolean;
  isRescue: boolean;
  dispatchAt: number;
  fillAt: number;
  qty: number;
  notionalUsd: number;
  xyzRefPx: number | null;
  ioRefPx: number | null;
  xyzLimitPx: number | null;
  ioLimitPx: number | null;
  xyzFillPx: number | null;
  ioFillPx: number | null;
  limitCushionBp: number | null;
  decisionSpreadBp: number | null;
  actualSpreadBp: number | null;
  xyzSlipBp: number | null;
  ioSlipBp: number | null;
  netAdverseSlipBp: number | null;
  limitHeadroomBp: number | null;
  legFillGapMs: number | null;
  bookAgeMs: number | null;
  decisionMs: number | null;
  signMs: number | null;
  walMs: number | null;
  sendMs: number | null;
  headersMs: number | null;
  ackMs: number | null;
  reconcileMs: number | null;
  xyzFeeUsdc: number;
  ioFeeUsdc: number;
  totalFeeUsdc: number;
  realizedXyzFeeBps: number | null;
  realizedIoFeeBps: number | null;
  feeAnomaly: boolean;
  selfRebate80Usdc: number;
  refRebate50Usdc: number;
  rebate130Usdc: number;
  session: SessionBucket;
  sigmaBp: number | null;
  baRtBp: number | null;
  carryBph: number | null;
}

export interface CycleBreakdownRow {
  cycleId: string;
  symbol: string;
  openAt: number;
  closeAt: number;
  holdMin: number;
  side: CarryV2Side;
  maxLayers: number;
  entries: number;
  exits: number;
  misses: number;
  rescues: number;
  grossUsdc: number;
  fundingUsdc: number;
  rescueCostUsdc: number;
  feeUsdc: number;
  cashNetUsdc: number;
  selfRebate80Usdc: number;
  refRebate50Usdc: number;
  rebate130Usdc: number;
  net80Usdc: number;
  net130Usdc: number;
  exitReason: string;
}

export interface MarkoutHorizonStats {
  horizon: string;
  horizonMs: number;
  samples: number;
  xyzMeanBp: number | null;
  ioMeanBp: number | null;
  spreadMidMeanBp: number | null;
  spreadMidP25Bp: number | null;
  spreadMidP50Bp: number | null;
  spreadMidP75Bp: number | null;
  spreadMidHitRate: number | null;
  execExitMeanBp: number | null;
  execExitP50Bp: number | null;
  execExitHitRate: number | null;
}

export interface MarkoutCohort {
  cohort: string;
  trades: number;
  horizons: MarkoutHorizonStats[];
}

export interface ThreeWayDiffMatch {
  action: 'open' | 'close';
  side: CarryV2Side;
  liveAt: number;
  replayAt: number;
  dtMs: number;
  liveSpreadBp: number | null;
  replaySpreadBp: number | null;
  spreadDiffBp: number | null;
  liveSlipBp: number | null;
  replaySlipBp: number | null;
}

export interface ThreeWayUnmatchedItem {
  who: 'live_only' | 'replay_only';
  action: 'open' | 'close';
  side: CarryV2Side;
  at: number;
  reason: string;
  attribution: string;
}

export interface ReplayRunSummary {
  label: string;
  configMode: 'live_12x3' | 'shadow_100_3';
  feeBps: number;
  delayMs: number;
  entries: number;
  naturalCloses: number;
  forcedCloses: number;
  legAborts: number;
  iocZeroMisses: number;
  naturalCloseRate: number | null;
  grossUsd: number;
  fundingUsd: number;
  feesUsd: number;
  cashNetUsd: number;
  rebate130Usd: number;
  net130Usd: number;
  maxDD130Usd: number;
  retToDD: number | null;
}

export interface GateOpportunityRow {
  gateDetail: string;
  replayTotalTicks: number;
  replayWouldPassEdgeTicks: number;
  opportunityEpisodes: number;
  liveTicks: number;
  fwd60sSamples: number;
  fwd60sMeanExecBp: number | null;
  fwd60sP50ExecBp: number | null;
  fwd5mSamples: number;
  fwd5mMeanExecBp: number | null;
  fwd5mP50ExecBp: number | null;
  verdict: 'protective' | 'over_tight' | 'neutral' | 'insufficient';
}

export interface RegimeStatsRow {
  regime: string;
  sampleRows: number;
  avgBaRtBp: number | null;
  liveFills: number;
  liveAvgSpreadBp: number | null;
  liveAvgAdverseSlipBp: number | null;
  replayEntries: number;
  replayCloses: number;
  replayGrossUsd: number;
  replayCashNetUsd: number;
  replayNet130Usd: number;
}

export interface SymbolLeaderboardRow {
  symbol: string;
  samples: number;
  l2Share: number | null;
  avgBaRtBp: number | null;
  avgMinBboUsd: number | null;
  posCarryPct: number | null;
  entries: number;
  naturalCloses: number;
  naturalCloseRate: number | null;
  legAborts: number;
  grossUsd: number;
  fundingUsd: number;
  feesUsd: number;
  cashNetUsd: number;
  net130Usd: number;
  maxDD130Usd: number;
  retToDD: number | null;
  shadowDeltaNet130Usd: number | null;
  candidate: 'READY' | 'WATCH' | 'AVOID';
}

export interface SweepVariantRow {
  param: string;
  valueLabel: string;
  isDefault: boolean;
  isDeltaEntries: number;
  isDeltaNatClosePct: number | null;
  isDeltaAborts: number;
  isDeltaCashNetUsd: number;
  isDeltaNet130Usd: number;
  isDeltaRetToDD: number | null;
  oosDeltaEntries: number;
  oosDeltaNatClosePct: number | null;
  oosDeltaAborts: number;
  oosDeltaCashNetUsd: number;
  oosDeltaNet130Usd: number;
  oosDeltaRetToDD: number | null;
  signFlip: boolean;
  fragility: 'robust_gain' | 'robust_loss' | 'sign_flip' | 'flat';
}

export interface PostTradeReport {
  schema: 1;
  algoVersion: string;
  generatedAt: number;
  primarySymbol: string;
  symbols: string[];
  window: {
    from: number;
    to: number;
    durationHours: number;
  };
  section1Integrity: {
    totalRows: number;
    sampleRows: number;
    gapRows: number;
    connectRows: number;
    disconnectRows: number;
    maxHoleMs: number;
    fundingSource: string;
    fundingPoints: number;
    expectedFundingHours: number;
    perSymbol: Array<{
      symbol: string;
      samples: number;
      l2Share: number | null;
      lagP50Ms: number | null;
      lagP95Ms: number | null;
      maxHoleMs: number;
      fundingHours: number;
    }>;
    ladderEvents: {
      present: boolean;
      total: number;
      parseErrors: number;
      bootCount: number;
      syncGaps: number;
      byType: Record<string, number>;
    };
    snapshots: {
      present: boolean;
      total: number;
      parseErrors: number;
      firstAt: number | null;
      lastAt: number | null;
    };
    hlHistory: {
      present: boolean;
      fills: number;
      fundingRows: number;
      matchedEvents: number;
      unmatchedFills: number;
      chainBreaks: number;
      crossCheckMatchedFills: number;
      crossCheckTotalFills: number;
      crossCheckRate: number | null;
    };
  };
  section2Pnl: {
    liveFillCount: number;
    liveCycleCount: number;
    feeAnomalyCount: number;
    totals: {
      grossUsdc: number;
      fundingUsdc: number;
      rescueCostUsdc: number;
      feeUsdc: number;
      xyzFeeUsdc: number;
      ioFeeUsdc: number;
      positiveIoFeeUsdc: number;
      cashNetUsdc: number;
      selfRebate80Usdc: number;
      refRebate50Usdc: number;
      rebate130Usdc: number;
      net80Usdc: number;
      net130Usdc: number;
      actualRebateUsdc: number | null;
      actualVsExpectedRebateDiffUsdc: number | null;
    };
    spreadAndSlip: {
      decisionSpreadBp: DistStats;
      actualSpreadBp: DistStats;
      xyzSlipBp: DistStats;
      ioSlipBp: DistStats;
      netAdverseSlipBp: DistStats;
      limitHeadroomBp: DistStats;
      legFillGapMs: DistStats;
    };
    latencyWaterfallMs: {
      bookAgeMs: DistStats;
      decisionMs: DistStats;
      signMs: DistStats;
      walMs: DistStats;
      sendMs: DistStats;
      headersMs: DistStats;
      ackMs: DistStats;
      reconcileMs: DistStats;
      liveMedianRttMs: number | null;
    };
    fills: DecomposedFillRecord[];
    cycles: CycleBreakdownRow[];
  };
  section3Markouts: {
    live: MarkoutCohort[];
    replay: MarkoutCohort[];
  };
  section4ThreeWay: {
    replayRuns: ReplayRunSummary[];
    shadowBaseline: {
      conservative: ReplayRunSummary;
      ideal: ReplayRunSummary;
    };
    liveShadowDelta: {
      available: boolean;
      fromAt: number | null;
      toAt: number | null;
      conservative: {
        entries: number;
        naturalCloses: number;
        legAborts: number;
        grossUsd: number;
        fundingUsd: number;
        feesUsd: number;
        cashNetUsd: number;
        net130Usd: number;
      } | null;
      ideal: {
        entries: number;
        naturalCloses: number;
        legAborts: number;
        grossUsd: number;
        fundingUsd: number;
        feesUsd: number;
        cashNetUsd: number;
        net130Usd: number;
      } | null;
    };
    alignment: {
      referenceReplayLabel: string;
      matchWindowMs: number;
      matchedCount: number;
      liveOnlyCount: number;
      replayOnlyCount: number;
      matchRateVsLive: number | null;
      matchRateVsReplay: number | null;
      matches: ThreeWayDiffMatch[];
      unmatched: ThreeWayUnmatchedItem[];
    };
  };
  section5GatesAndFix02: {
    gates: GateOpportunityRow[];
    fix02: {
      dispatches: number;
      fullFills: number;
      partialFills: number;
      singleLegCount: number;
      zeroMissCount: number;
      rescuedCount: number;
      conflictCount: number;
      iocFillRate: number | null;
      zeroMissRate: number | null;
      rescueRate: number | null;
      limitCushionBp: DistStats;
      limitHeadroomBp: DistStats;
      rejectCodes: Record<string, number>;
    };
    slippageBreaker: {
      adverseSlipBp: DistStats;
      rolling3MaxBp: number | null;
      overSingleLimit10Bp: number;
      overRollingLimit6Bp: number;
      circuitTripsByTrigger: Record<string, number>;
    };
  };
  section6RegimesAndSymbols: {
    nySessions: RegimeStatsRow[];
    sigmaRegimes: RegimeStatsRow[];
    baRtRegimes: RegimeStatsRow[];
    carryRegimes: RegimeStatsRow[];
    symbolLeaderboard: SymbolLeaderboardRow[];
  };
  section7Sweep: {
    enabled: boolean;
    splitAt: number | null;
    isHours: number;
    oosHours: number;
    baselineIs: { entries: number; natClosePct: number | null; aborts: number; cashNetUsd: number; net130Usd: number; retToDD: number | null } | null;
    baselineOos: { entries: number; natClosePct: number | null; aborts: number; cashNetUsd: number; net130Usd: number; retToDD: number | null } | null;
    variants: SweepVariantRow[];
  };
}

// ==================== 核心计算实现 ====================

function computeExecSpreadBp(action: 'open' | 'close', side: CarryV2Side, xyzPx: number, ioPx: number): number {
  // buyXyz 开仓 = 买 XYZ / 卖 IO；平仓 = 卖 XYZ / 买 IO。sellXyz 相反。
  const xyzBuy = action === 'open' ? side === 'buyXyz' : side === 'sellXyz';
  return xyzBuy ? (ioPx / xyzPx - 1) * 10_000 : (xyzPx / ioPx - 1) * 10_000;
}

function computeLegAdverseSlipBp(buy: boolean, refPx: number, fillPx: number): number {
  return buy
    ? ((fillPx - refPx) / refPx) * 10_000
    : ((refPx - fillPx) / refPx) * 10_000;
}

function computeLegHeadroomBp(buy: boolean, limitPx: number, fillPx: number): number {
  return buy
    ? ((limitPx - fillPx) / limitPx) * 10_000
    : ((fillPx - limitPx) / limitPx) * 10_000;
}

interface MarkoutInputTrade {
  symbol: string;
  action: 'open' | 'close';
  side: CarryV2Side;
  fillAt: number;
  xyzFillPx: number;
  ioFillPx: number;
  isRescueOrStop: boolean;
}

function evaluateMarkoutCohort(
  cohort: string,
  trades: readonly MarkoutInputTrade[],
  tapeBySymbol: ReadonlyMap<string, readonly MarketPoint[]>,
): MarkoutCohort {
  const horizons: MarkoutHorizonStats[] = MARKOUT_HORIZONS.map(({ label, ms }) => {
    const tol = clamp(Math.round(ms * 0.2), 2_000, 15_000);
    const xyzVals: number[] = [];
    const ioVals: number[] = [];
    const midVals: number[] = [];
    const execVals: number[] = [];
    for (const tr of trades) {
      const future = findForwardPoint(tapeBySymbol.get(tr.symbol), tr.fillAt + ms, tol);
      if (!future) continue;
      const xyzBuy = tr.action === 'open' ? tr.side === 'buyXyz' : tr.side === 'sellXyz';
      const sgn = xyzBuy ? 1 : -1;
      const xyzMk = sgn * ((future.aMid - tr.xyzFillPx) / tr.xyzFillPx) * 10_000;
      const ioMk = -sgn * ((future.bMid - tr.ioFillPx) / tr.ioFillPx) * 10_000;
      const midMk = xyzMk + ioMk;
      const execMk = xyzBuy
        ? ((future.aBid0 - tr.xyzFillPx) / tr.xyzFillPx + (tr.ioFillPx - future.bAsk0) / tr.ioFillPx) * 10_000
        : ((tr.xyzFillPx - future.aAsk0) / tr.xyzFillPx + (future.bBid0 - tr.ioFillPx) / tr.ioFillPx) * 10_000;
      if ([xyzMk, ioMk, midMk, execMk].every(Number.isFinite)) {
        xyzVals.push(xyzMk);
        ioVals.push(ioMk);
        midVals.push(midMk);
        execVals.push(execMk);
      }
    }
    const midSorted = [...midVals].sort((a, b) => a - b);
    const execSorted = [...execVals].sort((a, b) => a - b);
    const meanOf = (a: number[]) => a.length ? round4(a.reduce((s, x) => s + x, 0) / a.length) : null;
    const hitOf = (a: number[]) => a.length ? round4(a.filter(x => x > 0).length / a.length) : null;
    return {
      horizon: label,
      horizonMs: ms,
      samples: midVals.length,
      xyzMeanBp: meanOf(xyzVals),
      ioMeanBp: meanOf(ioVals),
      spreadMidMeanBp: meanOf(midVals),
      spreadMidP25Bp: midSorted.length ? round4(quantile(midSorted, 0.25)!) : null,
      spreadMidP50Bp: midSorted.length ? round4(quantile(midSorted, 0.50)!) : null,
      spreadMidP75Bp: midSorted.length ? round4(quantile(midSorted, 0.75)!) : null,
      spreadMidHitRate: hitOf(midVals),
      execExitMeanBp: meanOf(execVals),
      execExitP50Bp: execSorted.length ? round4(quantile(execSorted, 0.50)!) : null,
      execExitHitRate: hitOf(execVals),
    };
  });
  return { cohort, trades: trades.length, horizons };
}

function buildMarkoutCohorts(
  trades: readonly MarkoutInputTrade[],
  tapeBySymbol: ReadonlyMap<string, readonly MarketPoint[]>,
): MarkoutCohort[] {
  const specs: Array<[string, (t: MarkoutInputTrade) => boolean]> = [
    ['all', () => true],
    ['open', t => t.action === 'open'],
    ['close', t => t.action === 'close'],
    ['open_buyXyz', t => t.action === 'open' && t.side === 'buyXyz'],
    ['open_sellXyz', t => t.action === 'open' && t.side === 'sellXyz'],
    ['clean', t => !t.isRescueOrStop],
    ['rescue_or_stop', t => t.isRescueOrStop],
  ];
  return specs
    .map(([name, pred]) => evaluateMarkoutCohort(name, trades.filter(pred), tapeBySymbol))
    .filter(c => c.cohort === 'all' || c.trades > 0);
}

function simResultToRunSummary(
  label: string,
  configMode: 'live_12x3' | 'shadow_100_3',
  res: CarryV2SimResult,
  iocZeroMisses: number,
): ReplayRunSummary {
  const l = res.ledger;
  return {
    label,
    configMode,
    feeBps: res.feeBps,
    delayMs: res.delayMs,
    entries: l.entries,
    naturalCloses: l.naturalCloses,
    forcedCloses: l.forcedCloses,
    legAborts: l.legAborts,
    iocZeroMisses,
    naturalCloseRate: res.naturalCloseRate,
    grossUsd: round6(l.grossUsd),
    fundingUsd: round6(l.fundingUsd),
    feesUsd: round6(l.feesUsd),
    cashNetUsd: round6(l.cashNetUsd),
    rebate130Usd: round6(l.expectedRebateUsd),
    net130Usd: round6(l.netWithRebateUsd),
    maxDD130Usd: round6(l.maxDrawdownWithRebateUsd),
    retToDD: res.returnToDrawdownWithRebate,
  };
}

function dedupeLadderEvents(rawEvents: readonly RawLadderEvent[], from: number, to: number): {
  dispatches: LadderDispatchEvent[];
  reconciles: LadderReconcileEvent[];
  cycleCloses: LadderCycleCloseEvent[];
  gateSummaries: LadderGateSummaryEvent[];
  circuits: LadderCircuitEvent[];
  lifecycles: LadderLifecycleEvent[];
  syncGaps: LadderSyncGapEvent[];
  bootIds: Set<string>;
  byType: Record<string, number>;
} {
  const seen = new Set<string>();
  const bootIds = new Set<string>();
  const byType: Record<string, number> = {};
  const dispatches: LadderDispatchEvent[] = [];
  const reconciles: LadderReconcileEvent[] = [];
  const cycleCloses: LadderCycleCloseEvent[] = [];
  const gateSummaries: LadderGateSummaryEvent[] = [];
  const circuits: LadderCircuitEvent[] = [];
  const lifecycles: LadderLifecycleEvent[] = [];
  const syncGaps: LadderSyncGapEvent[] = [];

  for (const ev of rawEvents) {
    if (!ev || typeof ev !== 'object') continue;
    const ts = finiteNum((ev as { ts?: unknown }).ts);
    if (ts === null || ts < from || ts >= to) continue;
    if ('kind' in ev && ev.kind === 'sync_gap') {
      syncGaps.push(ev);
      byType.sync_gap = (byType.sync_gap ?? 0) + 1;
      continue;
    }
    const typed = ev as Exclude<RawLadderEvent, LadderSyncGapEvent>;
    if (typeof typed.type !== 'string') continue;
    if (typeof typed.bootId === 'string' && typed.bootId) bootIds.add(typed.bootId);
    if (typeof typed.bootId === 'string' && typeof typed.seq === 'number') {
      const k = `${typed.bootId}:${typed.seq}:${typed.type}`;
      if (seen.has(k)) continue;
      seen.add(k);
    }
    byType[typed.type] = (byType[typed.type] ?? 0) + 1;
    if (typed.type === 'dispatch') dispatches.push(typed);
    else if (typed.type === 'reconcile') reconciles.push(typed);
    else if (typed.type === 'cycle_close') cycleCloses.push(typed);
    else if (typed.type === 'gate_summary') gateSummaries.push(typed);
    else if (typed.type === 'circuit') circuits.push(typed);
    else if (typed.type === 'lifecycle') lifecycles.push(typed);
  }
  dispatches.sort((a, b) => a.ts - b.ts);
  reconciles.sort((a, b) => a.ts - b.ts);
  cycleCloses.sort((a, b) => a.ts - b.ts);
  gateSummaries.sort((a, b) => a.ts - b.ts);
  circuits.sort((a, b) => a.ts - b.ts);
  lifecycles.sort((a, b) => a.ts - b.ts);
  syncGaps.sort((a, b) => a.ts - b.ts);
  return { dispatches, reconciles, cycleCloses, gateSummaries, circuits, lifecycles, syncGaps, bootIds, byType };
}

function extractShadowLedgerDelta(
  snapshots: readonly ControlSnapshotRecord[],
  from: number,
  to: number,
): {
  delta: PostTradeReport['section4ThreeWay']['liveShadowDelta'];
  symbolDeltaNet130: Map<string, number>;
} {
  const symbolDeltaNet130 = new Map<string, number>();
  const valid = snapshots
    .filter(s => typeof s?.capturedAt === 'number' && s.shadow && typeof s.shadow === 'object')
    .sort((a, b) => a.capturedAt - b.capturedAt);
  const inWindow = valid.filter(s => s.capturedAt >= from - 5 * 60_000 && s.capturedAt <= to + 5 * 60_000);
  if (inWindow.length < 2) {
    return {
      delta: { available: false, fromAt: inWindow[0]?.capturedAt ?? null, toAt: null, conservative: null, ideal: null },
      symbolDeltaNet130,
    };
  }
  const first = inWindow[0];
  const last = inWindow[inWindow.length - 1];
  const num = (obj: unknown, key: string) => finiteNum((obj as Record<string, unknown> | undefined)?.[key]) ?? 0;
  const diffBook = (key: 'conservative' | 'ideal') => {
    const a = (first.shadow as Record<string, unknown>)[key] as Record<string, unknown> | undefined;
    const b = (last.shadow as Record<string, unknown>)[key] as Record<string, unknown> | undefined;
    if (!a || !b) return null;
    return {
      entries: Math.round(num(b, 'entries') - num(a, 'entries')),
      naturalCloses: Math.round(num(b, 'naturalCloses') - num(a, 'naturalCloses')),
      legAborts: Math.round(num(b, 'legAborts') - num(a, 'legAborts')),
      grossUsd: round6(num(b, 'grossUsd') - num(a, 'grossUsd')),
      fundingUsd: round6(num(b, 'fundingUsd') - num(a, 'fundingUsd')),
      feesUsd: round6(num(b, 'feesUsd') - num(a, 'feesUsd')),
      cashNetUsd: round6(num(b, 'cashNetUsd') - num(a, 'cashNetUsd')),
      net130Usd: round6(num(b, 'netWithRebateUsd') - num(a, 'netWithRebateUsd')),
    };
  };
  const firstShadow = first.shadow as Record<string, unknown>;
  const lastShadow = last.shadow as Record<string, unknown>;
  const firstSyms = (firstShadow.conservative as Record<string, unknown> | undefined)?.symbols ?? firstShadow.symbols;
  const lastSyms = (lastShadow.conservative as Record<string, unknown> | undefined)?.symbols ?? lastShadow.symbols;
  if (Array.isArray(firstSyms) && Array.isArray(lastSyms)) {
    const bySym = new Map<string, number>();
    for (const s of firstSyms) {
      if (s && typeof s === 'object' && typeof (s as { symbol?: unknown }).symbol === 'string') {
        bySym.set((s as { symbol: string }).symbol, num(s, 'netWithRebateUsd'));
      }
    }
    for (const s of lastSyms) {
      if (s && typeof s === 'object' && typeof (s as { symbol?: unknown }).symbol === 'string') {
        const sym = (s as { symbol: string }).symbol;
        if (bySym.has(sym)) symbolDeltaNet130.set(sym, round6(num(s, 'netWithRebateUsd') - bySym.get(sym)!));
      }
    }
  }
  const conservative = diffBook('conservative');
  const ideal = diffBook('ideal');
  return {
    delta: {
      available: Boolean(conservative || ideal),
      fromAt: first.capturedAt,
      toAt: last.capturedAt,
      conservative,
      ideal,
    },
    symbolDeltaNet130,
  };
}

export interface PostTradeAnalysisInput {
  rows: readonly ReplayRow[];
  from: number;
  to: number;
  primarySymbol: string;
  symbols: readonly string[];
  fundingBySymbol?: ReadonlyMap<string, readonly FundingPoint[]> | Readonly<Record<string, readonly FundingPoint[]>>;
  fundingSource?: string;
  ladderEvents?: readonly RawLadderEvent[];
  ladderEventsPresent?: boolean;
  ladderEventsParseErrors?: number;
  snapshots?: readonly ControlSnapshotRecord[];
  snapshotsPresent?: boolean;
  snapshotsParseErrors?: number;
  hlFills?: readonly ReferenceFill[];
  hlFunding?: readonly ReferenceFunding[];
  hlHistoryPresent?: boolean;
  actualRebateUsd?: number | null;
  sweep?: boolean;
  nowMs?: number;
}

export function runPostTradeAnalysis(input: PostTradeAnalysisInput): PostTradeReport {
  const { from, to, primarySymbol } = input;
  const symbols = [...new Set([primarySymbol, ...input.symbols])];
  const durationHours = to > from ? round4((to - from) / HOUR_MS) : 0;

  // ==================== 1. 行情索引与数据完整性 ====================
  const tapeBySymbol = new Map<string, MarketPoint[]>();
  for (const s of symbols) tapeBySymbol.set(s, []);
  let sampleRows = 0;
  let gapRows = 0;
  let connectRows = 0;
  let disconnectRows = 0;
  let prevSampleAt: number | null = null;
  let maxHoleMs = 0;

  for (const row of input.rows) {
    if (row.observedAt < from || row.observedAt >= to) continue;
    if (row.kind === 'gap') {
      gapRows++;
      const s0 = finiteNum(row.firstObservedAt);
      const s1 = finiteNum(row.lastObservedAt);
      if (s0 !== null && s1 !== null && s1 >= s0) maxHoleMs = Math.max(maxHoleMs, s1 - s0);
      continue;
    }
    if (row.kind === 'connect') { connectRows++; continue; }
    if (row.kind === 'disconnect') { disconnectRows++; continue; }
    if (row.kind === 'sample') {
      sampleRows++;
      if (prevSampleAt !== null && row.observedAt > prevSampleAt) {
        maxHoleMs = Math.max(maxHoleMs, row.observedAt - prevSampleAt);
      }
      prevSampleAt = row.observedAt;
      const parsed = parseSamplePoint(row);
      if (parsed && tapeBySymbol.has(parsed.symbol)) {
        tapeBySymbol.get(parsed.symbol)!.push(parsed.point);
      }
    }
  }
  for (const pts of tapeBySymbol.values()) pts.sort((a, b) => a.observedAt - b.observedAt);

  // 合并资金费率（官方实结优先，分片整点前 aFund/bFund 补齐）
  const sampleFunding = extractFundingFromSamples(input.rows, symbols);
  const mergedFunding = mergeFundingMaps(symbols, sampleFunding, input.fundingBySymbol);
  const expectedFundingHours = Math.max(1, Math.floor(to / HOUR_MS) - Math.floor(from / HOUR_MS) + 1);
  const totalFundingPoints = Object.values(mergedFunding).reduce((n, arr) => n + arr.length, 0);

  const perSymbolIntegrity = symbols.map(sym => {
    const pts = tapeBySymbol.get(sym) ?? [];
    let l2Count = 0;
    let symMaxHole = 0;
    const lags: number[] = [];
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (p.book === 'l2') l2Count++;
      if (p.lagMs !== null) lags.push(p.lagMs);
      if (i > 0) symMaxHole = Math.max(symMaxHole, p.observedAt - pts[i - 1].observedAt);
    }
    lags.sort((a, b) => a - b);
    return {
      symbol: sym,
      samples: pts.length,
      l2Share: pts.length ? round4(l2Count / pts.length) : null,
      lagP50Ms: lags.length ? round2(quantile(lags, 0.50)!) : null,
      lagP95Ms: lags.length ? round2(quantile(lags, 0.95)!) : null,
      maxHoleMs: symMaxHole,
      fundingHours: mergedFunding[sym]?.length ?? 0,
    };
  });

  // 解析 ladder-events 与 snapshots
  const evData = dedupeLadderEvents(input.ladderEvents ?? [], from, to);
  const snapshots = (input.snapshots ?? [])
    .filter(s => typeof s?.capturedAt === 'number' && s.capturedAt >= from - 5 * 60_000 && s.capturedAt <= to + 5 * 60_000)
    .sort((a, b) => a.capturedAt - b.capturedAt);

  // 解析自有账户 HL 成交 & 交叉核对
  const hlFills = (input.hlFills ?? []).filter(f => f.at >= from && f.at < to);
  const hlFunding = (input.hlFunding ?? []).filter(f => f.at >= from && f.at < to);
  const inv = hlFills.length || hlFunding.length ? analyzeInventory(hlFills, hlFunding) : null;

  const reconcileTids = new Set<number>();
  for (const r of evData.reconciles) {
    for (const tid of r.legs?.xyz?.tids ?? []) reconcileTids.add(tid);
    for (const tid of r.legs?.io?.tids ?? []) reconcileTids.add(tid);
  }
  let crossCheckMatchedFills = 0;
  for (const f of hlFills) {
    if (reconcileTids.has(f.tid)) {
      crossCheckMatchedFills++;
    } else if (evData.reconciles.some(r => Math.abs(r.ts - f.at) <= 3_000)) {
      crossCheckMatchedFills++;
    }
  }
  const crossCheckRate = hlFills.length && evData.reconciles.length
    ? round4(crossCheckMatchedFills / hlFills.length)
    : null;

  // ==================== 2. 逐笔与逐轮 PnL 拆解 ====================
  const dispatchMap = new Map<string, LadderDispatchEvent>();
  const dispatchFallbackMap = new Map<string, LadderDispatchEvent>();
  for (const d of evData.dispatches) {
    dispatchMap.set(`${d.bootId ?? ''}:${d.cycleId}:${d.groupSeq}`, d);
    dispatchFallbackMap.set(`${d.cycleId}:${d.groupSeq}`, d);
  }

  const liveFills: DecomposedFillRecord[] = [];
  const allAdverseSlips: number[] = [];
  const allLimitCushions: number[] = [];
  const allLimitHeadrooms: number[] = [];
  const rejectCodes: Record<string, number> = {};
  const outcomeCounts = { full: 0, partial: 0, single_leg: 0, zero_miss: 0, rescued: 0, conflict: 0 };

  for (const d of evData.dispatches) {
    if (finiteNum(d.limitCushionBp) !== null) allLimitCushions.push(d.limitCushionBp!);
    for (const ack of d.acks ?? []) {
      if (ack.rejectCode) rejectCodes[ack.rejectCode] = (rejectCodes[ack.rejectCode] ?? 0) + 1;
    }
  }

  // 2A. 优先使用 r23 ladder-events (dispatch + reconcile)
  for (const rec of evData.reconciles) {
    if (rec.outcome in outcomeCounts) outcomeCounts[rec.outcome as keyof typeof outcomeCounts]++;
    const disp = dispatchMap.get(`${rec.bootId ?? ''}:${rec.cycleId}:${rec.groupSeq}`)
      ?? dispatchFallbackMap.get(`${rec.cycleId}:${rec.groupSeq}`);
    const sym = rec.symbol ?? disp?.symbol ?? primarySymbol;
    const action: 'open' | 'close' = rec.action === 'open' ? 'open' : 'close';
    const side: CarryV2Side = rec.side ?? disp?.side ?? 'buyXyz';
    const xyzBuy = action === 'open' ? side === 'buyXyz' : side === 'sellXyz';
    const xyzLeg = rec.legs?.xyz;
    const ioLeg = rec.legs?.io;
    const xyzFilled = finiteNum(xyzLeg?.filledQty) ?? 0;
    const ioFilled = finiteNum(ioLeg?.filledQty) ?? 0;
    const filledQty = Math.min(xyzFilled, ioFilled);
    const hasBothFill = filledQty > 0 && posNum(xyzLeg?.vwapPx) !== null && posNum(ioLeg?.vwapPx) !== null;

    const causalPt = findCausalPoint(tapeBySymbol.get(sym), disp?.ts ?? rec.ts, 2_000);
    const xyzRefPx = posNum(rec.xyzRefPx) ?? posNum(disp?.xyzRefPx) ?? (causalPt ? (xyzBuy ? causalPt.aAsk0 : causalPt.aBid0) : null);
    const ioRefPx = posNum(rec.ioRefPx) ?? posNum(disp?.ioRefPx) ?? (causalPt ? (xyzBuy ? causalPt.bBid0 : causalPt.bAsk0) : null);
    const xyzLimitPx = posNum(disp?.xyzLimitPx);
    const ioLimitPx = posNum(disp?.ioLimitPx);
    const xyzFillPx = posNum(xyzLeg?.vwapPx);
    const ioFillPx = posNum(ioLeg?.vwapPx);

    const decisionSpreadBp = finiteNum(disp?.expectedExecSpreadBp)
      ?? (xyzRefPx !== null && ioRefPx !== null ? computeExecSpreadBp(action, side, xyzRefPx, ioRefPx) : null);
    const actualSpreadBp = finiteNum(rec.realizedExecSpreadBp)
      ?? (xyzFillPx !== null && ioFillPx !== null ? computeExecSpreadBp(action, side, xyzFillPx, ioFillPx) : null);

    const xyzSlipBp = finiteNum(rec.xyzSlipBp)
      ?? (xyzRefPx !== null && xyzFillPx !== null ? computeLegAdverseSlipBp(xyzBuy, xyzRefPx, xyzFillPx) : null);
    const ioSlipBp = finiteNum(rec.ioSlipBp)
      ?? (ioRefPx !== null && ioFillPx !== null ? computeLegAdverseSlipBp(!xyzBuy, ioRefPx, ioFillPx) : null);
    const netAdverseSlipBp = finiteNum(rec.adverseSlipBp)
      ?? (xyzSlipBp !== null && ioSlipBp !== null ? xyzSlipBp + ioSlipBp : null);
    if (netAdverseSlipBp !== null && hasBothFill) allAdverseSlips.push(netAdverseSlipBp);

    let limitHeadroomBp: number | null = null;
    if (xyzLimitPx !== null && ioLimitPx !== null && xyzFillPx !== null && ioFillPx !== null) {
      const hXyz = computeLegHeadroomBp(xyzBuy, xyzLimitPx, xyzFillPx);
      const hIo = computeLegHeadroomBp(!xyzBuy, ioLimitPx, ioFillPx);
      limitHeadroomBp = Math.min(hXyz, hIo);
      allLimitHeadrooms.push(limitHeadroomBp);
    }

    const maxLegFillAt = Math.max(
      finiteNum(xyzLeg?.lastFillAt) ?? 0,
      finiteNum(ioLeg?.lastFillAt) ?? 0,
    );
    const fillAt = maxLegFillAt > 0 ? maxLegFillAt : rec.ts;
    const rawDelta = finiteNum(rec.legFillDeltaMs);
    const legFillGapMs = rawDelta !== null
      ? Math.abs(rawDelta)
      : (finiteNum(xyzLeg?.firstFillAt) !== null && finiteNum(ioLeg?.firstFillAt) !== null
        ? Math.abs(xyzLeg!.firstFillAt! - ioLeg!.firstFillAt!)
        : null);
    const bookAgeMs = disp?.ts !== undefined && (finiteNum(disp.aAt) !== null || finiteNum(disp.bAt) !== null)
      ? Math.max(0, disp.ts - Math.min(finiteNum(disp.aAt) ?? disp.ts, finiteNum(disp.bAt) ?? disp.ts))
      : null;

    const xyzFeeUsdc = finiteNum(xyzLeg?.feeUsdc) ?? 0;
    const ioFeeUsdc = finiteNum(ioLeg?.feeUsdc) ?? 0;
    const totalFeeUsdc = xyzFeeUsdc + ioFeeUsdc;
    const xyzNotional = xyzFilled * (xyzFillPx ?? 0);
    const ioNotional = ioFilled * (ioFillPx ?? 0);
    const realizedXyzFeeBps = xyzNotional > 0 ? round4((xyzFeeUsdc / xyzNotional) * 10_000) : null;
    const realizedIoFeeBps = ioNotional > 0 ? round4((ioFeeUsdc / ioNotional) * 10_000) : null;
    const feeAnomaly = (realizedXyzFeeBps !== null && realizedXyzFeeBps > 1.5)
      || (realizedIoFeeBps !== null && realizedIoFeeBps > 1.5);
    const posIo = Math.max(0, ioFeeUsdc);
    const selfRebate80Usdc = round6(posIo * 0.8);
    const refRebate50Usdc = round6(posIo * 0.5);
    const rebate130Usdc = round6(selfRebate80Usdc + refRebate50Usdc);

    if (!hasBothFill) continue; // zero_miss / 未成双腿在 Section 5 统计，不污染双腿成交统计

    const dispCarry = finiteNum(disp?.features?.carryBph)
      ?? (causalPt && causalPt.aFund !== null && causalPt.bFund !== null
        ? (side === 'buyXyz' ? (causalPt.bFund - causalPt.aFund) : (causalPt.aFund - causalPt.bFund)) * 10_000
        : null);

    liveFills.push({
      source: 'ladder_events',
      symbol: sym,
      cycleId: String(rec.cycleId),
      groupSeq: rec.groupSeq,
      action,
      side,
      triggerReason: disp?.triggerReason ?? null,
      outcome: rec.outcome,
      urgent: Boolean(disp?.urgent),
      isRescue: Boolean(
        rec.action === 'reduce'
        || disp?.triggerReason === 'rescue'
        || disp?.rescueAttempt != null
        || rec.outcome === 'rescued',
      ),
      dispatchAt: disp?.ts ?? rec.ts,
      fillAt,
      qty: round6(filledQty),
      notionalUsd: round4(Math.max(xyzNotional, ioNotional)),
      xyzRefPx,
      ioRefPx,
      xyzLimitPx,
      ioLimitPx,
      xyzFillPx,
      ioFillPx,
      limitCushionBp: finiteNum(disp?.limitCushionBp),
      decisionSpreadBp: decisionSpreadBp !== null ? round4(decisionSpreadBp) : null,
      actualSpreadBp: actualSpreadBp !== null ? round4(actualSpreadBp) : null,
      xyzSlipBp: xyzSlipBp !== null ? round4(xyzSlipBp) : null,
      ioSlipBp: ioSlipBp !== null ? round4(ioSlipBp) : null,
      netAdverseSlipBp: netAdverseSlipBp !== null ? round4(netAdverseSlipBp) : null,
      limitHeadroomBp: limitHeadroomBp !== null ? round4(limitHeadroomBp) : null,
      legFillGapMs: legFillGapMs !== null ? round2(legFillGapMs) : null,
      bookAgeMs: bookAgeMs !== null ? round2(bookAgeMs) : null,
      decisionMs: finiteNum(disp?.decisionMs),
      signMs: finiteNum(disp?.signMs),
      walMs: finiteNum(disp?.walMs),
      sendMs: finiteNum(disp?.sendMs),
      headersMs: finiteNum(disp?.headersMs),
      ackMs: finiteNum(disp?.ackMs),
      reconcileMs: finiteNum(rec.reconcileMs),
      xyzFeeUsdc: round6(xyzFeeUsdc),
      ioFeeUsdc: round6(ioFeeUsdc),
      totalFeeUsdc: round6(totalFeeUsdc),
      realizedXyzFeeBps,
      realizedIoFeeBps,
      feeAnomaly,
      selfRebate80Usdc,
      refRebate50Usdc,
      rebate130Usdc,
      session: classifyNySession(fillAt),
      sigmaBp: finiteNum(disp?.features?.sigmaBp),
      baRtBp: finiteNum(disp?.features?.baRtBp) ?? (causalPt ? round4(causalPt.baRtBp) : null),
      carryBph: dispCarry !== null ? round4(dispCarry) : null,
    });
  }

  // 2B. pre-r23 降级：若无 ladder-events 双腿成交，则用自有账户 HL 成交 + 最近因果行情样本（<=2000ms）重建
  if (liveFills.length === 0 && inv && inv.events.length > 0) {
    const fillsByCoinAt = new Map<string, ReferenceFill[]>();
    for (const f of hlFills) {
      const sym = f.coin.slice(f.coin.indexOf(':') + 1);
      const list = fillsByCoinAt.get(sym) ?? [];
      list.push(f);
      fillsByCoinAt.set(sym, list);
    }
    for (const ev of inv.events) {
      const change = ev.after - ev.before;
      if (Math.abs(change) < 1e-12) continue;
      const isOpen = Math.abs(ev.after) > Math.abs(ev.before);
      const action: 'open' | 'close' = isOpen ? 'open' : 'close';
      const xyzBuy = change > 0;
      const side: CarryV2Side = isOpen ? (xyzBuy ? 'buyXyz' : 'sellXyz') : (xyzBuy ? 'sellXyz' : 'buyXyz');
      const qty = Math.abs(change);
      const causalPt = findCausalPoint(tapeBySymbol.get(ev.symbol), ev.at, 2_000);
      const xyzRefPx = causalPt ? (xyzBuy ? causalPt.aAsk0 : causalPt.aBid0) : null;
      const ioRefPx = causalPt ? (xyzBuy ? causalPt.bBid0 : causalPt.bAsk0) : null;
      const decisionSpreadBp = xyzRefPx !== null && ioRefPx !== null ? computeExecSpreadBp(action, side, xyzRefPx, ioRefPx) : null;
      const actualSpreadBp = computeExecSpreadBp(action, side, ev.aPrice, ev.bPrice);
      const xyzSlipBp = xyzRefPx !== null ? computeLegAdverseSlipBp(xyzBuy, xyzRefPx, ev.aPrice) : null;
      const ioSlipBp = ioRefPx !== null ? computeLegAdverseSlipBp(!xyzBuy, ioRefPx, ev.bPrice) : null;
      const netAdverseSlipBp = xyzSlipBp !== null && ioSlipBp !== null ? xyzSlipBp + ioSlipBp : null;
      if (netAdverseSlipBp !== null) allAdverseSlips.push(netAdverseSlipBp);

      const nearby = (fillsByCoinAt.get(ev.symbol) ?? []).filter(f => Math.abs(f.at - ev.at) <= 2_000);
      const xyzNear = nearby.filter(f => f.coin.startsWith('xyz:'));
      const ioNear = nearby.filter(f => f.coin.startsWith('io:'));
      const xyzFeeUsdc = xyzNear.reduce((s, f) => s + f.feeUsd, 0);
      const ioFeeUsdc = ioNear.reduce((s, f) => s + f.feeUsd, 0);
      const legGap = xyzNear.length && ioNear.length
        ? Math.abs(xyzNear[0].at - ioNear[0].at)
        : null;
      const xyzNotional = qty * ev.aPrice;
      const ioNotional = qty * ev.bPrice;
      const realizedXyzFeeBps = xyzNotional > 0 && xyzNear.length ? round4((xyzFeeUsdc / xyzNotional) * 10_000) : null;
      const realizedIoFeeBps = ioNotional > 0 && ioNear.length ? round4((ioFeeUsdc / ioNotional) * 10_000) : null;
      const posIo = Math.max(0, ioFeeUsdc);
      const selfRebate80Usdc = round6(posIo * 0.8);
      const refRebate50Usdc = round6(posIo * 0.5);

      liveFills.push({
        source: 'hl_fills',
        symbol: ev.symbol,
        cycleId: null,
        groupSeq: null,
        action,
        side,
        triggerReason: null,
        outcome: 'full',
        urgent: false,
        isRescue: false,
        dispatchAt: ev.at,
        fillAt: ev.at,
        qty: round6(qty),
        notionalUsd: round4(Math.max(xyzNotional, ioNotional)),
        xyzRefPx,
        ioRefPx,
        xyzLimitPx: null,
        ioLimitPx: null,
        xyzFillPx: ev.aPrice,
        ioFillPx: ev.bPrice,
        limitCushionBp: null,
        decisionSpreadBp: decisionSpreadBp !== null ? round4(decisionSpreadBp) : null,
        actualSpreadBp: round4(actualSpreadBp),
        xyzSlipBp: xyzSlipBp !== null ? round4(xyzSlipBp) : null,
        ioSlipBp: ioSlipBp !== null ? round4(ioSlipBp) : null,
        netAdverseSlipBp: netAdverseSlipBp !== null ? round4(netAdverseSlipBp) : null,
        limitHeadroomBp: null,
        legFillGapMs: legGap,
        bookAgeMs: null,
        decisionMs: null,
        signMs: null,
        walMs: null,
        sendMs: null,
        headersMs: null,
        ackMs: null,
        reconcileMs: null,
        xyzFeeUsdc: round6(xyzFeeUsdc),
        ioFeeUsdc: round6(ioFeeUsdc),
        totalFeeUsdc: round6(xyzFeeUsdc + ioFeeUsdc),
        realizedXyzFeeBps,
        realizedIoFeeBps,
        feeAnomaly: (realizedXyzFeeBps !== null && realizedXyzFeeBps > 1.5)
          || (realizedIoFeeBps !== null && realizedIoFeeBps > 1.5),
        selfRebate80Usdc,
        refRebate50Usdc,
        rebate130Usdc: round6(selfRebate80Usdc + refRebate50Usdc),
        session: classifyNySession(ev.at),
        sigmaBp: null,
        baRtBp: causalPt ? round4(causalPt.baRtBp) : null,
        carryBph: causalPt && causalPt.aFund !== null && causalPt.bFund !== null
          ? round4((side === 'buyXyz' ? causalPt.bFund - causalPt.aFund : causalPt.aFund - causalPt.bFund) * 10_000)
          : null,
      });
    }
  }

  // 逐轮拆解（来自 cycle_close）
  const cycles: CycleBreakdownRow[] = evData.cycleCloses.map(c => {
    const cid = String(c.cycleId);
    const cycFills = liveFills.filter(f => f.cycleId === cid);
    const lastExit = [...cycFills].reverse().find(f => f.action === 'close');
    const rescueCostUsdc = cycFills
      .filter(f => f.isRescue)
      .reduce((s, f) => s + ((f.netAdverseSlipBp ?? 0) / 10_000) * f.notionalUsd, 0);
    const self80 = round6(Math.max(0, c.positiveIoUsdc) * 0.8);
    const ref50 = round6(Math.max(0, c.positiveIoUsdc) * 0.5);
    const reb130 = round6(self80 + ref50);
    return {
      cycleId: cid,
      symbol: c.symbol ?? primarySymbol,
      openAt: c.openAt,
      closeAt: c.closeAt,
      holdMin: round2(c.durationMs / 60_000),
      side: c.side,
      maxLayers: c.maxLayers,
      entries: c.entries,
      exits: c.exits,
      misses: c.misses,
      rescues: c.rescues,
      grossUsdc: round6(c.grossUsdc),
      fundingUsdc: round6(c.fundingUsdc),
      rescueCostUsdc: round6(rescueCostUsdc),
      feeUsdc: round6(c.feeUsdc),
      cashNetUsdc: round6(c.cashDeltaUsdc),
      selfRebate80Usdc: self80,
      refRebate50Usdc: ref50,
      rebate130Usdc: reb130,
      net80Usdc: round6(c.cashDeltaUsdc + self80),
      net130Usdc: round6(c.cashDeltaUsdc + reb130),
      exitReason: lastExit?.triggerReason ?? (c.wasHalted ? 'halted' : c.partial ? 'partial' : 'natural'),
    };
  });

  // 汇总实盘总 PnL / 费用 / 返佣
  const xyzFeeTotal = liveFills.reduce((s, f) => s + f.xyzFeeUsdc, 0);
  const ioFeeTotal = liveFills.reduce((s, f) => s + f.ioFeeUsdc, 0);
  const positiveIoTotal = evData.cycleCloses.length
    ? evData.cycleCloses.reduce((s, c) => s + Math.max(0, c.positiveIoUsdc), 0)
    : liveFills.reduce((s, f) => s + Math.max(0, f.ioFeeUsdc), 0);
  const totalFeeUsdc = cycles.length
    ? cycles.reduce((s, c) => s + c.feeUsdc, 0)
    : xyzFeeTotal + ioFeeTotal;
  const totalGrossUsdc = cycles.length
    ? cycles.reduce((s, c) => s + c.grossUsdc, 0)
    : (inv?.summary.realizedPnlUsd ?? 0);
  const totalFundingUsdc = cycles.length
    ? cycles.reduce((s, c) => s + c.fundingUsdc, 0)
    : (inv?.summary.fundingUsd ?? 0);
  const totalRescueCostUsdc = cycles.reduce((s, c) => s + c.rescueCostUsdc, 0);
  const totalCashNetUsdc = cycles.length
    ? cycles.reduce((s, c) => s + c.cashNetUsdc, 0)
    : (totalGrossUsdc + totalFundingUsdc - totalFeeUsdc);
  const totalSelf80 = round6(positiveIoTotal * 0.8);
  const totalRef50 = round6(positiveIoTotal * 0.5);
  const totalReb130 = round6(totalSelf80 + totalRef50);
  const actualRebateUsdc = input.actualRebateUsd ?? null;

  const rttSamples = liveFills
    .map(f => f.ackMs)
    .filter((v): v is number => v !== null && Number.isFinite(v) && v >= 0);
  const liveMedianRttMs = rttSamples.length ? Math.round(summarizeDist(rttSamples).p50!) : null;

  // ==================== 4. 三端仿真（Replay $12×3 + Shadow-aligned $100×3） ====================
  const windowRows = input.rows.filter(r => r.observedAt >= from && r.observedAt < to);
  const liveDelays = [0, 150, 500];
  if (liveMedianRttMs !== null && !liveDelays.some(d => Math.abs(d - liveMedianRttMs) <= 25)) {
    liveDelays.push(liveMedianRttMs);
    liveDelays.sort((a, b) => a - b);
  }
  const refDelayMs = liveMedianRttMs !== null && liveDelays.includes(liveMedianRttMs) ? liveMedianRttMs : 150;

  const replayRuns: ReplayRunSummary[] = [];
  let refReplayTrades: CarryV2SimTradeEvent[] = [];
  let refReplayDecisions: Array<{ at: number; tick: LiveBookTick; decision: CarryV2Decision }> = [];
  let refGateSummary: Record<string, CarryV2GateCount> = {};
  let refReplayLabel = `live_12x3_${refDelayMs}ms`;

  for (const dMs of liveDelays) {
    const isRef = dMs === refDelayMs;
    const trades: CarryV2SimTradeEvent[] = [];
    const decisions: Array<{ at: number; tick: LiveBookTick; decision: CarryV2Decision }> = [];
    const sim = simulateCarryV2({
      symbols: [primarySymbol],
      rows: windowRows,
      fundingBySymbol: mergedFunding,
      config: LIVE_NVDA_REPLAY_CONFIG,
      feeBps: CARRY_V2_DEFAULT.feeBps,
      delayMs: dMs,
      forceCloseAtEnd: false,
      name: `live_12x3_${dMs}ms`,
      collectGateSummary: isRef,
      onTrade: ev => { trades.push(ev); },
      onDecision: isRef ? (_sym, tick, decision) => { decisions.push({ at: tick.observedAt, tick, decision }); } : undefined,
    });
    const misses = trades.filter(t => t.outcome === 'ioc_zero_miss').length;
    const label = `live_12x3_${dMs}ms`;
    replayRuns.push(simResultToRunSummary(label, 'live_12x3', sim, misses));
    if (isRef) {
      refReplayTrades = trades;
      refReplayDecisions = decisions;
      refGateSummary = sim.gateSummary?.bySymbol[primarySymbol] ?? sim.gateSummary?.portfolio ?? {};
      refReplayLabel = label;
    }
  }

  // Shadow 对齐（$100×3, 11 标的 / 归档内全部标的）
  const shadowConsTrades: CarryV2SimTradeEvent[] = [];
  const shadowConsSim = simulateCarryV2({
    symbols,
    rows: windowRows,
    fundingBySymbol: mergedFunding,
    config: CARRY_V2_DEFAULT,
    feeBps: 0.864,
    delayMs: 150,
    forceCloseAtEnd: false,
    name: 'shadow_conservative',
    onTrade: ev => { shadowConsTrades.push(ev); },
  });
  const shadowIdealTrades: CarryV2SimTradeEvent[] = [];
  const shadowIdealSim = simulateCarryV2({
    symbols,
    rows: windowRows,
    fundingBySymbol: mergedFunding,
    config: CARRY_V2_DEFAULT,
    feeBps: 0.8208,
    delayMs: 0,
    forceCloseAtEnd: false,
    name: 'shadow_ideal',
    onTrade: ev => { shadowIdealTrades.push(ev); },
  });

  const { delta: liveShadowDelta, symbolDeltaNet130 } = extractShadowLedgerDelta(snapshots, from, to);

  // ==================== 3. Post-Fill Markout 曲线 ====================
  const liveMarkoutInputs: MarkoutInputTrade[] = liveFills
    .filter(f => f.xyzFillPx !== null && f.ioFillPx !== null)
    .map(f => ({
      symbol: f.symbol,
      action: f.action,
      side: f.side,
      fillAt: f.fillAt,
      xyzFillPx: f.xyzFillPx!,
      ioFillPx: f.ioFillPx!,
      isRescueOrStop: f.isRescue || f.urgent || f.triggerReason === 'mtm_stop' || f.triggerReason === 'time_stop',
    }));

  const replayFilledTrades = refReplayTrades.filter(t => t.outcome === 'fill' && t.xyzFillPx !== null && t.ioFillPx !== null);
  const replayMarkoutInputs: MarkoutInputTrade[] = replayFilledTrades.map(t => ({
    symbol: t.symbol,
    action: t.action,
    side: t.side,
    fillAt: t.filledAt,
    xyzFillPx: t.xyzFillPx!,
    ioFillPx: t.ioFillPx!,
    isRescueOrStop: t.triggerReason === 'mtm_stop' || t.triggerReason === 'time_stop' || t.triggerReason === 'liqguard',
  }));

  const liveMarkouts = buildMarkoutCohorts(liveMarkoutInputs, tapeBySymbol);
  const replayMarkouts = buildMarkoutCohorts(replayMarkoutInputs, tapeBySymbol);

  // ==================== 4B. ±3000ms 贪心对拍与差异归因 ====================
  const MATCH_WINDOW_MS = 3_000;
  const primaryLiveFills = liveFills.filter(f => f.symbol === primarySymbol);
  const usedReplayIdx = new Set<number>();
  const matches: ThreeWayDiffMatch[] = [];
  const unmatched: ThreeWayUnmatchedItem[] = [];

  for (const lf of primaryLiveFills) {
    let bestIdx = -1;
    let bestAbs = Infinity;
    for (let i = 0; i < replayFilledTrades.length; i++) {
      if (usedReplayIdx.has(i)) continue;
      const rf = replayFilledTrades[i];
      if (rf.action !== lf.action || rf.side !== lf.side) continue;
      const diff = Math.abs(lf.dispatchAt - rf.triggeredAt);
      if (diff <= MATCH_WINDOW_MS && diff < bestAbs) {
        bestAbs = diff;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0) {
      usedReplayIdx.add(bestIdx);
      const rf = replayFilledTrades[bestIdx];
      matches.push({
        action: lf.action,
        side: lf.side,
        liveAt: lf.dispatchAt,
        replayAt: rf.triggeredAt,
        dtMs: lf.dispatchAt - rf.triggeredAt,
        liveSpreadBp: lf.actualSpreadBp,
        replaySpreadBp: rf.execSpreadBp,
        spreadDiffBp: lf.actualSpreadBp !== null && rf.execSpreadBp !== null
          ? round4(lf.actualSpreadBp - rf.execSpreadBp)
          : null,
        liveSlipBp: lf.netAdverseSlipBp,
        replaySlipBp: rf.adverseSlipBp,
      });
    } else {
      // 归因 live_only：查 Replay 在 ±3000ms 内最接近的决策门控
      let nearestDec: CarryV2Decision | null = null;
      let nearestDist = Infinity;
      for (const d of refReplayDecisions) {
        const dist = Math.abs(d.at - lf.dispatchAt);
        if (dist <= MATCH_WINDOW_MS && dist < nearestDist) {
          nearestDist = dist;
          nearestDec = d.decision;
        }
      }
      const hadReplayMiss = refReplayTrades.some(t =>
        (t.outcome === 'ioc_zero_miss' || t.outcome === 'leg_abort')
        && t.action === lf.action && t.side === lf.side && Math.abs(t.triggeredAt - lf.dispatchAt) <= MATCH_WINDOW_MS);
      const attribution = hadReplayMiss
        ? 'replay_ioc_miss_or_abort'
        : nearestDec
          ? `replay_gate:${nearestDec.gateDetail ?? nearestDec.reason}`
          : 'no_archive_sample_near_live';
      unmatched.push({
        who: 'live_only',
        action: lf.action,
        side: lf.side,
        at: lf.dispatchAt,
        reason: lf.triggerReason ?? lf.outcome,
        attribution,
      });
    }
  }

  for (let i = 0; i < replayFilledTrades.length; i++) {
    if (usedReplayIdx.has(i)) continue;
    const rf = replayFilledTrades[i];
    const nearbyZeroMiss = evData.reconciles.some(r =>
      (r.outcome === 'zero_miss' || r.outcome === 'single_leg') && Math.abs(r.ts - rf.triggeredAt) <= 5_000);
    const nearbyCb = evData.circuits.some(c =>
      c.cbUntil != null && rf.triggeredAt >= c.ts && rf.triggeredAt <= c.cbUntil);
    const nearbySyncGap = evData.syncGaps.some(g => Math.abs(g.ts - rf.triggeredAt) <= 60_000);
    const nearbyLife = evData.lifecycles.find(l => Math.abs(l.ts - rf.triggeredAt) <= 30_000);
    const attribution = nearbyZeroMiss
      ? 'live_ioc_zero_miss_or_single_leg'
      : nearbyCb
        ? 'live_circuit_breaker'
        : nearbySyncGap
          ? 'live_events_sync_gap'
          : nearbyLife
            ? `live_lifecycle:${nearbyLife.event}`
            : evData.dispatches.length === 0 && !input.ladderEventsPresent
              ? 'no_ladder_events_file'
              : 'live_guard_or_cooldown';
    unmatched.push({
      who: 'replay_only',
      action: rf.action,
      side: rf.side,
      at: rf.triggeredAt,
      reason: rf.triggerReason,
      attribution,
    });
  }

  // ==================== 5. 门控漏斗（机会加权 Markout）与 Fix-02 / 滑点熔断 ====================
  const liveGateCounts = new Map<string, number>();
  for (const gs of evData.gateSummaries) {
    for (const [k, v] of Object.entries(gs.byReason ?? {})) {
      if (typeof v === 'number' && Number.isFinite(v)) {
        liveGateCounts.set(k, (liveGateCounts.get(k) ?? 0) + v);
      }
    }
  }

  // 对 Replay 中每个 wouldPassEdge=true 的拦截帧按 (gateDetail, hypSide) 5 秒去重为独立机会，评估 60s/5m 可执行退出 Markout
  const gateOppAcc = new Map<string, { episodes: number; fwd60s: number[]; fwd5m: number[] }>();
  const lastEpisodeAt = new Map<string, number>();
  const primaryTape = tapeBySymbol.get(primarySymbol);
  for (const item of refReplayDecisions) {
    const dec = item.decision;
    if (dec.action !== 'hold' || !dec.wouldPassEdge) continue;
    const key = dec.gateDetail ?? dec.reason;
    const hypSide: CarryV2Side = (dec.basisBp ?? 0) >= (dec.fairBasisBp ?? 0) ? 'buyXyz' : 'sellXyz';
    const epKey = `${key}:${hypSide}`;
    const prevAt = lastEpisodeAt.get(epKey) ?? -Infinity;
    if (item.at - prevAt < 5_000) continue;
    lastEpisodeAt.set(epKey, item.at);

    const acc = gateOppAcc.get(key) ?? { episodes: 0, fwd60s: [], fwd5m: [] };
    acc.episodes++;
    const xyzEntry = hypSide === 'buyXyz' ? item.tick.aAsk0 : item.tick.aBid0;
    const ioEntry = hypSide === 'buyXyz' ? item.tick.bBid0 : item.tick.bAsk0;
    const evalFwd = (ms: number, bucket: number[]) => {
      const tol = clamp(Math.round(ms * 0.2), 2_000, 15_000);
      const fut = findForwardPoint(primaryTape, item.at + ms, tol);
      if (!fut) return;
      const execMk = hypSide === 'buyXyz'
        ? ((fut.aBid0 - xyzEntry) / xyzEntry + (ioEntry - fut.bAsk0) / ioEntry) * 10_000
        : ((xyzEntry - fut.aAsk0) / xyzEntry + (fut.bBid0 - ioEntry) / ioEntry) * 10_000;
      if (Number.isFinite(execMk)) bucket.push(execMk);
    };
    evalFwd(60_000, acc.fwd60s);
    evalFwd(300_000, acc.fwd5m);
    gateOppAcc.set(key, acc);
  }

  const allGateKeys = new Set<string>([...Object.keys(refGateSummary), ...liveGateCounts.keys()]);
  const rtNetBp = carryV2Costs(CARRY_V2_DEFAULT.feeBps, CARRY_V2_DEFAULT.ioRebateRatio).rtNetBp;
  const gates: GateOpportunityRow[] = [...allGateKeys].map(gateDetail => {
    const rep = refGateSummary[gateDetail] ?? { total: 0, wouldPassEdge: 0 };
    const opp = gateOppAcc.get(gateDetail) ?? { episodes: 0, fwd60s: [], fwd5m: [] };
    const s60 = summarizeDist(opp.fwd60s);
    const s5m = summarizeDist(opp.fwd5m);
    let verdict: GateOpportunityRow['verdict'] = 'insufficient';
    const maxSamples = Math.max(s60.count, s5m.count);
    if (maxSamples >= 3) {
      const bestMean = Math.max(s60.mean ?? -999, s5m.mean ?? -999);
      const worstMean = Math.min(s60.mean ?? 999, s5m.mean ?? 999);
      if (bestMean > rtNetBp + 1.0) verdict = 'over_tight';
      else if (worstMean < rtNetBp * 0.5) verdict = 'protective';
      else verdict = 'neutral';
    }
    return {
      gateDetail,
      replayTotalTicks: rep.total,
      replayWouldPassEdgeTicks: rep.wouldPassEdge,
      opportunityEpisodes: opp.episodes,
      liveTicks: liveGateCounts.get(gateDetail) ?? 0,
      fwd60sSamples: s60.count,
      fwd60sMeanExecBp: s60.mean,
      fwd60sP50ExecBp: s60.p50,
      fwd5mSamples: s5m.count,
      fwd5mMeanExecBp: s5m.mean,
      fwd5mP50ExecBp: s5m.p50,
      verdict,
    };
  }).sort((a, b) => (b.replayWouldPassEdgeTicks - a.replayWouldPassEdgeTicks) || (b.replayTotalTicks - a.replayTotalTicks));

  // 滑点熔断滚动-3 峰值
  let rolling3MaxBp: number | null = null;
  let overRollingLimit6Bp = 0;
  for (let i = 2; i < allAdverseSlips.length; i++) {
    const avg3 = (allAdverseSlips[i - 2] + allAdverseSlips[i - 1] + allAdverseSlips[i]) / 3;
    if (rolling3MaxBp === null || avg3 > rolling3MaxBp) rolling3MaxBp = round4(avg3);
    if (avg3 > CARRY_V2_DEFAULT.maxRollingFillSlipBp) overRollingLimit6Bp++;
  }
  const overSingleLimit10Bp = allAdverseSlips.filter(s => s > CARRY_V2_DEFAULT.maxSingleFillSlipBp).length;
  const circuitTripsByTrigger: Record<string, number> = {};
  for (const c of evData.circuits) {
    circuitTripsByTrigger[c.trigger] = (circuitTripsByTrigger[c.trigger] ?? 0) + 1;
  }

  const totalReconciles = Object.values(outcomeCounts).reduce((a, b) => a + b, 0);
  const iocFilledCount = outcomeCounts.full + outcomeCounts.partial;

  // ==================== 6. 纽约时段 / 微结构分箱 / 11 标的 Phase-2 榜单 ====================
  const nyMap = new Map<SessionBucket, { samples: number; baSum: number; live: DecomposedFillRecord[]; rep: CarryV2SimTradeEvent[] }>();
  for (const b of SESSION_BUCKETS) nyMap.set(b, { samples: 0, baSum: 0, live: [], rep: [] });
  for (const pt of primaryTape ?? []) {
    const b = nyMap.get(classifyNySession(pt.observedAt))!;
    b.samples++;
    b.baSum += pt.baRtBp;
  }
  for (const lf of primaryLiveFills) nyMap.get(lf.session)!.live.push(lf);
  for (const rt of replayFilledTrades) nyMap.get(classifyNySession(rt.filledAt))!.rep.push(rt);

  const buildRegimeRow = (
    regime: string,
    samples: number,
    baSum: number,
    liveList: readonly DecomposedFillRecord[],
    repList: readonly CarryV2SimTradeEvent[],
  ): RegimeStatsRow => {
    const spreads = liveList.map(f => f.actualSpreadBp).filter((v): v is number => v !== null);
    const slips = liveList.map(f => f.netAdverseSlipBp).filter((v): v is number => v !== null);
    const repEntries = repList.filter(t => t.action === 'open').length;
    const repCloses = repList.filter(t => t.action === 'close').length;
    const repGross = repList.reduce((s, t) => s + t.grossUsd, 0);
    const repFee = repList.reduce((s, t) => s + t.feeUsd, 0);
    const repFund = repList.reduce((s, t) => s + t.fundingUsd, 0);
    const repIoFee = repList.reduce((s, t) => s + Math.max(0, t.ioFeeUsd), 0);
    const repCash = repGross + repFund - repFee;
    const repNet130 = repCash + repIoFee * CARRY_V2_DEFAULT.ioRebateRatio;
    return {
      regime,
      sampleRows: samples,
      avgBaRtBp: samples ? round4(baSum / samples) : null,
      liveFills: liveList.length,
      liveAvgSpreadBp: spreads.length ? round4(spreads.reduce((a, b) => a + b, 0) / spreads.length) : null,
      liveAvgAdverseSlipBp: slips.length ? round4(slips.reduce((a, b) => a + b, 0) / slips.length) : null,
      replayEntries: repEntries,
      replayCloses: repCloses,
      replayGrossUsd: round6(repGross),
      replayCashNetUsd: round6(repCash),
      replayNet130Usd: round6(repNet130),
    };
  };

  const nySessions = SESSION_BUCKETS.map(b => {
    const x = nyMap.get(b)!;
    return buildRegimeRow(b, x.samples, x.baSum, x.live, x.rep);
  });

  const bucketTrades = (
    labels: readonly string[],
    classifyLive: (f: DecomposedFillRecord) => string,
    classifyRep: (t: CarryV2SimTradeEvent) => string,
  ): RegimeStatsRow[] => labels.map(lbl => buildRegimeRow(
    lbl,
    0,
    0,
    primaryLiveFills.filter(f => classifyLive(f) === lbl),
    replayFilledTrades.filter(t => classifyRep(t) === lbl),
  ));

  const sigmaRegimes = bucketTrades(
    ['sigma<2bp', 'sigma_2-5bp', 'sigma>=5bp', 'sigma_unknown'],
    f => f.sigmaBp === null ? 'sigma_unknown' : f.sigmaBp < 2 ? 'sigma<2bp' : f.sigmaBp < 5 ? 'sigma_2-5bp' : 'sigma>=5bp',
    t => t.sigmaBp < 2 ? 'sigma<2bp' : t.sigmaBp < 5 ? 'sigma_2-5bp' : 'sigma>=5bp',
  ).filter(r => r.regime !== 'sigma_unknown' || r.liveFills > 0);

  const baRtRegimes = bucketTrades(
    ['baRt<3bp', 'baRt_3-6bp', 'baRt>=6bp', 'baRt_unknown'],
    f => f.baRtBp === null ? 'baRt_unknown' : f.baRtBp < 3 ? 'baRt<3bp' : f.baRtBp < 6 ? 'baRt_3-6bp' : 'baRt>=6bp',
    t => t.baRtBp === null ? 'baRt_unknown' : t.baRtBp < 3 ? 'baRt<3bp' : t.baRtBp < 6 ? 'baRt_3-6bp' : 'baRt>=6bp',
  ).filter(r => r.regime !== 'baRt_unknown' || r.liveFills > 0 || r.replayEntries + r.replayCloses > 0);

  const carryRegimes = bucketTrades(
    ['neg_carry<-0.15', 'neutral_carry', 'pos_carry>+0.15', 'carry_unknown'],
    f => f.carryBph === null ? 'carry_unknown' : f.carryBph < -0.15 ? 'neg_carry<-0.15' : f.carryBph > 0.15 ? 'pos_carry>+0.15' : 'neutral_carry',
    t => t.carryBph < -0.15 ? 'neg_carry<-0.15' : t.carryBph > 0.15 ? 'pos_carry>+0.15' : 'neutral_carry',
  ).filter(r => r.regime !== 'carry_unknown' || r.liveFills > 0);

  // 11 标的 Phase-2 榜单（复用 shadowConsSim 0.864bp / 150ms 结果 + 行情微结构统计）
  const symbolLeaderboard: SymbolLeaderboardRow[] = symbols.map(sym => {
    const pts = tapeBySymbol.get(sym) ?? [];
    const sv = shadowConsSim.ledger.symbols.find(s => s.symbol === sym);
    let l2Count = 0;
    let baSum = 0;
    let bboSum = 0;
    let bboN = 0;
    let carryN = 0;
    let posCarryN = 0;
    for (const p of pts) {
      if (p.book === 'l2') l2Count++;
      baSum += p.baRtBp;
      if (p.minBboUsd !== null) { bboSum += p.minBboUsd; bboN++; }
      if (p.aFund !== null && p.bFund !== null) {
        carryN++;
        if (Math.abs(p.bFund - p.aFund) > 1e-7) posCarryN++;
      }
    }
    const entries = sv?.entries ?? 0;
    const natCloses = sv?.naturalCloses ?? 0;
    const natRate = entries > 0 ? round4(natCloses / entries) : null;
    const net130 = round6(sv?.netWithRebateUsd ?? 0);
    const maxDD = round6(sv?.maxDrawdownWithRebateUsd ?? 0);
    const retToDD = maxDD > 1e-9 ? round4(net130 / maxDD) : null;
    const avgBa = pts.length ? round4(baSum / pts.length) : null;
    const avgBbo = bboN ? round2(bboSum / bboN) : null;
    const candidate: 'READY' | 'WATCH' | 'AVOID' =
      entries >= 3 && net130 > 0 && (natRate ?? 0) >= 0.65 && (sv?.legAborts ?? 0) <= Math.max(1, Math.floor(entries * 0.15))
        ? 'READY'
        : entries > 0 && net130 >= -0.05
          ? 'WATCH'
          : 'AVOID';
    return {
      symbol: sym,
      samples: pts.length,
      l2Share: pts.length ? round4(l2Count / pts.length) : null,
      avgBaRtBp: avgBa,
      avgMinBboUsd: avgBbo,
      posCarryPct: carryN ? round4(posCarryN / carryN) : null,
      entries,
      naturalCloses: natCloses,
      naturalCloseRate: natRate,
      legAborts: sv?.legAborts ?? 0,
      grossUsd: round6(sv?.grossUsd ?? 0),
      fundingUsd: round6(sv?.fundingUsd ?? 0),
      feesUsd: round6(sv?.feesUsd ?? 0),
      cashNetUsd: round6(sv?.cashNetUsd ?? 0),
      net130Usd: net130,
      maxDD130Usd: maxDD,
      retToDD,
      shadowDeltaNet130Usd: symbolDeltaNet130.get(sym) ?? null,
      candidate,
    };
  }).sort((a, b) => b.net130Usd - a.net130Usd || b.entries - a.entries);

  // ==================== 7. 严格因果 Walk-Forward 参数扫描（--sweep） ====================
  let section7Sweep: PostTradeReport['section7Sweep'] = {
    enabled: Boolean(input.sweep),
    splitAt: null,
    isHours: 0,
    oosHours: 0,
    baselineIs: null,
    baselineOos: null,
    variants: [],
  };

  if (input.sweep && windowRows.length > 0 && to > from) {
    const splitAt = Math.floor((from + to) / 2);
    const isRows = windowRows.filter(r => r.observedAt < splitAt);
    const oosRows = windowRows.filter(r => r.observedAt >= splitAt);
    const isFunding: Record<string, FundingPoint[]> = {};
    const oosFunding: Record<string, FundingPoint[]> = {};
    for (const s of [primarySymbol]) {
      const pts = mergedFunding[s] ?? [];
      isFunding[s] = pts.filter(p => p.at < splitAt);
      oosFunding[s] = pts;
    }

    const evalSplit = (rowsPart: readonly ReplayRow[], fundPart: Record<string, FundingPoint[]>, patch: Partial<CarryV2Config>) => {
      const res = simulateCarryV2({
        symbols: [primarySymbol],
        rows: rowsPart,
        fundingBySymbol: fundPart,
        config: { ...LIVE_NVDA_REPLAY_CONFIG, ...patch },
        feeBps: CARRY_V2_DEFAULT.feeBps,
        delayMs: refDelayMs,
        forceCloseAtEnd: true,
      });
      return {
        entries: res.ledger.entries,
        natClosePct: res.naturalCloseRate !== null ? round2(res.naturalCloseRate * 100) : null,
        aborts: res.ledger.legAborts,
        cashNetUsd: round6(res.ledger.cashNetUsd),
        net130Usd: round6(res.ledger.netWithRebateUsd),
        retToDD: res.returnToDrawdownWithRebate,
      };
    };

    const baseIs = evalSplit(isRows, isFunding, {});
    const baseOos = evalSplit(oosRows, oosFunding, {});

    const grid: Array<{ param: string; valueLabel: string; isDefault: boolean; patch: Partial<CarryV2Config> }> = [
      ...[2.5, 3.0, 3.2, 3.5, 4.0].map(v => ({ param: 'openBaseEdgeBp', valueLabel: `${v}bp`, isDefault: v === 3.2, patch: { openBaseEdgeBp: v } })),
      ...[0.6, 0.8, 0.9, 1.0, 1.2].map(v => ({ param: 'openSigmaMult', valueLabel: `${v}×`, isDefault: v === 0.9, patch: { openSigmaMult: v } })),
      ...([
        [2, 300], [2, 500], [2, 800], [3, 750],
      ] as const).map(([k, ms]) => ({
        param: 'openConfirm', valueLabel: `${k}f/${ms}ms`, isDefault: k === 2 && ms === 500,
        patch: { openConfirmFrames: k, confirmFrames: k, openMinConfirmMs: ms, minConfirmMs: ms },
      })),
      ...[8.0, 10.0, 12.0].map(v => ({ param: 'maxBaRtOpenBp', valueLabel: `${v}bp`, isDefault: v === 10.0, patch: { maxBaRtOpenBp: v } })),
      ...[4.5, 6.0, 8.0].map(v => ({ param: 'maxBaBOpenBp', valueLabel: `${v}bp`, isDefault: v === 6.0, patch: { maxBaBOpenBp: v } })),
      ...[0.30, 0.42, 0.55].map(v => ({ param: 'bboDepthFraction', valueLabel: `${v}`, isDefault: v === 0.42, patch: { bboDepthFraction: v } })),
      ...[4.0, 4.8, 5.5].map(v => ({ param: 'closeGrossTargetBp', valueLabel: `${v}bp`, isDefault: v === 4.8, patch: { closeGrossTargetBp: v } })),
      ...[12.0, 15.0, 20.0].map(v => ({ param: 'stopLossMtmBp', valueLabel: `${v}bp`, isDefault: v === 15.0, patch: { stopLossMtmBp: v } })),
      ...[2.5, 4.0, 6.0].map(v => ({ param: 'maxHoldNegHours', valueLabel: `${v}h`, isDefault: v === 4.0, patch: { maxHoldNegHours: v } })),
      ...[9.0, 11.0, 14.0].map(v => ({ param: 'minLimitCushionBp', valueLabel: `${v}bp`, isDefault: v === 11.0, patch: { minLimitCushionBp: v } })),
    ];

    const variants: SweepVariantRow[] = grid.map(g => {
      const rIs = g.isDefault ? baseIs : evalSplit(isRows, isFunding, g.patch);
      const rOos = g.isDefault ? baseOos : evalSplit(oosRows, oosFunding, g.patch);
      const isDN = round6(rIs.net130Usd - baseIs.net130Usd);
      const oosDN = round6(rOos.net130Usd - baseOos.net130Usd);
      const signFlip = (isDN > 1e-6 && oosDN < -1e-6) || (isDN < -1e-6 && oosDN > 1e-6);
      const fragility: SweepVariantRow['fragility'] = signFlip
        ? 'sign_flip'
        : isDN > 1e-6 && oosDN > 1e-6
          ? 'robust_gain'
          : isDN < -1e-6 && oosDN < -1e-6
            ? 'robust_loss'
            : 'flat';
      return {
        param: g.param,
        valueLabel: g.valueLabel,
        isDefault: g.isDefault,
        isDeltaEntries: rIs.entries - baseIs.entries,
        isDeltaNatClosePct: rIs.natClosePct !== null && baseIs.natClosePct !== null ? round2(rIs.natClosePct - baseIs.natClosePct) : null,
        isDeltaAborts: rIs.aborts - baseIs.aborts,
        isDeltaCashNetUsd: round6(rIs.cashNetUsd - baseIs.cashNetUsd),
        isDeltaNet130Usd: isDN,
        isDeltaRetToDD: rIs.retToDD !== null && baseIs.retToDD !== null ? round4(rIs.retToDD - baseIs.retToDD) : null,
        oosDeltaEntries: rOos.entries - baseOos.entries,
        oosDeltaNatClosePct: rOos.natClosePct !== null && baseOos.natClosePct !== null ? round2(rOos.natClosePct - baseOos.natClosePct) : null,
        oosDeltaAborts: rOos.aborts - baseOos.aborts,
        oosDeltaCashNetUsd: round6(rOos.cashNetUsd - baseOos.cashNetUsd),
        oosDeltaNet130Usd: oosDN,
        oosDeltaRetToDD: rOos.retToDD !== null && baseOos.retToDD !== null ? round4(rOos.retToDD - baseOos.retToDD) : null,
        signFlip,
        fragility,
      };
    });

    section7Sweep = {
      enabled: true,
      splitAt,
      isHours: round4((splitAt - from) / HOUR_MS),
      oosHours: round4((to - splitAt) / HOUR_MS),
      baselineIs: baseIs,
      baselineOos: baseOos,
      variants,
    };
  }

  const report: PostTradeReport = {
    schema: 1,
    algoVersion: CARRY_ALGO_VERSION,
    generatedAt: input.nowMs ?? Date.now(),
    primarySymbol,
    symbols,
    window: { from, to, durationHours },
    section1Integrity: {
      totalRows: windowRows.length,
      sampleRows,
      gapRows,
      connectRows,
      disconnectRows,
      maxHoleMs,
      fundingSource: input.fundingSource ?? (totalFundingPoints > 0 ? 'samples' : 'none'),
      fundingPoints: totalFundingPoints,
      expectedFundingHours,
      perSymbol: perSymbolIntegrity,
      ladderEvents: {
        present: Boolean(input.ladderEventsPresent || (input.ladderEvents?.length ?? 0) > 0),
        total: evData.dispatches.length + evData.reconciles.length + evData.cycleCloses.length
          + evData.gateSummaries.length + evData.circuits.length + evData.lifecycles.length + evData.syncGaps.length,
        parseErrors: input.ladderEventsParseErrors ?? 0,
        bootCount: evData.bootIds.size,
        syncGaps: evData.syncGaps.length,
        byType: evData.byType,
      },
      snapshots: {
        present: Boolean(input.snapshotsPresent || snapshots.length > 0),
        total: snapshots.length,
        parseErrors: input.snapshotsParseErrors ?? 0,
        firstAt: snapshots[0]?.capturedAt ?? null,
        lastAt: snapshots.at(-1)?.capturedAt ?? null,
      },
      hlHistory: {
        present: Boolean(input.hlHistoryPresent || hlFills.length > 0 || hlFunding.length > 0),
        fills: hlFills.length,
        fundingRows: hlFunding.length,
        matchedEvents: inv?.events.length ?? 0,
        unmatchedFills: inv
          ? Object.values(inv.summary.bySymbol).reduce((s, x) => s + x.unmatchedFills, 0)
          : 0,
        chainBreaks: inv
          ? Object.values(inv.summary.bySymbol).reduce((s, x) => s + x.chainBreaks, 0)
          : 0,
        crossCheckMatchedFills,
        crossCheckTotalFills: hlFills.length,
        crossCheckRate,
      },
    },
    section2Pnl: {
      liveFillCount: liveFills.length,
      liveCycleCount: cycles.length,
      feeAnomalyCount: liveFills.filter(f => f.feeAnomaly).length,
      totals: {
        grossUsdc: round6(totalGrossUsdc),
        fundingUsdc: round6(totalFundingUsdc),
        rescueCostUsdc: round6(totalRescueCostUsdc),
        feeUsdc: round6(totalFeeUsdc),
        xyzFeeUsdc: round6(xyzFeeTotal),
        ioFeeUsdc: round6(ioFeeTotal),
        positiveIoFeeUsdc: round6(positiveIoTotal),
        cashNetUsdc: round6(totalCashNetUsdc),
        selfRebate80Usdc: totalSelf80,
        refRebate50Usdc: totalRef50,
        rebate130Usdc: totalReb130,
        net80Usdc: round6(totalCashNetUsdc + totalSelf80),
        net130Usdc: round6(totalCashNetUsdc + totalReb130),
        actualRebateUsdc,
        actualVsExpectedRebateDiffUsdc: actualRebateUsdc !== null ? round6(actualRebateUsdc - totalReb130) : null,
      },
      spreadAndSlip: {
        decisionSpreadBp: summarizeDist(liveFills.map(f => f.decisionSpreadBp).filter((v): v is number => v !== null)),
        actualSpreadBp: summarizeDist(liveFills.map(f => f.actualSpreadBp).filter((v): v is number => v !== null)),
        xyzSlipBp: summarizeDist(liveFills.map(f => f.xyzSlipBp).filter((v): v is number => v !== null)),
        ioSlipBp: summarizeDist(liveFills.map(f => f.ioSlipBp).filter((v): v is number => v !== null)),
        netAdverseSlipBp: summarizeDist(liveFills.map(f => f.netAdverseSlipBp).filter((v): v is number => v !== null)),
        limitHeadroomBp: summarizeDist(liveFills.map(f => f.limitHeadroomBp).filter((v): v is number => v !== null)),
        legFillGapMs: summarizeDist(liveFills.map(f => f.legFillGapMs).filter((v): v is number => v !== null)),
      },
      latencyWaterfallMs: {
        bookAgeMs: summarizeDist(liveFills.map(f => f.bookAgeMs).filter((v): v is number => v !== null)),
        decisionMs: summarizeDist(liveFills.map(f => f.decisionMs).filter((v): v is number => v !== null)),
        signMs: summarizeDist(liveFills.map(f => f.signMs).filter((v): v is number => v !== null)),
        walMs: summarizeDist(liveFills.map(f => f.walMs).filter((v): v is number => v !== null)),
        sendMs: summarizeDist(liveFills.map(f => f.sendMs).filter((v): v is number => v !== null)),
        headersMs: summarizeDist(liveFills.map(f => f.headersMs).filter((v): v is number => v !== null)),
        ackMs: summarizeDist(liveFills.map(f => f.ackMs).filter((v): v is number => v !== null)),
        reconcileMs: summarizeDist(liveFills.map(f => f.reconcileMs).filter((v): v is number => v !== null)),
        liveMedianRttMs,
      },
      fills: liveFills,
      cycles,
    },
    section3Markouts: {
      live: liveMarkouts,
      replay: replayMarkouts,
    },
    section4ThreeWay: {
      replayRuns,
      shadowBaseline: {
        conservative: simResultToRunSummary('shadow_100_3_cons_150ms', 'shadow_100_3', shadowConsSim, shadowConsTrades.filter(t => t.outcome === 'ioc_zero_miss').length),
        ideal: simResultToRunSummary('shadow_100_3_ideal_0ms', 'shadow_100_3', shadowIdealSim, shadowIdealTrades.filter(t => t.outcome === 'ioc_zero_miss').length),
      },
      liveShadowDelta,
      alignment: {
        referenceReplayLabel: refReplayLabel,
        matchWindowMs: MATCH_WINDOW_MS,
        matchedCount: matches.length,
        liveOnlyCount: unmatched.filter(u => u.who === 'live_only').length,
        replayOnlyCount: unmatched.filter(u => u.who === 'replay_only').length,
        matchRateVsLive: primaryLiveFills.length ? round4(matches.length / primaryLiveFills.length) : null,
        matchRateVsReplay: replayFilledTrades.length ? round4(matches.length / replayFilledTrades.length) : null,
        matches,
        unmatched,
      },
    },
    section5GatesAndFix02: {
      gates,
      fix02: {
        dispatches: evData.dispatches.length,
        fullFills: outcomeCounts.full,
        partialFills: outcomeCounts.partial,
        singleLegCount: outcomeCounts.single_leg,
        zeroMissCount: outcomeCounts.zero_miss,
        rescuedCount: outcomeCounts.rescued,
        conflictCount: outcomeCounts.conflict,
        iocFillRate: totalReconciles ? round4(iocFilledCount / totalReconciles) : null,
        zeroMissRate: totalReconciles ? round4(outcomeCounts.zero_miss / totalReconciles) : null,
        rescueRate: totalReconciles ? round4(outcomeCounts.rescued / totalReconciles) : null,
        limitCushionBp: summarizeDist(allLimitCushions),
        limitHeadroomBp: summarizeDist(allLimitHeadrooms),
        rejectCodes,
      },
      slippageBreaker: {
        adverseSlipBp: summarizeDist(allAdverseSlips),
        rolling3MaxBp,
        overSingleLimit10Bp,
        overRollingLimit6Bp,
        circuitTripsByTrigger,
      },
    },
    section6RegimesAndSymbols: {
      nySessions,
      sigmaRegimes,
      baRtRegimes,
      carryRegimes,
      symbolLeaderboard,
    },
    section7Sweep,
  };

  return sanitizeDeep(report);
}

// ==================== Markdown 报告渲染（严格零 0x） ====================

function mdTable(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  if (!rows.length) return '_（无记录）_';
  const head = '| ' + headers.join(' | ') + ' |';
  const sep = '| ' + headers.map(() => '---').join(' | ') + ' |';
  const body = rows.map(r => '| ' + r.join(' | ') + ' |');
  return [head, sep, ...body].join('\n');
}

const fNum = (v: number | null, d = 2, signed = false) =>
  v === null ? 'n/a' : `${signed && v >= 0 ? '+' : ''}${v.toFixed(d)}`;
const fPct = (v: number | null) => v === null ? 'n/a' : `${(v * 100).toFixed(1)}%`;
const fUsd = (v: number | null) => v === null ? 'n/a' : `${v >= 0 ? '+' : ''}$${v.toFixed(4)}`;

export function formatPostTradeMarkdown(report: PostTradeReport): string {
  const lines: string[] = [];
  const s1 = report.section1Integrity;
  const s2 = report.section2Pnl;
  const s4 = report.section4ThreeWay;
  const s5 = report.section5GatesAndFix02;
  const s6 = report.section6RegimesAndSymbols;
  const s7 = report.section7Sweep;

  lines.push(`# XYZ–IO 盘后复盘与策略迭代报告 (${report.algoVersion})`);
  lines.push('');
  lines.push(`- **时间窗 (UTC)**: \`${new Date(report.window.from).toISOString()}\` -> \`${new Date(report.window.to).toISOString()}\` (${report.window.durationHours.toFixed(2)}h)`);
  lines.push(`- **主交易标的**: \`${report.primarySymbol}\` | **全量扫描标的 (${report.symbols.length})**: ${report.symbols.join(', ')}`);
  lines.push(`- **实盘成交 / 轮次**: ${s2.liveFillCount} 笔双腿成交 / ${s2.liveCycleCount} 轮 | **CashNet**: ${fUsd(s2.totals.cashNetUsdc)} | **Net130**: ${fUsd(s2.totals.net130Usdc)}`);
  if (s2.feeAnomalyCount > 0) {
    lines.push(`- **费率告警**: 发现 **${s2.feeAnomalyCount}** 笔单腿实付费率 > 1.5bp（疑似 Growth Mode 失效或费率档变动！）`);
  }
  lines.push('');

  // 1. Data Integrity & Coverage
  lines.push('## 1. 数据完整性与覆盖度 (Data Integrity & Coverage)');
  lines.push('');
  lines.push(`- 行情归档: ${s1.sampleRows} sample / ${s1.totalRows} rows, gaps=${s1.gapRows}, connect=${s1.connectRows}, disconnect=${s1.disconnectRows}, maxHole=${(s1.maxHoleMs / 1000).toFixed(1)}s`);
  lines.push(`- 资金费率: source=\`${s1.fundingSource}\`, points=${s1.fundingPoints} (expected ~${s1.expectedFundingHours}h/sym)`);
  lines.push(`- 实盘执行事件 (\`ladder-events.jsonl\`): present=${s1.ladderEvents.present}, total=${s1.ladderEvents.total}, boots=${s1.ladderEvents.bootCount}, syncGaps=${s1.ladderEvents.syncGaps}, parseErrors=${s1.ladderEvents.parseErrors}, byType=${JSON.stringify(s1.ladderEvents.byType)}`);
  lines.push(`- 控制面快照 (\`snapshots.jsonl\`): present=${s1.snapshots.present}, total=${s1.snapshots.total}, parseErrors=${s1.snapshots.parseErrors}`);
  lines.push(`- 账户实盘流水 (HL History): present=${s1.hlHistory.present}, fills=${s1.hlHistory.fills}, matchedEvents=${s1.hlHistory.matchedEvents}, unmatchedFills=${s1.hlHistory.unmatchedFills}, chainBreaks=${s1.hlHistory.chainBreaks}, crossCheck=${fPct(s1.hlHistory.crossCheckRate)}`);
  lines.push('');
  lines.push(mdTable(
    ['Symbol', 'Samples', 'L2%', 'Lag p50(ms)', 'Lag p95(ms)', 'MaxHole(s)', 'FundHrs'],
    s1.perSymbol.map(p => [
      p.symbol, String(p.samples), fPct(p.l2Share), fNum(p.lagP50Ms, 1), fNum(p.lagP95Ms, 1),
      (p.maxHoleMs / 1000).toFixed(1), String(p.fundingHours),
    ]),
  ));
  lines.push('');

  // 2. Per-Fill & Per-Cycle PnL Decomposition
  lines.push('## 2. 逐笔与逐轮 PnL / 滑点 / 延迟拆解 (Per-Fill & Per-Cycle Decomposition)');
  lines.push('');
  lines.push(`- **总账**: Gross=${fUsd(s2.totals.grossUsdc)} | Funding=${fUsd(s2.totals.fundingUsdc)} | RescueCost=${fUsd(s2.totals.rescueCostUsdc)} | Fees=$${s2.totals.feeUsdc.toFixed(4)} (xyz=$${s2.totals.xyzFeeUsdc.toFixed(4)}, io=$${s2.totals.ioFeeUsdc.toFixed(4)})`);
  lines.push(`- **返佣与净利**: CashNet=${fUsd(s2.totals.cashNetUsdc)} | Self80=${fUsd(s2.totals.selfRebate80Usdc)} | Ref50=${fUsd(s2.totals.refRebate50Usdc)} | Net80=${fUsd(s2.totals.net80Usdc)} | Net130=${fUsd(s2.totals.net130Usdc)}${s2.totals.actualRebateUsdc !== null ? ` | ActualRebate=${fUsd(s2.totals.actualRebateUsdc)} (diff=${fUsd(s2.totals.actualVsExpectedRebateDiffUsdc)})` : ''}`);
  lines.push('');
  const sp = s2.spreadAndSlip;
  const lt = s2.latencyWaterfallMs;
  lines.push('### 价差、滑点与延迟瀑布分布');
  const metricRows: Array<[string, DistStats]> = [
    ['decisionSpreadBp', sp.decisionSpreadBp],
    ['actualSpreadBp', sp.actualSpreadBp],
    ['xyzSlipBp', sp.xyzSlipBp],
    ['ioSlipBp', sp.ioSlipBp],
    ['netAdverseSlipBp', sp.netAdverseSlipBp],
    ['limitHeadroomBp', sp.limitHeadroomBp],
    ['legFillGapMs', sp.legFillGapMs],
    ['bookAgeMs', lt.bookAgeMs],
    ['decisionMs', lt.decisionMs],
    ['signMs', lt.signMs],
    ['walMs', lt.walMs],
    ['sendMs', lt.sendMs],
    ['headersMs', lt.headersMs],
    ['ackMs', lt.ackMs],
    ['reconcileMs', lt.reconcileMs],
  ];
  lines.push(mdTable(
    ['Metric', 'Count', 'Mean', 'p10', 'p50', 'p90', 'p99', 'Max'],
    metricRows.map(([name, d]) => [
      name, String(d.count), fNum(d.mean, 2), fNum(d.p10, 2), fNum(d.p50, 2), fNum(d.p90, 2), fNum(d.p99, 2), fNum(d.max, 2),
    ]),
  ));
  lines.push('');
  lines.push('### 逐轮账目明细 (Per-Cycle)');
  lines.push(mdTable(
    ['Cycle', 'Side', 'Hold(m)', 'Lyr/Ent/Ext/Miss/Rsc', 'Gross', 'Fund', 'Fee', 'CashNet', 'Net80', 'Net130', 'ExitReason'],
    s2.cycles.map(c => [
      c.cycleId, c.side, c.holdMin.toFixed(1),
      `${c.maxLayers}/${c.entries}/${c.exits}/${c.misses}/${c.rescues}`,
      fUsd(c.grossUsdc), fUsd(c.fundingUsdc), `$${c.feeUsdc.toFixed(4)}`,
      fUsd(c.cashNetUsdc), fUsd(c.net80Usdc), fUsd(c.net130Usdc), c.exitReason,
    ]),
  ));
  lines.push('');

  // 3. Post-Fill Markout Curves
  lines.push('## 3. 成交后多时间窗 Markout 曲线 (1s / 5s / 30s / 60s / 5m / 15m)');
  lines.push('');
  const renderMarkouts = (title: string, cohorts: readonly MarkoutCohort[]) => {
    lines.push(`### ${title}`);
    const rows: string[][] = [];
    for (const c of cohorts) {
      for (const h of c.horizons) {
        rows.push([
          `${c.cohort} (n=${c.trades})`, h.horizon, String(h.samples),
          fNum(h.xyzMeanBp, 2, true), fNum(h.ioMeanBp, 2, true),
          fNum(h.spreadMidMeanBp, 2, true), fNum(h.spreadMidP50Bp, 2, true),
          `${fNum(h.spreadMidP25Bp, 1, true)}/${fNum(h.spreadMidP75Bp, 1, true)}`,
          fPct(h.spreadMidHitRate), fNum(h.execExitMeanBp, 2, true), fPct(h.execExitHitRate),
        ]);
      }
    }
    lines.push(mdTable(
      ['Cohort', 'H', 'N', 'XYZ(bp)', 'IO(bp)', 'MidMean(bp)', 'MidP50(bp)', 'P25/P75', 'MidHit%', 'ExecMean(bp)', 'ExecHit%'],
      rows,
    ));
    lines.push('');
  };
  renderMarkouts('实盘成交 Markout (Live)', report.section3Markouts.live);
  renderMarkouts('仿真成交 Markout (Replay $12×3)', report.section3Markouts.replay);

  // 4. Live vs Replay vs Shadow Three-Way Diff
  lines.push('## 4. Live vs Replay ($12×3) vs Shadow 三端对拍与差异归因');
  lines.push('');
  lines.push(mdTable(
    ['Run', 'Fee(bp)', 'Delay(ms)', 'Entries', 'NatClose%', 'Aborts', 'ZeroMiss', 'Gross', 'Fund', 'Fee', 'CashNet', 'Net130', 'MaxDD', 'Ret/DD'],
    [...s4.replayRuns, s4.shadowBaseline.conservative, s4.shadowBaseline.ideal].map(r => [
      r.label, r.feeBps.toFixed(4), String(r.delayMs), String(r.entries), fPct(r.naturalCloseRate),
      String(r.legAborts), String(r.iocZeroMisses), fUsd(r.grossUsd), fUsd(r.fundingUsd),
      `$${r.feesUsd.toFixed(4)}`, fUsd(r.cashNetUsd), fUsd(r.net130Usd), `$${r.maxDD130Usd.toFixed(4)}`, fNum(r.retToDD, 2),
    ]),
  ));
  lines.push('');
  if (s4.liveShadowDelta.available && s4.liveShadowDelta.conservative) {
    const sc = s4.liveShadowDelta.conservative;
    lines.push(`- **实盘控制面 Shadow 增量** (\`${new Date(s4.liveShadowDelta.fromAt!).toISOString()}\` -> \`${new Date(s4.liveShadowDelta.toAt!).toISOString()}\`): conservative entries=${sc.entries}, natCloses=${sc.naturalCloses}, aborts=${sc.legAborts}, CashNet=${fUsd(sc.cashNetUsd)}, Net130=${fUsd(sc.net130Usd)}`);
  } else {
    lines.push('- **实盘控制面 Shadow 增量**: 当前窗口内 `snapshots.jsonl` 不足 2 帧，暂无法计算控制面影子增量。');
  }
  const al = s4.alignment;
  lines.push(`- **事件级对拍** (对照 \`${al.referenceReplayLabel}\`, 窗 ±${al.matchWindowMs}ms): matched=${al.matchedCount}, live_only=${al.liveOnlyCount}, replay_only=${al.replayOnlyCount} (matchVsLive=${fPct(al.matchRateVsLive)}, matchVsReplay=${fPct(al.matchRateVsReplay)})`);
  if (al.unmatched.length) {
    lines.push('');
    lines.push(mdTable(
      ['Who', 'Time (UTC)', 'Action', 'Side', 'Reason', 'Attribution'],
      al.unmatched.slice(0, 40).map(u => [
        u.who, new Date(u.at).toISOString(), u.action, u.side, u.reason, u.attribution,
      ]),
    ));
  }
  lines.push('');

  // 5. Gate-Rejection Funnel & Fix-02 / Slippage Breaker
  lines.push('## 5. 门控拦截漏斗（机会加权前瞻 Markout）与 Fix-02 / 滑点熔断');
  lines.push('');
  lines.push(mdTable(
    ['GateDetail', 'RepTicks', 'EdgePassTicks', 'Episodes(5s)', 'LiveTicks', '60sN', '60sExecMean(bp)', '60sP50', '5mN', '5mExecMean(bp)', 'Verdict'],
    s5.gates.slice(0, 25).map(g => [
      g.gateDetail, String(g.replayTotalTicks), String(g.replayWouldPassEdgeTicks), String(g.opportunityEpisodes),
      String(g.liveTicks), String(g.fwd60sSamples), fNum(g.fwd60sMeanExecBp, 2, true), fNum(g.fwd60sP50ExecBp, 2, true),
      String(g.fwd5mSamples), fNum(g.fwd5mMeanExecBp, 2, true), g.verdict,
    ]),
  ));
  lines.push('');
  const fx = s5.fix02;
  const sb = s5.slippageBreaker;
  lines.push(`- **Fix-02 IOC 成交漏斗**: dispatches=${fx.dispatches}, full=${fx.fullFills}, partial=${fx.partialFills}, singleLeg=${fx.singleLegCount}, zeroMiss=${fx.zeroMissCount}, rescued=${fx.rescuedCount}, conflict=${fx.conflictCount} | fillRate=${fPct(fx.iocFillRate)}, zeroMissRate=${fPct(fx.zeroMissRate)}, rescueRate=${fPct(fx.rescueRate)}`);
  lines.push(`- **Fix-02 限价带宽与余量**: cushionBp p50=${fNum(fx.limitCushionBp.p50, 2)} (p90=${fNum(fx.limitCushionBp.p90, 2)}) | headroomBp p10=${fNum(fx.limitHeadroomBp.p10, 2)}, p50=${fNum(fx.limitHeadroomBp.p50, 2)} | rejectCodes=${JSON.stringify(fx.rejectCodes)}`);
  lines.push(`- **滑点熔断健康度**: adverseSlipBp p50=${fNum(sb.adverseSlipBp.p50, 2)}, p90=${fNum(sb.adverseSlipBp.p90, 2)}, p99=${fNum(sb.adverseSlipBp.p99, 2)}, max=${fNum(sb.adverseSlipBp.max, 2)} | rolling3Max=${fNum(sb.rolling3MaxBp, 2)}bp | >10bp=${sb.overSingleLimit10Bp}, roll3>6bp=${sb.overRollingLimit6Bp} | trips=${JSON.stringify(sb.circuitTripsByTrigger)}`);
  lines.push('');

  // 6. Regimes & 11-Symbol Phase-2 Leaderboard
  lines.push('## 6. 纽约交易时段 / 微结构分箱与 11 标的 Phase-2 扩容榜单');
  lines.push('');
  const renderRegime = (title: string, rows: readonly RegimeStatsRow[]) => {
    lines.push(`### ${title}`);
    lines.push(mdTable(
      ['Regime', 'Samples', 'AvgBaRt(bp)', 'LiveFills', 'LiveSpread(bp)', 'LiveSlip(bp)', 'RepEnt/Cls', 'RepCashNet', 'RepNet130'],
      rows.map(r => [
        r.regime, String(r.sampleRows), fNum(r.avgBaRtBp, 2), String(r.liveFills),
        fNum(r.liveAvgSpreadBp, 2, true), fNum(r.liveAvgAdverseSlipBp, 2, true),
        `${r.replayEntries}/${r.replayCloses}`, fUsd(r.replayCashNetUsd), fUsd(r.replayNet130Usd),
      ]),
    ));
    lines.push('');
  };
  renderRegime('纽约交易时段分箱 (America/New_York DST-Aware)', s6.nySessions);
  renderRegime('波动率 (sigmaBp) 分箱', s6.sigmaRegimes);
  renderRegime('双腿总点差 (baRtBp) 分箱', s6.baRtRegimes);
  renderRegime('资金费套息方向 (carryBph) 分箱', s6.carryRegimes);

  lines.push('### 11 标的 Phase-2 扩容榜单 (Shadow 0.864bp / 150ms 口径)');
  lines.push(mdTable(
    ['Symbol', 'Samples', 'AvgBaRt', 'AvgBBO($)', 'PosCarry%', 'Entries', 'NatClose%', 'Aborts', 'Gross', 'Fund', 'CashNet', 'Net130', 'MaxDD', 'Ret/DD', 'ShadowΔ130', 'Status'],
    s6.symbolLeaderboard.map(r => [
      r.symbol, String(r.samples), fNum(r.avgBaRtBp, 2), fNum(r.avgMinBboUsd, 0), fPct(r.posCarryPct),
      String(r.entries), fPct(r.naturalCloseRate), String(r.legAborts),
      fUsd(r.grossUsd), fUsd(r.fundingUsd), fUsd(r.cashNetUsd), fUsd(r.net130Usd),
      `$${r.maxDD130Usd.toFixed(4)}`, fNum(r.retToDD, 2), fUsd(r.shadowDeltaNet130Usd), r.candidate,
    ]),
  ));
  lines.push('');

  // 7. Walk-Forward Parameter Sweep
  lines.push('## 7. 严格因果 Walk-Forward 参数敏感性扫描 (50% IS / 50% OOS)');
  lines.push('');
  if (!s7.enabled) {
    lines.push('_未启用参数扫描（传入 `--sweep` 以执行 50%/50% IS vs OOS 严格时序稳健性扫描）。_');
  } else if (!s7.variants.length) {
    lines.push('_时间窗样本为空，无法执行参数扫描。_');
  } else {
    lines.push(`- 切分点 (UTC): \`${new Date(s7.splitAt!).toISOString()}\` (IS=${s7.isHours.toFixed(2)}h, OOS=${s7.oosHours.toFixed(2)}h)`);
    lines.push(`- 基线 IS: entries=${s7.baselineIs!.entries}, natClose=${fNum(s7.baselineIs!.natClosePct, 1)}%, cashNet=${fUsd(s7.baselineIs!.cashNetUsd)}, net130=${fUsd(s7.baselineIs!.net130Usd)}`);
    lines.push(`- 基线 OOS: entries=${s7.baselineOos!.entries}, natClose=${fNum(s7.baselineOos!.natClosePct, 1)}%, cashNet=${fUsd(s7.baselineOos!.cashNetUsd)}, net130=${fUsd(s7.baselineOos!.net130Usd)}`);
    lines.push('');
    lines.push(mdTable(
      ['Param', 'Value', 'IS ΔEnt', 'IS ΔNat%', 'IS ΔNet130', 'OOS ΔEnt', 'OOS ΔNat%', 'OOS ΔNet130', 'Fragility'],
      s7.variants.map(v => [
        v.param, `${v.valueLabel}${v.isDefault ? ' *' : ''}`,
        `${v.isDeltaEntries >= 0 ? '+' : ''}${v.isDeltaEntries}`, fNum(v.isDeltaNatClosePct, 1, true), fUsd(v.isDeltaNet130Usd),
        `${v.oosDeltaEntries >= 0 ? '+' : ''}${v.oosDeltaEntries}`, fNum(v.oosDeltaNatClosePct, 1, true), fUsd(v.oosDeltaNet130Usd),
        v.fragility,
      ]),
    ));
  }
  lines.push('');

  const rendered = sanitizeNoHex0x(lines.join('\n'));
  if (containsHex0x(rendered)) throw Error('安全校验失败：报告正文残留十六进制前缀');
  return rendered;
}

// ==================== CLI 参数解析与主入口 ====================

export interface ParsedPostTradeArgs {
  archiveDir?: string;
  from?: number;
  to?: number;
  today: boolean;
  hours?: number;
  symbol: string;
  symbols?: string[];
  ownAccount?: string;
  fillsFile?: string;
  eventsFile?: string;
  snapshotsFile?: string;
  fundingFile?: string;
  noFetch: boolean;
  actualRebateUsd?: number;
  sweep: boolean;
  outDir?: string;
  json: boolean;
}

export function parsePostTradeArgs(argv: readonly string[]): ParsedPostTradeArgs {
  const out: ParsedPostTradeArgs = {
    today: false,
    symbol: 'NVDA',
    noFetch: false,
    sweep: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw Error(`参数 ${arg} 缺少取值`);
      return argv[++i];
    };
    if (arg === '--today') out.today = true;
    else if (arg === '--no-fetch') out.noFetch = true;
    else if (arg === '--sweep') out.sweep = true;
    else if (arg === '--json') out.json = true;
    else if (arg === '--from') out.from = parseTimeArg(next());
    else if (arg === '--to') out.to = parseTimeArg(next());
    else if (arg === '--hours') {
      const h = Number(next());
      if (!Number.isFinite(h) || h <= 0) throw RangeError('--hours 须为正数');
      out.hours = h;
    } else if (arg === '--symbol') out.symbol = next().trim().toUpperCase();
    else if (arg === '--symbols') out.symbols = next().split(',').map(s => s.trim().toUpperCase()).filter(Boolean);
    else if (arg === '--own-account') out.ownAccount = next().trim();
    else if (arg === '--fills-file') out.fillsFile = next();
    else if (arg === '--events-file') out.eventsFile = next();
    else if (arg === '--snapshots-file') out.snapshotsFile = next();
    else if (arg === '--funding-file') out.fundingFile = next();
    else if (arg === '--actual-rebate') {
      const v = Number(next());
      if (!Number.isFinite(v)) throw RangeError('--actual-rebate 须为有效数字');
      out.actualRebateUsd = v;
    } else if (arg === '--out') out.outDir = next();
    else if (arg === '--help' || arg === '-h') {
      console.log([
        'Usage: npm run posttrade -- [archiveDir] [options]',
        'Options:',
        '  --from <ms|ISO>         Window start (UTC ms or ISO string)',
        '  --to <ms|ISO>           Window end (UTC ms or ISO string)',
        '  --today                 Analyze current UTC day',
        '  --hours <n>             Analyze trailing <n> hours ending at --to / archive max',
        '  --symbol <SYM>          Primary live symbol (default: NVDA)',
        '  --symbols <A,B,...>     Leaderboard symbols (default: auto-detected from archive)',
        '  --own-account <addr>    Optional HL account for readHistory (in-memory only, never written)',
        '  --fills-file <path>     Offline JSON fills file (ReferenceFill[] or HL userFillsByTime)',
        '  --events-file <path>    Override ladder-events.jsonl path (default: <archiveDir>/ladder-events.jsonl)',
        '  --snapshots-file <path> Override snapshots.jsonl path (default: <archiveDir>/snapshots.jsonl)',
        '  --funding-file <path>   Offline funding JSON cache',
        '  --no-fetch              Disable network requests (fundingHistory / readHistory)',
        '  --actual-rebate <usd>   Actual settled IO rebate USD to compare vs 130% model',
        '  --sweep                 Run strict chronological 50%/50% IS/OOS parameter sweep',
        '  --out <dir>             Output directory outside Git repo (writes report.md + report.json)',
        '  --json                  Print JSON summary to stdout instead of Markdown',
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

export async function runPostTradeCli(
  argv: readonly string[],
  deps: {
    fetcher?: typeof fetch;
    infoRequest?: InfoRequest;
    nowMs?: number;
    writeFiles?: boolean;
  } = {},
): Promise<{ report: PostTradeReport; markdown: string; outDir: string | null }> {
  const args = parsePostTradeArgs(argv);
  const nowMs = deps.nowMs ?? Date.now();
  const safeOutDir = deps.writeFiles !== false
    ? assertSafeOutputDir(args.outDir ?? join(homedir(), '.cache', 'xyz-io-lab', 'reports', `posttrade-${formatUtcStamp(nowMs)}`))
    : null;
  const archiveDir = discoverArchiveDir(args.archiveDir);
  const bounds = archiveTimeBounds(archiveDir);

  let to = args.to ?? bounds.to;
  let from: number;
  if (args.from !== undefined) {
    from = args.from;
  } else if (args.today) {
    const d = new Date(nowMs);
    from = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 0, 0);
    if (args.to === undefined) to = Math.max(bounds.to, from + 1);
  } else if (args.hours !== undefined) {
    from = Math.max(0, Math.round(to - args.hours * HOUR_MS));
  } else {
    from = bounds.from;
  }
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || to <= from) {
    throw RangeError(`无效分析时间窗：[${from}, ${to})`);
  }

  const rows: LabRow[] = [];
  readWindow(archiveDir, from, to, row => { rows.push(row); });
  if (!rows.length) throw Error(`时间窗 [${from}, ${to}) 内未读到任何归档记录`);

  const detected = detectArchiveSymbols(rows);
  const symbols = args.symbols ?? [...new Set([args.symbol, ...EXPAND_SYMBOLS.filter(s => detected.includes(s)), ...detected])];

  // 资金费加载
  const sampleFunding = extractFundingFromSamples(rows, symbols);
  const samplePts = Object.values(sampleFunding).reduce((n, a) => n + a.length, 0);
  let externalFunding: Record<string, FundingPoint[]> | undefined;
  let fundingSource = samplePts > 0 ? 'samples' : 'none';
  const expectedHours = Math.max(1, Math.floor(to / HOUR_MS) - Math.floor(from / HOUR_MS) + 1);
  const missingSymbols = symbols.filter(s => (sampleFunding[s]?.length ?? 0) < expectedHours);

  if (args.fundingFile) {
    externalFunding = loadFundingFile(args.fundingFile, symbols, from, to);
    const extPts = Object.values(externalFunding).reduce((n, a) => n + a.length, 0);
    fundingSource = samplePts > 0 && extPts > 0 ? 'mixed' : extPts > 0 ? 'file' : fundingSource;
  } else if (missingSymbols.length > 0 && !args.noFetch) {
    externalFunding = await fetchFundingHistory(missingSymbols, from, to, deps.fetcher ?? fetch);
    const extPts = Object.values(externalFunding).reduce((n, a) => n + a.length, 0);
    fundingSource = samplePts > 0 && extPts > 0 ? 'mixed' : extPts > 0 ? 'api' : fundingSource;
  }

  // 读取 ladder-events.jsonl
  const eventsPath = args.eventsFile ? resolve(args.eventsFile) : join(archiveDir, 'ladder-events.jsonl');
  let ladderEvents: RawLadderEvent[] = [];
  let ladderEventsPresent = false;
  let ladderEventsParseErrors = 0;
  if (lstatSync(eventsPath, { throwIfNoEntry: false })?.isFile()) {
    const parsed = parseJsonlFile<RawLadderEvent>(eventsPath);
    ladderEvents = parsed.items;
    ladderEventsParseErrors = parsed.parseErrors;
    ladderEventsPresent = true;
  } else if (args.eventsFile) {
    throw Error(`指定的执行事件文件不存在：${eventsPath}`);
  }

  // 读取 snapshots.jsonl
  const snapsPath = args.snapshotsFile ? resolve(args.snapshotsFile) : join(archiveDir, 'snapshots.jsonl');
  let snapshots: ControlSnapshotRecord[] = [];
  let snapshotsPresent = false;
  let snapshotsParseErrors = 0;
  if (lstatSync(snapsPath, { throwIfNoEntry: false })?.isFile()) {
    const parsed = parseJsonlFile<ControlSnapshotRecord>(snapsPath);
    snapshots = parsed.items;
    snapshotsParseErrors = parsed.parseErrors;
    snapshotsPresent = true;
  } else if (args.snapshotsFile) {
    throw Error(`指定的快照文件不存在：${snapsPath}`);
  }

  // 读取账户实盘成交（内存态，绝不落盘地址）
  let hlFills: ReferenceFill[] = [];
  let hlFunding: ReferenceFunding[] = [];
  let hlHistoryPresent = false;
  if (args.fillsFile) {
    const loaded = loadFillsFile(args.fillsFile);
    hlFills = loaded.fills;
    hlFunding = loaded.funding;
    hlHistoryPresent = true;
  } else if (args.ownAccount && !args.noFetch) {
    const hist = await readHistory(args.ownAccount, from, Math.min(to, from + 7 * DAY_MS), deps.infoRequest);
    hlFills = hist.fills;
    hlFunding = hist.funding;
    hlHistoryPresent = true;
  }

  const report = runPostTradeAnalysis({
    rows,
    from,
    to,
    primarySymbol: args.symbol,
    symbols,
    fundingBySymbol: externalFunding,
    fundingSource,
    ladderEvents,
    ladderEventsPresent,
    ladderEventsParseErrors,
    snapshots,
    snapshotsPresent,
    snapshotsParseErrors,
    hlFills,
    hlFunding,
    hlHistoryPresent,
    actualRebateUsd: args.actualRebateUsd ?? null,
    sweep: args.sweep,
    nowMs,
  });

  const markdown = formatPostTradeMarkdown(report);
  const jsonText = sanitizeNoHex0x(JSON.stringify(report, null, 2) + '\n');
  if (containsHex0x(markdown) || containsHex0x(jsonText)) {
    throw Error('安全校验失败：输出内容包含未脱敏的十六进制前缀');
  }

  let outDir: string | null = null;
  if (safeOutDir !== null) {
    outDir = safeOutDir;
    mkdirSync(outDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(outDir, 'report.md'), markdown, 'utf8');
    writeFileSync(join(outDir, 'report.json'), jsonText, 'utf8');
  }

  return { report, markdown, outDir };
}

if (import.meta.main) {
  try {
    const argv = process.argv.slice(2);
    const jsonMode = argv.includes('--json');
    const { report, markdown, outDir } = await runPostTradeCli(argv);
    const body = jsonMode ? sanitizeNoHex0x(JSON.stringify(report, null, 2)) : markdown;
    console.log(body);
    if (outDir && !jsonMode) {
      console.log(`\n[posttrade] 报告已写入：${outDir}`);
    }
  } catch (err) {
    console.error(sanitizeNoHex0x(err instanceof Error ? err.message : String(err)));
    process.exitCode = 1;
  }
}
