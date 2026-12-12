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
}
