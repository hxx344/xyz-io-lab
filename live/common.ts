import { randomBytes } from 'node:crypto';
import type { Dex, Market, Pair, Planned } from './sizing.ts';

export const dexes = ['xyz', 'io'] as const;
export const both = <T>(f: (d: Dex) => T): Pair<T> => ({ xyz: f('xyz'), io: f('io') });
export async function parallel<T>(f: (d: Dex) => Promise<T>): Promise<Pair<T>> {
  const [xyz, io] = await Promise.all(dexes.map(f));
  return { xyz, io };
}
export const coin = (d: Dex, symbol = 'NVDA') => d + ':' + symbol;
export function check(value: unknown, code: string): asserts value {
  if (!value) throw Error(code);
}
export function record(value: unknown, code = 'BAD_SHAPE'): Record<string, unknown> {
  check(value !== null && typeof value === 'object' && !Array.isArray(value), code);
  return value as Record<string, unknown>;
}
export function list(value: unknown, code = 'BAD_LIST'): unknown[] {
  check(Array.isArray(value), code);
  return value;
}
export function integer(value: unknown, min = 0): number {
  check(typeof value === 'number' && Number.isSafeInteger(value) && value >= min, 'BAD_INTEGER');
  return value;
}
export function decimal(value: unknown): string {
  check(typeof value === 'string' && /^-?(0|[1-9]\d{0,15})(\.\d{1,18})?$/.test(value), 'BAD_DECIMAL');
  return value;
}
export function account(value: unknown): string {
  check(typeof value === 'string' && /^0x[\da-fA-F]{40}$/.test(value) && !/^0x0+$/.test(value), 'BAD_ADDRESS');
  return value.toLowerCase();
}
// 仅允许本地错误枚举出现在报告，不序列化异常、请求体或交易所返回的文案。
export const codeOf = (e: unknown) => e instanceof Error && /^[A-Z][A-Z_]{1,50}$/.test(e.message) ? e.message : 'UNEXPECTED';
export type Item = Planned & { cloid: string };
export type Group = {
  seq: number; kind: 'entry' | 'exit' | 'cancel'; orders: Item[];
  nonce: number; expiresAfter: number; ack?: Ack[]; canceledSeq?: number; notSent?: true;
};
export type Ack = { state: 'fill' | 'resting' | 'rejected' | 'canceled' | 'unknown'; oid?: number; size?: string };
export type Fill = {
  oid: number; tid: number; coin: string; time: number; side: 'A' | 'B'; sz: string;
  px: string; fee: string; startPosition: string; closedPnl: string;
};
export type Position = {
  time: number; qty: bigint; open: string[]; unavailable?: true;
  liquidationPx?: string | null; marginUsed?: string | null;
  leverageType?: 'cross' | 'isolated' | null; liqDistPct?: number | null;
};
export type BookStamp = { at: number; us: number };
export const markNames = [
  'oneXCross', 'oneXIsolated', 'oneXReadback', 'oneXSkipped', 'oneXFinal', 'oneXRejected',
  'start', 'preflightStart', 'preflightEnd', 'keyReady', 'streamOpen', 'snapshot', 'book', 'httpBook', 'fillAnchor', 'checkStart', 'checkEnd', 'decision', 'guard',
  'signStart', 'signed', 'persistStart', 'persisted', 'dispatch', 'socket', 'reused', 'lookup',
  'connected', 'tls', 'flushed', 'headers', 'ack', 'uncertain', 'fillPush', 'orderConfirmed',
  'cancelStart', 'cancelConfirmed', 'matched', 'flat', 'review', 'stop', 'streamLost', 'traceError', 'evidenceError',
] as const;
export type MarkName = typeof markNames[number];
export type Mark = BookStamp & { name: MarkName; seq: number; dex?: Dex; source?: number };
export class Trace {
  readonly start = process.hrtime.bigint();
  readonly marks: Mark[] = [];
  readonly trades = new Set<string>();
  incomplete = false;
  readonly id = randomBytes(8).toString('hex');
  stamp(): BookStamp {
    return { at: Date.now(), us: Number((process.hrtime.bigint() - this.start) / 1000n) };
  }
  mark(name: MarkName, seq = 0, dex?: Dex, source?: number, stamp = this.stamp()) {
    if (this.marks.length < 600) this.marks.push({ ...stamp, name, seq, dex, source });
    else this.incomplete = true;
  }
  once(name: MarkName, seq: number, dex?: Dex, source?: number, stamp?: BookStamp) {
    if (!this.marks.some(m => m.name === name && m.seq === seq && m.dex === dex)) this.mark(name, seq, dex, source, stamp);
  }
}
export type TerminalOrderCache = {
  oid: number;
  terminal: true;
  canceled: boolean;
  qty: string;
  at: number;
  placed: number;
};
export type Intent = {
  version: 1; identity: string; markets: Pair<Market>; at: number; cap: string; estimatedLoss: string;
  groups: Group[]; attempts: Pair<number>; halt: boolean; done: boolean;
  observed: Pair<Record<string, string>>; conflicts: Pair<boolean>;
  resolvedPartialSeqs?: number[];
  terminalOrders?: Record<string, TerminalOrderCache>;
};
export type Info = (body: Record<string, unknown>) => Promise<unknown>;
export type Exchange = (payload: object, seq: number) => Promise<unknown>;
export type LiveResult = {
  status: 'BLOCKED' | 'ATTENTION' | 'FLAT' | 'NO_FILL' | 'LOCKED' | 'PARTIAL_FLAT';
  reason: string; consumed: boolean; halt: boolean; netUsdc: string | null; feeUsdc: string | null;
  fundingUsdc: string | null; capUsdc: string | null; qty: string | null; fillCount: number;
  entryFills: number; exitFills: number; trace: Mark[];
};
