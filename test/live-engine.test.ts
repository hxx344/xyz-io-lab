import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execute } from '../live/engine.ts';
import { simulator } from './helpers/live-sim.ts';

test('一次持久化双腿开仓后只减仓，推送早于 ACK，费用与资金费分别核算，重启不重开', async t => {
  const sim = simulator(t);
  const r = await sim.run();
  assert.equal(r.status, 'FLAT', r.reason);
  assert.equal(r.reason, 'VERIFIED');
  assert.equal(r.netUsdc, '-0.05904');
  assert.equal(r.feeUsdc, '0.008');
  assert.equal(r.fundingUsdc, '0');
  assert.equal(r.capUsdc, '14.175');
  assert.equal(r.fillCount, 4);
  assert.equal(sim.state.beforeHistory, false);
  const [enter, exit] = sim.orders();
  assert.equal(sim.calls.length, 2);
  assert.deepEqual(enter.map(o => [o.a, o.b, o.r]), [[130001, true, false], [120001, false, false]]);
  assert.deepEqual(exit.map(o => [o.a, o.b, o.r]), [[130001, false, true], [120001, true, true]]);
  assert.ok([...enter, ...exit].every(o => o.t.limit.tif === 'Ioc' && o.s === r.qty));
  assert.equal(new Set([...enter, ...exit].map(o => o.c)).size, 4);
  assert.ok(sim.calls[1].nonce > sim.calls[0].nonce);
  assert.ok(sim.calls.every(v => v.expiresAfter - v.nonce === 5000));
  assert.equal(r.trace.filter(m => m.name === 'fillPush').length, 4);
  const names = r.trace.map(m => m.name);
  assert.ok(names.indexOf('fillPush') < names.indexOf('ack'));
  assert.ok(names.indexOf('persisted') < names.indexOf('dispatch'));
  assert.ok(names.indexOf('matched') < names.indexOf('flat'));
  for (const file of readdirSync(sim.dir)) {
    const text = readFileSync(join(sim.dir, file), 'utf8');
    assert.ok(!text.includes(sim.user) && !text.includes(sim.args().key) && !text.includes('signature'));
  }
  assert.doesNotMatch(JSON.stringify(r), /0x[\da-f]{20}/);
  sim.connect();
  assert.equal((await sim.run()).status, 'LOCKED');
  assert.equal(sim.calls.length, 2);
});

test('错误账户、杠杆、额度、在途、原仓位、时间、标的都在委托前拒绝', async t => {
  const sim = simulator(t);
  const before = { ...sim.state };
  for (const val of [{auth:false}, {leverage:2}, {low:true}, {open:true}, {cap:666}, {stale:true}, {wrongCoin:true}]) {
    Object.assign(sim.state, before, val);
    assert.equal((await sim.run()).status, 'BLOCKED');
  }
  Object.assign(sim.state, before);
  sim.positions.io = 1n;
  assert.equal((await sim.run()).reason, 'NOT_FLAT');
  sim.positions.io = 0n;
  assert.equal((await execute({ ...sim.args(), authorize: async () => { throw Error('SOURCE_REVOKED'); } })).reason, 'SOURCE_REVOKED');
  assert.equal(sim.calls.length, 0);
  assert.equal(sim.ledger.taken(), false);
});

for (const mode of ['miss', 'one', 'partial', 'resting'] as const) {
  test(mode + ' 只撤本轮委托，按每腿的真实成交减仓，不补开', async t => {
    const sim = simulator(t);
    sim.state.mode = mode;
    const r = await sim.run();
    assert.equal(r.status, mode === 'miss' ? 'NO_FILL' : 'PARTIAL_FLAT', r.reason);
    assert.equal(sim.state.canceled, true);
    assert.deepEqual(sim.positions, { xyz: 0n, io: 0n });
    assert.equal(sim.orders().filter(batch => batch.some(o => !o.r)).length, 1);
    const [open, exit] = sim.orders();
    const second = sim.calls[1].action;
    assert.ok(second.type === 'cancelByCloid');
    assert.deepEqual(second.cancels.map(v => [v.asset, v.cloid]), open.map(v => [v.a, v.c]));
    if (mode === 'miss') assert.equal(exit, undefined);
    else if (mode === 'partial') assert.equal(exit[1].s, '0.02');
    else assert.deepEqual(exit.map(o => [o.a, o.r, o.s]), [[130001, true, open[0].s]]);
  });
}

test('回包丢失、成交历史滞后和重启不重复开仓，查无订单不作为零成交', async t => {
  const sim = simulator(t);
  sim.state.loseAck = true; sim.state.unknown = true;
  const first = await sim.run();
  assert.equal(first.status, 'ATTENTION');
  assert.equal(first.netUsdc, null);
  assert.equal(sim.orders().length, 1);
  assert.ok(sim.state.canceled);
  sim.connect(); sim.state.unknown = false; sim.state.late = 2;
  const cleared = await sim.run();
  assert.equal(cleared.status, 'FLAT', cleared.reason);
  assert.equal(cleared.reason, 'PUSH_MISSING');
  assert.equal(sim.orders().length, 2);
  assert.ok(sim.orders()[1].every(o => o.r));
  assert.equal(cleared.trace.filter(m => m.name === 'fillPush').length, 2);
});

test('已确认单腿在另一腿查无时仍能减险，不能提前报告归零', async t => {
  const sim = simulator(t);
  sim.state.mode = 'one';
  const a = sim.args(), x = a.transport.exchange;
  let first = true;
  a.transport.exchange = async (body, seq) => {
    const result = await x(body, seq);
    if (first) {
      first = false;
      sim.statuses.delete(sim.orders()[0][1].c);
      throw Error('no ack');
    }
    return result;
  };
  const r = await execute(a);
  assert.equal(r.status, 'ATTENTION');
  assert.equal(sim.orders()[1]?.length, 1);
  assert.ok(sim.orders()[1][0].r);
  assert.equal(sim.positions.xyz, 0n);
  assert.equal(r.netUsdc, null);
});

test('拒绝的只减仓最多三次，亏损达到 1 仍允许减险', async t => {
  const sim = simulator(t);
  sim.state.mode = 'rejectExit'; sim.state.loss = true;
  const r = await sim.run();
  assert.equal(r.status, 'ATTENTION');
  assert.equal(r.halt, true);
  assert.equal(sim.orders().length, 4);
  assert.ok(sim.orders().slice(1).flat().every(o => o.r));
  sim.connect();
  await sim.run();
  assert.equal(sim.orders().length, 4);
});

test('止损、缺资金费或推送分别保留，不能用同步 ACK 替代成交推送', async t => {
  const noPush = simulator(t);
  noPush.state.noPush = true;
  const result = await noPush.run();
  assert.equal(result.reason, 'PUSH_MISSING');
  assert.equal(result.trace.some(m => m.name === 'fillPush'), false);
  const noFunding = simulator(t);
  noFunding.state.fundingFail = true;
  const r = await noFunding.run();
  assert.equal(r.reason, 'FUNDING_UNKNOWN');
  assert.equal(r.netUsdc, null);
  const high = simulator(t);
  high.state.loss = true;
  const loss = await high.run();
  assert.equal(loss.reason, 'LOSS_STOP');
  assert.equal(loss.halt, true);
  assert.equal(loss.netUsdc, '-2.45104');
  assert.equal(high.orders().length, 2);
});

test('重复推送去重，外部成交、冲突和已过期的现场均不能用于平仓或宣布完成', async t => {
  const a = simulator(t);
  a.state.mode = 'double';
  assert.equal((await a.run()).trace.filter(m => m.name === 'fillPush').length, 4);
  for (const kind of ['extra', 'old', 'dangling', 'identity', 'duplicates']) {
    const sim = simulator(t);
    const args = sim.args(), send = args.transport.exchange;
    args.transport.exchange = async (payload, seq) => {
      const response = await send(payload, seq);
      if (kind === 'extra') sim.fills.push({...sim.fills[0],oid:9999});
      if (kind === 'old') sim.state.stale = true;
      if (kind === 'dangling') sim.positions.xyz += 100n;
      if (kind === 'identity') sim.statuses.get(sim.orders()[0][1].c).order.coin = 'xyz:NVDA';
      if (kind === 'duplicates') sim.fills.push({...sim.fills[0]});
      return response;
    };
    const r = await execute(args);
    assert.equal(r.status, 'ATTENTION', kind);
    assert.equal(r.netUsdc, null);
    if (kind === 'old') assert.equal(sim.orders().length, 1, kind);
    else {
      const confirmed = kind === 'identity' ? 130001 : 120001;
      assert.deepEqual(sim.orders().slice(1).flat().map(o => [o.a, o.r]), [[confirmed, true]], kind);
    }
  }
});

test('先占用后断电、损坏、并发启动均不能新开', async t => {
  const sim = simulator(t);
  writeFileSync(join(sim.dir, 'claimed'), 'taken', {mode:0o600});
  assert.equal((await sim.run()).status, 'ATTENTION');
  writeFileSync(join(sim.dir, 'intent.json'), '{}', {mode:0o600});
  assert.equal((await sim.run()).status, 'ATTENTION');
  assert.equal(sim.calls.length, 0);
  const twice = simulator(t);
  await Promise.all([twice.run(), twice.run()]);
  assert.equal(twice.orders().filter(s => s.some(o => !o.r)).length, 1);
});

test('本轮开始前刚有同品种成交，阻止开仓并保留单次额度', async t => {
  const sim = simulator(t);
  const args = sim.args(), info = args.transport.info;
  args.transport.info = async body => body.type === 'userFillsByTime' ? [{ coin:'xyz:NVDA', time:Date.now()-1200 }] : info(body);
  assert.equal((await execute(args)).reason, 'RECENT_ACTIVITY');
  assert.equal(sim.calls.length, 0);
  assert.equal(sim.ledger.taken(), false);
});

test('落盘后重核签名资格，在发送前被吊销时保持已占用，绝不调用传输', async t => {
  const sim = simulator(t);
  let checks = 0;
  const r = await execute({ ...sim.args(), authorize: async () => { if (++checks === 2) throw Error('SOURCE_REVOKED'); } });
  assert.equal(r.reason, 'SOURCE_REVOKED');
  assert.equal(sim.ledger.taken(), true);
  assert.ok(sim.ledger.read()?.groups[0].notSent);
  assert.equal(sim.calls.length, 0);
  assert.equal((await sim.run()).status, 'ATTENTION');
  assert.equal(sim.calls.length, 0);
});

test('历史和推送按腿比对，核准期间的新外部成交只能阻断有冲突的腿', async t => {
  for (const which of [3,4]) {
    const sim = simulator(t);
    const run = sim.args();
    let count = 0;
    run.authorize = async () => {
      if (++count !== which) return;
      const f = sim.fills[0];
      run.transport.feed.pushes.push({ data:{...f, oid:999999, tid:9001}, stamp: run.trace.stamp() });
    };
    const result = await execute(run);
    assert.equal(result.status, 'ATTENTION');
    assert.deepEqual(sim.orders().slice(1).flat().map(o => [o.a, o.r]), [[120001,true]]);
    assert.equal(sim.positions.io, 0n);
    assert.notEqual(sim.positions.xyz, 0n);
  }
});

test('某腿已有成交却查不到单号，另一腿安全减险，查无不能核销', async t => {
  const sim = simulator(t), args = sim.args();
  sim.state.loseAck = true;
  const send = args.transport.exchange;
  args.transport.exchange = async (payload, seq) => {
    try { return await send(payload, seq); }
    finally { if (seq === 1) sim.statuses.delete(sim.orders()[0][1].c); }
  };
  const r = await execute(args);
  assert.equal(r.status, 'ATTENTION');
  assert.equal(sim.positions.xyz, 0n);
  assert.notEqual(sim.positions.io, 0n);
  assert.deepEqual(sim.orders().slice(1).flat().map(o => [o.a,o.r]), [[130001,true]]);
});

test('非关键日志落盘失败、WS 与 HTTP 盘口都缺失仍撤本轮余单并只减险', async t => {
  const sim = simulator(t);
  const args = sim.args();
  sim.state.mode = 'resting';
  const send = args.transport.exchange;
  args.transport.exchange = async (payload, seq) => {
    const outcome = await send(payload, seq);
    args.transport.feed.book = () => undefined;
    args.transport.snapshot = async () => { throw Error('timeout'); };
    return outcome;
  };
  const ledger = { ...args.ledger, trace: () => { throw Error('io'); }, observe: () => { throw Error('io'); } };
  const r = await execute({...args, ledger});
  assert.equal(r.status, 'PARTIAL_FLAT');
  assert.equal(r.reason, 'PARTIAL_TRACE');
  assert.ok(r.trace.some(m => m.name === 'fillAnchor'));
  assert.ok(sim.state.canceled);
  assert.deepEqual(sim.positions, {xyz:0n,io:0n});
  assert.ok(sim.orders()[1].every(o => o.r));
});

test('同一接收微秒和成交毫秒的两个不同成交均保留，反复核账不重计', async t => {
  const sim = simulator(t), args = sim.args(), send = args.transport.exchange;
  args.transport.exchange = async (payload, seq) => {
    const response = await send(payload,seq);
    if (seq === 1) {
      const first = sim.fills[0];
      first.sz = '0.058';
      const second = {...first,tid:9001,startPosition:'0.058'};
      sim.fills.push(second);
      const stamp = args.transport.feed.pushes[0].stamp;
      args.transport.feed.pushes.splice(0,1,{data:first,stamp},{data:second,stamp});
    }
    return response;
  };
  const r = await execute(args);
  assert.equal(r.reason, 'VERIFIED');
  const captured = r.trace.filter(m => m.name === 'fillPush');
  assert.equal(captured.length, 5);
  assert.equal(captured[0].us, captured[1].us);
  assert.equal(r.fillCount, 5);
});

test('回执和成交流水可确认减险，但缺逐单终态不能报告已核验；净额矛盾不展示盈利', async t => {
  const absent = simulator(t);
  absent.state.unknown = true;
  const miss = await absent.run();
  assert.equal(miss.status,'ATTENTION');
  assert.equal(miss.reason,'MISSING_ORDER_STATUS');
  assert.deepEqual(absent.positions,{xyz:0n,io:0n});
  assert.equal(miss.netUsdc,null);
  const sim = simulator(t), args = sim.args();
  const send = args.transport.exchange;
  args.transport.exchange = async (payload,seq) => {
    const reply = await send(payload,seq);
    if (seq !== 1) {
      sim.fills.at(-1)!.closedPnl = '40';
      args.transport.feed.pushes.at(-1)!.data.closedPnl = '40';
    }
    return reply;
  };
  const mismatch = await execute(args);
  assert.equal(mismatch.reason,'PNL_MISMATCH');
  assert.equal(mismatch.netUsdc,null);
});

test('撤单意图先于实际调用中断，恢复按原编号重撤且不重复开仓', async t => {
  const sim = simulator(t);
  sim.state.mode = 'resting';
  const args = sim.args(), save = args.ledger.save;
  let crashed = false;
  args.ledger.save = (state, first) => {
    save(state,first);
    if (state.groups.at(-1)?.kind === 'cancel' && !crashed) { crashed = true; throw Error('SOURCE_REVOKED'); }
  };
  const interrupted = await execute(args);
  assert.equal(interrupted.status,'ATTENTION');
  assert.equal(sim.state.canceled,false);
  assert.equal(sim.ledger.read()?.groups.at(-1)?.kind,'cancel');
  sim.connect();
  const r = await sim.run();
  assert.equal(r.status,'PARTIAL_FLAT',r.reason);
  assert.equal(sim.state.canceled,true);
  assert.equal(sim.orders().filter(rows => !rows[0].r).length,1);
});

test('某条腿仓位过期、查询中断、挂单无编号或推送受损不影响另一条已核实腿', async t => {
  for (const fault of ['stale','failed','missing','push','witness','shadow']) {
    const sim = simulator(t), args = sim.args(), origin = args.transport.info;
    let seen = false;
    args.transport.info = async req => {
      const raw = await origin(req) as any;
      if (!sim.fills.length) return raw;
      if (req.dex === 'io') {
        if (fault === 'stale' && req.type === 'clearinghouseState') raw.time -= 4000;
        if (fault === 'failed' && req.type === 'clearinghouseState') throw Error('unavailable');
        if (fault === 'missing' && req.type === 'frontendOpenOrders') return [{coin:'io:NVDA'}];
      }
      if (fault === 'witness' && !seen && req.type === 'userFillsByTime') {
        seen = true;
        return [...raw, {...raw[1],oid:7777,tid:77}];
      }
      if (fault === 'shadow' && !seen && req.type === 'userFillsByTime') {
        seen = true;
        args.transport.feed.snapshots?.push({...sim.fills[1],oid:7777,tid:77});
      }
      return raw;
    };
    if (fault === 'push') args.transport.feed.polluted = d => !!sim.fills.length && d !== 'xyz';
    const result = await execute(args);
    assert.equal(result.status,'ATTENTION', fault);
    assert.equal(result.netUsdc,null);
    assert.deepEqual(sim.orders().slice(1).flat().map(o => [o.a,o.r]), [[130001,true]],fault);
    assert.deepEqual(sim.ledger.read()!.attempts,{xyz:1,io:0});
    assert.equal(sim.positions.xyz,0n);
    assert.notEqual(sim.positions.io,0n);
    if (fault === 'witness') assert.equal(Object.keys(sim.ledger.read()!.observed.io).length,2);
  }
});

test('一侧用完三次委托后另一侧恢复查证，仍可只减另一腿', async t => {
  const sim = simulator(t), args = sim.args(), origin = args.transport.info;
  sim.state.mode = 'rejectExit';
  let reads = 0;
  args.transport.info = async req => {
    if (sim.fills.length && req.dex === 'io' && req.type === 'clearinghouseState') {
      if (++reads < 5) throw Error('unavailable');
      sim.state.mode = 'both';
    }
    return origin(req);
  };
  const result = await execute(args);
  assert.equal(result.status,'ATTENTION');
  assert.equal(result.reason,'EXIT_LIMIT');
  assert.deepEqual(sim.ledger.read()!.attempts,{ xyz:3, io:1 });
  assert.deepEqual(sim.orders().slice(1).map(rows=>rows[0].a),[130001,130001,130001,120001]);
  assert.equal(sim.positions.io,0n);
});

test('两次撤余单在持久化后被同步否决，仍重撤、确认并按本轮减险', async t => {
  const sim = simulator(t), args = sim.args();
  sim.state.mode = 'resting';
  let rejected = 0;
  args.authorize = async () => {
    const g = sim.ledger.read()?.groups.at(-1);
    if (rejected < 2 && g?.kind === 'cancel' && !g.notSent) {
      rejected++; throw Error('SLOW_COMMIT');
    }
  };
  const result = await execute(args);
  assert.equal(result.status,'PARTIAL_FLAT',result.reason);
  assert.equal(sim.calls.filter(c=>c.action.type === 'cancelByCloid').length,1);
  assert.equal(sim.ledger.read()!.groups[1].notSent,true);
  assert.equal(sim.ledger.read()!.groups[2].notSent,true);
  assert.ok(result.trace.some(m=>m.name==='cancelConfirmed' && m.seq===4));
  const { summary } = await import('../live/report.ts');
  assert.notEqual(summary(result).ms.batches.find(v=>v.type==='cancel')!.cancelTotal,null);
});

test('减险委托在发送前拒绝三次不消耗任何实际委托额度，恢复后按一次记录', async t => {
  const sim = simulator(t), args = sim.args();
  let refusals = 0;
  args.authorize = async () => {
    const g = sim.ledger.read()?.groups.at(-1);
    if (g?.kind === 'exit' && !g.notSent && refusals < 3) {
      refusals++; throw Error('SLOW_COMMIT');
    }
  };
  const result = await execute(args);
  assert.equal(result.status,'FLAT',result.reason);
  assert.equal(sim.orders().length,2);
  assert.equal(sim.ledger.read()?.groups.filter(g=>g.notSent).length,3);
  assert.deepEqual(sim.ledger.read()!.attempts,{xyz:1,io:1});
});

test('签名许可返回时原报价若过期，禁止照发。已记录委托证据早于第二次查证', async t => {
  const sim = simulator(t), args = sim.args();
  let changed = false;
  const record = args.ledger.observe, milestones: number[] = [];
  args.ledger.observe = (trace,evidence) => { milestones.push(sim.calls.length); record(trace,evidence); };
  args.authorize = async () => {
    if (changed || sim.ledger.read()?.groups.at(-1)?.kind !== 'exit') return;
    changed = true;
    args.transport.feed.book('io')!.data.time -= 4000;
  };
  const result = await execute(args);
  assert.equal(result.status,'FLAT',result.reason);
  assert.equal(sim.ledger.read()?.groups[1].notSent,true);
  assert.deepEqual(sim.ledger.read()!.attempts,{xyz:1,io:1});
  assert.ok(milestones.includes(1) && milestones.includes(2));
});

test('异常终态及时间证据不允许被下一次正常响应抹去', async t => {
  for (const kind of ['rejected','other','outOfOrder']) {
    const sim = simulator(t), args = sim.args(), orig = args.transport.info;
    let changed = false;
    args.transport.info = async req => {
      const r = await orig(req) as any;
      if (req.type === 'orderStatus' && !changed && r.order.order.coin === 'io:NVDA') {
        changed = true;
        const value = structuredClone(r);
        if (kind === 'outOfOrder') {
          value.order.order.timestamp -= 10;
          value.order.statusTimestamp--;
        } else value.order.status = kind === 'other' ? 'futureCanceled' : 'iocCancelRejected';
        return value;
      }
      return r;
    };
    const result = await execute(args);
    assert.equal(result.status,'ATTENTION',kind);
    assert.equal(sim.ledger.read()?.conflicts.io,true);
    assert.deepEqual(sim.ledger.read()?.attempts,{xyz:1,io:0});
  }
});

test('只减意图首次落盘中断时，已知未发送的编号不占额度或阻断下一次核账', async t => {
  for (const after of [false,true]) {
    const sim = simulator(t), args = sim.args(), save = args.ledger.save;
    let failed = false;
    args.ledger.save = (state,first) => {
      if (!failed && state.groups.at(-1)?.kind === 'exit') {
        failed = true;
        if (after) save(state,first);
        throw Error('IO_FAILURE');
      }
      save(state, first);
    };
    const result = await execute(args);
    assert.equal(result.status,'FLAT',result.reason);
    assert.deepEqual(sim.calls.map(c=>c.action.type),['order','order']);
    assert.deepEqual(sim.ledger.read()?.attempts,{xyz:1,io:1});
    assert.equal(sim.ledger.read()?.groups[1].notSent,true);
    assert.equal(sim.state.beforeHistory,false);
  }
});

test('另一条无法归属的腿持续出现外部推送，已确认腿仍单独减仓', async t => {
  const sim = simulator(t), args = sim.args();
  let extra = 0;
  args.authorize = async () => {
    if (sim.fills.length) {
      args.transport.feed.pushes.push({data:{...sim.fills[1],oid:7777,tid:7000+(++extra)},stamp:args.trace.stamp()});
    }
  };
  args.transport.feed.polluted = d => !!sim.fills.length && d !== 'xyz';
  const result = await execute(args);
  assert.equal(result.status,'ATTENTION');
  assert.ok(extra>=2);
  assert.equal(sim.positions.xyz,0n);
  assert.notEqual(sim.positions.io,0n);
  assert.deepEqual(sim.ledger.read()?.attempts,{xyz:1,io:0});
});
