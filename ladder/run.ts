import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync } from 'node:fs';
import { createServer } from 'node:http';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { account, check, Trace, type Group } from '../live/common.ts';
import { client } from '../live/network.ts';
import { agentExpiry } from '../live/venue.ts';
import { rollingBands } from '../src/reference-replay.ts';
import { startStream } from '../src/reference-stream.ts';
import { digest, journal } from './store.ts';
import { engine } from './engine.ts';

const signer = fileURLToPath(new URL('./signer.ts', import.meta.url));
const opts = { encoding: 'utf8', timeout: 1500, maxBuffer: 8192, stdio: ['pipe','pipe','ignore'] } as const;
function guard() {
  const fields = ['LoadState=loaded','ActiveState=inactive','SubState=dead','MainPID=0','ControlPID=0','User=trading-platform-dex'];
  const text = execFileSync('/usr/bin/systemctl', ['show','trading-platform-dex.service','--all',
    '--property=LoadState,ActiveState,SubState,MainPID,ControlPID,User'], { ...opts, stdio: ['ignore','pipe','ignore'] });
  const lines = text.trim().split('\n');
  const other = spawnSync('/usr/bin/pgrep', ['-u','trading-platform-dex'], { timeout: 1000, stdio: 'ignore' });
  check(lines.length === fields.length && fields.every(f => lines.includes(f)) && other.status === 1 && !other.error, 'OLD_WRITER');
}

export function statusServer(view: () => object) {
  const srv = createServer({ requestTimeout: 3000, headersTimeout: 3000, maxHeaderSize: 4096 }, (req,res) => {
    if (req.method !== 'GET' || req.url !== '/v1/ladder' || req.socket.remoteAddress !== '127.0.0.1' ||
      req.headers.host !== '127.0.0.1:18745' || req.headers.origin !== undefined || req.headers['x-xyz-lab'] !== '1') {
      res.writeHead(403).end(); return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store',
      'X-Worker-Pid': String(process.pid) }).end(JSON.stringify(view()));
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
  const agent = account(execFileSync(process.execPath, [signer,'--address'], { ...opts, stdio: ['ignore','pipe','ignore'] }).trim());
  const store = journal(process.env.STATE_DIRECTORY!, digest(user + '/' + agent));
  if (process.argv[2] === '--enroll') {
    if (existsSync(process.env.STATE_DIRECTORY + '/state.json')) store.read();
    else store.init();
    return;
  }
  check(process.argv[2] === '--nvda-12x3' && process.env.STATE_DIRECTORY === '/var/lib/xyz-io-ladder', 'EXPLICIT_MODE');
  const state = store.read();
  const net = client(new Trace());
  const bands = rollingBands(['NVDA']);
  const row = () => bands.view(Date.now()).pairs[0];
  let approval: 'ready' | 'checking' | 'authorization' | 'blocked' | 'network' = 'checking';
  const app = engine(state, {
    user, guard, save: store.save, valid: bands.valid,
    pause: () => !!lstatSync(new URL('../.upgrading', import.meta.url), { throwIfNoEntry: false }) ||
      !!lstatSync('/etc/xyz-io-ladder/paused', { throwIfNoEntry: false }),
    venue: { ...net, feed: { ready: () => false, book: () => undefined, pushes: [], polluted: () => false } },
    verify: async () => {
      try {
        guard();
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
    sign: (group: Group) => JSON.parse(execFileSync(process.execPath, [signer,'--sign'], { ...opts,
      stdio: ['pipe','pipe','ignore'], input: JSON.stringify({ agent, group }) })),
  });
  const server = statusServer(() => {
    const result = app.view(row());
    return approval === 'ready' ? result : { ...result, state: approval === 'authorization' || approval === 'checking'
      ? 'waiting' : 'attention', reason: approval };
  });
  await new Promise<void>((resolve,reject) => server.once('error',reject).listen(18745,'127.0.0.1',resolve));
  const close = startStream(null, bands.record, () => process.exit(1), undefined, true);
  let stopping = false;
  process.once('SIGTERM', () => { stopping = true; close(); });
  while (!stopping) {
    await app.step(row());
    const view = app.view(row());
    await pause(String(approval) !== 'ready' ? 20000 : view.reason === 'blocked' ? 10000 : view.reason === 'unknown' ? 2000 : 300);
  }
  net.close();
  server.close();
}
if (import.meta.main) run().catch(() => { console.error('独立执行器中止，保留原有账本'); process.exit(1); });
