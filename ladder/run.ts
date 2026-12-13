import { execFile, execFileSync } from 'node:child_process';
import { existsSync, lstatSync } from 'node:fs';
import { createServer } from 'node:http';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { account, check, Trace, type Group } from '../live/common.ts';
import { client } from '../live/network.ts';
import { agentExpiry } from '../live/venue.ts';
import { startStream } from '../src/reference-stream.ts';
import type { LiveBookTick } from '../src/reference-types.ts';
import { engine } from './engine.ts';
import { createSignerSupervisor } from './signer.ts';
import { digest, journal } from './store.ts';

const signer = fileURLToPath(new URL('./signer.ts', import.meta.url));
const syncOpts = { encoding: 'utf8' as const, timeout: 1500, maxBuffer: 8192, stdio: ['ignore', 'pipe', 'ignore'] as ('ignore' | 'pipe')[] };

function execAsync(file: string, args: string[], timeout: number, signal?: AbortSignal): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(Error('ABORTED')); return; }
    execFile(file, args, { encoding: 'utf8', timeout, maxBuffer: 8192, signal }, (err, stdout) => {
      if (!err) { resolve({ code: 0, stdout }); return; }
      const code = (err as NodeJS.ErrnoException & { code?: number | string }).code;
      if (typeof code === 'number') { resolve({ code, stdout: stdout ?? '' }); return; }
      reject(err);
    });
  });
}

// 非阻塞异步校验旧 DEX 写入服务与进程已完全停止，避免 systemctl/pgrep 同步阻塞热路径事件循环。
async function guard(signal?: AbortSignal) {
  const fields = ['LoadState=loaded', 'ActiveState=inactive', 'SubState=dead', 'MainPID=0', 'ControlPID=0', 'User=trading-platform-dex'];
  const [sys, other] = await Promise.all([
    execAsync('/usr/bin/systemctl', ['show', 'trading-platform-dex.service', '--all',
      '--property=LoadState,ActiveState,SubState,MainPID,ControlPID,User'], 1500, signal),
    execAsync('/usr/bin/pgrep', ['-u', 'trading-platform-dex'], 1000, signal),
  ]);
  const lines = sys.stdout.trim().split('\n');
  check(sys.code === 0 && lines.length === fields.length && fields.every(f => lines.includes(f)) && other.code === 1, 'OLD_WRITER');
}

export function statusServer(view: () => object) {
  const srv = createServer({ requestTimeout: 3000, headersTimeout: 3000, maxHeaderSize: 4096 }, (req, res) => {
    if (req.method !== 'GET' || req.url !== '/v1/ladder' || req.socket.remoteAddress !== '127.0.0.1' ||
      req.headers.host !== '127.0.0.1:18745' || req.headers.origin !== undefined || req.headers['x-xyz-lab'] !== '1') {
      res.writeHead(403).end(); return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/json', 'Cache-Control': 'no-store',
      'X-Worker-Pid': String(process.pid),
    }).end(JSON.stringify(view()));
  });
  srv.maxConnections = 4;
  srv.maxRequestsPerSocket = 1;
  srv.setTimeout(4000);
  return srv;
}

async function run() {
  check(process.platform === 'linux' && process.getuid?.() !== 0, 'NEED_ISOLATION');
  const user = account(process.env.XYZ_ACCOUNT);
  check(user === account(process.env.IO_ACCOUNT) && user !== account(process.env.XYZ_REFERENCE), 'ACCOUNT_BINDING');
  const agent = account(execFileSync(process.execPath, [signer, '--address'], syncOpts).trim());
  const store = journal(process.env.STATE_DIRECTORY!, digest(user + '/' + agent));
  if (process.argv[2] === '--enroll') {
    if (existsSync(process.env.STATE_DIRECTORY + '/state.json')) store.read();
    else store.init();
    return;
  }
  check(process.argv[2] === '--nvda-12x3' && process.env.STATE_DIRECTORY === '/var/lib/xyz-io-ladder', 'EXPLICIT_MODE');
  const state = store.read();
  const net = client(new Trace());
  const stopController = new AbortController();
  let stopping = false;
  const signerSupervisor = await createSignerSupervisor(signer, agent, {
    onFatal: () => {
      if (stopping) return;
      console.error('独立签名子进程重建失败，退出以交由 systemd 重启');
      process.exit(1);
    },
  });

  const upgradingUrl = new URL('../.upgrading', import.meta.url);
  const checkPaused = () => !!lstatSync(upgradingUrl, { throwIfNoEntry: false }) ||
    !!lstatSync('/etc/xyz-io-ladder/paused', { throwIfNoEntry: false });
  let pausedCache = checkPaused();
  const pauseTimer = setInterval(() => { pausedCache = checkPaused(); }, 250);
  pauseTimer.unref();

  let streamEpoch = {};
  const tickEpochs = new WeakMap<LiveBookTick, object>();

  let approval: 'ready' | 'checking' | 'authorization' | 'blocked' | 'network' = 'checking';
  const app = engine(state, {
    user,
    symbol: 'NVDA',
    guard: () => guard(stopController.signal),
    save: store.save,
    appendWal: store.appendWal,
    syncWalAsync: store.syncWalAsync,
    preopenWal: store.preopenWal,
    background: true,
    pause: () => pausedCache,
    valid: tick => tickEpochs.get(tick) === streamEpoch,
    venue: { ...net, feed: { ready: () => false, book: () => undefined, pushes: [], polluted: () => false } },
    verify: async () => {
      try {
        await guard(stopController.signal);
        const until = await agentExpiry(net.info, user, agent, Date.now);
        approval = 'ready';
        return until;
      } catch (err) {
        const code = err instanceof Error ? err.message : '';
        approval = code === 'AGENT_OWNER_MISMATCH' || code === 'AGENT_NOT_LISTED' ? 'authorization'
          : code === 'INFO_UNAVAILABLE' ? 'network' : 'blocked';
        throw err;
      }
    },
    sign: (group: Group) => signerSupervisor.sign(group),
    onFatal: () => {
      if (stopping) return;
      console.error('独立执行器遭遇致命持久化或签名异常，保留原有账本并退出');
      process.exit(1);
    },
  });

  const server = statusServer(() => {
    pausedCache = checkPaused();
    const result = app.view();
    return approval === 'ready' ? result : {
      ...result,
      state: approval === 'authorization' || approval === 'checking' ? 'waiting' : 'attention',
      reason: approval,
    };
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(18745, '127.0.0.1', resolve));

  let queuedTick: LiveBookTick | null = null;
  let draining = false;
  let activeStep: Promise<void> | null = null;
  function drain() {
    if (draining || stopping || !queuedTick) return;
    draining = true;
    const next = queuedTick;
    queuedTick = null;
    const job = app.step(next).catch(() => {
      if (stopping) return;
      console.error('独立执行器中止，保留原有账本');
      process.exit(1);
    }).finally(() => {
      draining = false;
      if (activeStep === job) activeStep = null;
      if (queuedTick && !stopping) drain();
    });
    activeStep = job;
  }
  const onEvent = (event: Record<string, unknown>) => {
    if (stopping) return;
    if (event.kind === 'connect' || event.kind === 'disconnect' || (event.kind === 'gap' && !event.symbol)) {
      streamEpoch = {};
      app.onGap(false);
    } else if (event.kind === 'gap' && event.symbol === 'xyz:NVDA|entropy:NVDA') {
      streamEpoch = {};
      app.onGap(event.reason === 'l2_conflict');
    }
  };
  const onBook = (tick: LiveBookTick) => {
    if (stopping || tick.symbol !== 'NVDA') return;
    tickEpochs.set(tick, streamEpoch);
    queuedTick = tick;
    drain();
  };

  const close = startStream(null, onEvent, () => { if (!stopping) process.exit(1); }, undefined, true, { symbols: ['NVDA'], onBook });
  const beginStop = () => {
    if (stopping) return;
    stopping = true;
    queuedTick = null;
    clearInterval(pauseTimer);
    app.stop();
    stopController.abort();
    close();
    signerSupervisor.close();
    if (!draining) net.abortReads();
    if (server.listening) server.close();
    server.closeIdleConnections?.();
  };
  process.once('SIGTERM', beginStop);
  process.once('SIGINT', beginStop);
  while (!stopping) {
    pausedCache = checkPaused();
    if (signerSupervisor.fatal()) throw Error('SIGNER_FATAL');
    await app.housekeep();
    if (stopping) break;
    const view = app.view();
    try {
      await pause(
        String(approval) !== 'ready' ? 20000 : view.reason === 'blocked' ? 10000 : view.reason === 'unknown' ? 2000 : 1000,
        undefined,
        { signal: stopController.signal },
      );
    } catch {
      if (stopping) break;
    }
  }
  beginStop();
  if (activeStep) {
    let stepTimer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        activeStep,
        new Promise<void>(r => { stepTimer = setTimeout(r, 4000); }),
      ]);
    } finally {
      clearTimeout(stepTimer);
    }
  }
  net.close();
  await store.flush().catch(() => {});
  store.close();
  await signerSupervisor.waitClosed();
  if (server.listening) server.close();
  server.closeAllConnections?.();
  // 兜底防止远端 WS 半开关闭握手拖住进程退出；正常清理完毕后所有句柄释放会提前自然退出。
  const forceExit = setTimeout(() => process.exit(0), 1000);
  forceExit.unref();
}
if (import.meta.main) run().catch(() => { console.error('独立执行器中止，保留原有账本'); process.exit(1); });
