import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { engine, type Driver } from '../ladder/engine.ts';
import { coversFees, decide } from '../ladder/strategy.ts';
import { journal } from '../ladder/store.ts';
import { amounts, settle } from '../ladder/accounting.ts';
import { signedOrders } from '../live/sign.ts';
import { formatUnits, parseUnits, topLimit, type Dex } from '../live/sizing.ts';
import type { Proof } from '../live/reconcile.ts';
import { rollingBands, type BandRow } from '../src/reference-replay.ts';
import { publicExecution } from '../src/reference-capture.ts';
import { ladderPackage } from '../tools/ladder-package.ts';
import { simulator } from './helpers/live-sim.ts';

test('三档按同品种过去的样本估计，当前尖峰、重发、断线及已撤回的深度不参与', () => {
  const bank = rollingBands(['NVDA','MU']);
  const row = (t: number, x = 100) => ({
    kind:'sample', symbol:'xyz:NVDA|entropy:NVDA', observedAt:t, t, receivedAt:t, ratio:1,
    aAt:t-200, aDepthAt:t-200, bAt:t-100, bDepthAt:t-100,
    aBid0:x,aBid1k:x,aAsk0:x+0.01,aAsk1k:x+0.01,bBid0:99.99,bBid1k:99.99,bAsk0:100,bAsk1k:100,
  });
  for (let i=1;i<=30;i++) {
    const v = row(10000*i, i <= 24 ? 100.0252 : i <= 28 ? 100.0293 : 100.0316);
    bank.record(v); bank.record(v);
  }
  assert.equal(bank.view(300000).pairs[0].bands,null);
  bank.record(row(310000,101));
  const current = bank.view(310000).pairs[0];
  assert.equal(current.samples,30);
  assert.deepEqual(current.bands,{open:[2.52,2.93,3.16],close:[0.63,1.26,1.89]});
  assert.ok(current.peakSell! < 3.17 && current.peakBuy! < 0 && bank.valid(current));
  assert.ok(current.sellXyz! > 99);
  assert.equal(bank.view(310000).pairs[1].samples,0);
  bank.record({ ...row(320000), aAt:310000 });
  assert.equal(bank.view(320000).pairs[0].observedAt,310000);
  bank.record({ kind:'gap',symbol:'xyz:MU|entropy:MU',reason:'l2_transport' });
  assert.ok(bank.valid(current));
  bank.record({ kind:'gap',symbol:row(1).symbol,reason:'l2_transport' });
  assert.equal(bank.valid(current),false);
  assert.equal(bank.view(320000).pairs[0].sourceAt,null);
  bank.record(row(321000,100.04));
  const fresh = bank.view(321000).pairs[0];
  assert.equal(fresh.samples,31);
  assert.ok(bank.valid(fresh) && !bank.valid(current));
  bank.record({ kind:'gap',symbol:row(1).symbol,reason:'depth' });
  assert.equal(bank.valid(fresh),false);
  bank.record({ kind:'gap', symbol:row(1).symbol, reason:'l2_conflict' });
  assert.ok(!bank.valid(current));
  assert.equal(bank.view(320000).pairs[0].bands,null);
  bank.record(row(330000));
  bank.record({kind:'disconnect'});
  assert.equal(bank.view(330000).pairs[0].observedAt,null);
  for (let j=1;j<=31;j++) bank.record(row(330000+j*10000,100.022));
  assert.deepEqual(bank.view(640000).pairs[0].bands,{open:[2.2],close:[0.55]});
  bank.record(row(701000));
  assert.equal(bank.view(701000).pairs[0].samples,0);
  for (let j=1;j<=31;j++) bank.record(row(701000+j*10000));
  assert.equal(bank.view(1011000).pairs[0].bands,null);
  for (let j=1;j<=65;j++) bank.record({ ...row(1011000+j*60000,99.96),bookSource:'l2' });
  const reversed = bank.view(4911000).pairs[0];
  assert.equal(reversed.samples,60);
  assert.equal(reversed.book,'l2');
  assert.ok(reversed.peakBuy! > 2 && reversed.peakSell! < 0);
  assert.deepEqual(reversed.bands?.open,[2]);
});
function setup(t: TestContext) {
  const sim = simulator(t), { key, transport } = sim.args();
  const clock = Date.now;
  let now = 1_800_000_900_000;
  Date.now = () => now;
  t.after(() => { Date.now = clock; });
  const log = journal(sim.dir,'synthetic');
  log.init();
  const flags = { paused:false, flip:false, stopped:true, stale:false };
  const api: Driver = {
    user: sim.user, verify: async () => now + 1e7, pause: () => flags.paused, valid: () => true,
    guard() { if (!flags.stopped) throw Error('OLD_WRITER'); },
    sign: g => signedOrders(g.orders,g.nonce,g.expiresAfter,key),
    save: log.save,
    venue: {
      ...transport, feed:{pushes:[],ready:()=>false,polluted:()=>false,book:()=>undefined},
      info: async q => {
        const out = await transport.info(q);
        if (q.type !== 'userFillsByTime') return out;
        return (out as {time:number}[]).filter(f => f.time >= Number(q.startTime));
      },
      async exchange(payload, seq) {
        if (log.read().cycle?.intent.groups.at(-1)?.nonce !== now) throw Error('missing intent');
        return transport.exchange(payload,seq);
      },
      async snapshot(d: Dex) {
        const p = (d === 'xyz') === flags.flip ? 121 : 120;
        return { stamp:{at:now,us:1}, data:{ time:now-(flags.stale?2500:50),at:now,bid:String(p),ask:String(p+0.1),bidSize:'20',askSize:'20' } };
      },
    },
  };
  let instance = engine(log.read(),api);
  const start = { open:[8,11,15], close:[1,2,3] };
  function row(edge: number, bands = start): BandRow {
    return { symbol:'NVDA',observedAt:now,sourceAt:now-50,samples:100,
      sellXyz:-edge,buyXyz:edge,bands };
  }
  async function tick(edge: number, bands = start, dt = 1500, top?: number) {
    now += dt;
    flags.flip = edge < 0;
    const r = row(edge,bands);
    if (top !== undefined) r.top = { buyXyz:top, sellXyz:-top };
    await instance.step(r);
    return instance.view(r);
  }
  return { sim, tick, log, api, flags, delay: (ms:number) => { now += ms; }, restart: () => { instance = engine(log.read(),api); } };
}

test('实签合成交易逐档加仓、穿零逐档减仓、重启恢复且下一轮可反向', async t => {
  const { tick, sim, restart, log } = setup(t);
  assert.equal((await tick(7.99)).layers,0);
  assert.equal((await tick(18)).layers,1);
  restart();
  assert.equal((await tick(10)).layers,1);
  assert.equal((await tick(11)).layers,2);
  assert.equal((await tick(15)).layers,3);
  assert.equal((await tick(50)).layers,3);
  assert.equal((await tick(-0.99)).layers,3);
  const moving = {open:[40,50,60],close:[5,6,7]};
  assert.equal((await tick(-1,moving)).layers,2);
  assert.equal((await tick(17)).layers,2);
  assert.equal((await tick(-2)).layers,1);
  const close = await tick(-3);
  assert.equal(close.layers,0);
  assert.equal(close.cycles,1);
  assert.equal(close.feeUsdc,0.024);
  assert.equal(close.expectedRebateUsdc,0.0156);
  assert.equal(close.receivedUsdc,null);
  assert.equal(close.cashUsdc,Number(formatUnits(sim.fills.reduce((v,f) => v+parseUnits(f.closedPnl)-parseUnits(f.fee),0n))));
  assert.deepEqual(publicExecution(close,Date.now()),close);
  const {rolling, ...old} = close;
  assert.deepEqual(publicExecution(old,Date.now()),old);
  for (const bad of [{extra:'x'}, {submitted:10}, {samples:3601}, {policy:'x'}, {sourceAt:Date.now()+1},
    {peakSell:NaN}, {book:'x'}, {cost:-1}]) {
    assert.equal(publicExecution({...close,rolling:{...rolling,...bad}},Date.now()),null);
  }
  assert.equal(publicExecution({...close,account:sim.user},Date.now()),null);
  assert.equal(publicExecution(close,Date.now()+5001),null);
  assert.equal(log.read().cycle,null);
  assert.equal(sim.orders().length,6);
  for (const [i,orders] of sim.orders().entries()) {
    assert.equal(orders.length,2);
    assert.equal(orders[0].s,orders[1].s);
    assert.notEqual(orders[0].b,orders[1].b);
    assert.ok(orders.every(o => o.r === (i>=3) && o.t.limit.tif === 'Ioc'));
    if (i<3) assert.ok(orders.every(o => Number(o.s)*Number(o.p)<=12));
  }
  restart();
  assert.equal((await tick(-10,undefined,7000)).side,'sellXyz');
  assert.equal(sim.changes.length,0);
});
test('窄带到价仅是候选，费用过线才按实际顶档开仓，锁档减仓不受开仓预算影响', async t => {
  const {api,sim,tick,flags} = setup(t);
  const q = (await api.venue.snapshot('io')).data;
  assert.throws(() => topLimit({...q,bid:'120.011'}, {asset:1,szDecimals:3}, false),/UNMARKETABLE_LIMIT/);
  const bands = {open:[2.52],close:[0.63]};
  assert.equal(coversFees(3.37,0.63),false);
  assert.equal(coversFees(3.371,0.63),true);
  let spent = 0;
  const { snapshot } = api.venue;
  api.venue.snapshot = async d => {
    const p = await snapshot(d);
    const top = d === 'xyz' ? ['120','120.01'] : flags.flip ? ['119.98','119.99']
      : ++spent === 1 ? ['120.05','120.06'] : ['120.06','120.07'];
    return {...p, data:{...p.data,bid:top[0],ask:top[1]}};
  };
  assert.equal((await tick(2.51,bands)).rolling.reached,0);
  assert.equal((await tick(2.519999999999,bands,1500,3.37)).reason,'cost');
  assert.equal(spent,0);
  assert.equal((await tick(3.31,bands,1500,4.16)).reason,'cost');
  assert.equal(sim.calls.length,0);
  const open = await tick(3.31,bands,1500,4.16);
  assert.equal(open.layers,1);
  assert.deepEqual([open.rolling.reached,open.rolling.cost,open.rolling.submitted],[3,2,1]);
  assert.deepEqual(publicExecution(open,Date.now()),open);
  assert.deepEqual(sim.orders()[0].map(o=>o.p),['120.01','120.06']);
  assert.equal((await tick(9)).layers,1);
  flags.paused = true;
  assert.equal((await tick(-0.62)).layers,1);
  assert.equal((await tick(-0.63)).cycles,1);
  assert.ok(sim.orders()[1].every(o => o.r));
});
test('重连或冲突重新预热期间，持仓按锁定平档只减，不能加仓', async t => {
  const { tick,log } = setup(t);
  const locked = {open:[2.52,3.12,3.15],close:[0.63,1.26,1.89]};
  assert.equal((await tick(3.4,locked)).layers,1);
  const now=Date.now(), c=log.read().cycle!;
  const cold = {symbol:'NVDA', observedAt:now,sourceAt:now-10,samples:0,sellXyz:-5,buyXyz:3.5,bands:null};
  assert.equal(decide(cold,c,now,true),null);
  assert.equal(decide({...cold,bands:locked},c,now,true),null);
  assert.equal(decide({...cold,samples:40},c,now,true),null);
  assert.equal(decide({...cold,samples:40,bands:locked},c,now,true)?.level,1);
  assert.equal(decide({...cold,buyXyz:-2,sellXyz:0.63},c,now,false)?.kind,'close');
});
test('复核期间行情连接失效，信号失去资格且不写开仓意图', async t => {
  const {api,sim,tick,log} = setup(t);
  const {snapshot} = api.venue;
  api.venue.snapshot = d => { api.valid = () => false; return snapshot(d); };
  const r = await tick(3.31,{open:[2.52],close:[0.63]});
  assert.equal(r.rolling.moved,1);
  assert.equal(sim.calls.length,0);
  assert.equal(log.read().cycle,null);
});
for (const mode of ['one','partial'] as const) test(mode+' 只减已证实敞口，归零仍锁定停新', async t => {
  const { sim,tick,restart,log } = setup(t);
  sim.state.mode = mode;
  assert.equal((await tick(20)).state,'attention');
  restart();
  const final = await tick(0);
  assert.equal(final.xyzQty,0);
  assert.equal(final.ioQty,0);
  assert.equal(log.read().stop,'partial');
  assert.ok(sim.orders()[1].every(o => o.r));
  assert.equal(sim.orders()[1].length,mode==='one'?1:2);
  await tick(20,undefined,8000);
  assert.equal(sim.calls.length,2);
});
test('未知响应重启不重发，缺证时不接管，后续只允许已确认的正常减仓', async t => {
  const {sim,tick,restart} = setup(t);
  sim.state.loseAck = sim.state.unknown = true;
  assert.equal((await tick(12)).xyzQty,null);
  restart();
  await tick(-4);
  assert.equal(sim.calls.length,1);
  sim.state.loseAck = sim.state.unknown = false;
  assert.equal((await tick(20)).layers,1);
  assert.equal((await tick(-2)).layers,0);
  assert.equal(sim.calls.length,2);
});
test('手动停新、过期、非独占、累计越线和损坏账本均不允许加仓', async t => {
  const {sim,tick,flags,restart,log} = setup(t);
  flags.paused = true; await tick(20); flags.paused = false;
  flags.stopped = false; await tick(20); flags.stopped = true;
  flags.stale = true; await tick(20); flags.stale = false;
  sim.state.leverage=2; await tick(20); sim.state.leverage=1;
  assert.equal(sim.calls.length,0);
  sim.state.loss = true;
  const r = await tick(20);
  assert.equal(r.cashUsdc,-1.2);
  assert.equal(r.reason,'loss');
  restart(); await tick(20);
  assert.equal(sim.calls.length,1);
  await tick(-1);
  assert.ok(sim.orders()[1].every(o => o.r));
  assert.throws(() => journal(sim.dir,'new-account').read());
  assert.throws(log.init);
  writeFileSync(join(sim.dir,'state.json'),'{}');
  assert.throws(restart);
});
test('跨整点核实两盘资金费，不猜测缺失的结算，返还仅为估计', async () => {
  const a=3600000;
  const p = {flat:false,evidence:{orders:[{rows:[{coin:'xyz:NVDA',time:a-100,side:'B',sz:'0.1'},
    {coin:'io:NVDA',time:a-100,side:'A',sz:'0.1'}]}]}} as Proof;
  const paid = ['xyz','io'].map((d,i) => ({time:a+1,delta:{type:'funding',coin:d+':NVDA',szi:i?'-0.1':'0.1',usdc:i?'-0.1':'0.02'}}));
  assert.equal(await settle(async()=>paid,'test',p,a+10),-8000000n);
  await assert.rejects(settle(async()=>paid.slice(1),'test',p,a+10));
  await assert.rejects(settle(async()=>paid.concat(paid),'test',p,a+10));
  assert.equal(amounts(null).cashUsdc,null);
});
test('单独发行，不包含旧导入、旧账本、自动更新和实测入口', () => {
  const {script} = ladderPackage();
  assert.doesNotMatch(script,/live-keys\.json|openImport\(|nvda-one\.sh|lab-update\.ts|--capture/);
  assert.match(script,/--activate-nvda-12x3/);
});

test('同一轮加仓或平仓双腿均零成交不触发强平，不计档，重启延续原仓', async t => {
  const {sim, tick, restart} = setup(t);
  await tick(10);
  sim.state.mode = 'miss';
  assert.equal((await tick(16)).layers,1);
  restart();
  sim.state.mode = 'rejectExit';
  assert.equal((await tick(-3)).layers,1);
  sim.state.mode = 'both';
  assert.equal((await tick(16)).layers,2);
  assert.equal((await tick(-1)).layers,1);
  assert.equal((await tick(-2)).cycles,1);
});
test('拒单腿从未建单且盘口缺失，仅减已证实另一腿并保持停新', async t => {
  const {sim, tick, api} = setup(t);
  sim.state.mode='one';
  const {info, snapshot} = api.venue;
  api.venue.info = async q => q.type === 'orderStatus' && sim.statuses.get(String(q.oid))?.order.coin==='io:NVDA'
    ? {status:'unknownOid'} : info(q);
  await tick(10);
  api.venue.snapshot = async d => { assert.equal(d,'xyz'); return snapshot(d); };
  const r = await tick(20);
  assert.equal(sim.orders().length,2);
  assert.equal(sim.orders()[1].length,1);
  assert.ok(sim.orders()[1][0].r);
  assert.equal(sim.positions.xyz,0n);
  assert.equal(r.xyzQty,null);
  assert.equal(r.reason,'partial');
});
for (const adding of [true,false]) test((adding?'加仓':'平仓')+'时已有仓位的腿明确拒单且无订单号，核实失衡后仍可只减', async t => {
  const {sim,tick,api} = setup(t);
  await tick(10);
  const {exchange,info} = api.venue;
  let missing = '';
  api.venue.exchange = async (payload,seq) => {
    if (seq !== 2) return exchange(payload,seq);
    const batch = structuredClone(payload) as any;
    missing = batch.action.orders.pop().c;
    const reply = await exchange(batch,seq) as any;
    reply.response.data.statuses.push({error:'rejected'});
    return reply;
  };
  api.venue.info = async q => q.oid === missing ? {status:'unknownOid'} : info(q);
  assert.equal((await tick(adding?12:-2)).reason,'partial');
  await tick(15);
  assert.deepEqual(sim.positions,{xyz:0n,io:0n});
  assert.equal(sim.orders()[2].length,adding?2:1);
  assert.ok(sim.orders()[2].every(o=>o.r));
  assert.equal((await tick(20)).reason,'partial');
});
test('持久意图丢回执时不再加仓，仍能核实后平仓', async t => {
  const {sim,tick,log,restart} = setup(t);
  await tick(9);
  const s = log.read();
  delete s.cycle!.intent.groups[0].ack;
  log.save(s);
  restart();
  assert.equal((await tick(13)).reason,'uncertain');
  assert.equal(sim.calls.length,1);
  assert.equal((await tick(-1)).layers,0);
});
test('持仓来源过期和外部仓位分别挡开，已归属仓位仍能减', async t => {
  const {sim,tick,api,delay} = setup(t);
  const {info} = api.venue;
  let late=true;
  api.venue.info = async q => {
    const data = await info(q) as any;
    if (q.type==='clearinghouseState') {
      if (late) data.time -= 2900;
      else if (sim.calls.length) data.assetPositions.push({position:{coin:q.dex+':OTHER',szi:'0.2'}});
    }
    return data;
  };
  const sign=api.sign;
  api.sign=g=>{if(late)delay(200);return sign(g)};
  await tick(9);
  assert.equal(sim.calls.length,0);
  late=false;
  await tick(9);
  await tick(11);
  assert.equal(sim.calls.length,1);
  assert.equal((await tick(-1)).layers,0);
});
