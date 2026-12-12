import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTempDir } from './helpers/temp-dir.ts';
import { labRounds } from '../tools/lab-rounds.ts';
import { reportGuard } from '../tools/lab-report.ts';
import { LAB_SYMBOLS } from '../src/reference-capture.ts';

function setup(t: TestContext, limit = 12) {
  const dir = makeTempDir('lab-rounds-', t);
  const owner = 'a' + randomUUID().slice(1), automationId = 'b' + randomUUID().slice(1);
  const next = randomUUID(), newId = randomUUID();
  const state = join(dir, 'rotation.json');
  writeFileSync(join(dir, 'experiments.jsonl'), '');
  writeFileSync(state, JSON.stringify({ owner, automationId, limit, lastTo: 100, generation: 1,
    completed: 0, ids: [], running: null, pending: null, retired: [{ owner: randomUUID(), automationId: randomUUID() }] }));
  const act = (actor: string, ...args: string[]) => labRounds(dir, actor, args);
  const begin = () => act(owner, 'begin', automationId).running!;
  function evidence(run: string, from: number, override = {}) {
    const id = 'replay-' + run;
    const row = { id, owner, generation: 1, source: 'server', status: 'done', run, from, to: from + 1,
      file: id + '.json', version: 4, samples: 1, conclusion: '无配对', ...override };
    appendFileSync(join(dir, 'experiments.jsonl'), JSON.stringify(row) + '\n');
    const pairs = LAB_SYMBOLS.map((symbol, i) => ({ symbol, samples: i === 0 ? 1 : 0 }));
    writeFileSync(join(dir, id + '.json'), JSON.stringify({ ...row,
      progress: { readback: { version: 4, stage: 'done', from, to: from + 1, at: from + 2, pairsIdentical: true } },
      replay: { display: { pairs } }, scan: { latestSealedAt: from + 1 } }));
    return id;
  }
  function complete(from: number) {
    const run = begin();
    evidence(run, from);
    return act(owner, 'finish', run);
  }
  return { owner, automationId, next, newId, act, begin, evidence, complete, state, dir };
}

test('只允许当前会话领一轮，失败恢复、重复、无证据、错代、旧窗口均不多计', t => {
  const { act, owner, next, automationId, newId, begin, evidence, complete, dir } = setup(t);
  assert.throws(() => act(next, 'begin', automationId));
  assert.throws(() => act(owner, 'begin', newId));
  const run = begin();
  assert.throws(begin);
  assert.throws(() => act(next, 'abort', run));
  assert.throws(() => act(owner, 'abort', randomUUID()));
  const id = evidence(run, 100);
  assert.equal(act(owner, 'finish', run).completed, 1);
  assert.throws(() => act(owner, 'finish', run));
  for (const bad of [{ owner: next }, { generation: 0 }, { status: 'failed' }, { source: 'local' },
    { samples: 0 }, { from: 100 }, { to: 101 }, { id, file: id + '.json' }]) {
    const token = begin();
    evidence(token, 101, bad);
    assert.throws(() => act(owner, 'finish', token));
    assert.equal(act(owner, 'abort', token).completed, 1);
  }
  const token = begin();
  const file = evidence(token, 101);
  writeFileSync(join(dir, file + '.json'), '{}');
  assert.throws(() => act(owner, 'finish', token), /明细/);
  evidence(token, 101);
  assert.throws(() => act(owner, 'finish', token), /唯一/);
  act(owner, 'abort', token);
  assert.equal(complete(101).completed, 2);
});

test('跨过八条展示历史，12 轮即封存，只有该候选能接班并继承窗口截止', t => {
  const { act, begin, complete, owner, automationId, next, newId } = setup(t);
  for (let i = 0; i < 11; i++) assert.equal(complete(100 + i).pending, null);
  const { pending, completed } = complete(111);
  assert.equal(completed, 12);
  assert.throws(begin);
  const ticket = pending!.ticket;
  assert.throws(() => act(next, 'bind', ticket, next));
  act(owner, 'bind', ticket, next);
  assert.throws(() => act(owner, 'bind', ticket, randomUUID()));
  assert.throws(() => act(next, 'accept', ticket, newId));
  assert.throws(() => act(next, 'stage', ticket, automationId));
  act(next, 'stage', ticket, newId);
  assert.throws(() => act(next, 'begin', newId));
  assert.throws(() => act(randomUUID(), 'accept', ticket, newId));
  assert.throws(() => act(next, 'accept', ticket, randomUUID()));
  const after = act(next, 'accept', ticket, newId);
  assert.equal(after.completed, 0);
  assert.equal(after.generation, 2);
  assert.equal(after.lastTo, 112);
  assert.deepEqual(after.retired.at(-1), { owner, automationId });
  assert.throws(begin);
  assert.throws(() => act(owner, 'reset', ticket));
  assert.ok(act(next, 'begin', newId).running);
});

test('撤销失败交班后迟到请求无效，损坏的状态文件保持不变', t => {
  const { act, owner, next, newId, complete, state } = setup(t, 1);
  const ticket = complete(100).pending!.ticket;
  act(owner, 'bind', ticket, next);
  act(next, 'stage', ticket, newId);
  const retry = act(owner, 'reset', ticket);
  assert.notEqual(retry.pending!.ticket, ticket);
  assert.throws(() => act(next, 'accept', ticket, newId));
  const raw = JSON.stringify({ ...retry, pending: null });
  writeFileSync(state, raw);
  assert.throws(() => act(owner, 'begin', retry.automationId), /异常/);
  assert.equal(readFileSync(state, 'utf8'), raw);
});

test('不接收失败、本地、跨会话、未封口、虚增采样或未来的明细，保留原窗口与在途编号', t => {
  const { begin, evidence, act, owner, next, dir } = setup(t);
  for (const from of [100, Date.now() + 60_000, Date.now() * 1000]) {
    const run = begin();
    const path = join(dir, evidence(run, from) + '.json');
    const valid = JSON.parse(readFileSync(path, 'utf8'));
    const variants = from === 100 ? [
      { owner: next }, { source: 'local' }, { status: 'failed' }, { generation: 2 },
      { progress: { readback: { ...valid.progress.readback, stage: 'blocked' } } },
      { scan: { latestSealedAt: from } }, { replay: null, result: { error: 'fail' } },
      { replay: { display: { pairs: LAB_SYMBOLS.map(symbol => ({ symbol, samples: 1 })) } } },
    ] : [{}];
    for (const variant of variants) {
      writeFileSync(path, JSON.stringify({ ...valid, ...variant }));
      assert.throws(() => act(owner, 'finish', run), /明细/);
      const actual = act(owner, 'status');
      assert.deepEqual([actual.running, actual.lastTo, actual.completed], [run, 100, 0]);
    }
    act(owner, 'abort', run);
  }
});

test('第二次交班拒绝复用第一任会话或任务', t => {
  const { act, owner, automationId, next, newId, complete, state } = setup(t, 1);
  const ticket = complete(100).pending!.ticket;
  act(owner, 'bind', ticket, next);
  act(next, 'stage', ticket, newId);
  const second = act(next, 'accept', ticket, newId);
  const another = randomUUID(), candidate = randomUUID();
  writeFileSync(state, JSON.stringify({ ...second, ids: ['second'], completed: 1, pending: { ticket: another } }));
  assert.throws(() => act(next, 'bind', another, owner));
  assert.throws(() => act(next, 'bind', another, owner.toUpperCase()));
  act(next, 'bind', another, candidate);
  assert.throws(() => act(candidate, 'stage', another, automationId.toUpperCase()));
  assert.throws(() => act(candidate, 'stage', another, automationId));
  const fresh = randomUUID();
  act(candidate, 'stage', another, fresh);
  assert.equal(act(candidate, 'accept', another, fresh).generation, 3);
});

test('账本中断报告坏行，恢复前不覆盖、不领新轮次', t => {
  const { act, owner, begin, complete, dir } = setup(t);
  complete(100);
  const ledger = join(dir, 'experiments.jsonl');
  const good = readFileSync(ledger, 'utf8');
  writeFileSync(ledger, good.trimEnd());
  assert.throws(begin, /第 1 行未换行/);
  assert.equal(readFileSync(ledger, 'utf8'), good.trimEnd());
  writeFileSync(ledger, good + '{"id":\n');
  const broken = readFileSync(ledger, 'utf8');
  assert.throws(begin, /第 2 行/);
  assert.equal(readFileSync(ledger, 'utf8'), broken);
  assert.equal(act(owner, 'status').running, null);
});

test('摘要回传绑定已领取的当前轮次，旧会话和迟到请求在发送前停止', t => {
  const dir = makeTempDir('standalone-report-', t);
  const standalone = reportGuard(dir, '');
  standalone();
  writeFileSync(join(dir, 'rotation.json'), '{');
  assert.throws(standalone);
  const s = setup(t);
  assert.throws(() => reportGuard(s.dir, s.owner));
  const run = s.begin();
  const verify = reportGuard(s.dir, s.owner);
  verify();
  assert.throws(() => reportGuard(s.dir, s.next));
  s.act(s.owner, 'abort', run);
  assert.throws(verify);
  s.begin();
  assert.throws(verify);
  reportGuard(s.dir, s.owner)();
});
