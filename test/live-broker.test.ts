import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { control, importGuard } from '../live/broker.ts';
import { safeResult, summary } from '../live/report.ts';
import { addressOf } from '../live/sign.ts';

function fixture(t: TestContext, master = false) {
  const dir = mkdtempSync(join(tmpdir(), 'lab-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const guard = importGuard(dir);
  const key = '0x' + randomBytes(32).toString('hex');
  const agent = addressOf(key).toLowerCase();
  const state = { current: true, stopped: true, reads: 0 };
  const session = control({
    user: master ? agent : '0x' + '1'.repeat(40),
    current: () => state.current,
    readKey(claim) {
      claim();
      assert.ok(existsSync(join(dir, 'imported')));
      state.reads++;
      return key;
    },
  }, guard, () => { if (!state.stopped) throw Error('OLD_SERVICE_ACTIVE'); });
  return { ...session, dir, guard, state, agent, key };
}

const blocked = safeResult({
  status: 'BLOCKED', reason: 'NOT_FLAT', consumed: false, halt: false, trace: [],
  netUsdc: null, feeUsdc: null, fundingUsdc: null, capUsdc: null, qty: null,
  fillCount: 0, entryFills: 0, exitFills: 0,
});
const completed = safeResult({
  ...blocked, status: 'NO_FILL', reason: 'VERIFIED', consumed: true,
  trace: [{ name: 'start', seq: 0, at: 1, us: 1 }, { name: 'flat', seq: 1, at: 2, us: 2 }],
});
const line = (result: typeof blocked) => 'DONE ' + JSON.stringify(result);

test('公开预检结束时未占用导入资格，旧服务恢复或越序请求均不取钥', t => {
  const f = fixture(t);
  assert.equal(f.done(line(blocked)).reason, 'NOT_FLAT');
  f.guard.save(JSON.stringify(summary(blocked)), blocked);
  assert.equal(importGuard(f.dir).previous(), undefined);
  assert.equal(f.state.reads, 0);
  for (const command of ['KEY', 'CHECK 1', 'AGENT ', ' AGENT', 'AGENT\nKEY']) {
    const candidate = fixture(t);
    assert.throws(() => candidate.respond(command), /WORKER_PROTOCOL/);
    assert.equal(candidate.state.reads, 0);
  }
  const busy = fixture(t);
  busy.state.stopped = false;
  assert.throws(() => busy.respond('AGENT'), /OLD_SERVICE_ACTIVE/);
  assert.equal(busy.state.reads, 0);
  assert.throws(() => fixture(t).done(line(completed)), /WORKER_PROTOCOL/);
});

test('主私钥不离开无网进程，已读取或中断后其他实例不得再次导入', t => {
  const f = fixture(t, true);
  const race = importGuard(f.dir);
  assert.throws(() => f.respond('AGENT'), /API_WALLET_REQUIRED/);
  assert.throws(() => f.respond('KEY'), /WORKER_PROTOCOL/);
  assert.equal(f.state.reads, 1);
  assert.throws(race.claim, /IMPORT_GUARD/);
  assert.equal(importGuard(f.dir).previous()?.status, 'ATTENTION');
  const paused = fixture(t);
  assert.deepEqual(JSON.parse(paused.respond('AGENT')), { agent: paused.agent });
  paused.state.current = false;
  assert.throws(() => paused.respond('KEY'), /IMPORT_CHANGED/);
  assert.equal(importGuard(paused.dir).previous()?.status, 'ATTENTION');
});

test('每阶段只放行一次，检查严格递增，凭据或停用状态任一变化后永久否决', t => {
  for (const cause of ['current', 'stopped'] as const) {
    const f = fixture(t);
    assert.deepEqual(JSON.parse(f.respond('AGENT')), { agent: f.agent });
    assert.deepEqual(JSON.parse(f.respond('KEY')), { key: f.key });
    for (let i = 1; i <= 60; i++) assert.equal(f.respond('CHECK ' + i), 'OK ' + i);
    f.state[cause] = false;
    assert.equal(f.respond('CHECK 61'), 'DENY 61');
    f.state[cause] = true;
    assert.equal(f.respond('CHECK 62'), 'DENY 62');
    assert.equal(f.state.reads, 1);
  }
  for (const command of ['KEY', 'AGENT', 'CHECK 01', 'CHECK 2', 'CHECK 1 ']) {
    const f = fixture(t);
    f.respond('AGENT');
    f.respond('KEY');
    assert.throws(() => f.respond(command), /WORKER_PROTOCOL/);
    assert.equal(f.state.reads, 1);
  }
});

test('只有可验证的上次归零结果能报告已完成，损坏或缺失记录永久阻断', t => {
  const f = fixture(t);
  f.respond('AGENT');
  f.respond('KEY');
  f.respond('CHECK 1');
  const result = f.done(line(completed));
  const text = JSON.stringify({ ...summary(result), receipt: null }) + '\n';
  f.guard.save(text, result);
  const fresh = importGuard(f.dir);
  assert.deepEqual(fresh.previous(), { status: 'LOCKED', reason: 'ALREADY_FINISHED', previousStatus: 'NO_FILL', receipt: null });
  fresh.save('REPLACEMENT');
  assert.equal(readFileSync(join(f.dir, 'outcome'), 'utf8'), text);
  writeFileSync(join(f.dir, 'outcome'), text.replace('NO_FILL', 'FLAT'));
  assert.equal(fresh.previous()?.status, 'ATTENTION');
  assert.throws(fresh.claim, /IMPORT_GUARD/);
  rmSync(join(f.dir, 'imported'));
  assert.equal(fresh.previous()?.status, 'ATTENTION');
  assert.throws(fresh.claim, /IMPORT_GUARD/);
});
