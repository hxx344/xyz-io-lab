// 只由本机单次临时服务通过匿名管道拉起。无套接字监听、配置文件或外部输入参数。
import { createInterface } from 'node:readline';
import { realpathSync } from 'node:fs';
import { account, check, codeOf, record, Trace, type LiveResult } from './common.ts';
import { agentExpiry, preflightAvailability, avoidFunding, markets, positions, quiet } from './venue.ts';
import { addressOf } from './sign.ts';
import { execute } from './engine.ts';
import { screenOneX, setupTime } from './onex.ts';
import { books, waitPair, warmStream } from './network.ts';
import { journal } from './ledger.ts';
import { client, connect } from './network.ts';
import { safeResult } from './report.ts';

async function worker() {
  check(process.platform === 'linux' && process.getuid!() > 0 && process.argv.length === 2
    && realpathSync('.') === realpathSync('/var/lib/xyz-io-live-one'), 'HOST_ONLY');
  const lines = createInterface({ input: process.stdin });
  const source = lines[Symbol.asyncIterator]();
  async function read() {
    let timer: NodeJS.Timeout | undefined;
    try {
      const x = await Promise.race([source.next(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error('SOURCE_REVOKED')), 4000);
      })]);
      check(!x.done && x.value.length <= 512, 'SOURCE_REVOKED');
      return x.value;
    } finally { clearTimeout(timer); }
  }
  const auth = record(JSON.parse(await read()));
  const user = account(auth.user);
  const ledger = journal('.');
  check(!ledger.taken() && !ledger.setupTaken(), 'EXISTING_INTENT');
  const trace = new Trace();
  trace.mark('start');
  let id = 0, importStarted = false;
  async function authorize() {
    const request = 'CHECK ' + (++id);
    process.stdout.write(request + '\n');
    check(await read() === 'OK ' + id, 'SOURCE_REVOKED');
  }
  const http = client(trace);
  const socket = connect(user, trace);
  try {
    let result: LiveResult;
    try {
      // 先做公开查询，旧账户或额度不符时没有任何读取 API 私钥的请求。
      avoidFunding(Date.now());
      trace.mark('preflightStart');
      const checkedAt = Date.now();
      const [meta, funds] = await Promise.all([markets(http.info), preflightAvailability(http.info, user),
        quiet(http.info, user, Date.now() - 5000), positions(http.info, user, Date.now, true), warmStream(socket.feed)]);
      const pair = await waitPair(socket.feed);
      avoidFunding(Date.now());
      const oneX = screenOneX({ now: Date.now(), markets: meta, books: books(pair), ...funds });
      setupTime(trace);
      trace.mark('preflightEnd');
      importStarted = true;
      process.stdout.write('AGENT\n');
      const agent = account(record(JSON.parse(await read())).agent);
      const validUntil = await agentExpiry(http.info, user, agent, Date.now);
      process.stdout.write('KEY\n');
      const key = record(JSON.parse(await read())).key;
      check(typeof key === 'string' && /^0x[a-f0-9]{64}$/.test(key) && addressOf(key).toLowerCase() === agent, 'WALLET_FORMAT');
      trace.mark('keyReady');
      // KEY_READY
      await authorize();
      result = await execute({ user, key, ledger, trace, authorize, oneX, prepared: { user, agent, meta, validUntil, checkedAt },
        transport: { ...http, feed: socket.feed } });
    } catch (e) {
      const taken = ledger.taken();
      const stop = importStarted || taken || ledger.setupTaken();
      result = { status: stop ? 'ATTENTION' : 'BLOCKED', reason: codeOf(e), consumed: taken, halt: stop, trace: trace.marks,
        capUsdc: null, qty: null, netUsdc: null, feeUsdc: null, fundingUsdc: null, fillCount: 0, entryFills: 0, exitFills: 0 };
    }
    result = safeResult(result);
    if (result.status !== 'LOCKED') {
      try { ledger.trace(trace); ledger.finish(result); } catch { result.reason = 'REPORT_WRITE_FAILED'; }
    }
    await new Promise<void>(resolve => process.stdout.write('DONE ' + JSON.stringify(result) + '\n', () => resolve()));
  } finally {
    http.close();
    socket.close();
    lines.close();
  }
}

if (import.meta.main) {
  process.umask(0o077);
  process.on('uncaughtException', () => process.exit(1));
  process.on('unhandledRejection', () => process.exit(1));
  worker().then(() => process.exit(0), () => process.exit(1));
}
