import assert from 'node:assert/strict';
import {
  chmodSync, chownSync, linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync,
  unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { openImport } from '../live/import.ts';

const windows = process.platform === 'win32';
const reference = '0x' + '1'.repeat(40), user = '0x' + 'ab'.repeat(20);
const accounts = 'XYZ_REFERENCE=' + reference + '\nXYZ_ACCOUNT=' + user + '\nIO_ACCOUNT=0x' + 'AB'.repeat(20) + '\n';
const entropy = { address: user, privateKey: '0x' + '2'.repeat(64) };
const xyz = { address: user, privateKey: '0x' + '3'.repeat(64) };
const valid = { version: 1, entropy };
const keyFile = JSON.stringify(valid) + '\n';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'lab-import-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const rootUid = process.getuid?.() ?? 0, dexUid = rootUid || 61331;
  const accountFile = join(root, 'lab', 'accounts.env'), keysFile = join(root, 'dex', 'live-keys.json');
  for (const path of [accountFile, keysFile]) mkdirSync(dirname(path), { mode: 0o700 });
  writeFileSync(accountFile, accounts, { mode: 0o600 });
  writeFileSync(keysFile, keyFile, { mode: 0o600 });
  if (!windows && rootUid === 0) {
    for (const path of [dirname(keysFile), keysFile]) chownSync(path, dexUid, dexUid);
  }
  const paths = { accountFile, keysFile, rootUid };
  const prepare = (uid = dexUid) => openImport(uid, paths);
  function open(uid = dexUid) {
    const { user, current, readKey } = prepare(uid);
    return { user, current, key: readKey(() => {}) };
  }
  return { ...paths, dexUid, root, prepare, open };
}

function fails(open: () => unknown, message: string) {
  assert.throws(open, error => error instanceof Error && error.message === message && !('cause' in error));
}

test('公开地址预检不打开凭据。占用只在文件身份核实后触发，失败禁止重读', t => {
  const { prepare, keysFile, accountFile } = fixture(t);
  let calls = 0;
  const claim = () => { calls++; };
  renameSync(keysFile, keysFile + '.off');
  const missing = prepare();
  assert.equal(missing.user, user);
  assert.equal(missing.current(), true);
  assert.equal('key' in missing, false);
  fails(() => missing.readKey(claim), 'IMPORT_KEYS');
  renameSync(keysFile + '.off', keysFile);
  fails(() => missing.readKey(claim), 'IMPORT_CHANGED');
  const before = prepare();
  utimesSync(accountFile, 10, 10);
  fails(() => before.readKey(claim), 'IMPORT_CHANGED');
  assert.equal(calls, 0);
  const rejected = prepare();
  fails(() => rejected.readKey(() => { throw Error('dynamic message'); }), 'IMPORT_GUARD');
  fails(() => rejected.readKey(claim), 'IMPORT_CHANGED');
  assert.equal(calls, 0);
  const changed = prepare();
  fails(() => changed.readKey(() => utimesSync(keysFile, 20, 20)), 'IMPORT_CHANGED');
  const access = prepare();
  assert.equal(access.readKey(claim), entropy.privateKey);
  fails(() => access.readKey(claim), 'IMPORT_CHANGED');
  writeFileSync(keysFile, '{invalid');
  const corrupt = prepare();
  fails(() => corrupt.readKey(claim), 'IMPORT_KEYS');
  fails(() => corrupt.readKey(claim), 'IMPORT_CHANGED');
  assert.equal(calls, 2);
});

test('未单配 XYZ 时复用主账户，同址另配时也只取 Entropy API 钱包', t => {
  const { open, keysFile } = fixture(t);
  const first = open();
  assert.equal(first.current(), true);
  assert.equal(first.user, user);
  assert.equal(first.key, entropy.privateKey);
  writeFileSync(keysFile, JSON.stringify({
    ...valid, xyz, entropy_scalp: { ...xyz, address: reference, master: user },
    lighter: { accountIndex: 1, apiKeyIndex: 5, privateKey: '4'.repeat(80) },
  }, null, 2));
  assert.equal(first.current(), false);
  const second = open();
  assert.deepEqual(Object.keys(second).sort(), ['current', 'key', 'user']);
  assert.equal(second.key, entropy.privateKey);
  assert.equal(second.current(), true);
});

test('无效服务 UID、仅有参考地址、不同账户、重复或多余字段均拒绝', t => {
  const { open, accountFile } = fixture(t);
  for (const uid of [0, -1, 1.5, 0xffffffff, NaN]) fails(() => open(uid), 'IMPORT_UID');
  for (const value of [
    '', accounts.split('\n')[0], accounts.replace(reference, user), accounts.replace(user, reference),
    accounts + 'XYZ_ACCOUNT=' + user + '\n', accounts + 'OTHER=x\n', accounts + '\0', 'x'.repeat(513),
  ]) {
    writeFileSync(accountFile, value);
    fails(open, 'IMPORT_ACCOUNTS');
  }
});

test('凭据必须是无歧义的 v1 主账户配置，解析失败不含原文', t => {
  const { open, keysFile } = fixture(t);
  for (const value of [
    null, { version: 1, xyz }, { ...valid, version: 2 }, { ...valid, xyy: xyz },
    { ...valid, entropy: { ...entropy, master: reference } }, { ...valid, xyz: { ...xyz, master: reference } },
    { ...valid, entropy: { ...entropy, address: reference } }, { ...valid, xyz: { ...xyz, address: reference } },
    { ...valid, xyz: null }, { ...valid, xyz: { address: user } },
    { ...valid, entropy: { ...entropy, privateKey: '0x' + '0'.repeat(64) } },
  ]) {
    writeFileSync(keysFile, JSON.stringify(value));
    fails(open, 'IMPORT_KEYS');
  }
  for (const text of [
    '', 'INVALID-' + entropy.privateKey, keyFile.replace('{', '{"version":1,'), keyFile + ' '.repeat(8192),
  ]) {
    writeFileSync(keysFile, text);
    fails(open, 'IMPORT_KEYS');
  }
});

test('两份源文件均检测同内容替换、原地更新时间、删除和硬链接', t => {
  const f = fixture(t);
  for (const path of [f.accountFile, f.keysFile]) {
    const old = f.open();
    const copy = path + '.new';
    writeFileSync(copy, path === f.keysFile ? keyFile : accounts, { mode: 0o600 });
    if (!windows && f.rootUid === 0 && path === f.keysFile) chownSync(copy, f.dexUid, f.dexUid);
    assert.equal(old.current(), true);
    renameSync(copy, path);
    assert.equal(old.current(), false);
    const edited = f.open();
    utimesSync(path, 10, 10);
    assert.equal(edited.current(), false);
    const linked = f.open();
    linkSync(path, copy);
    assert.equal(linked.current(), false);
    fails(f.open, path === f.keysFile ? 'IMPORT_KEYS' : 'IMPORT_ACCOUNTS');
    unlinkSync(copy);
    const revoked = f.open();
    renameSync(path, copy);
    assert.equal(revoked.current(), false);
    renameSync(copy, path);
    assert.equal(revoked.current(), false);
  }
});

test('上级目录换成指向同一文件的链接也立即失效，拒绝非普通文件', t => {
  const { open, root, keysFile, accountFile } = fixture(t);
  const read = open();
  const moved = join(root, 'moved');
  renameSync(dirname(keysFile), moved);
  symlinkSync(moved, dirname(keysFile), windows ? 'junction' : 'dir');
  assert.equal(read.current(), false);
  fails(open, 'IMPORT_KEYS');
  unlinkSync(accountFile);
  mkdirSync(accountFile);
  fails(open, 'IMPORT_ACCOUNTS');
});

test('核对所有者、精确文件权限及目录写权限，拒绝文件软链', { skip: windows }, t => {
  const f = fixture(t);
  fails(() => f.open(f.dexUid + 1), 'IMPORT_KEYS');
  for (const path of [f.accountFile, f.keysFile]) {
    const issue = path === f.keysFile ? 'IMPORT_KEYS' : 'IMPORT_ACCOUNTS';
    const before = f.open();
    chmodSync(path, 0o640);
    assert.equal(before.current(), false);
    fails(f.open, issue);
    chmodSync(path, 0o600);
    const secure = f.open();
    chmodSync(dirname(path), 0o720);
    assert.equal(secure.current(), false);
    fails(f.open, issue);
    chmodSync(dirname(path), 0o700);
    renameSync(path, path + '.save');
    symlinkSync(path + '.save', path);
    fails(f.open, issue);
    unlinkSync(path);
    renameSync(path + '.save', path);
  }
});
