import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { connect as tcpConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { account, Trace, type Group } from '../live/common.ts';
import { requestBudget } from '../live/network.ts';
import { inspect, type Proof } from '../live/reconcile.ts';
import { addressOf, signedOrders } from '../live/sign.ts';
import { formatUnits, parseUnits, topLimit, type Dex } from '../live/sizing.ts';
import { agentExpiry, pairContext } from '../live/venue.ts';
import { publicExecution } from '../src/reference-capture.ts';
import {
  CARRY_ALGO_VERSION, carryV2DynamicLimitBps, rollingBands,
} from '../src/reference-replay.ts';
import type { CarryV2Config, LiveBookTick, PairContext } from '../src/reference-types.ts';
import { amounts, matchesRecordedFunding, matchesTruncatedEntryPnl, settle, settleDetailed } from '../ladder/accounting.ts';
import { classifyExchangeErrors, classifyExchangeErrorText, engine, LADDER_RUNTIME_VERSION, type Driver } from '../ladder/engine.ts';
import { guard, isOldDexStopped, startManagedStream, statusServer } from '../ladder/run.ts';
import { createSignerSupervisor, startSignerClient } from '../ladder/signer.ts';
import {
  clearUncertain, createExecEventLog, diagnoseStore, digest, journal, periodCash, resetLossEpoch, shortHash,
} from '../ladder/store.ts';
import {
  coversFees, createLadderEstimator, decideCarryV2, IO_LIMIT_BPS, LADDER_CARRY_V2_CONFIG, limitUnits, orderBuyFirst,
  planImbalanceRescue, prepare, reconcileLayersToHedgedQty, XYZ_LIMIT_BPS,
} from '../ladder/strategy.ts';
import { ladderPackage } from '../tools/ladder-package.ts';
import { simulator } from './helpers/live-sim.ts';

// 模块加载时唯一一次捕获真实系统时钟，避免 simulator(t)/setup(t) 交错或重复调用时 t.after FIFO 顺序泄漏虚拟时钟。
const REAL_DATE_NOW = Date.now;

test('三档按同品种过去的样本估计，当前尖峰、重发、断线及已撤回的深度不参与', () => {
  const bank = rollingBands(['NVDA', 'MU']);
  const row = (t: number, x = 100) => ({
    kind: 'sample', symbol: 'xyz:NVDA|entropy:NVDA', observedAt: t, t, receivedAt: t, ratio: 1,
    aAt: t - 200, aDepthAt: t - 200, bAt: t - 100, bDepthAt: t - 100,
    aBid0: x, aBid1k: x, aAsk0: x + 0.01, aAsk1k: x + 0.01, bBid0: 99.99, bBid1k: 99.99, bAsk0: 100, bAsk1k: 100,
  });
  for (let i = 1; i <= 30; i++) {
    const v = row(10000 * i, i <= 24 ? 100.0252 : i <= 28 ? 100.0293 : 100.0316);
    bank.record(v); bank.record(v);
  }
  assert.equal(bank.view(300000).pairs[0].bands, null);
  bank.record(row(310000, 101));
  const current = bank.view(310000).pairs[0];
  assert.equal(current.samples, 30);
  assert.deepEqual(current.bands, { open: [2.52, 2.93, 3.16], close: [0.63, 1.26, 1.89] });
  assert.ok(current.peakSell! < 3.17 && current.peakBuy! < 0 && bank.valid(current));
  assert.ok(current.sellXyz! > 99);
  assert.equal(bank.view(310000).pairs[1].samples, 0);
  bank.record({ ...row(320000), aAt: 310000 });
  assert.equal(bank.view(320000).pairs[0].observedAt, 310000);
  bank.record({ kind: 'gap', symbol: 'xyz:MU|entropy:MU', reason: 'l2_transport' });
  assert.ok(bank.valid(current));
  bank.record({ kind: 'gap', symbol: row(1).symbol, reason: 'l2_transport' });
  assert.equal(bank.valid(current), false);
  assert.equal(bank.view(320000).pairs[0].sourceAt, null);
  bank.record(row(321000, 100.04));
  const fresh = bank.view(321000).pairs[0];
  assert.equal(fresh.samples, 31);
  assert.ok(bank.valid(fresh) && !bank.valid(current));
  bank.record({ kind: 'gap', symbol: row(1).symbol, reason: 'depth' });
  assert.equal(bank.valid(fresh), false);
  bank.record({ kind: 'gap', symbol: row(1).symbol, reason: 'l2_conflict' });
  assert.ok(!bank.valid(current));
  assert.equal(bank.view(320000).pairs[0].bands, null);
  bank.record(row(330000));
  bank.record({ kind: 'disconnect' });
  assert.equal(bank.view(330000).pairs[0].observedAt, null);
  for (let j = 1; j <= 31; j++) bank.record(row(330000 + j * 10000, 100.022));
  assert.deepEqual(bank.view(640000).pairs[0].bands, { open: [2.2], close: [0.55] });
  bank.record(row(701000));
  assert.equal(bank.view(701000).pairs[0].samples, 0);
  for (let j = 1; j <= 31; j++) bank.record(row(701000 + j * 10000));
  assert.equal(bank.view(1011000).pairs[0].bands, null);
  for (let j = 1; j <= 65; j++) bank.record({ ...row(1011000 + j * 60000, 99.96), bookSource: 'l2' });
  const reversed = bank.view(4911000).pairs[0];
  assert.equal(reversed.samples, 60);
  assert.equal(reversed.book, 'l2');
  assert.ok(reversed.peakBuy! > 2 && reversed.peakSell! < 0);
  assert.deepEqual(reversed.bands?.open, [2]);
});

const round2px = (v: number) => Math.round(v * 100) / 100;

function makeBookTick(now: number, basisBp: number, extra: {
  halfSpreadBp?: number;
  aSz?: number;
  bSz?: number;
  ioSlip1kBp?: number;
  aAt?: number;
  bAt?: number;
  context?: PairContext | null;
} = {}): LiveBookTick {
  const base = 120;
  const half = base * ((extra.halfSpreadBp ?? 0.4) / 10_000);
  const aMid = base;
  const bMid = base * (1 + basisBp / 10_000);
  const aBid0 = round2px(aMid - half), aAsk0 = round2px(aMid + half);
  const bBid0 = round2px(bMid - half), bAsk0 = round2px(bMid + half);
  const ioSlip = bMid * ((extra.ioSlip1kBp ?? 0) / 10_000);
  const aAt = extra.aAt ?? now - 30;
  const bAt = extra.bAt ?? now - 30;
  const aSz = extra.aSz ?? 20;
  const bSz = extra.bSz ?? 20;
  return {
    symbol: 'NVDA',
    observedAt: now,
    aAt,
    bAt,
    aReceivedAt: now - 5,
    bReceivedAt: now - 3,
    aBid0,
    aAsk0: Math.max(aAsk0, round2px(aBid0 + 0.01)),
    aBid0Sz: aSz,
    aAsk0Sz: aSz,
    aBid1k: aBid0,
    aAsk1k: Math.max(aAsk0, round2px(aBid0 + 0.01)),
    bBid0,
    bAsk0: Math.max(bAsk0, round2px(bBid0 + 0.01)),
    bBid0Sz: bSz,
    bAsk0Sz: bSz,
    bBid1k: round2px(bBid0 - ioSlip),
    bAsk1k: round2px(Math.max(bAsk0, round2px(bBid0 + 0.01)) + ioSlip),
    book: 'l2',
    context: extra.context ?? null,
  };
}

function setup(t: TestContext, opts: { config?: Partial<CarryV2Config>; startTime?: number } = {}) {
  // 固定在一个整点后 15 分钟（minsToSettle = 45 min，常规非结算窗），除非用例显式调整。
  let now = opts.startTime ?? (1_800_000_000_000 + 15 * 60_000);
  Date.now = () => now;
  t.after(() => { Date.now = REAL_DATE_NOW; });
  const sim = simulator(t, { realClock: true }), { key, transport } = sim.args();
  const log = journal(sim.dir, 'synthetic');
  log.init();
  t.after(() => log.close());
  const flags = {
    paused: false,
    stopped: true,
    stale: false,
    valid: true,
    rejectError: null as string | null,
    isolatedLeg: null as null | { dex: Dex; liqPx: string; posVal: string },
  };
  let lastTick: LiveBookTick | null = null;
  sim.state.fillPx = (d, buy, limitPx) => {
    if (!lastTick) return limitPx;
    const bbo = d === 'xyz' ? (buy ? lastTick.aAsk0 : lastTick.aBid0) : (buy ? lastTick.bAsk0 : lastTick.bBid0);
    const lim = Number(limitPx);
    return String(buy ? Math.min(bbo, lim) : Math.max(bbo, lim));
  };
  const api: Driver = {
    user: sim.user,
    symbol: 'NVDA',
    config: opts.config,
    verify: async () => now + 1e7,
    pause: () => flags.paused,
    valid: () => flags.valid,
    guard() { if (!flags.stopped) throw Error('OLD_WRITER'); },
    sign: g => signedOrders(g.orders, g.nonce, g.expiresAfter, key),
    save: log.save,
    appendWal: log.appendWal,
    syncWalAsync: log.syncWalAsync,
    preopenWal: log.preopenWal,
    venue: {
      ...transport,
      feed: { pushes: [], ready: () => false, polluted: () => false, book: () => undefined },
      info: async q => {
        const out = await transport.info(q);
        if (q.type === 'clearinghouseState' && flags.isolatedLeg && q.dex === flags.isolatedLeg.dex) {
          const rec = out as { time: number; assetPositions: Array<{ position: Record<string, unknown> }> };
          for (const item of rec.assetPositions) {
            item.position.liquidationPx = flags.isolatedLeg.liqPx;
            item.position.positionValue = flags.isolatedLeg.posVal;
            item.position.leverage = { type: 'isolated', value: 1 };
          }
          return rec;
        }
        if (q.type !== 'userFillsByTime') return out;
        return (out as { time: number }[]).filter(f => f.time >= Number(q.startTime));
      },
      async exchange(payload, seq) {
        if (log.read().cycle?.intent.groups.at(-1)?.nonce !== now) throw Error('missing intent');
        if (flags.rejectError) {
          const batch = payload as { action: { orders: Array<{ a: number; b: boolean; p: string; s: string; c: string; r: boolean }> } };
          sim.calls.push(payload as never);
          const statuses = batch.action.orders.map(o => {
            const d: Dex = o.a === 130001 ? 'xyz' : 'io';
            const oid = sim.statuses.size + 101;
            sim.statuses.set(o.c, {
              order: { cloid: o.c, oid, coin: d + ':NVDA', timestamp: now, side: o.b ? 'B' : 'A', origSz: o.s, sz: o.s, limitPx: o.p, reduceOnly: o.r },
              status: flags.rejectError === 'oracleRejected' ? 'oracleRejected' : 'iocCancelRejected',
              statusTimestamp: now,
            });
            return { error: flags.rejectError };
          });
          return { status: 'ok', response: { type: 'order', data: { statuses } } };
        }
        return transport.exchange(payload, seq);
      },
      async snapshot(d: Dex) {
        const ref = lastTick ?? makeBookTick(now, 0);
        const bid = d === 'xyz' ? String(ref.aBid0) : String(ref.bBid0);
        const ask = d === 'xyz' ? String(ref.aAsk0) : String(ref.bAsk0);
        return {
          stamp: { at: now, us: 1 },
          data: { time: now - (flags.stale ? 2500 : 30), at: now, bid, ask, bidSize: '20', askSize: '20' },
        };
      },
    },
  };
  const wrapInstance = (inst: ReturnType<typeof engine>) => ({
    ...inst,
    step: (tk: LiveBookTick) => { lastTick = tk; return inst.step(tk); },
  });
  let instance = wrapInstance(engine(log.read(), api));

  async function tick(
    basisBp: number,
    dt = 1500,
    extra?: Parameters<typeof makeBookTick>[2] | (() => Parameters<typeof makeBookTick>[2]),
  ) {
    now += dt;
    const resolvedExtra = typeof extra === 'function' ? extra() : extra;
    const tk = makeBookTick(now, basisBp, resolvedExtra);
    if (flags.stale) tk.aAt = now - 2500;
    lastTick = tk;
    await instance.step(tk);
    return instance.view();
  }

  async function open(
    basisBp: number,
    dt = 2500,
    extra?: Parameters<typeof makeBookTick>[2] | (() => Parameters<typeof makeBookTick>[2]),
  ) {
    await tick(basisBp, dt, extra);
    return tick(basisBp, 600, extra);
  }

  async function warm(steps = 32, dt = 10_000, context?: PairContext | null, basisBp = 0) {
    let view = instance.view();
    for (let i = 0; i < steps; i++) {
      view = await tick(basisBp, dt, { context });
    }
    return view;
  }

  return {
    sim, tick, open, warm, log, api, flags,
    now: () => now,
    setNow: (tMs: number) => { now = tMs; },
    delay: (ms: number) => { now += ms; },
    instance: () => instance,
    restart: () => { instance = wrapInstance(engine(log.read(), api)); return instance; },
  };
}

function seedSplitClose(t: TestContext, long = false) {
  const hour = 1_800_000_000_000;
  const ctx = setup(t, { startTime: hour + 8 * 3_600_000 });
  const groups: Group[] = [];
  for (const exit of [false, true]) {
    const nonce = hour + (exit ? 120_000 : -60_000);
    const group: Group = { seq: groups.length + 1, kind: exit ? 'exit' : 'entry', nonce,
      expiresAfter: nonce + 3000, orders: [], ack: [] };
    for (const dex of ['xyz', 'io'] as const) {
      const xyz = dex === 'xyz';
      const buy = (xyz === long) !== exit;
      const side = buy ? 'B' : 'A';
      const oid = 101 + ctx.sim.statuses.size, cloid = '0x' + String(oid).padStart(32, '0');
      const price = buy ? '101' : '100';
      const size = '0.093';
      group.orders.push({ dex, asset: xyz ? 130001 : 120001, cloid, buy, reduceOnly: exit, size, price });
      group.ack!.push({ state: 'fill', size, oid });
      const coin = dex + ':NVDA';
      ctx.sim.statuses.set(cloid, {
        order: { cloid, oid, coin, timestamp: nonce, side, origSz: size, sz: '0', limitPx: price, reduceOnly: exit },
        status: 'filled', statusTimestamp: nonce + 100,
      });
      const fill = { coin, oid, time: nonce + 50, side, fee: '0.001', closedPnl: '0' } as const;
      if (xyz && !exit) {
        // 同一毫秒逆序。成交均价 100.928817...，按三位小数计算的平仓回报相差 76 微美元。
        ctx.sim.fills.push(
          { ...fill, tid: oid * 10 + 1, px: '100.92', sz: '0.011', startPosition: long ? '0.082' : '-0.082' },
          { ...fill, tid: oid * 10, px: '100.93', sz: '0.082', startPosition: '0' },
        );
      } else {
        ctx.sim.fills.push({ ...fill, tid: oid * 10, px: xyz ? '100.67' : '100', sz: size,
          startPosition: exit ? (buy ? '-' : '') + size : '0',
          closedPnl: xyz ? (long ? '-' : '') + '0.023994' : '0' });
      }
    }
    groups.push(group);
  }
  const state = ctx.log.read();
  state.cycles = 2;
  state.nonce = groups[1].nonce;
  state.action = 'close';
  state.cycle = {
    side: long ? 'buyXyz' : 'sellXyz', bands: { open: [3], close: [4] }, rescues: 0,
    intent: {
      version: 1, identity: state.identity, at: groups[0].nonce, cap: '36', estimatedLoss: '0', groups,
      markets: { xyz: { asset: 130001, szDecimals: 3 }, io: { asset: 120001, szDecimals: 3 } },
      attempts: { xyz: 0, io: 0 }, halt: false, done: false, observed: { xyz: {}, io: {} },
      conflicts: { xyz: false, io: false },
    },
  };
  ctx.log.save(state);
  const funding = [
    { time: hour, delta: { type: 'funding', coin: 'xyz:NVDA', szi: long ? '0.093' : '-0.093', usdc: '0.0001' } },
    { time: hour, delta: { type: 'funding', coin: 'io:NVDA', szi: long ? '-0.093' : '0.093', usdc: '-0.0003' } },
  ];
  const info = ctx.api.venue.info;
  ctx.api.venue.info = async q => q.type === 'userFunding' ? funding : info(q);
  const logs: string[] = [];
  ctx.api.log = line => logs.push(line);
  return { ctx, funding, logs, intent: state.cycle.intent };
}

test('r24 分笔均价按腿截位能精确解释差额，仍按逐笔现金流核账，重启不重记', async t => {
  const { ctx, intent, logs } = seedSplitClose(t);
  const proof = await inspect(intent, ctx.api.venue, ctx.sim.user, new Trace());
  assert.ok(proof.proven && proof.flat && !proof.accounting);
  assert.equal(proof.pnl, parseUnits('0.02407'));
  assert.equal(matchesTruncatedEntryPnl(proof, intent.markets), true);
  for (const digits of [-1, 2, 4, 7, 3.5]) {
    assert.equal(matchesTruncatedEntryPnl(proof, { ...intent.markets, xyz: { asset: 130001, szDecimals: digits } }), false);
  }
  assert.equal(matchesTruncatedEntryPnl({ ...proof, proven: false }, intent.markets), false);
  assert.equal(matchesTruncatedEntryPnl({ ...proof, flat: false }, intent.markets), false);
  const app = ctx.restart();
  await app.housekeep();
  assert.equal(app.view().cycles, 3);
  assert.equal(app.view().side, null);
  assert.equal(app.view().cashUsdc, 0.01887);
  assert.deepEqual(ctx.log.read().total, { gross: '0.02407', fee: '0.005', funding: '-0.0002', positiveIo: '0.002' });
  assert.ok(logs.some(line => line.includes('ENTRY_PRECISION_VERIFIED')));
  const again = ctx.restart();
  await again.housekeep();
  assert.equal(again.view().cycles, 3);
  assert.equal(again.view().cashUsdc, 0.01887);
  assert.equal(ctx.sim.calls.length, 0);
});

test('r24 分层减仓后加仓只对剩余数量加权，每笔平仓独立复核', async t => {
  const { ctx, intent } = seedSplitClose(t);
  const proof = await inspect(intent, ctx.api.venue, ctx.sim.user, new Trace());
  const [entry, exit] = proof.evidence.orders.filter(o => o.dex === 'xyz');
  // 原均价 100.928817...，还剩 0.043 时加 0.05 @ 100.90，新均价约 100.91332。
  const reduce = { ...exit, rows: [{ ...exit.rows[0], sz: '0.05', px: '100.9', closedPnl: '0.0014' }] };
  const add = { ...entry, rows: [{ ...entry.rows[0], sz: '0.05', px: '100.9', startPosition: '-0.043' }] };
  const final = { ...exit, rows: [
    { ...exit.rows[0], sz: '0.04', px: '100.9', closedPnl: '0.00052' },
    { ...exit.rows[0], sz: '0.053', px: '100.91', closedPnl: '0.000159', startPosition: '-0.053' },
  ] };
  proof.evidence.orders.splice(proof.evidence.orders.indexOf(exit), 1, reduce, add, final);
  assert.equal(matchesTruncatedEntryPnl(proof, intent.markets), true);
  final.rows[0].closedPnl = '0.000521';
  final.rows[1].closedPnl = '0.000158';
  assert.equal(matchesTruncatedEntryPnl(proof, intent.markets), false);
});

test('r24 反向持仓跨整点缺费时冻结，补齐后只结清一次并执行现金停开线', async t => {
  const { ctx, funding, logs } = seedSplitClose(t, true);
  const state = ctx.log.read();
  state.total.gross = '-0.99';
  ctx.log.save(state);
  const missing = funding.pop()!;
  const app = ctx.restart();
  await app.housekeep();
  assert.equal(app.view().reason, 'settlement');
  assert.equal(app.view().cashUsdc, null);
  assert.ok(logs.some(line => line.includes('cause=FUNDING_PENDING')));
  assert.equal(ctx.log.read().cycles, 2);
  funding.push(missing);
  ctx.delay(9000);
  await app.housekeep();
  assert.equal(ctx.log.read().stop, 'loss');
  assert.equal(app.view().cashUsdc, -1.01927);
  assert.equal(app.view().cycles, 3);
  assert.equal(ctx.sim.calls.length, 0);
});

test('r24 不能用截位放过微小错账、开仓非零损益或两腿相抵的错误', async t => {
  const { ctx, logs } = seedSplitClose(t);
  const rows = ctx.sim.fills;
  rows[3].closedPnl = '0.023995';
  rows[4].closedPnl = '-0.000001';
  const app = ctx.restart();
  await app.housekeep();
  assert.equal(app.view().reason, 'settlement');
  assert.equal(app.view().cashUsdc, null);
  assert.ok(logs.some(line => line.includes('cause=PNL_MISMATCH')));
  assert.equal(ctx.log.read().cycles, 2);
  rows[3].closedPnl = '0.023994';
  rows[4].closedPnl = '0';
  rows[0].closedPnl = '0.000001';
  const copy = ctx.log.read().cycle!.intent;
  copy.observed = { xyz: {}, io: {} };
  const proof = await inspect(copy, ctx.api.venue, ctx.sim.user, new Trace());
  assert.ok(proof.proven && proof.flat);
  assert.equal(matchesTruncatedEntryPnl(proof, copy.markets), false);
  ctx.delay(9000);
  await app.housekeep();
  assert.equal(ctx.log.read().stop, 'uncertain', '见证过的成交被改写，必须锁定');
  assert.equal(ctx.sim.calls.length, 0);
});

test('r24 重查已记整点只允许追加新时段，超过 256 个整点仍核对完整累计额', () => {
  const hours = Array.from({ length: 258 }, (_, i) => (i + 1) * 3_600_000);
  const byHour = new Map(hours.map(h => [h, { fundingUnits: -1n, hourPosQty: 1n }]));
  const paid = { total: -258n, byHour };
  assert.equal(matchesRecordedFunding(paid, hours.slice(1, 257), -257n), true);
  assert.equal(matchesRecordedFunding(paid, hours.slice(1, 257), -256n), false);
  assert.equal(matchesRecordedFunding(paid, hours.slice(0, 2), -2n), true);
  assert.equal(matchesRecordedFunding(paid, [hours[1]], -1n), false);
  assert.equal(matchesRecordedFunding(paid, [hours[0], hours[0]], -2n), false);
  byHour.delete(hours[0]);
  assert.equal(matchesRecordedFunding(paid, hours.slice(1, 257), -257n), false);
});

test('r24 既有资金费净额被改写时，冻结预览与常规结清都不得接受', async t => {
  const { ctx, funding, logs } = seedSplitClose(t);
  const state = ctx.log.read();
  state.appliedFundingHours = [funding[0].time];
  state.cycleFundingUnits = '-0.0002';
  ctx.log.save(state);
  funding[0].delta.usdc = '1.0001';
  for (const frozen of [true, false]) {
    ctx.api.upgrading = () => frozen;
    const app = ctx.restart();
    await app.housekeep();
    assert.equal(app.view().cashUsdc, null);
    assert.equal(ctx.log.read().cycles, 2);
    assert.equal(ctx.log.read().cycleFundingUnits, '-0.0002');
    assert.equal(app.view().state, frozen ? 'attention' : 'holding');
  }
  assert.ok(logs.some(line => line.includes('cause=FUNDING_CONFLICT')));
  funding[0].delta.usdc = '0.0001';
  ctx.delay(9000);
  await ctx.instance().housekeep();
  assert.equal(ctx.instance().view().cashUsdc, 0.01887);
  assert.equal(ctx.log.read().cycles, 3);
});

test('r24 资金费返回时已有新挂单，不使用查询前的空仓结果结清', async t => {
  const { ctx, logs } = seedSplitClose(t);
  const info = ctx.api.venue.info;
  ctx.api.venue.info = async q => {
    if (q.type === 'userFunding') ctx.sim.state.open = true;
    return info(q);
  };
  const app = ctx.restart();
  await app.housekeep();
  assert.equal(app.view().cashUsdc, null);
  assert.equal(ctx.log.read().cycles, 2);
  assert.ok(logs.some(line => line.includes('cause=FLAT_RECHECK_FAILED')));
  assert.equal(ctx.sim.calls.length, 0);
});

test('r24 冻结交接重查缓存终态、资金费和逐笔持仓，零写盘，解冻后重新核实', async t => {
  const { ctx, intent, funding } = seedSplitClose(t);
  await inspect(intent, ctx.api.venue, ctx.sim.user, new Trace());
  assert.equal(Object.keys(intent.terminalOrders!).length, 4);
  const state = ctx.log.read();
  state.cycle!.intent = intent;
  ctx.log.save(state);
  const before = readFileSync(join(ctx.sim.dir, 'state.json'));
  assert.match(diagnoseStore(ctx.sim.dir, state.identity).pendingCloseDigest!, /^[a-f0-9]{64}$/);
  let upgrading = true;
  ctx.api.upgrading = () => upgrading;
  ctx.sim.state.unknown = true;
  const blocked = ctx.restart();
  await blocked.housekeep();
  assert.equal(blocked.view().cashUsdc, null, '缓存终态不能放过查不到的订单');
  ctx.sim.state.unknown = false;
  const info = ctx.api.venue.info;
  let calls = 0, statuses = 0;
  ctx.api.venue.info = async q => {
    calls++;
    if (q.type === 'orderStatus') statuses++;
    return info(q);
  };
  const app = ctx.restart();
  await app.housekeep();
  const preview = app.view();
  assert.equal(preview.state, 'halted');
  assert.equal(preview.reason, 'paused');
  assert.equal(preview.cycles, 2);
  assert.equal(preview.side, 'sellXyz');
  assert.equal(preview.cashUsdc, 0.01887);
  assert.deepEqual(publicExecution(preview, ctx.now()), preview);
  const queried = calls;
  assert.equal(statuses, 4);
  for (let i = 0; i < 10; i++) {
    ctx.delay(100);
    await app.step(makeBookTick(ctx.now(), 12));
  }
  await app.housekeep();
  await app.backgroundTick();
  assert.equal(calls, queried, '验证成功后冻结中的行情帧不能反复请求交易所');
  assert.deepEqual(readFileSync(join(ctx.sim.dir, 'state.json')), before);
  upgrading = false;
  const missing = funding.pop()!;
  await app.housekeep();
  assert.equal(statuses, 8, '解除冻结后立即重查 4 笔委托终态');
  assert.equal(app.view().cashUsdc, null);
  assert.equal(ctx.log.read().cycles, 2);
  funding.push(missing);
  ctx.delay(9000);
  await app.housekeep();
  assert.equal(ctx.log.read().cycles, 3);
  assert.equal(app.view().side, null);
  assert.equal(ctx.sim.calls.length, 0);
});

test('carry-v2 因果预热、三档加仓、Buy优先排序、黄金限价带宽、重启恢复、LIFO减仓与publicExecution校验', async t => {
  const { tick, open, warm, sim, restart, log } = setup(t);
  const warmed = await warm();
  assert.equal(warmed.rolling.policy, 'carry-v2');
  assert.equal(warmed.rolling.samples, 32);
  assert.ok(warmed.bands !== null);

  // 未达门槛不发单；单帧信号仅进入确认态（废除 1 帧 fastConfirm），满 2 帧 >=500ms 后逐档开至 3 档并封顶
  assert.equal((await tick(2.0)).layers, 0);
  assert.equal((await tick(18, 2500)).layers, 0);
  const l1 = await tick(18, 600);
  assert.equal(l1.layers, 1);
  assert.equal(l1.side, 'buyXyz');
  assert.ok(l1.rolling.prepMs && l1.rolling.prepMs.last !== null);
  assert.equal((await open(18)).layers, 2);
  assert.equal((await open(18)).layers, 3);
  assert.equal((await open(35)).layers, 3);

  // 重启恢复 3 档持仓与 layersMeta，反向回归逐档 LIFO 平仓并完整核账
  restart();
  assert.equal((await tick(0, 2500)).layers, 2);
  assert.equal((await tick(0, 2500)).layers, 1);
  const close = await tick(0, 2500);
  assert.equal(close.layers, 0);
  assert.equal(close.cycles, 1);
  assert.equal(close.feeUsdc, 0.024);
  assert.equal(close.expectedRebateUsdc, 0.0156);
  assert.equal(close.selfUsdc, 0.0096);
  assert.equal(close.referralUsdc, 0.006);
  assert.equal(close.receivedUsdc, null);
  assert.equal(close.cashUsdc, Number(formatUnits(sim.fills.reduce((v, f) => v + parseUnits(f.closedPnl) - parseUnits(f.fee), 0n))));
  assert.equal(log.read().cycle, null);

  // 严格校验 publicExecution 三代兼容
  assert.deepEqual(publicExecution(close, Date.now()), close);
  const { rolling, ...legacyBase } = close;
  const legacy = { ...legacyBase, bands: { open: [4, 6, 8], close: [1, 2, 3] } };
  assert.deepEqual(publicExecution(legacy, Date.now()), legacy);
  for (const bad of [
    { extra: 'x' }, { submitted: 10 }, { policy: 'x' }, { sourceAt: Date.now() + 1 },
    { fairBasisBp: NaN }, { book: 'x' }, { cost: -1 },
  ]) {
    assert.equal(publicExecution({ ...close, rolling: { ...rolling, ...bad } }, Date.now()), null);
  }
  assert.equal(publicExecution({ ...close, account: sim.user }, Date.now()), null);
  assert.equal(publicExecution(close, Date.now() + 5001), null);

  // 验证全部 6 笔委托：[Buy 腿先, Sell 腿后]、等量反向、IOC、单腿 <= 12 USDC、Fix-02 动态限价基线（11bp）
  assert.equal(sim.orders().length, 6);
  for (const [i, orders] of sim.orders().entries()) {
    assert.equal(orders.length, 2);
    assert.equal(orders[0].b, true, '第 1 腿必须为 Buy');
    assert.equal(orders[1].b, false, '第 2 腿必须为 Sell');
    assert.equal(orders[0].s, orders[1].s);
    assert.ok(orders.every(o => o.r === (i >= 3) && o.t.limit.tif === 'Ioc'));
    if (i < 3) assert.ok(orders.every(o => Number(o.s) * Number(o.p) <= 12));
  }

  // 验证 Fix-02 动态限价基线精度（11bp 向内取整）
  const mkt = { asset: 130001, szDecimals: 3 };
  assert.equal(formatUnits(limitUnits(parseUnits('120.01'), mkt, true, XYZ_LIMIT_BPS)), '120.14');
  assert.equal(formatUnits(limitUnits(parseUnits('120.06'), mkt, false, IO_LIMIT_BPS)), '119.93');
  assert.deepEqual(orderBuyFirst([{ buy: false, id: 'sell' }, { buy: true, id: 'buy' }]).map(x => x.id), ['buy', 'sell']);

  // 下一轮可反向开空 XYZ / 多 IO（且 Buy 腿 IO 排第一！）
  restart();
  await warm();
  const rev = await open(-10, 7000);
  assert.equal(rev.side, 'sellXyz');
  assert.equal(rev.layers, 1);
  const lastBatch = sim.orders().at(-1)!;
  assert.equal(lastBatch[0].a, 120001, 'sellXyz 时 Buy 腿为 IO 且排第一');
  assert.equal(lastBatch[0].b, true);
  assert.equal(lastBatch[1].a, 130001);
  assert.equal(lastBatch[1].b, false);
  assert.equal(sim.changes.length, 0);
});

test('移除旧 4bp 与 30bp 阻塞：中低边际可顺利开仓；双腿深度限流 <= 0.42*min(xyz,io) 且 slip1k > 4.5bp 拒开', async t => {
  const { open, warm, sim, now } = setup(t);
  assert.equal(coversFees(1.0, 0.3), true);
  assert.equal(coversFees(0.5, 0.5), false);
  const mkCtx = (at: () => number): PairContext => ({
    at: at(), aMark: 120, bMark: 120, aOracle: 120, bOracle: 120,
    aFund: 0, bFund: 0.0001, aIsolated: false, bIsolated: false, aGrowth: true, bGrowth: true,
  });
  await warm(32, 10_000, mkCtx(now));

  // io slip1k = 5bp (> 4.5bp) 阻断开仓
  const slipBlocked = await open(8, 2500, () => ({ ioSlip1kBp: 5.0, context: mkCtx(now) }));
  assert.equal(slipBlocked.layers, 0);
  assert.equal(sim.calls.length, 0);

  // io BBO 深度 0.18 股 (~21.6 USDC)，0.42 * 21.6 = 9.07 < 10 USDC -> 深度不足不发单
  const thin = await open(8, 2500, () => ({ bSz: 0.18, context: mkCtx(now) }));
  assert.equal(thin.layers, 0);
  assert.equal(sim.calls.length, 0);

  // 独立干净基线（fair === 0）：中低价差 basis = 4.5bp（execOpen = 3.33bp < 旧 4bp 死门槛）配合充足深度经 2 帧>=500ms 确认后顺利开仓！
  const lowCtx = setup(t);
  await lowCtx.warm(32, 10_000, mkCtx(lowCtx.now));
  const c1 = await lowCtx.tick(4.5, 2500, () => ({ bSz: 0.215, context: mkCtx(lowCtx.now) }));
  assert.equal(c1.layers, 0);
  const opened = await lowCtx.tick(4.5, 600, () => ({ bSz: 0.215, context: mkCtx(lowCtx.now) }));
  assert.equal(opened.layers, 1);
  // bSz=0.215 => ioDepth ≈ 25.8 USD => 0.42 * 25.8 ≈ 10.84 USD（<= 11.2 USD 截断）
  const qty = Number(lowCtx.sim.orders()[0][0].s);
  assert.ok(qty * 120 <= 11.2 && qty * 120 >= 10, `depth-sliced notional ${qty * 120} should be in [10, 11.2]`);
});

test('carry-v3.5 整点保护：T-6m 禁开新仓（高正套息例外）、废除 holding_for_funding、负套息 T-15m 让利提早平仓', async t => {
  const baseHour = 1_800_000_000_000;
  const start = baseHour + 50 * 60_000;
  const { tick, open, now, sim } = setup(t, { startTime: start });
  const mkNeutral = (at: () => number): PairContext => ({
    at: at(), aMark: 120, bMark: 120, aOracle: 120, bOracle: 120,
    aFund: 0, bFund: 0, aIsolated: false, bIsolated: false, aGrowth: true, bGrowth: true,
  });
  const mkPos = (at: () => number): PairContext => ({
    at: at(), aMark: 120, bMark: 120, aOracle: 120, bOracle: 120,
    aFund: -0.0001, bFund: 0.0001, // buyXyz carry = +2.0 bp/h >= 1.0
    aIsolated: false, bIsolated: false, aGrowth: true, bGrowth: true,
  });
  const mkNeg = (at: () => number): PairContext => ({
    at: at(), aMark: 120, bMark: 120, aOracle: 120, bOracle: 120,
    aFund: 0.00015, bFund: 0, // buyXyz carry = -1.5 bp/h
    aIsolated: false, bIsolated: false, aGrowth: true, bGrowth: true,
  });
  // 预热 32 帧 × 10s = 5m20s -> now ≈ :55:20（距整点 ~4.7 分钟 <= 6m！）
  for (let i = 0; i < 32; i++) await tick(0, 10_000, () => ({ context: mkNeutral(now) }));

  // 1) T-4.7m 中性套息被 preHourNoOpenMin=6 禁开
  assert.equal((await open(8, 2500, () => ({ context: mkNeutral(now) }))).layers, 0);
  assert.equal(sim.calls.length, 0);

  // 2) 高正套息（+2bp/h >= 1.0）允许在 T-4.5m 开仓，且回落至目标毛利即直接平仓（不再锁死 holding_for_funding）
  const opened = await open(8, 2500, () => ({ context: mkPos(now) }));
  assert.equal(opened.layers, 1);
  const closedPos = await tick(0, 2500, () => ({ context: mkPos(now) }));
  assert.equal(closedPos.layers, 0);
  assert.equal(closedPos.rolling.holdingForFunding, false);
  assert.deepEqual(publicExecution(closedPos, now()), closedPos);

  // 3) 负套息（-1.5bp/h）在 T-12.7m（6m < minsToSettle <= 15m）触发 1.5bp 让利（tgtGross 从 4.8bp 降至 3.3bp），提前平仓免扣大额负资费
  const negCtx = setup(t, { startTime: baseHour + 42 * 60_000 });
  for (let i = 0; i < 32; i++) await negCtx.tick(0, 10_000, () => ({ context: mkNeutral(negCtx.now) })); // 落于 :47:20 (T-12.7m)
  assert.equal((await negCtx.open(10, 2500, () => ({ context: mkNeutral(negCtx.now) }))).layers, 1);
  // basis=10 开（120.01/120.12），basis=4.5 平（120.00/120.06）-> grossNowBp ≈ +4.17bp：低于常规 4.8bp 但高于负套息让利后 3.3bp
  assert.equal((await negCtx.tick(4.5, 2500, () => ({ context: mkNeutral(negCtx.now) }))).layers, 1);
  const earlyExit = await negCtx.tick(4.5, 2500, () => ({ context: mkNeg(negCtx.now) }));
  assert.equal(earlyExit.layers, 0, '负套息临近整点应凭让利提前平仓');
});

test('r25 普通开仓、加仓、止盈拒绝 1ms 源时差，同源分时收到可交易', async t => {
  const { warm, open, tick, sim, now, instance } = setup(t);
  const lateXyz = () => ({ aAt: now() - 31 });
  const lateIo = () => ({ bAt: now() - 31 });
  await tick(18, 600, lateXyz);
  assert.equal(instance().estimator.snapshot().samples, 0);
  assert.equal(instance().estimator.snapshot().firstAt, null);
  await warm();
  await open(12, 2500, lateIo);
  assert.equal(sim.calls.length, 0);
  assert.equal((await open(12)).layers, 1);
  await open(18, 2500, lateXyz);
  assert.equal(sim.calls.length, 1);
  assert.equal((await open(18)).layers, 2);
  await tick(0, 2500, lateIo);
  assert.equal(sim.calls.length, 2);
  assert.equal((await tick(0, 600)).layers, 1);
});

test('r25 重新预热时只收到错时盘口仍可止损，重启保留冷却和滑点且不恢复旧均价', async t => {
  const ctx = setup(t);
  await ctx.warm();
  assert.equal((await ctx.open(12)).layers, 1);
  ctx.delay(10 * 60_000);
  ctx.instance().onGap(true);
  const skew = () => ({ aAt: ctx.now() - 31 });
  assert.equal((await ctx.tick(35, 2500, skew)).layers, 1);
  assert.equal((await ctx.tick(35, 1100, skew)).layers, 1);
  assert.equal((await ctx.tick(35, 1100, skew)).layers, 0);
  const before = ctx.instance().estimator.exportState();
  assert.equal(before.samples, 0);
  assert.equal(before.stopCooldownSide, 'buyXyz');
  assert.equal(before.stopCooldownUntil, ctx.now() + 300_000);
  assert.ok(before.recentFillSlips?.length);
  const after = ctx.restart().estimator.exportState();
  assert.equal(after.samples, 0);
  assert.equal(after.fairBasisBp, null);
  assert.equal(after.stopCooldownUntil, before.stopCooldownUntil);
  assert.equal(after.stopCooldownSide, before.stopCooldownSide);
  assert.deepEqual(after.recentFillSlips, before.recentFillSlips);
  await ctx.warm(32, 6_000);
  assert.equal((await ctx.open(12)).layers, 0);
  ctx.delay(110_000);
  assert.equal((await ctx.open(12)).layers, 1);
});

test('r25 同步信号回退至 REST 后仍拒绝错时的实际组单盘口', async t => {
  const { warm, open, tick, api, sim } = setup(t);
  await warm();
  await open(12);
  assert.equal(sim.calls.length, 1);
  const snapshot = api.venue.snapshot;
  let reads = 0;
  api.venue.snapshot = async dex => {
    const result = await snapshot(dex);
    reads++;
    if (dex === 'xyz') result.data.time--;
    return result;
  };
  // 缺少顶档数量，触发两腿 REST 快照。信号满足止盈，不能按错时快照签名。
  assert.equal((await tick(0, 2500, { aSz: 0 })).layers, 1);
  assert.equal(reads, 2);
  assert.equal(sim.calls.length, 1);
  assert.equal((await tick(0, 2500)).layers, 0);
});

test('新帧刷新门控：必须双腿源时间均严格推进后才触发下一笔下单', async t => {
  const { tick, open, warm, now } = setup(t);
  await warm();
  const l1 = await open(10);
  assert.equal(l1.layers, 1);
  const fillA = now() - 30, fillB = now() - 30;

  // 仅 aAt 推进而 bAt 未变 -> refresh_wait，绝不重复加仓
  const waitOnlyA = await open(18, 2500, () => ({ aAt: fillA + 500, bAt: fillB }));
  assert.equal(waitOnlyA.layers, 1);

  // 双腿源时间均严格晚于上次下单 -> 经 2 帧确认后允许加仓第 2 档
  const l2 = await open(18, 2500);
  assert.equal(l2.layers, 2);
});

test('熔断器：常规 iocCancelRejected 零成交绝不误触；60s 内 3 次 oracleRejected 触发 30s 退避并自动恢复', async t => {
  const { tick, open, warm, flags, delay, sim } = setup(t);
  await warm();

  // 连续 6 次常规 iocCancelRejected 零成交 -> 绝不触发熔断
  flags.rejectError = 'iocCancelRejected';
  for (let i = 0; i < 6; i++) {
    const r = await open(12, 6500);
    assert.equal(r.layers, 0);
    assert.notEqual(r.reason, 'circuit');
    assert.equal(r.rolling.cbUntil, null);
  }

  // 恢复正常立刻能成交并平仓
  flags.rejectError = null;
  assert.equal((await open(12, 6500)).layers, 1);
  assert.equal((await tick(0, 2500)).layers, 0);

  // 60s 内连续 3 次 oracleRejected（cbThreshold=3）-> 触发 30s 熔断退避
  flags.rejectError = 'oracleRejected';
  for (let i = 0; i < 3; i++) {
    await open(12, 6500);
  }
  flags.rejectError = null;
  const callsBeforeCooldown = sim.calls.length;
  const tripped = await open(12, 6500);
  assert.equal(tripped.reason, 'circuit');
  assert.ok(tripped.rolling.cbUntil !== null && tripped.rolling.cbUntil > Date.now());
  assert.equal(sim.calls.length, callsBeforeCooldown);
  assert.deepEqual(publicExecution(tripped, Date.now()), tripped);

  // 冷却 30s 后自动恢复交易
  delay(31_000);
  const recovered = await open(12, 2500);
  assert.equal(recovered.layers, 1);
});

test('逐仓 noCross 强平守卫：<12% 停开、<8% 紧急原子只减；cross 全仓腿零误伤', async t => {
  const { tick, open, warm, flags, sim } = setup(t);
  await warm();

  // 先开第 1 档（默认 cross 全仓，liqDistPct 为 null，零误伤）
  const l1 = await open(10);
  assert.equal(l1.layers, 1);
  assert.equal(l1.rolling.liqDistPct, null);

  // 切换为逐仓且距强平 10%（108 / 120 -> 10% < 12% 停开阈值，>= 8% 减仓阈值）
  flags.isolatedLeg = { dex: 'xyz', liqPx: '108', posVal: '12' };
  const guarded = await tick(16, 21_000); // 触发 reconcile 刷新 isolated liqDistPct，不平仓
  assert.equal(guarded.layers, 1);
  const blockedAdd = await open(20);
  assert.equal(blockedAdd.layers, 1, '逐仓距强平 < 12% 必须禁止加仓');
  assert.equal(blockedAdd.reason, 'liqguard');
  assert.ok(blockedAdd.rolling.liqDistPct !== null && blockedAdd.rolling.liqDistPct < 12);
  assert.deepEqual(publicExecution(blockedAdd, Date.now()), blockedAdd);

  // 逐仓距强平恶化至 6%（112.8 / 120 -> 6% < 8%）-> 立即触发原子只减平仓（20bp 紧急限价）！
  flags.isolatedLeg = { dex: 'xyz', liqPx: '112.8', posVal: '12' };
  const callsBeforeEmergency = sim.calls.length;
  await tick(16, 21_000); // 刷新强平距离至 6%
  const reduced = await tick(16, 2500);
  assert.equal(reduced.layers, 0, '逐仓距强平 < 8% 必须立即原子只减');
  assert.equal(sim.calls.length, callsBeforeEmergency + 1);
  const rescueBatch = sim.orders().at(-1)!;
  assert.ok(rescueBatch.every(o => o.r));
  assert.equal(rescueBatch[0].b, true);
  assert.equal(rescueBatch[1].b, false);
});

test('v1 账本停新升级零写盘不篡改 state.json，且 WAL 崩溃恢复阻止重复开仓', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ladder-v1-upgrade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const identity = 'synthetic-v1';
  const v1State = {
    version: 1, identity,
    total: { gross: '0.5', fee: '0.02', funding: '0.01', positiveIo: '0.01' },
    cycle: null, nonce: 1_700_000_000_000, cycles: 3, stop: null, action: 'close',
  };
  const payload = JSON.stringify(v1State);
  const statePath = join(dir, 'state.json');
  writeFileSync(statePath, JSON.stringify({ data: payload, checksum: digest(payload) }));
  const beforeBytes = readFileSync(statePath);
  const beforeStat = statSync(statePath);

  const log = journal(dir, identity);
  t.after(() => log.close());
  const loaded = log.read();
  assert.equal(loaded.version, 1);
  assert.equal(loaded.cycles, 3);

  const now = REAL_DATE_NOW();
  const sim = simulator(t, { realClock: true }), { key, transport } = sim.args();
  const app = engine(loaded, {
    user: sim.user,
    verify: async () => now + 1e7,
    guard: () => {},
    sign: g => signedOrders(g.orders, g.nonce, g.expiresAfter, key),
    save: log.save,
    appendWal: log.appendWal,
    preopenWal: log.preopenWal,
    pause: () => true,
    valid: () => true,
    venue: {
      ...transport,
      feed: { pushes: [], ready: () => false, polluted: () => false, book: () => undefined },
      snapshot: async () => ({ stamp: { at: now, us: 1 }, data: { time: now - 10, at: now, bid: '120', ask: '120.01', bidSize: '20', askSize: '20' } }),
    },
  });
  await app.housekeep();
  const view = app.view();
  assert.equal(view.state, 'halted');
  assert.equal(view.reason, 'paused');
  assert.equal(view.rolling.policy, 'carry-v2');
  assert.equal(view.xyzQty, 0);
  assert.equal(view.ioQty, 0);
  assert.equal(view.cycles, 3);
  // 绝对不能修改磁盘上的 state.json（dev/ino/mtime/内容全零变化）
  assert.deepEqual(readFileSync(statePath), beforeBytes);
  assert.equal(statSync(statePath).mtimeMs, beforeStat.mtimeMs);
  assert.equal(statSync(statePath).ino, beforeStat.ino);

  // 模拟 appendWal 后进程在 save() 前崩溃 -> 重启 read() 自动回放 WAL 并标记 uncertain 防止重复开仓
  const crashNonce = now - 500;
  const walGroup: Group = {
    seq: 1, kind: 'entry', nonce: crashNonce, expiresAfter: crashNonce + 3000,
    orders: [
      { dex: 'xyz', asset: 130001, buy: true, size: '0.09', price: '120.07', reduceOnly: false, cloid: '0x' + 'aa'.repeat(16) },
      { dex: 'io', asset: 120001, buy: false, size: '0.09', price: '120.01', reduceOnly: false, cloid: '0x' + 'bb'.repeat(16) },
    ],
  };
  log.appendWal({
    nonce: crashNonce, action: 'open', side: 'buyXyz', group: walGroup,
    intent: {
      version: 1, identity, markets: { xyz: { asset: 130001, szDecimals: 3 }, io: { asset: 120001, szDecimals: 3 } },
      at: crashNonce, cap: '36', estimatedLoss: '0', groups: [],
      attempts: { xyz: 0, io: 0 }, halt: false, done: false, observed: { xyz: {}, io: {} }, conflicts: { xyz: false, io: false },
    },
  });
  const recovered = log.read();
  assert.equal(recovered.stop, 'uncertain');
  assert.equal(recovered.nonce, crashNonce);
  assert.equal(recovered.cycle?.intent.groups.length, 1);
  assert.equal(recovered.cycle?.intent.groups[0].orders[0].cloid, '0x' + 'aa'.repeat(16));
});

test('l2_conflict 冲突重预热期间，持仓仍可平仓，绝不加仓；签名期间行情失效应中止写意图', async t => {
  const { tick, open, warm, log, api, sim, flags } = setup(t);
  await warm();
  assert.equal((await open(10)).layers, 1);

  // 用独立 estimator 验证冷启动态：允许平仓，拒绝加仓
  const est = createLadderEstimator('NVDA');
  const now = Date.now(), c = log.read().cycle!;
  const coldTick = makeBookTick(now, 15);
  assert.equal(decideCarryV2({ estimator: est, tick: coldTick, current: c, layersMeta: log.read().layersMeta, now, allowOpen: true }).signal, null);
  const closeTick = makeBookTick(now + 2500, 0);
  const closeDec = decideCarryV2({ estimator: est, tick: closeTick, current: c, layersMeta: log.read().layersMeta, now: now + 2500, allowOpen: false });
  assert.equal(closeDec.signal?.kind, 'close');

  // 签名期间行情失效 -> 不发单、不增加 cycle group
  const callsBefore = sim.calls.length;
  const origSign = api.sign;
  api.sign = g => { flags.valid = false; return origSign(g); };
  const aborted = await tick(0, 2500);
  assert.equal(sim.calls.length, callsBefore);
  assert.equal(aborted.layers, 1);
});

for (const mode of ['one', 'partial'] as const) test(mode + ' 只减已证实敞口，单次失衡自动追平恢复且不永久锁 partial', async t => {
  const { sim, tick, open, warm, restart, log } = setup(t);
  await warm();
  sim.state.mode = mode;
  assert.equal((await open(12)).state, 'attention');
  assert.equal(log.read().stop, null);
  restart();
  const final = await tick(0, 2500);
  assert.equal(final.xyzQty, 0);
  assert.equal(final.ioQty, 0);
  assert.equal(log.read().stop, null);
  assert.equal(log.read().cycle, null);
  assert.ok(sim.orders()[1].every(o => o.r));
  assert.equal(sim.orders()[1].length, mode === 'one' ? 1 : 2);
  sim.state.mode = 'both';
  const reopened = await open(15, 8000);
  assert.equal(reopened.layers, 1);
  assert.equal(sim.calls.length, 3);
});

test('未知响应重启不重发，缺证时不接管，后续只允许已确认的正常减仓', async t => {
  const { sim, tick, open, warm, restart } = setup(t);
  await warm();
  sim.state.loseAck = sim.state.unknown = true;
  assert.equal((await open(12)).xyzQty, null);
  restart();
  await tick(0, 2500);
  assert.equal(sim.calls.length, 1);
  sim.state.loseAck = sim.state.unknown = false;
  assert.equal((await tick(15, 2500)).layers, 1);
  assert.equal((await tick(0, 2500)).layers, 0);
  assert.equal(sim.calls.length, 2);
});

test('手动停新、过期、非独占、累计现金越线 -1 USDC 和损坏账本均不允许加仓', async t => {
  const { sim, tick, open, warm, flags, restart, log } = setup(t);
  await warm();
  flags.paused = true; await open(12); flags.paused = false;
  flags.stopped = false; await open(12); flags.stopped = true;
  flags.stale = true; await open(12); flags.stale = false;
  sim.state.leverage = 2; await open(12, 21_000); sim.state.leverage = 1;
  assert.equal(sim.calls.length, 0);

  sim.state.loss = true;
  const r = await open(12, 21_000);
  assert.equal(r.cashUsdc, -1.2);
  assert.equal(r.reason, 'loss');
  restart();
  await warm(32, 10_000, null, 8);
  await open(20);
  assert.equal(sim.calls.length, 1);
  await tick(0, 2500);
  assert.ok(sim.orders()[1].every(o => o.r));
  assert.throws(() => journal(sim.dir, 'new-account').read());
  assert.throws(log.init);
  writeFileSync(join(sim.dir, 'state.json'), '{}');
  assert.throws(restart);
});

test('跨整点核实两盘资金费，不猜测缺失的结算，返还仅为估计', async () => {
  const a = 3600000;
  const p = {
    flat: false, evidence: {
      orders: [{
        rows: [
          { coin: 'xyz:NVDA', time: a - 100, side: 'B', sz: '0.1' },
          { coin: 'io:NVDA', time: a - 100, side: 'A', sz: '0.1' },
        ],
      }],
    },
  } as Proof;
  const paid = ['xyz', 'io'].map((d, i) => ({ time: a + 1, delta: { type: 'funding', coin: d + ':NVDA', szi: i ? '-0.1' : '0.1', usdc: i ? '-0.1' : '0.02' } }));
  assert.equal(await settle(async () => paid, 'test', p, a + 10), -8000000n);
  await assert.rejects(settle(async () => paid.slice(1), 'test', p, a + 10));
  await assert.rejects(settle(async () => paid.concat(paid), 'test', p, a + 10));
  assert.equal(amounts(null).cashUsdc, null);
  assert.throws(() => topLimit({ time: 1, at: 1, bid: '120.011', ask: '120.02', bidSize: '1', askSize: '1' }, { asset: 1, szDecimals: 3 }, false), /UNMARKETABLE_LIMIT/);
});

test('同一轮加仓或平仓双腿均零成交不触发强平，不计档，重启延续原仓', async t => {
  const { sim, tick, open, warm, restart } = setup(t);
  await warm();
  assert.equal((await open(14)).layers, 1);
  sim.state.mode = 'miss';
  assert.equal((await open(14)).layers, 1);
  restart();
  sim.state.mode = 'rejectExit';
  assert.equal((await tick(0, 2500)).layers, 1);
  sim.state.mode = 'both';
  // Fix-09 重启后保留持久化 EWMA，无需重新 30 帧预热即可延续原仓直接加仓与平仓
  assert.equal((await open(14)).layers, 2);
  assert.equal((await tick(0, 2500)).layers, 1);
  assert.equal((await tick(0, 2500)).cycles, 1);
});

test('拒单腿从未建单（unknownOid）且盘口缺失：先减已证实另一腿，过 expiresAfter+5s 后自动证明归零恢复', async t => {
  const { sim, tick, open, warm, api, log } = setup(t);
  await warm();
  sim.state.mode = 'one';
  const { info, snapshot } = api.venue;
  api.venue.info = async q => q.type === 'orderStatus' && sim.statuses.get(String(q.oid))?.order.coin === 'io:NVDA'
    ? { status: 'unknownOid' } : info(q);
  await open(10);
  api.venue.snapshot = async d => { assert.equal(d, 'xyz'); return snapshot(d); };
  const r = await tick(0, 2500);
  assert.equal(sim.orders().length, 2);
  assert.equal(sim.orders()[1].length, 1);
  assert.ok(sim.orders()[1][0].r);
  assert.equal(sim.positions.xyz, 0n);
  // 尚未越过 expiresAfter + 5000ms 时保持安全等待（不误锁 partial/uncertain）
  assert.equal(r.xyzQty, null);
  assert.equal(r.reason, 'unknown');
  assert.equal(log.read().stop, null);
  // 越过 expiresAfter(3s) + 5s 后 Fix-05 6 条件闭环证明 provenZeroRejected -> 自动归零恢复
  const recovered = await tick(0, 8500);
  assert.equal(recovered.xyzQty, 0);
  assert.equal(recovered.ioQty, 0);
  assert.equal(recovered.reason, 'ready');
  assert.equal(log.read().cycle, null);
  assert.equal(log.read().stop, null);
});

test('持久意图丢回执时不再加仓，仍能核实后平仓', async t => {
  const { sim, tick, open, warm, log, restart } = setup(t);
  await warm();
  assert.equal((await open(10)).layers, 1);
  const s = log.read();
  delete s.cycle!.intent.groups[0].ack;
  log.save(s);
  restart();
  await warm(32, 10_000, null, 7);
  assert.equal((await open(17)).reason, 'uncertain');
  assert.equal(sim.calls.length, 1);
  assert.equal((await tick(0, 2500)).layers, 0);
});

test('单独发行，不包含旧导入、旧账本与实测入口，且包含六基线升级（含 r20/r21）、独立自动更新器与 flatten 开关', () => {
  const { script } = ladderPackage();
  assert.doesNotMatch(script, /live-keys\.json|openImport\(|nvda-one\.sh|lab-update\.ts|--capture/);
  assert.match(script, /--activate-nvda-12x3/);
  assert.match(script, /--upgrade-v2/);
  assert.match(script, /--diagnose/);
  assert.match(script, /--recover-uncertain/);
  assert.match(script, /StartLimitBurst=10/);
  assert.match(script, /xyz-io-ladder-update\.service/);
  assert.match(script, /xyz-io-ladder-update\.timer/);
  assert.match(script, /ladder-update\.ts/);
  assert.match(script, /\/etc\/xyz-io-ladder\/flatten/);
  assert.match(script, /2c484bddc5523c327aec81be9cb8e8451132d3ab6fd518ddddd9c61588ce953c/);
  assert.match(script, /72b2fbbdea43fc03db0d50c58511075968b86ab517cb6e7601cfdfe03e5211c5/);
  assert.match(script, /c04ab22f9bd507a5a66b486548feaa8565d0d0d41ecfec572926d73ea7ea671e/);
  assert.match(script, /82ff1d5c3b80f00300a95f68a3dcc45ad504191e334011901a3f7d66d0e270f9/);
  assert.match(script, /fd964e5ecd1ae60c506a2fa72815835bbce06548ac17c3e4d5ac7e8e5c315ef8/);
  assert.match(script, /a057cf7168171fd9b0f13fac1c9212ae191838cf61b4fd644d0dde6d0d553f69/);
});

test('端到端热路径实测（真实 --serve 隔离签名子进程 + 真实 intent.wal）：P50 < 2.0ms 且 P95 < 3.0ms', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ladder-hotpath-bench-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = randomBytes(32).toString('hex');
  const agent = account(addressOf(key));
  writeFileSync(join(dir, 'agent'), key, { mode: 0o600 });

  const signerPath = fileURLToPath(new URL('../ladder/signer.ts', import.meta.url));
  const signerClient = await startSignerClient(signerPath, agent, { ...process.env, CREDENTIALS_DIRECTORY: dir });
  t.after(() => signerClient.close());

  // 真实 --serve 子进程使用真实系统时钟；确保测试在任意整点前后均保持父子进程时钟一致。
  Date.now = REAL_DATE_NOW;
  const sim = simulator(t, { realClock: true }), { transport } = sim.args();
  const log = journal(dir, 'bench-hotpath');
  log.init();
  log.preopenWal();
  t.after(() => log.close());

  const prepLatencies: number[] = [];
  let dispatchAt = 0;
  let tickStartAt = 0;

  const app = engine(log.read(), {
    user: sim.user,
    symbol: 'NVDA',
    // 基准压测使用真实时钟以匹配 --serve 签名子进程，需屏蔽 :54–:00 整点停开窗避免 CI 按分钟偶发空采样。
    config: { preHourNoOpenMin: 0 },
    verify: async () => Date.now() + 1e7,
    guard: () => {},
    sign: g => signerClient.sign(g),
    save: log.save,
    appendWal: log.appendWal,
    syncWalAsync: log.syncWalAsync,
    preopenWal: log.preopenWal,
    pause: () => false,
    valid: () => true,
    venue: {
      ...transport,
      feed: { pushes: [], ready: () => false, polluted: () => false, book: () => undefined },
      info: async q => {
        const out = await transport.info(q);
        if (q.type !== 'userFillsByTime') return out;
        return (out as { time: number }[]).filter(f => f.time >= Number(q.startTime));
      },
      async exchange(payload, seq) {
        dispatchAt = performance.now();
        prepLatencies.push(dispatchAt - tickStartAt);
        // 立刻返回双方零成交（iocCancelRejected）以持续在真实时钟下循环压测开仓热路径，无需等待 2s 防抖
        const batch = payload as { action: { orders: Array<{ a: number; b: boolean; p: string; s: string; c: string; r: boolean }> } };
        const now = Date.now();
        const statuses = batch.action.orders.map(o => {
          const d: Dex = o.a === 130001 ? 'xyz' : 'io';
          const oid = sim.statuses.size + 101;
          sim.statuses.set(o.c, {
            order: { cloid: o.c, oid, coin: d + ':NVDA', timestamp: now, side: o.b ? 'B' : 'A', origSz: o.s, sz: o.s, limitPx: o.p, reduceOnly: o.r },
            status: 'iocCancelRejected',
            statusTimestamp: now,
          });
          return { error: 'iocCancelRejected' };
        });
        return { status: 'ok', response: { type: 'order', data: { statuses } } };
      },
      snapshot: async () => { throw Error('HOT_PATH_MUST_NOT_CALL_REST_SNAPSHOT'); },
    },
  });

  // 预热缓存与 EWMA（用历史虚拟时间注入 35 帧完成预热，再切回真实时钟压测！）
  await app.refresh(true);
  const realNow = Date.now();
  const basePast = realNow - 400_000;
  for (let i = 0; i < 35; i++) {
    const pastT = basePast + i * 10_000;
    app.estimator.updateBasis(makeBookTick(pastT, 0), {
      mA: 120, mB: 120, m: 120, baA: 0.8, baB: 0.8, baRt: 1.6, basisBp: 0,
      sellXyzTop: -0.8, buyXyzTop: -0.8, sellXyz1k: -0.8, buyXyz1k: -0.8,
      slip1kIoBuyXyz: 0, slip1kIoSellXyz: 0, slip1kXyzBuyXyz: 0, slip1kXyzSellXyz: 0, skewMs: 0,
    });
  }
  assert.equal(app.estimator.snapshot().warmed, true);

  // 先做 10 次热身（真实 --serve + 真实 WAL），再做 50 次正式采样
  let lastView: unknown = null;
  const totalRuns = 60;
  for (let run = 0; run < totalRuns; run++) {
    await new Promise(r => setTimeout(r, 2));
    const tkNow = Date.now();
    const s = log.read();
    if (tkNow - s.nonce < 6500) {
      // 重置内部 nonce 与水位以便无需 sleep 6秒即可连续 50 次压测真实签名+WAL热路径
      s.nonce = tkNow - 7000;
      s.lastFillBook = { xyz: 0, io: 0 };
      log.save(s);
    }
    const benchApp = engine(log.read(), {
      user: sim.user,
      symbol: 'NVDA',
      config: { preHourNoOpenMin: 0 },
      verify: async () => tkNow + 1e7,
      guard: () => {},
      sign: g => signerClient.sign(g),
      save: log.save,
      appendWal: log.appendWal,
      syncWalAsync: log.syncWalAsync,
      preopenWal: log.preopenWal,
      pause: () => false,
      valid: () => true,
      venue: {
        ...transport,
        feed: { pushes: [], ready: () => false, polluted: () => false, book: () => undefined },
        info: async q => {
          const out = await transport.info(q);
          if (q.type !== 'userFillsByTime') return out;
          return (out as { time: number }[]).filter(f => f.time >= Number(q.startTime));
        },
        async exchange(payload) {
          dispatchAt = performance.now();
          if (run >= 10) prepLatencies.push(dispatchAt - tickStartAt);
          const batch = payload as { action: { orders: Array<{ a: number; b: boolean; p: string; s: string; c: string; r: boolean }> } };
          const now2 = Date.now();
          const statuses = batch.action.orders.map(o => {
            const d: Dex = o.a === 130001 ? 'xyz' : 'io';
            const oid = sim.statuses.size + 101;
            sim.statuses.set(o.c, {
              order: { cloid: o.c, oid, coin: d + ':NVDA', timestamp: now2, side: o.b ? 'B' : 'A', origSz: o.s, sz: o.s, limitPx: o.p, reduceOnly: o.r },
              status: 'iocCancelRejected',
              statusTimestamp: now2,
            });
            return { error: 'iocCancelRejected' };
          });
          return { status: 'ok', response: { type: 'order', data: { statuses } } };
        },
        snapshot: async () => { throw Error('HOT_PATH_MUST_NOT_CALL_REST_SNAPSHOT'); },
      },
    });
    benchApp.estimator.importState(app.estimator.exportState());
    await benchApp.refresh(true);
    const liveNow = Date.now();
    // 先注入 600ms 前的首确认帧（仅推进 confirmCount=1 不发单），再对第 2 帧实测真实签名+WAL 热路径耗时
    const tk1 = makeBookTick(liveNow - 600, 12, { aAt: liveNow - 615, bAt: liveNow - 615 });
    await benchApp.step(tk1);
    const tk2 = makeBookTick(liveNow, 12, { aAt: liveNow - 15, bAt: liveNow - 15 });
    tickStartAt = performance.now();
    await benchApp.step(tk2);
    lastView = benchApp.view();
  }

  assert.equal(prepLatencies.length, 50, `必须完成全部 50 次热路径采样 (lastView=${JSON.stringify(lastView)})`);
  const sorted = [...prepLatencies].sort((a, b) => a - b);
  const p50 = sorted[Math.floor(sorted.length * 0.5)];
  const p95 = sorted[Math.floor(sorted.length * 0.95)];
  const max = sorted[sorted.length - 1];
  assert.ok(p50 < 2.0, `hot-path P50 ${p50.toFixed(3)}ms >= 2.0ms (p95=${p95.toFixed(3)}ms, max=${max.toFixed(3)}ms)`);
  assert.ok(p95 < 3.0, `hot-path P95 ${p95.toFixed(3)}ms >= 3.0ms (p50=${p50.toFixed(3)}ms, max=${max.toFixed(3)}ms)`);
});

test('R3 P0 #1 回归：后台 backgroundTick 与 step 平仓/开仓重叠绝不并发重入 reconcile 或双倍记账', async t => {
  const { tick, open, warm, api, log, instance, delay } = setup(t);
  await warm();
  assert.equal((await open(14)).layers, 1);

  // 让 backgroundTick 挂起在 guard()，同时 step() 触发平仓完成整轮核账
  let releaseGuard!: () => void;
  const guardReached = new Promise<void>(r => {
    const origGuard = api.guard;
    let intercept = true;
    api.guard = async () => {
      if (intercept) {
        intercept = false;
        r();
        await new Promise<void>(res => { releaseGuard = res; });
      }
      return origGuard();
    };
  });
  delay(17_000);
  const bgPromise = instance().backgroundTick();
  await guardReached;

  // 在后台挂起期间完成平仓并核账（cycles 应严格为 1，feeUsdc 为单轮 0.008）
  const closed = await tick(0, 2500);
  assert.equal(closed.layers, 0);
  assert.equal(closed.cycles, 1);
  assert.equal(closed.feeUsdc, 0.008);

  // 释放后台挂起：绝不允许重复累加 cycles 或 gross/fee
  releaseGuard();
  await bgPromise;
  const persisted = log.read();
  assert.equal(persisted.cycles, 1);
  assert.equal(persisted.total.fee, '0.008');
  assert.equal(persisted.stop, null);
});

test('R3 P0 #2 回归：carry-v2 LIFO [1, 2, 1, 2, 3] 高抛低吸不误触累计 p.overCap 强平停机', async t => {
  const { tick, open, warm, log } = setup(t);
  await warm();
  const progression: (number | null)[] = [];
  // L1 开仓（basis=18）
  progression.push((await open(18)).layers);
  // L2 开仓（basis=18）
  progression.push((await open(18)).layers);
  // L2 平仓（basis=0，保留 L1）
  progression.push((await tick(0, 2500)).layers);
  // 重开 L2（累计第 3 笔开仓，在仓 2 层）
  progression.push((await open(18)).layers);
  // 再开 L3（累计第 4 笔开仓 ~$47.5 > $36，但活跃在仓仅 3 层 <= $36！）
  const at3 = await open(18);
  progression.push(at3.layers);
  assert.deepEqual(progression, [1, 2, 1, 2, 3]);
  assert.equal(at3.state, 'holding');
  assert.notEqual(at3.reason, 'partial');
  assert.equal(log.read().stop, null);

  // 全部 3 层平仓归零并完成核算
  assert.equal((await tick(0, 2500)).layers, 2);
  assert.equal((await tick(0, 2500)).layers, 1);
  const flat = await tick(0, 2500);
  assert.equal(flat.layers, 0);
  assert.equal(flat.cycles, 1);
  assert.equal(log.read().stop, null);
});

test('R3 P1 #3 回归：--serve 签名子进程崩溃自动退避重建并继续签名，超限抛 SIGNER_FATAL 不被吞掉', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ladder-signer-super-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = randomBytes(32).toString('hex');
  const agent = account(addressOf(key));
  writeFileSync(join(dir, 'agent'), key, { mode: 0o600 });

  const signerPath = fileURLToPath(new URL('../ladder/signer.ts', import.meta.url));
  const sup = await createSignerSupervisor(signerPath, agent, {
    env: { ...process.env, CREDENTIALS_DIRECTORY: dir },
    maxRestarts: 2,
    backoffMs: [20, 20, 20],
  });
  t.after(() => sup.close());

  const makeGroup = (seq: number): Group => {
    const nonce = Date.now();
    return {
      seq, kind: 'entry', nonce, expiresAfter: nonce + 3000,
      orders: [
        { dex: 'xyz', asset: 130001, buy: true, size: '0.09', price: '120.05', reduceOnly: false, cloid: '0x' + randomBytes(16).toString('hex') },
        { dex: 'io', asset: 120001, buy: false, size: '0.09', price: '120.06', reduceOnly: false, cloid: '0x' + randomBytes(16).toString('hex') },
      ],
    };
  };

  const pid1 = sup.pid();
  assert.ok(pid1);
  assert.ok(await sup.sign(makeGroup(1)));

  // 强制杀死隔离签名子进程，随后立即签名应自动重建新 PID 并恢复服务
  process.kill(pid1!);
  await new Promise(r => setTimeout(r, 40));
  const signedAfterCrash = await sup.sign(makeGroup(2));
  assert.ok(signedAfterCrash);
  assert.notEqual(sup.pid(), pid1);
  assert.ok(sup.restarts() >= 1);

  // 超出重建次数上限 -> 抛 SIGNER_FATAL 且 engine.step() 必须直接上抛而非吞成 blocked
  let fatalCalled = false;
  const deadSup = await createSignerSupervisor(signerPath, agent, {
    maxRestarts: 0,
    onFatal: () => { fatalCalled = true; },
    spawnClient: async () => ({
      alive: () => false,
      pid: () => undefined,
      sign: async () => { throw Error('SIGNER_DEAD'); },
      close: () => {},
    }),
  });
  await assert.rejects(() => deadSup.sign(makeGroup(3)), /SIGNER_FATAL/);
  assert.equal(fatalCalled, true);

  const { open, warm, api } = setup(t);
  await warm();
  api.sign = async () => { throw Error('SIGNER_FATAL'); };
  await assert.rejects(() => open(14), /SIGNER_FATAL/);
});

test('R3 P1 #4 回归：持仓跨整点结算资费后多次重启，layersMeta[*].fundingUsd 不重复累加', async t => {
  const baseHour = 1_800_000_000_000;
  const settleHour = baseHour + 3_600_000;
  const { open, warm, api, sim, log, setNow, restart, instance } = setup(t, { startTime: baseHour + 45 * 60_000 });
  let entryQty = { xyz: 0n, io: 0n };
  const origInfo = api.venue.info;
  api.venue.info = async q => {
    if (sim.positions.xyz !== 0n && entryQty.xyz === 0n) entryQty = { xyz: sim.positions.xyz, io: sim.positions.io };
    if (q.type === 'userFunding' && entryQty.xyz !== 0n) {
      return [
        { time: settleHour + 100, delta: { type: 'funding', coin: 'xyz:NVDA', szi: formatUnits(entryQty.xyz), usdc: '0.001' } },
        { time: settleHour + 100, delta: { type: 'funding', coin: 'io:NVDA', szi: formatUnits(entryQty.io), usdc: '0.001' } },
      ];
    }
    return origInfo(q);
  };
  await warm();
  assert.equal((await open(14)).layers, 1);

  // 跨过整点并完成核账（累计实结资金费 +$0.002 ≈ +1.68bp，持仓保持开启）
  setNow(settleHour + 5 * 60_000);
  await instance().housekeep();
  assert.equal(log.read().cycleFundingUnits, '0.002');
  assert.ok(Math.abs(log.read().layersMeta![0].fundingUsd - 0.002) < 1e-9);

  // 连续重启两次并核账，fundingUsd 必须恒为 0.002，绝不累加至 0.004 / 0.006
  restart();
  setNow(settleHour + 6 * 60_000);
  await instance().housekeep();
  assert.ok(Math.abs(log.read().layersMeta![0].fundingUsd - 0.002) < 1e-9);
  restart();
  setNow(settleHour + 7 * 60_000);
  await instance().housekeep();
  assert.ok(Math.abs(log.read().layersMeta![0].fundingUsd - 0.002) < 1e-9);
});

test('R3 P1 #5 回归：WAL 持久化真实 bands、严校验损坏行且与异步 syncWalAsync 无 fd 竞态', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ladder-wal-hard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const identity = 'wal-hard';
  const log = journal(dir, identity);
  log.init();
  log.preopenWal();
  t.after(() => log.close());

  // 1. 连续交替 appendWal + syncWalAsync + save 无 fd 复用/关闭竞态
  const baseNow = Date.now() - 2000;
  for (let i = 0; i < 10; i++) {
    const n = baseNow + i * 10;
    const g: Group = {
      seq: 1, kind: 'entry', nonce: n, expiresAfter: n + 3000,
      orders: [
        { dex: 'xyz', asset: 130001, buy: true, size: '0.09', price: '120.05', reduceOnly: false, cloid: '0x' + randomBytes(16).toString('hex') },
        { dex: 'io', asset: 120001, buy: false, size: '0.09', price: '120.06', reduceOnly: false, cloid: '0x' + randomBytes(16).toString('hex') },
      ],
    };
    log.appendWal({ nonce: n, action: 'open', side: 'buyXyz', group: g });
    void log.syncWalAsync();
    const cur = log.read();
    cur.nonce = n;
    cur.cycle = null;
    cur.stop = null;
    log.save(cur);
  }
  await log.flush();

  // 2. 崩溃 WAL 还原真实 bands，并拒绝畸形/损坏行（自动标记 uncertain）
  const crashNonce = Date.now() - 100;
  const savedBands = { open: [4.5, 5.5, 6.5], close: [2.1, 1.8, 1.5] };
  const walGroup: Group = {
    seq: 1, kind: 'entry', nonce: crashNonce, expiresAfter: crashNonce + 3000,
    orders: [
      { dex: 'xyz', asset: 130001, buy: true, size: '0.09', price: '120.05', reduceOnly: false, cloid: '0x' + 'cc'.repeat(16) },
      { dex: 'io', asset: 120001, buy: false, size: '0.09', price: '120.06', reduceOnly: false, cloid: '0x' + 'dd'.repeat(16) },
    ],
  };
  log.appendWal({
    nonce: crashNonce, action: 'open', side: 'buyXyz', group: walGroup, bands: savedBands,
    intent: {
      version: 1, identity, markets: { xyz: { asset: 130001, szDecimals: 3 }, io: { asset: 120001, szDecimals: 3 } },
      at: crashNonce, cap: '36', estimatedLoss: '0', groups: [],
      attempts: { xyz: 0, io: 0 }, halt: false, done: false, observed: { xyz: {}, io: {} }, conflicts: { xyz: false, io: false },
    },
  });
  // 追加一条结构非法但校验和合法的坏 WAL 行，应被 validWalEntry 拦截而不污染状态
  const badPayload = JSON.stringify({ nonce: crashNonce + 1, action: 'open', side: 'invalidSide', group: {} });
  appendFileSync(join(dir, 'intent.wal'), JSON.stringify({ data: badPayload, checksum: digest(badPayload) }) + '\n');

  const recovered = log.read();
  assert.equal(recovered.stop, 'uncertain');
  assert.deepEqual(recovered.cycle?.bands, savedBands);
  assert.equal(recovered.cycle?.intent.groups.length, 1);
  assert.equal(recovered.nonce, crashNonce);
});

test('R3 P2 回归：持仓期 oracleRejected 不清零 cbStage（正常升级至 120s）；卖腿最小名义按限价 lim 校验', async t => {
  const { open, warm, flags, delay } = setup(t);
  await warm();
  assert.equal((await open(14)).layers, 1);

  // 持仓期连续 3 次 oracleRejected 加仓（cbThreshold=3）-> 触发第 1 档 30s 退避（lastMiss 不应清零 cbStage）
  flags.rejectError = 'oracleRejected';
  for (let i = 0; i < 3; i++) await open(16, 2500);
  const stage0 = await open(16, 2500);
  assert.equal(stage0.reason, 'circuit');
  assert.ok(stage0.rolling.cbUntil !== null && stage0.rolling.cbUntil - Date.now() <= 30_000);

  // 冷却 31s 后再连续 3 次 oracleRejected -> cbStage 必须升级到第 2 档 120s（> 90s）！
  delay(31_000);
  for (let i = 0; i < 3; i++) await open(16, 2500);
  const stage1 = await open(16, 2500);
  assert.equal(stage1.reason, 'circuit');
  assert.ok(stage1.rolling.cbUntil !== null && stage1.rolling.cbUntil - Date.now() > 90_000,
    `expected stage-1 120s cooldown, got ${(stage1.rolling.cbUntil ?? 0) - Date.now()}ms`);

  // 卖腿按实际动态限价 lim 校验 10 USDC 最小名义：bid=100.01, bboDepthFraction=0.42 => bidSize=0.240 -> cap=10.081 -> qty=0.100 -> 卖限价 -11bp (99.90) * 0.1 = 9.99 < 10 -> 拒单！
  const now = Date.now();
  const mkts = { xyz: { asset: 130001, szDecimals: 3 }, io: { asset: 120001, szDecimals: 3 } };
  const books = {
    xyz: { time: now - 10, at: now, bid: '99.98', ask: '100.00', bidSize: '10', askSize: '10' },
    io: { time: now - 10, at: now, bid: '100.01', ask: '100.02', bidSize: '0.240', askSize: '10' },
  };
  const funds = {
    freeUsdc: '800',
    capacity: {
      xyz: { mode: 'cross' as const, leverage: 1, markPx: '100.00', availableToTrade: ['800', '800'] as [string, string], maxTradeSzs: ['5', '5'] as [string, string] },
      io: { mode: 'cross' as const, leverage: 1, markPx: '100.00', availableToTrade: ['800', '800'] as [string, string], maxTradeSzs: ['5', '5'] as [string, string] },
    },
  };
  assert.throws(() => prepare(
    { kind: 'open', side: 'buyXyz', level: 0, threshold: 1, bands: { open: [1], close: [0.5] } },
    null, books, mkts, now, funds, 0n, LADDER_CARRY_V2_CONFIG,
  ), /NOTIONAL_TOO_SMALL/);
});

test('R3 二轮 P1 #1 回归：空仓偶发 external=true 后，后续 backgroundTick 确认无外部活动自动自愈恢复交易', async t => {
  const { open, warm, api, instance, delay, now } = setup(t);
  await warm();
  let recentExternalFill = true;
  const origInfo = api.venue.info;
  api.venue.info = async q => {
    if (q.type === 'userFillsByTime' && recentExternalFill) {
      return [{ coin: 'xyz:NVDA', oid: 999, tid: 999, time: now() - 1000, side: 'B', sz: '0.1', px: '120', fee: '0', closedPnl: '0', startPosition: '0', feeToken: 'USDC' }];
    }
    return origInfo(q);
  };

  delay(17_000);
  await instance().backgroundTick();
  assert.equal(instance().view().reason, 'external');
  assert.equal(instance().view().state, 'attention');

  // 外部活动消失后，下一次 backgroundTick（quiet 通过 + positions 空仓无单）必须自愈清除 external，不再永久饿死 reconcile
  recentExternalFill = false;
  delay(17_000);
  await instance().backgroundTick();
  assert.equal(instance().view().reason, 'ready');
  assert.equal((await open(14)).layers, 1);
});

test('R3 二轮 P1 #2 回归：后台 backgroundTick 持仓核账触发 JOURNAL_FAILED 绝不静默吞掉，立即触发 onFatal 且后续 housekeep/step 抛错', async t => {
  const { tick, open, warm, api, instance, delay } = setup(t);
  let fatalSeen: Error | null = null;
  api.onFatal = err => { fatalSeen = err; };
  await warm();
  assert.equal((await open(14)).layers, 1);

  // 模拟磁盘满导致持仓后台核账 save() 抛 JOURNAL_FAILED
  api.save = () => { throw Error('ENOSPC'); };
  delay(17_000);
  await assert.rejects(() => instance().backgroundTick(), /JOURNAL_FAILED/);
  assert.ok(fatalSeen !== null && (fatalSeen as Error).message === 'JOURNAL_FAILED');

  // 后续 housekeep() 与 step() 必须持续抛出同一致命错误，绝不回切 ready 造成内存与磁盘账本分叉
  await assert.rejects(() => instance().housekeep(), /JOURNAL_FAILED/);
  await assert.rejects(() => tick(0, 1500), /JOURNAL_FAILED/);
});

test('R3 二轮 P1 #3 回归：OLD_WRITER 失败立即清 guardOk，在途 backgroundTick 绝不把 blocked 覆写回 ready', async t => {
  const { tick, warm, api, flags, instance, delay } = setup(t);
  await warm();

  // 让 backgroundTick 挂起在空仓 positions()（clearinghouseState）
  let releasePositions!: () => void;
  const posEntered = new Promise<void>(r => {
    const origInfo = api.venue.info;
    let intercept = true;
    api.venue.info = async q => {
      if (intercept && q.type === 'clearinghouseState' && q.dex === 'xyz') {
        intercept = false;
        r();
        await new Promise<void>(res => { releasePositions = res; });
      }
      return origInfo(q);
    };
  });

  delay(17_000);
  const bgPromise = instance().backgroundTick();
  await posEntered;

  // 在后台挂起期间，旧写入者恢复运行触发 OLD_WRITER -> housekeep 将状态置 blocked 并清除 guardOk
  flags.stopped = false;
  delay(21_000);
  await instance().housekeep();
  assert.equal(instance().view().state, 'attention');
  assert.equal(instance().view().reason, 'blocked');
  assert.equal(instance().view().checkedAt, null);

  // 释放陈旧的后台空仓响应：绝不允许把 blocked 覆写回 ready 或放行下单
  releasePositions();
  await bgPromise;
  assert.equal(instance().view().state, 'attention');
  assert.equal(instance().view().reason, 'blocked');
  assert.equal(instance().view().checkedAt, null);
  assert.equal((await tick(14, 1500)).reason, 'blocked');
});

test('CI 回归：整点前 :58 窗口内交替调用 simulator(t) 与多次 setup(t) 绝不泄漏虚拟 Date.now', async t => {
  const hourEdge = 1_800_000_000_000 + 58 * 60_000;
  await t.test('整点临界窗口内组合调用', async st => {
    Date.now = () => hourEdge;
    st.after(() => { Date.now = REAL_DATE_NOW; });
    simulator(st);
    setup(st);
    setup(st);
  });
  assert.equal(Date.now, REAL_DATE_NOW);
  assert.ok(Math.abs(Date.now() - REAL_DATE_NOW()) < 50);
});

test('CI 回归：signerSupervisor.close() 在重建竞态下无僵尸子进程，且优雅停机释放全部句柄耗时 < 1.5s', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ladder-shutdown-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = randomBytes(32).toString('hex');
  const agent = account(addressOf(key));
  writeFileSync(join(dir, 'agent'), key, { mode: 0o600 });
  const signerPath = fileURLToPath(new URL('../ladder/signer.ts', import.meta.url));
  const env = { ...process.env, CREDENTIALS_DIRECTORY: dir };
  const isAlive = (pid: number) => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };

  // 1. 退避窗口内 close()：取消重建定时器、不触发 onFatal、无残留子进程
  let fatal1 = false;
  const sup1 = await createSignerSupervisor(signerPath, agent, {
    env,
    backoffMs: [80, 200, 500],
    onFatal: () => { fatal1 = true; },
  });
  const pid1 = sup1.pid()!;
  assert.ok(pid1 > 0);
  const tClose1 = performance.now();
  process.kill(pid1);
  await new Promise(r => setTimeout(r, 10));
  sup1.close();
  await sup1.waitClosed();
  assert.ok(performance.now() - tClose1 < 1000, '退避期关闭耗时必须 < 1s');
  assert.equal(fatal1, false);
  assert.equal(sup1.alive(), false);
  assert.equal(isAlive(pid1), false);

  // 2. 重建 spawnOne 进行中（模拟 warmupJit 期间 close()）：新子进程必须立刻被关闭且不泄漏
  let fatal2 = false;
  let spawnCount = 0;
  let secondSpawned!: () => void;
  const onSecondSpawn = new Promise<void>(r => { secondSpawned = r; });
  let secondPid: number | undefined;
  const sup2 = await createSignerSupervisor(signerPath, agent, {
    env,
    backoffMs: [10, 10, 10],
    onFatal: () => { fatal2 = true; },
    spawnClient: async (onExit) => {
      spawnCount++;
      if (spawnCount === 2) secondSpawned();
      const c = await startSignerClient(signerPath, agent, env, onExit);
      if (spawnCount === 2) secondPid = c.pid();
      return c;
    },
  });
  const pid2 = sup2.pid()!;
  process.kill(pid2);
  await onSecondSpawn;
  const tClose2 = performance.now();
  sup2.close();
  await sup2.waitClosed();
  assert.ok(performance.now() - tClose2 < 1500, '在途重建关闭耗时必须 < 1.5s');
  assert.equal(fatal2, false);
  assert.equal(isAlive(pid2), false);
  if (secondPid) assert.equal(isAlive(secondPid), false);

  // 3. 真实父子进程优雅停机：带保活 HTTP 连接 + background engine + 20s pause + 并发杀死 --serve，验证自然退出（无 process.exit）< 1.5s 且账本零变化
  const stateDir = mkdtempSync(join(tmpdir(), 'ladder-shutdown-state-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const storeUrl = new URL('../ladder/store.ts', import.meta.url).href;
  const signerUrl = new URL('../ladder/signer.ts', import.meta.url).href;
  const engineUrl = new URL('../ladder/engine.ts', import.meta.url).href;
  const networkUrl = new URL('../live/network.ts', import.meta.url).href;
  const commonUrl = new URL('../live/common.ts', import.meta.url).href;
  const runUrl = new URL('../ladder/run.ts', import.meta.url).href;

  const harness = `
    import { setTimeout as pause } from 'node:timers/promises';
    import { Trace } from ${JSON.stringify(commonUrl)};
    import { client } from ${JSON.stringify(networkUrl)};
    import { createSignerSupervisor } from ${JSON.stringify(signerUrl)};
    import { journal } from ${JSON.stringify(storeUrl)};
    import { engine } from ${JSON.stringify(engineUrl)};
    import { statusServer } from ${JSON.stringify(runUrl)};

    const store = journal(${JSON.stringify(stateDir)}, 'shutdown-test');
    store.init();
    const net = client(new Trace());
    const stopController = new AbortController();
    let stopping = false;
    const sup = await createSignerSupervisor(${JSON.stringify(signerPath)}, ${JSON.stringify(agent)}, {
      env: process.env,
      onFatal: () => { if (!stopping) process.exit(2); },
    });
    const app = engine(store.read(), {
      user: '0x' + '1'.repeat(40),
      symbol: 'NVDA',
      guard: () => {},
      save: store.save,
      appendWal: store.appendWal,
      syncWalAsync: store.syncWalAsync,
      preopenWal: store.preopenWal,
      background: true,
      pause: () => true,
      valid: () => true,
      verify: async () => Date.now() + 3_600_000,
      sign: g => sup.sign(g),
      venue: {
        ...net,
        info: async q => q.type === 'clearinghouseState' ? { time: Date.now(), assetPositions: [] } : [],
        feed: { ready: () => false, book: () => undefined, pushes: [], polluted: () => false },
      },
    });
    const server = statusServer(() => app.view());
    await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const pauseTimer = setInterval(() => {}, 250);
    pauseTimer.unref();

    const beginStop = () => {
      if (stopping) return;
      stopping = true;
      clearInterval(pauseTimer);
      app.stop();
      stopController.abort();
      sup.close();
      net.abortReads();
      if (server.listening) server.close();
      server.closeIdleConnections?.();
    };
    process.once('SIGTERM', beginStop);
    process.once('SIGINT', beginStop);
    process.stdin.resume();
    process.stdin.once('data', beginStop);

    await app.housekeep();
    process.stdout.write(JSON.stringify({ port, signerPid: sup.pid() }) + '\\n');
    while (!stopping) {
      try { await pause(20_000, undefined, { signal: stopController.signal }); }
      catch { if (stopping) break; }
    }
    beginStop();
    process.stdin.destroy();
    net.close();
    await store.flush().catch(() => {});
    store.close();
    await sup.waitClosed();
    if (server.listening) server.close();
    server.closeAllConnections?.();
  `;

  const worker = spawn(process.execPath, ['--input-type=module', '-e', harness], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  t.after(() => { if (worker.exitCode === null) try { worker.kill('SIGKILL'); } catch {} });

  let stderr = '';
  worker.stderr.setEncoding('utf8');
  worker.stderr.on('data', chunk => { stderr += chunk; });

  const started = await new Promise<{ port: number; signerPid: number }>((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(Error('worker startup timeout: ' + stderr)), 8000);
    worker.once('exit', code => { clearTimeout(timer); reject(Error(`worker exited early (${code}): ${stderr}`)); });
    worker.stdout.setEncoding('utf8');
    worker.stdout.on('data', chunk => {
      out += chunk;
      const nl = out.indexOf('\n');
      if (nl >= 0) {
        clearTimeout(timer);
        resolve(JSON.parse(out.slice(0, nl)));
      }
    });
  });

  // 挂起一条 keep-alive HTTP 连接，验证 server.closeAllConnections() 不会让停机被 keep-alive 拖住
  const keepAliveRes = await new Promise<number>((resolve, reject) => {
    const req = httpRequest({
      hostname: '127.0.0.1',
      port: started.port,
      path: '/v1/ladder',
      method: 'GET',
      headers: { host: '127.0.0.1:18745', 'x-xyz-lab': '1', connection: 'keep-alive' },
    }, res => {
      res.resume();
      res.once('end', () => resolve(res.statusCode ?? 0));
    });
    req.once('error', reject);
    req.end();
  });
  assert.equal(keepAliveRes, 200);

  // 再挂起一条空闲 TCP 连接到 statusServer（若缺 server.closeAllConnections 将被 4s socket timeout 拖住）
  const idleSocket = tcpConnect(started.port, '127.0.0.1');
  idleSocket.on('error', () => {});
  t.after(() => idleSocket.destroy());
  await new Promise<void>(r => idleSocket.once('connect', r));

  const statePath = join(stateDir, 'state.json');
  const stateBefore = readFileSync(statePath);
  const tStop = performance.now();

  // 模拟 systemd KillMode=control-group 同时向子进程与父进程发 SIGTERM（Windows 使用 stdin 触发同等停机逻辑）
  try { process.kill(started.signerPid, 'SIGTERM'); } catch {}
  if (process.platform !== 'win32') {
    worker.kill('SIGTERM');
  } else {
    worker.stdin.write('stop\n');
  }

  const exitInfo = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    const timer = setTimeout(() => reject(Error('graceful shutdown timed out (> 3s)')), 3000);
    worker.once('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
  });
  const stopMs = performance.now() - tStop;

  assert.equal(exitInfo.code, 0, `expected exit 0, got code=${exitInfo.code} signal=${exitInfo.signal} stderr=${stderr}`);
  assert.equal(exitInfo.signal, null);
  assert.ok(stopMs < 1500, `优雅停机耗时 ${stopMs.toFixed(1)}ms >= 1500ms`);
  assert.equal(isAlive(started.signerPid), false, '--serve 签名子进程必须已完全退出');
  assert.deepEqual(readFileSync(statePath), stateBefore, '停机期间 state.json 不得发生变化');
});

test('r19 P0 #1 回归：真实 WeakMap api.valid + cachedContext 浅拷贝注入下正常积累样本、开平仓与世代轮换拒单', async t => {
  const { sim, api, instance, delay, now } = setup(t);
  const origInfo = api.venue.info;
  api.venue.info = async q => {
    if (q.type === 'metaAndAssetCtxs') {
      const d = q.dex as Dex;
      return [
        { universe: [{ name: `${d}:NVDA`, onlyIsolated: false, growthMode: 'enabled' }] },
        [{ markPx: '120', oraclePx: '120', funding: d === 'io' ? '0.0001' : '-0.00005' }],
      ];
    }
    return origInfo(q);
  };

  // 完全复刻 ladder/run.ts 的 WeakMap 世代校验（原 r18 中 enrichTick 返回新对象会导致 api.valid 100% 为 false）。
  let streamEpoch = {};
  const tickEpochs = new WeakMap<LiveBookTick, object>();
  api.valid = tk => tickEpochs.get(tk) === streamEpoch;

  // 预加载 cachedContext，确保后续 context=null 的原始行情帧必然走 enrichTick 浅拷贝注入路径。
  await instance().refresh(true);

  let lastCtxRefresh = now();
  const feedTick = async (basisBp: number, dt = 1500) => {
    delay(dt);
    // 模拟生产态后台每 65s 保鲜 cachedContext，确保 320s 预热及后续开平仓全程命中 enrichTick 浅拷贝路径。
    if (now() - lastCtxRefresh >= 65_000) {
      await instance().backgroundTick();
      lastCtxRefresh = now();
    }
    const rawTick = makeBookTick(now(), basisBp, { context: null });
    tickEpochs.set(rawTick, streamEpoch);
    await instance().step(rawTick);
    // 绝不原地 mutate rawTick。
    assert.equal(rawTick.context, null);
    return instance().view();
  };

  let view = instance().view();
  for (let i = 0; i < 32; i++) {
    view = await feedTick(0, 10_000);
  }
  assert.equal(view.rolling.samples, 32);
  assert.equal(view.rolling.book, 'l2');
  assert.ok(view.rolling.fairBasisBp !== null);
  assert.ok(Math.abs(view.rolling.carryBph - 1.5) < 0.01, `expected carryBph ~1.5 from cachedContext, got ${view.rolling.carryBph}`);
  assert.ok(view.bands !== null);

  // 强信号开仓 + 回归平仓（依次穿过 step() 入口/盘口与 sendHot() 全部 api.valid(rawTick) 校验）。
  await feedTick(14, 2500);
  const opened = await feedTick(14, 600);
  assert.equal(opened.layers, 1);
  assert.equal(sim.orders().length, 1);

  const closed = await feedTick(0, 2500);
  assert.equal(closed.layers, 0);
  assert.equal(closed.cycles, 1);
  assert.equal(sim.orders().length, 2);

  // 1) step() 入口前发生断线/世代轮换：旧帧被丢弃且不发单。
  delay(7000);
  const staleRaw = makeBookTick(now(), 16, { context: null });
  tickEpochs.set(staleRaw, streamEpoch);
  streamEpoch = {};
  const samplesBefore = instance().view().rolling.samples;
  await instance().step(staleRaw);
  assert.equal(instance().view().rolling.samples, samplesBefore);
  assert.equal(sim.orders().length, 2);

  // 2) 签名期间发生世代轮换：sendHot(rawTick) 内 api.valid(rawTick) 必须拦截发单。
  await feedTick(16, 2500); // 首帧进入确认态
  const origSign = api.sign;
  api.sign = g => {
    streamEpoch = {};
    return origSign(g);
  };
  const aborted = await feedTick(16, 600);
  assert.equal(aborted.layers, 0);
  assert.equal(aborted.reason, 'stale');
  assert.equal(sim.orders().length, 2);
});

test('r19 P0 #2 回归：360 秒真实 requestBudget()（含主钱包 webData2=160、跨整点三层持仓与 ceil(rows/20) 附权）全程 waitFor(400)===0', async t => {
  const wireBudget = (
    ctx: ReturnType<typeof setup>,
    opts: { primaryWallet?: boolean; fundingAt?: number } = {},
  ) => {
    const budget = requestBudget(ctx.now);
    const agent = addressOf(ctx.sim.args().key).toLowerCase();
    const counts = new Map<string, number>();
    const origInfo = ctx.api.venue.info;
    ctx.api.venue.budget = budget;
    ctx.api.venue.info = async q => {
      const typ = String(q.type);
      budget.add(typ);
      counts.set(typ, (counts.get(typ) ?? 0) + 1);
      let res: unknown;
      if (typ === 'metaAndAssetCtxs') {
        const d = q.dex as Dex;
        res = [
          { universe: [{ name: `${d}:NVDA`, onlyIsolated: false, growthMode: 'enabled' }] },
          [{ markPx: '120', oraclePx: '120', funding: '0' }],
        ];
      } else if (opts.primaryWallet && typ === 'extraAgents') {
        res = [];
      } else if (opts.primaryWallet && typ === 'webData2') {
        res = { user: ctx.sim.user, agentAddress: agent, agentValidUntil: ctx.now() + 600_000 };
      } else if (typ === 'userFunding' && opts.fundingAt !== undefined && ctx.now() >= opts.fundingAt && ctx.sim.positions.xyz !== 0n) {
        res = [
          { time: opts.fundingAt, delta: { type: 'funding', coin: 'xyz:NVDA', szi: formatUnits(ctx.sim.positions.xyz), usdc: '0.001' } },
          { time: opts.fundingAt, delta: { type: 'funding', coin: 'io:NVDA', szi: formatUnits(ctx.sim.positions.io), usdc: '0.001' } },
        ];
      } else {
        res = await origInfo(q);
      }
      // 对齐 live/network.ts:80-81 的响应分页附权。
      if ((typ === 'userFillsByTime' || typ === 'userFunding') && Array.isArray(res) && res.length) {
        budget.add(typ, Math.ceil(res.length / 20));
      }
      return res;
    };
    ctx.api.verify = () => agentExpiry(ctx.api.venue.info, ctx.sim.user, agent, ctx.now);
    return { budget, counts };
  };

  // 1. 360 秒空仓稳态压测（每秒 housekeep + 每 16 秒 backgroundTick，含主钱包 webData2 160 权重 agentExpiry）
  const flatCtx = setup(t);
  const { budget: flatBudget, counts: flatCounts } = wireBudget(flatCtx, { primaryWallet: true });
  const flatApp = flatCtx.instance();
  const startFlat = flatCtx.now();

  for (let sec = 0; sec <= 360; sec++) {
    flatCtx.setNow(startFlat + sec * 1000);
    await flatApp.housekeep();
    if (sec > 0 && sec % 16 === 0) {
      await flatApp.backgroundTick();
    }
    const v = flatApp.view();
    assert.equal(flatBudget.waitFor(400), 0, `flat sec=${sec} waitFor(400)=${flatBudget.waitFor(400)}`);
    assert.equal(flatBudget.waitFor(180), 0, `flat sec=${sec} waitFor(180)=${flatBudget.waitFor(180)}`);
    assert.notEqual(v.reason, 'quota', `flat sec=${sec} hit quota`);
    assert.ok(v.checkedAt !== null && flatCtx.now() - v.checkedAt <= 28_000, `flat sec=${sec} stale checkedAt`);
  }
  assert.ok((flatCounts.get('webData2') ?? 0) >= 2, '主钱包 agentExpiry(webData2=160w) 必须按 180s 周期实际执行');
  assert.ok((flatCounts.get('perpDexs') ?? 0) >= 2, 'markets 必须按 180s 周期实际执行');
  assert.ok((flatCounts.get('userAbstraction') ?? 0) >= 5 && (flatCounts.get('userAbstraction') ?? 0) <= 8,
    `availability 360s 应约 6 次，实际 ${flatCounts.get('userAbstraction')}`);
  assert.ok((flatCounts.get('metaAndAssetCtxs') ?? 0) >= 10, 'pairContext 必须按 65s 周期实际执行');
  assert.ok((flatCounts.get('userFillsByTime') ?? 0) >= 10 && (flatCounts.get('userFillsByTime') ?? 0) <= 16,
    `quiet 360s 应约 11 次，实际 ${flatCounts.get('userFillsByTime')}`);

  // 2. 预算保护门限验证：推进超过 MARKETS_REFRESH_MS(180s) 使四类非关键缓存全部到期，
  //    注入突发权重使剩余余量 580（< BG_BUDGET_RESERVE 600 且 > 400），验证 markets/funds/context/quiet 全部主动让路。
  const guardCtx = setup(t);
  const { budget: guardBudget, counts: guardCounts } = wireBudget(guardCtx);
  const guardApp = guardCtx.instance();
  await guardApp.housekeep(); // t=0: 初始化全部缓存
  // 推进 181s 后在预算紧缺状态下仅刷新 verify（阻止 markets/funds/context 刷新），再推进 65s 清空旧窗口：
  // 此时 inspected 仅 65s（未到期），而 markets(246s)/funds(246s)/context(246s)/quiet(从未执行) 全部超期！
  guardCtx.delay(181_000);
  for (let i = 0; i < 24; i++) guardBudget.add('meta'); // +480 -> waitFor(600) > 0
  await guardApp.housekeep();
  guardCtx.delay(65_000);
  for (let i = 0; i < 24; i++) guardBudget.add('meta'); // +480 -> 剩余 580: waitFor(400)===0, waitFor(600)>0
  assert.equal(guardBudget.waitFor(400), 0);
  assert.ok(guardBudget.waitFor(600) > 0);
  const beforeNonCrit = {
    markets: guardCounts.get('perpDexs') ?? 0,
    funds: guardCounts.get('userAbstraction') ?? 0,
    ctx: guardCounts.get('metaAndAssetCtxs') ?? 0,
    quiet: guardCounts.get('userFillsByTime') ?? 0,
  };
  await guardApp.backgroundTick();
  assert.equal(guardCounts.get('perpDexs') ?? 0, beforeNonCrit.markets, '超期 markets 必须受 BG_BUDGET_RESERVE=600 保护让路');
  assert.equal(guardCounts.get('userAbstraction') ?? 0, beforeNonCrit.funds, '超期 funds 必须受 BG_BUDGET_RESERVE=600 保护让路');
  assert.equal(guardCounts.get('metaAndAssetCtxs') ?? 0, beforeNonCrit.ctx, '超期 context 必须受 BG_BUDGET_RESERVE=600 保护让路');
  assert.equal(guardCounts.get('userFillsByTime') ?? 0, beforeNonCrit.quiet, '超期 quiet 必须受 BG_BUDGET_RESERVE=600 保护让路');
  assert.equal(guardBudget.waitFor(400), 0);

  // 3. 360 秒跨 UTC 整点三层持仓稳态压测（主钱包 webData2=160 + ceil(rows/20) 附权 + 整点 settle 缓存 + 满仓跳过 refreshFunds）
  const baseHour = 1_800_000_000_000;
  const settleHour = baseHour + 3_600_000;
  const holdCtx = setup(t, { startTime: baseHour + 47 * 60_000 });
  const { budget: holdBudget, counts: holdCounts } = wireBudget(holdCtx, { primaryWallet: true, fundingAt: settleHour });
  await holdCtx.warm();
  assert.equal((await holdCtx.open(18)).layers, 1);
  assert.equal((await holdCtx.open(18)).layers, 2);
  assert.equal((await holdCtx.open(18)).layers, 3);
  // 推进至 :58:30（跳过开仓突发 65s 窗口），随后 360s 跨过 UTC 整点至 +1:04:30。
  holdCtx.setNow(settleHour - 90_000);
  const holdApp = holdCtx.instance();
  const startHold = holdCtx.now();
  const fundsBeforeHold = holdCounts.get('userAbstraction') ?? 0;
  for (let sec = 0; sec <= 360; sec++) {
    holdCtx.setNow(startHold + sec * 1000);
    await holdApp.housekeep();
    if (sec > 0 && sec % 16 === 0) {
      await holdApp.backgroundTick();
    }
    const v = holdApp.view();
    assert.equal(holdBudget.waitFor(400), 0, `hold-3L cross-hour sec=${sec} waitFor(400)=${holdBudget.waitFor(400)}`);
    assert.equal(holdBudget.waitFor(180), 0, `hold-3L cross-hour sec=${sec} waitFor(180)=${holdBudget.waitFor(180)}`);
    assert.notEqual(v.reason, 'quota', `hold-3L cross-hour sec=${sec} hit quota`);
    assert.equal(v.layers, 3);
  }
  assert.equal(holdCounts.get('userFunding'), 1, '跨整点后同一小时 settle() 必须命中缓存，仅查 1 次 userFunding');
  assert.ok((holdCounts.get('webData2') ?? 0) >= 2, '跨整点持仓期间主钱包 webData2(160w) 必须实际执行');
  assert.equal(holdCounts.get('userAbstraction') ?? 0, fundsBeforeHold, '满仓 3 层期间后台不得重复刷新 availability');
});

test('r19 复审 P1 #2 & P2 回归：150ms 网络 RTT 下后台 16s 零漏刷不跌落热路径；fundsPending 去重与 fundsSeq++ 防旧响应覆写', async t => {
  // 1. 模拟真实 150ms 网络 RTT：验证 ACCOUNT_DUE_MS 宽容窗确保 360s 内每次 16s backgroundTick 稳定刷新 checked，
  //    step() 热路径零次触发同步 reconcile()，状态绝不闪现 checking。
  const rttCtx = setup(t);
  const origInfo = rttCtx.api.venue.info;
  let caller: 'none' | 'bg' | 'hk' | 'step' = 'none';
  let bgPositions = 0, hkPositions = 0, stepPositions = 0;
  rttCtx.api.venue.info = async q => {
    if (q.type === 'clearinghouseState' && q.dex === 'xyz') {
      if (caller === 'bg') bgPositions++;
      else if (caller === 'hk') hkPositions++;
      else if (caller === 'step') stepPositions++;
      rttCtx.delay(150); // 模拟 150ms REST RTT，导致 checked 打戳为 T + 150ms
    }
    return origInfo(q);
  };
  const rttApp = rttCtx.instance();
  const tStart = rttCtx.now();
  // t=0 冷启动核账
  caller = 'hk';
  await rttApp.housekeep();
  caller = 'none';
  assert.equal(hkPositions, 1);

  for (let sec = 1; sec <= 360; sec++) {
    rttCtx.setNow(tStart + sec * 1000);
    if (sec % 16 === 0) {
      caller = 'bg';
      await rttApp.backgroundTick();
      caller = 'none';
    }
    caller = 'hk';
    await rttApp.housekeep();
    caller = 'none';
    caller = 'step';
    await rttApp.step(makeBookTick(rttCtx.now(), 0));
    caller = 'none';
    assert.notEqual(rttApp.view().state, 'checking', `sec=${sec} 不得跌落 checking`);
  }
  assert.equal(bgPositions, Math.floor(360 / 16), '每次 16s backgroundTick 在 150ms RTT 下均须命中刷新');
  assert.equal(stepPositions, 0, 'step() 热路径绝不可跌落同步 reconcile()');
  assert.equal(hkPositions, 1, '除 t=0 冷启动外 housekeep() 不得接管账户刷新');

  // 2. fundsPending 在途去重 + sendHot fundsSeq++ 防发单前慢速旧响应覆写发单后新余额。
  const raceCtx = setup(t);
  await raceCtx.warm();
  let releaseStaleFunds!: () => void;
  let staleFundsStarted!: () => void;
  const onStaleStart = new Promise<void>(r => { staleFundsStarted = r; });
  let fundsCalls = 0;
  const origRaceInfo = raceCtx.api.venue.info;
  raceCtx.api.venue.info = async q => {
    if (q.type === 'spotClearinghouseState') {
      fundsCalls++;
      if (fundsCalls === 1) {
        // 第 1 次（发单前后台非 force）：挂起并在发单完成后返回极低过期余额 5 USDC（若误覆写将导致下一笔开仓报 limit）
        staleFundsStarted();
        await new Promise<void>(r => { releaseStaleFunds = r; });
        return { balances: [{ coin: 'USDC', token: 0, total: '5', hold: '0' }] };
      }
      // 第 2 次（发单后 force=true）：立即返回正常充足余额 945 USDC
      return { balances: [{ coin: 'USDC', token: 0, total: '950', hold: '5' }] };
    }
    return origRaceInfo(q);
  };

  // 先推进 65s 让 funds 到期，启动后台非 force refreshFunds(false) 并挂起在途
  raceCtx.delay(65_000);
  const bgPromise = raceCtx.instance().backgroundTick();
  await onStaleStart;
  assert.equal(fundsCalls, 1);

  // 在途期间调用 housekeep()：必须命中 fundsPending 去重，不再发起重复 availability 请求
  await raceCtx.instance().housekeep();
  assert.equal(fundsCalls, 1, 'fundsPending 在途期间不得发起重复非 force availability 请求');

  // 触发真实第 1 档开仓：sendHot 递增 fundsSeq++ 并在成交后立刻触发 refreshFunds(true)（fundsCalls -> 2，写入 945 USDC）
  const l1 = await raceCtx.open(18);
  assert.equal(l1.layers, 1);
  assert.ok(fundsCalls >= 2, '发单后 force=true refreshFunds 不得被旧 fundsPending 短路');

  // 此时放行发单前慢速旧响应（5 USDC）：必须被 fundsSeq 校验丢弃，绝不覆写发单后 945 USDC
  releaseStaleFunds();
  await bgPromise;

  // 验证 cachedFunds 仍为 945 USDC（第 2 档正常开仓成功，未被 5 USDC 阻断为 limit）
  const l2 = await raceCtx.open(18);
  assert.equal(l2.layers, 2, '发单前慢速旧 refreshFunds 响应绝不可覆写发单后新余额');
});

test('r20 #1 回归：reconcile() 瞬时缺数冷却退避且不锁死 uncertain；硬冲突立即锁定 uncertain 并退避', async t => {
  // 1. 瞬时缺数（orderStatus=null / clearinghouseState 缺失）触发 1s/2s/4s/8s 冷却且绝不误锁 stop='uncertain'
  const ctx = setup(t);
  await ctx.warm();
  let orderStatusNull = false;
  let posUnavailable = false;
  let orderStatusQueries = 0;
  let posQueries = 0;
  const origInfo = ctx.api.venue.info;
  ctx.api.venue.info = async q => {
    if (q.type === 'orderStatus') {
      orderStatusQueries++;
      if (orderStatusNull) throw Error('INFO_UNAVAILABLE');
    }
    if (q.type === 'clearinghouseState') {
      posQueries++;
      if (posUnavailable) throw Error('INFO_UNAVAILABLE');
    }
    return origInfo(q);
  };

  assert.equal((await ctx.open(14)).layers, 1);

  // 推进 21s 使常规周期核账触发，此时双腿均瞬时缺数；已终态订单命中 Fix-10 terminalOrders 缓存（零新增 orderStatus），posQueries 体现 1s/2s/4s 退避
  orderStatusNull = true;
  posUnavailable = true;
  ctx.delay(21_000);
  const queriesBefore = orderStatusQueries;
  const posBefore = posQueries;
  const firstFail = await ctx.tick(12, 100);
  assert.equal(firstFail.reason, 'unknown');
  assert.equal(ctx.log.read().stop, null, '瞬时缺数绝不可误锁 stop=uncertain');
  assert.equal(orderStatusQueries, queriesBefore, '已终态订单应命中 Fix-10 缓存跳过 orderStatus');
  assert.equal(posQueries, posBefore + 2);

  // 1s 冷却期内连续来 5 帧 100ms WS 行情：必须命中冷却门控，不重入 reconcile 也不触发 uncertain
  for (let i = 0; i < 5; i++) {
    const r = await ctx.tick(12, 100);
    assert.equal(r.reason, 'unknown');
    assert.equal(ctx.log.read().stop, null);
  }
  assert.equal(posQueries, posBefore + 2, '1s 冷却期内不得重入 reconcile');

  // 第 2 次（+1100ms -> 进入 2s 退避）与第 3 次（+2100ms -> 进入 4s 退避）：仍不锁 uncertain
  await ctx.tick(12, 1100);
  assert.equal(posQueries, posBefore + 4);
  await ctx.tick(12, 1500); // 仍在 2s 冷却内
  assert.equal(posQueries, posBefore + 4);
  await ctx.tick(12, 700); // 跨越 2s
  assert.equal(posQueries, posBefore + 6);
  assert.equal(ctx.log.read().stop, null);

  // 接口恢复后等待冷却结束（4s），reconcile 自动收敛并平仓归零
  orderStatusNull = false;
  posUnavailable = false;
  const closed = await ctx.tick(0, 4500);
  assert.equal(closed.layers, 0);
  assert.equal(closed.cycles, 1);
  assert.equal(ctx.log.read().stop, null);

  // 2. 硬冲突（如成交推送与历史不一致 inconsistentPush / DUPLICATE_TRADE）必须立即锁 stop='uncertain' 且受退避门控
  const hardCtx = setup(t);
  await hardCtx.warm();
  let polluted = false;
  hardCtx.api.venue.feed.polluted = () => polluted;
  assert.equal((await hardCtx.open(14)).layers, 1);

  polluted = true;
  hardCtx.delay(21_000);
  const hardFail = await hardCtx.tick(12, 100);
  assert.equal(hardFail.reason, 'uncertain');
  assert.equal(hardFail.state, 'attention');
  assert.equal(hardCtx.log.read().stop, 'uncertain', '硬冲突必须立即锁定 stop=uncertain');
});

test('r20 #2 回归：uncertain 证明终态闭环归零与结算后自愈清除；跨整点缺资费、WAL 无 cycle、partial 与 loss 永不误清', async t => {
  // 1. 丢回执 + 零成交（miss）-> sendHot 后立即 reconcile 证明闭环零成交，自愈清除 uncertain
  const zeroCtx = setup(t);
  await zeroCtx.warm();
  zeroCtx.sim.state.mode = 'miss';
  zeroCtx.sim.state.loseAck = true;
  const afterZero = await zeroCtx.open(14);
  assert.equal(afterZero.layers, 0);
  assert.equal(zeroCtx.log.read().stop, null, '零成交丢回执证明终态闭环后必须自动解除 uncertain');

  // 2. 丢回执 + 成交持仓跨整点，未取得整点资费（FUNDING_PENDING）时不清除，资费到齐平仓后自动自愈
  const baseHour = 1_800_000_000_000;
  const settleHour = baseHour + 3_600_000;
  const healCtx = setup(t, { startTime: baseHour + 47 * 60_000 });
  let allowFunding = false;
  let entryQty = { xyz: 0n, io: 0n };
  const origInfo = healCtx.api.venue.info;
  healCtx.api.venue.info = async q => {
    if (healCtx.sim.positions.xyz !== 0n && entryQty.xyz === 0n) {
      entryQty = { xyz: healCtx.sim.positions.xyz, io: healCtx.sim.positions.io };
    }
    if (q.type === 'userFunding' && healCtx.now() >= settleHour && entryQty.xyz !== 0n) {
      if (!allowFunding) return [];
      return [
        { time: settleHour + 100, delta: { type: 'funding', coin: 'xyz:NVDA', szi: formatUnits(entryQty.xyz), usdc: '0.001' } },
        { time: settleHour + 100, delta: { type: 'funding', coin: 'io:NVDA', szi: formatUnits(entryQty.io), usdc: '0.001' } },
      ];
    }
    return origInfo(q);
  };
  await healCtx.warm(32, 10_000);
  healCtx.sim.state.loseAck = true;
  assert.equal((await healCtx.open(14)).reason, 'uncertain');
  assert.equal(healCtx.log.read().stop, 'uncertain');
  healCtx.sim.state.loseAck = false;

  // 跨整点先平仓：此时资金费未落地（FUNDING_PENDING），必须保持 stop='uncertain' 且 state='attention'
  healCtx.setNow(settleHour + 2 * 60_000);
  const pendingSettle = await healCtx.tick(0, 2500);
  assert.equal(pendingSettle.reason, 'uncertain');
  assert.equal(healCtx.log.read().stop, 'uncertain', '未结清整点资金费时绝不能提前解除 uncertain');

  // 资金费落地后下一次核账自动自愈并允许新轮开仓
  allowFunding = true;
  await healCtx.tick(0, 2500);
  assert.equal(healCtx.log.read().stop, null);
  assert.equal(healCtx.instance().view().reason, 'ready');
  await healCtx.warm(32, 10_000);
  assert.equal((await healCtx.open(16)).layers, 1, '自愈后必须允许正常开仓');

  // 3. 耗尽 MAX_RESCUES 锁定的 partial 与 loss 永久停新绝不因后续核账或归零而解除
  const partialCtx = setup(t);
  await partialCtx.warm();
  partialCtx.sim.state.mode = 'one';
  await partialCtx.open(12);
  partialCtx.sim.state.mode = 'rejectExit';
  for (let i = 0; i < 5; i++) await partialCtx.tick(0, 2500);
  assert.equal(partialCtx.log.read().stop, 'partial');
  partialCtx.delay(25_000);
  await partialCtx.instance().housekeep();
  assert.equal(partialCtx.log.read().stop, 'partial');

  const lossCtx = setup(t);
  await lossCtx.warm();
  lossCtx.sim.state.loss = true;
  await lossCtx.open(12);
  await lossCtx.tick(0, 2500);
  assert.equal(lossCtx.log.read().stop, 'loss');
  lossCtx.delay(25_000);
  await lossCtx.instance().housekeep();
  assert.equal(lossCtx.log.read().stop, 'loss');

  // 4. WAL 损坏行导致 stop='uncertain' 且 cycle===null 时绝不自动自愈
  const walCtx = setup(t);
  walCtx.log.appendWal({ nonce: walCtx.now(), action: 'open', side: 'buyXyz', group: {} as Group });
  const badState = walCtx.log.read();
  assert.equal(badState.stop, 'uncertain');
  assert.equal(badState.cycle, null);
  walCtx.log.save(badState);
  walCtx.restart();
  await walCtx.instance().housekeep();
  assert.equal(walCtx.instance().view().reason, 'uncertain');
  assert.equal(walCtx.log.read().stop, 'uncertain');
});

test('r20 #3 回归：INFO_UNAVAILABLE/OLD_POSITION 映射 network、NOT_FLAT/RECENT_ACTIVITY 映射 external、GUARD_TIMEOUT 与轻微 CLOCK 优雅等待', async t => {
  const ctx = setup(t);
  await ctx.warm();
  const v0 = ctx.instance().view();
  assert.equal(v0.reason, 'ready');
  assert.ok(v0.cashUsdc !== null && v0.checkedAt !== null);

  // 1. INFO_UNAVAILABLE 与 OLD_POSITION -> network（45s 内保留有效现金与最近核账时间戳，不误落 blocked）
  let infoMode: 'ok' | 'unavailable' | 'oldPos' | 'notFlat' = 'ok';
  const origInfo = ctx.api.venue.info;
  ctx.api.venue.info = async q => {
    if (q.type === 'clearinghouseState') {
      if (infoMode === 'unavailable') throw Error('INFO_UNAVAILABLE');
      if (infoMode === 'oldPos') return { time: ctx.now() - 10_000, assetPositions: [] };
      if (infoMode === 'notFlat') return { time: ctx.now(), assetPositions: [{ position: { coin: 'xyz:NVDA', szi: '0.1' } }] };
    }
    return origInfo(q);
  };
  ctx.delay(21_000);
  await ctx.instance().housekeep(); // 刷新 checked 至当前时刻
  infoMode = 'unavailable';
  ctx.delay(21_000);
  await ctx.instance().housekeep();
  const netView = ctx.instance().view();
  assert.equal(netView.state, 'attention');
  assert.equal(netView.reason, 'network');
  assert.equal(netView.cashUsdc, 0, 'network 故障必须保留既有有效 totals');
  assert.ok(netView.checkedAt !== null);

  infoMode = 'oldPos';
  ctx.delay(2_500);
  await ctx.instance().housekeep();
  assert.equal(ctx.instance().view().reason, 'network');
  assert.equal(ctx.instance().view().cashUsdc, 0);

  // 2. NOT_FLAT 与 RECENT_ACTIVITY -> external（保留 totals 且不误落 blocked）
  infoMode = 'notFlat';
  ctx.delay(3_000);
  await ctx.instance().housekeep();
  assert.equal(ctx.instance().view().reason, 'external');
  assert.equal(ctx.instance().view().state, 'attention');
  assert.equal(ctx.instance().view().cashUsdc, 0);

  infoMode = 'ok';
  ctx.delay(21_000);
  await ctx.instance().housekeep();
  assert.equal(ctx.instance().view().reason, 'ready');

  // 3. 轻微 CLOCK 回拨（<= 10s）优雅等待，不落入 blocked 且保留内存 totals；超过 10s 报 blocked
  const beforeRollback = ctx.now();
  ctx.setNow(beforeRollback - 4000);
  await ctx.instance().housekeep();
  const rbView = ctx.instance().view();
  assert.equal(rbView.reason, 'checking');
  assert.notEqual(rbView.reason, 'blocked');
  assert.equal(rbView.checkedAt, null, '回拨期间不输出未来 checkedAt 以保持 publicExecution 兼容');
  // 时钟追平后无需重跑核账即可恢复 ready 与保留的 cashUsdc
  ctx.setNow(beforeRollback + 1500);
  assert.equal(ctx.instance().view().cashUsdc, 0);
  await ctx.instance().housekeep();
  assert.equal(ctx.instance().view().reason, 'ready');
  assert.equal(ctx.instance().view().cashUsdc, 0);
  // 严重时钟回拨（> 10s）必须落入 blocked
  ctx.setNow(beforeRollback - 20_000);
  await ctx.instance().housekeep();
  assert.equal(ctx.instance().view().reason, 'blocked');
  assert.equal(ctx.instance().view().checkedAt, null);

  // 4. GUARD_TIMEOUT 前 4 次映射 checking 且保留 totals，第 5 次升级 blocked
  const gCtx = setup(t);
  await gCtx.warm();
  let guardMode: 'ok' | 'timeout' | 'oldWriter' = 'timeout';
  gCtx.api.guard = () => {
    if (guardMode === 'timeout') throw Error('GUARD_TIMEOUT');
    if (guardMode === 'oldWriter') throw Error('OLD_WRITER');
  };
  for (let i = 1; i <= 4; i++) {
    gCtx.delay(i === 1 ? 21_000 : 2_500);
    await gCtx.instance().housekeep();
    assert.equal(gCtx.instance().view().reason, 'checking', `第 ${i} 次 GUARD_TIMEOUT 应保持 checking`);
    assert.equal(gCtx.instance().view().cashUsdc, 0);
  }
  gCtx.delay(2_500);
  await gCtx.instance().housekeep();
  assert.equal(gCtx.instance().view().reason, 'blocked', '连续 5 次 GUARD_TIMEOUT 应升级 blocked');
  assert.equal(gCtx.instance().view().checkedAt, null);

  guardMode = 'ok';
  gCtx.delay(21_000);
  await gCtx.instance().housekeep();
  assert.equal(gCtx.instance().view().reason, 'ready');
  guardMode = 'oldWriter';
  gCtx.delay(21_000);
  await gCtx.instance().housekeep();
  assert.equal(gCtx.instance().view().reason, 'blocked', '真实 OLD_WRITER 必须立即 blocked');
});

test('r20 #4 回归：guard() 兼容旧 DEX not-found / masked，拦截活跃旧进程，并识别超时复试', async () => {
  const loadedOk = ['LoadState=loaded', 'ActiveState=inactive', 'SubState=dead', 'MainPID=0', 'ControlPID=0', 'User=trading-platform-dex'].join('\n');
  const notFoundOk = ['LoadState=not-found', 'ActiveState=inactive', 'SubState=dead', 'MainPID=0', 'ControlPID=0', 'User='].join('\n');
  const maskedOk = ['LoadState=masked', 'ActiveState=inactive', 'SubState=dead', 'MainPID=0', 'ControlPID=0', 'User='].join('\n');
  assert.equal(isOldDexStopped(0, loadedOk, 1), true);
  assert.equal(isOldDexStopped(0, notFoundOk, 1), true);
  assert.equal(isOldDexStopped(0, maskedOk, 1), true);
  assert.equal(isOldDexStopped(0, notFoundOk, 2, 2), true);
  assert.equal(isOldDexStopped(0, notFoundOk, 2, 0), false);
  assert.equal(isOldDexStopped(0, notFoundOk, 0), false);
  assert.equal(isOldDexStopped(0, maskedOk.replace('MainPID=0', 'MainPID=42'), 1), false);
  assert.equal(isOldDexStopped(0, loadedOk.replace('ActiveState=inactive', 'ActiveState=active'), 1), false);
  assert.equal(isOldDexStopped(0, loadedOk.replace('User=trading-platform-dex', 'User=root'), 1), false);

  // 偶发 GUARD_TIMEOUT 自动快速复试 1 次成功；连续超时抛 GUARD_TIMEOUT；真实活跃旧进程抛 OLD_WRITER
  let attempt = 0;
  await guard(undefined, async file => {
    attempt++;
    if (attempt === 1) throw Error('GUARD_TIMEOUT');
    if (file.endsWith('systemctl')) return { code: 0, stdout: notFoundOk };
    return { code: 1, stdout: '' };
  });
  assert.ok(attempt >= 3);

  await assert.rejects(() => guard(undefined, async () => { throw Error('GUARD_TIMEOUT'); }), /GUARD_TIMEOUT/);
  await assert.rejects(() => guard(undefined, async file =>
    file.endsWith('systemctl') ? { code: 0, stdout: notFoundOk } : { code: 0, stdout: '1234\n' }), /OLD_WRITER/);
});

test('r20 #5 回归：WS onStuck 进程内重建、SIGN_TIMEOUT 存活不误杀重建、actRescue() STALE_BOOK 退避且不扣减次数', async t => {
  // 1. startManagedStream 在 onStuck 时隔离旧回调并进程内重建
  const events: string[] = [];
  const booksSeen: number[] = [];
  let resets = 0;
  const launches: Array<{ emit: (r: Record<string, unknown>) => void; stuck: () => void; onBook: (tk: LiveBookTick) => void; closed: boolean }> = [];
  const closeManaged = startManagedStream({
    rebuildDelayMs: 20,
    onEvent: e => events.push(String(e.kind)),
    onBook: tk => booksSeen.push(tk.observedAt),
    onReset: () => { resets++; },
    log: line => events.push(line),
    openStream: ((_ref, emit, onStuck, _m, _c, opts) => {
      const entry = { emit, stuck: onStuck!, onBook: opts!.onBook!, closed: false };
      launches.push(entry);
      return () => { entry.closed = true; };
    }) as typeof import('../src/reference-stream.ts').startStream,
  });
  t.after(() => closeManaged());

  assert.equal(launches.length, 1);
  launches[0].onBook(makeBookTick(1000, 0));
  assert.deepEqual(booksSeen, [1000]);

  // 触发第 1 次 onStuck：立即关闭旧流、忽略旧流迟到事件、通知 reset 并重建第 2 条流
  launches[0].stuck();
  assert.equal(launches[0].closed, true);
  assert.equal(resets, 1);
  launches[0].onBook(makeBookTick(1001, 0));
  launches[0].emit({ kind: 'disconnect' });
  assert.deepEqual(booksSeen, [1000]);
  await new Promise(r => setTimeout(r, 50));
  assert.equal(launches.length, 2);
  launches[1].onBook(makeBookTick(2000, 0));
  assert.deepEqual(booksSeen, [1000, 2000]);
  closeManaged();
  assert.equal(launches[1].closed, true);

  // 2. SIGN_TIMEOUT 先核验子进程存活：前 2 次超时保持 alive 且不 respawn（抛出 STALE_BOOK），第 3 次才重建
  const signerPath = fileURLToPath(new URL('../ladder/signer.ts', import.meta.url));
  let spawnCount = 0;
  let timeoutBudget = 2;
  const supLogs: string[] = [];
  const sup = await createSignerSupervisor(signerPath, '0x' + '1'.repeat(40), {
    maxRestarts: 3,
    backoffMs: [5, 5, 5],
    maxTimeoutsBeforeRespawn: 3,
    onEvent: code => supLogs.push(code),
    spawnClient: async () => {
      spawnCount++;
      return {
        alive: () => true,
        pid: () => 10_000 + spawnCount,
        close: () => {},
        async sign() {
          if (timeoutBudget-- > 0) throw Error('SIGN_TIMEOUT');
          return { ok: true };
        },
      };
    },
  });
  t.after(() => sup.close());
  const makeGroup = (): Group => {
    const nonce = Date.now();
    return {
      seq: 1, kind: 'entry', nonce, expiresAfter: nonce + 3000,
      orders: [
        { dex: 'xyz', asset: 130001, buy: true, size: '0.09', price: '120.05', reduceOnly: false, cloid: '0x' + '1'.repeat(32) },
        { dex: 'io', asset: 120001, buy: false, size: '0.09', price: '120.06', reduceOnly: false, cloid: '0x' + '2'.repeat(32) },
      ],
    };
  };
  await assert.rejects(() => sup.sign(makeGroup()), /STALE_BOOK/);
  await assert.rejects(() => sup.sign(makeGroup()), /STALE_BOOK/);
  assert.equal(sup.restarts(), 0, '存活子进程前 2 次 SIGN_TIMEOUT 不得触发重建');
  assert.ok(await sup.sign(makeGroup()));
  assert.equal(sup.restarts(), 0);
  // 连续 3 次 SIGN_TIMEOUT 才重建
  timeoutBudget = 4;
  await assert.rejects(() => sup.sign(makeGroup()), /STALE_BOOK/);
  await assert.rejects(() => sup.sign(makeGroup()), /STALE_BOOK/);
  await assert.rejects(() => sup.sign(makeGroup()), /STALE_BOOK/);
  assert.equal(sup.restarts(), 1);
  assert.ok(supLogs.includes('SIGN_TIMEOUT_ALIVE'));
  assert.ok(supLogs.includes('SIGN_TIMEOUT_RESPAWN'));

  // 3. actRescueOnce() 遇到 STALE_BOOK 时不落入 blocked（保留 checkedAt/xyzQty）且不扣减 rescues 上限
  const rescueLogs: string[] = [];
  const rCtx = setup(t);
  const origRescueSign = rCtx.api.sign;
  let forceStaleSign = false;
  const rApp = engine(rCtx.log.read(), {
    ...rCtx.api,
    sign: g => { if (forceStaleSign) throw Error('STALE_BOOK'); return origRescueSign(g); },
    log: line => rescueLogs.push(line),
  });
  for (let i = 0; i < 32; i++) {
    rCtx.delay(10_000);
    await rApp.step(makeBookTick(rCtx.now(), 0));
  }
  rCtx.sim.state.mode = 'one';
  rCtx.delay(2500);
  await rApp.step(makeBookTick(rCtx.now(), 12));
  rCtx.delay(600);
  await rApp.step(makeBookTick(rCtx.now(), 12));
  assert.equal(rCtx.log.read().stop, null);
  assert.equal(rCtx.log.read().cycle?.intent.halt, true);
  assert.equal(rCtx.log.read().cycle?.rescues, 0);

  forceStaleSign = true;
  rCtx.delay(300);
  await rApp.housekeep();
  assert.equal(rApp.view().state, 'attention');
  assert.ok(rApp.view().checkedAt !== null && rApp.view().xyzQty !== null, 'actRescueOnce STALE_BOOK 不得误抹空 checked/totals 落入 blocked');
  assert.ok(rescueLogs.some(l => l.includes('STALE_BOOK')) && !rescueLogs.some(l => l.includes('to=blocked')));
  assert.equal(rCtx.log.read().cycle?.rescues, 0, '未发单不得扣减 rescues');

  // 恢复签名后等待退避冷却，剩余全部 rescues 额度仍可顺利完成只减平仓并自动恢复
  forceStaleSign = false;
  rCtx.delay(1500);
  await rApp.housekeep();
  assert.equal(rCtx.sim.positions.xyz, 0n);
  assert.equal(rCtx.log.read().cycle, null);
  assert.equal(rCtx.log.read().stop, null);
});

test('r20 #6 回归：脱敏去重日志、阻塞期视图行情保鲜、diagnoseStore 与 clearUncertain 边界', async t => {
  // 1. 阻塞/停新期 api.valid(rawTick) 仍刷新视图 sourceAt，且脱敏日志绝不泄露 0x 地址
  const logs: string[] = [];
  const ctx = setup(t);
  ctx.api.log = line => logs.push(line);
  // 重建挂载 log 的 engine 实例
  const app = engine(ctx.log.read(), { ...ctx.api, log: line => logs.push(line) });
  await app.housekeep();
  ctx.flags.stopped = false; // 触发 OLD_WRITER -> blocked
  ctx.delay(21_000);
  await app.housekeep();
  assert.equal(app.view().reason, 'blocked');

  const validTick = makeBookTick(ctx.now(), 5);
  await app.step(validTick);
  const blockedView = app.view();
  assert.equal(blockedView.reason, 'blocked');
  assert.equal(blockedView.rolling.sourceAt, Math.min(validTick.aAt, validTick.bAt), 'blocked 期间有效 WS 帧必须持续刷新视图 sourceAt');
  assert.ok(logs.some(l => l.includes('OLD_WRITER')), '必须输出脱敏原因日志');
  for (const l of logs) assert.doesNotMatch(l, /0x[0-9a-fA-F]{6,}/, '日志绝不可泄露地址/私钥/cloid');

  // 2. diagnoseStore 与 clearUncertain：仅空 WAL + cycle===null + uncertain + 高于停开线可原子解除，绝不放行 partial/loss/WAL/活跃轮次
  const dir = mkdtempSync(join(tmpdir(), 'ladder-recover-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const identity = 'recover-id';
  const storeLogs: string[] = [];
  const store = journal(dir, identity, { log: line => storeLogs.push(line) });
  store.init();
  t.after(() => store.close());

  const d0 = diagnoseStore(dir, identity);
  assert.equal(d0.ok, true);
  assert.equal(d0.canClearUncertain, false);
  assert.ok(d0.blockers.includes('NOT_STOPPED'));
  assert.throws(() => clearUncertain(dir, identity), /NOT_UNCERTAIN/);

  // 模拟可恢复的 stop='uncertain' 且无 WAL、cycle===null
  const s = store.read();
  s.stop = 'uncertain';
  s.cycles = 4;
  store.save(s);
  const d1 = diagnoseStore(dir, identity);
  assert.equal(d1.canClearUncertain, true);
  assert.deepEqual(d1.blockers, []);
  const cleared = clearUncertain(dir, identity, line => storeLogs.push(line));
  assert.equal(cleared.cleared, true);
  assert.equal(cleared.cycles, 4);
  assert.equal(store.read().stop, null);
  assert.ok(storeLogs.some(l => l.includes('UNCERTAIN_CLEARED')));

  // WAL 非空时必须拒绝解除
  const s2 = store.read();
  s2.stop = 'uncertain';
  store.save(s2);
  writeFileSync(join(dir, 'intent.wal'), 'corrupt\n');
  assert.equal(diagnoseStore(dir, identity).canClearUncertain, false);
  assert.throws(() => clearUncertain(dir, identity), /WAL_NOT_EMPTY/);
  writeFileSync(join(dir, 'intent.wal'), '');

  // partial 与 loss 永久锁存，绝不放行
  for (const perm of ['partial', 'loss'] as const) {
    const sp = store.read();
    sp.stop = perm;
    store.save(sp);
    assert.equal(diagnoseStore(dir, identity).canClearUncertain, false);
    assert.throws(() => clearUncertain(dir, identity), /STOP_PERMANENT/);
  }
});

test('r20 审查回归：SETTLEMENT_PENDING 退避递增、ACK_FILL_MISMATCH 分级、畸形帧不推高 sourceAt 与签名超时重试计数', async t => {
  // 1. P1: SETTLEMENT_PENDING（userFunding 缺失）在 p.proven 后仍按 1s -> 2s -> 4s 退避，绝不每秒打满
  const baseNow = 1_800_000_000_000;
  const nearHourStart = Math.ceil(baseNow / 3_600_000) * 3_600_000 - 33 * 10_000; // 使 warm(32) 恰好停在 :59:50
  const settleCtx = setup(t, { startTime: nearHourStart, config: { preHourNoOpenMin: 0 } });
  await settleCtx.warm();
  let fundingFail = true;
  let infoCalls = 0;
  let settleHour = 0;
  let entryQty = { xyz: 0n, io: 0n };
  const origInfo = settleCtx.api.venue.info;
  settleCtx.api.venue.info = async (q: Record<string, unknown>) => {
    infoCalls++;
    if (q.type === 'userFunding') {
      if (fundingFail) throw Error('INFO_UNAVAILABLE');
      return [
        { time: settleHour + 100, delta: { type: 'funding', coin: 'xyz:NVDA', szi: formatUnits(entryQty.xyz), usdc: '0.001' } },
        { time: settleHour + 100, delta: { type: 'funding', coin: 'io:NVDA', szi: formatUnits(entryQty.io), usdc: '0.001' } },
      ];
    }
    return origInfo(q);
  };
  await settleCtx.open(12, 2500); // 在 :59:53.1 开仓并更新 checked
  entryQty = { xyz: settleCtx.sim.positions.xyz, io: settleCtx.sim.positions.io };
  settleHour = Math.ceil(settleCtx.now() / 3_600_000) * 3_600_000;
  const afterHour = settleHour + 500;
  settleCtx.delay(afterHour - settleCtx.now()); // 仅跨 ~7.5s (< 20s) 进入整点后 :00:00.5
  await settleCtx.tick(0, 2500); // 在 :00:03 平仓并触发 1 次 post-trade reconcile -> 进入 1s 退避
  assert.equal(settleCtx.instance().view().reason, 'settlement');
  const callsAfter1st = infoCalls;
  // 1s 退避内连续收帧不得重入 reconcile
  for (let i = 0; i < 4; i++) {
    settleCtx.delay(200);
    await settleCtx.instance().step(makeBookTick(settleCtx.now(), 5));
  }
  assert.equal(infoCalls, callsAfter1st, 'SETTLEMENT_PENDING 第 1s 退避期内不得高频重入 reconcile');
  // 越过第 1s 退避触发第 2 次仍缺资费 -> 进入 2s 退避（第 2 次后的 1.5s 内绝不重入）
  settleCtx.delay(300);
  await settleCtx.instance().step(makeBookTick(settleCtx.now(), 5));
  const callsAfter2nd = infoCalls;
  assert.ok(callsAfter2nd > callsAfter1st);
  settleCtx.delay(1500);
  await settleCtx.instance().step(makeBookTick(settleCtx.now(), 5));
  assert.equal(infoCalls, callsAfter2nd, 'SETTLEMENT_PENDING 必须递增至 2s 退避而非固定 1s');
  // 越过第 2s 退避触发第 3 次仍缺资费 -> 进入 4s 退避（第 3 次后的 3s 内绝不重入）
  settleCtx.delay(600);
  await settleCtx.instance().step(makeBookTick(settleCtx.now(), 5));
  const callsAfter3rd = infoCalls;
  assert.ok(callsAfter3rd > callsAfter2nd);
  settleCtx.delay(3000);
  await settleCtx.instance().step(makeBookTick(settleCtx.now(), 5));
  assert.equal(infoCalls, callsAfter3rd, 'SETTLEMENT_PENDING 必须递增至 4s 退避');
  // 补齐资费并越过剩余 4s 退避 -> 清零退避并正常归零结算
  fundingFail = false;
  settleCtx.delay(1100);
  await settleCtx.instance().step(makeBookTick(settleCtx.now(), 5));
  assert.equal(settleCtx.instance().view().reason, 'ready');
  assert.equal(settleCtx.log.read().cycle, null);

  // 2. P2: status.terminal && qty === fills 且与同步 ack 矛盾标记 ACK_FILL_MISMATCH（hardConflict=true）；qty !== fills 标记 FILL_LAG
  const recCtx = setup(t);
  const nowRec = recCtx.now();
  const baseOrder = { dex: 'xyz' as const, asset: 130001, buy: true, price: '100', size: '0.1', reduceOnly: false, cloid: '0x00000000000000000000000000000001' };
  const otherOrder = { dex: 'io' as const, asset: 120001, buy: false, price: '100', size: '0.1', reduceOnly: false, cloid: '0x00000000000000000000000000000002' };
  const fakeAckTransport = (statusQty: string, fillQty: string) => ({
    feed: { pushes: [], polluted: () => false },
    info: async (q: Record<string, unknown>) => {
      if (q.type === 'orderStatus') {
        const isXyz = q.oid === baseOrder.cloid;
        const o = isXyz ? baseOrder : otherOrder;
        return {
          status: 'order',
          order: {
            status: 'filled',
            statusTimestamp: nowRec + 10,
            order: { oid: isXyz ? 101 : 102, cloid: o.cloid, coin: isXyz ? 'xyz:NVDA' : 'io:NVDA', side: o.buy ? 'B' : 'A', origSz: '0.1', limitPx: '100', sz: isXyz ? (Number(o.size) - Number(statusQty)).toFixed(4).replace(/\.?0+$/, '') || '0' : '0', reduceOnly: false, timestamp: nowRec + 5 },
          },
        };
      }
      if (q.type === 'userFillsByTime') {
        const rows = [
          { coin: 'io:NVDA', oid: 102, tid: 2, px: '100', sz: '0.1', fee: '0', feeToken: 'USDC', closedPnl: '0', startPosition: '0', side: 'A', time: nowRec + 8 },
        ];
        if (Number(fillQty) > 0) {
          rows.unshift({ coin: 'xyz:NVDA', oid: 101, tid: 1, px: '100', sz: fillQty, fee: '0', feeToken: 'USDC', closedPnl: '0', startPosition: '0', side: 'B', time: nowRec + 8 });
        }
        return rows;
      }
      if (q.type === 'clearinghouseState') {
        return { time: nowRec + 20, assetPositions: [{ position: { coin: q.dex === 'xyz' ? 'xyz:NVDA' : 'io:NVDA', szi: q.dex === 'xyz' ? fillQty : '-0.1' } }], marginSummary: { accountValue: '1000', totalRawUsd: '1000' } };
      }
      if (q.type === 'frontendOpenOrders') return [];
      return [];
    },
  });
  const mkBadIntent = () => ({
    at: nowRec,
    cap: '12',
    halt: false,
    conflicts: { xyz: false, io: false },
    observed: { xyz: {}, io: {} },
    groups: [{
      seq: 1,
      kind: 'entry' as const,
      nonce: nowRec,
      expiresAfter: nowRec + 5000,
      orders: [baseOrder, otherOrder],
      ack: [{ state: 'rejected' as const }, { state: 'fill' as const, size: '0.1' }],
    }],
  });
  const ackProof = await inspect(mkBadIntent() as never, fakeAckTransport('0.1', '0.1') as never, '0x1111111111111111111111111111111111111111', new Trace());
  assert.equal(ackProof.proven, false);
  assert.equal(ackProof.hardConflict, true);
  assert.equal(ackProof.issue, 'ACK_FILL_MISMATCH');

  const lagProof = await inspect(mkBadIntent() as never, fakeAckTransport('0.1', '0') as never, '0x1111111111111111111111111111111111111111', new Trace());
  assert.equal(lagProof.proven, false);
  assert.equal(lagProof.hardConflict, false);
  assert.equal(lagProof.issue, 'FILL_LAG');

  // 3. P2: 超大偏斜帧（m === null）不得推高 lastSourceAt / sourceAt
  const viewCtx = setup(t);
  await viewCtx.warm();
  const goodTick = makeBookTick(viewCtx.now(), 5);
  await viewCtx.instance().step(goodTick);
  const beforeSourceAt = viewCtx.instance().view().rolling.sourceAt;
  viewCtx.delay(1000);
  const badSkewTick = makeBookTick(viewCtx.now(), 5);
  badSkewTick.aAsk0 = 10;
  badSkewTick.bBid0 = 9999; // 偏斜远超 1000 -> m === null
  await viewCtx.instance().step(badSkewTick);
  assert.equal(viewCtx.instance().view().rolling.sourceAt, beforeSourceAt, '畸形超偏斜帧不得推进视图 sourceAt');

  // 4. P2: signer rebuild 后的立即重试若再遇 SIGN_TIMEOUT 必须计作 consecutive=1（随后仅需再 1 次即触发第 2 次 respawn）
  const signerPath = fileURLToPath(new URL('../ladder/signer.ts', import.meta.url));
  let childIdx = 0;
  let stepIdx = 0;
  const evts: Array<{ code: string; meta?: Record<string, unknown> }> = [];
  const sup = await createSignerSupervisor(signerPath, '0x' + '1'.repeat(40), {
    maxRestarts: 4,
    backoffMs: [1, 1, 1],
    maxTimeoutsBeforeRespawn: 2,
    onEvent: (code, meta) => evts.push({ code, meta }),
    spawnClient: async () => {
      const id = ++childIdx;
      return {
        alive: () => true,
        pid: () => 20_000 + id,
        close: () => {},
        async sign() {
          stepIdx++;
          if (id === 1 && stepIdx === 1) throw Error('SIGNER_DEAD'); // 第 1 次崩溃 -> respawn 到 child 2
          if (id === 2) throw Error('SIGN_TIMEOUT'); // child 2 重试立即超时（计 consecutive=1），第 2 次超时触发 respawn
          return { ok: true };
        },
      };
    },
  });
  t.after(() => sup.close());
  const mkGrp = (): Group => {
    const nonce = Date.now();
    return {
      seq: 1, kind: 'entry', nonce, expiresAfter: nonce + 5000,
      orders: [
        { dex: 'xyz', asset: 130001, buy: true, size: '0.09', price: '120.05', reduceOnly: false, cloid: '0x' + '1'.repeat(32) },
        { dex: 'io', asset: 120001, buy: false, size: '0.09', price: '120.06', reduceOnly: false, cloid: '0x' + '2'.repeat(32) },
      ],
    };
  };
  // sign #1: child 1 SIGNER_DEAD -> respawn -> child 2 retry SIGN_TIMEOUT (consecutive=1)
  await assert.rejects(() => sup.sign(mkGrp()), /STALE_BOOK/);
  assert.equal(sup.restarts(), 1);
  // sign #2: child 2 SIGN_TIMEOUT (consecutive=2 >= max 2) -> triggers respawn to child 3 -> child 3 succeeds
  const signed = await sup.sign(mkGrp());
  assert.ok(signed);
  assert.equal(sup.restarts(), 2);
  assert.ok(evts.some(e => e.code === 'SIGN_TIMEOUT_ALIVE' && e.meta?.consecutive === 1));
  assert.ok(evts.some(e => e.code === 'SIGN_TIMEOUT_RESPAWN' && e.meta?.consecutive === 2));
});

test('Fix-01 回归：layersMeta 按实盘成交 VWAP 回填，防止滑点后误以为盈利提前止损平仓', async t => {
  const { sim, tick, open, warm, log } = setup(t);
  await warm();
  // 模拟开仓双腿成交在最差限价（+11bp / -11bp，真实入场 edge 跌至 ~-12bp），远低于信号帧 BBO +10bp
  sim.state.fillPx = (_d, _buy, lim) => lim;
  const opened = await open(10);
  assert.equal(opened.layers, 1);
  const meta = log.read().layersMeta![0];
  assert.equal(meta.filled, true);
  assert.ok(meta.openEdgeBp < 0, `expected slipped openEdgeBp < 0, got ${meta.openEdgeBp}`);
  // 价差回到 0bp 时真实仍亏钱，绝不提前平仓锁亏
  const holdAtZero = await tick(0, 2500);
  assert.equal(holdAtZero.layers, 1);
  // 价差反超至 -20bp（真正覆盖入场滑点与费率）才平仓
  sim.state.fillPx = (d, buy, lim) => {
    const bbo = d === 'xyz' ? (buy ? 120.01 : 120.00) : (buy ? 119.77 : 119.76);
    return String(buy ? Math.min(bbo, Number(lim)) : Math.max(bbo, Number(lim)));
  };
  const closedAtProfit = await tick(-20, 2500);
  assert.equal(closedAtProfit.layers, 0);
  assert.equal(closedAtProfit.cycles, 1);
});

test('Fix-03 回归：卖腿有利价格改善超 $12 与三层超 $36 (+5%内) 绝不误锁 partial/OVER_CAP，买腿超 $12 仍拦截', async t => {
  // 1) 单层卖腿有利改善超 $12 完整开平仓闭环（layers 0 -> 1 -> 0, cycles=1）
  const singleCtx = setup(t);
  await singleCtx.warm();
  singleCtx.sim.state.fillPx = (_d, buy, lim) => (!buy ? String(Math.round(Number(lim) * 1.015 * 100) / 100) : String(Math.min(120.01, Number(lim))));
  assert.equal((await singleCtx.open(18)).layers, 1);
  const s1 = singleCtx.sim.fills.find(f => f.side === 'A')!;
  assert.ok(Number(s1.sz) * Number(s1.px) > 12, '单层卖腿成交名义应 > $12');
  assert.equal(singleCtx.log.read().stop, null);
  assert.equal(singleCtx.log.read().cycle?.intent.halt, false);
  const closed1 = await singleCtx.tick(0, 2500);
  assert.equal(closed1.layers, 0);
  assert.equal(closed1.cycles, 1);

  // 2) 三层卖腿累计超 $36 (+5%内) 绝不触发 OVER_CAP/partial，且可正常 LIFO 减仓
  const { sim, tick, open, warm, log } = setup(t);
  await warm();
  sim.state.fillPx = (_d, buy, lim) => (!buy ? String(Math.round(Number(lim) * 1.015 * 100) / 100) : String(Math.min(120.01, Number(lim))));
  assert.equal((await open(18)).layers, 1);
  assert.equal((await open(180)).layers, 2);
  assert.equal((await open(340)).layers, 3);
  const sellFills = sim.fills.filter(f => f.side === 'A');
  assert.equal(sellFills.length, 3);
  assert.ok(sellFills.every(f => Number(f.sz) * Number(f.px) > 12), '每层卖腿成交名义应 > $12');
  const sellTotal = sellFills.reduce((s, f) => s + Number(f.sz) * Number(f.px), 0);
  assert.ok(sellTotal > 36 && sellTotal <= 37.8, `三层卖腿总额应在 (36, 37.8], 实际 ${sellTotal}`);
  const st = log.read();
  assert.equal(st.stop, null);
  assert.equal(st.cycle?.intent.halt, false);
  assert.equal((await tick(0, 2500)).layers, 2);
  assert.equal((await tick(0, 2500)).layers, 1);

  // 3) 反向验证：买腿成交价越过买单限价（名义超 $12）仍触发 FILL_PRICE 硬冲突并锁 stop='uncertain'
  const badCtx = setup(t);
  await badCtx.warm();
  badCtx.sim.state.fillPx = (_d, buy, lim) => (buy ? '140' : lim);
  await badCtx.open(18);
  assert.equal(badCtx.log.read().stop, 'uncertain');
});

test('Fix-04 回归：单步 0ms 即时净差额追平（Branch A/B）、等比缩放 notionalUsd、fromEntryFill 60/120bp 与 3 次单腿熔断', async t => {
  // 1) 单次 step() 内即刻追平（模拟真实 200ms 下单 RTT 使 Date.now() > s.nonce），Branch A 仅平失衡净差额完整保住底层 L1
  const ctx = setup(t);
  const origEx = ctx.api.venue.exchange;
  ctx.api.venue.exchange = async (payload, seq) => {
    const res = await origEx(payload, seq);
    ctx.delay(200);
    return res;
  };
  await ctx.warm();
  assert.equal((await ctx.open(18)).layers, 1);
  const l1Qty = ctx.sim.positions.xyz;
  assert.ok(l1Qty > 0n);

  ctx.sim.state.mode = 'one';
  const afterSingleLeg = await ctx.open(18);
  // 同一 tick 内直接完成 0ms 追平：L1 开仓 + L2 单腿 + 仅平 xyz 净差额（1 笔 reduceOnly）= 3 批
  assert.equal(ctx.sim.orders().length, 3);
  assert.equal(ctx.sim.orders()[2].length, 1);
  assert.equal(ctx.sim.orders()[2][0].r, true);
  assert.equal(ctx.sim.positions.xyz, l1Qty);
  assert.equal(ctx.sim.positions.io, -l1Qty);
  assert.equal(afterSingleLeg.layers, 1);
  assert.equal(ctx.log.read().stop, null);
  assert.equal(ctx.log.read().cycle?.intent.halt, false);
  assert.ok((ctx.log.read().cycle?.intent.resolvedPartialSeqs?.length ?? 0) >= 1);
  // 后续定期核账绝不复触历史 partial
  ctx.sim.state.mode = 'both';
  ctx.delay(21_000);
  await ctx.instance().housekeep();
  assert.equal(ctx.log.read().cycle?.intent.halt, false);
  assert.equal(ctx.log.read().stop, null);

  // 2) Branch B（delta < $10 且存在已对冲多层）：配对减 delta+topLayer 保住底层，以及 attempt=3,4 fromEntryFill 60/120bp 兜底
  const mkts = { xyz: { asset: 130001, szDecimals: 3 }, io: { asset: 120001, szDecimals: 3 } };
  const anchors = {
    xyz: { oid: 1, tid: 1, coin: 'xyz:NVDA', time: 1, side: 'B' as const, px: '120', sz: '0.27', fee: '0', startPosition: '0', closedPnl: '0' },
    io: { oid: 2, tid: 2, coin: 'io:NVDA', time: 1, side: 'A' as const, px: '120', sz: '0.22', fee: '0', startPosition: '0', closedPnl: '0' },
  };
  const branchB = planImbalanceRescue({
    net: { xyz: parseUnits('0.27'), io: -parseUnits('0.22') },
    markets: mkts,
    books: {},
    anchors,
    now: Date.now(),
    attempt: 3, // 60bp fromEntryFill 兜底（零盘口仍成功）
    topLayerQty: parseUnits('0.09'),
  });
  assert.equal(branchB.length, 2);
  assert.equal(branchB[0].dex, 'io'); // Buy 腿优先
  assert.equal(branchB[0].size, '0.09');
  assert.equal(branchB[1].dex, 'xyz');
  assert.equal(branchB[1].size, '0.14'); // delta(0.05) + topLayer(0.09)
  assert.ok(Number(branchB[0].price) >= 120.7 && Number(branchB[0].price) <= 120.75, `expected +60bp buy rescue px, got ${branchB[0].price}`);
  const attempt4 = planImbalanceRescue({
    net: { xyz: parseUnits('0.09'), io: 0n },
    markets: mkts,
    books: {},
    anchors,
    now: Date.now(),
    attempt: 4, // 120bp 兜底
    topLayerQty: parseUnits('0.09'),
  });
  assert.equal(attempt4.length, 1);
  assert.ok(Number(attempt4[0].price) <= 118.6, `expected -120bp sell rescue px, got ${attempt4[0].price}`);

  // 3) #23(a)：reconcileLayersToHedgedQty 裁剪尾部层 qty 时按比例同步缩放 notionalUsd
  const trimmed = reconcileLayersToHedgedQty([
    { entryAt: 1, side: 'buyXyz', qty: '0.09', notionalUsd: 10.8, openEdgeBp: 10, xyzEntryPx: 120, ioEntryPx: 120.12, fundingUsd: 0, lastFundingHour: 0 },
    { entryAt: 2, side: 'buyXyz', qty: '0.09', notionalUsd: 10.8, openEdgeBp: 12, xyzEntryPx: 120, ioEntryPx: 120.14, fundingUsd: 0, lastFundingHour: 0 },
  ], parseUnits('0.135'));
  assert.equal(trimmed.length, 2);
  assert.equal(trimmed[0].qty, '0.09');
  assert.equal(trimmed[1].qty, '0.045');
  assert.ok(Math.abs(trimmed[1].notionalUsd - 5.4) < 1e-6, `expected proportional notionalUsd 5.4, got ${trimmed[1].notionalUsd}`);

  // 4) 60s 内连续 3 次单腿追平（cbThreshold=3）-> 触发 cbUntil 熔断器，但不永久锁死 partial
  const cbCtx = setup(t);
  const origCbEx = cbCtx.api.venue.exchange;
  cbCtx.api.venue.exchange = async (payload, seq) => {
    const res = await origCbEx(payload, seq);
    cbCtx.delay(200);
    return res;
  };
  await cbCtx.warm();
  cbCtx.sim.state.mode = 'one';
  for (let i = 0; i < 3; i++) {
    await cbCtx.open(18, 7000);
  }
  cbCtx.sim.state.mode = 'both';
  const afterCb = await cbCtx.open(18, 7000);
  assert.equal(afterCb.reason, 'circuit');
  assert.ok(afterCb.rolling.cbUntil !== null && afterCb.rolling.cbUntil > cbCtx.now());
  assert.equal(cbCtx.log.read().stop, null);
});

test('Fix-05 回归：首单双拒 unknownOid 崩溃不留空 groups（无 NO_GROUPS），持仓双拒与网络故障 raw===null 边界严守', async t => {
  // 1) 首单双拒 unknownOid：过期前禁止弹出空 groups，中途崩溃重启不报 NO_GROUPS，过 expiresAfter+5s 后原子清零且不写 terminalOrders
  const ctx = setup(t);
  await ctx.warm();
  ctx.sim.state.mode = 'miss';
  const origInfo = ctx.api.venue.info;
  let forceUnknownOid = true;
  ctx.api.venue.info = async q => (q.type === 'orderStatus' && forceUnknownOid ? { status: 'unknownOid' } : origInfo(q));
  await ctx.open(14);
  const mid = ctx.log.read();
  assert.ok(mid.cycle !== null && mid.cycle.intent.groups.length === 1, '首单双拒未证明前严禁清空 groups 落盘');
  assert.equal(mid.stop, null);
  // 模拟中途崩溃重启：store.read() 不得因空 groups 崩溃
  ctx.restart();
  assert.equal(ctx.log.read().cycle?.intent.groups.length, 1);
  // 过 expiresAfter(3s) + 5s 后 provenZeroRejected 闭环清零，无 DUPLICATE_OID
  const done = await ctx.tick(0, 8500);
  assert.equal(done.reason, 'ready');
  assert.equal(done.xyzQty, 0);
  assert.equal(ctx.log.read().cycle, null);
  assert.equal(ctx.log.read().stop, null);

  // 2) 持仓加仓双拒 unknownOid：过 expiresAfter+5s 后安全弹出至 lastMiss，不污染 terminalOrders
  forceUnknownOid = false;
  ctx.sim.state.mode = 'both';
  assert.equal((await ctx.open(14)).layers, 1);
  ctx.sim.state.mode = 'miss';
  forceUnknownOid = true;
  await ctx.open(18);
  ctx.delay(8500);
  await ctx.instance().housekeep();
  const afterL2Miss = ctx.instance().view();
  assert.equal(afterL2Miss.layers, 1);
  assert.equal(ctx.log.read().stop, null);
  const missCloids = new Set(ctx.log.read().cycle!.lastMiss?.orders.map(o => o.cloid) ?? []);
  for (const cloid of missCloids) {
    assert.equal(ctx.log.read().cycle!.intent.terminalOrders?.[cloid], undefined, 'provenZeroRejected 不得写入 terminalOrders');
  }

  // 3) 网络异常 orderStatus 抛 INFO_UNAVAILABLE（raw === null）：即便超过 expiresAfter+10s 也绝不能伪证 provenZeroRejected
  const netCtx = setup(t);
  await netCtx.warm();
  netCtx.sim.state.mode = 'miss';
  const origNetInfo = netCtx.api.venue.info;
  netCtx.api.venue.info = async q => (q.type === 'orderStatus' ? Promise.reject(Error('INFO_UNAVAILABLE')) : origNetInfo(q));
  await netCtx.open(14);
  const stillUnproven = await netCtx.tick(0, 12_000);
  assert.notEqual(netCtx.log.read().cycle, null, '网络异常 raw===null 绝不可伪证 provenZeroRejected');
  assert.equal(stillUnproven.reason, 'unknown');
});

test('Fix-06 回归：ensureCaches 超时/新帧作废旧帧、同毫秒第二腿不被丢弃、持仓态无锁 backgroundTick 不阻塞平仓且丢弃过期提交', async t => {
  // 1) ensureCaches 耗时 >50ms 或 hasNewerTick=true 时拒绝用旧帧发单（counts.moved++）
  const c1 = setup(t);
  await c1.warm();
  let newer = false;
  c1.api.hasNewerTick = () => newer;
  c1.delay(135_000); // 使 fundsAt 过期从而进入 ensureCaches
  newer = true;
  const skipped = await c1.open(18);
  assert.equal(skipped.layers, 0);
  assert.equal(skipped.reason, 'stale');
  assert.equal(skipped.rolling.moved, 1);
  assert.equal(c1.sim.calls.length, 0);

  // 2) 同毫秒 observedAt 但另一腿 bAt 推进时绝不丢帧
  const c2 = setup(t);
  await c2.warm();
  const baseT = c2.now() + 2500;
  c2.setNow(baseT);
  const t1 = makeBookTick(baseT, 1.0, { aAt: baseT - 20, bAt: baseT - 30 });
  await c2.instance().step(t1);
  assert.equal(c2.instance().view().rolling.confirmCount, 0);
  const t2 = makeBookTick(baseT, 18.0, { aAt: baseT - 20, bAt: baseT - 20 }); // 同 observedAt，仅 bAt 推进并对齐
  await c2.instance().step(t2);
  assert.equal(c2.instance().view().rolling.confirmCount, 1, '同毫秒 observedAt 且单腿源时间推进必须放行进入确认态');
  assert.equal((await c2.tick(18, 600)).layers, 1);

  // 3) 持仓态无锁 backgroundTick（structuredClone）不阻塞并发 step() 平仓，且返回后丢弃过期提交不双倍记账
  const c3 = setup(t);
  await c3.warm();
  assert.equal((await c3.open(14)).layers, 1);
  c3.delay(15_000); // 越过 ACCOUNT_DUE_MS，使 backgroundTick 进入持仓态 inspect
  let releaseBg!: () => void;
  const bgEntered = new Promise<void>(resolve => {
    const orig = c3.api.venue.info;
    let held = false;
    c3.api.venue.info = async q => {
      if (q.type === 'clearinghouseState' && !held) {
        held = true;
        resolve();
        await new Promise<void>(r => { releaseBg = r; });
      }
      return orig(q);
    };
  });
  const bgPromise = c3.instance().backgroundTick();
  await bgEntered;
  // backgroundTick 正在锁外等待 REST 返回期间，step() 立刻拿到 busy 完成平仓！
  const closed = await c3.tick(0, 2500);
  assert.equal(closed.layers, 0);
  assert.equal(closed.cycles, 1);
  releaseBg();
  await bgPromise;
  assert.equal(c3.log.read().cycle, null, '过期 backgroundTick 必须丢弃提交不得回写已平仓状态');
  assert.equal(c3.instance().view().cycles, 1);
});

test('Fix-07 & Fix-08 回归：零成交 miss 不锁 6s 冷却（真平仓保留 6s）；常规平仓 L0 碎单借 1k 深度放行且穿档超动态带宽拒平', async t => {
  const { sim, tick, open, warm } = setup(t);
  await warm();
  // Fix-07: 首单 miss（0 成交）不更新 lastFilledAt -> 越过 2s 动作节流即刻可重试开仓（无需等 6s）
  sim.state.mode = 'miss';
  assert.equal((await open(14)).layers, 0);
  sim.state.mode = 'both';
  assert.equal((await open(14, 2500)).layers, 1, '零成交 miss 不应锁 6s 冷却');

  // Fix-08 + Fix-02: L0 碎单（0.01 < 0.09）且 ioSlip1k=15bp (> 11bp 动态带宽) -> 常规平仓拒平
  assert.equal((await tick(0, 2500, { aSz: 0.01, bSz: 0.01, ioSlip1kBp: 15 })).layers, 1);
  // L0 碎单（0.01 < 0.09）但 ioSlip1k=8bp (<= 11bp 动态带宽) -> 常规平仓放行成功！
  const closed = await tick(0, 2500, { aSz: 0.01, bSz: 0.01, ioSlip1kBp: 8 });
  assert.equal(closed.layers, 0);
  assert.equal(closed.cycles, 1);

  // Fix-07: 真实平仓成交后保留 6s 防串单冷却（3.1s < 6s 被拒，越过 6s 后正常允许）
  assert.equal((await open(14, 2500)).layers, 0, '真实成交归零后 6s 内应保持防串单冷却');
  assert.equal((await open(14, 4000)).layers, 1, '超过 6s 后正常允许开新轮');
});

test('Fix-09 回归：growthMode fail-closed、CONTEXT_MISSING 归因、strictIsolated、逐整点精准归层资费与停新零写盘 EWMA', async t => {
  // 1) strictIsolated 识别
  const ctx = setup(t);
  ctx.sim.state.marginMode.xyz = 'strictIsolated';
  const pc = await pairContext(ctx.api.venue.info, 'NVDA', ctx.now);
  assert.equal(pc?.aIsolated, true);
  assert.equal(pc?.bIsolated, false);
  ctx.sim.state.marginMode = {};

  // 2) growthMode=disabled 禁开（归因 cost）但允许平仓
  await ctx.warm();
  assert.equal((await ctx.open(14)).layers, 1);
  ctx.sim.state.growth.io = false;
  ctx.delay(66_000);
  await ctx.instance().refresh(true);
  const blockedAdd = await ctx.open(18);
  assert.equal(blockedAdd.layers, 1);
  assert.equal(blockedAdd.reason, 'cost');
  assert.ok(blockedAdd.rolling.cost >= 1);
  // 仍允许正常平仓
  assert.equal((await ctx.tick(0, 2500)).layers, 0);

  // 3) CONTEXT_MISSING：contextFetch 失败时禁开且归因 network（不计入 cost，计入 moved）
  ctx.sim.state.contextFail = true;
  ctx.delay(305_000); // 使 cachedContext 过期
  const costBefore = ctx.instance().view().rolling.cost;
  const movedBefore = ctx.instance().view().rolling.moved;
  const missingRes = await ctx.open(18);
  assert.equal(missingRes.layers, 0);
  assert.equal(missingRes.reason, 'network');
  assert.equal(missingRes.rolling.cost, costBefore, 'CONTEXT_MISSING 不得误计 cost');
  assert.equal(missingRes.rolling.moved, movedBefore + 1);

  // 4) 逐整点精准归层资费：L1+L2 跨整点（各 0.09），L2 先平仓后资费才到账 -> L1 仅得 50%，新开 L2 不分旧整点资费
  const baseH = 1_800_000_000_000;
  const settleH = baseH + 3_600_000;
  const fCtx = setup(t, { startTime: baseH + 45 * 60_000 });
  let releaseFund = false;
  let crossQty = { xyz: 0n, io: 0n };
  const origFInfo = fCtx.api.venue.info;
  fCtx.api.venue.info = async q => {
    if (q.type === 'userFunding' && fCtx.now() >= settleH && crossQty.xyz !== 0n) {
      if (!releaseFund) return [];
      return [
        { time: settleH + 1000, delta: { type: 'funding', coin: 'xyz:NVDA', szi: formatUnits(crossQty.xyz), usdc: '0.01' } },
        { time: settleH + 1000, delta: { type: 'funding', coin: 'io:NVDA', szi: formatUnits(crossQty.io), usdc: '0.01' } },
      ];
    }
    return origFInfo(q);
  };
  await fCtx.warm(32, 10_000);
  assert.equal((await fCtx.open(18)).layers, 1);
  assert.equal((await fCtx.open(18)).layers, 2);
  crossQty = { xyz: fCtx.sim.positions.xyz, io: fCtx.sim.positions.io };
  // 跨整点先平 L2（资费尚未落地），再让资费落地并经 housekeep 结清（不触发 L1 止盈平仓）
  fCtx.setNow(settleH + 60_000);
  await fCtx.tick(0, 2500);
  releaseFund = true;
  fCtx.delay(2500);
  await fCtx.instance().housekeep();
  const metas = fCtx.log.read().layersMeta!;
  assert.equal(metas.length, 1);
  assert.ok(Math.abs(metas[0].fundingUsd - 0.01) < 1e-6, `L1 应精确分摊 50% ($0.01) 而非 100% ($0.02)，实际 ${metas[0].fundingUsd}`);
  // 整点后新开 L2（高基差 35bp 避免带资费 L1 触发止盈），再次核账绝不分摊旧整点资费
  await fCtx.open(35);
  assert.equal(fCtx.log.read().layersMeta!.length, 2);
  assert.equal(fCtx.log.read().layersMeta![1].fundingUsd, 0);

  // 5) 停新（paused=true）期间绝不因 EWMA 持久化触碰 state.json
  const pCtx = setup(t);
  await pCtx.warm();
  const statePath = join(pCtx.sim.dir, 'state.json');
  const beforeBytes = readFileSync(statePath);
  pCtx.flags.paused = true;
  await pCtx.tick(5, 1500);
  pCtx.delay(25_000);
  await pCtx.instance().housekeep();
  assert.deepEqual(readFileSync(statePath), beforeBytes, '停新期间严禁因 EWMA 持久化写盘 state.json');
});

test('Fix-10 回归：terminalOrders 缓存零重复 orderStatus、fill 滞后自动失效与 store.ts 白名单强校验', async t => {
  const ctx = setup(t);
  await ctx.warm();
  let statusCalls = 0;
  let hideFills = false;
  const origInfo = ctx.api.venue.info;
  ctx.api.venue.info = async q => {
    if (q.type === 'orderStatus') statusCalls++;
    if (q.type === 'userFillsByTime' && hideFills) return [];
    return origInfo(q);
  };
  assert.equal((await ctx.open(14)).layers, 1);
  const callsAfterOpen = statusCalls;
  assert.equal(Object.keys(ctx.log.read().cycle!.intent.terminalOrders ?? {}).length, 2);
  // 再次核账直接命中缓存，orderStatus 增量必须为 0
  ctx.delay(21_000);
  await ctx.instance().housekeep();
  assert.equal(statusCalls, callsAfterOpen, '已证明终态订单二次核账应跳过 orderStatus');

  // 若 userFillsByTime 滞后导致 fillSum !== cached.qty，立即失效缓存并标 FILL_LAG，恢复后重新查询
  hideFills = true;
  ctx.delay(21_000);
  const lagView = await ctx.tick(12, 100);
  assert.equal(lagView.reason, 'unknown');
  assert.equal(Object.keys(ctx.log.read().cycle!.intent.terminalOrders ?? {}).length, 0, '成交滞后必须失效缓存项');
  hideFills = false;
  ctx.delay(1500);
  await ctx.instance().housekeep();
  assert.ok(statusCalls > callsAfterOpen, '缓存失效后应重新调用 orderStatus 重建缓存');

  // #23(b)：store.ts 白名单强校验拒绝非法 terminalOrders（oid=0 / 坏 cloid / 多余字段 / at<placed）
  const baseState = ctx.log.read();
  const badVariants = [
    { 'not-a-cloid': { oid: 1, terminal: true, canceled: false, qty: '0.1', at: 100, placed: 90 } },
    { ['0x' + 'a'.repeat(32)]: { oid: 0, terminal: true, canceled: false, qty: '0.1', at: 100, placed: 90 } },
    { ['0x' + 'a'.repeat(32)]: { oid: 1, terminal: true, canceled: false, qty: '0.1', at: 80, placed: 90 } },
    { ['0x' + 'a'.repeat(32)]: { oid: 1, terminal: true, canceled: false, qty: '0.1', at: 100, placed: 90, extra: 1 } },
  ];
  for (const bad of badVariants) {
    const dir = mkdtempSync(join(tmpdir(), 'ladder-term-valid-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const mutated = structuredClone(baseState);
    (mutated.cycle!.intent as Record<string, unknown>).terminalOrders = bad;
    const data = JSON.stringify(mutated);
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ data, checksum: digest(data) }));
    assert.throws(() => journal(dir, 'synthetic').read(), /WRONG_STATE/);
  }
});

test('Fix-11 回归：userFillsByTime (>2000) 与 userFunding (>500 + 90s 延迟) 边界重叠翻页去重及停滞截断防线', async t => {
  // 1) userFillsByTime 翻页去重（>2000 笔含跨页重叠）不误报 DUPLICATE_TRADE；卡死同毫秒报 FILLS_TRUNCATED
  const now = 1_800_000_900_000;
  Date.now = () => now;
  t.after(() => { Date.now = REAL_DATE_NOW; });
  const user = '0x' + '1'.repeat(40);
  const mkIntent = () => ({
    version: 1 as const,
    identity: 't',
    at: now - 5000,
    cap: '36',
    estimatedLoss: '0',
    halt: false,
    done: false,
    attempts: { xyz: 0, io: 0 },
    markets: { xyz: { asset: 130001, szDecimals: 3 }, io: { asset: 120001, szDecimals: 3 } },
    conflicts: { xyz: false, io: false },
    observed: { xyz: {}, io: {} },
    groups: [{
      seq: 1,
      kind: 'entry' as const,
      nonce: now - 5000,
      expiresAfter: now - 2000,
      orders: [
        { dex: 'xyz' as const, asset: 130001, buy: true, price: '120', size: '0.1', reduceOnly: false, cloid: '0x' + '1'.repeat(32) },
        { dex: 'io' as const, asset: 120001, buy: false, price: '120', size: '0.1', reduceOnly: false, cloid: '0x' + '2'.repeat(32) },
      ],
      ack: [{ state: 'fill' as const, size: '0.1' }, { state: 'fill' as const, size: '0.1' }],
    }],
  });
  const noisePage1 = Array.from({ length: 1999 }, (_, i) => ({
    oid: 9000 + i, tid: 9000 + i, time: now - 4900 + Math.floor(i / 2),
    coin: 'other:ETH', side: 'B', sz: '0.01', px: '2000', fee: '0', feeToken: 'USDC', startPosition: '0', closedPnl: '0',
  }));
  const fillXyz = { oid: 101, tid: 10101, time: now - 3000, coin: 'xyz:NVDA', side: 'B', sz: '0.1', px: '120', fee: '0.002', feeToken: 'USDC', startPosition: '0', closedPnl: '0' };
  const fillIo = { oid: 102, tid: 10102, time: now - 2990, coin: 'io:NVDA', side: 'A', sz: '0.1', px: '120', fee: '0.002', feeToken: 'USDC', startPosition: '0', closedPnl: '0' };
  let fillPages = 0;
  const makePagedVenue = (stuck: boolean) => ({
    feed: { pushes: [], polluted: () => false },
    info: async (q: Record<string, unknown>) => {
      if (q.type === 'clearinghouseState') {
        const szi = q.dex === 'xyz' ? '0.1' : '-0.1';
        return { time: now, assetPositions: [{ position: { coin: `${q.dex}:NVDA`, szi } }] };
      }
      if (q.type === 'frontendOpenOrders') return [];
      if (q.type === 'orderStatus') {
        const isX = q.oid === '0x' + '1'.repeat(32);
        return {
          status: 'order',
          order: {
            status: 'filled', statusTimestamp: now - 2990,
            order: { cloid: q.oid, oid: isX ? 101 : 102, coin: isX ? 'xyz:NVDA' : 'io:NVDA', timestamp: now - 5000, side: isX ? 'B' : 'A', origSz: '0.1', sz: '0', limitPx: '120', reduceOnly: false },
          },
        };
      }
      if (q.type === 'userFillsByTime') {
        fillPages++;
        if (stuck) {
          return Array.from({ length: 2000 }, (_, i) => ({
            oid: 7000 + i, tid: 7000 + i, time: Number(q.startTime),
            coin: 'other:ETH', side: 'B', sz: '0.01', px: '2000', fee: '0', feeToken: 'USDC', startPosition: '0', closedPnl: '0',
          }));
        }
        if (Number(q.startTime) < now - 3000) return [...noisePage1, fillXyz];
        return [fillXyz, fillIo]; // 跨页重叠 fillXyz 必须去重
      }
      throw Error('unhandled');
    },
  });
  const okProof = await inspect(mkIntent(), makePagedVenue(false) as never, user, new Trace());
  assert.equal(okProof.proven, true);
  assert.equal(okProof.fills, 2);
  assert.equal(fillPages, 2);

  const stuckProof = await inspect(mkIntent(), makePagedVenue(true) as never, user, new Trace());
  assert.equal(stuckProof.proven, false);
  assert.equal(stuckProof.hardConflict, true);
  assert.equal(stuckProof.issue, 'FILLS_TRUNCATED');

  // 2) userFunding 翻页去重（>500 笔含跨页重叠 + 整点后 90s 延迟发息）与同毫秒停滞报 FUNDING_TRUNCATED
  const hourAt = 3_600_000;
  const fundProof = {
    flat: false,
    evidence: {
      orders: [{
        rows: [
          { coin: 'xyz:NVDA', time: hourAt - 1000, side: 'B', sz: '0.1' },
          { coin: 'io:NVDA', time: hourAt - 1000, side: 'A', sz: '0.1' },
        ],
      }],
    },
  } as Proof;
  const otherFund = Array.from({ length: 499 }, (_, i) => ({
    time: hourAt + 1000 + i, delta: { type: 'funding', coin: 'other:ETH', szi: '1', usdc: '0.001' },
  }));
  const fXyz = { time: hourAt + 2000, delta: { type: 'funding', coin: 'xyz:NVDA', szi: '0.1', usdc: '0.02' } };
  const fIoLate = { time: hourAt + 90_000, delta: { type: 'funding', coin: 'io:NVDA', szi: '-0.1', usdc: '-0.05' } };
  const detailed = await settleDetailed(async q => {
    if (Number(q.startTime) < hourAt + 2000) return [...otherFund, fXyz];
    return [fXyz, fIoLate]; // 重叠 fXyz 去重 + 90s 延迟 fIoLate 在 5min 窗内通过
  }, user, fundProof, hourAt + 120_000);
  assert.equal(detailed.total, -3_000_000n);
  assert.equal(detailed.byHour.get(hourAt)?.hourPosQty, 10_000_000n);

  await assert.rejects(() => settleDetailed(async q => Array.from({ length: 500 }, () => ({
    time: Number(q.startTime), delta: { type: 'funding', coin: 'other:ETH', szi: '1', usdc: '0.001' },
  })), user, fundProof, hourAt + 120_000), /FUNDING_TRUNCATED/);
});

test('Fix-12 回归：可配置 cashStopUsd、periodCash/resetLossEpoch 保留 lifetime s.total、MTM 软/硬止损不锁死 loss', async t => {
  // 1) 参数化 cashStopUsd=5：亏 -$1.2 不触停，亏 -$5.1 触停；resetLossEpoch 重置当期基准同时完整保留 lifetime s.total
  const dir = mkdtempSync(join(tmpdir(), 'ladder-epoch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const stop5 = -parseUnits('5');
  const stStore = journal(dir, 'ep-id', { cashStopUnits: stop5 });
  stStore.init();
  t.after(() => stStore.close());
  const s = stStore.read();
  s.total = { gross: '-1.2', fee: '0', funding: '0', positiveIo: '0' };
  stStore.save(s);
  assert.equal(stStore.read().stop, null, '亏 -$1.2 未越 -$5 停开线');
  assert.equal(periodCash(stStore.read()), -parseUnits('1.2'));

  s.total = { gross: '-5.2', fee: '0', funding: '0', positiveIo: '0' };
  s.stop = 'loss';
  stStore.save(s);
  assert.equal(diagnoseStore(dir, 'ep-id', stop5).canClearUncertain, false);
  const reset = resetLossEpoch(dir, 'ep-id', undefined, stop5);
  assert.equal(reset.reset, true);
  const afterReset = stStore.read();
  assert.equal(afterReset.stop, null);
  assert.equal(afterReset.total.gross, '-5.2', 'lifetime s.total 必须原样保留');
  assert.equal(periodCash(afterReset), 0n, '当期净现金归零重新起算');
  // 不可重置 partial / uncertain
  for (const blockedStop of ['partial', 'uncertain'] as const) {
    const sb = stStore.read();
    sb.stop = blockedStop;
    stStore.save(sb);
    assert.throws(() => resetLossEpoch(dir, 'ep-id', undefined, stop5), /STOP_NOT_RESETTABLE/);
  }

  // 2) MTM 软止损禁止加仓 + MTM 硬止损触发 urgent 减仓且不锁死永久 stop='loss'
  const ctx = setup(t);
  let mtmTick: LiveBookTick | null = null;
  ctx.sim.state.fillPx = (d, buy, lim) => {
    if (!mtmTick) return lim;
    const bbo = d === 'xyz' ? (buy ? mtmTick.aAsk0 : mtmTick.aBid0) : (buy ? mtmTick.bAsk0 : mtmTick.bBid0);
    return String(buy ? Math.min(bbo, Number(lim)) : Math.max(bbo, Number(lim)));
  };
  const mtmApp = engine(ctx.log.read(), {
    ...ctx.api,
    cashStopUsd: 5,
    mtmSoftStopUsd: 0.02, // -$0.02 浮亏即禁止加仓
    mtmHardStopUsd: 0.05, // -$0.05 浮亏即触发 urgent 平仓
  });
  const stepMtm = async (basis: number, dt: number) => {
    ctx.delay(dt);
    mtmTick = makeBookTick(ctx.now(), basis);
    await mtmApp.step(mtmTick);
  };
  for (let i = 0; i < 32; i++) await stepMtm(0, 10_000);
  await stepMtm(12, 2500);
  await stepMtm(12, 600); // L1 开仓（~0.09 股，buyXyz）
  assert.equal(mtmApp.view().layers, 1);

  // 价差进一步走阔至 +35bp（buyXyz 浮亏约 -$0.025 > mtmSoftStopUsd $0.02 且 < mtmHardStopUsd $0.05）-> 软止损拦截加仓
  await stepMtm(35, 2500);
  await stepMtm(35, 600);
  assert.equal(mtmApp.view().layers, 1, 'MTM 软止损应禁止继续加仓');
  assert.equal(ctx.log.read().stop, null);

  // 价差极端走阔至 +75bp（buyXyz 浮亏约 -$0.07 > mtmHardStopUsd $0.05）-> 硬止损立刻触发 urgent 平仓且不永久锁 stop='loss'
  await stepMtm(75, 2500);
  assert.equal(mtmApp.view().layers, 0, 'MTM 硬止损必须触发 urgent 强制平仓');
  assert.equal(ctx.log.read().stop, null, 'MTM 硬止损绝不可锁死永久 stop=loss');
});

test('R3 审查回归：Branch B 追平后补满 3 层不触发幽灵 OVER_CAP、跨整点成交不双倍分摊资费、快时钟 lastFilledAt 重启不拒启', async t => {
  // 1) P1 #1：L1+L2 持仓 -> L3 发生 <$10 单腿失衡 -> Branch B 单批 exit 同平 delta+L2（退回 L1）-> 再加满新 L2+新 L3（实仓 3 层）绝不误触 OVER_CAP 强平
  const bCtx = setup(t);
  let partialL3 = false;
  const origBEx = bCtx.api.venue.exchange;
  bCtx.api.venue.exchange = async (payload, seq) => {
    if (partialL3) {
      partialL3 = false;
      // 模拟 L3 仅 xyz 成交 0.05 股（~$6 < $10），io 拒单 -> 触发 Branch B 配对平 delta(0.05)+L2(0.09)
      const batch = payload as { action: { orders: Array<{ a: number; b: boolean; p: string; s: string; c: string; r: boolean }> } };
      bCtx.sim.calls.push(payload as never);
      const at = bCtx.now();
      const statuses = batch.action.orders.map(o => {
        const d: Dex = o.a === 130001 ? 'xyz' : 'io';
        const oid = bCtx.sim.statuses.size + 101;
        if (d === 'io') {
          bCtx.sim.statuses.set(o.c, {
            order: { cloid: o.c, oid, coin: 'io:NVDA', timestamp: at, side: o.b ? 'B' : 'A', origSz: o.s, sz: o.s, limitPx: o.p, reduceOnly: o.r },
            status: 'canceled', statusTimestamp: at,
          });
          return { error: 'no liquidity' };
        }
        const filled = '0.05';
        const rem = formatUnits(parseUnits(o.s) - parseUnits(filled));
        bCtx.sim.statuses.set(o.c, {
          order: { cloid: o.c, oid, coin: 'xyz:NVDA', timestamp: at, side: o.b ? 'B' : 'A', origSz: o.s, sz: rem, limitPx: o.p, reduceOnly: o.r },
          status: 'canceled', statusTimestamp: at,
        });
        const px = bCtx.sim.state.fillPx ? bCtx.sim.state.fillPx('xyz', o.b, o.p) : o.p;
        const f = {
          oid, tid: 1000 + oid, time: at, coin: 'xyz:NVDA', side: (o.b ? 'B' : 'A') as 'B' | 'A',
          sz: filled, px, fee: '0.002', startPosition: formatUnits(bCtx.sim.positions.xyz), closedPnl: '0',
        };
        bCtx.sim.positions.xyz += parseUnits(filled);
        bCtx.sim.fills.push(f);
        return { filled: { oid, totalSz: filled } };
      });
      bCtx.delay(200);
      return { status: 'ok', response: { type: 'order', data: { statuses } } };
    }
    const res = await origBEx(payload, seq);
    bCtx.delay(200);
    return res;
  };
  await bCtx.warm();
  assert.equal((await bCtx.open(18)).layers, 1);
  assert.equal((await bCtx.open(18)).layers, 2);
  const l1Qty = bCtx.sim.positions.xyz / 2n;
  partialL3 = true;
  const afterBranchB = await bCtx.open(18);
  // Branch B 单批双腿 exit 同平 delta+L2，实仓回落至 1 层 L1
  assert.equal(afterBranchB.layers, 1);
  assert.equal(bCtx.sim.positions.xyz, l1Qty);
  assert.equal(bCtx.sim.positions.io, -l1Qty);
  assert.equal(bCtx.log.read().stop, null);
  assert.equal(bCtx.log.read().cycle?.intent.halt, false);
  // 继续合法加仓新 L2、新 L3（此时 groups 中 entry-exit=4 > 3，但真实对冲层数=3）：绝不误触 OVER_CAP 强平！
  assert.equal((await bCtx.open(18)).layers, 2);
  const full3 = await bCtx.open(18);
  assert.equal(full3.layers, 3, 'Branch B 追平后补满 3 层绝不可因幽灵栈层误触 OVER_CAP 强平');
  assert.equal(bCtx.sim.positions.xyz, l1Qty * 3n);
  assert.equal(bCtx.log.read().stop, null);
  assert.equal(bCtx.log.read().cycle?.intent.halt, false);

  // 2) P1 #2：L1 在 13:40 开仓，L2 在 nonce=13:59:59.800 发单、f.time=14:00:00.300 成交 -> 14:00 资费仅 100% 归 L1，L2 归 0%
  const h13 = 1_800_000_000_000;
  const h14 = h13 + 3_600_000;
  const fCtx = setup(t, { startTime: h13 + 35 * 60_000, config: { preHourNoOpenMin: 0 } });
  let l1Pos = { xyz: 0n, io: 0n };
  let shiftFillAcrossHour = false;
  const origFInfo = fCtx.api.venue.info;
  fCtx.api.venue.info = async q => {
    if (q.type === 'userFunding' && fCtx.now() >= h14 && l1Pos.xyz !== 0n) {
      return [
        { time: h14 + 1000, delta: { type: 'funding', coin: 'xyz:NVDA', szi: formatUnits(l1Pos.xyz), usdc: '0.01' } },
        { time: h14 + 1000, delta: { type: 'funding', coin: 'io:NVDA', szi: formatUnits(l1Pos.io), usdc: '0.01' } },
      ];
    }
    return origFInfo(q);
  };
  const origFEx = fCtx.api.venue.exchange;
  fCtx.api.venue.exchange = async (payload, seq) => {
    if (shiftFillAcrossHour) {
      // dispatchBatch 已按 nonce=13:59:59.800 写盘，撮合延迟 500ms 至 14:00:00.300 成交
      const expectNonce = fCtx.now();
      assert.equal(fCtx.log.read().cycle?.intent.groups.at(-1)?.nonce, expectNonce);
      shiftFillAcrossHour = false;
      fCtx.delay(500);
      // 跳过 setup 的 strict nonce===now 检查直接调底层 transport.exchange 让 fill.time = 14:00:00.300
      const { transport } = fCtx.sim.args();
      return transport.exchange(payload, seq);
    }
    return origFEx(payload, seq);
  };
  await fCtx.warm(32, 10_000);
  assert.equal((await fCtx.open(18)).layers, 1);
  l1Pos = { xyz: fCtx.sim.positions.xyz, io: fCtx.sim.positions.io };
  // 推进至 13:59:56.700，再 open(+2500ms/+600ms) -> nonce = 13:59:59.800，fill.time = 14:00:00.300；再推进至 14:00:02 结算 14:00 整点资费
  fCtx.setNow(h14 - 3300);
  shiftFillAcrossHour = true;
  await fCtx.open(18, 2500);
  fCtx.delay(2000);
  await fCtx.instance().housekeep();
  const fMetas = fCtx.log.read().layersMeta!;
  assert.equal(fMetas.length, 2);
  assert.equal(fMetas[1].entryAt, h14 + 300, 'L2 entryAt 必须按实际成交时间 f.time 回填');
  assert.equal(fMetas[1].lastFundingHour, h14);
  assert.ok(Math.abs(fMetas[0].fundingUsd - 0.02) < 1e-6, `L1 应精确独得 14:00 100% 资费 ($0.02)，实际 ${fMetas[0].fundingUsd}`);
  assert.equal(fMetas[1].fundingUsd, 0, '14:00:00.300 成交的 L2 绝不可重复分摊 14:00 资费');

  // 3) P2：交易所成交时间超前本机 +400ms 时写入钳位 <= Date.now()；store.ts 放宽 <= now + 5000 且拒绝 > now + 5000
  const cCtx = setup(t);
  await cCtx.warm();
  const origCInfo = cCtx.api.venue.info;
  cCtx.api.venue.info = async q => {
    const out = await origCInfo(q);
    if (q.type === 'clearinghouseState' && out && typeof out === 'object' && 'time' in out) {
      return { ...(out as Record<string, unknown>), time: Number((out as { time: number }).time) + 400 };
    }
    if (q.type === 'userFillsByTime') {
      return (out as Array<Record<string, unknown>>).map(r => ({ ...r, time: Number(r.time) + 400 }));
    }
    if (q.type === 'orderStatus' && out && typeof out === 'object' && 'order' in out) {
      const rec = structuredClone(out) as { status: string; order: { statusTimestamp: number } };
      rec.order.statusTimestamp += 400;
      return rec;
    }
    return out;
  };
  assert.equal((await cCtx.open(14)).layers, 1);
  assert.ok((cCtx.log.read().lastFilledAt ?? 0) <= cCtx.now(), 's.lastFilledAt 写入侧必须钳位 <= Date.now()');
  cCtx.restart(); // 立即重启绝不抛 WRONG_STATE

  // 显式校验 store.ts 5000ms 宽容边界
  const baseSt = cCtx.log.read();
  const dirOk = mkdtempSync(join(tmpdir(), 'ladder-clock-ok-'));
  const dirBad = mkdtempSync(join(tmpdir(), 'ladder-clock-bad-'));
  t.after(() => { rmSync(dirOk, { recursive: true, force: true }); rmSync(dirBad, { recursive: true, force: true }); });
  const okSt = { ...structuredClone(baseSt), lastFilledAt: cCtx.now() + 2000 };
  const okData = JSON.stringify(okSt);
  writeFileSync(join(dirOk, 'state.json'), JSON.stringify({ data: okData, checksum: digest(okData) }));
  assert.equal(journal(dirOk, 'synthetic').read().lastFilledAt, cCtx.now() + 2000);
  const badSt = { ...structuredClone(baseSt), lastFilledAt: cCtx.now() + 10_000 };
  const badData = JSON.stringify(badSt);
  writeFileSync(join(dirBad, 'state.json'), JSON.stringify({ data: badData, checksum: digest(badData) }));
  assert.throws(() => journal(dirBad, 'synthetic').read(), /WRONG_STATE/);
});

test('Phase B Fix-02 回归：动态 IOC 限价（11–18bp 自适应 + 20bp 紧急）、双腿 0.42 深度准入与 mtm_stop/time_stop 透传 urgent', async t => {
  // 1) 动态带宽纯函数 + prepare() 限价映射
  assert.equal(carryV2DynamicLimitBps(2, LADDER_CARRY_V2_CONFIG, false), 11);
  assert.equal(carryV2DynamicLimitBps(10, LADDER_CARRY_V2_CONFIG, false), 12.5);
  assert.equal(carryV2DynamicLimitBps(20, LADDER_CARRY_V2_CONFIG, false), 18);
  assert.equal(carryV2DynamicLimitBps(2, LADDER_CARRY_V2_CONFIG, true), 20);

  const now = Date.now();
  const mkts = { xyz: { asset: 130001, szDecimals: 3 }, io: { asset: 120001, szDecimals: 3 } };
  const funds = {
    freeUsdc: '800',
    capacity: {
      xyz: { mode: 'cross' as const, leverage: 1, markPx: '120', availableToTrade: ['800', '800'] as [string, string], maxTradeSzs: ['5', '5'] as [string, string] },
      io: { mode: 'cross' as const, leverage: 1, markPx: '120', availableToTrade: ['800', '800'] as [string, string], maxTradeSzs: ['5', '5'] as [string, string] },
    },
  };
  // 宽点差 baRt ≈ 11.66bp (5.00bp + 6.66bp) -> 14.16bp -> 四舍五入 14bp
  const wideBooks = {
    xyz: { time: now - 10, at: now, bid: '119.97', ask: '120.03', bidSize: '10', askSize: '10' }, // 5.00bp
    io: { time: now - 10, at: now, bid: '120.16', ask: '120.24', bidSize: '10', askSize: '10' },  // 6.66bp
  };
  const wideOrders = prepare(
    { kind: 'open', side: 'buyXyz', level: 0, threshold: 3, bands: { open: [3], close: [4.8] } },
    null, wideBooks, mkts, now, funds, 0n, LADDER_CARRY_V2_CONFIG,
  );
  const buyXyzOrd = wideOrders.find(o => o.dex === 'xyz')!;
  const sellIoOrd = wideOrders.find(o => o.dex === 'io')!;
  assert.equal(buyXyzOrd.price, formatUnits(limitUnits(parseUnits('120.03'), mkts.xyz, true, 14n)));
  assert.equal(sellIoOrd.price, formatUnits(limitUnits(parseUnits('120.16'), mkts.io, false, 14n)));

  // 2) 双腿 min(xyzBboUsd, ioBboUsd) * 0.42：io 很厚但 xyz 顶档仅 0.15 股（$18 * 0.42 = $7.56 < $10）必须拒单
  const thinXyzBooks = {
    xyz: { time: now - 10, at: now, bid: '119.99', ask: '120.01', bidSize: '10', askSize: '0.15' },
    io: { time: now - 10, at: now, bid: '120.20', ask: '120.22', bidSize: '50', askSize: '50' },
  };
  assert.throws(() => prepare(
    { kind: 'open', side: 'buyXyz', level: 0, threshold: 3, bands: { open: [3], close: [4.8] } },
    null, thinXyzBooks, mkts, now, funds, 0n, LADDER_CARRY_V2_CONFIG,
  ), /INSUFFICIENT_DEPTH/);

  // 3) 策略层 mtm_stop（3 帧 / >=2000ms）透传 urgent: true -> 20bp 紧急限价平仓
  const mtmCtx = setup(t);
  await mtmCtx.warm();
  assert.equal((await mtmCtx.open(12)).layers, 1);
  // 推进 10 分钟（> stopMinAgeHours=9m），单帧大逆向不误触发，持续 3 帧 >= 2000ms 触发 mtm_stop（urgent=true, 20bp 限价）
  mtmCtx.delay(10 * 60_000);
  assert.equal((await mtmCtx.tick(35, 2500)).layers, 1);
  assert.equal((await mtmCtx.tick(35, 1100)).layers, 1);
  const stoppedOut = await mtmCtx.tick(35, 1100);
  assert.equal(stoppedOut.layers, 0, '3 帧 >=2000ms 持续逆向应触发 carry-v3.5 mtm_stop 平仓');
  const exitOrder = mtmCtx.sim.orders().at(-1)!.find(o => o.a === 130001)!;
  // 20bp 紧急卖单限价：aBid0(120) * (1 - 20bp) = 119.76（显著宽于常规 11bp 119.87）
  assert.ok(Number(exitOrder.p) <= 119.80, `expected 20bp urgent sell limit <= 119.80, got ${exitOrder.p}`);
});

test('Phase B 成交后净逆向滑点保护（#45/#46）：平行跳价零误杀、单笔开/平 >10bp 熔断、3 笔均值 >6bp 熔断、追平绝不双罚', async t => {
  // 1) 底层平行跳涨 +10bp（buyXyz 时 xyz 买贵 +10bp、io 卖贵 +10bp -> totalAdverseSlipBp = 0bp）：零误熔断
  const pCtx = setup(t);
  await pCtx.warm();
  pCtx.sim.state.fillPx = (_d, buy, lim) => {
    const base = buy ? 120.01 : 120.14;
    const shifted = Math.round(base * 1.0010 * 100) / 100;
    return String(buy ? Math.min(shifted, Number(lim)) : Math.max(shifted, Number(lim)));
  };
  assert.equal((await pCtx.open(12)).layers, 1);
  assert.notEqual(pCtx.instance().view().reason, 'circuit');
  assert.equal(pCtx.instance().view().rolling.cbUntil, null);

  // 2) 开仓单笔净逆向 > 10bp（双腿各吃满 11bp 限价 = +22bp 净逆向）：立刻触发 30s 熔断且 cbStage 不被 recordCleanFill 清零
  const sCtx = setup(t);
  await sCtx.warm();
  sCtx.sim.state.fillPx = (_d, _buy, lim) => lim;
  assert.equal((await sCtx.open(14)).layers, 1);
  const afterOpenSlip = sCtx.instance().view();
  assert.ok(afterOpenSlip.rolling.cbUntil !== null && afterOpenSlip.rolling.cbUntil > sCtx.now(), '开仓 +22bp 净逆向必须立刻触发滑点熔断');
  assert.equal(sCtx.instance().estimator.snapshot().cbStage, 1, '触发滑点熔断当笔绝不可被 recordCleanFill 清零 cbStage');

  // 3) 平仓单笔净逆向 > 10bp 触发熔断，且 pendingExitRef 消费后清空、后续周期核账绝不重复计入
  const eCtx = setup(t);
  await eCtx.warm();
  assert.equal((await eCtx.open(14)).layers, 1);
  eCtx.sim.state.fillPx = (_d, _buy, lim) => lim; // 平仓吃满 +22bp 净逆向
  assert.equal((await eCtx.tick(0, 2500)).layers, 0);
  const cb1 = eCtx.instance().view().rolling.cbUntil;
  assert.ok(cb1 !== null && cb1 > eCtx.now(), '平仓 +22bp 净逆向必须触发滑点熔断');
  const stageAfterExit = eCtx.instance().estimator.snapshot().cbStage;
  eCtx.delay(25_000);
  await eCtx.instance().housekeep();
  assert.equal(eCtx.instance().estimator.snapshot().cbStage, stageAfterExit, 'pendingExitRef 消费后后续核账不得重复计入');

  // 4) 滚动 3 笔均值 > 6bp（每笔干净成交双腿各逆向 0.04 ≈ +3.33bp、合计 +6.66bp <= 10bp，验证 recordCleanFill 不清空 recentFillSlips）：第 3 笔精确熔断
  const rCtx = setup(t);
  await rCtx.warm();
  let rBasis = 14;
  rCtx.sim.state.fillPx = (d, buy, lim) => {
    const tk = makeBookTick(rCtx.now(), rBasis);
    const base = d === 'xyz' ? (buy ? tk.aAsk0 : tk.aBid0) : (buy ? tk.bAsk0 : tk.bBid0);
    const slipped = Math.round((base + (buy ? 0.04 : -0.04)) * 100) / 100;
    return String(buy ? Math.min(slipped, Number(lim)) : Math.max(slipped, Number(lim)));
  };
  rBasis = 14;
  assert.equal((await rCtx.open(14)).layers, 1); // 第 1 笔 +6.66bp -> 不熔断
  assert.equal(rCtx.instance().view().rolling.cbUntil, null);
  rBasis = 18;
  assert.equal((await rCtx.open(18)).layers, 2); // 第 2 笔 +6.66bp -> 不熔断
  assert.equal(rCtx.instance().view().rolling.cbUntil, null);
  rBasis = 22;
  assert.equal((await rCtx.open(22)).layers, 3); // 第 3 笔 +6.66bp -> 3 笔均值 6.66bp > 6bp 精确熔断！
  assert.ok(rCtx.instance().view().rolling.cbUntil !== null && rCtx.instance().view().rolling.cbUntil! > rCtx.now(), '连续 3 笔各 ~6.66bp 逆向滑点必须触发滚动均值熔断');

  // 5) actRescueOnce 追平吃大滑点（+15bp）绝不计入 recordFillSlippage（只记 1 次 singleLeg，单次不触发熔断）
  const qCtx = setup(t);
  const origQEx = qCtx.api.venue.exchange;
  qCtx.api.venue.exchange = async (payload, seq) => {
    const res = await origQEx(payload, seq);
    qCtx.delay(200);
    return res;
  };
  await qCtx.warm();
  qCtx.sim.state.mode = 'one';
  qCtx.sim.state.fillPx = (_d, _buy, lim) => lim; // 追平吃满限价大滑点
  await qCtx.open(14);
  assert.equal(qCtx.sim.positions.xyz, 0n);
  assert.equal(qCtx.instance().view().rolling.cbUntil, null, '单次 actRescueOnce 追平吃大滑点绝不可误触滑点熔断');
});

test('Phase B 升级兼容回归：旧 carry-v2 state.json 冷预热且停新零写盘；carry-v3.5 持久化恢复与 store.ts 白名单校验', async t => {
  const ctx = setup(t);
  await ctx.warm();
  assert.equal((await ctx.open(14)).layers, 1);
  assert.equal((await ctx.tick(0, 2500)).layers, 0);
  const v35Saved = ctx.log.read();
  assert.equal(v35Saved.estimatorState?.algoVersion, CARRY_ALGO_VERSION);
  assert.ok((v35Saved.estimatorState?.fairDen ?? 0) > 0);

  // 1) 模拟旧版 carry-v2 state.json（无 algoVersion 的 240m EWMA）：重启绝不复用旧 240m 均值（samples 归 0 冷预热），保留水位与熔断，停新零写盘
  const legacyDir = mkdtempSync(join(tmpdir(), 'ladder-v2-to-v35-'));
  t.after(() => rmSync(legacyDir, { recursive: true, force: true }));
  const legacySt = structuredClone(v35Saved);
  legacySt.estimatorState = {
    fairBasisBp: 15, madBasisBp: 2, samples: 80,
    firstAt: ctx.now() - 600_000, lastAt: ctx.now() - 10_000,
    lastFillAAt: ctx.now() - 5_000, lastFillBAt: ctx.now() - 5_000,
    cbUntil: ctx.now() + 20_000, cbStage: 1,
  };
  const legacyData = JSON.stringify(legacySt);
  const legacyPath = join(legacyDir, 'state.json');
  writeFileSync(legacyPath, JSON.stringify({ data: legacyData, checksum: digest(legacyData) }));
  const legacyBytes = readFileSync(legacyPath);
  const legacyStore = journal(legacyDir, 'synthetic');
  t.after(() => legacyStore.close());
  const legacyApp = engine(legacyStore.read(), { ...ctx.api, save: legacyStore.save, pause: () => true });
  await legacyApp.housekeep();
  assert.equal(legacyApp.estimator.snapshot().samples, 0, '旧 carry-v2 240m EWMA 不得混入 carry-v3.5 60m 估计器');
  assert.equal(legacyApp.estimator.snapshot().cbStage, 1, '旧熔断阶梯与冷却必须承接');
  assert.deepEqual(readFileSync(legacyPath), legacyBytes, '升级停新核账期 state.json 必须零写盘');

  // 2) store.ts 白名单强校验拒绝非法 carry-v3.5 estimatorState 字段
  const badEsts = [
    { ...v35Saved.estimatorState!, algoVersion: 'carry-v99' },
    { ...v35Saved.estimatorState!, fairDen: -1 },
    { ...v35Saved.estimatorState!, stopCooldownSide: 'invalid' },
  ];
  for (const badEst of badEsts) {
    const dir = mkdtempSync(join(tmpdir(), 'ladder-est-bad-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const mutated = { ...structuredClone(v35Saved), estimatorState: badEst };
    const data = JSON.stringify(mutated);
    writeFileSync(join(dir, 'state.json'), JSON.stringify({ data, checksum: digest(data) }));
    assert.throws(() => journal(dir, 'synthetic').read(), /WRONG_STATE/);
  }
});

test('r22 方案 A 回归：r20 三层 sellXyz 持仓 state.json 无损交接、升级冻结零写盘与 3 分钟冷预热期正常风控/平仓/老化强平', async t => {
  const ctx = setup(t);
  await ctx.warm();
  // 在 -14 / -18 / -22 bp 连续开 3 层 sellXyz（卖 XYZ / 买 IO，复刻现网 r20 3 层 sellXyz 持仓）
  assert.equal((await ctx.open(-14)).layers, 1);
  assert.equal((await ctx.open(-18)).layers, 2);
  assert.equal((await ctx.open(-22)).layers, 3);
  assert.equal(ctx.instance().view().side, 'sellXyz');
  assert.ok(ctx.sim.positions.xyz < 0n && ctx.sim.positions.io === -ctx.sim.positions.xyz);

  // 将磁盘 state.json 剥离为严格 r20 格式（无 r21/r22 新增字段，layersMeta 无 cloids/filled，无 estimatorState/terminalOrders/appliedFundingHours）
  const cur = ctx.log.read();
  const r20State = {
    version: 2,
    identity: cur.identity,
    total: cur.total,
    cycle: {
      side: cur.cycle!.side,
      bands: cur.cycle!.bands,
      rescues: cur.cycle!.rescues,
      intent: {
        version: cur.cycle!.intent.version,
        identity: cur.cycle!.intent.identity,
        markets: cur.cycle!.intent.markets,
        at: cur.cycle!.intent.at,
        cap: cur.cycle!.intent.cap,
        estimatedLoss: cur.cycle!.intent.estimatedLoss,
        groups: cur.cycle!.intent.groups,
        attempts: cur.cycle!.intent.attempts,
        halt: false,
        done: false,
        observed: cur.cycle!.intent.observed,
        conflicts: cur.cycle!.intent.conflicts,
      },
    },
    nonce: cur.nonce,
    cycles: cur.cycles,
    stop: null,
    action: cur.action,
    lastFillBook: cur.lastFillBook,
    circuit: cur.circuit,
    layersMeta: cur.layersMeta!.map(({ cloids: _c, filled: _f, ...legacy }) => legacy),
    cycleFundingUnits: cur.cycleFundingUnits ?? '0',
  };
  const r20Data = JSON.stringify(r20State);
  const stateFile = join(ctx.sim.dir, 'state.json');
  writeFileSync(stateFile, JSON.stringify({ data: r20Data, checksum: digest(r20Data) }), { mode: 0o600 });
  const r20BytesBefore = readFileSync(stateFile);

  // 1) diagnoseStore 只读核验 r20 持仓账本：零 WRONG_STATE，准确输出 activeLayers=3, cycleSide=sellXyz, hasUncertainGroup=false
  const diag = diagnoseStore(ctx.sim.dir, 'synthetic');
  assert.equal(diag.ok, true);
  assert.equal(diag.stop, null);
  assert.equal(diag.hasCycle, true);
  assert.equal(diag.activeLayers, 3);
  assert.equal(diag.cycleSide, 'sellXyz');
  assert.equal(diag.hasUncertainGroup, false);
  assert.equal(diag.wal.sizeBytes, 0);

  // 2) 以 upgrading=true 启动 r22：核账通过并输出 100% 兼容 publicExecution 的 halted+paused 基线，且对 state.json 零写盘、零下单
  let upgrading = true;
  const r22Store = journal(ctx.sim.dir, 'synthetic');
  t.after(() => r22Store.close());
  const callsBeforeUpgrade = ctx.sim.calls.length;
  const r22App = engine(r22Store.read(), {
    ...ctx.api,
    save: r22Store.save,
    appendWal: r22Store.appendWal,
    syncWalAsync: r22Store.syncWalAsync,
    preopenWal: r22Store.preopenWal,
    pause: () => false,
    upgrading: () => upgrading,
  });
  await r22App.housekeep();
  // 即使推送强烈盈利平仓盘口 (+15bp)，upgrading 冻结期内绝不下单也不改写 state.json
  ctx.delay(2500);
  await r22App.step(makeBookTick(ctx.now(), 15));
  await r22App.backgroundTick();
  const upgView = r22App.view();
  assert.equal(upgView.state, 'halted');
  assert.equal(upgView.reason, 'paused');
  assert.equal(upgView.layers, 3);
  assert.equal(upgView.side, 'sellXyz');
  assert.ok(upgView.xyzQty! < 0 && upgView.ioQty === -upgView.xyzQty!);
  assert.equal(ctx.sim.calls.length, callsBeforeUpgrade, 'upgrading 冻结期内绝不可发单');
  assert.deepEqual(readFileSync(stateFile), r20BytesBefore, 'upgrading 冻结期内 state.json 必须逐字节零写盘');
  assert.deepEqual(publicExecution(upgView, ctx.now()), upgView);

  // 3) 移除 .upgrading 恢复运行 -> 处于 3 分钟冷预热期（samples < 30）：正常 LIFO 盈利平仓与时间老化强平照常放行
  upgrading = false;
  assert.equal(r22App.estimator.snapshot().warmed, false);
  // 盈利回归 (+2bp) -> 冷预热期内立即放行平掉 L3（3 -> 2 层）
  ctx.delay(2500);
  await r22App.step(makeBookTick(ctx.now(), 2));
  assert.equal(r22App.view().layers, 2, 'r20->r22 冷预热 3 分钟内必须允许正常 LIFO 止盈平仓');
  assert.equal(r22App.estimator.snapshot().warmed, false);

  // 推进 4.5 小时（超过中性/负套息 4h 老化上限），2 帧 >= 250ms 触发 time_stop 强平 L2（2 -> 1 层）
  ctx.delay(4.5 * 3_600_000);
  // 用不含跨整点模拟资费的纯净 userFunding 应答（仅验证冷预热期老化强平链路）
  const origInfo = ctx.api.venue.info;
  ctx.api.venue.info = async q => {
    if (q.type === 'userFunding') {
      const start = Number(q.startTime), end = Number(q.endTime);
      const rows: unknown[] = [];
      for (let h = Math.ceil(start / 3_600_000) * 3_600_000; h <= end; h += 3_600_000) {
        if (h < start) continue;
        rows.push(
          { time: h + 100, delta: { type: 'funding', coin: 'xyz:NVDA', szi: formatUnits(ctx.sim.positions.xyz), usdc: '0' } },
          { time: h + 100, delta: { type: 'funding', coin: 'io:NVDA', szi: formatUnits(ctx.sim.positions.io), usdc: '0' } },
        );
      }
      return rows;
    }
    return origInfo(q);
  };
  await r22App.housekeep();
  ctx.delay(1500);
  await r22App.step(makeBookTick(ctx.now(), -20)); // 不满足盈利止盈，仅靠 time_stop 触发第 1 帧
  assert.equal(r22App.view().layers, 2);
  ctx.delay(400);
  await r22App.step(makeBookTick(ctx.now(), -20)); // 第 2 帧 >= 250ms 触发 time_stop 强平 L2
  assert.equal(r22App.view().layers, 1, '冷预热期内必须允许库存老化 time_stop 强平');
});

test('r22 /etc/xyz-io-ladder/flatten 安全平仓开关：最高优先级双腿只减仓逐层平净归零保持停新，且严守安全护栏', async t => {
  const ctx = setup(t);
  let flatten = false;
  let upgrading = false;
  let curTick: LiveBookTick | null = null;
  ctx.sim.state.fillPx = (d, buy, limitPx) => {
    if (!curTick) return limitPx;
    const bbo = d === 'xyz' ? (buy ? curTick.aAsk0 : curTick.aBid0) : (buy ? curTick.bAsk0 : curTick.bBid0);
    const lim = Number(limitPx);
    return String(buy ? Math.min(bbo, lim) : Math.max(bbo, lim));
  };
  const logs: string[] = [];
  const store = ctx.log;
  const makeApp = () => engine(store.read(), {
    ...ctx.api,
    pause: () => ctx.flags.paused,
    upgrading: () => upgrading,
    flatten: () => flatten,
    log: line => logs.push(line),
  });
  let app = makeApp();
  const feed = async (basisBp: number, dt = 1500) => {
    ctx.delay(dt);
    const tk = makeBookTick(ctx.now(), basisBp);
    if (ctx.flags.stale) tk.aAt = ctx.now() - 2500;
    curTick = tk;
    await app.step(tk);
    return app.view();
  };
  const warmAndOpen3 = async () => {
    for (let i = 0; i < 32; i++) await feed(0, 10_000);
    for (const bp of [-18, -18, -18]) {
      await feed(bp, 2500);
      await feed(bp, 600);
    }
  };

  await warmAndOpen3();
  assert.equal(app.view().layers, 3);
  assert.equal(app.view().side, 'sellXyz');

  // 1) upgrading 优先于 flatten；行情过期时 flatten 绝不盲目下单
  flatten = true;
  upgrading = true;
  const calls0 = ctx.sim.calls.length;
  await feed(-25, 2500);
  assert.equal(ctx.sim.calls.length, calls0, 'upgrading 冻结态下 flatten 绝不可下单');
  upgrading = false;

  ctx.flags.stale = true;
  await feed(-25, 2500);
  assert.equal(ctx.sim.calls.length, calls0, '行情过期时 flatten 绝不可盲目下单');
  ctx.flags.stale = false;

  // 2) 即使叠加 paused=true、行情仍逆向 (-25bp 远未达止盈)，flatten 以最高优先级双腿 reduceOnly IOC（20bp 紧急缓冲）逐层平净 3 -> 2 -> 1 -> 0
  ctx.flags.paused = true;
  const v2 = await feed(-25, 2500);
  assert.equal(v2.layers, 2);
  assert.equal(v2.state, 'halted');
  assert.equal(v2.reason, 'paused');
  const lastOrders = ctx.sim.orders().at(-1)!;
  assert.equal(lastOrders.length, 2);
  assert.ok(lastOrders.every(o => o.r === true), 'flatten 必须双腿只减仓 reduceOnly=true');
  assert.equal(lastOrders[0].b, true, 'flatten 仍保持 Buy 腿优先排序');

  const v1 = await feed(-25, 2500);
  assert.equal(v1.layers, 1);
  const v0 = await feed(-25, 2500);
  assert.equal(v0.layers, 0);
  assert.equal(v0.xyzQty, 0);
  assert.equal(v0.ioQty, 0);
  assert.equal(v0.cycles, 1);
  assert.equal(v0.state, 'halted');
  assert.equal(v0.reason, 'paused');
  assert.deepEqual(publicExecution(v0, ctx.now()), v0, 'flatten 归零状态必须 100% 兼容 publicExecution');
  assert.ok(logs.some(l => l.includes('FLATTEN_ACTIVE')));
  assert.ok(logs.some(l => l.includes('FLATTEN_COMPLETE')));
  for (const l of logs) assert.doesNotMatch(l, /0x[0-9a-fA-F]{6,}/);

  // 3) 归零后即使解除 paused 且给强价差信号，只要 flatten 仍在就永久禁开新仓
  ctx.flags.paused = false;
  const callsAfterFlat = ctx.sim.calls.length;
  await feed(35, 7000);
  await feed(35, 600);
  assert.equal(ctx.sim.calls.length, callsAfterFlat, 'flatten 存在时归零后绝不可开新仓');
  assert.equal(app.view().state, 'halted');
  assert.equal(app.view().reason, 'paused');

  // 4) 管理员删除 flatten 后恢复正常开仓
  flatten = false;
  await feed(45, 2500);
  const reopened = await feed(45, 600);
  assert.equal(reopened.layers, 1);

  // 5) 独立场景：stop='loss' 时仍允许 flatten 安全平净持仓；stop='uncertain' 与 stop='partial' 严格硬阻断 flatten
  const mkSub = () => {
    const sub = setup(t);
    let subFlat = false;
    const subLogs: string[] = [];
    let subTick: LiveBookTick | null = null;
    sub.sim.state.fillPx = (d, buy, limitPx) => {
      if (!subTick) return limitPx;
      const bbo = d === 'xyz' ? (buy ? subTick.aAsk0 : subTick.aBid0) : (buy ? subTick.bAsk0 : subTick.bBid0);
      const lim = Number(limitPx);
      return String(buy ? Math.min(bbo, lim) : Math.max(bbo, lim));
    };
    const build = () => engine(sub.log.read(), {
      ...sub.api,
      flatten: () => subFlat,
      log: line => subLogs.push(line),
    });
    let subApp = build();
    const subFeed = async (bp: number, dt = 1500) => {
      sub.delay(dt);
      subTick = makeBookTick(sub.now(), bp);
      await subApp.step(subTick);
      return subApp.view();
    };
    return {
      sub, subLogs, subFeed,
      setFlat: (v: boolean) => { subFlat = v; },
      reload: () => { subApp = build(); return subApp; },
    };
  };

  // 5a) stop='loss' 下仍允许 flatten 安全平净并真实核账归零
  const lossSub = mkSub();
  for (let i = 0; i < 32; i++) await lossSub.subFeed(0, 10_000);
  await lossSub.subFeed(-18, 2500);
  assert.equal((await lossSub.subFeed(-18, 600)).layers, 1);
  const stLoss = lossSub.sub.log.read();
  stLoss.stop = 'loss';
  lossSub.sub.log.save(stLoss);
  const lossApp = lossSub.reload();
  lossSub.setFlat(true);
  await lossApp.housekeep();
  const flatFromLoss = await lossSub.subFeed(-25, 2500);
  assert.equal(flatFromLoss.layers, 0, 'stop=loss 时 flatten 必须允许安全平净已核实持仓');
  assert.equal(flatFromLoss.xyzQty, 0);
  assert.equal(lossSub.sub.log.read().cycle, null);

  // 5b) stop='uncertain' 与 stop='partial' 时必须严格硬阻断 flatten（零发单）
  for (const blockedStop of ['uncertain', 'partial'] as const) {
    const blkSub = mkSub();
    for (let i = 0; i < 32; i++) await blkSub.subFeed(0, 10_000);
    await blkSub.subFeed(-18, 2500);
    assert.equal((await blkSub.subFeed(-18, 600)).layers, 1);
    const stBlk = blkSub.sub.log.read();
    stBlk.stop = blockedStop;
    blkSub.sub.log.save(stBlk);
    const blkApp = blkSub.reload();
    blkSub.setFlat(true);
    const callsBefore = blkSub.sub.sim.calls.length;
    await blkApp.housekeep();
    await blkSub.subFeed(0, 2500);
    assert.equal(blkSub.sub.sim.calls.length, callsBefore, `stop=${blockedStop} 时 flatten 必须硬阻断不下单`);
    assert.ok(blkSub.subLogs.some(l => l.includes('FLATTEN_BLOCKED_STOP')));
  }

  // 6) 残层 < $10（如部分成交裁剪后 L1=0.09, L2=0.02）在 flatten 下合并至 >= $10.5 或全平 hedged，防止 minTradeNtlRejected 死循环
  const dustNow = Date.now();
  const mkts = { xyz: { asset: 130001, szDecimals: 3 }, io: { asset: 120001, szDecimals: 3 } };
  const books = {
    xyz: { time: dustNow - 10, at: dustNow, bid: '120.00', ask: '120.01', bidSize: '20', askSize: '20' },
    io: { time: dustNow - 40, at: dustNow, bid: '120.00', ask: '120.01', bidSize: '20', askSize: '20' },
  };
  const dustOrders = prepare(
    { kind: 'close', side: 'buyXyz', level: 1, threshold: 0, bands: { open: [3], close: [4.8] }, urgent: true, flatten: true },
    { side: 'sellXyz', bands: { open: [3], close: [4.8] }, rescues: 0, intent: { groups: [] } as never },
    books,
    mkts,
    dustNow,
    null,
    0n,
    LADDER_CARRY_V2_CONFIG,
    {
      layersMeta: [
        { entryAt: 1, side: 'sellXyz', qty: '0.09', notionalUsd: 10.8, openEdgeBp: 10, xyzEntryPx: 120, ioEntryPx: 119.88, fundingUsd: 0, lastFundingHour: 0 },
        { entryAt: 2, side: 'sellXyz', qty: '0.02', notionalUsd: 2.4, openEdgeBp: 10, xyzEntryPx: 120, ioEntryPx: 119.88, fundingUsd: 0, lastFundingHour: 0 },
      ],
      net: { xyz: -parseUnits('0.11'), io: parseUnits('0.11') },
    },
  );
  assert.equal(dustOrders[0].size, '0.11', '残层 $2.4 < $10 且下层有仓时应合并全平 0.11 避免 minTradeNtlRejected');
  assert.ok(dustOrders.every(o => o.reduceOnly === true));
});

test('R3 P0-1 / P1-1 回归：POST /exchange 在途遇 .upgrading 仍完成 ack 落盘、WAL 截断与单腿追平；backgroundTick 提交复检 upgrading', async t => {
  // 1) P0-1：在 POST /exchange 飞行途中出现 .upgrading 且恰好单腿成交 -> 必须完成 ack 写盘、截断 WAL 并执行 actRescueOnce 收敛单腿敞口
  const ctx = setup(t);
  let upgrading = false;
  const origEx = ctx.api.venue.exchange;
  let injectedMidFlight = false;
  ctx.api.venue.exchange = async (payload, seq) => {
    const res = await origEx(payload, seq);
    ctx.delay(200);
    if (!injectedMidFlight) {
      injectedMidFlight = true;
      upgrading = true; // 模拟在 POST /exchange 期间更新器写入 .upgrading！
    }
    return res;
  };
  let curTick: LiveBookTick | null = null;
  ctx.sim.state.fillPx = (d, buy, limitPx) => {
    if (!curTick) return limitPx;
    const bbo = d === 'xyz' ? (buy ? curTick.aAsk0 : curTick.aBid0) : (buy ? curTick.bAsk0 : curTick.bBid0);
    const lim = Number(limitPx);
    return String(buy ? Math.min(bbo, lim) : Math.max(bbo, lim));
  };
  const app = engine(ctx.log.read(), {
    ...ctx.api,
    upgrading: () => upgrading,
  });
  const feed = async (bp: number, dt = 1500) => {
    ctx.delay(dt);
    curTick = makeBookTick(ctx.now(), bp);
    await app.step(curTick);
    return app.view();
  };
  for (let i = 0; i < 32; i++) await feed(0, 10_000);
  // 首笔开仓设单腿成交 mode='one'，飞行中触发 upgrading=true
  ctx.sim.state.mode = 'one';
  await feed(-18, 2500);
  await feed(-18, 600);
  assert.equal(injectedMidFlight, true);
  // 单腿敞口必须已在同一步内通过 actRescueOnce 收敛归零，WAL 为空且 stop === null（绝不脏留 WAL 永久锁 uncertain）
  assert.equal(ctx.sim.positions.xyz, 0n, '在途遇 .upgrading 仍必须完成单腿追平归零');
  assert.equal(ctx.sim.positions.io, 0n);
  const diagAfter = diagnoseStore(ctx.sim.dir, 'synthetic');
  assert.equal(diagAfter.ok, true);
  assert.equal(diagAfter.stop, null, '在途收敛后绝不可误锁 uncertain');
  assert.equal(diagAfter.wal.sizeBytes, 0, 'ack 写盘后 WAL 必须已截断清空');

  // 2) P1-1：backgroundTick 在锁外 inspect 期间出现 .upgrading -> 临界区必须放弃提交，对 state.json 零写盘
  const bgCtx = setup(t);
  await bgCtx.warm();
  assert.equal((await bgCtx.open(-18)).layers, 1);
  let bgUpgrading = false;
  const bgApp = engine(bgCtx.log.read(), {
    ...bgCtx.api,
    upgrading: () => bgUpgrading,
  });
  await bgApp.housekeep();
  const statePath = join(bgCtx.sim.dir, 'state.json');
  const bytesBefore = readFileSync(statePath);
  bgCtx.delay(15_000);
  const origBgInfo = bgCtx.api.venue.info;
  let flipped = false;
  bgCtx.api.venue.info = async q => {
    const out = await origBgInfo(q);
    if (q.type === 'clearinghouseState' && !flipped) {
      flipped = true;
      bgUpgrading = true; // 锁外 inspect 返回期间 .upgrading 到达
    }
    return out;
  };
  await bgApp.backgroundTick();
  assert.equal(flipped, true);
  assert.deepEqual(readFileSync(statePath), bytesBefore, 'backgroundTick 提交临界区发现 upgrading 必须放弃写盘');
});

test('r23 exec-events.jsonl 账本：轮转(.1)、跨重启游标续读、断电半行跳过、升级冻结零写盘、0x 拦截与非致命 I/O 容错', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ladder-events-unit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1) 升级冻结态严格零写盘（绝不新建 exec-events.jsonl）
  let frozen = true;
  let now = 1_765_700_000_000;
  const log1 = createExecEventLog(dir, {
    bootId: '111111111111',
    maxFileBytes: 750,
    isFrozen: () => frozen,
    now: () => (now += 10),
  });
  t.after(() => log1.close());
  assert.equal(log1.append('lifecycle', { event: 'start', code: null }), null);
  assert.equal(log1.stats().seq, 0);
  assert.equal(log1.stats().writtenBytes, 0);
  assert.throws(() => statSync(log1.activePath), /ENOENT/);

  // 2) 解冻后正常写入、拦截 0x/0X 与 >16KiB 超大行并计数 dropped
  frozen = false;
  assert.equal(log1.append('lifecycle', { event: 'bad', addr: '0x1234abcd' }), null);
  assert.equal(log1.append('lifecycle', { event: 'bad2', addr: '0XABCD' }), null);
  assert.equal(log1.append('lifecycle', { event: 'huge', pad: 'a'.repeat(17_000) }), null);
  assert.equal(log1.stats().dropped, 3);
  assert.equal(log1.stats().seq, 0);

  // 3) 写入多条触发 .1 轮转
  for (let i = 1; i <= 6; i++) {
    const ev = log1.append('lifecycle', { event: 'step_' + i, code: null, pad: 'z'.repeat(60) });
    assert.ok(ev && ev.seq === i);
  }
  assert.equal(log1.stats().rotated, true);
  assert.ok(statSync(log1.rotatedPath).size > 0);
  assert.ok(statSync(log1.activePath).size > 0);
  log1.close();

  // 4) 模拟重启新 bootId 继续追加，并在末尾注入断电半行损坏（不阻断读取）
  const log2 = createExecEventLog(dir, {
    bootId: '222222222222',
    maxFileBytes: 1024 * 1024,
    now: () => (now += 10),
  });
  t.after(() => log2.close());
  assert.ok(log2.append('lifecycle', { event: 'reboot_1', code: null }));
  assert.ok(log2.append('lifecycle', { event: 'reboot_2', code: null }));
  appendFileSync(log2.activePath, '{"schema":1,"bootId":"222222222222","seq":3'); // 损坏半行

  // 5) 分页读取跨越 .1 -> active 且无缝跨越 boot1 -> boot2（truncated=false）
  const collected: Array<{ bootId: string; seq: number; event: string }> = [];
  let cursor: string | null = null;
  for (let page = 0; page < 10; page++) {
    const res = log2.readAfter(cursor, 2);
    assert.equal(res.schema, 1);
    assert.equal(res.bootId, '222222222222');
    assert.equal(res.headSeq, 2);
    assert.equal(res.truncated, false);
    for (const ev of res.events) {
      collected.push({ bootId: ev.bootId, seq: ev.seq, event: String(ev.event) });
    }
    cursor = res.cursor;
    if (!res.hasMore) break;
  }
  assert.equal(collected.length, 8);
  assert.deepEqual(collected.map(x => `${x.bootId}:${x.seq}`), [
    '111111111111:1', '111111111111:2', '111111111111:3', '111111111111:4',
    '111111111111:5', '111111111111:6', '222222222222:1', '222222222222:2',
  ]);

  // 6) 已被轮转淘汰的旧游标 -> truncated=true 并返回最早可用事件
  const evicted = log2.readAfter('aaaaaaaaaaaa:99', 3);
  assert.equal(evicted.truncated, true);
  assert.equal(evicted.events.length, 3);
  assert.equal(evicted.events[0].bootId, '111111111111');
  assert.equal(evicted.events[0].seq, 1);
  assert.equal(evicted.hasMore, true);

  // 7) 当前 bootId:0 游标 -> truncated=false，从当前 bootId 首条开始
  const bootZero = log2.readAfter('222222222222:0', 10);
  assert.equal(bootZero.truncated, false);
  assert.equal(bootZero.events.length, 2);
  assert.equal(bootZero.events[0].bootId, '222222222222');
  assert.equal(bootZero.events[0].seq, 1);

  // 8) 非致命磁盘异常（目录不存在）绝不抛错，递增 dropped
  const badLog = createExecEventLog(join(dir, 'nonexistent', 'nested'), { bootId: '333333333333' });
  assert.equal(badLog.append('lifecycle', { event: 'fail_safe' }), null);
  assert.equal(badLog.stats().dropped, 1);
  assert.equal(badLog.stats().seq, 0);

  // 9) store.ts validEstimatorState 兼容可选 recentFillSlips 且拦截越界值
  const sStore = journal(dir, 'slip-persist');
  sStore.init();
  const st = sStore.read();
  st.estimatorState = {
    algoVersion: CARRY_ALGO_VERSION,
    fairBasisBp: 1.2,
    madBasisBp: 0.5,
    samples: 40,
    firstAt: now - 200_000,
    lastAt: now - 1000,
    lastFillAAt: 0,
    lastFillBAt: 0,
    cbUntil: null,
    cbStage: 0,
    recentFillSlips: [1.5, -0.4, 3.2],
  };
  sStore.save(st);
  const reloaded = sStore.read();
  assert.deepEqual(reloaded.estimatorState?.recentFillSlips, [1.5, -0.4, 3.2]);
  const badState = { ...reloaded, estimatorState: { ...reloaded.estimatorState!, recentFillSlips: Array(17).fill(1) } };
  const badData = JSON.stringify(badState);
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ data: badData, checksum: digest(badData) }));
  assert.throws(() => sStore.read(), /WRONG_STATE/);
  sStore.close();
});

test('r23 classifyExchangeErrors 白名单映射：覆盖 10 类拒单且零泄露原始错误串与 0x', () => {
  const cases: Array<[string, string]> = [
    ['Order rejected: oracle price deviation', 'oracle'],
    ['Order could not immediately match (iocCancelRejected)', 'ioc_cancel'],
    ['Order must have minimum value of $10 (minTradeNtlRejected)', 'min_ntl'],
    ['Insufficient margin to place order (perpMarginRejected)', 'margin'],
    ['Reduce only order would increase position', 'reduce_only'],
    ['Invalid tick price', 'tick'],
    ['Exceeded open interest cap', 'oi_cap'],
    ['Exceeds max position limit', 'max_pos'],
    ['Too many requests: rate limit', 'rate_limit'],
    ['Unrecognized error referencing 0xdeadbeef12345678', 'other'],
  ];
  for (const [raw, expected] of cases) {
    assert.equal(classifyExchangeErrorText(raw), expected);
    assert.match(expected, /^[a-z_]{1,24}$/);
  }
  const codes = classifyExchangeErrors({
    status: 'ok',
    response: { type: 'order', data: { statuses: [{ filled: { oid: 1, totalSz: '0.1' } }, { error: 'oracleRejected 0xabc' }] } },
  });
  assert.deepEqual(codes, [null, 'oracle']);
});

test('r23 全链路事件记录（6 类事件）、保留发单前参考价、/v1/metrics 精确 15 键、/v1/events 分页与升级冻结零写盘', async t => {
  const ctx = setup(t);
  let upgrading = false;
  let flattening = false;
  const evLog = createExecEventLog(ctx.sim.dir, {
    bootId: 'abcdef012345',
    isFrozen: () => upgrading,
    now: () => ctx.now(),
  });
  t.after(() => evLog.close());

  const origEx = ctx.api.venue.exchange;
  const fakeTimings = new Map<number, { seq: number; dispatchMono: number; sendMs: number; headersMs: number; ackMs: number; reusedSocket: boolean }>();
  let curTick: LiveBookTick | null = null;
  // 让开仓成交价与发单前 BBO 产生可控滑点，验证 reconcile 保留了发单前 xyzRefPx/ioRefPx（不被 VWAP 覆盖）
  let slipDelta = 0.04;
  ctx.sim.state.fillPx = (d, buy, lim) => {
    if (!curTick) return lim;
    const bbo = d === 'xyz' ? (buy ? curTick.aAsk0 : curTick.aBid0) : (buy ? curTick.bAsk0 : curTick.bBid0);
    const px = buy ? Math.min(Number(lim), bbo + slipDelta) : Math.max(Number(lim), bbo - slipDelta);
    return String(Math.round(px * 100) / 100);
  };

  const app = engine(ctx.log.read(), {
    ...ctx.api,
    events: evLog,
    walBytes: ctx.log.walBytes,
    version: LADDER_RUNTIME_VERSION,
    upgrading: () => upgrading,
    flatten: () => flattening,
    venue: {
      ...ctx.api.venue,
      exchange: async (payload, seq) => {
        const res = await origEx(payload, seq);
        fakeTimings.set(seq, { seq, dispatchMono: performance.now(), sendMs: 0.4, headersMs: 12.5, ackMs: 18.2, reusedSocket: true });
        return res;
      },
      exchangeTiming: seq => fakeTimings.get(seq),
    },
  });

  // 1) 冻结期 housekeep + step 严格零写盘（exec-events.jsonl 尚未创建）
  upgrading = true;
  await app.housekeep();
  ctx.delay(1000);
  curTick = makeBookTick(ctx.now(), 0);
  await app.step(curTick);
  assert.throws(() => statSync(evLog.activePath), /ENOENT/, 'upgrading 冻结期严禁创建或写入 exec-events.jsonl');
  upgrading = false;

  const feed = async (bp: number, dt = 10_000) => {
    ctx.delay(dt);
    curTick = makeBookTick(ctx.now(), bp);
    await app.step(curTick);
    return app.view();
  };

  // 2) 预热 32 帧（跨越 >60s 自动落盘 gate_summary + lifecycle:start）
  for (let i = 0; i < 32; i++) await feed(0, 10_000);

  // 3) 常规开仓 -> 成交滑点 -> 常规平仓归零（产出 dispatch, reconcile, cycle_close）
  slipDelta = 0.04; // ~3.33bp/腿 -> ~6.67bp 净逆向滑点（不触发 10bp 单笔熔断）
  await feed(18, 2500);
  const opened = await feed(18, 600);
  assert.equal(opened.layers, 1);
  assert.ok(publicExecution(opened, ctx.now()) !== null, '18745/v1/ladder 必须 100% 保持既有白名单兼容');

  slipDelta = 0;
  const closed = await feed(-20, 2500);
  assert.equal(closed.layers, 0);
  assert.equal(closed.cycles, 1);

  // 4) 触发单笔 >10bp 逆向滑点熔断（产出 circuit:adverse_slippage），随后 flatten 归零（产出 flatten_start + flatten_complete + clean_fill_reset）
  ctx.sim.fills.length = 0; // live-sim 用 fills.find 首笔价算 closedPnl，新一轮改 slipDelta 前清空旧轮模拟成交
  ctx.delay(7000);
  slipDelta = 0.08; // ~6.67bp/腿 -> ~13.3bp > 10bp 单笔熔断！
  await feed(18, 2500);
  const opened2 = await feed(18, 600);
  assert.equal(opened2.layers, 1);

  // 开启 flatten 触发 flatten_start + flatten_complete lifecycle
  slipDelta = 0;
  flattening = true;
  const flatRes = await feed(0, 2500);
  assert.equal(flatRes.layers, 0);
  assert.equal(flatRes.cycles, 2);
  flattening = false;

  // 5) 冷却后模拟双腿 IOC 零成交 miss（产出 rejectCode: 'other' + outcome: 'zero_miss'，不产出虚假 cycle_close）
  for (let i = 0; i < 4; i++) await feed(0, 10_000);
  ctx.sim.state.mode = 'miss';
  await feed(18, 2500);
  await feed(18, 600);
  ctx.sim.state.mode = 'both';

  // 6) 触发 WS reset lifecycle + stop 刷出尾窗 gate_summary
  app.onGap(true);
  app.stop();

  // 核验落盘 NDJSON：零 0x、全 6 类事件齐全、字段完整
  const rawText = readFileSync(evLog.activePath, 'utf8');
  assert.ok(!rawText.includes('0x') && !rawText.includes('0X'), 'exec-events.jsonl 绝不可含 0x/0X');
  const allEvents = evLog.readAfter(null, 200).events;
  const types = new Set(allEvents.map(e => e.type));
  for (const required of ['lifecycle', 'gate_summary', 'dispatch', 'reconcile', 'cycle_close', 'circuit'] as const) {
    assert.ok(types.has(required), `缺少事件类型 ${required}`);
  }
  const firstDispatch = allEvents.find(e => e.type === 'dispatch')!;
  assert.equal(firstDispatch.action, 'open');
  assert.equal(firstDispatch.sendMs, 0.4);
  assert.equal(firstDispatch.headersMs, 12.5);
  assert.equal(firstDispatch.ackMs, 18.2);
  assert.equal(firstDispatch.reusedSocket, true);
  assert.ok(typeof firstDispatch.limitCushionBp === 'number' && (firstDispatch.limitCushionBp as number) >= 11);
  assert.ok(firstDispatch.features && typeof firstDispatch.features === 'object');
  const cloidHash = firstDispatch.cloidHash as { xyz: string; io: string };
  assert.match(cloidHash.xyz, /^[0-9a-f]{16}$/);
  assert.match(cloidHash.io, /^[0-9a-f]{16}$/);

  const firstRec = allEvents.find(e => e.type === 'reconcile' && e.outcome === 'full')!;
  assert.ok(typeof firstRec.adverseSlipBp === 'number' && (firstRec.adverseSlipBp as number) > 4, '应保留发单前参考价算出真实逆向滑点');
  assert.equal(firstRec.xyzRefPx, firstDispatch.xyzRefPx);
  assert.equal(firstRec.ioRefPx, firstDispatch.ioRefPx);
  assert.equal(firstRec.side, 'buyXyz');

  const missRec = allEvents.find(e => e.type === 'reconcile' && e.outcome === 'zero_miss');
  assert.ok(missRec, '应记录 zero_miss 核账事件');
  assert.equal(missRec!.side, 'buyXyz');
  const missDisp = allEvents.find(e => e.type === 'dispatch' && e.cycleId === missRec!.cycleId && e.groupSeq === missRec!.groupSeq);
  assert.ok(missDisp && Array.isArray(missDisp.acks));
  const missAcks = missDisp!.acks as Array<{ rejectCode: string | null }>;
  assert.ok(missAcks.some(a => a.rejectCode === 'other'), '应归类拒单原因 rejectCode');

  const cycleEvs = allEvents.filter(e => e.type === 'cycle_close');
  assert.equal(cycleEvs.length, 2, '仅真实成交轮次产出 cycle_close，首单零成交 miss 不应产出虚假 cycle_close');
  assert.equal(cycleEvs[0].cyclesTotal, 1);
  assert.equal(typeof cycleEvs[0].grossUsdc, 'number');
  assert.equal(typeof cycleEvs[0].expectedRebateUsdc, 'number');
  assert.ok(allEvents.some(e => e.type === 'lifecycle' && e.event === 'flatten_complete'), '应记录 flatten_complete');

  const circuitEv = allEvents.find(e => e.type === 'circuit' && e.trigger === 'adverse_slippage');
  assert.ok(circuitEv, '应记录 adverse_slippage 熔断事件');

  // 核验 /v1/metrics 精确 15 顶层键与各子对象精确键数
  const mv = app.metricsView();
  assert.deepEqual(Object.keys(mv).sort(), [
    'adverseSlipBp', 'algoVersion', 'at', 'events', 'httpRttMs', 'lifetime', 'modeFlags',
    'periodCashUsdc', 'prepMs', 'schema', 'session', 'topGateBlocks', 'unrealizedUsd', 'version', 'walBytes',
  ]);
  assert.equal(Object.keys(mv.modeFlags).length, 3);
  assert.equal(Object.keys(mv.events).length, 6);
  assert.equal(Object.keys(mv.session).length, 6);
  assert.equal(Object.keys(mv.lifetime).length, 5);
  assert.equal(Object.keys(mv.adverseSlipBp).length, 3);
  assert.equal(Object.keys(mv.prepMs).length, 6);
  assert.equal(Object.keys(mv.httpRttMs).length, 3);
  assert.equal(mv.version, LADDER_RUNTIME_VERSION);
  assert.equal(mv.algoVersion, CARRY_ALGO_VERSION);
  assert.ok(mv.session.fills >= 2);
  assert.ok(mv.session.zeroMisses >= 1);
  assert.ok(mv.httpRttMs.last === 18.2);
  assert.ok(mv.adverseSlipBp.max !== null && mv.adverseSlipBp.max > 10);
  assert.ok(mv.adverseSlipBp.recent3.length >= 2 && mv.adverseSlipBp.recent3.length <= 3);
  assert.ok(mv.topGateBlocks.length >= 1 && mv.topGateBlocks.length <= 8);
  assert.ok(!JSON.stringify(mv).includes('0x') && !JSON.stringify(mv).includes('0X'));

  // 7) 核验 statusServer 回环接口：1-arg 向后兼容 + 2-arg /v1/metrics & /v1/events 鉴权/400/503/分页
  const legacySrv = statusServer(() => app.view());
  await new Promise<void>(r => legacySrv.listen(0, '127.0.0.1', r));
  t.after(() => { legacySrv.close(); legacySrv.closeAllConnections?.(); });
  const legacyPort = (legacySrv.address() as { port: number }).port;
  const hit = (port: number, path: string, extraHeaders: Record<string, string> = {}, method = 'GET') =>
    new Promise<{ status: number; body: string; pid?: string }>((resolve, reject) => {
      const req = httpRequest({
        hostname: '127.0.0.1', port, path, method,
        headers: { host: '127.0.0.1:18745', 'x-xyz-lab': '1', ...extraHeaders },
      }, res => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', c => { body += c; });
        res.once('end', () => resolve({ status: res.statusCode ?? 0, body, pid: String(res.headers['x-worker-pid'] ?? '') }));
      });
      req.once('error', reject);
      req.end();
    });
  assert.equal((await hit(legacyPort, '/v1/ladder')).status, 200);
  assert.equal((await hit(legacyPort, '/v1/metrics')).status, 403);
  assert.equal((await hit(legacyPort, '/v1/events')).status, 403);

  let injectLeak = false;
  const srv = statusServer(() => app.view(), {
    metrics: () => injectLeak ? { ...app.metricsView(), bad: '0x1234' } : app.metricsView(),
    events: (after, limit) => evLog.readAfter(after, limit),
  });
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => { srv.close(); srv.closeAllConnections?.(); });
  const port = (srv.address() as { port: number }).port;

  const mRes = await hit(port, '/v1/metrics');
  assert.equal(mRes.status, 200);
  assert.equal(mRes.pid, String(process.pid));
  assert.equal(Object.keys(JSON.parse(mRes.body)).length, 15);
  assert.equal((await hit(port, '/v1/metrics', { 'x-xyz-lab': '0' })).status, 403);
  assert.equal((await hit(port, '/v1/metrics', {}, 'POST')).status, 403);
  assert.equal((await hit(port, '/v1/metrics', { origin: 'http://evil.test' })).status, 403);

  const ePage1 = await hit(port, '/v1/events?limit=2');
  assert.equal(ePage1.status, 200);
  const p1 = JSON.parse(ePage1.body);
  assert.equal(p1.schema, 1);
  assert.equal(p1.events.length, 2);
  assert.equal(p1.hasMore, true);
  const ePage2 = await hit(port, `/v1/events?after=${p1.cursor}&limit=2`);
  assert.equal(ePage2.status, 200);
  const p2 = JSON.parse(ePage2.body);
  assert.equal(p2.truncated, false);
  assert.equal(p2.events[0].seq, p1.events[1].seq + 1);

  for (const badPath of [
    '/v1/events?after=notvalid',
    '/v1/events?limit=0',
    '/v1/events?limit=201',
    '/v1/events?foo=bar',
    '/v1/events?limit=10&limit=20',
    '/v1/events?after=0x111111111111:1',
  ]) {
    assert.equal((await hit(port, badPath)).status, 400, `非法参数 ${badPath} 必须返回 400`);
  }

  injectLeak = true;
  assert.equal((await hit(port, '/v1/metrics')).status, 503, '含 0x 的 metrics 必须被防御拦断返回 503');
  injectLeak = false;
  assert.equal(shortHash('0x' + 'aa'.repeat(16)).length, 16);
});

test('r23 R3 审查回归：step 发单前零事件落盘、空日志淘汰游标回退 bootId:0、当前 boot 轮转截断、>1000bp 滑点钳位与 reconcile.side', async t => {
  // 1) P1 #3: 空日志遇旧游标 -> truncated=true 且 cursor 回退为 currentBootId:0，下一轮不再重复 sync_gap
  const emptyDir = mkdtempSync(join(tmpdir(), 'ladder-empty-ev-'));
  t.after(() => rmSync(emptyDir, { recursive: true, force: true }));
  const emptyLog = createExecEventLog(emptyDir, { bootId: 'bbbbbbbbbbbb' });
  t.after(() => emptyLog.close());
  const ev1 = emptyLog.readAfter('aaaaaaaaaaaa:42', 100);
  assert.equal(ev1.truncated, true);
  assert.equal(ev1.events.length, 0);
  assert.equal(ev1.cursor, 'bbbbbbbbbbbb:0');
  assert.equal(ev1.hasMore, false);
  const ev2 = emptyLog.readAfter(ev1.cursor, 100);
  assert.equal(ev2.truncated, false);
  assert.equal(ev2.events.length, 0);
  assert.equal(ev2.cursor, 'bbbbbbbbbbbb:0');
  assert.equal(ev2.hasMore, false);

  // 2) P3 #1: 当前 boot 已发生二次轮转淘汰 seq=1 -> readAfter("bootId:0") 必须标记 truncated=true
  const rotDir = mkdtempSync(join(tmpdir(), 'ladder-rot-bootzero-'));
  t.after(() => rmSync(rotDir, { recursive: true, force: true }));
  let rotNow = 1_765_800_000_000;
  const rotLog = createExecEventLog(rotDir, {
    bootId: 'cccccccccccc',
    maxFileBytes: 420,
    now: () => (rotNow += 10),
  });
  t.after(() => rotLog.close());
  for (let i = 1; i <= 8; i++) {
    rotLog.append('lifecycle', { event: 'rot_' + i, code: null, pad: 'x'.repeat(60) });
  }
  const bootZeroTrunc = rotLog.readAfter('cccccccccccc:0', 100);
  assert.equal(bootZeroTrunc.truncated, true);
  assert.ok(bootZeroTrunc.events.length > 0 && bootZeroTrunc.events[0].seq > 1);

  // 3) P1 #2 (发单前严格零事件 I/O) + P1 #1 (>1000bp 滑点钳位至 [-1000,1000]) + P3 #3 (reconcile.side 含 single_leg)
  const ctx = setup(t);
  const rawEvLog = createExecEventLog(ctx.sim.dir, {
    bootId: 'dddddddddddd',
    now: () => ctx.now(),
  });
  t.after(() => rawEvLog.close());
  let appendCalls = 0;
  const spiedEvLog: typeof rawEvLog = {
    ...rawEvLog,
    append(type, payload) {
      appendCalls++;
      return rawEvLog.append(type, payload);
    },
  };

  let curTick: LiveBookTick | null = null;
  let flashSnapshotAsk = false;
  let flattening = false;
  let appendCallsAtStepEntry = 0;
  let preExchangeAppendDelta: number | null = null;
  ctx.sim.state.fillPx = (_d, _buy, lim) => lim;
  const origEx = ctx.api.venue.exchange;
  const origSnap = ctx.api.venue.snapshot;
  const app = engine(ctx.log.read(), {
    ...ctx.api,
    cashStopUsd: 100,
    events: spiedEvLog,
    walBytes: ctx.log.walBytes,
    version: LADDER_RUNTIME_VERSION,
    flatten: () => flattening,
    venue: {
      ...ctx.api.venue,
      snapshot: async d => {
        if (flashSnapshotAsk) {
          const n = ctx.now();
          // 两腿相对发单前 tick (120.00/120.01) 反向张开至 113.50 / 125.90（|spread|=985bp<=1000bp 通过 prepare，叠加 20bp urgent 限价后真实逆向滑点 ~1072bp > 1000bp）
          return d === 'xyz'
            ? { stamp: { at: n, us: 1 }, data: { time: n - 20, at: n, bid: '113.50', ask: '113.51', bidSize: '20', askSize: '20' } }
            : { stamp: { at: n, us: 1 }, data: { time: n - 20, at: n, bid: '125.89', ask: '125.90', bidSize: '20', askSize: '20' } };
        }
        return origSnap(d);
      },
      exchange: async (payload, seq) => {
        if (preExchangeAppendDelta === null) {
          preExchangeAppendDelta = appendCalls - appendCallsAtStepEntry;
        }
        return origEx(payload, seq);
      },
    },
  });

  const feed = async (bp: number, dt = 10_000, extra?: Parameters<typeof makeBookTick>[2]) => {
    ctx.delay(dt);
    curTick = makeBookTick(ctx.now(), bp, extra);
    appendCallsAtStepEntry = appendCalls;
    await app.step(curTick);
    return app.view();
  };

  // 预热 32 帧（其中已触发过 gate_summary），随后推到距离上次 gate_summary >= 59s 并在下单确认帧恰好跨 60s 边界
  for (let i = 0; i < 32; i++) await feed(0, 10_000);
  for (let i = 0; i < 5; i++) await feed(0, 10_000); // 距离上次整 60s 刷盘 ~50s
  await feed(18, 9_500); // 59.5s，confirmCount=1，尚未满 60s
  preExchangeAppendDelta = null;
  const opened = await feed(18, 600); // 60.1s，跨 60s gate_summary 边界且同帧发单！
  assert.equal(opened.layers, 1);
  assert.equal(preExchangeAppendDelta, 0, '跨 60s gate_summary 边界的下单帧在 t.exchange() 之前严禁写 exec-events.jsonl');

  // 触发 flatten 激活帧 + WS L0 size=0 退回 REST snapshot 遇 +16.6% 闪崩（>1600bp 真实逆向滑点）：
  // 同时验证 P1 #2 (t.exchange 前严禁写 flatten_start) 与 P1 #1 (极端 >1000bp 滑点钳位至 1000 且 state.json 不报 WRONG_STATE)
  flattening = true;
  flashSnapshotAsk = true;
  preExchangeAppendDelta = null;
  const flatRes = await feed(0, 2500, { bSz: 0 });
  assert.equal(flatRes.layers, 0);
  assert.equal(preExchangeAppendDelta, 0, 'flatten 首帧激活在 t.exchange() 之前严禁写 flatten_start');
  flattening = false;
  flashSnapshotAsk = false;

  const mv = app.metricsView();
  assert.equal(mv.adverseSlipBp.last, 1000);
  assert.equal(mv.adverseSlipBp.max, 1000);
  assert.ok(mv.adverseSlipBp.recent3.every(v => v >= -1000 && v <= 1000));
  const reloader = journal(ctx.sim.dir, 'synthetic', { cashStopUnits: -parseUnits('100') });
  t.after(() => reloader.close());
  const reloadedState = reloader.read();
  assert.ok(
    reloadedState.estimatorState?.recentFillSlips?.every(v => v >= -1000 && v <= 1000),
    '极端滑点落盘后 state.json 必须可正常重载且 recentFillSlips 被钳位在 [-1000, 1000]',
  );

  app.stop();

  const evs = rawEvLog.readAfter(null, 200).events;
  const flatStartIdx = evs.findIndex(e => e.type === 'lifecycle' && e.event === 'flatten_start');
  const flatDoneIdx = evs.findIndex(e => e.type === 'lifecycle' && e.event === 'flatten_complete');
  assert.ok(flatStartIdx >= 0 && flatDoneIdx > flatStartIdx, 'flatten_start 必须先于 flatten_complete 落盘');
  const recs = evs.filter(e => e.type === 'reconcile');
  assert.equal(recs.length, 2);
  for (const r of recs) {
    assert.ok(r.side === 'buyXyz' || r.side === 'sellXyz', `每条 reconcile 必须包含 side: ${JSON.stringify(r)}`);
  }

  // 4) P3 #3: 单腿成交与追平（mode='one'）-> single_leg 与 rescued reconcile 事件均带 side 字段
  const ctx2 = setup(t);
  const evLog2 = createExecEventLog(ctx2.sim.dir, { bootId: 'eeeeeeeeeeee', now: () => ctx2.now() });
  t.after(() => evLog2.close());
  const app2 = engine(ctx2.log.read(), { ...ctx2.api, events: evLog2, walBytes: ctx2.log.walBytes, version: LADDER_RUNTIME_VERSION });
  for (let i = 0; i < 32; i++) {
    ctx2.delay(10_000);
    await app2.step(makeBookTick(ctx2.now(), 0));
  }
  ctx2.sim.state.mode = 'one';
  ctx2.delay(2500);
  await app2.step(makeBookTick(ctx2.now(), 18));
  ctx2.delay(600);
  await app2.step(makeBookTick(ctx2.now(), 18));
  ctx2.sim.state.mode = 'both';
  ctx2.delay(500);
  await app2.step(makeBookTick(ctx2.now(), 18));
  app2.stop();

  const recs2 = evLog2.readAfter(null, 200).events.filter(e => e.type === 'reconcile');
  assert.ok(recs2.some(r => r.outcome === 'single_leg' && r.side === 'buyXyz'), 'single_leg reconcile 必须含 side');
  assert.ok(recs2.some(r => r.outcome === 'rescued' && r.side === 'buyXyz'), 'rescued reconcile 必须含 side');
});
