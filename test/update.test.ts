import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BRANCH, channelUrl, cycle, files, launch, manifest, sha, type Sources } from '../tools/lab-update.ts';
import { LADDER_FILES } from '../tools/ladder-update.ts';
import { installer } from '../tools/lab-publish.ts';

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'lab-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { privateKey, publicKey: key } = generateKeyPairSync('ed25519');
  const calls: string[] = [];
  const sources = (version: number) => Object.fromEntries(files.map(name => [name, name + ':' + version]));
  const data = { ok: true as const, at: 123, data: { readOnly: true } };
  function channel(version: number) {
    const hashes = Object.fromEntries(Object.entries(sources(version)).map(([name, value]) => [name, sha(value)]));
    const body = JSON.stringify({ channel: BRANCH, commit: '1'.repeat(40), version, hashes });
    return { body, signature: sign(null, Buffer.from(body), privateKey).toString('base64') };
  }
  const state = () => JSON.parse(readFileSync(join(dir, 'versions.json'), 'utf8'));
  const get = (version: number) => async (url: string) => {
    calls.push(url);
    if (url === channelUrl) return JSON.stringify(channel(version));
    assert.equal(url, 'https://raw.githubusercontent.com/hxx344/xyz-io-lab/' + '1'.repeat(40) + '/src/' + url.split('/').at(-1));
    return sources(version)[url.split('/').at(-1)!];
  };
  const tick = (version: number, run: typeof launch = () => data) => cycle(dir, { key, get: get(version), run });
  return { dir, key, channel, data, get, state, tick, calls };
}

test('空目录中的真实发布文件能完成离线自检，缺文件无法启动', () => {
  const read = (file: string) => readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
  const sources: Sources = Object.fromEntries(files.map(name => [name, read('src/' + name)]));
  assert.equal(typeof launch(sources, true), 'object');
  sources['reference-history.ts'] = 'invalid module';
  assert.equal(launch(sources, true), 'broken');
  const script = installer(read('deploy/install-xyz-lab.sh'), read('tools/lab-update.ts'));
  assert.ok(script.includes('export async function cycle(') && !script.includes('// LAB_UPDATE_SOURCE'));
});

test('拒绝未签名、跨通道和内容篡改，身份不对时连自检都不运行', async t => {
  const f = fixture(t);
  const envelope = f.channel(1);
  assert.throws(() => manifest(envelope));
  assert.throws(() => manifest({ ...envelope, body: envelope.body.replace(BRANCH, 'fake') }, f.key));
  let started = 0;
  await assert.rejects(cycle(f.dir, { key: f.key, get: async url => url === channelUrl ? JSON.stringify(envelope) : 'bad',
    run: () => { started++; return f.data; } }));
  assert.equal(started, 0);
  await f.tick(1);
  const state = f.state();
  state.active.sources[files[0]] = 'bad';
  writeFileSync(join(f.dir, 'versions.json'), JSON.stringify(state));
  await assert.rejects(f.tick(1, () => { started++; return f.data; }));
  assert.equal(started, 0);
});

test('更新前试跑、同版只查一次、下载断网和降级保留现版，启动故障退回已验证版', async t => {
  const f = fixture(t);
  const checks: boolean[] = [];
  assert.equal((await f.tick(1, (_, test) => { checks.push(test); return f.data; })).status, 'upgraded');
  assert.deepEqual(checks, [true, false]);
  f.calls.length = 0;
  assert.equal((await f.tick(1)).status, 'current');
  assert.deepEqual(f.calls, [channelUrl]);
  assert.equal((await f.tick(2)).version, 2);
  assert.equal((await f.tick(1)).version, 2);
  const outage = await cycle(f.dir, { key: f.key, get: async url => {
    if (url === channelUrl) return JSON.stringify(f.channel(3));
    throw Error('offline');
  }, run: () => f.data });
  assert.deepEqual(outage, { version: 2, status: 'update-unavailable', ok: true });
  const rollback = await f.tick(2, s => s[files[0]].endsWith(':2') ? 'broken' : f.data);
  assert.deepEqual(rollback, { version: 1, status: 'rolled-back', ok: true });
  assert.equal((await f.tick(2)).version, 1);
  assert.equal((await f.tick(3)).version, 3);
});

test('现版本损坏与升级同轮发生，后续回退仍有通过校验的旧版', async t => {
  const f = fixture(t);
  await f.tick(1);
  await f.tick(2);
  const state = f.state();
  state.active.sources[files[0]] = 'bad';
  writeFileSync(join(f.dir, 'versions.json'), JSON.stringify(state));
  assert.equal((await f.tick(3)).version, 3);
  const result = await f.tick(3, s => s[files[0]].endsWith(':1') ? f.data : 'broken');
  assert.deepEqual(result, { version: 1, status: 'rolled-back', ok: true });
});

test('首装期间 HTTP 200 数据异常保留相同版本的恢复资格', async t => {
  const f = fixture(t);
  const sources: Sources = Object.fromEntries(files.map(name => [name, readFileSync('src/' + name, 'utf8')]));
  sources['reference-history.ts'] += "\nglobalThis.fetch = async () => Response.json({unexpected:true});";
  sources['reference-lab.ts'] = "process.env.XYZ_REFERENCE = '0x' + '1'.repeat(40);\n" + sources['reference-lab.ts'];
  assert.equal(launch(sources, false), 'unavailable');
  await assert.rejects(f.tick(1, (_, check) => check ? f.data : 'unavailable'), /deferred/);
  assert.deepEqual(await f.tick(1), { version: 1, status: 'upgraded', ok: true });
});

test('累计观察超时后可首装同一版本，独立自检超时仍隔离', async t => {
  const f = fixture(t);
  const sources: Sources = Object.fromEntries(files.map(name => [name, '']));
  sources['reference-lab.ts'] = 'setTimeout(() => {}, 30000);';
  assert.equal(launch(sources, true, 250), 'broken');
  await assert.rejects(f.tick(1, (_, check) => check ? f.data : launch(sources, false, 250)), /deferred/);
  assert.deepEqual(await f.tick(1), { version: 1, status: 'upgraded', ok: true });
});

test('候选试跑失败隔离版本，行情中断只推迟切换，旧报告不得沿用', async t => {
  const f = fixture(t);
  await f.tick(1);
  const res = await f.tick(2, (s, check) => check || s[files[0]].endsWith(':1') ? f.data : 'broken');
  assert.deepEqual(res, { version: 1, status: 'rejected', ok: true });
  assert.equal((await f.tick(2)).version, 1);
  assert.equal((await f.tick(3, (_, check) => check ? f.data : 'unavailable')).ok, false);
  assert.equal(f.state().highest, 2);
  assert.equal(JSON.parse(readFileSync(join(f.dir, 'latest.json'), 'utf8')).observation, null);
  assert.equal((await f.tick(3)).version, 3);
});

test('既有采集端 lab-update.ts 零改动直接消费 r22+ 双清单 channel.json 完成无缝升级', async t => {
  const f = fixture(t);
  await f.tick(21);
  const { privateKey, publicKey: key } = generateKeyPairSync('ed25519');
  const mkDual = (version: number) => {
    const src = Object.fromEntries(files.map(name => [name, name + ':' + version]));
    const hashes = Object.fromEntries(Object.entries(src).map(([name, val]) => [name, sha(val)]));
    const ladderHashes = Object.fromEntries(LADDER_FILES.map(rel => [
      rel,
      rel.startsWith('src/') ? hashes[rel.slice(4)] : sha(rel + ':' + version),
    ]));
    const body = JSON.stringify({ channel: BRANCH, commit: '2'.repeat(40), version, hashes, ladder: { hashes: ladderHashes } });
    return {
      src,
      envelope: { body, signature: sign(null, Buffer.from(body), privateKey).toString('base64') },
    };
  };
  const d21 = mkDual(21);
  const d22 = mkDual(22);
  const mkGet = (d: ReturnType<typeof mkDual>) => async (url: string) => {
    if (url === channelUrl) return JSON.stringify(d.envelope);
    return d.src[url.split('/').at(-1)!];
  };
  const dir2 = mkdtempSync(join(tmpdir(), 'lab-dual-compat-'));
  t.after(() => rmSync(dir2, { recursive: true, force: true }));
  assert.equal((await cycle(dir2, { key, get: mkGet(d21), run: () => f.data })).status, 'upgraded');
  const r22 = await cycle(dir2, { key, get: mkGet(d22), run: () => f.data });
  assert.deepEqual(r22, { version: 22, status: 'upgraded', ok: true });
});
