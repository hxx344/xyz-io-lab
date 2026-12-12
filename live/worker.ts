// 只由本机单次临时服务通过匿名管道拉起。无套接字监听、配置文件或外部输入参数。
import { createInterface } from 'node:readline';
import { realpathSync } from 'node:fs';
import { account, check, record, Trace } from './common.ts';
import { execute } from './engine.ts';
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
  const user = account(auth.user), key = auth.key;
  check(typeof key === 'string' && /^0x[a-f0-9]{64}$/.test(key), 'WALLET_FORMAT');
  const ledger = journal('.');
  const trace = new Trace();
  let id = 0;
  async function authorize() {
    const request = 'CHECK ' + (++id);
    process.stdout.write(request + '\n');
    check(await read() === 'OK ' + id, 'SOURCE_REVOKED');
  }
  const http = client(trace);
  const socket = connect(user, trace);
  try {
    const result = safeResult(await execute({ user, key, ledger, trace, authorize, transport: { ...http, feed: socket.feed } }));
    if (result.status !== 'LOCKED') {
      ledger.trace(trace);
      ledger.finish(result);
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
