import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { stopped } from '../live/broker.ts';
import { receiver, sender } from '../live/receipt.ts';
import { safeResult, summary } from '../live/report.ts';
import { liveFiles, livePackage } from '../tools/live-package.ts';
import { files } from '../tools/lab-update.ts';
import { simulator } from './helpers/live-sim.ts';

test('单次工具和接收器完全分离于自动加载的九个文件', () => {
  const bundle = livePackage();
  assert.equal(files.length, 9);
  for (const f of files) {
    const body = readFileSync('src/' + f, 'utf8');
    assert.doesNotMatch(body, /\.\.\/live\/|signedOrders|privateKey|live-keys\.json|api\.hyperliquid\.xyz\/exchange/);
  }
  for (const name of liveFiles) assert.ok(bundle.script.includes('cat >"$work/' + name + '.ts"'));
  assert.ok(!bundle.script.includes('simulate(') && !bundle.script.includes('clientSecret'));
  assert.throws(() => livePackage(() => 'not the template'));
});

test('只有停用且主进程、控制进程均已退出的旧 DEX 账户服务能交接', () => {
  const rows = ['LoadState=loaded','SubState=dead','ActiveState=inactive','MainPID=0','ControlPID=0','User=trading-platform-dex'];
  const body = rows.join('\n');
  assert.equal(stopped(body), true);
  for (const row of rows) assert.equal(stopped(body.replace(row,'unknown')), false);
  assert.equal(stopped(body + '\nMainPID=1'), false);
});

test('同一接收方与发行包只能采纳一次，错密钥、旧消息、改包、低阶点和篡改均拒绝', async t => {
  const r = await simulator(t).run();
  const digest = 'a'.repeat(64), user = receiver(digest);
  const seal = sender(user.address, digest);
  const box = seal(r);
  assert.throws(() => seal(r));
  assert.equal(receiver(digest).read(box), undefined);
  assert.throws(() => sender(Buffer.alloc(32).toString('base64url'), digest));
  assert.throws(() => sender('x', digest));
  assert.throws(() => user.read(sender(user.address, 'b'.repeat(64))(r)));
  for (const idx of [49, 77, 100, box.length - 1]) {
    const bad = Buffer.from(box);
    bad[idx] ^= 1;
    assert.throws(() => user.read(bad));
  }
  const message = user.read(box)!;
  assert.deepEqual(JSON.parse(JSON.stringify(message.result)), JSON.parse(JSON.stringify(r)));
  assert.throws(() => user.read(box));
  const s = summary(message.result);
  assert.equal(s.ms.batches.length, 2);
  assert.notEqual(s.ms.batches[0].ioFirstFill, null);
  assert.ok(s.ms.batches[0].ioFirstFill! <= s.ms.batches[0].ack!);
  assert.equal(s.ms.batches[0].tcp, null);
  assert.equal(user.read(randomBytes(100)), undefined);
});

test('跨权限输出重建字段、拒绝任意文本，不接受丢失凭据身份后的时间归并', async t => {
  const r = await simulator(t).run();
  const safe = safeResult({...r, signature:'private', source:'private', trace:r.trace.map(m=>({...m,oid:123,key:'private'}))});
  assert.doesNotMatch(JSON.stringify(safe), /private|oid|signature/);
  assert.throws(() => safeResult({...r,reason:'log with private data'}));
  assert.throws(() => safeResult({...r,trace:[{...r.trace[0],name:'key'}]}));
  assert.throws(() => safeResult({...r,feeUsdc:'NaN'}));
  assert.throws(() => safeResult({...r, qty: { raw: 20 }}));
});
