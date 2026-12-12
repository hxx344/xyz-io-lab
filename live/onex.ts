import { setTimeout as pause } from 'node:timers/promises';
import { both, check, dexes, parallel, record, type Trace } from './common.ts';
import type { Ledger } from './ledger.ts';
import { freshPair, sample, waitPair, type Transport } from './network.ts';
import { signedOneX } from './sign.ts';
import { planEntry, type Book, type Dex, type Market, type Pair } from './sizing.ts';
import { active, avoidFunding, positions, quiet, type ActiveCapacity, type MarginMode } from './venue.ts';

// 严格递增，同时不签发未来时间的动作。系统时钟倒退时不等待长时间追平。
export async function nextSetupNonce(previous: number) {
  if (Date.now() === previous) await pause(2);
  const nonce = Date.now();
  check(nonce > previous, 'CLOCK_CHANGED');
  return nonce;
}

export function setupTime(trace: Trace, validUntil?: number) {
  const now = trace.stamp();
  check(now.us < 55_000_000 && (validUntil === undefined || now.at + 105_000 < validUntil), 'SETUP_TOO_SLOW');
  return Math.min(22_000, Math.ceil((55_000_000 - now.us) / 1000));
}

export type InitialSettings = Pair<{ mode: MarginMode; leverage: number }>;
type Change = { dex: Dex; asset: number; mode: MarginMode; prior: number; nonce: number; expiresAfter: number;
  status: 'intent' | 'ack' | 'unknown' | 'rejected' | 'verified'; readback?: number; readbackMode?: MarginMode };
const marker = (d: Dex) => d === 'xyz' ? 101 : 102;

export function screenOneX(input: {
  now: number; freeUsdc: string; markets: Pair<Market>; books: Pair<Book>; capacity: Pair<ActiveCapacity>;
}): InitialSettings {
  // 只估计能否满足最小名义额、步长、风险和深度，不返回任何可用委托。
  planEntry({ ...input, capacity: both(d => ({ ...input.capacity[d], leverage: 1 })) });
  return both(d => ({ mode: input.capacity[d].mode, leverage: input.capacity[d].leverage }));
}

export async function setOneX(input: {
  identity: string; user: string; key: string; validUntil: number; settings: InitialSettings; meta: Pair<Market>; t: Transport;
  trace: Trace; ledger: Ledger; guard: (seq: number) => Promise<void>; requireClock: () => void;
  delay: (ms: number) => Promise<void>;
}) {
  const { user, key, settings, meta, t, trace, ledger, guard, requireClock, delay } = input;
  const actions: Change[] = [];
  check(!ledger.taken() && !ledger.setupTaken() && meta.xyz.asset !== meta.io.asset, 'SETUP_LOCKED');
  const todo = dexes.filter(d => settings[d].leverage !== 1);
  for (const d of dexes) {
    const v = settings[d];
    check((v.mode === 'cross' || v.mode === 'isolated') && Number.isSafeInteger(v.leverage) && v.leverage > 0, 'INVALID_SETUP');
    trace.mark(v.mode === 'cross' ? 'oneXCross' : 'oneXIsolated', marker(d), d);
    if (v.leverage === 1) trace.mark('oneXSkipped', marker(d), d);
  }
  if (!todo.length) return 0;
  // 每次 44 的双盘仓位、挂单和 40 的有效设置。额外保留近期成交、最后回读以及入场和减险额度。
  check(!t.budget?.waitFor(todo.length * 85 + 20 + 20 + 466), 'LOW_IP_BUDGET');
  const write = (verified = false) => ledger.saveSetup({identity:input.identity,actions,verified});
  function confirm(action: Change, current: ActiveCapacity) {
    action.readback = current.leverage;
    action.readbackMode = current.mode;
    if (current.mode !== action.mode || current.leverage !== 1) {
      write();
      throw Error(current.mode !== action.mode ? 'MARGIN_MODE_CHANGED' : 'ONE_X_UNCONFIRMED');
    }
    trace.once('oneXReadback', marker(action.dex), action.dex);
    action.status = 'verified';
    write();
  }
  for (const d of todo) {
    const seq = marker(d);
    const observe = async () => {
      requireClock();
      await waitPair(t.feed, 0, setupTime(trace, input.validUntil));
      setupTime(trace, input.validUntil);
      const since = Date.now();
      avoidFunding(since);
      const [observed, flat] = await Promise.all([
        parallel(k => active(t.info, user, k)), positions(t.info, user, Date.now, true),
        !actions.length ? quiet(t.info, user, since - 5000) : undefined,
      ]);
      return { observed, flat, since };
    };
    const { observed, flat, since } = await observe().catch(async error => {
      // 下一次写入前的检查被阻断时，仍核实上一盘的已应答动作。只读，不继续。
      const prior = actions.at(-1);
      if (prior?.status === 'ack') {
        const latest = await active(t.info, user, prior.dex).catch(() => undefined);
        if (latest) confirm(prior, latest);
      }
      throw error;
    });
    for (const k of dexes) {
      const before = settings[k], value = observed[k];
      const previous = actions.find(action => action.dex === k);
      if (previous) confirm(previous, value);
      else {
        check(value.mode === before.mode, 'MARGIN_MODE_CHANGED');
        check(value.leverage === before.leverage, 'SETTINGS_CHANGED');
      }
    }
    await guard(seq);
    function recheck() {
      const now = Date.now();
      requireClock();
      avoidFunding(now);
      setupTime(trace, input.validUntil);
      check(freshPair(sample(t.feed), now, 2000), 'STALE_BOOK');
      check(now >= since && now - since <= 3000 && dexes.every(k => now - flat[k].time <= 3000
        && flat[k].qty === 0n && !flat[k].open.length), 'OLD_ACCOUNT');
    }
    recheck();
    const nonce = await nextSetupNonce(actions.at(-1)?.nonce ?? 0);
    recheck();
    const action: Change = {dex:d, asset:meta[d].asset, mode:settings[d].mode, prior:settings[d].leverage,
      nonce, expiresAfter:nonce+5000, status:'intent'};
    trace.mark('signStart', seq);
    const payload = signedOneX(action.asset, action.mode === 'cross', nonce, action.expiresAfter, key);
    trace.mark('signed', seq);
    actions.push(action);
    trace.mark('persistStart', seq);
    write();
    trace.mark('persisted', seq);
    await guard(seq);
    recheck();
    check(Date.now() >= nonce && Date.now() - nonce <= 500, 'SLOW_COMMIT');
    let accepted = false;
    try {
      const reply = record(await t.exchange(payload, seq));
      if (reply.status === 'err') action.status = 'rejected';
      else if (reply.status === 'ok' && record(reply.response).type === 'default') accepted = true;
    } catch { /* 请求已可能送到，绝不重发。 */ }
    if (!accepted) {
      if (action.status === 'rejected') trace.mark('oneXRejected', seq, d);
      else { action.status = 'unknown'; trace.mark('uncertain', seq, d); }
      write();
      // 延迟到账的设置动作可能在下一批后生效。不接续写入，不恢复更高杠杆。
      const wait = Math.min(5500, Math.max(0, action.expiresAfter + 300 - Date.now()));
      if (action.status === 'unknown' && wait) await delay(wait);
      const observed = await active(t.info,user,d).catch(() => undefined);
      if (observed) {
        action.readback = observed.leverage;
        action.readbackMode = observed.mode;
        if (observed.mode === action.mode && observed.leverage === 1) trace.once('oneXReadback', seq, d);
        write();
      }
      throw Error(action.status === 'rejected' ? 'ONE_X_REJECTED' : 'ONE_X_UNKNOWN');
    }
    action.status = 'ack';
    write();
    // 若还有一条腿，下一次写入前的双边检查同时确认上一笔。最后一笔单独回读。
    if (d === todo.at(-1)) confirm(action, await active(t.info, user, d));
  }
  check(actions.every(a => a.status === 'verified'), 'ONE_X_UNCONFIRMED');
  write(true);
  return actions.at(-1)!.nonce;
}
