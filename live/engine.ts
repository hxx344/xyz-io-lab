import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { both, check, codeOf, coin, dexes, Trace, type Group, type Intent, type Item, type LiveResult } from './common.ts';
import { digest, type Ledger } from './ledger.ts';
import { books, exitBook, sample, waitPair, warmStream, type Sample, type Transport } from './network.ts';
import { nextSetupNonce, setOneX, type InitialSettings } from './onex.ts';
import { full, inspect, receipts, type Proof } from './reconcile.ts';
import { addressOf, signedCancel, signedOrders } from './sign.ts';
import { formatUnits, fromEntryFill, planEntry, planExit, type Dex, type Planned } from './sizing.ts';
import { agentExpiry, availability, avoidFunding, funding, markets, positions, quiet, sameMarkets } from './venue.ts';

export type Run = {
  user: string; key: string; ledger: Ledger; transport: Transport; trace: Trace;
  authorize: () => Promise<void>; delay?: (ms: number) => Promise<void>;
  oneX?: InitialSettings;
  prepared?: { user: string; agent: string; meta: Awaited<ReturnType<typeof markets>>; validUntil: number; checkedAt: number };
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
  trace.once('start', 0);
  let state: Intent | undefined;
  let validUntil = 0;
  let setupNonce = 0;
  let proof: Proof | undefined;
  let paid: bigint | undefined;
  let consumed = false;
  const evidence: Record<string, unknown> = {};
  function recordEvidence() {
    try { ledger.trace(trace); } catch { trace.incomplete = true; trace.once('traceError', 0); }
    try { ledger.observe(trace, evidence); } catch { trace.incomplete = true; trace.once('evidenceError', 0); }
  }
  function result(status: LiveResult['status'], reason: string): LiveResult {
    const certain = proof?.flat && state?.done && status !== 'ATTENTION';
    return {
      status, reason, consumed, halt: status === 'ATTENTION' || (state?.halt ?? consumed),
      netUsdc: certain && proof?.accounting && paid !== undefined ? formatUnits(proof!.pnl - proof!.fee + paid) : null,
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
    check(!s.done && seq <= 21 && (kind !== 'exit' || orders.every(o => o.reduceOnly)), 'NO_MORE_WRITES');
    const nonce = first && setupNonce ? await nextSetupNonce(setupNonce)
      : Math.max(Date.now(), (s.groups.at(-1)?.nonce ?? 0) + 1);
    const expiresAfter = nonce + 5000;
    const g: Group = { seq, kind, orders, nonce, expiresAfter, canceledSeq };
    trace.mark('signStart', seq);
    const payload = kind === 'cancel' ? signedCancel(orders, nonce, expiresAfter, key) :
      signedOrders(orders, nonce, expiresAfter, key);
    trace.mark('signed', seq);
    protect();
    requireClock();
    if (kind === 'exit') {
      check(orders.every(o => s.attempts[o.dex] < 3) && new Set(orders.map(o => o.dex)).size === orders.length, 'EXIT_LIMIT');
      for (const o of orders) s.attempts[o.dex]++;
    }
    s.groups.push(g);
    trace.mark('persistStart', seq);
    // 落盘之后再经独立进程核对文件与旧服务。只把调用传输前的同步否决标成未发送。
    try {
      ledger.save(s, first);
      consumed = true;
      trace.mark('persisted', seq);
      await guard(seq);
      protect();
      requireClock();
      check(safeAge(nonce, 500), 'SLOW_COMMIT');
    } catch (error) {
      g.notSent = true;
      if (kind === 'exit') for (const o of orders) s.attempts[o.dex]--;
      // 无论写失败发生在原子替换之前还是之后，本进程都尚未调用传输。下次发送仍须先持久化完整意图。
      if (consumed) {
        try { ledger.save(s, false); } catch { trace.incomplete = true; trace.once('evidenceError', seq); }
      }
      throw error;
    }
    try {
      g.ack = receipts(await t.exchange(payload, seq), g);
    } catch {
      trace.mark('uncertain', seq);
    }
    // 发送资格、编号已先持久化。回执和观测的写入故障不得跳过撤余单和减险。
    try { ledger.save(s, false); } catch { trace.incomplete = true; trace.once('evidenceError', seq); }
    recordEvidence();
    return g;
  }
  async function cancel(s: Intent, batch: Group) {
    if (batch.kind === 'cancel' || batch.notSent) return;
    const prior = s.groups.filter(c => c.canceledSeq === batch.seq);
    if (prior.filter(c => !c.notSent).length >= 2) return;
    const start = prior.length ? trace.marks.find(m => m.name === 'cancelStart' && m.seq === prior[0].seq) : undefined;
    trace.mark('cancelStart', s.groups.length + 1, undefined, undefined, start ? { at: start.at, us: start.us } : undefined);
    if (prior.length) await delay(200);
    await guard(s.groups.length + 1);
    // 从已落盘的批次直接取引用。即使回执丢失也没有账户级撤单路径。
    await submit(s, 'cancel', batch.orders, () => {}, batch.seq);
  }
  async function enter(identity: string, meta: Awaited<ReturnType<typeof markets>>) {
    await warmStream(t.feed);
    let after = 0;
    for (let i = 0; i < 2; i++) {
      const pair = await waitPair(t.feed, after);
      after = Math.min(pair.xyz.data.time, pair.io.data.time);
      trace.mark('checkStart', 1);
      const fresh = Date.now();
      avoidFunding(fresh);
      const [funds, baseline] = await Promise.all([availability(t.info, user), positions(t.info, user, Date.now, true),
        quiet(t.info, user, fresh - 5000)]);
      if (run.oneX) {
        for (const d of dexes) {
          check(funds.capacity[d].mode === run.oneX[d].mode, 'MARGIN_MODE_CHANGED');
          trace.once('oneXFinal', d === 'xyz' ? 101 : 102, d);
        }
      }
      trace.mark('checkEnd', 1);
      await guard(1);
      const data = sample(t.feed);
      const input = { ...funds, markets: meta, books: books(data), now: Date.now() };
      let plan: ReturnType<typeof planEntry>;
      try {
        check(safeAge(fresh, 3000), 'OLD_ACCOUNT');
        plan = planEntry(input);
      } catch (e) {
        if (!temporary.has(codeOf(e)) || i === 1 || performance.now() - started >= 32_000) throw e;
        continue;
      }
      check(!t.budget?.waitFor(320), 'LOW_IP_BUDGET');
      // 为撤单和只减仓保留完整恢复时间，设置、预检和等待盘口均计入运行时长。
      if (run.oneX) check(trace.stamp().us < 55_000_000 && Date.now() + 105_000 < validUntil, 'SETUP_TOO_SLOW');
      for (const d of dexes) trace.mark('book', 1, d, data[d].data.time, data[d].stamp);
      trace.mark('decision', 1);
      const s: Intent = state = { version: 1, identity, markets: meta, at: Date.now(), cap: plan.cap,
        estimatedLoss: plan.estimatedLoss, groups: [], attempts: both(() => 0), conflicts: both(() => false),
        observed: both(() => ({})), halt: false, done: false };
      evidence.entry = { checkedAt: fresh, books: data, baselineAt: both(d => baseline[d].time), plan };
      await submit(s, 'entry', plan.orders.map(tag), () => {
        avoidFunding(Date.now());
        check(safeAge(fresh, 3000) && dexes.every(d => Date.now() - baseline[d].time <= 3000), 'OLD_ACCOUNT');
        const revised = planEntry({ ...input, books: books(sample(t.feed)), now: Date.now() });
        check(JSON.stringify(revised.orders) === JSON.stringify(plan.orders), 'BOOK_CHANGED');
      });
      return s;
    }
    throw Error('NO_OPPORTUNITY');
  }
  async function reduce(s: Intent, p: Proof) {
    const todo = p.toReduce.filter(d => s.attempts[d] < 3);
    check(todo.length, 'EXIT_LIMIT');
    const seq = s.groups.length + 1;
    const read = new Map<Dex, Sample>();
    await Promise.all(todo.map(async d => {
      try { read.set(d, await exitBook(t, d, trace)); } catch { /* 此腿改用本轮已核实的成交价格保护。 */ }
    }));
    await guard(seq);
    function unchanged(legs: Dex[]) {
      check(t.feed.pushes.length >= p.received && legs.every(d => !t.feed.polluted(d)
        && !t.feed.pushes.slice(p.received).some(push => push.data.coin === coin(d))), 'PUSH_CHANGED');
    }
    unchanged(todo);
    const exits: Item[] = [];
    const anchored = new Set<Dex>();
    for (const d of todo) {
      const pos = p.current[d], b = read.get(d);
      if (Date.now() - pos.time > 3000 || pos.qty !== p.net[d] || pos.open.length) continue;
      const attempt = s.attempts[d];
      let order: Planned | undefined;
      if (b) {
        try {
          order = planExit(d, s.markets[d], b.data, Date.now(), formatUnits(p.net[d]), attempt);
          trace.mark(b.http ? 'httpBook' : 'book', seq, d, b.data.time, b.stamp);
        } catch { /* 不能让单腿过期阻断另一腿减险。 */ }
      }
      if (!order) {
        const anchor = p.anchors[d];
        if (!anchor || !safeAge(anchor.time, 90_000)) continue;
        try {
          order = fromEntryFill(d, s.markets[d], anchor.px, formatUnits(p.net[d]), attempt);
          anchored.add(d);
          trace.mark('fillAnchor', seq, d, anchor.time);
        } catch { continue; }
      }
      exits.push(tag(order));
    }
    // 无报价、持仓过期或调用传输前被否决均不扣减实际委托次数。
    check(exits.length > 0, 'NO_EXIT_QUOTE');
    evidence['exit' + seq] = { current: p.current, books: Object.fromEntries(read), orders: exits };
    trace.mark('decision', seq);
    const g = await submit(s, 'exit', exits, () => {
      unchanged(exits.map(o => o.dex));
      for (const o of exits) {
        const d = o.dex, now = Date.now();
        check(now - p.current[d].time <= 3000 && !p.unsafe[d], 'EXIT_POSITION_CHANGED');
        if (anchored.has(d)) check(safeAge(p.anchors[d]!.time, 90_000), 'STALE_ANCHOR');
        else {
          const quote = read.get(d)!.data;
          check(safeAge(quote.at, 2000) && now - quote.time <= 2000 && quote.time <= now + 250, 'STALE_BOOK');
        }
      }
    });
    if (!full(g)) await cancel(s, g);
  }
  async function recover(s: Intent): Promise<LiveResult> {
    let reason = 'RECONCILE_LIMIT';
    // 意图可早于发送，绝不重发。先撤本轮余单，再为下一组查证和终态复查留足额度。
    const deadline = Math.min(started + (run.oneX ? 150_000 : 105_000), performance.now() + 92_000);
    for (let turn = 0; turn < 12 && performance.now() < deadline; turn++) {
      try {
        for (const g of s.groups.slice()) {
          if (g.kind === 'cancel' || g.notSent || full(g)) continue;
          const sent = s.groups.filter(c => c.canceledSeq === g.seq);
          if (!sent.length || !sent.at(-1)?.ack) await cancel(s, g);
        }
        const wait = t.budget?.waitFor(165) ?? 0;
        if (wait) {
          check(performance.now() + wait + 5000 < deadline, 'LOW_IP_BUDGET');
          await delay(wait);
          check(!t.budget?.waitFor(165), 'LOW_IP_BUDGET');
        }
        const previous = JSON.stringify([s.conflicts, s.observed, s.halt]);
        const p = await inspect(s, t, user, trace);
        proof = p;
        trace.mark('matched', s.groups.length);
        evidence.reconciliation = p.evidence;
        if (p.pnl - p.fee <= lossLimit || p.overCap) s.halt = true;
        if (previous !== JSON.stringify([s.conflicts, s.observed, s.halt])) {
          try { ledger.save(s, false); } catch { trace.incomplete = true; trace.once('evidenceError', s.groups.length); }
        }
        recordEvidence();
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
          recordEvidence();
          const status = p.entryFills === 0 ? 'NO_FILL' : p.allEntriesFull ? 'FLAT' : 'PARTIAL_FLAT';
          const note = p.overCap ? 'PRICE_IMPROVED_OVER_CAP' : !p.accounting ? 'PNL_MISMATCH' :
            s.halt ? 'LOSS_STOP' : paid === undefined ? 'FUNDING_UNKNOWN' :
            trace.incomplete ? 'PARTIAL_TRACE' : p.pushes < p.fills ? 'PUSH_MISSING' :
            s.groups.some(g => !g.notSent && !g.ack) ? 'ACK_MISSING' : 'VERIFIED';
          return result(status, note);
        }
        if (p.toReduce.some(d => s.attempts[d] < 3)) {
          await reduce(s, p);
          continue;
        }
        if (p.toReduce.length) {
          reason = 'EXIT_LIMIT';
          if (!dexes.some(d => s.attempts[d] < 3 && (p.unsafe[d] || p.net[d] !== 0n || !p.allTerminal))) break;
        } else reason = p.inconsistentPush ? 'PUSH_CONFLICT' : !p.allTerminal ? 'MISSING_ORDER_STATUS' : 'UNRESOLVED_ORDER';
      } catch (e) {
        reason = codeOf(e);
        if (['AGENT_EXPIRING','SOURCE_REVOKED','CLOCK_CHANGED','STATE_CONFLICT','NO_MORE_WRITES','LOW_IP_BUDGET'].includes(reason)) break;
      }
      await delay(Math.min(1500, 200 * (turn + 1)));
    }
    trace.mark('review');
    recordEvidence();
    return result('ATTENTION', reason);
  }
  try {
    consumed = ledger.taken();
    state = ledger.read();
    if (state?.done) return result('LOCKED', 'ALREADY_FINISHED');
    check(!!state || !ledger.setupTaken(), 'SETUP_LOCKED');
    const agent = addressOf(key).toLowerCase();
    const identity = digest(user + '/' + agent);
    check(!state || state.identity === identity, 'ACCOUNT_CHANGED');
    const prior = run.prepared;
    if (prior) check(prior.user === user && prior.agent === agent && safeAge(prior.checkedAt, 65_000)
      && prior.validUntil > Date.now() + 105_000, 'INVALID_PREFLIGHT');
    const [meta, expiry] = prior ? [prior.meta, prior.validUntil] :
      await Promise.all([markets(t.info), agentExpiry(t.info, user, agent, Date.now)]);
    validUntil = expiry;
    if (!state && run.oneX) {
      setupNonce = await setOneX({ identity, user, key, settings: run.oneX, meta, t, trace, ledger, guard, requireClock, delay });
    }
    if (!state) state = await enter(identity, meta);
    else check(sameMarkets(meta, state.markets), 'MARKETS_CHANGED');
    return await recover(state);
  } catch (e) {
    try { consumed = consumed || ledger.taken(); } catch { consumed = true; }
    trace.mark('review');
    recordEvidence();
    // consumed 只代表开仓意图。一次性导入或配置不明同样停止，不能按未开仓自动重跑。
    let stopped = consumed || !!run.oneX;
    try { stopped ||= ledger.setupTaken(); } catch { stopped = true; }
    return result(stopped ? 'ATTENTION' : 'BLOCKED', codeOf(e));
  }
}
