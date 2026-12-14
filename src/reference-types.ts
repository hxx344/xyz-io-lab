// 研究工具仅支持 Hyperliquid 上同名、1:1 的 xyz 和 io 两腿，毫秒时间、USDC、原生数量。
export class ReferenceDataError extends Error {}

export interface ReferenceFill {
  coin: string; at: number; oid: number; tid: number;
  price: number; qty: number; side: 'buy' | 'sell';
  /** 成交前的有符号仓位。 */ pos: number;
  feeUsd: number; realizedPnlUsd: number;
  /** 仅当历史订单明确提供该字段时才为布尔值。 */ reduceOnly: boolean | null;
}

export interface ReferenceFunding {
  coin: string; at: number; pos: number; rate: number; amountUsd: number;
}

/** 完整对冲的变动。symbol 为不带场所前缀的代码，before / after 为 XYZ 有符号仓位。 */
export interface ReferenceEvent {
  symbol: string; at: number; before: number; after: number;
  aPrice: number; bPrice: number; reduceOnly: boolean | null;
}

/** 实际整点结算费率，正值为多方付费。 */
export interface FundingPoint { at: number; aRate: number; bRate: number }

/** 独立原型只认这些列，可直接导入以毫秒记录的双腿盘口 JSONL。 */
export interface ReferenceSample {
  symbol: string; ratio: number; t: number; receivedAt: number; decisionAt: number | null;
  /** 旧一档样本没有确认深度时刻，只能用于片段估计。 */
  aDepthAt?: number | null; bDepthAt?: number | null;
  aAt: number; aIndex: number | null; aBid0: number; aAsk0: number; aBid1k: number | null; aAsk1k: number | null;
  bAt: number; bIndex: number | null; bBid0: number; bAsk0: number; bBid1k: number | null; bAsk1k: number | null;
  /** 可选扩展市场上下文与顶档数量（r18+，旧分片缺省时省略）。 */
  aMark?: number | null; bMark?: number | null;
  aFund?: number | null; bFund?: number | null;
  aBid0Sz?: number | null; aAsk0Sz?: number | null;
  bBid0Sz?: number | null; bAsk0Sz?: number | null;
  ctxAt?: number | null;
}

/** 定期从 metaAndAssetCtxs 采集的双盘公开上下文（纯只读）。 */
export interface PairContext {
  at: number;
  aMark: number | null;
  bMark: number | null;
  aOracle: number | null;
  bOracle: number | null;
  aFund: number | null;
  bFund: number | null;
  aIsolated: boolean | null;
  bIsolated: boolean | null;
  aGrowth: boolean | null;
  bGrowth: boolean | null;
}

/** 0ms 事件驱动双腿盘口快照，供影子策略与实盘执行器直接消费。 */
export interface LiveBookTick {
  symbol: string;
  observedAt: number;
  aAt: number;
  bAt: number;
  aReceivedAt: number;
  bReceivedAt: number;
  aBid0: number;
  aAsk0: number;
  aBid0Sz: number;
  aAsk0Sz: number;
  aBid1k: number;
  aAsk1k: number;
  bBid0: number;
  bAsk0: number;
  bBid0Sz: number;
  bAsk0Sz: number;
  bBid1k: number;
  bAsk1k: number;
  book: 'l2' | 'l2Book';
  context: PairContext | null;
}

export type CarryV2Side = 'buyXyz' | 'sellXyz';
export type CarryAlgoVersion = 'carry-v3.5';

export interface CarryV2Config {
  // carry-v3.5 连续时间无偏因果估计器
  ewmaHalfLifeMin: number;
  minSigmaBp: number;
  warmupSamples: number;
  warmupMs: number;
  resetGapMs: number;
  syncSkewMs: number;
  // carry-v3.5 纯因果微结构准入
  maxBaBOpenBp: number;
  maxBaRtOpenBp: number;
  maxSpreadSpikeMult: number;
  maxSlip1kBp: number;
  maxClipWalkBp: number;
  // carry-v3.5 入场与整点/负套息保护
  openBaseEdgeBp: number;
  baRtWeight: number;
  openSigmaMult: number;
  openLayerStepBp: number;
  preHourNoOpenMin: number;
  noStackNegCarryBph: number;
  causalCarryCredit: boolean;
  carryPersistHours: number;
  carryPersistMinBph: number;
  carryPersistMult: number;
  carryMaxCreditBp: number;
  negFundingGuardMin: number;
  negFundingMinBph: number;
  negFundingReliefMaxBp: number;
  // carry-v3.5 确认、节流与 Fix-02 动态 IOC 限价带宽
  openConfirmFrames: number;
  openMinConfirmMs: number;
  closeConfirmFrames: number;
  closeMinConfirmMs: number;
  maxConfirmGapMs: number;
  maxConfirmMidMoveBp: number;
  minActionIntervalMs: number;
  postFlatCooldownMs: number;
  minLimitCushionBp: number;
  maxLimitCushionBp: number;
  limitBaMult: number;
  urgentLimitCushionBp: number;
  // carry-v3.5 平仓目标、衰减、老化与 MTM 硬止损
  closeGrossTargetBp: number;
  closeLayerStepBp: number;
  decayPosBph: number;
  decayNegBph: number;
  closeGrossFloorPosBp: number;
  closeGrossFloorNegBp: number;
  maxHoldPosHours: number;
  maxHoldNegHours: number;
  stopLossMtmBp: number;
  stopMinAgeHours: number;
  stopCooldownMs: number;
  // 仓位、2× 跨所保证金、费率、熔断、滑点保护与逐仓强平守卫
  maxLayers: number;
  maxSymbolMarginShare: number;
  maxPortfolioMarginShare: number;
  crossVenueMarginMult: number;
  bboDepthFraction: number;
  feeBps: number;
  ioRebateRatio: number;
  ioSelfRebateRatio: number;
  ioReferralRebateRatio: number;
  cbWindowMs: number;
  cbThreshold: number;
  cbCooldownMs: readonly [number, number, number];
  maxSingleFillSlipBp: number;
  maxRollingFillSlipBp: number;
  slipWindowFills: number;
  liqGuardPct: number;
  liqReducePct: number;
  clipMinUsd: number;
  clipMaxUsd: number;
  equityUsd: number;
  // 向后兼容字段（供既有调用、消融开关与 Phase A 过渡编译保留）
  fundingCushionEnabled: boolean;
  carryHours: number;
  carryMaxBp: number;
  m0Bp: number;
  zOpen: number;
  skewOpen: number;
  t0Bp: number;
  t0PosCarrySigmaMult: number;
  tLayerStepBp: number;
  floorPosBp: number;
  floorNegBp: number;
  confirmFrames: number;
  minConfirmMs: number;
  skewThresholdMs: number;
  skewConfirmMs: number;
  fastConfirmExcessBp: number;
  fundingWindowStartMin: number;
  fundingWindowFullMin: number;
  holdFundingWindowMin: number;
  fundingCushionMaxBp: number;
  holdFundingMinCarryBph: number;
  maxIoSlip1kBp: number;
  cashFloorBp: number;
  xyzLimitCushionBp: number;
  ioLimitCushionBp: number;
}

export interface CarryV2Layer {
  id: number;
  side: CarryV2Side;
  entryAt: number;
  qty: number;
  clipUsd: number;
  xyzEntryPx: number;
  ioEntryPx: number;
  execOpenBp: number;
  accruedFundingUsd: number;
  lastFundingHour: number;
}

export interface CarryV2EstimatorSnapshot {
  algoVersion: CarryAlgoVersion;
  symbol: string;
  warmed: boolean;
  samples: number;
  firstAt: number | null;
  lastAt: number | null;
  fairBasisBp: number | null;
  madBasisBp: number;
  sigmaBp: number;
  basisBp: number | null;
  baRtBp: number | null;
  ewmaBaRtBp: number | null;
  carryBuyBph: number;
  confirmKind: 'open' | 'close' | 'stop' | null;
  confirmSide: CarryV2Side | null;
  confirmCount: number;
  confirmSinceAt: number | null;
  cbUntil: number | null;
  cbStage: number;
}

export type CarryV2GateDetail =
  | 'invalid' | 'warming' | 'refresh_wait' | 'action_interval' | 'skew_skip'
  | 'cooldown' | 'circuit' | 'liqguard' | 'max_layers'
  | 'baB_guard' | 'baRt_guard' | 'spread_spike' | 'margin_cap'
  | 'stop_cooldown' | 'pre_hour_no_open' | 'neg_carry_no_stack'
  | 'depth_below_min' | 'slip1k_guard' | 'walk_guard' | 'confirm_mid_move'
  | 'below_threshold' | 'confirming_open' | 'confirming_close' | 'confirming_stop' | 'confirming_time_stop'
  | 'open_confirmed' | 'close_confirmed' | 'mtm_stop' | 'time_stop';

export interface CarryV2Decision {
  action: 'hold' | 'open' | 'close';
  reason:
    | 'invalid' | 'warming' | 'refresh_wait' | 'action_interval' | 'skew_skip'
    | 'cooldown' | 'circuit' | 'liqguard'
    | 'baB_guard' | 'baRt_guard' | 'spread_spike' | 'slip1k_guard' | 'margin_cap' | 'max_layers'
    | 'below_threshold' | 'structural_gate' | 'cash_floor' | 'holding_for_funding'
    | 'confirming' | 'confirming_open' | 'confirming_close' | 'confirming_stop' | 'confirming_time_stop'
    | 'open_confirmed' | 'close_confirmed' | 'mtm_stop' | 'time_stop';
  gateDetail?: CarryV2GateDetail;
  wouldPassEdge?: boolean;
  urgent?: boolean;
  side: CarryV2Side | null;
  layerIndex: number;
  clipUsd: number;
  xyzRefPx: number | null;
  ioRefPx: number | null;
  xyzLimitPx: number | null;
  ioLimitPx: number | null;
  limitCushionBp: number;
  basisBp: number | null;
  fairBasisBp: number | null;
  sigmaBp: number;
  devBp: number | null;
  thresholdBp: number | null;
  execOpenBp: number | null;
  execCloseBp: number | null;
  edgeNetBp: number | null;
  carryBph: number;
  carryCreditBp: number;
  minsToSettle: number;
  settleCushionBp: number;
  imminentFundingBp: number;
  holdingForFunding: boolean;
  baRtBp: number | null;
  walkBp: number | null;
  ioSlip1kBp: number | null;
  confirmCount: number;
  confirmElapsedMs: number;
}

export interface CarryV2SymbolView {
  symbol: string;
  warmed: boolean;
  samples: number;
  sourceAt: number | null;
  book: 'l2' | 'l2Book' | null;
  basisBp: number | null;
  fairBasisBp: number | null;
  sigmaBp: number;
  carryBuyBph: number;
  minsToSettle: number | null;
  settleCushionBp: number;
  holdingForFunding: boolean;
  aIsolated: boolean | null;
  bIsolated: boolean | null;
  side: CarryV2Side | null;
  layers: number;
  inventoryUsd: number;
  holdHours: number;
  openThresholdBp: number | null;
  closeThresholdBp: number | null;
  confirmCount: number;
  cbUntil: number | null;
  entries: number;
  naturalCloses: number;
  forcedCloses: number;
  legAborts: number;
  grossUsd: number;
  feesUsd: number;
  fundingUsd: number;
  execSlipUsd: number;
  cashNetUsd: number;
  expectedRebateUsd: number;
  selfRebateUsd: number;
  referralRebateUsd: number;
  netWithRebateUsd: number;
  unrealizedUsd: number;
  mtmNoRebateUsd: number;
  mtmWithRebateUsd: number;
  maxDrawdownNoRebateUsd: number;
  maxDrawdownWithRebateUsd: number;
}

export interface CarryV2LedgerView {
  name: string;
  feeBps: number;
  delayMs: number;
  equityUsd: number;
  entries: number;
  naturalCloses: number;
  forcedCloses: number;
  legAborts: number;
  openLayers: number;
  inventoryUsd: number;
  turnoverUsd: number;
  ioTurnoverUsd: number;
  grossUsd: number;
  feesUsd: number;
  fundingUsd: number;
  execSlipUsd: number;
  cashNetUsd: number;
  expectedRebateUsd: number;
  selfRebateUsd: number;
  referralRebateUsd: number;
  netWithRebateUsd: number;
  unrealizedUsd: number;
  mtmNoRebateUsd: number;
  mtmWithRebateUsd: number;
  maxDrawdownNoRebateUsd: number;
  maxDrawdownWithRebateUsd: number;
  symbols: CarryV2SymbolView[];
}

export interface CarryV2ShadowView {
  schema: 1;
  policy: 'carry-v2';
  algoVersion: CarryAlgoVersion;
  at: number;
  startedAt: number;
  restarts: number;
  gapMs: number;
  ticks: number;
  contextAt: number | null;
  conservative: CarryV2LedgerView;
  ideal: CarryV2LedgerView;
}

export interface CarryV2SimTradeEvent {
  symbol: string;
  action: 'open' | 'close';
  outcome: 'fill' | 'forced_close' | 'leg_abort' | 'ioc_zero_miss';
  triggerReason: CarryV2Decision['reason'] | 'force_end';
  side: CarryV2Side;
  layerId: number | null;
  layerCountAfter: number;
  triggeredAt: number;
  filledAt: number;
  delayMs: number;
  clipUsd: number;
  qty: number;
  xyzRefPx: number;
  ioRefPx: number;
  xyzLimitPx: number | null;
  ioLimitPx: number | null;
  limitCushionBp: number;
  xyzFillPx: number | null;
  ioFillPx: number | null;
  execSpreadBp: number | null;
  adverseSlipBp: number | null;
  grossUsd: number;
  feeUsd: number;
  ioFeeUsd: number;
  fundingUsd: number;
  holdMs: number | null;
  basisBp: number | null;
  fairBasisBp: number | null;
  sigmaBp: number;
  baRtBp: number | null;
  carryBph: number;
}

export interface CarryV2GateCount {
  total: number;
  wouldPassEdge: number;
}

export interface CarryV2SimInput {
  symbols: readonly string[];
  rows: readonly (Record<string, unknown> & { kind: string; observedAt: number })[];
  fundingBySymbol?: ReadonlyMap<string, readonly FundingPoint[]> | Record<string, readonly FundingPoint[]>;
  config?: Partial<CarryV2Config>;
  feeBps?: number;
  delayMs?: number;
  forceCloseAtEnd?: boolean;
  name?: string;
  onTrade?: (event: CarryV2SimTradeEvent) => void;
  onDecision?: (symbol: string, tick: LiveBookTick, decision: CarryV2Decision) => void;
  collectGateSummary?: boolean;
}

export interface CarryV2SimResult {
  policy: 'carry-v2';
  algoVersion: CarryAlgoVersion;
  config: CarryV2Config;
  feeBps: number;
  delayMs: number;
  from: number | null;
  to: number | null;
  durationHours: number;
  ledger: CarryV2LedgerView;
  naturalCloseRate: number | null;
  returnToDrawdownWithRebate: number | null;
  sharpeWithRebate: number | null;
  sharpeNoRebate: number | null;
  turnoverMultiple: number;
  gateSummary?: {
    portfolio: Record<string, CarryV2GateCount>;
    bySymbol: Record<string, Record<string, CarryV2GateCount>>;
  };
}
