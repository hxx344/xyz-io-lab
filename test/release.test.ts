import { strict as assert } from 'node:assert';
import { generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { BRANCH, channelUrl, cycle, files, manifest, sha } from '../tools/lab-update.ts';
import { LADDER_FILES, ladderManifest } from '../tools/ladder-update.ts';
import { checkRelease, type Run } from '../tools/lab-publish.ts';
import { installer, verifyArtifacts } from '../tools/lab-build.ts';
import { makeTempDir } from './helpers/temp-dir.ts';

const head = 'a'.repeat(40), other = 'b'.repeat(40);
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
function mockBundle(version: number) {
  const sources = Object.fromEntries(files.map(name => [name, name + ':' + version]));
  const hashes = Object.fromEntries(files.map(name => [name, sha(sources[name])]));
  const body = JSON.stringify({ channel: BRANCH, version, commit: head, hashes });
  const release = { body, signature: sign(null, Buffer.from(body), privateKey).toString('base64') };
  return { hashes, release, sources };
}

test('签发只接受当前主线 push 的成功检查，首次 r5，后续版本单调递增', () => {
  const ok: Run = { headSha: head, headBranch: 'main', event: 'push', status: 'completed', conclusion: 'success' };
  checkRelease(5, null, head, head, ok);
  checkRelease(6, 5, head, head, ok);
  assert.throws(() => checkRelease(7, 5, head, head, ok));
  for (const version of [1e13, Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => checkRelease(version, version - 1, head, head, ok));
    assert.throws(() => manifest(mockBundle(version).release, publicKey));
  }
  for (const run of [{ ...ok, headSha: other }, { ...ok, event: 'pull_request' }, { ...ok, headBranch: 'other' },
    { ...ok, status: 'in_progress' }, { ...ok, conclusion: 'failure' }, undefined]) {
    assert.throws(() => checkRelease(5, null, head, head, run));
  }
  assert.throws(() => checkRelease(5, null, head, other, ok));
  for (const n of [4, 5.2, 6, NaN]) assert.throws(() => checkRelease(n, null, head, head, ok));
  assert.throws(() => checkRelease(5, 5, head, head, ok));
  assert.throws(() => checkRelease(5, 6, head, head, ok));
});

test('不可将其他提交、版本、脚本或运行文件拼入同一发行包', () => {
  const { hashes, release } = mockBundle(5);
  const pack = { hashes, script: 'checked' };
  verifyArtifacts(pack, 5, head, release, pack.script, publicKey);
  assert.throws(() => verifyArtifacts(pack, 5, other, release, pack.script, publicKey));
  assert.throws(() => verifyArtifacts(pack, 4, head, release, pack.script, publicKey));
  assert.throws(() => verifyArtifacts(pack, 5, head, release, 'changed', publicKey));
  assert.throws(() => verifyArtifacts({ ...pack, hashes: {} }, 5, head, release, pack.script, publicKey));
  assert.throws(() => verifyArtifacts(pack, 5, head, { ...release, body: release.body + ' ' }, pack.script, publicKey));
  assert.throws(() => installer('missing', 'updater'));
  assert.throws(() => installer('// LAB_UPDATE_SOURCE', 'XYZ_LAB_ENTRY\n'));
});

test('既有 r4 无需平台即可从新仓迁移，离线或坏签名保留 r4，r5 激活后保留回退版本', async t => {
  const dir = makeTempDir('independent-', t);
  const r4 = mockBundle(4), r5 = mockBundle(5);
  const file = join(dir, 'versions.json');
  const original = JSON.stringify({ highest: 4, active: { release: r4.release, sources: r4.sources } });
  writeFileSync(file, original);
  const report = { ok: true as const, at: 123, data: {} };
  const run = () => report;
  for (const get of [async () => { throw Error('offline'); }, async () => JSON.stringify({ ...r5.release, signature: '' })]) {
    assert.deepEqual(await cycle(dir, { key: publicKey, get, run }), { version: 4, status: 'update-unavailable', ok: true });
    assert.equal(readFileSync(file, 'utf8'), original);
  }
  const calls: string[] = [];
  const base = 'https://raw.githubusercontent.com/hxx344/xyz-io-lab/';
  const get = async (url: string) => {
    calls.push(url);
    if (url === base + 'codex/xyz-io-stable/channel.json') return JSON.stringify(r5.release);
    const name = files.find(name => url === base + head + '/src/' + name);
    if (!name) throw Error('unexpected URL');
    return r5.sources[name];
  };
  const result = await cycle(dir, { key: publicKey, get, run });
  assert.deepEqual(result, { version: 5, status: 'upgraded', ok: true });
  assert.deepEqual(calls, [channelUrl, ...files.map(name => base + head + '/src/' + name)]);
  const state = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(state.highest, 5);
  assert.deepEqual(state.previous.sources, r4.sources);
  assert.deepEqual(state.active.sources, r5.sources);
  const reverted = await cycle(dir, { key: publicKey, get, run: files => files['reference-lab.ts'].endsWith(':5') ? 'broken' : report });
  assert.deepEqual(reverted, { version: 4, status: 'rolled-back', ok: true });
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).highest, 5);
});

test('r22+ 双清单签发校验：真实 9+19 文件双清单大小合规，verifyArtifacts() 双重验签并拦截缺漏/篡改', () => {
  const readLf = (rel: string) => readFileSync(rel, 'utf8').replaceAll('\r\n', '\n');
  const hashes = Object.fromEntries(files.map(name => [name, sha(readLf('src/' + name))]));
  const ladderHashes = Object.fromEntries(LADDER_FILES.map(rel => [rel, sha(readLf(rel))]));
  const pack = { hashes, ladderHashes, script: 'checked' };
  const bodyObj = {
    channel: BRANCH,
    version: 22,
    commit: head,
    hashes,
    ladder: { hashes: ladderHashes },
  };
  const body = JSON.stringify(bodyObj);
  assert.ok(Buffer.byteLength(body, 'utf8') <= 4096, `r22 真实双清单 body 长度为 ${Buffer.byteLength(body, 'utf8')}，必须 <= 4096`);
  const release = { body, signature: sign(null, Buffer.from(body), privateKey).toString('base64') };
  assert.ok(Buffer.byteLength(JSON.stringify(release), 'utf8') <= 8192);
  // 既有采集端 manifest() 与新执行器 ladderManifest() 同时验签通过
  assert.equal(manifest(release, publicKey).version, 22);
  assert.equal(ladderManifest(release, publicKey).version, 22);
  verifyArtifacts(pack, 22, head, release, pack.script, publicKey);

  // 缺少 ladder 字段在 r22+ 必须拒绝
  const legacyBody = JSON.stringify({ channel: BRANCH, version: 22, commit: head, hashes });
  const legacyRelease = { body: legacyBody, signature: sign(null, Buffer.from(legacyBody), privateKey).toString('base64') };
  assert.throws(() => verifyArtifacts(pack, 22, head, legacyRelease, pack.script, publicKey));

  // 篡改任一 ladder 哈希必须拒绝
  const badLadder = { ...ladderHashes, [LADDER_FILES[0]]: '0'.repeat(64) };
  assert.throws(() => verifyArtifacts({ ...pack, ladderHashes: badLadder }, 22, head, release, pack.script, publicKey));
});
