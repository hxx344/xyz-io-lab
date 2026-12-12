import test from 'node:test';
import assert from 'node:assert/strict';
import { Trace } from '../live/common.ts';
import { agentExpiry, avoidFunding, freeBalance, funding, markets } from '../live/venue.ts';
import { streamState, waitPair } from '../live/network.ts';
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
