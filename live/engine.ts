import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { both, check, codeOf, dexes, Trace, type Group, type Intent, type Item, type LiveResult } from './common.ts';
import { digest, type Ledger } from './ledger.ts';
import { books, exitBook, sample, warmStream, type Sample, type Transport } from './network.ts';
import { full, inspect, receipts, type Proof } from './reconcile.ts';
import { addressOf, signedCancel, signedOrders } from './sign.ts';
import { formatUnits, planEntry, planExit, type Dex, type Pair, type Planned } from './sizing.ts';
import { agentExpiry, availability, funding, markets, positions, sameMarkets } from './venue.ts';

export type Run = {
  user: string; key: string; ledger: Ledger; transport: Transport; trace: Trace;
  authorize: () => Promise<void>; delay?: (ms: number) => Promise<void>;
};

const tag = (o: Planned): Item => ({ ...o, cloid: '0x' + randomBytes(16).toString('hex') });
const safeAge = (since: number, bound: number) => Date.now() >= since && Date.now() - since <= bound;
const lossLimit = -100_000_000n;
const temporary = new Set(['STALE_BOOK', 'BOOK_SKEW', 'INSUFFICIENT_DEPTH', 'UNMARKETABLE_LIMIT']);

// 一次运行至多创建一个开仓意图。只有同一原机的账本和即时签名许可同时成立才可写交易所。
export async function execute(run: Run): Promise<LiveResult> {
  const { ledger, transport: t, trace, user, key, authorize, delay = sleep } = run;
  const started = performance.now();
  const initial = trace.stamp();
  trace.mark('start');
  let state: Intent | undefined;
  let validUntil = 0;
  let proof: Proof | undefined;
  let paid: bigint | undefined;
  let consumed = false;
  function result(status: LiveResult['status'], reason: string): LiveResult {
    const certain = proof?.flat && state?.done && status !== 'ATTENTION';
    return {
      status, reason, consumed, halt: state?.halt ?? consumed,
      netUsdc: certain && paid !== undefined ? formatUnits(proof!.pnl - proof!.fee + paid) : null,
      feeUsdc: certain ? formatUnits(proof!.fee) : null, fundingUsdc: certain && paid !== undefined ? formatUnits(paid) : null,
      capUsdc: state?.cap ?? null, qty: state?.groups[0]?.orders[0]?.size ?? null,
      fillCount: proof?.fills ?? 0, entryFills: proof?.entryFills ?? 0, exitFills: proof?.exitFills ?? 0,
      trace: trace.marks.slice().sort((a, b) => a.us - b.us),
    };
  }
  function requireClock() {
    const now = trace.stamp();
    check(Math.abs(now.at - initial.at - (now.us - initial.us) / 1000) <= 150, 'CLOCK_CHANGED');
    check(now.at + 5500 < validUntil, 'AGENT_EXPIRING');
  }
  async function guard(seq: number) {
    await authorize();
    requireClock();
    trace.mark('guard', seq);
  }
  async function submit(s: Intent, kind: Group['kind'], orders: Item[], protect: () => void, canceledSeq?: number) {
    const seq = s.groups.length + 1, first = kind === 'entry';
    check(first ? !consumed && !s.halt && seq === 1 : consumed && seq > 1, 'ENTRY_LOCK');
    check(!s.done && seq <= 12 && (kind !== 'exit' || orders.every(o => o.reduceOnly)), 'NO_MORE_WRITES');
    const nonce = Math.max(Date.now(), (s.groups.at(-1)?.nonce ?? 0) + 1);
    const expiresAfter = nonce + 5000;
    const g: Group = { seq, kind, orders, nonce, expiresAfter, canceledSeq };
    trace.mark('signStart', seq);
    const payload = kind === 'cancel' ? signedCancel(orders, nonce, expiresAfter, key) :
      signedOrders(orders, nonce, expiresAfter, key);
    trace.mark('signed', seq);
    protect();
    requireClock();
    s.groups.push(g);
    trace.mark('persistStart', seq);
    ledger.save(s, first);
    consumed = true;
    trace.mark('persisted', seq);
    // fsync 与授权后的最后一道同步检查。标记落盘后就算此处失败也不能重开。
    protect();
    requireClock();
    check(safeAge(nonce, 300), 'SLOW_COMMIT');
    try {
      g.ack = receipts(await t.exchange(payload, seq), g);
    } catch {
      trace.mark('uncertain', seq);
    }
    ledger.save(s, false);
    ledger.trace(trace);
    return g;
  }
  async function cancel(s: Intent, batch: Group) {
    if (batch.kind === 'cancel') return;
    const prior = s.groups.filter(c => c.canceledSeq === batch.seq);
    if (prior.length >= 2) return;
    trace.mark('cancelStart', s.groups.length + 1);
    if (prior.length) await delay(200);
    await guard(s.groups.length + 1);
    // 从已落盘的批次直接取引用。即使回执丢失也没有账户级撤单路径。
    await submit(s, 'cancel', batch.orders, () => {}, batch.seq);
  }
  async function enter(identity: string, meta: Awaited<ReturnType<typeof markets>>) {
    await warmStream(t.feed);
    const until = performance.now() + 20_000;
    for (let i = 0; i < 3; i++) {
      trace.mark('checkStart', 1);
      const fresh = Date.now();
      const [funds] = await Promise.all([availability(t.info, user), positions(t.info, user, Date.now, true)]);
      trace.mark('checkEnd', 1);
      await guard(1);
      const data = sample(t.feed);
      const input = { ...funds, markets: meta, books: books(data), now: Date.now() };
      let plan: ReturnType<typeof planEntry>;
      try {
        check(safeAge(fresh, 3000), 'OLD_ACCOUNT');
        plan = planEntry(input);
      } catch (e) {
        if (!temporary.has(codeOf(e)) || i === 2 || performance.now() >= until) throw e;
        await delay(750);
        continue;
      }
      for (const d of dexes) trace.mark('book', 1, d, data[d].data.time, data[d].stamp);
      trace.mark('decision', 1);
      const s: Intent = state = { version: 1, identity, markets: meta, at: Date.now(), cap: plan.cap,
        estimatedLoss: plan.estimatedLoss, groups: [], attempts: 0, halt: false, done: false };
      const g = await submit(s, 'entry', plan.orders.map(tag), () => {
        check(safeAge(fresh, 3000), 'OLD_ACCOUNT');
        const revised = planEntry({ ...input, books: books(sample(t.feed)), now: Date.now() });
        check(JSON.stringify(revised.orders) === JSON.stringify(plan.orders), 'BOOK_CHANGED');
      });
      if (!full(g)) await cancel(s, g);
      return s;
    }
    throw Error('NO_OPPORTUNITY');
  }
  async function reduce(s: Intent, p: Proof) {
    check(s.attempts < 3 && p.toReduce.length > 0, 'EXIT_LIMIT');
    const attempt = s.attempts++, seq = s.groups.length + 1;
    // 减险的本地否决也记次数，不重置一次性额度。
    ledger.save(s, false);
    const read = new Map<Dex, Sample>();
    await Promise.all(p.toReduce.map(async d => { read.set(d, await exitBook(t, d, trace)); }));
    await guard(seq);
    const plan = () => p.toReduce.map(d => {
      const b = read.get(d)!;
      const pos = p.current[d];
      check(Date.now() - pos.time <= 3800 && pos.qty === p.net[d] && !pos.open.length, 'EXIT_POSITION_CHANGED');
      return planExit(d, s.markets[d], b.data, Date.now(), formatUnits(p.net[d]), attempt);
    });
    const exits = plan().map(tag);
    for (const d of p.toReduce) {
      const v = read.get(d)!;
      trace.mark('book', seq, d, v.data.time, v.stamp);
    }
    trace.mark('decision', seq);
    const g = await submit(s, 'exit', exits, () => { plan(); });
    if (!full(g)) await cancel(s, g);
  }
  async function recover(s: Intent): Promise<LiveResult> {
    let reason = 'RECONCILE_LIMIT';
    // 意图可早于发送，绝不重发。未知单只按原 cloid 撤余单和核对。
    for (const g of s.groups.slice()) {
      if (g.kind !== 'cancel' && !full(g) && !s.groups.some(c => c.canceledSeq === g.seq)) await cancel(s, g);
    }
    for (let turn = 0; turn < 12 && performance.now() - started < 78_000; turn++) {
      try {
        const p = await inspect(s, t, user, trace);
        proof = p;
        trace.mark('matched', s.groups.length);
        if (p.pnl - p.fee <= lossLimit) s.halt = true;
        if (p.active.size) {
          for (const g of p.active) await cancel(s, g);
        }
        if (p.flat) {
          const end = Date.now();
          paid = await funding(t.info, user, s.at - 3000, end).catch(() => undefined);
          if (paid !== undefined && p.pnl - p.fee + paid <= lossLimit) s.halt = true;
          // 核算后再取两腿现场，不能复用异步历史查询之前的快照。
          const last = await positions(t.info, user, Date.now);
          check(dexes.every(d => last[d].time >= p.current[d].time && last[d].qty === 0n && !last[d].open.length),
            'FINAL_STATE_CHANGED');
          check(t.feed.pushes.length === p.pushes && !t.feed.polluted(), 'PUSH_CHANGED');
          trace.mark('flat');
          s.done = true;
          ledger.save(s, false);
          const status = p.entryFills === 0 ? 'NO_FILL' : p.allEntriesFull ? 'FLAT' : 'PARTIAL_FLAT';
          const note = s.halt ? 'LOSS_STOP' : paid === undefined ? 'FUNDING_UNKNOWN' :
            p.pushes < p.fills ? 'PUSH_MISSING' : 'VERIFIED';
          return result(status, note);
        }
        if (p.toReduce.length) {
          if (s.attempts >= 3) { reason = 'EXIT_LIMIT'; break; }
          await reduce(s, p);
          continue;
        }
        reason = p.inconsistentPush ? 'PUSH_CONFLICT' : 'UNRESOLVED_ORDER';
      } catch (e) {
        reason = codeOf(e);
        if (['AGENT_EXPIRING','SOURCE_REVOKED','CLOCK_CHANGED','STATE_CONFLICT','NO_MORE_WRITES'].includes(reason)) break;
      }
      await delay(Math.min(1500, 200 * (turn + 1)));
    }
    trace.mark('review');
    return result('ATTENTION', reason);
  }
  try {
    consumed = ledger.taken();
    state = ledger.read();
    if (state?.done) return result('LOCKED', 'ALREADY_FINISHED');
    const agent = addressOf(key).toLowerCase();
    const identity = digest(user + '/' + agent);
    check(!state || state.identity === identity, 'ACCOUNT_CHANGED');
    const [meta, expiry] = await Promise.all([markets(t.info), agentExpiry(t.info, user, agent, Date.now)]);
    validUntil = expiry;
    if (!state) state = await enter(identity, meta);
    else check(sameMarkets(meta, state.markets), 'MARKETS_CHANGED');
    return await recover(state);
  } catch (e) {
    try { consumed = consumed || ledger.taken(); } catch { consumed = true; }
    trace.mark('review');
    return result(consumed ? 'ATTENTION' : 'BLOCKED', codeOf(e));
  }
}
