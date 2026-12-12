// 本地只读。一次性接收密钥仅存于本进程；不启动服务器服务或发送交易。
import { get } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { receiver } from '../live/receipt.ts';
import { summary } from '../live/report.ts';
import { PORT } from '../src/reference-capture.ts';
import { labHost } from './lab-host.ts';

function fetchReceipt(host: string): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    const req = get({ host, port: PORT, path: '/v1/timing', agent: false, signal: AbortSignal.timeout(5000),
      headers: { 'X-XYZ-Lab': '1' } }, response => {
      if (response.statusCode === 404) { response.resume(); resolve(undefined); return; }
      if (response.statusCode !== 200 || response.headers['content-type'] !== 'application/octet-stream') {
        response.destroy(); reject(Error('RECEIPT_UNAVAILABLE')); return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      response.on('data', (b: Buffer) => {
        total += b.length;
        if (total > 128 * 1024) { response.destroy(Error('OVERSIZE')); return; }
        chunks.push(b);
      });
      response.on('aborted', reject);
      response.on('error', reject);
      response.on('end', () => response.complete ? resolve(Buffer.concat(chunks)) : reject(Error('INCOMPLETE')));
    });
    req.on('error', reject);
  });
}

async function receive(hash: string) {
  const host = labHost(), local = receiver(hash);
  const dir = join(homedir(), '.cache', 'xyz-io-lab', 'timing');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const root = lstatSync(dir, { bigint: true });
  if (!root.isDirectory()) throw Error('CACHE_INVALID');
  console.log(JSON.stringify({ receivePublic: local.address, hash }));
  const end = performance.now() + 24 * 3_600_000;
  for (let i = 0; performance.now() < end; i++) {
    const box = await fetchReceipt(host).catch(() => undefined);
    if (box) {
      const message = local.read(box);
      if (message) {
        const current = lstatSync(dir, { bigint: true });
        if (!current.isDirectory() || current.ino !== root.ino || current.dev !== root.dev) throw Error('CACHE_CHANGED');
        const name = 'one-' + message.digest + '.json';
        const out = summary(message.result);
        writeFileSync(join(dir, name), JSON.stringify({ ...message, summary: out }) + '\n',
          { flag: 'wx', mode: 0o600, flush: true });
        console.log(JSON.stringify({ digest: message.digest, at: message.at, summary: out }));
        return;
      }
    }
    await delay(i < 90 ? 4000 : 20000);
  }
  throw Error('END');
}

if (import.meta.main) receive(process.argv[2]).catch(() => {
  console.error('未核实测时结果。请核对原机终端和单次账本，不能据此推断没有成交。');
  process.exitCode = 1;
});
