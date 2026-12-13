// 生产环境支持单次 --sign 与常驻 --serve 隔离进程，密钥仅从系统凭据读取，签名不写入磁盘或日志。
import { randomBytes } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { account, check, type Group } from '../live/common.ts';
import { addressOf, signedOrders } from '../live/sign.ts';
import { parseUnits } from '../live/sizing.ts';

// 独立签名器硬安全上限：每笔开仓腿名义额 <= 12 USDC（1e8 * 1e8 定点）。
export const MAX_ENTRY_NOTIONAL = 12n * 10n ** 16n;
export const MAX_IPC_BUFFER_BYTES = 64 * 1024;

export function signChecked(key: string, address: string, input: { agent: string; group: Group }, now = Date.now()) {
  const { agent, group: g } = input;
  check(agent === address && g.expiresAfter === g.nonce + 3000 && g.nonce <= now + 50 && now - g.nonce < 1000 &&
    (g.kind === 'entry' || g.kind === 'exit') && g.orders.every(o => o.reduceOnly === (g.kind === 'exit') &&
      (o.reduceOnly || parseUnits(o.price) * parseUnits(o.size) <= MAX_ENTRY_NOTIONAL)), 'INVALID_BATCH');
  return signedOrders(g.orders, g.nonce, g.expiresAfter, key);
}

// 启动时使用一次性临时私钥预热 V8 JIT 与 secp256k1，消除真实订单首次签名的冷启动抖动。
function warmupJit() {
  const dummy = randomBytes(32).toString('hex');
  const orders = [
    { asset: 130001, buy: true, price: '120.01', size: '0.09', reduceOnly: false, cloid: '0x' + '11'.repeat(16) },
    { asset: 120001, buy: false, price: '120.06', size: '0.09', reduceOnly: false, cloid: '0x' + '22'.repeat(16) },
  ];
  const base = 1_800_000_000_000;
  for (let i = 0; i < 20; i++) signedOrders(orders, base + i, base + 3000 + i, dummy);
}

export type SignerClient = {
  sign: (group: Group) => Promise<object>;
  alive: () => boolean;
  pid: () => number | undefined;
  close: () => void;
  closed?: Promise<void>;
};

export function startSignerClient(
  signerPath: string,
  agent: string,
  env: NodeJS.ProcessEnv = process.env,
  onExit?: () => void,
  signal?: AbortSignal,
  onTrack?: (closed: Promise<void>) => void,
): Promise<SignerClient> {
  if (signal?.aborted) return Promise.reject(Error('SIGNER_CLOSED'));
  return new Promise((resolve, reject) => {
    const child: ChildProcess = spawn(process.execPath, [signerPath, '--serve'], {
      stdio: ['pipe', 'pipe', 'ignore'], env, windowsHide: true,
    });
    let ready = false, dead = false, closedByCaller = false, buf = '', nextId = 1;
    let killTimer: NodeJS.Timeout | undefined;
    let resolveClosed!: () => void;
    const closedPromise = new Promise<void>(r => { resolveClosed = r; });
    onTrack?.(closedPromise);
    const pending = new Map<number, { ok: (v: object) => void; fail: (e: Error) => void; timer: NodeJS.Timeout }>();
    const failAll = (code: string, notifyExit = false) => {
      const wasDead = dead;
      dead = true;
      for (const [, p] of pending) { clearTimeout(p.timer); p.fail(Error(code)); }
      pending.clear();
      if (!ready) reject(Error(code));
      else if (notifyExit && !wasDead && !closedByCaller) onExit?.();
    };
    const terminateChild = () => {
      clearTimeout(startTimer);
      try { child.stdin?.end(); } catch {}
      try { child.stdin?.destroy(); } catch {}
      try { child.stdout?.destroy(); } catch {}
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGTERM'); } catch {}
        if (!killTimer) {
          killTimer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) {
              try { child.kill('SIGKILL'); } catch {}
            }
          }, 500);
          killTimer.unref();
        }
      }
    };
    const onAbort = () => {
      closedByCaller = true;
      terminateChild();
      failAll('SIGNER_CLOSED');
    };
    const cleanupProcess = () => {
      clearTimeout(startTimer);
      clearTimeout(killTimer);
      killTimer = undefined;
      signal?.removeEventListener('abort', onAbort);
      resolveClosed();
    };
    const startTimer = setTimeout(() => { terminateChild(); failAll('SIGNER_TIMEOUT'); }, 8000);
    signal?.addEventListener('abort', onAbort, { once: true });
    // 挂接 stdin/stdout 错误监听，避免子进程瞬时退出或关闭管道导致未捕获 EPIPE 崩溃主进程。
    child.stdin!.on('error', () => { clearTimeout(startTimer); failAll('SIGNER_WRITE', true); });
    child.stdout!.on('error', () => {});
    child.once('error', () => { cleanupProcess(); failAll('SIGNER_FAILED', true); });
    child.once('exit', () => { cleanupProcess(); failAll('SIGNER_EXITED', true); });
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => {
      if (buf.length + chunk.length > MAX_IPC_BUFFER_BYTES) {
        terminateChild();
        failAll('SIGNER_PROTOCOL', true);
        return;
      }
      buf += chunk;
      for (;;) {
        const nl = buf.indexOf('\n');
        if (nl < 0) break;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let msg: Record<string, unknown>;
        try { msg = JSON.parse(line); } catch { terminateChild(); failAll('SIGNER_PROTOCOL', true); return; }
        if (!ready) {
          clearTimeout(startTimer);
          if (closedByCaller || signal?.aborted) {
            terminateChild();
            failAll('SIGNER_CLOSED');
            return;
          }
          if (msg.ready === true && msg.agent === agent) {
            ready = true;
            resolve({
              alive: () => !dead && child.exitCode === null && child.signalCode === null,
              pid: () => child.pid,
              closed: closedPromise,
              sign(group: Group) {
                if (dead || child.exitCode !== null || child.signalCode !== null) return Promise.reject(Error('SIGNER_DEAD'));
                const id = nextId++;
                return new Promise<object>((ok, fail) => {
                  const timer = setTimeout(() => { pending.delete(id); fail(Error('SIGN_TIMEOUT')); }, 1500);
                  pending.set(id, { ok, fail, timer });
                  try {
                    child.stdin!.write(JSON.stringify({ id, agent, group }) + '\n');
                  } catch {
                    clearTimeout(timer);
                    pending.delete(id);
                    failAll('SIGNER_WRITE', true);
                    fail(Error('SIGNER_WRITE'));
                  }
                });
              },
              close() {
                closedByCaller = true;
                dead = true;
                signal?.removeEventListener('abort', onAbort);
                for (const [, p] of pending) { clearTimeout(p.timer); p.fail(Error('SIGNER_CLOSED')); }
                pending.clear();
                terminateChild();
              },
            });
          } else {
            terminateChild();
            failAll('SIGNER_AGENT_MISMATCH');
          }
          continue;
        }
        const id = Number(msg.id), req = pending.get(id);
        if (!req) continue;
        pending.delete(id);
        clearTimeout(req.timer);
        if (msg.ok === true && msg.payload && typeof msg.payload === 'object') req.ok(msg.payload as object);
        else req.fail(Error(typeof msg.error === 'string' ? msg.error : 'INVALID_BATCH'));
      }
    });
  });
}

export type SignerSupervisorOptions = {
  env?: NodeJS.ProcessEnv;
  maxRestarts?: number;
  windowMs?: number;
  backoffMs?: readonly number[];
  maxTimeoutsBeforeRespawn?: number;
  onFatal?: () => void;
  onEvent?: (code: string, meta?: Record<string, string | number | boolean>) => void;
  spawnClient?: (onExit: () => void) => Promise<SignerClient>;
};

// 常驻签名子进程守护：子进程意外退出时在有限窗口内自动退避重建并预热 JIT；SIGN_TIMEOUT 时先核验存活避免单次抖动误杀重建；超出上限抛出 SIGNER_FATAL 交由 systemd 重启。
export async function createSignerSupervisor(
  signerPath: string,
  agent: string,
  opts: SignerSupervisorOptions = {},
) {
  const maxRestarts = opts.maxRestarts ?? 3;
  const windowMs = opts.windowMs ?? 60_000;
  const backoffMs = opts.backoffMs ?? [50, 200, 500];
  const maxTimeoutsBeforeRespawn = opts.maxTimeoutsBeforeRespawn ?? 3;
  const closeController = new AbortController();
  const trackedClosed = new Set<Promise<void>>();
  const trackClosed = (p?: Promise<void>) => {
    if (!p) return;
    trackedClosed.add(p);
    void p.finally(() => { trackedClosed.delete(p); });
  };
  const spawnOne = opts.spawnClient ?? ((onExit: () => void) =>
    startSignerClient(signerPath, agent, opts.env ?? process.env, onExit, closeController.signal, trackClosed));

  let closed = false;
  let fatal = false;
  let restartTimes: number[] = [];
  let respawning: Promise<SignerClient> | null = null;
  let restarts = 0;
  let consecutiveTimeouts = 0;

  const handleUnexpectedExit = () => {
    if (closed || fatal || respawning) return;
    opts.onEvent?.('SIGNER_UNEXPECTED_EXIT');
    void respawn().catch(() => {});
  };

  let current: SignerClient = await spawnOne(handleUnexpectedExit);
  trackClosed(current.closed);

  async function respawn(): Promise<SignerClient> {
    if (closed) throw Error('SIGNER_CLOSED');
    if (fatal) throw Error('SIGNER_FATAL');
    if (respawning) return respawning;
    respawning = (async () => {
      const now = Date.now();
      restartTimes = restartTimes.filter(t => now - t <= windowMs);
      if (restartTimes.length >= maxRestarts) {
        fatal = true;
        opts.onEvent?.('SIGNER_FATAL', { restarts, windowCount: restartTimes.length });
        opts.onFatal?.();
        throw Error('SIGNER_FATAL');
      }
      const delay = backoffMs[Math.min(restartTimes.length, backoffMs.length - 1)] ?? 200;
      restartTimes.push(now);
      consecutiveTimeouts = 0;
      opts.onEvent?.('SIGNER_RESPAWN', { attempt: restartTimes.length, delayMs: delay });
      try { current.close(); } catch {}
      if (delay > 0) {
        try { await pause(delay, undefined, { signal: closeController.signal }); }
        catch { throw Error('SIGNER_CLOSED'); }
      }
      if (closed) throw Error('SIGNER_CLOSED');
      let next: SignerClient;
      try {
        next = await spawnOne(handleUnexpectedExit);
      } catch {
        if (closed) throw Error('SIGNER_CLOSED');
        fatal = true;
        opts.onEvent?.('SIGNER_FATAL', { restarts, spawnFailed: true });
        opts.onFatal?.();
        throw Error('SIGNER_FATAL');
      }
      trackClosed(next.closed);
      if (closed) {
        try { next.close(); } catch {}
        throw Error('SIGNER_CLOSED');
      }
      current = next;
      consecutiveTimeouts = 0;
      restarts++;
      return current;
    })();
    try { return await respawning; }
    finally { respawning = null; }
  }

  const recoverable = new Set(['SIGNER_DEAD', 'SIGNER_EXITED', 'SIGNER_WRITE', 'SIGNER_PROTOCOL', 'SIGN_TIMEOUT']);

  return {
    alive: () => !closed && !fatal && current.alive(),
    fatal: () => fatal,
    restarts: () => restarts,
    pid: () => current.pid(),
    async sign(group: Group): Promise<object> {
      if (closed) throw Error('SIGNER_CLOSED');
      if (fatal) throw Error('SIGNER_FATAL');
      if (!current.alive()) await respawn();
      try {
        const payload = await current.sign(group);
        consecutiveTimeouts = 0;
        return payload;
      } catch (err) {
        const code = err instanceof Error ? err.message : '';
        if (!recoverable.has(code)) throw err;
        if (code === 'SIGN_TIMEOUT' && current.alive()) {
          consecutiveTimeouts++;
          if (consecutiveTimeouts < maxTimeoutsBeforeRespawn) {
            opts.onEvent?.('SIGN_TIMEOUT_ALIVE', { consecutive: consecutiveTimeouts, max: maxTimeoutsBeforeRespawn });
            throw Error('STALE_BOOK');
          }
          opts.onEvent?.('SIGN_TIMEOUT_RESPAWN', { consecutive: consecutiveTimeouts });
        } else {
          opts.onEvent?.('SIGNER_RECOVER', { code: /^[A-Z_]{2,40}$/.test(code) ? code : 'SIGNER_ERROR' });
        }
        await respawn();
        // 仅在原订单仍在极短有效窗口内时重试一次签名，否则交由引擎按新盘口重评。
        if (Date.now() - group.nonce >= 800) throw Error('STALE_BOOK');
        try {
          const retried = await current.sign(group);
          consecutiveTimeouts = 0;
          return retried;
        } catch (retryErr) {
          const retryCode = retryErr instanceof Error ? retryErr.message : '';
          if (retryCode === 'SIGN_TIMEOUT') {
            if (current.alive()) {
              consecutiveTimeouts = 1;
              opts.onEvent?.('SIGN_TIMEOUT_ALIVE', { consecutive: consecutiveTimeouts, max: maxTimeoutsBeforeRespawn });
            }
            throw Error('STALE_BOOK');
          }
          throw retryErr;
        }
      }
    },
    close() {
      if (closed) return;
      closed = true;
      closeController.abort();
      try { current.close(); } catch {}
    },
    async waitClosed(): Promise<void> {
      if (respawning) await respawning.catch(() => {});
      if (trackedClosed.size) await Promise.allSettled([...trackedClosed]);
    },
  };
}

function serve(key: string, address: string) {
  warmupJit();
  process.once('SIGTERM', () => process.exit(0));
  process.once('SIGINT', () => process.exit(0));
  process.stdout.on('error', () => process.exit(1));
  process.stdout.write(JSON.stringify({ ready: true, agent: address }) + '\n');
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk: string) => {
    if (buf.length + chunk.length > MAX_IPC_BUFFER_BYTES) process.exit(1);
    buf += chunk;
    for (;;) {
      const nl = buf.indexOf('\n');
      if (nl < 0) break;
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let id = 0;
      try {
        const req = JSON.parse(line) as { id: number; agent: string; group: Group };
        id = Number(req.id);
        const payload = signChecked(key, address, req);
        process.stdout.write(JSON.stringify({ id, ok: true, payload }) + '\n');
      } catch (err) {
        const error = err instanceof Error && /^[A-Z_]{2,40}$/.test(err.message) ? err.message : 'INVALID_BATCH';
        process.stdout.write(JSON.stringify({ id, ok: false, error }) + '\n');
      }
    }
  });
  process.stdin.on('end', () => process.exit(0));
  process.stdin.on('close', () => process.exit(0));
  process.stdin.on('error', () => process.exit(0));
}

function main() {
  if (process.argv[2] === '--create') {
    check(process.getuid?.() === 0, 'ADMIN_ONLY');
    const key = randomBytes(32).toString('hex');
    writeFileSync('/etc/xyz-io-ladder/agent', key, { flag: 'wx', mode: 0o600, flush: true });
    return process.stdout.write(account(addressOf(key)) + '\n');
  }
  const key = readFileSync(join(process.env.CREDENTIALS_DIRECTORY!, 'agent'), 'utf8').trim();
  const address = account(addressOf(key));
  if (process.argv[2] === '--address') return process.stdout.write(address + '\n');
  if (process.argv[2] === '--serve') return serve(key, address);
  check(process.argv[2] === '--sign', 'INVALID_COMMAND');
  const payload = signChecked(key, address, JSON.parse(readFileSync(0, 'utf8')));
  process.stdout.write(JSON.stringify(payload));
}
if (import.meta.main) {
  try { main(); } catch { process.exitCode = 1; }
}
