import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTempDir } from './helpers/temp-dir.ts';
import { labRounds, recentStudies } from '../tools/lab-rounds.ts';
import { reportGuard } from '../tools/lab-report.ts';
import { publishResearch } from '../tools/lab-research.ts';
import { LAB_SYMBOLS, type Research, type ResearchUpdate } from '../src/reference-capture.ts';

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
  const { pending, completed, ids } = complete(111);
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
  assert.deepEqual(after.retired.at(-1), { owner, automationId, ids });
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

function endpoint() {
  const posts: ResearchUpdate[] = [];
  let research: Research | null = null;
  const send = async (input?: ResearchUpdate) => {
    if (input) {
      assert.deepEqual({ ...input, board: null }, { generation: 91, revision: 44, previous: research?.at ?? 0, board: null });
      posts.push(input);
      research = { ...input.board, at: 10000 + posts.length };
    }
    const view = { schema: 1, version: 5, iteration: { revision: 44, published: 5 }, research };
    return { data: Buffer.from(JSON.stringify(view)), generation: 91 };
  };
  return { send, posts };
}

test('展示按记账编号跨任取最近六轮，只投影专用短句，损坏与冲突均不发布', async t => {
  const { act, dir, owner, next, newId, begin, evidence, state } = setup(t, 3);
  const { send, posts } = endpoint();
  const ids: string[] = [];
  let actor = owner, task = act(owner, 'status').automationId;
  for (let i = 0; i < 7; i++) {
    const run = !i ? begin() : act(actor, 'begin', task).running!;
    ids.push(evidence(run, 100 + i, { owner: actor, generation: Math.floor(i / 3) + 1 }));
    const after = act(actor, 'finish', run);
    if (after.pending) {
      await publishResearch(dir, actor, { after }, send);
      assert.equal(posts.at(-1)!.board.phase, 'handover');
      const ticket = after.pending.ticket;
      const successor = i === 2 ? next : randomUUID();
      task = i === 2 ? newId : randomUUID();
      act(actor, 'bind', ticket, successor);
      act(successor, 'stage', ticket, task);
      const accepted = act(successor, 'accept', ticket, task);
      await publishResearch(dir, successor, { after: accepted }, send);
      assert.equal(posts.at(-1)!.board.completed, 0);
      assert.equal(posts.at(-1)!.board.rows[0].round, 3);
      actor = successor;
    }
  }
  const latest = join(dir, ids.at(-1) + '.json');
  const detail = JSON.parse(readFileSync(latest, 'utf8'));
  const display = { topic: '核对接收时间', finding: '采样不足', next: '等待新窗口' };
  writeFileSync(latest, JSON.stringify({ ...detail, display: { ...display, raw: '原始明细' }, next: '内部指令' }));
  writeFileSync(join(dir, 'display-notes.json'), JSON.stringify({
    [ids[5]]: display, [ids[6]]: { topic: '不覆盖已有短句' },
  }));
  // 当任已写明细但尚未记账的行不入选。前任按窗口时间恢复，不能依赖追加顺序。
  evidence(randomUUID(), 107, { owner: actor, generation: 3 });
  const ledger = join(dir, 'experiments.jsonl');
  const rows = readFileSync(ledger, 'utf8').trim().split('\n').reverse();
  writeFileSync(ledger, rows.join('\n') + '\n');
  const original = readFileSync(state, 'utf8');
  const sync = () => publishResearch(dir, randomUUID(), {}, send);
  await sync();
  const board = posts.at(-1)!.board;
  assert.deepEqual(board.rows.map(row => [row.generation, row.round, row.to]),
    [[3, 1, 107], [2, 3, 106], [2, 2, 105], [2, 1, 104], [1, 3, 103], [1, 2, 102]]);
  const { topic, finding, next: step } = board.rows[0];
  assert.deepEqual({ topic, finding, next: step }, display);
  assert.equal(board.rows[1].topic, display.topic);
  assert.equal(board.rows[2].finding, null);
  assert.doesNotMatch(JSON.stringify(posts), /无配对|原始明细|内部指令|replay-|owner|automationId|run"|file"/);
  assert.equal(readFileSync(state, 'utf8'), original);
  const before = posts.length;
  writeFileSync(state, JSON.stringify({ ...JSON.parse(original), lastTo: 108 }));
  await assert.rejects(sync);
  writeFileSync(state, original);
  writeFileSync(ledger, rows.slice(0, -1).join('\n') + '\n');
  await assert.rejects(sync);
  writeFileSync(ledger, [...rows, rows[3]].join('\n') + '\n');
  await assert.rejects(sync);
  writeFileSync(ledger, rows.join('\n') + '\n');
  writeFileSync(latest, JSON.stringify({ ...detail, display: { topic: '不能公开的地址 100.70.0.1' } }));
  await assert.rejects(sync);
  writeFileSync(latest, JSON.stringify({ ...detail, scan: { latestSealedAt: 106 } }));
  await assert.rejects(sync);
  assert.equal(posts.length, before);
});

test('前任缺迁移前字段时按交接索引恢复，展示六轮仍须完整证据且不回写账本', t => {
  const { dir, complete, owner, next, newId, act, state } = setup(t);
  for (let i = 0; i < 11; i++) complete(100 + i);
  const { pending, ids, generation, limit } = complete(111);
  const ticket = pending!.ticket;
  act(owner, 'bind', ticket, next);
  act(next, 'stage', ticket, newId);
  const current = act(next, 'accept', ticket, newId);
  delete current.retired[1].ids; // 旧版在交接时只保留会话和任务。
  writeFileSync(state, JSON.stringify(current));
  const ledger = join(dir, 'experiments.jsonl'), path = join(dir, 'display-baseline.json');
  const original = readFileSync(ledger, 'utf8'), rotation = readFileSync(state, 'utf8');
  const records = original.trim().split('\n').map(line => JSON.parse(line));
  delete records[0].run;
  delete records[0].status;
  const legacy = records.map(row => JSON.stringify(row)).join('\n') + '\n';
  writeFileSync(ledger, legacy);
  const read = () => recentStudies(dir, current);
  assert.throws(read);
  const index = { generation, limit, ids };
  for (const bad of [{ generation: 2 }, { limit: 11 }, { ids: ids.slice(1) },
    { ids: [ids[1], ...ids.slice(1)] }, { ids: [ids[1], ids[0], ...ids.slice(2)] }]) {
    writeFileSync(path, JSON.stringify({ ...index, ...bad }));
    assert.throws(read);
  }
  writeFileSync(path, JSON.stringify(index));
  assert.deepEqual(read().map(row => row.round), [12, 11, 10, 9, 8, 7]);
  assert.equal(readFileSync(ledger, 'utf8'), legacy);
  assert.equal(readFileSync(state, 'utf8'), rotation);
  assert.throws(() => recentStudies(dir, { ...current, lastTo: 113 }));
  for (const bad of [{ owner: next }, { generation: 2 }, { source: 'local' }, { status: 'failed' }, { to: 102 }]) {
    writeFileSync(ledger, [JSON.stringify({ ...records[0], ...bad }), ...legacy.split('\n').slice(1)].join('\n'));
    assert.throws(read);
  }
  writeFileSync(ledger, legacy + JSON.stringify(records[0]) + '\n');
  assert.throws(read);
  writeFileSync(ledger, records.map((row, i) => JSON.stringify(i === 6 ? { ...row, run: undefined } : row)).join('\n') + '\n');
  assert.throws(read);
  writeFileSync(ledger, original);
  writeFileSync(path, '旧任没有可信索引时即使恰好十二条也不能推定');
  assert.throws(read);
  writeFileSync(path, JSON.stringify(index));
  writeFileSync(ledger, legacy);
  writeFileSync(join(dir, ids[6] + '.json'), '{}');
  assert.throws(read, /明细/);
});

test('交接只选记账时保存的编号，写完明细又中止的同窗记录无法填补缺失的正式结果', t => {
  const { dir, complete, begin, evidence, owner, next, newId, act } = setup(t, 2);
  const run = begin(), aborted = evidence(run, 100);
  act(owner, 'abort', run);
  complete(100);
  const { pending, ids } = complete(101);
  const ticket = pending!.ticket;
  act(owner, 'bind', ticket, next);
  act(next, 'stage', ticket, newId);
  const current = act(next, 'accept', ticket, newId);
  const index = join(dir, 'display-baseline.json');
  writeFileSync(index, JSON.stringify({ generation: 1, limit: 2, ids: [aborted, ids[1]] }));
  const read = () => recentStudies(dir, current);
  assert.deepEqual(read().map(row => row.id), [...ids].reverse());
  current.retired[1].ids = [ids[0], ids[0]];
  assert.throws(read);
  current.retired[1].ids = ids;
  const ledger = join(dir, 'experiments.jsonl');
  const retained = readFileSync(ledger, 'utf8').trim().split('\n').filter(line => JSON.parse(line).id !== ids[0]);
  writeFileSync(ledger, retained.join('\n') + '\n');
  assert.equal(retained.length, 2);
  assert.throws(read);
});

test('离线焦点仅供当轮重试，迟到的更新和旧任不能覆盖新焦点，换轮后不继承', async t => {
  const { dir, owner, next, act, begin } = setup(t);
  const { send, posts } = endpoint();
  const run = begin(), after = act(owner, 'status');
  const focus = '核对采样时间';
  await assert.rejects(publishResearch(dir, next, {}, send));
  await assert.rejects(publishResearch(dir, next, { focus }, send));
  await assert.rejects(publishResearch(dir, owner, { focus }, async () => { throw Error('offline'); }));
  await publishResearch(dir, owner, {}, send);
  assert.equal(posts[0].board.focus, focus);
  assert.deepEqual(posts[0].board.rows, []);
  await publishResearch(dir, owner, { after, focus: '晚到的开题' }, send);
  assert.equal(posts.length, 1);
  let newest!: Promise<void>;
  await assert.rejects(publishResearch(dir, owner, { focus: '旧焦点' }, async input => {
    assert.equal(input, undefined);
    newest = publishResearch(dir, owner, { focus: '核对新窗口' }, send);
    return send();
  }), /变化/);
  await newest;
  assert.equal(posts.at(-1)!.board.focus, '核对新窗口');
  await assert.rejects(publishResearch(dir, owner, {}, async () => {
    act(owner, 'abort', run);
    return send();
  }), /变化/);
  await assert.rejects(publishResearch(dir, owner, { after }, send));
  await assert.rejects(publishResearch(dir, owner, { focus }, send));
  await publishResearch(dir, next, {}, send);
  assert.equal(posts.at(-1)!.board.phase, 'idle');
  assert.equal(posts.at(-1)!.board.focus, null);
  begin();
  await publishResearch(dir, owner, {}, send);
  assert.equal(posts.at(-1)!.board.phase, 'running');
  assert.equal(posts.at(-1)!.board.focus, null);
});

function pausePost(send: ReturnType<typeof endpoint>['send']) {
  let arrived!: () => void, resume!: () => void;
  const pending = new Promise<void>(resolve => { arrived = resolve; });
  const gate = new Promise<void>(resolve => { resume = resolve; });
  return { pending, resume, async send(input?: ResearchUpdate) {
    if (input) { arrived(); await gate; }
    return send(input);
  } };
}

test('开始通知的 POST 尚未到达时可立即中止，后续通知必须等旧请求回读后再判断是否已同步', async t => {
  const { dir, owner, act, begin } = setup(t);
  const { send, posts } = endpoint();
  await publishResearch(dir, owner, {}, send);
  const run = begin(), paused = pausePost(send);
  const start = publishResearch(dir, owner, { after: act(owner, 'status') }, paused.send);
  await paused.pending;
  const after = act(owner, 'abort', run);
  const abort = publishResearch(dir, owner, { after }, send);
  paused.resume();
  await assert.rejects(start, /变化/);
  await abort;
  assert.deepEqual(posts.map(p => p.board.phase), ['idle', 'running', 'idle']);
});

test('焦点在上一次 POST 途中改回原值，旧请求不能报告成功或覆盖最终焦点', async t => {
  const { dir, owner, begin } = setup(t);
  const { send, posts } = endpoint();
  begin();
  const focus = '核对封口';
  await publishResearch(dir, owner, { focus }, send);
  const paused = pausePost(send);
  const previous = publishResearch(dir, owner, { focus: '核对时间' }, paused.send);
  await paused.pending;
  const latest = publishResearch(dir, owner, { focus }, send);
  paused.resume();
  await assert.rejects(previous, /变化/);
  await latest;
  assert.deepEqual(posts.map(p => p.board.focus), [focus, '核对时间', focus]);
});

test('测时声明仅取两字段，不能倒退、同刻冲突或混入额外内容', async t => {
  const { dir, owner } = setup(t);
  const { send, posts } = endpoint();
  const path = join(dir, 'display-trial.json');
  const trial = { at: 777, state: 'review' };
  const sync = (value: unknown) => {
    writeFileSync(path, JSON.stringify(value));
    return publishResearch(dir, owner, {}, send);
  };
  await sync(trial);
  assert.deepEqual(posts[0].board.trial, trial);
  await sync({ at: 776, state: 'preparing' });
  await assert.rejects(sync({ at: 777, state: 'flat' }));
  await assert.rejects(sync({ at: 778, state: 'unknown' }));
  await assert.rejects(sync({ ...trial, grant: '内部授权' }));
  assert.equal(posts.length, 1);
});

test('不支持扩展、条件冲突和回读错位均停止，不重发或改账本', async t => {
  const { dir, state, owner, begin } = setup(t);
  const { send } = endpoint();
  begin();
  const original = readFileSync(state, 'utf8');
  await assert.rejects(publishResearch(dir, owner, {}, async () => ({
    generation: 91, data: Buffer.from(JSON.stringify({ schema: 1, version: 5, iteration: null })),
  })));
  let calls = 0;
  await assert.rejects(publishResearch(dir, owner, {}, async input => {
    calls++;
    if (input) throw Error('409');
    return send();
  }), /409/);
  assert.equal(calls, 2);
  calls = 0;
  await assert.rejects(publishResearch(dir, owner, {}, async () => {
    calls++;
    return send();
  }), /回读/);
  assert.equal(calls, 3);
  assert.equal(readFileSync(state, 'utf8'), original);
});

test('CLI 在专网未配置时保留已落盘的轮次与原输出，status 不触发通知', t => {
  const { owner, automationId, state } = setup(t);
  const home = makeTempDir('lab-rounds-home-', t), dir = join(home, '.cache', 'xyz-io-lab');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'rotation.json'), readFileSync(state));
  writeFileSync(join(dir, 'experiments.jsonl'), '');
  const file = fileURLToPath(new URL('../tools/lab-rounds.ts', import.meta.url));
  const cli = (...args: string[]) => {
    const child = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', file, ...args], {
      env: { HOME: home, USERPROFILE: home, CODEX_THREAD_ID: owner, SystemRoot: process.env.SystemRoot },
      encoding: 'utf8', timeout: 10000,
    });
    assert.equal(child.status, 0);
    assert.deepEqual(JSON.parse(child.stdout), JSON.parse(readFileSync(join(dir, 'rotation.json'), 'utf8')));
    return { result: JSON.parse(child.stdout), message: child.stderr.trim() };
  };
  const start = cli('begin', automationId, '检查本轮采样');
  assert.equal(start.message, '本地轮次已保存，研究进度未同步。');
  assert.equal(JSON.parse(readFileSync(join(dir, 'display-focus.json'), 'utf8')).run, start.result.running);
  const status = cli('status');
  assert.deepEqual(status.result, start.result);
  assert.equal(status.message, '');
  assert.equal(cli('abort', start.result.running).result.running, null);
});

test('回读收件时间稍领先只等待本地追平，不重复写入，也不接受持续超前的时间', async t => {
  const { owner, dir, state } = setup(t);
  const before = readFileSync(state, 'utf8');
  let at = 0, writes = 0, offset = 45;
  let research: Research | null = null;
  const send = async (input?: ResearchUpdate) => {
    if (input) {
      writes++;
      at = Date.now() + offset;
      research = { ...input.board, at };
    }
    return { generation: 91, data: Buffer.from(JSON.stringify({ schema: 1, version: 7, iteration: null, research })) };
  };
  await publishResearch(dir, owner, {}, send);
  assert.ok(Date.now() >= at);
  await publishResearch(dir, owner, {}, send);
  assert.equal(writes, 1);
  research = null;
  offset = 60_000;
  await assert.rejects(publishResearch(dir, owner, {}, send), /研究进度无效/);
  await assert.rejects(publishResearch(dir, owner, {}, send), /研究进度无效/);
  assert.equal(writes, 2);
  assert.equal(readFileSync(state, 'utf8'), before);
});
