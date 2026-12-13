import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync, fdatasync, fsyncSync, ftruncateSync, lstatSync, openSync, readFileSync, renameSync, truncateSync, writeFileSync, writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { check, integer, type Group, type Intent } from '../live/common.ts';
import { parseUnits } from '../live/sizing.ts';
import type { Bands } from '../src/reference-replay.ts';
import { cash, empty, type Totals } from './accounting.ts';
import type { Cycle } from './strategy.ts';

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
  cycle: Cycle | null;
  nonce: number;
  cycles: number;
  stop: 'loss' | 'partial' | 'uncertain' | null;
  action: 'open' | 'close' | 'reduce' | null;
  lastFillBook?: BookWatermark;
  circuit?: CircuitState;
  layersMeta?: LayerMeta[];
  cycleFundingUnits?: string;
};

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
  return typeof r.entryAt === 'number' && Number.isSafeInteger(r.entryAt) && r.entryAt > 0
    && (r.side === 'sellXyz' || r.side === 'buyXyz')
    && typeof r.qty === 'string' && r.qty.length > 0
    && [r.notionalUsd, r.openEdgeBp, r.xyzEntryPx, r.ioEntryPx, r.fundingUsd].every(n => typeof n === 'number' && Number.isFinite(n))
    && typeof r.lastFundingHour === 'number' && Number.isSafeInteger(r.lastFundingHour) && r.lastFundingHour >= 0;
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
  return r.version === 1 && r.identity === expectedIdentity && r.at === expectedNonce
    && typeof r.cap === 'string' && typeof r.estimatedLoss === 'string'
    && !!r.markets && typeof r.markets === 'object' && Array.isArray(r.groups)
    && typeof r.halt === 'boolean' && typeof r.done === 'boolean';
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
export function journal(dir: string, identity: string) {
  const path = join(dir, 'state.json');
  const walPath = join(dir, 'intent.wal');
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
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let parsed: { data?: unknown; checksum?: unknown };
      try { parsed = JSON.parse(line); } catch { s.stop ??= 'uncertain'; continue; }
      if (typeof parsed.data !== 'string' || digest(parsed.data) !== parsed.checksum) {
        s.stop ??= 'uncertain';
        continue;
      }
      let rawEntry: unknown;
      try { rawEntry = JSON.parse(parsed.data); } catch { s.stop ??= 'uncertain'; continue; }
      if (!validWalEntry(rawEntry, identity)) {
        s.stop ??= 'uncertain';
        continue;
      }
      if (rawEntry.nonce <= s.nonce) continue;
      if (!s.cycle) {
        if (!rawEntry.intent) { s.stop ??= 'uncertain'; continue; }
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
    }
  }

  function read(): State {
    const { data, checksum } = JSON.parse(readFileSync(path, 'utf8'));
    check(typeof data === 'string' && digest(data) === checksum, 'BAD_STATE');
    const s: State = JSON.parse(data);
    check((s.version === 1 || s.version === 2) && s.identity === identity && integer(s.nonce) <= Date.now() && integer(s.cycles) >= 0 &&
      (s.cycle === null || (s.cycle.intent.identity === identity &&
        Math.max(s.cycle.intent.groups.at(-1)?.nonce ?? 0, s.cycle.lastMiss?.nonce ?? 0) === s.nonce)) &&
      (s.stop || cash(s.total) > -parseUnits('1')), 'WRONG_STATE');
    if (s.lastFillBook !== undefined) check(validWatermark(s.lastFillBook), 'WRONG_STATE');
    if (s.circuit !== undefined) check(validCircuit(s.circuit), 'WRONG_STATE');
    if (s.layersMeta !== undefined) check(Array.isArray(s.layersMeta) && s.layersMeta.every(validLayerMeta), 'WRONG_STATE');
    if (s.cycleFundingUnits !== undefined) {
      check(typeof s.cycleFundingUnits === 'string', 'WRONG_STATE');
      parseUnits(s.cycleFundingUnits);
    }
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

  return {
    init: () => save(initial(identity), true),
    read,
    save,
    syncWalAsync,
    appendWal,
    preopenWal: () => { ensureWal(); },
    flush: () => flushChain,
    close,
  };
}
