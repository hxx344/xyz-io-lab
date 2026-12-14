import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync, fdatasync, fsyncSync, ftruncateSync, lstatSync, openSync, readFileSync, readSync, renameSync, truncateSync, writeFileSync, writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { check, integer, type Group, type Intent, type TerminalOrderCache } from '../live/common.ts';
import { parseUnits } from '../live/sizing.ts';
import { CARRY_ALGO_VERSION, type Bands, type CarryV2EstimatorPersisted } from '../src/reference-replay.ts';
import { cash, empty, type Totals } from './accounting.ts';
import type { Cycle } from './strategy.ts';

export const DEFAULT_CASH_STOP_UNITS = -parseUnits('1');

export type LayerMeta = {
  entryAt: number;
  side: 'sellXyz' | 'buyXyz';
  qty: string;
  notionalUsd: number;
  openEdgeBp: number;
  xyzEntryPx: number;
  ioEntryPx: number;
  fundingUsd: number;
  lastFundingHour: number;
  cloids?: { xyz: string; io: string };
  filled?: boolean;
};

export type CircuitState = {
  rejects: number[];
  level: number;
  until: number;
};

export type BookWatermark = {
  xyz: number;
  io: number;
};

export type State = {
  version: 1 | 2;
  identity: string;
  total: Totals;
  epochStartTotal?: Totals;
  cycle: Cycle | null;
  nonce: number;
  lastFilledAt?: number;
  cycles: number;
  stop: 'loss' | 'partial' | 'uncertain' | null;
  action: 'open' | 'close' | 'reduce' | null;
  lastFillBook?: BookWatermark;
  circuit?: CircuitState;
  layersMeta?: LayerMeta[];
  cycleFundingUnits?: string;
  appliedFundingHours?: number[];
  estimatorState?: CarryV2EstimatorPersisted;
};

export function periodCash(s: Pick<State, 'total' | 'epochStartTotal'>, currentTotal: Totals = s.total): bigint {
  return cash(currentTotal) - (s.epochStartTotal ? cash(s.epochStartTotal) : 0n);
}

export type WalEntry = {
  nonce: number;
  action: 'open' | 'close' | 'reduce';
  side: 'sellXyz' | 'buyXyz';
  group: Group;
  intent?: Intent;
  bands?: Bands;
  layerMeta?: LayerMeta;
  rescue?: boolean;
};

export const digest = (input: string) => createHash('sha256').update(input).digest('hex');

export const initial = (identity: string): State => ({
  version: 2,
  identity,
  cycle: null,
  total: empty(),
  nonce: 0,
  cycles: 0,
  stop: null,
  action: null,
  lastFillBook: { xyz: 0, io: 0 },
  circuit: { rejects: [], level: 0, until: 0 },
  layersMeta: [],
  cycleFundingUnits: '0',
});

function validWatermark(w: unknown): w is BookWatermark {
  if (!w || typeof w !== 'object' || Array.isArray(w)) return false;
  const r = w as Record<string, unknown>;
  return typeof r.xyz === 'number' && Number.isSafeInteger(r.xyz) && r.xyz >= 0
    && typeof r.io === 'number' && Number.isSafeInteger(r.io) && r.io >= 0;
}

function validCircuit(c: unknown): c is CircuitState {
  if (!c || typeof c !== 'object' || Array.isArray(c)) return false;
  const r = c as Record<string, unknown>;
  return Array.isArray(r.rejects) && r.rejects.length <= 64
    && r.rejects.every(t => typeof t === 'number' && Number.isSafeInteger(t) && t >= 0)
    && typeof r.level === 'number' && Number.isSafeInteger(r.level) && r.level >= 0 && r.level <= 10
    && typeof r.until === 'number' && Number.isSafeInteger(r.until) && r.until >= 0;
}

function validLayerMeta(m: unknown): m is LayerMeta {
  if (!m || typeof m !== 'object' || Array.isArray(m)) return false;
  const r = m as Record<string, unknown>;
  if (!(typeof r.entryAt === 'number' && Number.isSafeInteger(r.entryAt) && r.entryAt > 0
    && (r.side === 'sellXyz' || r.side === 'buyXyz')
    && typeof r.qty === 'string' && r.qty.length > 0
    && [r.notionalUsd, r.openEdgeBp, r.xyzEntryPx, r.ioEntryPx, r.fundingUsd].every(n => typeof n === 'number' && Number.isFinite(n))
    && typeof r.lastFundingHour === 'number' && Number.isSafeInteger(r.lastFundingHour) && r.lastFundingHour >= 0)) {
    return false;
  }
  if (r.filled !== undefined && typeof r.filled !== 'boolean') return false;
  if (r.cloids !== undefined) {
    if (!r.cloids || typeof r.cloids !== 'object' || Array.isArray(r.cloids)) return false;
    const c = r.cloids as Record<string, unknown>;
    if (Object.keys(c).length !== 2 || typeof c.xyz !== 'string' || typeof c.io !== 'string'
      || !/^0x[0-9a-f]{32}$/.test(c.xyz) || !/^0x[0-9a-f]{32}$/.test(c.io)) return false;
  }
  return true;
}

function validTotals(t: unknown): t is Totals {
  if (!t || typeof t !== 'object' || Array.isArray(t)) return false;
  const r = t as Record<string, unknown>;
  if (Object.keys(r).length !== 4) return false;
  try {
    for (const k of ['gross', 'fee', 'funding', 'positiveIo'] as const) {
      if (typeof r[k] !== 'string') return false;
      parseUnits(r[k]);
    }
    return true;
  } catch {
    return false;
  }
}

function validTerminalOrders(raw: unknown): raw is Record<string, TerminalOrderCache> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > 512) return false;
  for (const [cloid, val] of entries) {
    if (!/^0x[0-9a-f]{32}$/.test(cloid)) return false;
    if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
    const c = val as Record<string, unknown>;
    if (Object.keys(c).length !== 6) return false;
    if (typeof c.oid !== 'number' || !Number.isSafeInteger(c.oid) || c.oid < 1) return false;
    if (c.terminal !== true || typeof c.canceled !== 'boolean') return false;
    if (typeof c.qty !== 'string') return false;
    try { if (parseUnits(c.qty) < 0n) return false; } catch { return false; }
    if (typeof c.at !== 'number' || !Number.isSafeInteger(c.at) || c.at < 1) return false;
    if (typeof c.placed !== 'number' || !Number.isSafeInteger(c.placed) || c.placed < 1 || c.at < c.placed) return false;
  }
  return true;
}

function validResolvedPartialSeqs(raw: unknown): raw is number[] {
  return Array.isArray(raw) && raw.length <= 512 && raw.every(n => typeof n === 'number' && Number.isSafeInteger(n) && n >= 1);
}

function validEstimatorState(raw: unknown): raw is CarryV2EstimatorPersisted {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const o = raw as Record<string, unknown>;
  const fin = (v: unknown, lo: number, hi: number) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
  const ts = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  if (o.algoVersion !== undefined && o.algoVersion !== CARRY_ALGO_VERSION) return false;
  if (o.fairBasisBp !== null && !fin(o.fairBasisBp, -1000, 1000)) return false;
  if (!fin(o.madBasisBp, 0, 1000)) return false;
  if (typeof o.samples !== 'number' || !Number.isSafeInteger(o.samples) || o.samples < 0 || o.samples > 1e12) return false;
  if (o.firstAt !== null && !ts(o.firstAt)) return false;
  if (o.lastAt !== null && !ts(o.lastAt)) return false;
  if (o.samples === 0 ? (o.fairBasisBp !== null || o.firstAt !== null || o.lastAt !== null)
    : (o.fairBasisBp === null || o.firstAt === null || o.lastAt === null || (o.lastAt as number) < (o.firstAt as number))) return false;
  if (!ts(o.lastFillAAt) || !ts(o.lastFillBAt)) return false;
  if (o.cbUntil !== null && !ts(o.cbUntil)) return false;
  if (typeof o.cbStage !== 'number' || !Number.isSafeInteger(o.cbStage) || o.cbStage < 0 || o.cbStage > 10) return false;
  if (o.fairDen !== undefined && !fin(o.fairDen, 0, 1e6)) return false;
  if (o.madDen !== undefined && !fin(o.madDen, 0, 1e6)) return false;
  if (o.baNum !== undefined && !fin(o.baNum, 0, 1e9)) return false;
  if (o.baDen !== undefined && !fin(o.baDen, 0, 1e6)) return false;
  if (o.lastActionAt !== undefined && !ts(o.lastActionAt)) return false;
  if (o.stopCooldownUntil !== undefined && !ts(o.stopCooldownUntil)) return false;
  if (o.stopCooldownSide !== undefined && o.stopCooldownSide !== null && o.stopCooldownSide !== 'buyXyz' && o.stopCooldownSide !== 'sellXyz') return false;
  if (o.recentFillSlips !== undefined) {
    if (!Array.isArray(o.recentFillSlips) || o.recentFillSlips.length > 16
      || !o.recentFillSlips.every(v => fin(v, -1000, 1000))) return false;
  }
  return true;
}

function validBands(b: unknown): b is Bands {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return false;
  const r = b as Record<string, unknown>;
  const arr = (v: unknown): v is number[] =>
    Array.isArray(v) && v.length >= 1 && v.length <= 5 &&
    v.every(x => typeof x === 'number' && Number.isFinite(x) && x >= -100 && x <= 1100);
  return arr(r.open) && arr(r.close) && r.open.length === r.close.length;
}

function validGroup(g: unknown, expectedNonce: number): g is Group {
  if (!g || typeof g !== 'object' || Array.isArray(g)) return false;
  const r = g as Record<string, unknown>;
  if (typeof r.seq !== 'number' || !Number.isSafeInteger(r.seq) || r.seq < 1) return false;
  if (r.kind !== 'entry' && r.kind !== 'exit') return false;
  if (r.nonce !== expectedNonce || r.expiresAfter !== expectedNonce + 3000) return false;
  if (!Array.isArray(r.orders) || r.orders.length < 1 || r.orders.length > 2) return false;
  return r.orders.every(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const o = item as Record<string, unknown>;
    return (o.dex === 'xyz' || o.dex === 'io')
      && typeof o.asset === 'number' && Number.isSafeInteger(o.asset) && o.asset >= 110_000
      && typeof o.buy === 'boolean' && typeof o.reduceOnly === 'boolean'
      && typeof o.size === 'string' && o.size.length > 0
      && typeof o.price === 'string' && o.price.length > 0
      && typeof o.cloid === 'string' && /^0x[0-9a-f]{32}$/.test(o.cloid);
  });
}

function validIntent(intent: unknown, expectedIdentity: string, expectedNonce: number): intent is Intent {
  if (!intent || typeof intent !== 'object' || Array.isArray(intent)) return false;
  const r = intent as Record<string, unknown>;
  if (!(r.version === 1 && r.identity === expectedIdentity && r.at === expectedNonce
    && typeof r.cap === 'string' && typeof r.estimatedLoss === 'string'
    && !!r.markets && typeof r.markets === 'object' && Array.isArray(r.groups)
    && typeof r.halt === 'boolean' && typeof r.done === 'boolean')) return false;
  if (r.terminalOrders !== undefined && !validTerminalOrders(r.terminalOrders)) return false;
  if (r.resolvedPartialSeqs !== undefined && !validResolvedPartialSeqs(r.resolvedPartialSeqs)) return false;
  return true;
}

function validWalEntry(entry: unknown, expectedIdentity: string): entry is WalEntry {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const r = entry as Record<string, unknown>;
  if (typeof r.nonce !== 'number' || !Number.isSafeInteger(r.nonce) || r.nonce <= 0) return false;
  if (r.action !== 'open' && r.action !== 'close' && r.action !== 'reduce') return false;
  if (r.side !== 'sellXyz' && r.side !== 'buyXyz') return false;
  if (!validGroup(r.group, r.nonce)) return false;
  if (r.intent !== undefined && !validIntent(r.intent, expectedIdentity, r.nonce)) return false;
  if (r.bands !== undefined && !validBands(r.bands)) return false;
  if (r.layerMeta !== undefined && !validLayerMeta(r.layerMeta)) return false;
  if (r.rescue !== undefined && typeof r.rescue !== 'boolean') return false;
  return true;
}

// 初装时一次性写入。支持无损读取旧 version:1 账本；停新核账未发生写操作时绝不触碰磁盘 state.json。
// 热路径通过预打开的 intent.wal 做单次 writeSync（~0.04ms），随后非阻塞 fdatasync；fd 退休等待在途 fdatasync 结束杜绝复用竞态。
export type JournalOptions = {
  log?: (line: string) => void;
  cashStopUnits?: bigint;
};

function emitStoreLog(log: ((line: string) => void) | undefined, code: string, extra?: Record<string, number | string | boolean>) {
  if (!log) return;
  const body = extra ? Object.entries(extra).map(([k, v]) => `${k}=${v}`).join(' ') : '';
  log(`[ladder-store] ${code}${body ? ' ' + body : ''}`);
}

function validateLoadedState(raw: unknown, identity: string, now = Date.now(), cashStopUnits = DEFAULT_CASH_STOP_UNITS): State {
  const s = raw as State;
  check(!!s && typeof s === 'object' && !Array.isArray(s), 'WRONG_STATE');
  if (s.epochStartTotal !== undefined) check(validTotals(s.epochStartTotal), 'WRONG_STATE');
  if (s.lastFilledAt !== undefined) check(typeof s.lastFilledAt === 'number' && Number.isSafeInteger(s.lastFilledAt) && s.lastFilledAt >= 0 && s.lastFilledAt <= now + 5_000, 'WRONG_STATE');
  check((s.version === 1 || s.version === 2) && s.identity === identity && integer(s.nonce) <= now && integer(s.cycles) >= 0 &&
    (s.stop === null || s.stop === 'loss' || s.stop === 'partial' || s.stop === 'uncertain') &&
    (s.cycle === null || (s.cycle.intent.identity === identity &&
      Math.max(s.cycle.intent.groups.at(-1)?.nonce ?? 0, s.cycle.lastMiss?.nonce ?? 0) === s.nonce)) &&
    (s.stop || periodCash(s) > cashStopUnits), 'WRONG_STATE');
  if (s.cycle?.intent.terminalOrders !== undefined) check(validTerminalOrders(s.cycle.intent.terminalOrders), 'WRONG_STATE');
  if (s.cycle?.intent.resolvedPartialSeqs !== undefined) check(validResolvedPartialSeqs(s.cycle.intent.resolvedPartialSeqs), 'WRONG_STATE');
  if (s.lastFillBook !== undefined) check(validWatermark(s.lastFillBook), 'WRONG_STATE');
  if (s.circuit !== undefined) check(validCircuit(s.circuit), 'WRONG_STATE');
  if (s.layersMeta !== undefined) check(Array.isArray(s.layersMeta) && s.layersMeta.every(validLayerMeta), 'WRONG_STATE');
  if (s.cycleFundingUnits !== undefined) {
    check(typeof s.cycleFundingUnits === 'string', 'WRONG_STATE');
    parseUnits(s.cycleFundingUnits);
  }
  if (s.appliedFundingHours !== undefined) {
    check(Array.isArray(s.appliedFundingHours) && s.appliedFundingHours.length <= 256 &&
      s.appliedFundingHours.every(h => typeof h === 'number' && Number.isSafeInteger(h) && h > 0 && h % 3_600_000 === 0), 'WRONG_STATE');
  }
  if (s.estimatorState !== undefined) check(validEstimatorState(s.estimatorState), 'WRONG_STATE');
  return s;
}

export function journal(dir: string, identity: string, opts: JournalOptions = {}) {
  const path = join(dir, 'state.json');
  const walPath = join(dir, 'intent.wal');
  const log = opts.log;
  const cashStopUnits = opts.cashStopUnits ?? DEFAULT_CASH_STOP_UNITS;
  let walFd: number | null = null;
  const fdLifecycle = new Map<number, { inFlight: number; pendingClose: boolean }>();
  let flushChain: Promise<void> = Promise.resolve();

  function ensureWal() {
    if (walFd === null) {
      walFd = openSync(walPath, 'a', 0o600);
      fdLifecycle.set(walFd, { inFlight: 0, pendingClose: false });
    }
    return walFd;
  }

  function retireWalFd() {
    if (walFd === null) return;
    const fd = walFd;
    walFd = null;
    const life = fdLifecycle.get(fd);
    if (!life || life.inFlight === 0) {
      fdLifecycle.delete(fd);
      try { closeSync(fd); } catch {}
    } else {
      life.pendingClose = true;
    }
  }

  function appendWal(entry: WalEntry) {
    const fd = ensureWal();
    const payload = JSON.stringify(entry);
    const line = JSON.stringify({ data: payload, checksum: digest(payload) }) + '\n';
    writeSync(fd, line);
  }

  // 在 POST /exchange 发出后非阻塞刷盘 WAL；在途 fdatasync 完成前绝不关闭/复用同一 fd 号。
  function syncWalAsync(): Promise<void> {
    if (walFd === null) return flushChain;
    const fd = walFd;
    const life = fdLifecycle.get(fd);
    if (!life || life.pendingClose) return flushChain;
    life.inFlight++;
    const job = new Promise<void>(resolve => {
      fdatasync(fd, () => {
        life.inFlight--;
        if (life.inFlight === 0 && life.pendingClose) {
          fdLifecycle.delete(fd);
          try { closeSync(fd); } catch {}
        }
        resolve();
      });
    });
    flushChain = flushChain.then(() => job);
    return job;
  }

  function serialize(state: State) {
    const persisted: State = { ...state, version: 2 };
    const data = JSON.stringify(persisted);
    return JSON.stringify({ data, checksum: digest(data) });
  }

  function save(state: State, first = false) {
    const encoded = serialize(state);
    const target = first ? path : path + '.' + randomBytes(12).toString('hex');
    writeFileSync(target, encoded, { flag: 'wx', flush: true, mode: 0o600 });
    if (!first) renameSync(target, path);
    if (process.platform !== 'win32') {
      const fd = openSync(dir, 'r');
      try { fsyncSync(fd); } finally { closeSync(fd); }
    }
    // state.json 已包含当前完整状态及 nonce，安全截断已完成提交的 WAL（退休 fd 延迟关闭以防与在途 fdatasync 竞态）。
    if (!first && (walFd !== null || lstatSync(walPath, { throwIfNoEntry: false })?.size)) {
      let truncated = false;
      if (walFd !== null && process.platform !== 'win32') {
        try { ftruncateSync(walFd, 0); truncated = true; } catch {}
      }
      if (!truncated) {
        const hadFd = walFd !== null;
        retireWalFd();
        try { truncateSync(walPath, 0); } catch {}
        if (hadFd) {
          try { ensureWal(); } catch {}
        }
      }
    }
  }

  function replayWal(s: State) {
    const info = lstatSync(walPath, { throwIfNoEntry: false });
    if (!info?.isFile() || info.size === 0) return;
    const raw = readFileSync(walPath, 'utf8');
    let corrupt = 0;
    let replayed = 0;
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let parsed: { data?: unknown; checksum?: unknown };
      try { parsed = JSON.parse(line); } catch { s.stop ??= 'uncertain'; corrupt++; continue; }
      if (typeof parsed.data !== 'string' || digest(parsed.data) !== parsed.checksum) {
        s.stop ??= 'uncertain';
        corrupt++;
        continue;
      }
      let rawEntry: unknown;
      try { rawEntry = JSON.parse(parsed.data); } catch { s.stop ??= 'uncertain'; corrupt++; continue; }
      if (!validWalEntry(rawEntry, identity)) {
        s.stop ??= 'uncertain';
        corrupt++;
        continue;
      }
      if (rawEntry.nonce <= s.nonce) continue;
      if (!s.cycle) {
        if (!rawEntry.intent) { s.stop ??= 'uncertain'; corrupt++; continue; }
        s.cycle = {
          bands: rawEntry.bands ?? { open: [1], close: [0.25] },
          side: rawEntry.side,
          rescues: rawEntry.rescue ? 1 : 0,
          intent: { ...rawEntry.intent, groups: [] },
        };
      } else if (rawEntry.rescue) {
        s.cycle.rescues++;
      }
      s.cycle.intent.groups.push(rawEntry.group);
      if (rawEntry.layerMeta) {
        s.layersMeta ??= [];
        s.layersMeta.push(rawEntry.layerMeta);
      }
      s.nonce = rawEntry.nonce;
      s.action = rawEntry.action;
      s.stop ??= 'uncertain';
      replayed++;
    }
    if (corrupt > 0) emitStoreLog(log, 'WAL_REPLAY_CORRUPT', { corrupt, replayed, stop: s.stop ?? 'null' });
    else if (replayed > 0) emitStoreLog(log, 'WAL_REPLAY_UNCERTAIN', { replayed, stop: s.stop ?? 'null' });
  }

  function read(): State {
    const { data, checksum } = JSON.parse(readFileSync(path, 'utf8'));
    check(typeof data === 'string' && digest(data) === checksum, 'BAD_STATE');
    const s = validateLoadedState(JSON.parse(data), identity, Date.now(), cashStopUnits);
    // 仅在内存补齐 v2 默认字段，绝不写盘以保持旧 state.json 零篡改。
    const normalized: State = {
      ...s,
      lastFillBook: s.lastFillBook ?? { xyz: 0, io: 0 },
      circuit: s.circuit ?? { rejects: [], level: 0, until: 0 },
      layersMeta: s.layersMeta ?? [],
    };
    replayWal(normalized);
    return normalized;
  }

  function close() {
    retireWalFd();
  }

  function walBytes() {
    const info = lstatSync(walPath, { throwIfNoEntry: false });
    return info?.isFile() ? info.size : 0;
  }

  return {
    init: () => save(initial(identity), true),
    read,
    save,
    syncWalAsync,
    appendWal,
    preopenWal: () => { ensureWal(); },
    walBytes,
    flush: () => flushChain,
    close,
  };
}

export type StoreDiagnosis = {
  ok: boolean;
  stateExists: boolean;
  version: number | null;
  stop: State['stop'];
  action: State['action'];
  nonce: number | null;
  cycles: number | null;
  hasCycle: boolean;
  cycleHalt: boolean;
  hasUncertainGroup: boolean;
  activeLayers: number;
  cycleSide: 'sellXyz' | 'buyXyz' | null;
  pendingCloseDigest: string | null;
  cycleGroups: number;
  layersMetaCount: number;
  cashUsdc: number | null;
  aboveStopLine: boolean;
  wal: {
    exists: boolean;
    sizeBytes: number;
    totalLines: number;
    validLines: number;
    corruptLines: number;
    pendingReplayLines: number;
  };
  canClearUncertain: boolean;
  blockers: string[];
};

function groupIsUncertain(g: Group): boolean {
  if (g.notSent || g.kind === 'cancel') return false;
  return !g.ack || g.ack.length !== g.orders.length || g.ack.some(a => a.state === 'unknown' || a.state === 'resting');
}

function countActiveLayers(s: State | null): number {
  if (!s?.cycle) return 0;
  if (s.layersMeta?.length) return s.layersMeta.length;
  let count = 0;
  for (const g of s.cycle.intent.groups) {
    if (g.notSent) continue;
    if (g.kind === 'entry') count++;
    else if (g.kind === 'exit' && count > 0) count--;
  }
  return count;
}

// 只为已满成、无挂起批次的平仓交接生成摘要。行情估计器可能在旧进程冻结前刷新，不参与账务比对。
export function pendingCloseDigest(s: State): string | null {
  const c = s.cycle;
  if (!c || s.stop !== null || s.action !== 'close' || c.rescues !== 0 || c.intent.halt !== false ||
      c.intent.conflicts?.xyz !== false || c.intent.conflicts.io !== false || c.intent.resolvedPartialSeqs?.length ||
      countActiveLayers(s) !== 0 || c.intent.groups[0]?.kind !== 'entry' ||
      c.intent.groups.at(-1)?.kind !== 'exit' || c.intent.groups.at(-1)?.nonce !== s.nonce) return null;
  for (const g of c.intent.groups) {
    if (g.notSent || (g.kind !== 'entry' && g.kind !== 'exit') || g.orders.length !== 2 || g.orders[0].dex === g.orders[1].dex ||
        !g.ack || g.ack.length !== 2) return null;
    for (const [i, o] of g.orders.entries()) {
      const ack = g.ack[i];
      const entryBuy = (c.side === 'buyXyz') === (o.dex === 'xyz');
      if ((o.dex !== 'xyz' && o.dex !== 'io') || o.reduceOnly !== (g.kind === 'exit') ||
          o.buy !== (o.reduceOnly ? !entryBuy : entryBuy) || ack?.state !== 'fill' || !ack.size) return null;
      try {
        if (parseUnits(ack.size) <= 0n || parseUnits(ack.size) !== parseUnits(o.size)) return null;
      } catch { return null; }
    }
  }
  return digest(JSON.stringify([s.total, s.epochStartTotal, s.cycles, s.nonce, c, s.layersMeta,
    s.cycleFundingUnits, s.appliedFundingHours]));
}

// 纯只读诊断账本与 WAL 状态（零写盘、零新建文件、零敏感字段输出）。
export function diagnoseStore(dir: string, identity: string, cashStopUnits = DEFAULT_CASH_STOP_UNITS): StoreDiagnosis {
  const path = join(dir, 'state.json');
  const walPath = join(dir, 'intent.wal');
  const blockers: string[] = [];
  const stateStat = lstatSync(path, { throwIfNoEntry: false });
  const walStat = lstatSync(walPath, { throwIfNoEntry: false });
  const walInfo = {
    exists: Boolean(walStat),
    sizeBytes: walStat?.isFile() ? walStat.size : 0,
    totalLines: 0,
    validLines: 0,
    corruptLines: 0,
    pendingReplayLines: 0,
  };

  let loaded: State | null = null;
  if (!stateStat) {
    blockers.push('MISSING_STATE');
  } else if (stateStat.isSymbolicLink() || !stateStat.isFile()) {
    blockers.push('INVALID_STATE_FILE');
  } else {
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as { data?: unknown; checksum?: unknown };
      check(typeof parsed.data === 'string' && digest(parsed.data) === parsed.checksum, 'BAD_STATE');
      loaded = validateLoadedState(JSON.parse(parsed.data), identity, Date.now(), cashStopUnits);
    } catch (err) {
      const code = err instanceof Error && /^[A-Z][A-Z_]{1,50}$/.test(err.message) ? err.message : 'BAD_STATE';
      blockers.push(code);
    }
  }

  let walValid = true;
  if (walStat) {
    if (walStat.isSymbolicLink() || !walStat.isFile()) {
      walValid = false;
      blockers.push('INVALID_WAL_FILE');
    } else if (walStat.size > 0) {
      blockers.push('WAL_NOT_EMPTY');
      try {
        const raw = readFileSync(walPath, 'utf8');
        for (const line of raw.split('\n')) {
          if (!line.trim()) continue;
          walInfo.totalLines++;
          let parsed: { data?: unknown; checksum?: unknown };
          try { parsed = JSON.parse(line); } catch { walInfo.corruptLines++; continue; }
          if (typeof parsed.data !== 'string' || digest(parsed.data) !== parsed.checksum) {
            walInfo.corruptLines++;
            continue;
          }
          let rawEntry: unknown;
          try { rawEntry = JSON.parse(parsed.data); } catch { walInfo.corruptLines++; continue; }
          if (!validWalEntry(rawEntry, identity)) {
            walInfo.corruptLines++;
            continue;
          }
          walInfo.validLines++;
          if (loaded && rawEntry.nonce > loaded.nonce) walInfo.pendingReplayLines++;
        }
      } catch {
        walValid = false;
        blockers.push('WAL_READ_FAILED');
      }
    }
  }

  if (loaded) {
    if (loaded.stop === 'partial') blockers.push('STOP_PARTIAL');
    else if (loaded.stop === 'loss') blockers.push('STOP_LOSS');
    else if (loaded.stop !== 'uncertain') blockers.push('NOT_STOPPED');
    if (loaded.cycle !== null) blockers.push('ACTIVE_CYCLE');
    if ((loaded.layersMeta?.length ?? 0) > 0) blockers.push('NON_EMPTY_LAYERS_META');
    if (periodCash(loaded) <= cashStopUnits) blockers.push('LOSS_STOP_LINE');
  }

  const cashUnits = loaded ? cash(loaded.total) : null;
  const periodCashUnits = loaded ? periodCash(loaded) : null;
  return {
    ok: loaded !== null && walValid,
    stateExists: Boolean(stateStat),
    version: loaded ? loaded.version : null,
    stop: loaded ? loaded.stop : null,
    action: loaded ? loaded.action : null,
    nonce: loaded ? (loaded.nonce || null) : null,
    cycles: loaded ? loaded.cycles : null,
    hasCycle: loaded ? loaded.cycle !== null : false,
    cycleHalt: Boolean(loaded?.cycle?.intent.halt),
    hasUncertainGroup: Boolean(loaded?.cycle?.intent.groups.some(groupIsUncertain)),
    activeLayers: countActiveLayers(loaded),
    cycleSide: loaded?.cycle?.side ?? null,
    pendingCloseDigest: loaded ? pendingCloseDigest(loaded) : null,
    cycleGroups: loaded?.cycle?.intent.groups.length ?? 0,
    layersMetaCount: loaded?.layersMeta?.length ?? 0,
    cashUsdc: cashUnits !== null ? Number(cashUnits) / 1e8 : null,
    aboveStopLine: periodCashUnits !== null ? periodCashUnits > cashStopUnits : false,
    wal: walInfo,
    canClearUncertain: loaded !== null && walValid && blockers.length === 0,
    blockers,
  };
}

// 受控解除 stop='uncertain'：仅在 WAL 为空、无活跃轮次、校验和合法且当期净现金高于止损线时原子写回；严禁解除 'partial' 与 'loss'。
export function clearUncertain(dir: string, identity: string, log?: (line: string) => void, cashStopUnits = DEFAULT_CASH_STOP_UNITS) {
  const path = join(dir, 'state.json');
  const walPath = join(dir, 'intent.wal');
  const stateStat = lstatSync(path, { throwIfNoEntry: false });
  check(stateStat && !stateStat.isSymbolicLink() && stateStat.isFile(), 'INVALID_STATE_FILE');
  const walStat = lstatSync(walPath, { throwIfNoEntry: false });
  if (walStat) check(!walStat.isSymbolicLink() && walStat.isFile() && walStat.size === 0, 'WAL_NOT_EMPTY');
  const store = journal(dir, identity, { log, cashStopUnits });
  try {
    const s = store.read();
    check(s.stop !== 'partial' && s.stop !== 'loss', 'STOP_PERMANENT');
    check(s.stop === 'uncertain', 'NOT_UNCERTAIN');
    check(s.cycle === null, 'ACTIVE_CYCLE');
    check((s.layersMeta?.length ?? 0) === 0, 'NON_EMPTY_LAYERS_META');
    check(periodCash(s) > cashStopUnits, 'LOSS_LIMIT');
    s.stop = null;
    store.save(s);
    const cashUsdc = Number(cash(s.total)) / 1e8;
    emitStoreLog(log, 'UNCERTAIN_CLEARED', { cycles: s.cycles, cashUsdc });
    return { cleared: true as const, cycles: s.cycles, cashUsdc };
  } finally {
    store.close();
  }
}

// 受控开启新周期现金止损核算：保留 lifetime s.total 零变更（兼容 18745 与升级哈希），将 epochStartTotal 推进至当前累计总账并解除 stop='loss'。
export function resetLossEpoch(dir: string, identity: string, log?: (line: string) => void, cashStopUnits = DEFAULT_CASH_STOP_UNITS) {
  const path = join(dir, 'state.json');
  const walPath = join(dir, 'intent.wal');
  const stateStat = lstatSync(path, { throwIfNoEntry: false });
  check(stateStat && !stateStat.isSymbolicLink() && stateStat.isFile(), 'INVALID_STATE_FILE');
  const walStat = lstatSync(walPath, { throwIfNoEntry: false });
  if (walStat) check(!walStat.isSymbolicLink() && walStat.isFile() && walStat.size === 0, 'WAL_NOT_EMPTY');
  const store = journal(dir, identity, { log, cashStopUnits });
  try {
    const s = store.read();
    check(s.stop !== 'partial' && s.stop !== 'uncertain', 'STOP_NOT_RESETTABLE');
    check(s.cycle === null, 'ACTIVE_CYCLE');
    check((s.layersMeta?.length ?? 0) === 0, 'NON_EMPTY_LAYERS_META');
    s.epochStartTotal = { ...s.total };
    if (s.stop === 'loss') s.stop = null;
    store.save(s);
    const cashUsdc = Number(cash(s.total)) / 1e8;
    emitStoreLog(log, 'LOSS_EPOCH_RESET', { cycles: s.cycles, cashUsdc });
    return { reset: true as const, cycles: s.cycles, cashUsdc };
  } finally {
    store.close();
  }
}

// ==================== 独立只增执行事件账本（exec-events.jsonl + .1 轮转） ====================

export const EXEC_EVENTS_FILE = 'exec-events.jsonl';
export const EXEC_EVENTS_ROTATED = 'exec-events.jsonl.1';
export const EXEC_EVENTS_MAX_FILE_BYTES = 8 * 1024 * 1024;
export const EXEC_EVENTS_MAX_LINE_BYTES = 16 * 1024;
export const EXEC_EVENTS_MAX_RESPONSE_BYTES = 240 * 1024;
export const BOOT_ID_RE = /^[0-9a-f]{12}$/;
export const CURSOR_RE = /^([0-9a-f]{12}):(0|[1-9]\d{0,11})$/;

export type ExecEventType = 'dispatch' | 'reconcile' | 'cycle_close' | 'gate_summary' | 'circuit' | 'lifecycle';

export type ExecEvent = {
  schema: 1;
  bootId: string;
  seq: number;
  ts: number;
  monoMs: number;
  type: ExecEventType;
  [key: string]: unknown;
};

export type ExecEventsPage = {
  schema: 1;
  at: number;
  bootId: string;
  headSeq: number;
  cursor: string | null;
  truncated: boolean;
  hasMore: boolean;
  events: ExecEvent[];
};

export type ExecEventStats = {
  bootId: string;
  seq: number;
  writtenBytes: number;
  rotated: boolean;
  lastEventAt: number | null;
  dropped: number;
};

export type ExecEventLogOptions = {
  bootId?: string;
  maxFileBytes?: number;
  isFrozen?: () => boolean;
  now?: () => number;
  log?: (line: string) => void;
};

export const shortHash = (input: string) => digest(input).slice(0, 16);

const VALID_EVENT_TYPES = new Set<string>(['dispatch', 'reconcile', 'cycle_close', 'gate_summary', 'circuit', 'lifecycle']);
const round4Mono = (v: number) => Math.round(v * 1e4) / 1e4;

function parseValidExecEvent(line: string): ExecEvent | null {
  if (!line || line.length > EXEC_EVENTS_MAX_LINE_BYTES || line.includes('0x') || line.includes('0X')) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(line); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const o = parsed as Record<string, unknown>;
  if (o.schema !== 1 || typeof o.bootId !== 'string' || !BOOT_ID_RE.test(o.bootId)) return null;
  if (typeof o.seq !== 'number' || !Number.isSafeInteger(o.seq) || o.seq < 1) return null;
  if (typeof o.ts !== 'number' || !Number.isSafeInteger(o.ts) || o.ts < 0) return null;
  if (typeof o.monoMs !== 'number' || !Number.isFinite(o.monoMs) || o.monoMs < 0) return null;
  if (typeof o.type !== 'string' || !VALID_EVENT_TYPES.has(o.type)) return null;
  return o as ExecEvent;
}

// 64 KiB 分块流式按行读取（严禁整文件读入内存），兼容不完整尾行与超长损坏行。
function scanJsonlLines(filePath: string, onLine: (line: string) => boolean): boolean {
  const st = lstatSync(filePath, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile() || st.size === 0) return true;
  let rfd: number;
  try { rfd = openSync(filePath, 'r'); } catch { return true; }
  try {
    const buf = Buffer.allocUnsafe(65536);
    const maxCarry = EXEC_EVENTS_MAX_LINE_BYTES * 2;
    let carry: Buffer = Buffer.alloc(0);
    let dropUntilNl = false;
    let offset = 0;
    for (;;) {
      const n = readSync(rfd, buf, 0, buf.length, offset);
      if (n <= 0) break;
      offset += n;
      const chunk = n === buf.length ? buf : buf.subarray(0, n);
      let start = 0;
      for (;;) {
        const nl = chunk.indexOf(0x0a, start);
        if (nl < 0) break;
        const part = chunk.subarray(start, nl);
        start = nl + 1;
        if (dropUntilNl) {
          dropUntilNl = false;
          carry = Buffer.alloc(0);
          continue;
        }
        const full = carry.length > 0 ? Buffer.concat([carry, part]) : part;
        carry = Buffer.alloc(0);
        if (full.length > 0 && full.length <= EXEC_EVENTS_MAX_LINE_BYTES) {
          if (!onLine(full.toString('utf8'))) return false;
        }
      }
      if (start < chunk.length) {
        const rem = chunk.subarray(start);
        if (dropUntilNl) continue;
        if (carry.length + rem.length > maxCarry) {
          carry = Buffer.alloc(0);
          dropUntilNl = true;
        } else {
          carry = carry.length > 0 ? Buffer.concat([carry, rem]) : Buffer.from(rem);
        }
      }
    }
    if (!dropUntilNl && carry.length > 0 && carry.length <= EXEC_EVENTS_MAX_LINE_BYTES) {
      if (!onLine(carry.toString('utf8'))) return false;
    }
    return true;
  } catch {
    return true;
  } finally {
    try { closeSync(rfd); } catch {}
  }
}

// 独立只增执行事件账本：升级冻结期零写盘、写入失败非致命、严格禁含 0x/0X、支持 8 MiB × 2 原子轮转与跨重启游标分页。
export function createExecEventLog(dir: string, opts: ExecEventLogOptions = {}) {
  const bootId = opts.bootId ?? randomBytes(6).toString('hex');
  check(BOOT_ID_RE.test(bootId), 'BAD_BOOT_ID');
  const activePath = join(dir, EXEC_EVENTS_FILE);
  const rotatedPath = join(dir, EXEC_EVENTS_ROTATED);
  const maxFileBytes = opts.maxFileBytes ?? EXEC_EVENTS_MAX_FILE_BYTES;
  const nowFn = opts.now ?? Date.now;
  let fd: number | null = null;
  let seq = 0;
  let dropped = 0;
  let lastEventAt: number | null = null;
  let writtenBytes: number | null = null;
  let rotated = false;
  let lastErrLogAt = -Infinity;

  function logThrottled(code: string, extra?: Record<string, number | string | boolean>) {
    const now = nowFn();
    if (now >= lastErrLogAt && now - lastErrLogAt < 60_000) return;
    lastErrLogAt = now;
    emitStoreLog(opts.log, code, extra);
  }

  function syncSizes() {
    if (writtenBytes !== null) return;
    const act = lstatSync(activePath, { throwIfNoEntry: false });
    writtenBytes = act?.isFile() ? act.size : 0;
    const rot = lstatSync(rotatedPath, { throwIfNoEntry: false });
    rotated = Boolean(rot?.isFile() && rot.size > 0);
  }

  function closeFd() {
    if (fd === null) return;
    const cur = fd;
    fd = null;
    try { closeSync(cur); } catch {}
  }

  function append(type: ExecEventType, payload: Record<string, unknown>): ExecEvent | null {
    if (opts.isFrozen?.()) return null;
    const ts = nowFn();
    const event: ExecEvent = {
      ...payload,
      schema: 1,
      bootId,
      seq: seq + 1,
      ts,
      monoMs: round4Mono(performance.now()),
      type,
    };
    const line = JSON.stringify(event) + '\n';
    const lineBytes = Buffer.byteLength(line, 'utf8');
    if (lineBytes > EXEC_EVENTS_MAX_LINE_BYTES || line.includes('0x') || line.includes('0X')) {
      dropped++;
      logThrottled('EXEC_LOG_SANITIZE_DROP', { type, bytes: lineBytes, dropped });
      return null;
    }
    try {
      syncSizes();
      if (writtenBytes! > 0 && writtenBytes! + lineBytes > maxFileBytes) {
        closeFd();
        renameSync(activePath, rotatedPath);
        rotated = true;
        writtenBytes = 0;
      }
      if (fd === null) {
        fd = openSync(activePath, 'a', 0o600);
      }
      writeSync(fd, line);
      seq++;
      writtenBytes = (writtenBytes ?? 0) + lineBytes;
      lastEventAt = ts;
      return event;
    } catch {
      closeFd();
      dropped++;
      logThrottled('EXEC_LOG_WRITE_FAILED', { type, dropped });
      return null;
    }
  }

  function readAfter(after: string | null, limit = 100, maxBodyBytes = EXEC_EVENTS_MAX_RESPONSE_BYTES): ExecEventsPage {
    const capLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    let reqBootId: string | null = null;
    let reqSeq = 0;
    if (after !== null) {
      const m = CURSOR_RE.exec(after);
      check(m !== null, 'BAD_CURSOR');
      reqBootId = m[1];
      reqSeq = Number(m[2]);
    }
    const wantBootZero = reqBootId === bootId && reqSeq === 0;
    let matched = after === null;
    const events: ExecEvent[] = [];
    let eventsBytes = 0;
    let hasMore = false;

    const fallback: ExecEvent[] = [];
    let fallbackBytes = 0;
    let fallbackHasMore = false;

    const bootZero: ExecEvent[] = [];
    let bootZeroBytes = 0;
    let bootZeroHasMore = false;

    const tryPush = (arr: ExecEvent[], ev: ExecEvent, lineBytes: number, curBytes: number): number | null => {
      if (arr.length >= capLimit || (arr.length > 0 && curBytes + lineBytes + 2 > maxBodyBytes)) return null;
      arr.push(ev);
      return curBytes + lineBytes + 2;
    };

    for (const filePath of [rotatedPath, activePath]) {
      const cont = scanJsonlLines(filePath, line => {
        if (matched) {
          const ev = parseValidExecEvent(line);
          if (!ev) return true;
          const next = tryPush(events, ev, Buffer.byteLength(line, 'utf8'), eventsBytes);
          if (next === null) {
            hasMore = true;
            return false;
          }
          eventsBytes = next;
          return true;
        }
        if (fallbackHasMore && !wantBootZero && !line.includes(reqBootId!)) {
          return true;
        }
        const ev = parseValidExecEvent(line);
        if (!ev) return true;
        const lineBytes = Buffer.byteLength(line, 'utf8');
        if (wantBootZero && ev.bootId === bootId && !bootZeroHasMore) {
          const next = tryPush(bootZero, ev, lineBytes, bootZeroBytes);
          if (next === null) bootZeroHasMore = true;
          else bootZeroBytes = next;
        }
        if (!fallbackHasMore) {
          const next = tryPush(fallback, ev, lineBytes, fallbackBytes);
          if (next === null) fallbackHasMore = true;
          else fallbackBytes = next;
        }
        if (ev.bootId === reqBootId && ev.seq === reqSeq) {
          matched = true;
        }
        return true;
      });
      if (!cont) break;
    }

    const at = nowFn();
    if (matched) {
      const last = events.at(-1);
      return {
        schema: 1,
        at,
        bootId,
        headSeq: seq,
        cursor: last ? `${last.bootId}:${last.seq}` : after,
        truncated: false,
        hasMore,
        events,
      };
    }
    if (wantBootZero) {
      const last = bootZero.at(-1);
      const bootTruncated = bootZero.length > 0 && bootZero[0].seq > 1;
      return {
        schema: 1,
        at,
        bootId,
        headSeq: seq,
        cursor: last ? `${last.bootId}:${last.seq}` : after,
        truncated: bootTruncated,
        hasMore: bootZeroHasMore,
        events: bootZero,
      };
    }
    const lastFb = fallback.at(-1);
    return {
      schema: 1,
      at,
      bootId,
      headSeq: seq,
      cursor: lastFb ? `${lastFb.bootId}:${lastFb.seq}` : `${bootId}:${seq}`,
      truncated: true,
      hasMore: fallbackHasMore,
      events: fallback,
    };
  }

  function stats(): ExecEventStats {
    syncSizes();
    return {
      bootId,
      seq,
      writtenBytes: writtenBytes ?? 0,
      rotated,
      lastEventAt,
      dropped,
    };
  }

  return {
    bootId,
    activePath,
    rotatedPath,
    append,
    readAfter,
    stats,
    close: closeFd,
  };
}

export type ExecEventLog = ReturnType<typeof createExecEventLog>;
