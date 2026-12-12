import test from 'node:test';
import assert from 'node:assert/strict';
import { Trace } from '../live/common.ts';
import { agentExpiry, avoidFunding, freeBalance, funding, markets } from '../live/venue.ts';
import { requestBudget, streamState, waitPair } from '../live/network.ts';
import { simulator } from './helpers/live-sim.ts';
import { execute } from '../live/engine.ts';
import { summary } from '../live/report.ts';

const user = '0x' + 'b'.repeat(40), agent = '0x' + 'c'.repeat(40);
const now = 1_800_000_100_000;

test('主账户、代理归属、到期与非具名钱包分别核对，拒绝错用户和主私钥', async () => {
  const lookup = (name:string, expiry:number, role='user') => async (p: Record<string,unknown>) => {
    if (p.type === 'userRole') return p.user === agent ? { role:'agent', data:{user} } : { role };
    if (p.type === 'extraAgents') return name==='named' ? [{address:agent,validUntil:expiry}] : [];
    if (p.type === 'webData2') return { user,agentAddress:agent,agentValidUntil:expiry };
    throw Error('bad request');
  };
  for (const name of ['named','default']) {
    const good = lookup(name,now+240_000);
    assert.equal(await agentExpiry(good,user,agent,()=>now),now+240_000);
    await assert.rejects(agentExpiry(good,agent,agent,()=>now),/API_WALLET_REQUIRED/);
    await assert.rejects(agentExpiry(lookup(name,now+60_000),user,agent,()=>now),/AGENT_EXPIRING/);
    await assert.rejects(agentExpiry(lookup(name,now+240_000,'subAccount'),user,agent,()=>now),/PRIMARY_ACCOUNT_REQUIRED/);
    await assert.rejects(agentExpiry(good,'0x'+'a'.repeat(40),agent,()=>now),/AGENT_OWNER_MISMATCH/);
  }
});

test('不混算余额和抵押品，按未过滤市场下标取 HIP-3 资产编号', async t => {
  const asset = { coin:'USDC', token:0, total:'1010.12345678',hold:'1.23456789' };
  assert.equal(freeBalance({balances:[asset,{coin:'USDT', token:1,total:'99'}]}),'1008.88888889');
  assert.throws(()=> freeBalance({balances:[asset,asset]}), /USDC_REQUIRED/);
  const sim = simulator(t);
  assert.deepEqual(await markets(sim.args().transport.info),{
    xyz:{asset:130001,szDecimals:3},io:{asset:120001,szDecimals:3},
  });
  const good = sim.args().transport.info;
  await assert.rejects(markets(async body => body.type==='meta' ? {...await good(body) as object, collateralToken:1} : good(body)), /MARKET_MISMATCH/);
});

test('整点附近不新开，跨结算或有未能归属的费用不报零', async () => {
  const onHour=1_800_000_000_000;
  assert.throws(()=>avoidFunding(onHour - 120_000), /FUNDING_WINDOW/);
  assert.throws(()=>avoidFunding(onHour + 4999), /FUNDING_WINDOW/);
  avoidFunding(onHour + 6000);
  await assert.rejects(funding(async()=>[],user,onHour-100,onHour+100), /UNCERTAIN_SETTLEMENT/);
  await assert.rejects(funding(async()=>[{time:now,delta:{type:'funding',coin:'io:NVDA',usdc:'9'}}],user,now-1,now+1), /UNEXPECTED_FUNDING/);
});

test('等待真正更新的两腿，重复帧不能刷新有效期。快照成交不当真实推送', async () => {
  const t = new Trace(), s = streamState(user,t), start = Date.now();
  const book = (d:string, time:number) => s.accept({channel:'l2Book',data:{coin:d+':NVDA',time,
    levels:[[{px:'100',sz:'1'}],[{px:'100.01',sz:'2'}]]}},t.stamp());
  s.accept({channel:'userFills',data:{isSnapshot:true,user,fills:[{}]}},t.stamp());
  book('xyz',start-5000); book('io',start-7000);
  const next = waitPair(s.feed,0,300);
  book('io',start-7000);
  assert.equal(s.feed.book('io')?.data.time,start-7000);
  book('xyz',start-1);
  book('io',start);
  const pair = await next;
  assert.deepEqual([pair.xyz.data.time,pair.io.data.time],[start-1,start]);
  assert.equal(s.feed.pushes.length,0);
  await assert.rejects(waitPair(s.feed,start,5),/NO_FRESH_PAIR/);
});

test('缺一条确认时不把单腿耗时当双腿确认，恢复段不虚构入场', async t => {
  const r = await simulator(t).run();
  const s = summary({...r,trace:r.trace.filter(m=>m.name!=='orderConfirmed'||m.dex!=='io')});
  assert.equal(s.ms.batches[0].confirmed,null);
  assert.notEqual(s.ms.batches[0].xyz.confirmed,null);
  assert.equal(s.ms.batches[0].io.confirmed,null);
  const recovered = summary({...r,trace:r.trace.filter(m=>m.seq!==1)});
  assert.equal(recovered.ms.entryDispatchToFlat,null);
});

test('末次授权结束时重新核对交易所时间，不能用已过期的空仓开仓', async t => {
  const sim = simulator(t), run = sim.args(), info = run.transport.info;
  run.transport.info = async b => b.type === 'clearinghouseState' ? {time:Date.now()-2800,assetPositions:[]} : info(b);
  const now = Date.now;
  let shifted = false;
  run.authorize=async()=>{shifted=true;};
  const old = run.trace.stamp.bind(run.trace);
  // 只在合成进程内模拟耗时，UTC 和单调计时同时推进。
  Date.now = () => now() + (shifted ? 350 : 0);
  run.trace.stamp = () => { const point=old(); return {...point,us:point.us+(shifted?350000:0)}; };
  let result;
  try { result=await execute(run); } finally { Date.now=now; }
  assert.equal(result.reason,'OLD_ACCOUNT');
  assert.equal(sim.calls.length,0);
});

test('请求额度按滚动时间预留，常规检查可复用，额度紧张不会触发新委托', async t => {
  let time = 1_000;
  const budget = requestBudget(() => time);
  for (let i=0; i<12; i++) budget.add('userRole');
  assert.equal(budget.waitFor(320),0);
  time+=50;
  budget.add('meta'); budget.add('orderStatus');
  assert.equal(budget.waitFor(320),60_051);
  const blocked = simulator(t), a = blocked.args();
  a.transport.budget = budget;
  const result = await execute(a);
  assert.equal(result.status,'BLOCKED');
  assert.equal(result.reason,'LOW_IP_BUDGET');
  assert.equal(blocked.calls.length,0);
  time+=60_051;
  assert.equal(budget.waitFor(320),0);
  const sim = simulator(t), args = sim.args(), lookup = args.transport.info;
  const { addressOf } = await import('../live/sign.ts');
  const agent = addressOf(args.key).toLowerCase();
  const meta = await markets(lookup);
  args.prepared = {user:args.user,agent,meta,validUntil:Date.now()+600000,checkedAt:Date.now()};
  const called: unknown[] = [];
  args.transport.info = async req => { called.push(req.type); return lookup(req); };
  assert.equal((await execute(args)).status,'FLAT');
  assert.ok(!called.some(name => ['userRole','perpDexs','meta','extraAgents'].includes(String(name))));
  assert.ok(called.includes('activeAssetData') && called.includes('spotClearinghouseState'));
  const other = simulator(t), bad = other.args();
  bad.prepared = args.prepared;
  assert.equal((await execute(bad)).reason,'INVALID_PREFLIGHT');
  assert.equal(other.calls.length,0);
});

test('仅一场所非法推送时仍保留另一场所独立核账能力', () => {
  const trace = new Trace(), stream = streamState(user, trace);
  stream.accept({channel:'userFills',data:{user,isSnapshot:true,fills:[]}},trace.stamp());
  stream.accept({channel:'userFills',data:{user,isSnapshot:false,fills:[{coin:'io:NVDA'}]}},trace.stamp());
  assert.ok(stream.feed.polluted());
  assert.ok(stream.feed.polluted('io'));
  assert.equal(stream.feed.polluted('xyz'),false);
});

test('单盘请求无应答也能及时核对另一盘的持仓，不延长原有三秒上限', async () => {
  const {positions} = await import('../live/venue.ts');
  const current = Date.now();
  const p = await positions(async req => req.dex === 'io' ? new Promise(() => {}) :
    req.type === 'clearinghouseState' ? { time:current,assetPositions:[{position:{coin:'xyz:NVDA',szi:'0.1'}}] } : [],
    user, Date.now, false, true);
  assert.equal(p.io.unavailable,true);
  assert.equal(p.xyz.qty,10_000_000n);
  assert.ok(Date.now()-current < 3000);
});

test('历史查询暂时无记录时，近期快照足以否决开仓，且不充当成交推送', async t => {
  const sim = simulator(t), args = sim.args();
  args.transport.feed.snapshots = [{coin:'xyz:NVDA',time:Date.now()-1000,tid:123,oid:456,sz:'0.1',px:'120',
    side:'B',fee:'0',closedPnl:'0',startPosition:'0'}];
  const result = await execute(args);
  assert.equal(result.status,'BLOCKED');
  assert.equal(result.reason,'RECENT_ACTIVITY');
  assert.equal(sim.calls.length,0);
  assert.equal(result.trace.some(m=>m.name==='fillPush'),false);
});
