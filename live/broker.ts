// 本地临时校验进程。仅使用 root 的 Unix 套接字访问 systemd，不连接交易所或平台服务。
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { readFileSync, writeFileSync } from 'node:fs';
import { publishReceipt, sender } from './receipt.ts';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, type LiveResult } from './common.ts';
import { openImport } from './import.ts';
import { safeResult, summary } from './report.ts';

const unit = 'trading-platform-dex.service';
const role = 'trading-platform-dex';
const opts = { encoding: 'utf8', timeout: 1800, stdio: ['ignore', 'pipe', 'ignore'] } as const;
export function stopped(lines: string) {
  const required = ['LoadState=loaded', 'ActiveState=inactive', 'SubState=dead', 'MainPID=0', 'ControlPID=0', 'User=' + role];
  const values = lines.trim().split('\n');
  return values.length === required.length && required.every(field => values.includes(field));
}
function requireStopped(uid: number) {
  const text = execFileSync('/usr/bin/systemctl', ['show', unit, '--all',
    '--property=LoadState,ActiveState,SubState,MainPID,ControlPID,User'], { ...opts, stdio: ['ignore','pipe','ignore'] });
  check(stopped(text), 'OLD_SERVICE_ACTIVE');
  // pgrep 无匹配返回 1，其他退出码均不代表签名者已停。
  const proc = spawnSync('/usr/bin/pgrep', ['-u', String(uid)], { timeout: 1500, stdio: 'ignore' });
  check(proc.status === 1 && !proc.error, 'OLD_SIGNER_PRESENT');
}

const properties = [
  'Type=exec', 'DynamicUser=yes', 'User=xyz-io-live-one', 'StateDirectory=xyz-io-live-one',
  'StateDirectoryMode=0700', 'WorkingDirectory=/var/lib/xyz-io-live-one', 'Restart=no',
  'RuntimeMaxSec=115', 'TimeoutStopSec=4', 'UMask=0077', 'NoNewPrivileges=yes', 'LimitCORE=0',
  'PrivateTmp=yes', 'PrivateDevices=yes', 'ProtectHome=yes', 'ProtectSystem=strict',
  'ProtectProc=invisible', 'ProtectKernelTunables=yes', 'ProtectKernelModules=yes', 'ProtectControlGroups=yes',
  'CapabilityBoundingSet=', 'RestrictNamespaces=yes', 'RestrictSUIDSGID=yes', 'LockPersonality=yes',
  'RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX', 'TasksMax=32', 'MemoryMax=320M',
  'InaccessiblePaths=-/var/lib/trading-platform-dex -/var/lib/trading-platform -/etc/trading-platform ' +
    '-/etc/trading-platform-dex -/run/trading-platform -/run/trading-platform-dex -/var/lib/xyz-io-lab ' +
    '-/opt/xyz-io-lab/accounts.env -/opt/xyz-io-lab/capture.env',
];

async function once(dir: string) {
  check(process.getuid?.() === 0 && process.platform === 'linux' && process.argv.length === 2 &&
    /^\/run\/xyz-io-test\.[A-Za-z0-9]{8}$/.test(dir) && process.cwd() === dir, 'HOST_ONLY');
  const uid = Number(execFileSync('/usr/bin/id', ['-u', role], { ...opts, stdio: ['ignore', 'pipe', 'ignore'] }).trim());
  check(Number.isSafeInteger(uid) && uid > 0, 'IMPORT_UID');
  requireStopped(uid);
  const access = openImport(uid);
  requireStopped(uid);
  check(access.current(), 'IMPORT_CHANGED');
  const child = spawn('/usr/bin/systemd-run', [
    '--quiet', '--pipe', '--collect', '--wait', '--unit=xyz-io-live-one.service',
    ...properties.map(p => '--property=' + p),
    '/usr/bin/env', '-i', 'PATH=/usr/sbin:/usr/bin:/sbin:/bin', process.execPath, join(dir, 'worker.ts'),
  ], { stdio: ['pipe', 'pipe', 'ignore'] });
  const ended = new Promise<boolean>(resolve => {
    child.once('error', () => resolve(false));
    child.once('close', code => resolve(code === 0));
  });
  child.stdin.on('error', () => {});
  const replies = createInterface({ input: child.stdout });
  let result: LiveResult | undefined;
  try {
    // 父子均不持久化凭据。仅从已验身份的文件中提取同一账户所需的两个字段。
    child.stdin.write(JSON.stringify({ user: access.user, key: access.key }) + '\n');
    let seq = 0, denied = false;
    for await (const line of replies) {
      check(!result && line.length <= 160000, 'WORKER_PROTOCOL');
      if (line.startsWith('DONE ')) {
        result = safeResult(JSON.parse(line.slice(5)));
        continue;
      }
      check(line === 'CHECK ' + (++seq) && seq <= 20, 'WORKER_PROTOCOL');
      try { requireStopped(uid); } catch { denied = true; }
      denied ||= !access.current();
      child.stdin.write((denied ? 'DENY ' : 'OK ') + seq + '\n');
    }
    check(await ended && result, 'WORKER_FAILED');
    return result;
  } finally { replies.close(); child.stdin.end(); }
}

if (import.meta.main) {
  process.umask(0o077);
  const dir = fileURLToPath(new URL('.', import.meta.url)).replace(/\/$/, '');
  const errors = new Set(['IMPORT_UID','IMPORT_ACCOUNTS','IMPORT_KEYS','IMPORT_CHANGED','OLD_SERVICE_ACTIVE','OLD_SIGNER_PRESENT']);
  const report = (body: object) => writeFileSync(join(dir, 'outcome'), JSON.stringify(body) + '\n',
    { mode: 0o600, flag: 'wx', flush: true });
  try {
    const [recipient, release] = readFileSync(join(dir, 'receiver'), 'utf8').trim().split(' ');
    const seal = sender(recipient, release);
    const result = await once(dir);
    let receipt: string | null = null;
    if (result.status !== 'LOCKED') {
      try { receipt = publishReceipt(seal(result)); } catch { /* 本地结果仍然有效，传输失败不得重试交易。 */ }
    }
    report({ ...summary(result), receipt });
  } catch (e) {
    const code = e instanceof Error && errors.has(e.message) ? e.message : null;
    report(code ? { status: 'BLOCKED', reason: code } : { status: 'ATTENTION', reason: 'CHECK_SERVICE_AND_STATE' });
    process.exitCode = 1;
  }
}
