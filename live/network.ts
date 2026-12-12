import { Agent, request } from 'node:https';
import { setTimeout as pause } from 'node:timers/promises';
import { account, both, check, coin, dexes, list, record, type BookStamp, type Exchange,
  type Fill, type Info, type Trace } from './common.ts';
import type { Book, Dex, Pair } from './sizing.ts';
import { fill, top } from './venue.ts';

export type Push = { data: Fill; stamp: BookStamp };
export type Sample = { data: Book; stamp: BookStamp; http?: boolean };
export type Feed = {
  ready: () => boolean; book: (d: Dex) => Sample | undefined;
  pushes: Push[]; polluted: () => boolean; next?: (ms: number) => Promise<void>;
};
export type Transport = { info: Info; exchange: Exchange; feed: Feed;
  snapshot?: (dex: Dex) => Promise<Sample> };

// 所有 HTTP 请求固定直达主网，同一连接池预热。提交动作不重定向、不重试。
export function client(trace: Trace) {
  const agent = new Agent({ keepAlive: true, maxSockets: 12, maxFreeSockets: 10, scheduling: 'lifo' });
  function post(body: object, seq?: number, received?: (s: BookStamp) => void) {
    const wire = Buffer.from(JSON.stringify(body));
    const writing = seq !== undefined;
    const note = (name: Parameters<Trace['mark']>[0]) => { if (writing) trace.mark(name, seq); };
    return new Promise<unknown>((resolve, reject) => {
      const fail = () => reject(Error(writing ? 'NO_ACK' : 'INFO_UNAVAILABLE'));
      const limit = writing ? 128 * 1024 : 6 * 1024 * 1024;
      const req = request({
        hostname: 'api.hyperliquid.xyz', protocol: 'https:', port: 443, method: 'POST',
        path: writing ? '/exchange' : '/info', agent, signal: AbortSignal.timeout(writing ? 2400 : received ? 850 : 4000),
        headers: { accept: 'application/json', 'content-type': 'application/json', 'content-length': wire.length },
      }, res => {
        note('headers');
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('error', fail);
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > limit) { res.destroy(); fail(); return; }
          chunks.push(chunk);
        });
        res.on('aborted', fail);
        res.on('end', () => {
          if (!res.complete || res.statusCode !== 200 || total > limit) { fail(); return; }
          try {
            const stamp = trace.stamp();
            received?.(stamp);
            const data: unknown = JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
            if (writing) trace.mark('ack', seq, undefined, undefined, stamp);
            resolve(data);
          } catch { fail(); }
        });
      });
      req.once('error', fail);
      if (writing) {
        req.once('socket', socket => {
          note('socket');
          if (req.reusedSocket) note('reused');
          else if (socket.connecting) {
            socket.once('lookup', () => note('lookup'));
            socket.once('connect', () => note('connected'));
            socket.once('secureConnect', () => note('tls'));
          }
        });
        req.once('finish', () => note('flushed'));
      }
      note('dispatch');
      req.end(wire);
    });
  }
  return { info: (body: Record<string, unknown>) => post(body), exchange: (payload: object, seq: number) => post(payload, seq),
    async snapshot(dex: Dex): Promise<Sample> {
      let stamp: BookStamp | undefined;
      const body = await post({ type: 'l2Book', coin: coin(dex) }, undefined, s => { stamp = s; });
      check(stamp, 'MISSING_RECEIPT');
      return { data: top(body, dex, stamp.at), stamp, http: true };
    },
    close: () => agent.destroy() };
}

export function streamState(user: string, trace: Trace) {
  const latest: Partial<Pair<Sample>> = {};
  const pushes: Push[] = [];
  let snapshot = false, failed = false, badFill = false;
  const seen = new Map<string, string>();
  const waits = new Set<() => void>();
  const wake = () => { for (const done of waits) done(); };
  const next = (ms: number) => new Promise<void>(resolve => {
    const done = () => { waits.delete(done); clearTimeout(timer); resolve(); };
    const timer = setTimeout(done, ms);
    waits.add(done);
  });
  const lost = () => {
    if (!failed) trace.mark('streamLost');
    failed = true;
    wake();
  };
  function accept(raw: unknown, stamp: BookStamp) {
    if (failed) return;
    try {
      const msg = record(raw);
      if (msg.channel === 'subscriptionResponse' || msg.channel === 'pong') return;
      const body = record(msg.data);
      if (msg.channel === 'l2Book') {
        const dex = dexes.find(d => body.coin === coin(d));
        check(dex, 'FEED_COIN');
        const data = top(body, dex, stamp.at);
        const prev = latest[dex];
        if (prev && prev.data.time >= data.time) return;
        latest[dex] = { data, stamp };
        wake();
      } else if (msg.channel === 'userFills') {
        check(account(body.user) === user && Array.isArray(body.fills), 'FEED_OWNER');
        // 初始快照没有实时到达时间，绝不能计入本次时延。
        if (body.isSnapshot === true) {
          check(!snapshot, 'FEED_RESET');
          snapshot = true; trace.mark('snapshot', 0, undefined, undefined, stamp); wake(); return;
        }
        check(snapshot && (body.isSnapshot === false || body.isSnapshot === undefined), 'MISSING_SNAPSHOT');
        for (const row of list(body.fills)) {
          const value = record(row);
          if (!dexes.some(d => value.coin === coin(d))) continue;
          const data = fill(value);
          const k = data.coin + '/' + data.oid + '/' + data.tid;
          const json = JSON.stringify(data);
          if (seen.has(k)) {
            check(seen.get(k) === json, 'CONFLICTING_PUSH');
            continue;
          }
          check(pushes.length < 256, 'TOO_MANY_PUSHES');
          seen.set(k, json);
          pushes.push({ data, stamp });
          wake();
        }
      } else throw Error('FEED_UNKNOWN');
    } catch {
      if (raw && typeof raw === 'object' && 'channel' in raw && raw.channel === 'userFills') badFill = true;
      lost();
    }
  }
  const feed: Feed = {
    ready: () => snapshot && !failed && dexes.every(d => latest[d]),
    book: d => failed ? undefined : latest[d], pushes, polluted: () => badFill, next,
  };
  return { feed, accept, lost };
}

export function connect(user: string, trace: Trace) {
  const state = streamState(user, trace);
  const ws = new WebSocket('wss://api.hyperliquid.xyz/ws');
  ws.addEventListener('error', state.lost);
  ws.addEventListener('close', state.lost);
  ws.addEventListener('open', () => {
    trace.mark('streamOpen');
    try {
      const subscriptions = [{ type: 'userFills', user, aggregateByTime: false }, ...dexes.map(d => ({ type: 'l2Book', coin: coin(d) }))];
      for (const subscription of subscriptions) ws.send(JSON.stringify({ method: 'subscribe', subscription }));
    } catch { state.lost(); }
  });
  ws.addEventListener('message', event => {
    const stamp = trace.stamp();
    try {
      check(typeof event.data === 'string' && event.data.length <= 6 * 1024 * 1024, 'FRAME_INVALID');
      state.accept(JSON.parse(event.data), stamp);
    } catch { state.lost(); }
  });
  const ping = setInterval(() => {
    try { if (ws.readyState === WebSocket.OPEN) ws.send('{"method":"ping"}'); } catch { state.lost(); }
  }, 15_000);
  ping.unref();
  return { feed: state.feed, close: () => { clearInterval(ping); ws.close(); } };
}

export async function warmStream(feed: Feed) {
  const until = performance.now() + 23_000;
  while (!feed.ready() && performance.now() < until) await (feed.next?.(Math.max(1, until - performance.now())) ?? pause(40));
  check(feed.ready(), 'NO_LIVE_STREAM');
}

export function sample(feed: Feed) {
  check(feed.ready() && !feed.polluted() && !feed.pushes.length, 'DIRTY_STREAM');
  return both(d => {
    const v = feed.book(d);
    check(v, 'NO_BOOK');
    return v;
  });
}

export async function exitBook(t: Transport, dex: Dex, trace: Trace): Promise<Sample> {
  const latest = t.feed.book(dex), now = Date.now();
  // 读不到新推送时主动补读，保留实际接收和来源时间，不沿用入场的双腿行情门槛。
  if (latest && now - latest.data.time <= 1250 && now - latest.data.at <= 1250 && latest.data.time <= now + 250) return latest;
  if (t.snapshot) return t.snapshot(dex);
  const data = await t.info({ type: 'l2Book', coin: coin(dex) });
  const stamp = trace.stamp();
  return { data: top(data, dex, stamp.at), stamp, http: true };
}

export function books(s: Pair<Sample>): Pair<Book> { return both(d => s[d].data); }

// 用实际新到达的双腿帧触发最后一组账户检查。只等新源时间，不刷新重复帧年龄。
export async function waitPair(feed: Feed, after = 0, timeoutMs = 22_000) {
  const end = performance.now() + timeoutMs;
  for (;;) {
    const pair = sample(feed), at = Date.now();
    const a = pair.xyz.data, b = pair.io.data;
    if (Math.min(a.time, b.time) > after && Math.abs(a.time - b.time) <= 1000 &&
      Math.abs(a.at - b.at) <= 1000 && dexes.every(d => {
        const v = pair[d].data;
        return v.time >= at - 1050 && v.time <= at + 250 && v.at >= at - 1050 && v.at <= at;
      })) return pair;
    check(performance.now() < end, 'NO_FRESH_PAIR');
    await (feed.next?.(Math.max(1, end - performance.now())) ?? pause(25));
  }
}
