import { strict as assert } from 'node:assert';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { labHost } from '../tools/lab-host.ts';
import { makeTempDir } from './helpers/temp-dir.ts';

test('客户端仅读独立的单地址配置，可显式指定设备，错误不回显地址', t => {
  const path = join(makeTempDir('xyz-host-', t), 'server.txt');
  assert.throws(() => labHost(undefined, path));
  assert.equal(labHost('100.64.0.9', path), '100.64.0.9');
  writeFileSync(path, '100.127.255.10\r\n');
  assert.equal(labHost(undefined, path), '100.127.255.10');
  for (const bad of ['127.0.0.1', '100.128.0.1', '100.63.1.2', '100.72.2.1\n100.72.2.2', 'http://100.64.1.1', 'x'.repeat(35)]) {
    writeFileSync(path, bad);
    assert.throws(() => labHost(undefined, path), (e: Error) => !e.message.includes(bad));
    assert.throws(() => labHost(bad, path));
  }
});
