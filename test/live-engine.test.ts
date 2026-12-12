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
  assert.equal(r.netUsdc, '-0.027');
  assert.equal(r.feeUsdc, '0.008');
  assert.equal(r.fundingUsdc, '0.001');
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
  assert.equal(loss.netUsdc, '-2.419');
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
    if (kind === 'dangling') assert.equal(sim.orders().slice(1).flat().some(o => o.a === 130001), false);
    else assert.equal(sim.orders().length, 1, kind);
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
