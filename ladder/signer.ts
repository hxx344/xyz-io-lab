// 生产环境每次只处理一个本地请求，密钥从系统凭据读取，签名不写入磁盘或日志。
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { account, check, type Group } from '../live/common.ts';
import { addressOf, signedOrders } from '../live/sign.ts';
import { parseUnits } from '../live/sizing.ts';

function main() {
  if (process.argv[2] === '--create') {
    check(process.getuid?.() === 0, 'ADMIN_ONLY');
    const key = randomBytes(32).toString('hex');
    writeFileSync('/etc/xyz-io-ladder/agent', key, { flag: 'wx', mode: 0o600, flush: true });
    return process.stdout.write(account(addressOf(key)) + '\n');
  }
  const key = readFileSync(join(process.env.CREDENTIALS_DIRECTORY!, 'agent'), 'utf8');
  const address = account(addressOf(key));
  if (process.argv[2] === '--address') return process.stdout.write(address + '\n');
  check(process.argv[2] === '--sign', 'INVALID_COMMAND');
  const { agent, group: g }: { agent: string; group: Group } = JSON.parse(readFileSync(0, 'utf8'));
  const now = Date.now();
  check(agent === address && g.expiresAfter === g.nonce + 3000 && g.nonce <= now && now - g.nonce < 1000 &&
    (g.kind === 'entry' || g.kind === 'exit') && g.orders.every(o => o.reduceOnly === (g.kind === 'exit') &&
      (o.reduceOnly || parseUnits(o.price)*parseUnits(o.size) <= 12n * 10n**16n)), 'INVALID_BATCH');
  process.stdout.write(JSON.stringify(signedOrders(g.orders, g.nonce, g.expiresAfter, key)));
}
if (import.meta.main) {
  try { main(); } catch { process.exitCode = 1; }
}
