import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { both, coin, Trace, type Fill } from '../../live/common.ts';
import { execute, type Run } from '../../live/engine.ts';
import { journal } from '../../live/ledger.ts';
import { streamState } from '../../live/network.ts';
import { addressOf } from '../../live/sign.ts';
import { formatUnits, parseUnits, type Dex } from '../../live/sizing.ts';

type Wire = { a: number; b: boolean; p: string; s: string; c: string; r: boolean; t: { limit: { tif: string } } };
type Send = {
  action: { type: 'order'; orders: Wire[] } | { type: 'cancelByCloid'; cancels: {asset:number;cloid:string}[] };
  nonce: number; expiresAfter: number;
};
type Setting = { type: 'cross' | 'isolated'; value: number };
type Change = {
  action: { type: 'updateLeverage'; asset: number; isCross: boolean; leverage: number };
  nonce: number; expiresAfter: number;
};
type Outcome = 'both' | 'miss' | 'one' | 'partial' | 'resting' | 'double' | 'rejectExit';

const REAL_DATE_NOW = Date.now;

export function simulator(t: TestContext, opts?: { realClock?: boolean }) {
  // 固定模拟窗口在同一非结算小时，避免 CI 在整点前后偶发受真实时间影响。
  const cur = Date.now();
  if (!opts?.realClock && (cur % 3_600_000 < 10_000 || cur % 3_600_000 >= 3_420_000)) {
    const origin = REAL_DATE_NOW();
    Date.now = () => 1_800_000_900_000 + REAL_DATE_NOW() - origin;
    t.after(() => { Date.now = REAL_DATE_NOW; });
  }
  const dir = mkdtempSync(join(tmpdir(), 'xyz-one-sim-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = journal(dir);
  const user = '0x' + '1'.repeat(40);
  const key = '0x' + randomBytes(32).toString('hex');
  const agent = addressOf(key).toLowerCase();
  const calls: Send[] = [], changes: Change[] = [], fills: Fill[] = [];
  const state = {
    mode: 'both' as Outcome, loseAck: false, noPush: false, unknown: false, loss: false, open: false,
    low: false, stale: false, late: 0, auth: true, leverage: 1, cap: 950, wrongCoin: false, fundingFail: false,
    settings: {} as Partial<Record<Dex, Setting>>,
    growth: { xyz: true, io: true } as Record<Dex, boolean>,
    contextFail: false,
    marginMode: {} as Partial<Record<Dex, string>>,
    fundingRate: { xyz: '0', io: '0' } as Record<Dex, string>,
    fillPx: undefined as undefined | ((d: Dex, buy: boolean, limitPx: string) => string),
    canceled: false, delayLedger: false, beforeHistory: false,
  };
  const setting = (d: Dex): Setting => state.settings[d] ?? { type: 'cross', value: state.leverage };
  const positions = both(() => 0n);
  const statuses = new Map<string, any>();
  let trace = new Trace();
  let stream = streamState(user, trace);
  function book(d: Dex) {
    const offset = d === 'xyz' ? 0 : 1;
    return { coin: coin(d), time: Date.now() - 10,
      levels: [[{ px: String(120 + offset), sz: '10' }], [{ px: String(120.1 + offset), sz: '10' }]] };
  }
  function connect() {
    trace = new Trace();
    stream = streamState(user, trace);
    stream.accept({ channel: 'userFills', data: { isSnapshot: true, user, fills: fills.map(f => ({...f, feeToken:'USDC'})) } }, trace.stamp());
    for (const d of ['xyz', 'io'] as const) stream.accept({ channel: 'l2Book', data: book(d) }, trace.stamp());
  }
  const info = async (req: Record<string,unknown>): Promise<any> => {
    const d = req.dex as Dex;
    switch (req.type) {
      case 'perpDexs': return [null, { name: 'other' }, { name: 'io' }, { name: 'xyz' }];
      case 'meta': return { collateralToken: 0, universe: [{ name: d + ':OTHER', isDelisted: true },
        { name: state.wrongCoin ? 'NVDA' : coin(d), szDecimals: 3 }] };
      case 'metaAndAssetCtxs': {
        if (state.contextFail) throw Error('offline');
        const gm = state.growth[d] ? 'enabled' : 'disabled';
        const mm = state.marginMode[d];
        return [
          {
            universe: [
              { name: d + ':OTHER', isDelisted: true },
              { name: state.wrongCoin ? 'NVDA' : coin(d), szDecimals: 3, growthMode: gm, ...(mm ? { marginMode: mm } : {}) },
            ],
          },
          [
            { markPx: '1', oraclePx: '1', funding: '0' },
            { markPx: '120.5', oraclePx: '120.5', funding: state.fundingRate[d] },
          ],
        ];
      }
      case 'userRole': return req.user === user ? { role:'user' } : { role: 'agent', data: { user: state.auth ? user : '0x' + '3'.repeat(40) } };
      case 'extraAgents': return [{ address: agent, validUntil: Date.now() + 600000 }];
      case 'userAbstraction': return 'unifiedAccount';
      case 'activeAssetData': {
        if (req.coin !== coin('xyz') && req.coin !== coin('io')) throw Error('unexpected asset');
        return { user, coin: req.coin, markPx: '120.5', leverage: { ...setting(req.coin === coin('xyz') ? 'xyz' : 'io') },
          availableToTrade: ['1000.0000000001', '1000'], maxTradeSzs: ['5', '5'] };
      }
      case 'userRateLimit': return { nRequestsUsed: 400, nRequestsCap: state.low ? 407 : 2000, nRequestsSurplus: 0 };
      case 'spotClearinghouseState': return { balances: [{ coin: 'USDC', token: 0, total: String(state.cap), hold: '5' }] };
      case 'clearinghouseState': return {
        time: Date.now() - (state.stale ? 10_000 : 0),
        assetPositions: positions[d] === 0n ? [] : [{ position: { coin: coin(d), szi: formatUnits(positions[d]) } }],
      };
      case 'frontendOpenOrders': return state.open ? [{ coin: coin(d) }] :
        [...statuses.values()].filter(v => v.status === 'open' && v.order.coin === coin(d)).map(v => v.order);
      case 'orderStatus': return !state.unknown && statuses.has(String(req.oid)) ?
        { status: 'order', order: statuses.get(String(req.oid)) } : { status: 'unknownOid' };
      case 'userFillsByTime': {
        if (fills.length && state.late-- > 0) return [];
        return fills.map(f => ({...f, feeToken: 'USDC'}));
      }
      case 'userFunding': {
        if (state.fundingFail) throw Error('offline');
        return [];
      }
      case 'l2Book': return book(String(req.coin).startsWith('xyz:') ? 'xyz' : 'io');
      default: throw Error('unhandled');
    }
  };
  const exchange = async (data: object, seq: number) => {
    const raw = data as Send | Change;
    const { action, nonce, expiresAfter } = raw;
    if (action.type === 'updateLeverage') {
      const { asset, isCross, leverage } = action;
      if (asset !== 130001 && asset !== 120001) throw Error('unexpected asset');
      const d = asset === 130001 ? 'xyz' : 'io';
      const { type } = setting(d);
      if (isCross !== (type === 'cross') || leverage !== 1) throw Error('unexpected leverage change');
      changes.push({ action: { type: action.type, asset, isCross, leverage }, nonce, expiresAfter });
      trace.mark('dispatch', seq);
      state.settings[d] = { type, value: leverage };
      trace.mark('ack', seq);
      return { status: 'ok', response: { type: 'default' } };
    }
    // 不保存签名。模拟传输点重新开账本，应已持久记录所有客户编号。
    if (!ledger.taken() || ledger.read()?.groups.at(-1)?.nonce !== nonce) state.beforeHistory = true;
    calls.push({ action, nonce, expiresAfter });
    trace.mark('dispatch', seq);
    trace.mark('flushed', seq);
    if (action.type === 'cancelByCloid') {
      state.canceled = true;
      for (const c of action.cancels) {
        const ref = statuses.get(c.cloid);
        if (ref?.status === 'open') { ref.status = 'canceled'; ref.statusTimestamp = Date.now(); }
      }
      trace.mark('ack', seq);
      return { status: 'ok', response: { type: 'cancel', data: { statuses: action.cancels.map(() => 'success') } } };
    }
    const reports = action.orders.map((o,i) => {
      const d: Dex = o.a === 130001 ? 'xyz' : 'io';
      const oid = statuses.size + 101, at = Date.now();
      const reject = o.r ? state.mode === 'rejectExit' :
        (state.mode === 'miss' || (i && ['one', 'resting'].includes(state.mode)));
      const rest = !o.r && i === 1 && state.mode === 'resting';
      const qty = reject ? 0n : !o.r && i === 1 && state.mode === 'partial' ? 2_000_000n : parseUnits(o.s);
      const remaining = parseUnits(o.s) - qty;
      statuses.set(o.c, {
        order: { cloid: o.c, oid, coin: coin(d), timestamp: at, side: o.b ? 'B' : 'A', origSz: o.s,
          sz: formatUnits(remaining), limitPx: o.p, reduceOnly: o.r },
        status: rest ? 'open' : remaining ? 'canceled' : 'filled', statusTimestamp: at,
      });
      if (rest) return { resting: { oid } };
      if (reject) return { error: 'no liquidity' };
      const px = state.fillPx ? state.fillPx(d, o.b, o.p) : o.p;
      const entryPx = parseUnits(fills.find(f => f.coin === coin(d))?.px ?? px);
      const pnl = (parseUnits(px) - entryPx) * (o.b ? -qty : qty) / 100_000_000n;
      const f: Fill = { oid, tid: 1000 + oid, time: at, coin: coin(d), side: o.b ? 'B' : 'A',
        sz: formatUnits(qty), px, fee: state.loss ? '0.6' : '0.002',
        startPosition: formatUnits(positions[d]), closedPnl: o.r ? formatUnits(pnl) : '0' };
      positions[d] += o.b ? qty : -qty;
      fills.push(f);
      if (!state.noPush) {
        const packet = { channel: 'userFills', data: { user, isSnapshot: false, fills: [{ ...f, feeToken: 'USDC' }] } };
        stream.accept(packet, trace.stamp());
        if (state.mode === 'double') stream.accept(packet, trace.stamp());
      }
      return { filled: { oid, totalSz: f.sz } };
    });
    if (state.loseAck) throw Error('transport lost');
    trace.mark('ack', seq);
    return { status: 'ok', response: { type: 'order', data: { statuses: reports } } };
  };
  connect();
  function args(): Run {
    return { user, key, ledger, trace, authorize: async () => {}, delay: async () => {},
      transport: { info, exchange, feed: stream.feed } };
  }
  return { state, args, run: () => execute(args()), dir, user, fills, positions, statuses, calls, changes, connect, ledger,
    orders: () => calls.flatMap(c => c.action.type === 'order' ? [c.action.orders] : []) };
}
