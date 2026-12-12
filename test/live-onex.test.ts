import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { simulator } from './helpers/live-sim.ts';
import { execute } from '../live/engine.ts';
import { journal } from '../live/ledger.ts';
import { books, requestBudget, sample } from '../live/network.ts';
import { nextSetupNonce, screenOneX } from '../live/onex.ts';
import { summary, safeResult } from '../live/report.ts';
import { addressOf } from '../live/sign.ts';
import { agentExpiry, availability, markets, positions, preflightAvailability, quiet } from '../live/venue.ts';

async function prepared(t: TestContext, xyz = 3, io = 2) {
  const sim = simulator(t);
  sim.state.settings = {xyz:{type:'cross',value:xyz},io:{type:'isolated',value:io}};
  const run = sim.args(), transport = run.transport, { user } = run;
  const budget = transport.budget = requestBudget();
  const {info, exchange} = transport;
  transport.info = async body => {
    const data = await info(body);
    const name = String(body.type);
    budget.add(name);
    if ((name === 'userFillsByTime' || name === 'userFunding') && Array.isArray(data) && data.length) {
      budget.add(name, Math.ceil(data.length/20));
    }
    return data;
  };
  const path = join(sim.dir, 'one-x.json');
  const saved = () => JSON.parse(readFileSync(path, 'utf8'));
  let persisted = true;
  transport.exchange = async (value, seq) => {
    budget.add('exchange');
    if (seq === 101 || seq === 102) {
      const prior = saved();
      persisted &&= !prior.verified && prior.actions.at(-1).status === 'intent'
        && prior.actions.at(-1).nonce === (value as {nonce:number}).nonce && !sim.ledger.taken();
    } else if (sim.changes.length) persisted &&= saved().verified === true;
    return exchange(value, seq);
  };
  const checkedAt = Date.now();
  const meta = await markets(transport.info);
  const funds = await preflightAvailability(transport.info,user);
  await positions(transport.info,user,Date.now,true);
  await quiet(transport.info,user,Date.now()-5000);
  run.oneX = screenOneX({now:Date.now(), markets:meta, books:books(sample(transport.feed)), ...funds});
  const agent = addressOf(run.key).toLowerCase();
  const validUntil = await agentExpiry(transport.info,user,agent,Date.now);
  run.prepared = {agent, user, meta, validUntil, checkedAt};
  return { sim, run, budget, path, saved, durable:()=>persisted };
}

test('两盘不同模式仅调整 NVDA，设置与原单次往返分别落盘、计时、核账',async t=>{
  const {sim,run,budget,saved,durable,path} = await prepared(t);
  assert.equal(budget.waitFor(714),0);
  assert.ok(budget.waitFor(715)>0);
  const r = safeResult(await execute(run));
  assert.equal(r.status,'FLAT',r.reason);
  assert.equal(r.capUsdc,'14.175');
  assert.equal(r.entryFills,2);
  assert.equal(r.exitFills,2);
  assert.equal(r.consumed,true);
  assert.ok(durable());
  assert.equal(saved().verified,true);
  assert.equal(saved().actions.length,2);
  assert.equal(readFileSync(path,'utf8').includes(run.key),false);
  assert.deepEqual(sim.changes.map(x=>x.action),[
    {type:'updateLeverage',asset:130001,isCross:true,leverage:1},
    {type:'updateLeverage',asset:120001,isCross:false,leverage:1},
  ]);
  const all = [...sim.changes,...sim.calls];
  assert.ok(all.every((v,i)=>v.expiresAfter===v.nonce+5000 && (!i || v.nonce>all[i-1].nonce)));
  assert.equal(sim.orders().length,2);
  assert.ok(sim.orders()[1].every(o=>o.r));
  assert.deepEqual(sim.positions,{xyz:0n,io:0n});
  const {leverage,batches,entryDispatchToFlat} = summary(r).ms;
  assert.deepEqual(leverage.map(v=>[v.dex,v.mode,v.submitted,v.confirmed1x]),
    [['xyz','cross',true,true],['io','isolated',true,true]]);
  assert.ok(leverage.every(v=>v.ackMs!==null && v.readbackMs!==null && v.readbackMs>=v.ackMs));
  assert.deepEqual(batches.map(v=>v.seq),[1,2]);
  assert.ok(entryDispatchToFlat!==null);
  assert.equal(budget.waitFor(1),0);
  assert.equal((await execute({...run,ledger:journal(sim.dir)})).status,'LOCKED');
  assert.equal(sim.changes.length,2);
  assert.equal(sim.orders().length,2);
});

test('只修改不是 1 倍的盘，均为 1 倍时不创建配置意图，额度按入场时重新计算',async t=>{
  for (const [x,i] of [[1,2],[4,1],[1,1]]) {
    const {sim,run}=await prepared(t,x,i);
    sim.state.cap = 805;
    const r = await execute(run);
    assert.equal(r.status,'FLAT',r.reason);
    assert.equal(r.capUsdc,'12');
    assert.deepEqual(sim.changes.map(v=>v.action.asset),[...(x===1?[]:[130001]),...(i===1?[]:[120001])]);
    assert.equal(sim.ledger.setupTaken(),x!==1||i!==1);
    assert.deepEqual(summary(r).ms.leverage.map(v=>v.skipped),[x===1,i===1]);
    assert.ok(summary(r).ms.leverage.every(v=>v.confirmed1x));
  }
});

test('未授权的原入口继续要求真实 1 倍，估算不给出订单、不可替代最终检查',async t=>{
  const {sim,run}=await prepared(t);
  assert.deepEqual(run.oneX,{xyz:{mode:'cross',leverage:3},io:{mode:'isolated',leverage:2}});
  await assert.rejects(availability(run.transport.info,sim.user),/LEVERAGE_NOT_ONE/);
  const denied=await sim.run();
  assert.equal(denied.reason,'LEVERAGE_NOT_ONE');
  assert.equal(sim.changes.length+sim.calls.length,0);
  const funds=await preflightAvailability(run.transport.info,sim.user);
  funds.capacity.xyz.maxTradeSzs[1]='0';
  assert.throws(()=>screenOneX({now:Date.now(),markets:run.prepared!.meta,
    books:books(sample(run.transport.feed)),...funds}),/INSUFFICIENT_CAPACITY/);
});

test('配置写入前重新核对空仓、挂单、原模式、原倍数、发送资格及应急请求预算',async t=>{
  for(const [fault,reason] of Object.entries({pos:'NOT_FLAT',open:'NOT_FLAT',mode:'MARGIN_MODE_CHANGED',
    changed:'SETTINGS_CHANGED',denied:'SOURCE_REVOKED',budget:'LOW_IP_BUDGET'})){
    const {sim,run,budget}=await prepared(t);
    if(fault==='pos')sim.positions.io=1n;
    if(fault==='open')sim.state.open=true;
    if(fault==='mode')sim.state.settings.io!.type='cross';
    if(fault==='changed')sim.state.settings.xyz!.value=5;
    if(fault==='denied')run.authorize=async()=>{throw Error('SOURCE_REVOKED')};
    if(fault==='budget')budget.add('userRole');
    const r=await execute(run);
    assert.equal(r.reason,reason,fault);
    assert.equal(r.halt,true);
    assert.equal(r.consumed,false);
    assert.equal(sim.ledger.setupTaken(),false);
    assert.equal(sim.changes.length+sim.calls.length,0);
  }
  await assert.rejects(nextSetupNonce(Date.now()+10000),/CLOCK_CHANGED/);
});

test('拒绝、响应缺失或错型、回读仍为旧值，均停止且不重试、不自动改回',async t=>{
  for (const [fault,reason] of Object.entries({reject:'ONE_X_REJECTED',lost:'ONE_X_UNKNOWN',
    wrong:'ONE_X_UNKNOWN',old:'ONE_X_UNCONFIRMED',readError:'INFO_UNAVAILABLE'})){
    const {sim,run,saved}=await prepared(t);
    const {info,exchange}=run.transport;
    let sent=0, waited=0;
    run.delay=async ms=>{waited+=ms;};
    run.transport.exchange=async (payload,seq)=>{
      sent++;
      if(fault==='reject')return {status:'err',response:'declined'};
      if(fault==='old')return {status:'ok',response:{type:'default'}};
      const response=await exchange(payload,seq);
      if(fault==='lost')throw Error('NO_ACK');
      if(fault==='wrong')return {status:'ok',response:{type:'order'}};
      return response;
    };
    run.transport.info=async body=>{
      if(sent && fault==='readError' && body.type==='activeAssetData')throw Error('INFO_UNAVAILABLE');
      return info(body);
    };
    const r=await execute(run);
    assert.equal(r.status,'ATTENTION',fault);
    assert.equal(r.reason,reason,fault);
    assert.equal(r.halt,true);
    assert.equal(r.consumed,false);
    assert.ok(waited<=5500);
    if(reason==='ONE_X_UNKNOWN')assert.ok(waited>0 && saved().actions[0].readback===1);
    assert.equal(saved().verified,false);
    if (fault==='old') {
      assert.equal(saved().actions[0].readbackMode,'cross');
      assert.equal(saved().actions[0].readback,3);
    }
    assert.equal(sim.calls.length,0);
    assert.equal(sent,1);
    assert.equal(summary(r).ms.batches.length,0);
    assert.equal(summary(r).ms.entryDispatchToFlat,null);
    const next = await execute({...run,ledger:journal(sim.dir)});
    assert.equal(next.reason,'SETUP_LOCKED');
    assert.equal(sent,1);
  }
});

test('首盘设置后模式、仓位变化，及两盘回读后临近入场再变更都阻断入场',async t=>{
  for(const fault of ['io-mode','xyz-mode','position','final-mode','final-level','new-limit']){
    const {sim,run,saved}=await prepared(t);
    const {exchange,info}=run.transport;
    run.transport.exchange=async(payload,seq)=>{
      const reply=await exchange(payload,seq);
      if(seq===101){
        if(fault==='io-mode')sim.state.settings.io!.type='cross';
        if(fault==='xyz-mode')sim.state.settings.xyz!.type='isolated';
        if(fault==='position')sim.positions.io=1n;
      }
      return reply;
    };
    run.transport.info=async body=>{
      if(sim.changes.length===2 && body.type==='userAbstraction'){
        if(fault==='final-mode')sim.state.settings.xyz!.type='isolated';
        if(fault==='final-level')sim.state.settings.xyz!.value=2;
        if(fault==='new-limit')sim.state.cap=8;
      }
      return info(body);
    };
    const r=await execute(run);
    assert.equal(r.reason,fault==='position'?'NOT_FLAT':fault==='final-level'?'LEVERAGE_NOT_ONE':
      fault==='new-limit'?'NOTIONAL_TOO_SMALL':'MARGIN_MODE_CHANGED',fault);
    assert.equal(sim.calls.length,0);
    assert.equal(sim.changes.length,fault.startsWith('final') || fault==='new-limit'?2:1);
    if(fault==='position')assert.equal(saved().actions[0].readback,1);
    if(fault==='xyz-mode')assert.equal(saved().actions[0].readbackMode,'isolated');
    assert.equal(r.status,'ATTENTION');
    assert.equal(r.halt,true);
    assert.equal(r.consumed,false);
  }
});

test('配置意图独占，持久化故障、资格撤回与交接中断均不能重发或开仓',async t=>{
  for(const fault of ['disk','revoked','partial','occupied','tampered']){
    const {sim,run,path}=await prepared(t);
    const save=run.ledger.saveSetup;
    if(fault==='occupied')writeFileSync(path,'partial',{mode:0o600,flag:'wx'});
    run.ledger.saveSetup=state=>{
      if(fault==='disk')throw Error('IO_ERROR');
      save(state);
      if(fault==='partial' && state.actions.length===1)throw Error('INTERRUPTED');
      if(fault==='tampered' && state.verified)writeFileSync(path,'changed');
    };
    let checks=0;
    run.authorize=async()=>{if(++checks===2 && fault==='revoked')throw Error('SOURCE_REVOKED');};
    const r=await execute(run);
    assert.equal(r.status,'ATTENTION',fault);
    assert.equal(sim.changes.length,fault==='tampered'?2:0,fault);
    assert.equal(sim.calls.length,0,fault);
    assert.equal(sim.ledger.taken(),false);
    if(fault!=='disk'){
      const retry=await execute({...run,ledger:journal(sim.dir)});
      assert.equal(retry.reason,'SETUP_LOCKED');
      assert.equal(sim.calls.length,0);
    }
  }
});

test('两盘设置后遇到单腿只撤本轮，成交腿只减仓，配置不计入成交、撤单或次数',async t=>{
  const {sim,run}=await prepared(t);
  sim.state.mode='resting';
  const r=await execute(run);
  assert.equal(r.status,'PARTIAL_FLAT',r.reason);
  assert.equal(r.entryFills,1);
  assert.equal(r.exitFills,1);
  assert.deepEqual(summary(r).ms.batches.map(v=>v.type),['entry','cancel','reduceOnly']);
  assert.ok(sim.orders()[1].every(o=>o.r && o.a===130001));
  assert.deepEqual(sim.positions,{xyz:0n,io:0n});
  assert.equal(sim.changes.length,2);
});

test('仅额外预留实际需要写入的盘数，原 80 次入场和减险余额不挪用',async t=>{
  const sim=simulator(t);
  const {info}=sim.args().transport;
  for(const n of [0,1,2]){
    sim.state.settings={xyz:{type:'cross',value:n>0?2:1},io:{type:'isolated',value:n>1?3:1}};
    let remaining=79+n;
    const lookup=async (body:Record<string,unknown>)=>body.type==='userRateLimit'?
      {nRequestsUsed:0,nRequestsCap:remaining}:info(body);
    await assert.rejects(preflightAvailability(lookup,sim.user),/LOW_REQUEST_BUDGET/);
    remaining++;
    const funds=await preflightAvailability(lookup,sim.user);
    assert.equal(funds.freeUsdc,'945');
  }
});

test('原机交接过慢、核准期间盘口过期或落盘后时间错位均不可发送设置',async t=>{
  for(const fault of ['startup','age','skew','expired']){
    const {run,sim}=await prepared(t);
    const {feed}=run.transport;
    const stamp=run.trace.stamp.bind(run.trace);
    if(fault==='startup')run.trace.stamp=()=>{const s=stamp();return {...s,us:s.us+56_000_000};};
    let checks=0;
    run.authorize=async()=>{
      if(++checks!==(fault==='age'?1:2))return;
      if(fault==='expired')run.trace.stamp=()=>{const s=stamp();return {at:s.at+56000,us:s.us+56_000_000};};
      if(fault==='age')feed.book('xyz')!.data.at-=30000;
      if(fault==='skew')feed.book('io')!.data.time-=1200;
    };
    const r=await execute(run);
    assert.equal(r.status,'ATTENTION',fault);
    assert.equal(r.reason,fault==='startup'||fault==='expired'?'SETUP_TOO_SLOW':'STALE_BOOK');
    assert.equal(sim.changes.length+sim.calls.length,0);
    assert.equal(sim.ledger.setupTaken(),fault==='skew'||fault==='expired');
  }
});

test('首轮检查额度合格但深度不足，重取盘口后杠杆突变不能沿用前次 1 倍标记',async t=>{
  const {sim,run}=await prepared(t,1,1);
  const {info,feed}=run.transport;
  let attempt=0;
  run.transport.info=async body=>{
    if(body.type==='userAbstraction'){
      attempt++;
      if(attempt===1){
        for(const d of ['xyz','io'] as const){
          const book=feed.book(d)!.data;
          book.askSize='0.0001';
          book.time+=1;
        }
      }else sim.state.settings.io!.value=3;
    }
    return info(body);
  };
  const r=await execute(run);
  assert.equal(attempt,2);
  assert.equal(r.reason,'LEVERAGE_NOT_ONE');
  assert.ok(r.trace.some(m=>m.name==='oneXFinal'));
  assert.deepEqual(summary(r).ms.leverage.map(m=>m.confirmed1x),[false,false]);
  assert.equal(sim.changes.length+sim.calls.length,0);
});
