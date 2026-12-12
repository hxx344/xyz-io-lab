// 本地临时校验进程。仅使用 root 的 Unix 套接字访问 systemd，不连接交易所或平台服务。
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { closeSync, fsyncSync, lstatSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { publishReceipt, sender } from './receipt.ts';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { check, type LiveResult } from './common.ts';
import { openImport } from './import.ts';
import { safeResult, summary } from './report.ts';
import { addressOf } from './sign.ts';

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

const finished = (s: unknown) => s === 'FLAT' || s === 'NO_FILL' || s === 'PARTIAL_FLAT';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const mark = 'XYZ-IO-NVDA-ONCE\n';

// 此目录由 root 临时单元持有，和联网进程的账本独立。文件只允许排他创建，没有修复或重置入口。
export function importGuard(dir: string) {
  const stat = (name: string) => lstatSync(join(dir, name), { bigint: true });
  const host = stat('.');
  const windows = process.platform === 'win32';
  check(host.isDirectory() && (windows || (host.uid === BigInt(process.getuid!()) &&
    (host.mode & 0o7777n) === 0o700n)), 'IMPORT_GUARD');
  function sameDir() {
    const d = stat('.');
    return d.dev === host.dev && d.ino === host.ino && d.uid === host.uid && d.mode === host.mode;
  }
  function file(name: string) {
    const f = stat(name);
    check(f.isFile() && f.nlink === 1n && f.size > 0n && f.size <= 32000n &&
      (windows || (f.uid === host.uid && (f.mode & 0o7777n) === 0o600n)), 'IMPORT_GUARD');
    return f;
  }
  function read(name: string) {
    file(name);
    return readFileSync(join(dir, name), 'utf8');
  }
  function write(name: string, data: string) {
    check(sameDir() && Buffer.byteLength(data) <= 32000, 'IMPORT_GUARD');
    writeFileSync(join(dir, name), data, { flag: 'wx', mode: 0o600, flush: true });
    if (!windows) {
      const fd = openSync(dir, 'r');
      try { fsyncSync(fd); } finally { closeSync(fd); }
    }
  }
  function previous() {
    if (sameDir() && readdirSync(dir).length === 0) return;
    // 中断、残缺、非普通文件或只有导入记录时，一律保留锁止且不能从“已用”推断已平仓。
    try {
      check(sameDir() && read('imported') === mark, 'IMPORT_GUARD');
      const text = read('outcome');
      check(read('verified') === hash(text), 'IMPORT_GUARD');
      const { status, receipt, consumed } = JSON.parse(text);
      check(finished(status) && consumed === true && (receipt === null ||
        (typeof receipt === 'string' && /^[a-f0-9]{64}$/.test(receipt))), 'IMPORT_GUARD');
      return { status: 'LOCKED', reason: 'ALREADY_FINISHED', previousStatus: status, receipt };
    } catch { return { status: 'ATTENTION', reason: 'IMPORT_STATE_UNVERIFIED' }; }
  }
  let claimed: ReturnType<typeof file> | undefined;
  function claim() {
    check(!claimed && !previous(), 'IMPORT_GUARD');
    write('imported', mark);
    claimed = file('imported');
    check(read('imported') === mark, 'IMPORT_GUARD');
  }
  function current() {
    if (!claimed || !sameDir()) return false;
    const now = file('imported');
    return now.dev === claimed.dev && now.ino === claimed.ino && now.ctimeNs === claimed.ctimeNs &&
      now.mtimeNs === claimed.mtimeNs && now.size === claimed.size;
  }
  function save(text: string, result?: LiveResult) {
    if (!claimed) return;
    check(current(), 'IMPORT_GUARD');
    write('outcome', text);
    if (result?.consumed && finished(result.status) && result.trace.some(m => m.name === 'flat')) {
      write('verified', hash(text));
    }
  }
  return { previous, claim, current, save };
}

// 只在地址预检通过后导入一次。内层先核实公开的代理身份和有效期，再单独请求私钥。
export function control(access: ReturnType<typeof openImport>, guard: ReturnType<typeof importGuard>, stopped: () => void) {
  let pending: string | undefined;
  let granted = false, denied = false, seq = 0;
  function verify() {
    stopped();
    check(access.current() && guard.current(), 'IMPORT_CHANGED');
  }
  function respond(line: string) {
    if (line === 'AGENT') {
      check(!pending && !granted, 'WORKER_PROTOCOL');
      stopped();
      const key = access.readKey(guard.claim);
      let agent: string;
      try { agent = addressOf(key).toLowerCase(); } catch { throw Error('IMPORT_KEYS'); }
      check(agent !== access.user, 'API_WALLET_REQUIRED');
      verify();
      pending = key;
      return JSON.stringify({ agent });
    }
    if (line === 'KEY') {
      check(pending && !granted, 'WORKER_PROTOCOL');
      verify();
      const body = JSON.stringify({ key: pending });
      pending = undefined;
      granted = true;
      return body;
    }
    check(granted && line === 'CHECK ' + (++seq) && seq <= 128, 'WORKER_PROTOCOL');
    if (!denied) {
      try { verify(); } catch { denied = true; }
    }
    return (denied ? 'DENY ' : 'OK ') + seq;
  }
  function done(line: string) {
    const result = safeResult(JSON.parse(line.slice(5)));
    check(line === 'DONE ' + JSON.stringify(result) && result.status !== 'LOCKED' &&
      (!result.consumed || granted) && (!finished(result.status) ||
        (granted && seq > 0 && result.consumed && result.trace.some(m => m.name === 'flat'))), 'WORKER_PROTOCOL');
    return result;
  }
  return { respond, done };
}

const properties = [
  'Type=exec', 'DynamicUser=yes', 'User=xyz-io-live-one', 'StateDirectory=xyz-io-live-one',
  'StateDirectoryMode=0700', 'WorkingDirectory=/var/lib/xyz-io-live-one', 'Restart=no',
  'RuntimeMaxSec=175', 'TimeoutStopSec=4', 'UMask=0077', 'NoNewPrivileges=yes', 'LimitCORE=0',
  'PrivateTmp=yes', 'PrivateDevices=yes', 'ProtectHome=yes', 'ProtectSystem=strict',
  'ProtectProc=invisible', 'ProtectKernelTunables=yes', 'ProtectKernelModules=yes', 'ProtectControlGroups=yes',
  'CapabilityBoundingSet=', 'RestrictNamespaces=yes', 'RestrictSUIDSGID=yes', 'LockPersonality=yes',
  'RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX', 'TasksMax=32', 'MemoryMax=320M',
  'InaccessiblePaths=-/var/lib/trading-platform-dex -/var/lib/trading-platform -/etc/trading-platform ' +
    '-/etc/trading-platform-dex -/run/trading-platform -/run/trading-platform-dex -/var/lib/xyz-io-lab ' +
    '-/opt/xyz-io-lab/accounts.env -/opt/xyz-io-lab/capture.env -/var/lib/xyz-io-once-guard',
];

async function once(dir: string, guard: ReturnType<typeof importGuard>) {
  const uid = Number(execFileSync('/usr/bin/id', ['-u', role], { ...opts, stdio: ['ignore', 'pipe', 'ignore'] }).trim());
  check(Number.isSafeInteger(uid) && uid > 0, 'IMPORT_UID');
  requireStopped(uid);
  const access = openImport(uid);
  const session = control(access, guard, () => requireStopped(uid));
  check(!guard.previous() && access.current(), 'IMPORT_CHANGED');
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
    child.stdin.write(JSON.stringify({ user: access.user }) + '\n');
    for await (const line of replies) {
      check(!result && line.length <= 160000, 'WORKER_PROTOCOL');
      if (line.startsWith('DONE ')) {
        result = session.done(line);
        continue;
      }
      child.stdin.write(session.respond(line) + '\n');
    }
    check(await ended && result, 'WORKER_FAILED');
    return result;
  } finally { replies.close(); child.stdin.end(); await ended; }
}

if (import.meta.main) {
  process.umask(0o077);
  const dir = fileURLToPath(new URL('.', import.meta.url)).replace(/\/$/, '');
  const errors = new Set(['IMPORT_UID','IMPORT_ACCOUNTS','IMPORT_KEYS','IMPORT_CHANGED','OLD_SERVICE_ACTIVE',
    'OLD_SIGNER_PRESENT','API_WALLET_REQUIRED']);
  let guard: ReturnType<typeof importGuard> | undefined;
  let body: object;
  let result: LiveResult | undefined;
  try {
    check(process.getuid?.() === 0 && process.platform === 'linux' && process.argv.length === 2 &&
      /^\/run\/xyz-io-test\.[A-Za-z0-9]{8}$/.test(dir) && process.cwd() === dir, 'HOST_ONLY');
    guard = importGuard('/var/lib/xyz-io-once-guard');
    const previous = guard.previous();
    if (previous) {
      body = previous;
    } else {
      const [recipient, release] = readFileSync(join(dir, 'receiver'), 'utf8').trim().split(' ');
      const seal = sender(recipient, release);
      result = await once(dir, guard);
      let receipt: string | null = null;
      try { receipt = publishReceipt(seal(result)); } catch { /* 本地结果仍然有效，传输失败不得重试交易。 */ }
      body = { ...summary(result), receipt };
    }
  } catch (e) {
    const code = e instanceof Error && errors.has(e.message) ? e.message : null;
    body = code ? { status: 'BLOCKED', reason: code } : { status: 'ATTENTION', reason: 'CHECK_SERVICE_AND_STATE' };
    process.exitCode = 1;
  }
  try {
    const text = JSON.stringify(body) + '\n';
    guard?.save(text, result);
    writeFileSync(join(dir, 'outcome'), text, { mode: 0o600, flag: 'wx', flush: true });
  } catch { process.exitCode = 1; }
}
