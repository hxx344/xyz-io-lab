import { createHash, randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { check, dexes, integer, record, type Intent, type LiveResult, type Trace } from './common.ts';

export type Ledger = {
  taken(): boolean;
  setupTaken(): boolean;
  saveSetup(state: { identity: string; actions: object[]; verified: boolean }): void;
  read(): Intent | undefined;
  save(state: Intent, first: boolean): void;
  trace(t: Trace): void;
  observe(t: Trace, data: object): void;
  finish(r: LiveResult): void;
};

export const digest = (data: string) => createHash('sha256').update(data).digest('hex');

function durable(dir: string, name: string, text: string, exclusive = false) {
  const path = join(dir, name);
  const tmp = exclusive ? path : join(dir, '.write-' + randomBytes(10).toString('hex'));
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    writeFileSync(fd, text, 'utf8');
    fsyncSync(fd);
  } finally { closeSync(fd); }
  if (!exclusive) renameSync(tmp, path);
  if (process.platform !== 'win32') {
    const parent = openSync(dir, 'r');
    try { fsyncSync(parent); } finally { closeSync(parent); }
  }
}

export function journal(dir: string): Ledger {
  const base = lstatSync(dir);
  check(base.isDirectory() && (process.platform === 'win32' ||
    ((base.mode & 0o777) === 0o700 && base.uid === process.getuid?.())), 'STATE_DIR');
  function has(name: string) {
    const stat = lstatSync(join(dir, name), { throwIfNoEntry: false });
    if (!stat) return false;
    check(stat.isFile() && stat.nlink === 1 && stat.size < 1024 * 1024 &&
      (process.platform === 'win32' || (stat.uid === base.uid && (stat.mode & 0o777) === 0o600)), 'STATE_FILE');
    return true;
  }
  const text = (name: string) => readFileSync(join(dir, name), 'utf8');
  const taken = () => has('claimed') || has('intent.json');
  const setupTaken = () => has('one-x.json');
  let setup: string | undefined, verifiedIdentity: string | undefined;
  return {
    taken, setupTaken,
    saveSetup(state) {
      check(!taken() && !verifiedIdentity && state.actions.length >= 1 && state.actions.length <= 2, 'SETUP_LOCKED');
      if (setup === undefined) check(!setupTaken(), 'SETUP_LOCKED');
      else check(setupTaken() && text('one-x.json') === setup, 'SETUP_CHANGED');
      const json = JSON.stringify(state);
      durable(dir, 'one-x.json', json, setup === undefined);
      check(setupTaken() && text('one-x.json') === json, 'SETUP_CHANGED');
      setup = json;
      if (state.verified) verifiedIdentity = state.identity;
    },
    read() {
      if (!taken()) return;
      check(has('claimed') && has('intent.json'), 'PARTIAL_JOURNAL');
      const data = JSON.parse(text('intent.json'));
      check(typeof data.body === 'string' && digest(data.body) === data.hash, 'DAMAGED_JOURNAL');
      const s: Intent = JSON.parse(data.body);
      check(s?.version === 1 && s.identity === text('claimed') && /^[a-f0-9]{64}$/.test(s.identity) &&
        typeof s.done === 'boolean' && typeof s.halt === 'boolean' && integer(s.at, 1) && integer(s.attempts.xyz) <= 3 && integer(s.attempts.io) <= 3
        && Array.isArray(s.groups) && s.groups.length >= 1 && s.groups.length <= 21, 'INVALID_JOURNAL');
      for (const d of dexes) {
        const seen = Object.entries(record(s.observed?.[d], 'INVALID_JOURNAL'));
        check(typeof s.conflicts?.[d] === 'boolean' && seen.length < 2000 && seen.every(([name, hash]) =>
          name.startsWith(d + ':NVDA/') && /^(xyz|io):NVDA\/\d+\/\d+$/.test(name)
          && typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash)), 'INVALID_JOURNAL');
        check(s.attempts[d] === s.groups.filter(g => g.kind === 'exit' && !g.notSent && g.orders.some(o => o.dex === d)).length,
          'INVALID_JOURNAL');
      }
      let last = 0;
      const ids = new Set<string>();
      for (const [i, g] of s.groups.entries()) {
        check(g.seq === i + 1 && integer(g.nonce, 1) > last && g.expiresAfter === g.nonce + 5000
          && (i === 0 ? g.kind === 'entry' : g.kind === 'exit' || g.kind === 'cancel')
          && Array.isArray(g.orders) && g.orders.length > 0 && g.orders.length <= 2, 'INVALID_GROUP');
        last = g.nonce;
        for (const o of g.orders) {
          check((o.dex === 'xyz' || o.dex === 'io') && o.asset === s.markets[o.dex]?.asset &&
            /^0x[0-9a-f]{32}$/.test(o.cloid) && typeof o.buy === 'boolean', 'INVALID_ITEM');
          if (g.kind === 'cancel') {
            check(ids.has(o.cloid) && g.canceledSeq && g.canceledSeq < g.seq &&
              s.groups[g.canceledSeq - 1].orders.some(v => v.cloid === o.cloid && v.asset === o.asset), 'INVALID_CANCEL');
          } else {
            check(!ids.has(o.cloid) && o.reduceOnly === (i !== 0), 'DUPLICATE_ORDER');
            ids.add(o.cloid);
          }
        }
      }
      const [a, b] = s.groups[0].orders;
      check(a && b && a.dex !== b.dex && a.buy !== b.buy && a.size === b.size, 'INVALID_ENTRY');
      return s;
    },
    save(state, first) {
      if (first) {
        check(!taken(), 'ALREADY_USED');
        if (setup !== undefined || setupTaken()) {
          check(verifiedIdentity === state.identity && setupTaken() && text('one-x.json') === setup, 'SETUP_LOCKED');
        }
        // 先以 O_EXCL 持久占用资格。即使在下一次写入前断电，也不能重新开仓。
        durable(dir, 'claimed', state.identity, true);
      }
      check(has('claimed') && text('claimed') === state.identity && (first || has('intent.json')), 'STATE_CONFLICT');
      const body = JSON.stringify(state);
      durable(dir, 'intent.json', JSON.stringify({ body, hash: digest(body) }));
    },
    trace(t) {
      durable(dir, 'latency-' + t.id + '.json', JSON.stringify({ schema: 1, process: t.id, marks: t.marks }));
    },
    observe(t, data) {
      durable(dir, 'evidence-' + t.id + '.json', JSON.stringify(data, (_, v) => typeof v === 'bigint' ? String(v) : v));
    },
    finish(r) {
      durable(dir, 'result.json', JSON.stringify(r));
    },
  };
}
