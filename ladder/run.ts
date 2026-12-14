import { execFile, execFileSync } from 'node:child_process';
import { existsSync, lstatSync } from 'node:fs';
import { createServer } from 'node:http';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { account, check, codeOf, Trace, type Group } from '../live/common.ts';
import { client } from '../live/network.ts';
import { agentExpiry } from '../live/venue.ts';
import { startStream } from '../src/reference-stream.ts';
import { CARRY_ALGO_VERSION, carryV2DynamicLimitBps } from '../src/reference-replay.ts';
import type { LiveBookTick } from '../src/reference-types.ts';
import { cash } from './accounting.ts';
import { engine, LADDER_RUNTIME_VERSION } from './engine.ts';
import { createSignerSupervisor } from './signer.ts';
import {
  clearUncertain, createExecEventLog, CURSOR_RE, diagnoseStore, digest, initial, journal, resetLossEpoch,
  type ExecEventsPage,
} from './store.ts';
import { createLadderEstimator, orderBuyFirst, prepare } from './strategy.ts';

const signer = fileURLToPath(new URL('./signer.ts', import.meta.url));
const syncOpts = { encoding: 'utf8' as const, timeout: 1500, maxBuffer: 8192, stdio: ['ignore', 'pipe', 'ignore'] as ('ignore' | 'pipe')[] };
const AUTH_ERROR_CODES = new Set([
  'AGENT_OWNER_MISMATCH', 'AGENT_NOT_LISTED', 'AGENT_EXPIRING', 'API_WALLET_REQUIRED', 'PRIMARY_ACCOUNT_REQUIRED', 'DUPLICATE_AGENT',
]);

export type ExecResult = { code: number; stdout: string };

export function execAsync(file: string, args: string[], timeout: number, signal?: AbortSignal): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(Error('ABORTED')); return; }
    execFile(file, args, { encoding: 'utf8', timeout, maxBuffer: 8192, signal }, (err, stdout) => {
      if (!err) { resolve({ code: 0, stdout }); return; }
      const e = err as NodeJS.ErrnoException & { code?: number | string; killed?: boolean; signal?: string | null };
      if (e.name === 'AbortError' || signal?.aborted) { reject(Error('ABORTED')); return; }
      if (e.killed || e.code === 'ETIMEDOUT' || e.signal === 'SIGTERM' || e.signal === 'SIGKILL') {
        reject(Error('GUARD_TIMEOUT'));
        return;
      }
      if (typeof e.code === 'number') { resolve({ code: e.code, stdout: stdout ?? '' }); return; }
      reject(Error('GUARD_EXEC_FAILED'));
    });
  });
}

// 允许旧 DEX 单元处于 loaded / not-found / masked，均强制要求无运行中单元且无活跃 trading-platform-dex 进程。
export function isOldDexStopped(sysCode: number, sysStdout: string, pgrepCode: number, getentCode?: number): boolean {
  if (sysCode !== 0) return false;
  const props = new Map<string, string>();
  for (const line of sysStdout.trim().split('\n')) {
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    props.set(line.slice(0, eq), line.slice(eq + 1));
  }
  const loadState = props.get('LoadState');
  if (loadState !== 'loaded' && loadState !== 'not-found' && loadState !== 'masked') return false;
  if (props.get('ActiveState') !== 'inactive' || props.get('SubState') !== 'dead') return false;
  if (props.get('MainPID') !== '0' || props.get('ControlPID') !== '0') return false;
  if (loadState === 'loaded' && props.get('User') !== 'trading-platform-dex') return false;
  if (pgrepCode === 0) return false;
  if (pgrepCode === 1) return true;
  // 部分 procps 在用户不存在时返回 2；仅当 getent passwd 确认用户不存在（code===2）才放行。
  return getentCode === 2;
}

// 非阻塞异步校验旧 DEX 写入服务与进程已完全停止；偶发超时先快速复试 1 次。
export async function guard(signal?: AbortSignal, runCmd: typeof execAsync = execAsync) {
  const runCheck = async () => {
    const [sys, other] = await Promise.all([
      runCmd('/usr/bin/systemctl', ['show', 'trading-platform-dex.service', '--all',
        '--property=LoadState,ActiveState,SubState,MainPID,ControlPID,User'], 1500, signal),
      runCmd('/usr/bin/pgrep', ['-u', 'trading-platform-dex'], 1000, signal),
    ]);
    let getentCode: number | undefined;
    if (other.code !== 0 && other.code !== 1) {
      const ge = await runCmd('/usr/bin/getent', ['passwd', 'trading-platform-dex'], 1000, signal);
      getentCode = ge.code;
    }
    check(isOldDexStopped(sys.code, sys.stdout, other.code, getentCode), 'OLD_WRITER');
  };
  try {
    await runCheck();
  } catch (err) {
    if (codeOf(err) === 'GUARD_TIMEOUT' && !signal?.aborted) {
      await runCheck();
      return;
    }
    throw err;
  }
}

export type ManagedStreamOptions = {
  onEvent: (event: Record<string, unknown>) => void;
  onBook: (tick: LiveBookTick) => void;
  onReset: () => void;
  log?: (line: string) => void;
  signal?: AbortSignal;
  rebuildDelayMs?: number;
  openStream?: typeof startStream;
};

// 当 WS 关闭握手超时（onStuck）时，在进程内隔离旧实例回调并重建 startStream，避免直接退出撞穿 systemd 启动限频。
export function startManagedStream(opts: ManagedStreamOptions): () => void {
  const openStream = opts.openStream ?? startStream;
  const rebuildDelayMs = opts.rebuildDelayMs ?? 500;
  let closed = Boolean(opts.signal?.aborted);
  let streamGen = 0;
  let activeClose: (() => void) | null = null;
  let rebuildTimer: NodeJS.Timeout | undefined;
  let rebuildCount = 0;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    streamGen++;
    if (rebuildTimer) {
      clearTimeout(rebuildTimer);
      rebuildTimer = undefined;
    }
    const prev = activeClose;
    activeClose = null;
    try { prev?.(); } catch {}
  };

  opts.signal?.addEventListener('abort', cleanup, { once: true });

  const launch = () => {
    if (closed || opts.signal?.aborted) return;
    const gen = ++streamGen;
    let stuckHandled = false;
    activeClose = openStream(
      null,
      event => {
        if (closed || gen !== streamGen) return;
        opts.onEvent(event);
      },
      () => {
        if (closed || opts.signal?.aborted || gen !== streamGen || stuckHandled) return;
        stuckHandled = true;
        streamGen++;
        rebuildCount++;
        opts.log?.(`[ladder-stream] STREAM_STUCK_REBUILD count=${rebuildCount}`);
        const staleClose = activeClose;
        activeClose = null;
        try { staleClose?.(); } catch {}
        opts.onReset();
        rebuildTimer = setTimeout(() => {
          rebuildTimer = undefined;
          launch();
        }, rebuildDelayMs);
        rebuildTimer.unref();
      },
      undefined,
      true,
      {
        symbols: ['NVDA'],
        onBook: tick => {
          if (closed || gen !== streamGen) return;
          opts.onBook(tick);
        },
      },
    );
  };

  launch();
  return () => {
    opts.signal?.removeEventListener('abort', cleanup);
    cleanup();
  };
}

export type StatusServerExtra = {
  metrics?: () => object;
  events?: (after: string | null, limit: number) => ExecEventsPage;
};

export function statusServer(view: () => object, extra?: StatusServerExtra) {
  const srv = createServer({ requestTimeout: 3000, headersTimeout: 3000, maxHeaderSize: 4096 }, (req, res) => {
    if (req.method !== 'GET' || req.socket.remoteAddress !== '127.0.0.1' ||
      req.headers.host !== '127.0.0.1:18745' || req.headers.origin !== undefined || req.headers['x-xyz-lab'] !== '1') {
      res.writeHead(403).end(); return;
    }
    const headers = {
      'Content-Type': 'application/json', 'Cache-Control': 'no-store',
      'X-Worker-Pid': String(process.pid),
    };
    if (req.url === '/v1/ladder') {
      res.writeHead(200, headers).end(JSON.stringify(view()));
      return;
    }
    if (req.url === '/v1/metrics' && extra?.metrics) {
      try {
        const body = JSON.stringify(extra.metrics());
        if (Buffer.byteLength(body, 'utf8') > 8192 || body.includes('0x') || body.includes('0X')) {
          res.writeHead(503).end(); return;
        }
        res.writeHead(200, headers).end(body);
      } catch {
        res.writeHead(503).end();
      }
      return;
    }
    if (extra?.events && req.url && (req.url === '/v1/events' || req.url.startsWith('/v1/events?'))) {
      const m = /^\/v1\/events(?:\?([^#]{1,128}))?$/.exec(req.url);
      if (!m) { res.writeHead(400).end(); return; }
      let after: string | null = null;
      let limit = 100;
      let seenAfter = false, seenLimit = false;
      if (m[1] !== undefined) {
        for (const part of m[1].split('&')) {
          const eq = part.indexOf('=');
          if (eq <= 0) { res.writeHead(400).end(); return; }
          const k = part.slice(0, eq), v = part.slice(eq + 1);
          if (k === 'after') {
            if (seenAfter || !CURSOR_RE.test(v)) { res.writeHead(400).end(); return; }
            seenAfter = true;
            after = v;
          } else if (k === 'limit') {
            if (seenLimit || !/^[1-9]\d{0,2}$/.test(v)) { res.writeHead(400).end(); return; }
            const n = Number(v);
            if (n < 1 || n > 200) { res.writeHead(400).end(); return; }
            seenLimit = true;
            limit = n;
          } else {
            res.writeHead(400).end(); return;
          }
        }
      }
      try {
        const body = JSON.stringify(extra.events(after, limit));
        if (Buffer.byteLength(body, 'utf8') > 256 * 1024 || body.includes('0x') || body.includes('0X')) {
          res.writeHead(503).end(); return;
        }
        res.writeHead(200, headers).end(body);
      } catch {
        res.writeHead(503).end();
      }
      return;
    }
    res.writeHead(403).end();
  });
  srv.maxConnections = 12;
  srv.maxRequestsPerSocket = 1;
  srv.setTimeout(4000);
  return srv;
}

async function run() {
  const mode = process.argv[2];
  if (mode === '--self-test') {
    // 离线纯确定性自检：无网络、无凭据、零写盘；覆盖 19 文件静态导入与核心策略/账本不变量。
    const est = createLadderEstimator('NVDA');
    const st = initial(digest('ladder-self-test'));
    check(st.version === 2 && st.stop === null && st.cycle === null, 'SELF_TEST_STORE');
    check(CARRY_ALGO_VERSION === 'carry-v3.5' && LADDER_RUNTIME_VERSION >= 23 && typeof engine === 'function' && typeof prepare === 'function' && typeof createExecEventLog === 'function', 'SELF_TEST_ENGINE');
    const lim = carryV2DynamicLimitBps(4, est.config, false);
    check(Number.isFinite(lim) && lim >= 11 && lim <= 18, 'SELF_TEST_STRATEGY');
    const ordered = orderBuyFirst([{ buy: false }, { buy: true }]);
    check(ordered[0].buy === true && ordered[1].buy === false, 'SELF_TEST_ORDER');
    check(cash(st.total) === 0n, 'SELF_TEST_ACCOUNTING');
    process.stdout.write(JSON.stringify({ ok: true, algoVersion: CARRY_ALGO_VERSION, at: Date.now() }) + '\n');
    return;
  }
  check(process.platform === 'linux' && process.getuid?.() !== 0, 'NEED_ISOLATION');
  const user = account(process.env.XYZ_ACCOUNT);
  check(user === account(process.env.IO_ACCOUNT) && user !== account(process.env.XYZ_REFERENCE), 'ACCOUNT_BINDING');
  const agent = account(execFileSync(process.execPath, [signer, '--address'], syncOpts).trim());
  const identity = digest(user + '/' + agent);
  const lastRunLogs = new Map<string, number>();
  const emitRunLog = (key: string, code: string, extra?: Record<string, string | number | boolean>, throttleMs = 60_000) => {
    const now = Date.now();
    const dedupeKey = `${key}:${code}`;
    const prevAt = lastRunLogs.get(dedupeKey) ?? -Infinity;
    if (throttleMs > 0 && now >= prevAt && now - prevAt < throttleMs) return;
    lastRunLogs.set(dedupeKey, now);
    if (lastRunLogs.size > 128) lastRunLogs.delete(lastRunLogs.keys().next().value!);
    const body = extra ? Object.entries(extra).map(([k, v]) => `${k}=${v}`).join(' ') : '';
    console.error(`[ladder-run] ${code}${body ? ' ' + body : ''}`);
  };

  if (mode === '--diagnose') {
    check(process.env.STATE_DIRECTORY === '/var/lib/xyz-io-ladder', 'EXPLICIT_MODE');
    process.stdout.write(JSON.stringify(diagnoseStore(process.env.STATE_DIRECTORY!, identity)) + '\n');
    return;
  }
  if (mode === '--clear-uncertain') {
    check(process.env.STATE_DIRECTORY === '/var/lib/xyz-io-ladder', 'EXPLICIT_MODE');
    const cleared = clearUncertain(process.env.STATE_DIRECTORY!, identity, line => console.error(line));
    process.stdout.write(JSON.stringify(cleared) + '\n');
    return;
  }
  if (mode === '--reset-loss-epoch') {
    check(process.env.STATE_DIRECTORY === '/var/lib/xyz-io-ladder', 'EXPLICIT_MODE');
    const reset = resetLossEpoch(process.env.STATE_DIRECTORY!, identity, line => console.error(line));
    process.stdout.write(JSON.stringify(reset) + '\n');
    return;
  }

  const store = journal(process.env.STATE_DIRECTORY!, identity, { log: line => console.error(line) });
  if (mode === '--enroll') {
    if (existsSync(process.env.STATE_DIRECTORY + '/state.json')) store.read();
    else store.init();
    return;
  }
  check(mode === '--nvda-12x3' && process.env.STATE_DIRECTORY === '/var/lib/xyz-io-ladder', 'EXPLICIT_MODE');
  const state = store.read();
  const net = client(new Trace());
  const stopController = new AbortController();
  let stopping = false;
  let onSignerLifecycle: ((code: string) => void) | undefined;
  const signerSupervisor = await createSignerSupervisor(signer, agent, {
    onEvent: (code, meta) => {
      emitRunLog('signer:' + code, code, meta, 60_000);
      if (code === 'SIGNER_RESPAWN' || code === 'SIGNER_RECOVER') onSignerLifecycle?.(code);
    },
    onFatal: () => {
      if (stopping) return;
      emitRunLog('signer', 'SIGNER_FATAL', undefined, 0);
      console.error('独立签名子进程重建失败，退出以交由 systemd 重启');
      process.exit(1);
    },
  });

  const upgradingUrl = new URL('../.upgrading', import.meta.url);
  const checkUpgrading = () => !!lstatSync(upgradingUrl, { throwIfNoEntry: false });
  const checkPaused = () => !!lstatSync('/etc/xyz-io-ladder/paused', { throwIfNoEntry: false });
  const checkFlatten = () => !!lstatSync('/etc/xyz-io-ladder/flatten', { throwIfNoEntry: false });
  let upgradingCache = checkUpgrading();
  let pausedCache = checkPaused();
  let flattenCache = checkFlatten();
  const refreshFlags = () => {
    upgradingCache = checkUpgrading();
    pausedCache = checkPaused();
    flattenCache = checkFlatten();
  };
  const pauseTimer = setInterval(refreshFlags, 250);
  pauseTimer.unref();

  const eventLog = createExecEventLog(process.env.STATE_DIRECTORY!, {
    isFrozen: () => checkUpgrading(),
    log: line => console.error(line),
  });

  let streamEpoch = {};
  const tickEpochs = new WeakMap<LiveBookTick, object>();

  let approval: 'ready' | 'checking' | 'authorization' | 'blocked' | 'network' = 'checking';
  let guardTimeouts = 0;
  const app = engine(state, {
    user,
    symbol: 'NVDA',
    version: LADDER_RUNTIME_VERSION,
    guard: () => guard(stopController.signal),
    save: store.save,
    appendWal: store.appendWal,
    syncWalAsync: store.syncWalAsync,
    preopenWal: store.preopenWal,
    walBytes: store.walBytes,
    events: eventLog,
    background: true,
    log: line => console.error(line),
    pause: () => pausedCache,
    upgrading: () => checkUpgrading(),
    flatten: () => flattenCache,
    valid: tick => tickEpochs.get(tick) === streamEpoch,
    hasNewerTick: () => queuedTick !== null,
    venue: { ...net, feed: { ready: () => false, book: () => undefined, pushes: [], polluted: () => false } },
    verify: async () => {
      try {
        await guard(stopController.signal);
        guardTimeouts = 0;
        const until = await agentExpiry(net.info, user, agent, Date.now);
        if (approval !== 'ready') emitRunLog('approval', 'APPROVAL_READY', { from: approval }, 0);
        approval = 'ready';
        return until;
      } catch (err) {
        const code = codeOf(err);
        if (code === 'GUARD_TIMEOUT') guardTimeouts++;
        else guardTimeouts = 0;
        const nextApproval: typeof approval = AUTH_ERROR_CODES.has(code) ? 'authorization'
          : code === 'INFO_UNAVAILABLE' || code === 'POSITION_UNAVAILABLE' || code === 'OLD_POSITION' ? 'network'
          : code === 'GUARD_TIMEOUT' && guardTimeouts < 5 ? 'checking'
          : 'blocked';
        emitRunLog('approval:' + nextApproval, code, { from: approval, to: nextApproval, guardTimeouts }, nextApproval === approval ? 60_000 : 0);
        approval = nextApproval;
        throw err;
      }
    },
    sign: (group: Group) => signerSupervisor.sign(group),
    onFatal: err => {
      if (stopping) return;
      emitRunLog('fatal', codeOf(err), undefined, 0);
      console.error('独立执行器遭遇致命持久化或签名异常，原因 ' + codeOf(err) + '，保留原有账本并退出');
      process.exit(1);
    },
  });
  onSignerLifecycle = code => app.recordLifecycle('signer_respawn', code);

  const server = statusServer(() => {
    refreshFlags();
    const result = app.view();
    if (approval === 'ready') return result;
    if (approval === 'checking' && (result.reason === 'partial' || result.reason === 'loss' || result.reason === 'uncertain')) return result;
    return {
      ...result,
      state: approval === 'authorization' || approval === 'checking' ? 'waiting' : 'attention',
      reason: approval,
    };
  }, {
    metrics: () => {
      refreshFlags();
      return app.metricsView();
    },
    events: (after, limit) => eventLog.readAfter(after, limit),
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
    const job = app.step(next).catch(err => {
      if (stopping) return;
      emitRunLog('step', codeOf(err), undefined, 0);
      console.error('独立执行器中止，原因 ' + codeOf(err) + '，保留原有账本');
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
      if (event.kind === 'disconnect') {
        const why = typeof event.reason === 'string' && /^[A-Za-z0-9_]{1,32}$/.test(event.reason) ? event.reason.toUpperCase() : 'UNKNOWN';
        emitRunLog('ws:disconnect', 'WS_DISCONNECT', { reason: why }, 60_000);
      } else if (event.kind === 'connect') {
        emitRunLog('ws:connect', 'WS_CONNECT', undefined, 60_000);
      }
    } else if (event.kind === 'gap' && event.symbol === 'xyz:NVDA|entropy:NVDA') {
      streamEpoch = {};
      const fullReset = event.reason === 'l2_conflict';
      app.onGap(fullReset);
      if (fullReset) emitRunLog('ws:conflict', 'WS_L2_CONFLICT', undefined, 60_000);
    }
  };
  const onBook = (tick: LiveBookTick) => {
    if (stopping || tick.symbol !== 'NVDA') return;
    tickEpochs.set(tick, streamEpoch);
    queuedTick = tick;
    drain();
  };

  const close = startManagedStream({ onEvent, onBook, onReset: () => { streamEpoch = {}; queuedTick = null; app.onGap(false); }, log: line => console.error(line), signal: stopController.signal });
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
    refreshFlags();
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
  eventLog.close();
  await signerSupervisor.waitClosed();
  if (server.listening) server.close();
  server.closeAllConnections?.();
  // 兜底防止远端 WS 半开关闭握手拖住进程退出；正常清理完毕后所有句柄释放会提前自然退出。
  const forceExit = setTimeout(() => process.exit(0), 1000);
  forceExit.unref();
}
if (import.meta.main) run().catch(err => { console.error('独立执行器中止，原因 ' + codeOf(err) + '，保留原有账本'); process.exit(1); });
