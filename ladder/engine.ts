import { randomBytes } from 'node:crypto';
import { both, check, coin, decimal, dexes, list, parallel, record, Trace, type Group } from '../live/common.ts';
import { books, freshPair, type Transport, type Sample } from '../live/network.ts';
import { inspect, receipts, type Proof } from '../live/reconcile.ts';
import { formatUnits, parseUnits, planExit, type Dex, type Market, type Pair, type Planned } from '../live/sizing.ts';
import { availability, markets, positions, quiet, sameMarkets } from '../live/venue.ts';
import type { BandRow } from '../src/reference-replay.ts';
import { accountTotals, amounts, cash, settle, type Totals } from './accounting.ts';
import { coversFees, decide, eligible, levels, prepare, type Signal } from './strategy.ts';
import type { State } from './store.ts';

export interface Driver {
  user: string;
  venue: Transport & { snapshot: (d: 'io' | 'xyz') => Promise<Sample> };
  verify: () => Promise<number>;
  guard: () => void;
  sign: (g: Group) => object;
  save: (s: State) => void;
  pause: () => boolean;
  valid: (row: BandRow) => boolean;
}
const stopLine = -parseUnits('1');
export function engine(s: State, api: Driver) {
  const { venue: t, user } = api;
  let totals: Totals | null = null, proof: Proof | undefined, checked = 0, inspected = 0;
  let busy = false, lastFrame = 0, expiry = 0, pending = !!s.cycle, failures = 0;
  let reason = 'checking', paused = false, external = false, snapshotAt = 0;
  const counts = { reached: 0, cost: 0, moved: 0, submitted: 0 };
  function uncertain(g: Group) {
    return !g.ack || g.ack.length !== g.orders.length || g.ack.some(a => a.state === 'unknown' || a.state === 'resting');
  }
  if (s.cycle?.intent.groups.some(uncertain) && !s.stop) { s.stop = 'uncertain'; save(); }
  function save() {
    // 写盘异常不可在内存状态上继续下单。
    try { api.save(s); } catch { throw Error('JOURNAL_FAILED'); }
  }
  async function verify() {
    if (expiry - Date.now() < 120000 || Date.now() - inspected >= 60000) {
      expiry = await api.verify();
      inspected = Date.now();
    }
    check(expiry > Date.now() + 120000, 'AGENT_EXPIRING');
  }
  async function reconcile() {
    checked = 0;
    snapshotAt = 0;
    external = false;
    proof = undefined;
    totals = null;
    const cycle = s.cycle;
    if (!cycle) {
      const flat = await positions(t.info, user, Date.now, true);
      snapshotAt = Math.min(flat.xyz.time, flat.io.time);
      totals = s.total;
    } else {
      const intent = cycle.intent;
      let p: Proof;
      const venue = { ...t, info: async (q: Record<string, unknown>) => {
        const data = await t.info(q);
        if (q.type === 'clearinghouseState') {
          for (const item of list(record(data).assetPositions)) {
            const pos = record(record(item).position);
            if (pos.coin !== coin(q.dex as Dex) && parseUnits(decimal(pos.szi)) !== 0n) external = true;
          }
        }
        if (q.type === 'frontendOpenOrders' && list(data).length) external = true;
        return data;
      } };
      try { p = await inspect(intent, venue, user, new Trace()); }
      finally { save(); }
      snapshotAt = Math.min(p.current.xyz.time, p.current.io.time);
      const last = intent.groups.at(-1)!;
      const items = intent.groups.flatMap(g => g.orders.map((o,i) => ({o, ack:g.ack?.[i]})));
      // 明确拒绝可能没有订单号。按每张单证明缺失的都是零成交拒单，仅在归属已证实且失衡时只减。
      const onlyRejectedMissing = !p.proven && !p.allTerminal && p.net.xyz !== -p.net.io && !p.active.size && !p.inconsistentPush &&
        snapshotAt >= last.nonce && dexes.every(d => !p.unsafe[d] && (p.net[d] === 0n || p.toReduce.includes(d))) &&
        p.evidence.orders.every((o,i) => o.status?.terminal ||
          (!o.status && !o.rows.length && items[i].ack?.state === 'rejected'));
      if (!p.proven) {
        if (onlyRejectedMissing) {
          s.stop = 'partial';
          intent.halt = true;
          pending = true;
          proof = p;
          checked = Date.now();
          save();
          return;
        }
        if (++failures >= 3 && !s.stop) { s.stop = 'uncertain'; save(); }
        reason = 'unknown';
        return;
      }
      failures = 0;
      pending = false;
      if (p.fills && !intent.halt && p.evidence.orders.slice(-last.orders.length).every(o => o.status?.qty === 0n)) {
        // 两边均明确未成交，不改变层级和已锁定阈值。后续若出现矛盾成交，inspect 会阻断归属。
        cycle.lastMiss = intent.groups.pop();
        save();
      }
      const partial = p.evidence.orders.some((o,i) => {
        const item = items[i].o;
        if (cycle.lastMiss?.orders.some(x => x.cloid === item.cloid)) return false;
        return o.status?.qty !== parseUnits(item.size) ||
          (!item.reduceOnly && o.rows.reduce((v,f) => v + parseUnits(f.sz)*parseUnits(f.px), 0n) > 12n * 10n**16n);
      });
      if (p.fills && (partial || p.overCap || p.net.xyz !== -p.net.io)) {
        s.stop = 'partial';
        intent.halt = true;
        save();
      }
      proof = p;
      const funding = await settle(t.info, user, p, Date.now()).catch(() => null);
      if (funding !== null && (!p.flat || p.accounting)) {
        totals = accountTotals(s.total, p, funding);
        if (cash(totals) <= stopLine) s.stop ??= 'loss';
        if (p.flat) {
          if (p.fills) s.cycles++;
          s.total = totals;
          s.cycle = null;
        }
      }
      save();
    }
    checked = Date.now();
    reason = external ? 'external' : totals ? 'ready' : 'settlement';
  }
  async function send(orders: Planned[], quotes: Sample[], m: Pair<Market>, signal: Signal | null, row: BandRow) {
    const opening = signal?.kind === 'open';
    const nonce = Date.now();
    const g: Group = { seq: (s.cycle?.intent.groups.length ?? 0) + 1, kind: opening ? 'entry' : 'exit',
      nonce, expiresAfter: nonce + 3000, orders: orders.map(o => ({ ...o, cloid: '0x' + randomBytes(16).toString('hex') })) };
    check(nonce > s.nonce && (opening ? !s.stop && totals && cash(totals) > stopLine : !!s.cycle), 'BLOCKED');
    const payload = api.sign(g);
    function fresh() {
      const now = Date.now();
      return now >= nonce && now - nonce < 1000 && now - checked < 3000 && expiry > now + 60000 &&
        now - snapshotAt < 3000 && snapshotAt <= now + 500 && quotes.length === orders.length &&
        quotes.every(({data:q}) => q.time > now - 2000 && q.time <= now + 250 && q.at > now - 2000 && q.at <= now) &&
        (!signal || (eligible(row, now) && api.valid(row))) && (!opening || (!external && !api.pause()));
    }
    api.guard();
    if (!fresh()) { if (opening) counts.moved++; reason = 'stale'; return; }
    const before = structuredClone(s);
    if (!s.cycle) {
      check(signal && opening, 'NO_CYCLE');
      s.cycle = { bands: signal.bands, side: signal.side, rescues: 0, intent: {
        version: 1, identity: s.identity, markets: m, at: nonce, cap: '36', estimatedLoss: '0',
        groups: [], attempts: both(() => 0), halt: false, done: false,
        observed: both(() => ({})), conflicts: both(() => false),
      } };
    }
    s.cycle.intent.groups.push(g);
    if (!signal) s.cycle.rescues++;
    s.nonce = nonce;
    s.action = signal?.kind ?? 'reduce';
    save();
    if (!fresh()) {
      Object.assign(s, before);
      save();
      if (opening) counts.moved++;
      reason = 'stale';
      return;
    }
    pending = true;
    checked = 0;
    proof = undefined;
    totals = null;
    reason = 'checking';
    if (opening) counts.submitted++;
    try { g.ack = receipts(await t.exchange(payload, g.seq), g); }
    catch { s.stop ??= 'uncertain'; }
    if (uncertain(g)) s.stop ??= 'uncertain';
    save();
    await reconcile();
  }
  async function act(row: BandRow, signal: Signal | null) {
    const c = s.cycle;
    const opening = signal?.kind === 'open';
    const [m, funds] = await Promise.all([markets(t.info), opening ? availability(t.info, user) : null,
      !c ? quiet(t.info, user, Date.now() - 5000) : null]);
    if (c) check(sameMarkets(c.intent.markets, m), 'MARKETS_CHANGED');
    await reconcile();
    if (!checked || c !== s.cycle || (opening && (external || !totals || paused || s.stop))) return;
    if (c?.intent.halt && signal) return;
    if (!signal) {
      check(c?.intent.halt && proof && !proof.flat && c.rescues < 3, 'BLOCKED');
      const quotes = await Promise.all(proof.toReduce.map(d => t.snapshot(d)));
      const orders = proof.toReduce.map((d,i) => planExit(d, m[d], quotes[i].data, Date.now(), formatUnits(proof!.net[d]), c.rescues));
      check(orders.length, 'NO_POSITION');
      await send(orders, quotes, m, null, row);
    } else {
      const pair = await parallel(d => t.snapshot(d));
      const now = Date.now();
      check(freshPair(pair, now, 1050) && eligible(row, now) && api.valid(row), 'STALE_BOOK');
      const orders = prepare(signal, c, books(pair), m, now, funds, totals ? cash(totals) : 0n);
      await send(orders, [pair.xyz,pair.io], m, signal, row);
    }
  }
  async function step(row: BandRow) {
    if (busy) return;
    busy = true;
    let entry = false;
    const submittedBefore = counts.submitted;
    try {
      paused = api.pause();
      const now = Date.now();
      check(now >= s.nonce && now >= checked && now >= inspected, 'CLOCK');
      if (t.budget?.waitFor(180)) { reason = 'quota'; return; }
      await verify();
      if (!checked || now - checked >= 20000) {
        const before = s.cycle;
        api.guard();
        await reconcile();
        if (!checked || before !== s.cycle) return;
      }
      if (s.cycle?.intent.halt) {
        if (proof && !proof.flat && s.cycle.rescues < 3) await act(row, null);
        return;
      }
      if (pending || proof?.flat && s.cycle || !row.observedAt || row.observedAt <= lastFrame ||
        row.sourceAt! <= s.nonce || !api.valid(row)) return;
      lastFrame = row.observedAt;
      const signal = decide(row, s.cycle, Date.now(), !external && !paused && !s.stop && !!totals);
      if (!eligible(row, Date.now())) reason = 'stale';
      else if (totals) reason = external ? 'external' : !s.cycle && !row.bands
        ? row.samples >= 30 && row.since && row.observedAt - row.since >= 300000 ? 'noband' : 'warming' : 'ready';
      if (!signal || (!s.cycle && Date.now() - s.nonce < 6000)) return;
      if (signal.kind === 'open') {
        entry = true;
        counts.reached++;
        if (row.top && !coversFees(row.top[signal.side], signal.bands.close[0])) {
          counts.cost++;
          reason = 'cost';
          return;
        }
      }
      if (t.budget?.waitFor(400)) { reason = 'quota'; return; }
      await act(row, signal);
    } catch (err) {
      const code = err instanceof Error ? err.message : '';
      if (code === 'JOURNAL_FAILED') throw err;
      if (code === 'CASH_COST') { counts.cost++; reason = 'cost'; }
      else if (['STALE_BOOK','MOVED','INSUFFICIENT_DEPTH','BOOK_SKEW','UNMARKETABLE_LIMIT'].includes(code)) {
        if (entry && counts.submitted === submittedBefore) counts.moved++;
        reason = 'stale';
      }
      else if (['INSUFFICIENT_CAPACITY','NOTIONAL_TOO_SMALL','LOSS_LIMIT','LOW_REQUEST_BUDGET'].includes(code)) reason = 'limit';
      else { reason = 'blocked'; checked = 0; totals = null; }
    } finally { busy = false; }
  }
  function view(row: BandRow) {
    const at = Date.now(), c = s.cycle;
    const known = !pending && checked > 0 && at >= checked && at - checked <= 45000;
    const state = reason === 'blocked' || reason === 'unknown' || external || c?.intent.halt ? 'attention'
      : !known ? 'checking' : s.stop || paused ? 'halted' : c ? 'holding'
      : reason === 'ready' && eligible(row, at) && row.bands ? 'watching' : 'waiting';
    return { schema: 1, at, symbol: 'NVDA', state, reason: s.stop ?? (paused ? 'paused' : reason),
      rolling: { policy: 'percentile-v1', samples: row.samples, sourceAt: row.sourceAt, book: row.book ?? null,
        sellXyz: row.sellXyz, buyXyz: row.buyXyz, since: row.since ?? null,
        peakSell: row.peakSell ?? null, peakBuy: row.peakBuy ?? null, ...counts },
      checkedAt: checked || null, cycles: s.cycles, side: c?.side ?? null, bands: c?.bands ?? row.bands,
      layers: known && !c?.intent.halt ? c ? levels(c).layers : 0 : null,
      xyzQty: known ? c ? Number(proof!.net.xyz) / 1e8 : 0 : null,
      ioQty: known ? c ? Number(proof!.net.io) / 1e8 : 0 : null,
      lastAction: s.action, lastAt: s.nonce || null, ...amounts(known ? totals : null) };
  }
  return { step, view };
}
