import { check, dexes, type Fill, type Group, type Intent } from '../live/common.ts';
import { formatUnits, fromEntryFill, parseUnits, planExit, type Book, type Dex, type Market, type Pair, type Planned } from '../live/sizing.ts';
import type { availability } from '../live/venue.ts';
import {
  CARRY_V2_DEFAULT, LIVE_NVDA_SYNC_SKEW_MS, carryV2BookMetrics, carryV2Config, carryV2Costs, carryV2DisplayBands,
  carryV2DynamicLimitBps, createCarryV2Estimator, evaluateCarryV2Signal, spreads,
  type BandRow, type Bands, type CarryV2Estimator,
} from '../src/reference-replay.ts';
import type {
  CarryV2Config, CarryV2Decision, CarryV2Layer, CarryV2Side, LiveBookTick,
} from '../src/reference-types.ts';
import type { LayerMeta } from './store.ts';

export type Side = CarryV2Side;
export type Cycle = { intent: Intent; side: Side; bands: Bands; rescues: number; lastMiss?: Group };
export type Signal = {
  kind: 'open' | 'close';
  side: Side;
  level: number;
  threshold: number;
  bands: Bands;
  decision?: CarryV2Decision;
  urgent?: boolean;
  flatten?: boolean;
};

const SCALE = 100_000_000n;
const BPS = 10_000n;
const HEADROOM_BPS = 25n;
const HOUR = 3_600_000;

// Fix-02 动态 IOC 限价基线：常规最小缓冲 11bp（自适应 11–18bp）、紧急平仓 20bp（向内取整至 Hyperliquid 5 有效位与 6-szDecimals 精度）。
export const XYZ_LIMIT_BPS = 11n;
export const IO_LIMIT_BPS = 11n;
export const URGENT_EXIT_BPS = 20n;
export const RESCUE_EXIT_BPS = [5n, 15n, 30n, 60n, 120n] as const;
export const MAX_RESCUES = RESCUE_EXIT_BPS.length;
export const MAX_LAYER_NOTIONAL = 12n * 10n ** 16n;
export const MAX_CYCLE_CAP_USD = 36;

// NVDA 独立实盘小资金默认硬顶：每档 <= 12 USDC，最多 3 档（单侧 <= 36 USDC）。
export const LADDER_CARRY_V2_CONFIG: Readonly<CarryV2Config> = Object.freeze(carryV2Config({
  syncSkewMs: LIVE_NVDA_SYNC_SKEW_MS,
  maxLayers: 3,
  clipMinUsd: 10,
  clipMaxUsd: 12,
  equityUsd: 800,
}));

export const opposite = (side: Side): Side => side === 'buyXyz' ? 'sellXyz' : 'buyXyz';

const round2 = (v: number) => Math.round(v * 100) / 100;

function ceilDiv(n: bigint, d: bigint): bigint {
  return (n + d - 1n) / d;
}

// 仅容量上限允许丢弃 8 位小数之后的尾数，防止 activeAssetData 极高精度文本误拒。
function decimalCeiling(s: string): bigint {
  const parts = typeof s === 'string' && s.length <= 128 && /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(s);
  if (!parts) throw new Error('INVALID_DECIMAL');
  const [, sign, whole, fraction = ''] = parts;
  if (sign === '-') throw new Error('INVALID_DECIMAL');
  return BigInt(whole) * SCALE + BigInt(fraction.slice(0, 8).padEnd(8, '0'));
}

function lot(market: Market): bigint {
  if (!Number.isSafeInteger(market?.asset) || market.asset < 0 ||
      !Number.isInteger(market.szDecimals) || market.szDecimals < 0 || market.szDecimals > 6) {
    throw new Error('INVALID_MARKET');
  }
  return 10n ** BigInt(8 - market.szDecimals);
}

function checkBook(book: Book, now: number) {
  if (![now, book?.at, book?.time].every(t => Number.isSafeInteger(t) && t > 0) ||
      [now - book.time, now - book.at, book.at - book.time].some(age => age < -250 || age > 2_000)) {
    throw new Error('STALE_BOOK');
  }
  const bid = parseUnits(book.bid), ask = parseUnits(book.ask);
  if (bid <= 0n || bid >= ask) throw new Error('INVALID_BOOK');
  return { bid, ask };
}

// 按 Hyperliquid 永续精度（5 有效数字 + 6 - szDecimals 小数位）向内取整：买单不超预算、卖单不低于底价。
export function limitUnits(quote: bigint, market: Market, buy: boolean, slipBps: bigint): bigint {
  const raw = quote * (BPS + (buy ? slipBps : -slipBps));
  const digits = (raw / BPS).toString().length;
  const decimals = Math.max(0, Math.min(6 - market.szDecimals, 5 + 8 - digits));
  const tick = 10n ** BigInt(8 - decimals);
  const price = (buy ? raw / (BPS * tick) : ceilDiv(raw, BPS * tick)) * tick;
  if (buy ? price < quote : price > quote) throw new Error('UNMARKETABLE_LIMIT');
  return price;
}

export function dexLimitBps(
  dex: Dex,
  baRtBp?: number,
  cfg: CarryV2Config = LADDER_CARRY_V2_CONFIG,
  urgent = false,
): bigint {
  if (urgent || baRtBp !== undefined) {
    return BigInt(Math.round(carryV2DynamicLimitBps(baRtBp ?? 0, cfg, urgent)));
  }
  return dex === 'io' ? IO_LIMIT_BPS : XYZ_LIMIT_BPS;
}

// 统一在提交前将双腿批次强制排序为 [Buy 腿先, Sell 腿后]，与实时成交顺序对齐且不改动 live/sizing.ts。
export function orderBuyFirst<T extends { buy: boolean }>(orders: readonly T[]): T[] {
  if (orders.length <= 1) return [...orders];
  return [...orders].sort((a, b) => (a.buy === b.buy ? 0 : a.buy ? -1 : 1));
}

function numToDecimal(n: number): string {
  if (!Number.isFinite(n) || n <= 0) throw new Error('INVALID_BOOK');
  return n.toFixed(8).replace(/\.?0+$/, '');
}

// 将新鲜 WS 双腿帧零拷贝/零 REST 转为下单盘口。
export function tickToBooks(tick: LiveBookTick): Pair<Book> {
  return {
    xyz: {
      time: tick.aAt,
      at: tick.aReceivedAt,
      bid: numToDecimal(tick.aBid0),
      ask: numToDecimal(tick.aAsk0),
      bidSize: numToDecimal(tick.aBid0Sz),
      askSize: numToDecimal(tick.aAsk0Sz),
    },
    io: {
      time: tick.bAt,
      at: tick.bReceivedAt,
      bid: numToDecimal(tick.bBid0),
      ask: numToDecimal(tick.bAsk0),
      bidSize: numToDecimal(tick.bBid0Sz),
      askSize: numToDecimal(tick.bAsk0Sz),
    },
  };
}

// LIFO 层级栈：兼容先开后平再开的任意序列，sizes[layers - 1] 始终是当前最顶活跃层。
export function levels(c: Cycle) {
  const stack: string[] = [];
  let entries = 0, closed = 0;
  for (const g of c.intent.groups) {
    if (g.notSent) continue;
    if (g.kind === 'entry') {
      entries++;
      stack.push(g.orders[0].size);
    } else if (g.kind === 'exit') {
      closed++;
      stack.pop();
    }
  }
  return { sizes: stack, entries, closed, layers: stack.length };
}

export function eligible(row: BandRow, now: number) {
  return row.symbol === 'NVDA' && row.observedAt !== null && row.sourceAt !== null &&
    row.sourceAt <= row.observedAt && row.observedAt <= now && now - row.sourceAt < 2000 &&
    row.sellXyz !== null && row.buyXyz !== null && [row.sellXyz, row.buyXyz].every(v => Number.isFinite(v) && Math.abs(v) <= 1000);
}

export function eligibleTick(tick: LiveBookTick, now: number, symbol = 'NVDA') {
  if (tick.symbol !== symbol) return false;
  if (![tick.observedAt, tick.aAt, tick.bAt].every(t => Number.isSafeInteger(t) && t > 0)) return false;
  const oldest = Math.min(tick.aAt, tick.bAt);
  if (tick.aAt > tick.observedAt || tick.bAt > tick.observedAt || tick.observedAt > now || now - oldest >= 2000) return false;
  if (Math.abs(tick.aAt - tick.bAt) > 1000) return false;
  return carryV2BookMetrics(tick) !== null;
}

// 按真实对冲实仓 hedgedUnits 从栈顶 LIFO 裁剪/对齐 layersMeta（同步按比例更新残层 notionalUsd），确保 sum(qty) === hedgedUnits。
export function reconcileLayersToHedgedQty(meta: readonly LayerMeta[], hedgedUnits: bigint): LayerMeta[] {
  if (hedgedUnits <= 0n || meta.length === 0) return [];
  let remaining = hedgedUnits;
  const out: LayerMeta[] = [];
  for (const layer of meta) {
    if (remaining <= 0n) break;
    const q = parseUnits(layer.qty);
    if (q <= 0n) continue;
    if (q <= remaining) {
      out.push({ ...layer });
      remaining -= q;
    } else {
      const ratio = Number(remaining) / Number(q);
      out.push({
        ...layer,
        qty: formatUnits(remaining),
        notionalUsd: layer.notionalUsd * ratio,
      });
      remaining = 0n;
    }
  }
  if (remaining > 0n && out.length > 0) {
    const top = out[out.length - 1];
    const oldQ = parseUnits(top.qty);
    const newQ = oldQ + remaining;
    const refPx = oldQ > 0n ? top.notionalUsd / (Number(oldQ) / 1e8) : Math.max(top.xyzEntryPx, top.ioEntryPx);
    top.qty = formatUnits(newQ);
    top.notionalUsd = (Number(newQ) / 1e8) * refPx;
  }
  return out;
}

// 实时计算活跃层按当前可平盘口估值的未实现 MTM 盈亏（USDC）。
export function computeUnrealizedUsd(layersMeta: readonly LayerMeta[], tick: LiveBookTick): number {
  if (!layersMeta.length) return 0;
  let total = 0;
  for (const l of layersMeta) {
    const q = Number(l.qty);
    if (!Number.isFinite(q) || q <= 0 || l.xyzEntryPx <= 0 || l.ioEntryPx <= 0) continue;
    if (l.side === 'buyXyz') {
      total += q * ((tick.aBid0 - l.xyzEntryPx) + (l.ioEntryPx - tick.bAsk0));
    } else {
      total += q * ((l.xyzEntryPx - tick.aAsk0) + (tick.bBid0 - l.ioEntryPx));
    }
  }
  return total;
}

// 净差额精准平补规划：保留已对冲底层、兼容 Hyperliquid <$10 非全平减仓规则、5 档滑点梯度且支持 WS -> REST -> fromEntryFill 兜底。
export function planImbalanceRescue(input: {
  net: Pair<bigint>;
  markets: Pair<Market>;
  books: Partial<Pair<Book>>;
  anchors: Pair<Fill | undefined>;
  now: number;
  attempt: number;
  topLayerQty: bigint;
  allowedDexes?: readonly Dex[];
}): Planned[] {
  const { net, markets, books, anchors, now, attempt, topLayerQty } = input;
  const allowed = new Set<Dex>(input.allowedDexes ?? dexes);
  const slipBps = RESCUE_EXIT_BPS[Math.min(Math.max(0, attempt), RESCUE_EXIT_BPS.length - 1)];
  const xStep = lot(markets.xyz), iStep = lot(markets.io);
  const commonStep = xStep > iStep ? xStep : iStep;

  const refPxOf = (d: Dex): bigint => {
    const b = books[d];
    if (b) {
      try {
        const q = checkBook(b, now);
        return (q.bid + q.ask) / 2n;
      } catch {}
    }
    const anchor = anchors[d];
    return anchor ? parseUnits(anchor.px) : 0n;
  };

  const buildLeg = (d: Dex, signedQty: bigint): Planned => {
    const b = books[d];
    if (b) {
      try {
        return planExit(d, markets[d], b, now, formatUnits(signedQty), 0, slipBps);
      } catch (err) {
        if (!anchors[d]) throw err;
      }
    }
    const anchor = anchors[d];
    check(anchor, 'STALE_BOOK');
    return fromEntryFill(d, markets[d], anchor.px, formatUnits(signedQty), 0, slipBps);
  };

  const targets: Array<{ dex: Dex; signedQty: bigint }> = [];
  if (net.xyz * net.io < 0n && allowed.has('xyz') && allowed.has('io')) {
    const absX = net.xyz < 0n ? -net.xyz : net.xyz;
    const absI = net.io < 0n ? -net.io : net.io;
    const hedged = absX < absI ? absX : absI;
    const excessDex: Dex = absX > absI ? 'xyz' : 'io';
    const otherDex: Dex = excessDex === 'xyz' ? 'io' : 'xyz';
    const delta = absX > absI ? absX - absI : absI - absX;
    if (delta === 0n) {
      targets.push(
        { dex: 'xyz', signedQty: net.xyz },
        { dex: 'io', signedQty: net.io },
      );
    } else {
      const excessSign = net[excessDex] > 0n ? 1n : -1n;
      const otherSign = net[otherDex] > 0n ? 1n : -1n;
      const refPx = refPxOf(excessDex);
      const effPx = refPx > 0n ? refPx * (BPS - slipBps) / BPS : 0n;
      const deltaNotional = effPx > 0n ? delta * effPx : 0n;

      if (hedged === 0n || deltaNotional >= 10n * SCALE * SCALE) {
        // Branch A：全平单腿或净差额 >= $10，仅平失衡净差额，完整保住已对冲底层！
        targets.push({ dex: excessDex, signedQty: excessSign * delta });
      } else {
        // Branch B：失衡差额 < $10 且存在已对冲底层；按 HL <$10 非全平减仓规则，尝试配对减顶层+差额保住其余底层，否则全平双腿。
        const min10Qty = effPx > 0n ? ceilDiv(10n * SCALE * SCALE, effPx * commonStep) * commonStep : hedged;
        const k = topLayerQty >= min10Qty ? topLayerQty : min10Qty;
        if (k > 0n && k < hedged) {
          targets.push(
            { dex: excessDex, signedQty: excessSign * (delta + k) },
            { dex: otherDex, signedQty: otherSign * k },
          );
        } else {
          targets.push(
            { dex: 'xyz', signedQty: net.xyz },
            { dex: 'io', signedQty: net.io },
          );
        }
      }
    }
  } else {
    for (const d of dexes) {
      if (allowed.has(d) && net[d] !== 0n) targets.push({ dex: d, signedQty: net[d] });
    }
  }
  const rawOrders = targets.map(t => buildLeg(t.dex, t.signedQty));
  check(rawOrders.length > 0, 'NO_POSITION');
  return orderBuyFirst(rawOrders);
}

// 将实盘账本层信息投影为 carry-v2 纯决策层数组；优先以权威 layersMeta 为准，无 v2 元数据时回退旧意图订单重建。
export function cycleToCarryLayers(c: Cycle | null, meta: readonly LayerMeta[] | undefined): CarryV2Layer[] {
  if (!c) return [];
  if (meta && meta.length > 0) {
    return meta.map((m, i) => ({
      id: i + 1,
      side: m.side,
      entryAt: m.entryAt,
      qty: Number(m.qty),
      clipUsd: m.notionalUsd,
      xyzEntryPx: m.xyzEntryPx,
      ioEntryPx: m.ioEntryPx,
      execOpenBp: m.openEdgeBp,
      accruedFundingUsd: m.fundingUsd,
      lastFundingHour: m.lastFundingHour,
    }));
  }
  const activeCount = levels(c).layers;
  if (activeCount <= 0) return [];
  const activeGroups: Group[] = [];
  for (const g of c.intent.groups) {
    if (g.notSent) continue;
    if (g.kind === 'entry') activeGroups.push(g);
    else if (g.kind === 'exit') activeGroups.pop();
  }
  return activeGroups.map((g, i) => {
    const xyz = g.orders.find(o => o.dex === 'xyz');
    const io = g.orders.find(o => o.dex === 'io');
    const xyzPx = xyz ? Number(xyz.price) : 0;
    const ioPx = io ? Number(io.price) : 0;
    const qty = Number(g.orders[0].size);
    const clipUsd = qty * Math.max(xyzPx, ioPx);
    const execOpenBp = xyzPx > 0 && ioPx > 0
      ? (c.side === 'buyXyz' ? (ioPx / xyzPx - 1) * 10_000 : (xyzPx / ioPx - 1) * 10_000)
      : 0;
    return {
      id: i + 1,
      side: c.side,
      entryAt: g.nonce,
      qty,
      clipUsd,
      xyzEntryPx: xyzPx,
      ioEntryPx: ioPx,
      execOpenBp,
      accruedFundingUsd: 0,
      lastFundingHour: Math.floor(g.nonce / HOUR) * HOUR,
    };
  });
}

// 生成符合 publicExecution 契约的 carry-v3.5 动态开/平档位展示（唯一真相源，值域 [-100, 1000]）。
export function computeDisplayBands(
  estimator: CarryV2Estimator,
  tick: LiveBookTick,
  current: Cycle | null,
  layers: readonly CarryV2Layer[],
): Bands | null {
  return carryV2DisplayBands(estimator, tick, layers, current?.side ?? null);
}

export function decideCarryV2(input: {
  estimator: CarryV2Estimator;
  tick: LiveBookTick;
  current: Cycle | null;
  layersMeta?: readonly LayerMeta[];
  now: number;
  allowOpen: boolean;
  equityUsd?: number;
  liqDistPct?: number | null;
  isIsolated?: boolean;
}): { decision: CarryV2Decision; signal: Signal | null; bands: Bands | null } {
  const { estimator, tick, current, layersMeta, now, allowOpen, equityUsd, liqDistPct, isIsolated } = input;
  const layers = cycleToCarryLayers(current, layersMeta);
  const decision = evaluateCarryV2Signal(estimator, tick, {
    layers,
    equityUsd: equityUsd ?? estimator.config.equityUsd,
    allowOpen,
    liqDistPct: liqDistPct ?? null,
    isIsolated: isIsolated ?? Boolean(tick.context?.aIsolated || tick.context?.bIsolated),
  });
  const bands = current?.bands ?? computeDisplayBands(estimator, tick, current, layers);
  if (!eligibleTick(tick, now, estimator.symbol)) return { decision, signal: null, bands };

  if (decision.action === 'close' && current && decision.side) {
    // CarryV2Decision.side 为持仓方向；平仓执行方向为其反向（与 r17 约定一致）。
    const execSide = opposite(decision.side);
    const activeBands = bands ?? { open: [1], close: [0.25] };
    return {
      decision,
      bands,
      signal: {
        kind: 'close',
        side: execSide,
        level: decision.layerIndex,
        threshold: decision.thresholdBp ?? 0,
        bands: activeBands,
        decision,
        urgent: Boolean(decision.urgent || decision.reason === 'liqguard'),
      },
    };
  }
  if (decision.action === 'open' && allowOpen && decision.side) {
    const activeBands = bands ?? { open: [round2(decision.thresholdBp ?? 2.4)], close: [round2(CARRY_V2_DEFAULT.closeGrossTargetBp)] };
    return {
      decision,
      bands: activeBands,
      signal: {
        kind: 'open',
        side: decision.side,
        level: decision.layerIndex,
        threshold: decision.thresholdBp ?? 0,
        bands: activeBands,
        decision,
      },
    };
  }
  return { decision, signal: null, bands };
}

// 兼容旧工具的简单纯价差检查（保留导出避免破坏已有引用；carry-v2 热路径已不再使用 4bp 死门槛）。
export function coversFees(openBp: number, exitBp: number) {
  const costs = carryV2Costs();
  return openBp + exitBp >= costs.rtNetBp;
}

export type PrepareOptions = {
  layersMeta?: readonly LayerMeta[];
  net?: Pair<bigint>;
  cashStopUnits?: bigint;
  depth1kOk?: boolean;
};

export function prepare(
  signal: Signal,
  current: Cycle | null,
  books: Pair<Book>,
  markets: Pair<Market>,
  now: number,
  funds: Awaited<ReturnType<typeof availability>> | null,
  cashUnits: bigint,
  cfg: CarryV2Config = LADDER_CARRY_V2_CONFIG,
  opts?: PrepareOptions,
): Planned[] {
  const xQuote = checkBook(books.xyz, now);
  const iQuote = checkBook(books.io, now);
  check(markets.xyz.asset !== markets.io.asset, 'INVALID_MARKET');
  // REST 回退可能替换决策时的盘口，按最终取价复核源时间。紧急减仓保留原上限。
  const sourceLimit = signal.kind === 'close' && signal.urgent ? 1_000 : Math.min(cfg.syncSkewMs, 1_000);
  if (Math.abs(books.xyz.time - books.io.time) > sourceLimit || Math.abs(books.xyz.at - books.io.at) > 1_000) {
    throw new Error('BOOK_SKEW');
  }
  const spread = spreads(Number(books.xyz.bid), Number(books.xyz.ask), Number(books.io.bid), Number(books.io.ask));
  check(Number.isFinite(spread[signal.side]) && Math.abs(spread[signal.side]) <= 1000, 'MOVED');
  const xMid = (Number(books.xyz.bid) + Number(books.xyz.ask)) / 2;
  const iMid = (Number(books.io.bid) + Number(books.io.ask)) / 2;
  const baRtBp = xMid > 0 && iMid > 0
    ? ((Number(books.xyz.ask) - Number(books.xyz.bid)) / xMid + (Number(books.io.ask) - Number(books.io.bid)) / iMid) * 10_000
    : 0;
  const dynamicCushionBp = signal.urgent
    ? cfg.urgentLimitCushionBp
    : (signal.decision?.limitCushionBp && signal.decision.limitCushionBp > 0
        ? signal.decision.limitCushionBp
        : carryV2DynamicLimitBps(baRtBp, cfg, false));
  const slipBps = BigInt(Math.round(dynamicCushionBp));

  const xStep = lot(markets.xyz), iStep = lot(markets.io);
  const step = xStep > iStep ? xStep : iStep;
  const xyzBuy = signal.side === 'buyXyz';
  const ioBuy = !xyzBuy;

  if (signal.kind === 'open') {
    check(funds && signal.level < cfg.maxLayers, 'INVALID_SIZE');
    for (const d of dexes) {
      const capInfo = funds.capacity[d];
      if (capInfo?.leverage !== 1) throw new Error('INVALID_LEVERAGE');
      if (parseUnits(capInfo.markPx) <= 0n) throw new Error('INVALID_MARK');
      if (!Array.isArray(capInfo.availableToTrade) || capInfo.availableToTrade.length !== 2 ||
          !Array.isArray(capInfo.maxTradeSzs) || capInfo.maxTradeSzs.length !== 2) {
        throw new Error('INSUFFICIENT_CAPACITY');
      }
    }
    const maxFree = parseUnits(String(cfg.equityUsd > 0 ? Math.min(800, cfg.equityUsd) : 800));
    const rawFree = parseUnits(funds.freeUsdc);
    const freeCash = rawFree > maxFree ? maxFree : rawFree;
    const venueAvail = dexes.flatMap(d => funds.capacity[d].availableToTrade.map(decimalCeiling));
    const available = venueAvail.reduce((a, b) => a < b ? a : b, freeCash);
    const pctCap = available * 150n / BPS;
    const maxLayerCap = BigInt(Math.round(Math.min(12, cfg.clipMaxUsd))) * SCALE;
    let cap = pctCap < maxLayerCap ? pctCap : maxLayerCap;

    // 单轮总名义硬上限 <= 36 USDC（3 档 × 12 USDC）。
    const activeLayers = opts?.layersMeta?.length ? opts.layersMeta.length : (current ? levels(current).layers : 0);
    const usedEst = BigInt(activeLayers) * maxLayerCap;
    const cycleRemain = BigInt(MAX_CYCLE_CAP_USD) * SCALE - usedEst;
    if (cycleRemain < cap) cap = cycleRemain;

    // 双腿 BBO 深度限流（三端对齐）：单笔 <= bboDepthFraction (0.42) * min(io_BBO_depth, xyz_BBO_depth)。
    const ioBboSz = parseUnits(ioBuy ? books.io.askSize : books.io.bidSize);
    const ioBboPx = ioBuy ? iQuote.ask : iQuote.bid;
    const xyzBboSz = parseUnits(xyzBuy ? books.xyz.askSize : books.xyz.bidSize);
    const xyzBboPx = xyzBuy ? xQuote.ask : xQuote.bid;
    const ioBboUsdUnits = ioBboSz * ioBboPx / SCALE;
    const xyzBboUsdUnits = xyzBboSz * xyzBboPx / SCALE;
    const availBboUsdUnits = xyzBboUsdUnits < ioBboUsdUnits ? xyzBboUsdUnits : ioBboUsdUnits;
    const depthFracBps = BigInt(Math.round(cfg.bboDepthFraction * 10_000));
    const depthCap = availBboUsdUnits * depthFracBps / BPS;
    const minCap = BigInt(Math.round(Math.max(10, cfg.clipMinUsd))) * SCALE;
    if (depthCap < minCap) throw new Error('INSUFFICIENT_DEPTH');
    if (depthCap < cap) cap = depthCap;
    if (cap < minCap) throw new Error(available < freeCash ? 'INSUFFICIENT_CAPACITY' : 'NOTIONAL_TOO_SMALL');

    const xyzLim = limitUnits(xyzBuy ? xQuote.ask : xQuote.bid, markets.xyz, xyzBuy, slipBps);
    const ioLim = limitUnits(ioBuy ? iQuote.ask : iQuote.bid, markets.io, ioBuy, slipBps);
    const xMark = parseUnits(funds.capacity.xyz.markPx);
    const iMark = parseUnits(funds.capacity.io.markPx);
    const peak = [xyzBuy ? xyzLim : xQuote.ask, ioBuy ? ioLim : iQuote.ask, xMark, iMark].reduce((a, b) => a > b ? a : b);

    let qty = cap * SCALE * BPS / (peak * (BPS + HEADROOM_BPS) * step) * step;
    // 确保两腿限价名义严格 <= 12 USDC 硬签名帽（不触发 signer INVALID_BATCH）。
    const maxLim = xyzLim > ioLim ? xyzLim : ioLim;
    if (qty * maxLim > MAX_LAYER_NOTIONAL) {
      qty = (MAX_LAYER_NOTIONAL / maxLim) / step * step;
    }
    if (qty <= 0n) throw new Error('NOTIONAL_TOO_SMALL');

    // 按真实手续费（~3.456bp 现金往返 + 黄金限价带宽）预估最坏单次现金损耗，保护当期现金停开线，消除 30bp 虚高阻塞。
    const cashStopUnits = opts?.cashStopUnits ?? -parseUnits('1');
    const worstLoss = ceilDiv(qty * (xyzLim + ioLim) * 20n, SCALE * BPS);
    check(cashUnits - worstLoss > cashStopUnits, 'LOSS_LIMIT');

    const size = formatUnits(qty);
    const legOrder = (dex: Dex, buy: boolean, quote: { bid: bigint; ask: bigint }, lim: bigint): Planned => {
      const m = markets[dex], b = books[dex], capInfo = funds.capacity[dex];
      // 买腿按 ask（<= lim）、卖腿按实际限价 lim（<= bid）校核 10 USDC 最小名义，避免临界值触发 minTradeNtlRejected。
      if (qty * (buy ? quote.ask : lim) < 10n * SCALE * SCALE) throw new Error('NOTIONAL_TOO_SMALL');
      if (qty * lim > MAX_LAYER_NOTIONAL) throw new Error('INVALID_SIZE');
      if (parseUnits(buy ? b.askSize : b.bidSize) < qty) throw new Error('INSUFFICIENT_DEPTH');
      if ([0, 1].some(k => decimalCeiling(capInfo.availableToTrade[k]) * SCALE < qty * peak ||
          decimalCeiling(capInfo.maxTradeSzs[k]) < qty)) {
        throw new Error('INSUFFICIENT_CAPACITY');
      }
      return { dex, asset: m.asset, buy, size, price: formatUnits(lim), reduceOnly: false };
    };

    const pairOrders = [
      legOrder('xyz', xyzBuy, xQuote, xyzLim),
      legOrder('io', ioBuy, iQuote, ioLim),
    ];
    return orderBuyFirst(pairOrders);
  }

  check(current && signal.side === opposite(current.side), 'NO_POSITION');
  let qty: bigint;
  let hedged = 0n;
  if (opts?.net && opts.net.xyz * opts.net.io < 0n) {
    const absX = opts.net.xyz < 0n ? -opts.net.xyz : opts.net.xyz;
    const absI = opts.net.io < 0n ? -opts.net.io : opts.net.io;
    hedged = absX < absI ? absX : absI;
  }
  if (opts?.layersMeta?.length) {
    qty = parseUnits(opts.layersMeta[opts.layersMeta.length - 1].qty);
    if (hedged === 0n) {
      hedged = opts.layersMeta.reduce((acc, l) => acc + parseUnits(l.qty), 0n);
    }
    // Hyperliquid 禁止 <$10 的非全平 reduceOnly；flatten/紧急平仓遇残层 <$10 且下层仍有仓时向下合并层直至 >=$10.5 或全平 hedged。
    if ((signal.flatten || signal.urgent) && hedged > 0n && qty < hedged) {
      const minBid = xQuote.bid < iQuote.bid ? xQuote.bid : iQuote.bid;
      const effMinPx = minBid * (BPS - slipBps) / BPS;
      if (effMinPx > 0n && qty * effMinPx < 10n * SCALE * SCALE) {
        let merged = qty;
        for (let i = opts.layersMeta.length - 2; i >= 0; i--) {
          merged += parseUnits(opts.layersMeta[i].qty);
          if (merged >= hedged || merged * effMinPx >= 105n * SCALE * SCALE / 10n) break;
        }
        qty = merged > hedged ? hedged : merged;
      }
    }
  } else {
    const { sizes, layers } = levels(current);
    check(layers > 0, 'NO_POSITION');
    qty = parseUnits(sizes[layers - 1]);
  }
  if (hedged > 0n && qty > hedged) qty = hedged;
  check(qty > 0n, 'NO_POSITION');
  const size = formatUnits(qty);
  const rawOrders = dexes.map((d): Planned => {
    const buy = (d === 'xyz') === xyzBuy;
    const q = d === 'xyz' ? xQuote : iQuote;
    // 正常平仓在存在 1k 深度（L0+L1 足以覆盖且限价内可吃）时不再被 L0 碎单误拒。
    if (!signal.urgent && !opts?.depth1kOk && parseUnits(buy ? books[d].askSize : books[d].bidSize) < qty) {
      throw new Error('INSUFFICIENT_DEPTH');
    }
    const lim = limitUnits(buy ? q.ask : q.bid, markets[d], buy, slipBps);
    return { dex: d, asset: markets[d].asset, buy, size, price: formatUnits(lim), reduceOnly: true };
  });
  return orderBuyFirst(rawOrders);
}

// 兼容旧策略工厂导出（便于单测或外部引用直接构建带 NVDA 小资金限额的估计器）。
export function createLadderEstimator(symbol = 'NVDA', override?: Partial<CarryV2Config>) {
  return createCarryV2Estimator(symbol, { ...LADDER_CARRY_V2_CONFIG, ...override });
}
