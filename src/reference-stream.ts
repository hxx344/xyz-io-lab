import { monitorEventLoopDelay } from 'node:perf_hooks';
import { book } from './reference-observe.ts';
import type { ReferenceFill, ReferenceSample } from './reference-types.ts';

const SYMBOLS = ['NVDA', 'DRAM', 'SNDK', 'EWY', 'MU', 'SOXL', 'NBIS'];
const COINS = new Set(SYMBOLS.flatMap(s => [`xyz:${s}`, `io:${s}`]));
const TTL_MS = 2_000;
type Row = Record<string, unknown>;
const record = (v: unknown) => v && typeof v === 'object' && !Array.isArray(v) ? v as Row : null;
const id = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const coin = (v: unknown): v is string => typeof v === 'string' && /^(xyz|io):[A-Za-z0-9._-]{1,32}$/.test(v);
const pairKey = (s: string) => `xyz:${s}|entropy:${s}`;
const decimal = (v: unknown) => typeof v === 'string' && /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(v) ? Number(v) : NaN;

function fill(f: Row): ReferenceFill | null {
  const price = decimal(f.px), qty = decimal(f.sz), pos = decimal(f.startPosition);
  const feeUsd = decimal(f.fee), realizedPnlUsd = decimal(f.closedPnl);
  if (!coin(f.coin) || !id(f.oid) || !id(f.tid) || !id(f.time) || !f.time || (f.side !== 'A' && f.side !== 'B')
    || ![price, qty, pos, feeUsd, realizedPnlUsd].every(Number.isFinite) || price <= 0 || qty <= 0
    || (feeUsd !== 0 && f.feeToken !== 'USDC')) return null;
  return { coin: f.coin, at: f.time, oid: f.oid, tid: f.tid, price, qty, pos, side: f.side === 'B' ? 'buy' : 'sell',
    feeUsd, realizedPnlUsd, reduceOnly: null };
}

// book 的价格与数量均为 1e8 倍整数，累加到恰好 1000 美元，最后一档只取所需部分。
function depth(levels: NonNullable<ReturnType<typeof book>>['bids']) {
  let remaining = 1_000n * 100_000_000n ** 2n, qty = 0n;
  for (const { price, size } of levels) {
    if (price * size >= remaining) {
      if (!qty) return Number(price) / 1e8;
      return 1_000 * 1e8 / (Number(qty) + Number(remaining) / Number(price));
    }
    qty += size;
    remaining -= price * size;
  }
  return null;
}

type Leg = { at: number; received: number; bid: number; ask: number; bid1k: number; ask1k: number };
type Gap = { reason: string; aAt: number | null; bAt: number | null; first: number; last: number; count: number };

// 每个桶含右端点，最后一桶无上限。负值单列，提前到达的时间戳不更新盘口水位。
const BUCKETS_MS = [-1, 0, 10, 25, 50, 100, 250, 500, 1_000, 1_999, 4_999, 9_999];
const histogram = () => ({ min: null as number | null, max: null as number | null, bins: Array<number>(BUCKETS_MS.length + 1).fill(0) });
function observe(h: ReturnType<typeof histogram>, ms: number) {
  if (h.min === null || ms < h.min) h.min = ms;
  if (h.max === null || ms > h.max) h.max = ms;
  let i = 0;
  while (i < BUCKETS_MS.length && ms > BUCKETS_MS[i]) i++;
  h.bins[i]++;
}

function diagnostics(publish: (metrics: Row) => void) {
  const loop = monitorEventLoopDelay({ resolution: 20 });
  loop.enable();
  const received = new Map<string, number>();
  function counters() {
    return {
      legs: Object.fromEntries([...COINS].map(key => [key, {
        messages: 0, advances: 0, repeats: 0, reversed: 0, future: 0, invalidTime: 0,
        intervalMs: histogram(), lagMs: histogram(),
      }])),
      pairs: Object.fromEntries(SYMBOLS.map(s => [pairKey(s), { samples: 0, gaps: {} as Record<string, number>, gapRows: {} as Record<string, number> }])),
      gaps: {} as Record<string, number>, gapRows: {} as Record<string, number>, pulseGaps: {} as Record<string, number>,
    };
  }
  let stats = counters(), from = Date.now(), start = performance.now(), cpu = process.cpuUsage();
  const add = (map: Record<string, number>, reason: string) => { map[reason] = (map[reason] ?? 0) + 1; };
  return {
    book(key: string, now: number, at: number | null, prev: number | undefined) {
      const leg = stats.legs[key], last = received.get(key);
      leg.messages++;
      if (last !== undefined) observe(leg.intervalMs, now - last);
      received.set(key, now);
      if (at === null) { leg.invalidTime++; return; }
      observe(leg.lagMs, now - at);
      if (at > now) leg.future++;
      else if (prev === at) leg.repeats++;
      else if (prev !== undefined && prev > at) leg.reversed++;
      else leg.advances++;
    },
    sample(pair: string) { stats.pairs[pair].samples++; },
    gap(s: string, reason: string, field: 'gaps' | 'gapRows', pulse = false) {
      add(stats[field], reason);
      if (s) add(stats.pairs[pairKey(s)][field], reason);
      if (pulse) add(stats.pulseGaps, reason);
    },
    resetIntervals() { received.clear(); },
    snapshot(to: number) {
      const current = process.cpuUsage(), end = performance.now();
      const report = {
        from, to, elapsedMs: end - start, cpuUserUs: current.user - cpu.user, cpuSystemUs: current.system - cpu.system,
        rssBytes: process.memoryUsage.rss(), bucketUpperMs: [...BUCKETS_MS],
        eventLoopMs: { resolution: 20, count: loop.count, p95: loop.count ? loop.percentile(95) / 1e6 : null, max: loop.count ? loop.max / 1e6 : null },
        ...stats,
      };
      from = to; start = end; cpu = current;
      loop.reset();
      stats = counters();
      publish(report);
    },
    close() { loop.disable(); },
  };
}

/** 单连接只读采集。采样、断点、成交均保留本机收到消息的时刻，重连不能复用之前的半幅盘口。 */
export function startStream(reference: string, emit: (row: Row) => void, onStuck?: () => void, onMetrics?: (metrics: Row) => void): () => void {
  if (!/^0x[0-9a-fA-F]{40}$/.test(reference)) throw new Error('公开地址无效');
  const own = (v: unknown) => typeof v === 'string' && v.toLowerCase() === reference.toLowerCase();
  const seen = new Set<string>();
  const lastSample = new Map<string, number>(), lastGap = new Map<string, Gap>(), newest = new Map<string, number>();
  const pending = new Map<string, Leg>(), metrics = onMetrics && diagnostics(onMetrics);
  let latest = Date.now();
  let stopped = false, retryMs = 1_000, active: WebSocket | null = null;
  let pulse: NodeJS.Timeout | undefined, retry: NodeJS.Timeout | undefined;

  function writeGap(s: string, { reason, aAt, bAt, first, last, count }: Gap, now: number) {
    metrics?.gap(s, reason, 'gapRows');
    emit({ kind: 'gap', observedAt: now, symbol: s ? pairKey(s) : null, reason, aAt, bAt,
      ...(count ? { firstObservedAt: first, lastObservedAt: last, occurrences: count } : {}),
      aLagMs: aAt === null ? null : last - aAt, bLagMs: bAt === null ? null : last - bAt,
      skewMs: aAt === null || bAt === null ? null : Math.abs(aAt - bAt) });
  }

  // 首条立即写出，汇总只计后续重复。observedAt 按写出顺序走，不能倒填时间造成假回拨。
  function flush(s: string, now: number, keep = false) {
    const run = lastGap.get(s);
    if (run?.count) {
      writeGap(s, run, now);
      run.count = 0;
    }
    if (!keep) lastGap.delete(s);
  }

  function flushAll(now: number, keep = false) {
    for (const s of lastGap.keys()) flush(s, now, keep);
  }

  function gap(s: string, reason: string, now: number, aAt: number | null = null, bAt: number | null = null, pulse = false) {
    metrics?.gap(s, reason, 'gaps', pulse);
    if (s) {
      pending.delete('xyz:' + s);
      pending.delete('io:' + s);
    } else pending.clear();
    const run = lastGap.get(s);
    const repeated = reason === 'stale' || reason === 'missingLeg';
    if (run?.reason === reason && (repeated ? run.aAt === aAt && run.bAt === bAt : now - run.last < 1_000)) {
      // 同一毫秒且没有任何同标的事件穿插时，已写出的标记覆盖相同窗口。
      if (!repeated && now === run.last) return;
      if (!run.count) run.first = now;
      run.last = now;
      run.aAt = aAt;
      run.bAt = bAt;
      run.count++;
      return;
    }
    if (s) flush(s, now);
    else flushAll(now);
    const next = { reason, aAt, bAt, first: now, last: now, count: 0 };
    lastGap.set(s, next);
    writeGap(s, next, now);
  }

  function clock() {
    const now = Date.now();
    if (now < latest) {
      // 先按回拨前最后见到的时间结清，避免发出倒置的缺口区间。
      flushAll(latest);
      const previous = new Map(pending);
      gap('', 'clock_rollback', now);
      for (const s of SYMBOLS) {
        const a = previous.get('xyz:' + s), b = previous.get('io:' + s);
        if ((a && a.received > now) || (b && b.received > now)) gap(s, 'future', now, a?.at ?? null, b?.at ?? null);
      }
      metrics?.resetIntervals();
    }
    latest = now;
    return now;
  }

  // 在标记和成交之前写出对应标的的缺口，同毫秒也按实际接收顺序失效。
  function beforeAccountEvent(key: string, now: number) {
    flush(key.slice(key.indexOf(':') + 1), now);
    flush('', now);
  }

  function disconnect(reason: string) {
    const ws = active;
    active = null;
    clearInterval(pulse);
    try { ws?.close(); } catch { /* 连接可能尚未建立。 */ }
    const now = clock();
    flushAll(now);
    pending.clear();
    metrics?.resetIntervals();
    emit({ kind: 'disconnect', observedAt: now, reason });
    if (!stopped) {
      if (ws && onStuck) setTimeout(() => {
        if (!stopped && ws.readyState !== WebSocket.CLOSED) onStuck();
      }, 5000).unref();
      retry = setTimeout(connect, retryMs);
      retryMs = Math.min(30_000, retryMs * 2);
    }
  }

  function connect() {
    if (stopped) return;
    let ws: WebSocket;
    try { active = ws = new WebSocket('wss://api.hyperliquid.xyz/ws'); }
    catch { disconnect('connection'); return; }
    const times = new Map<string, number>();
    let started = clock();
    let opened = false, confirmed = false, firstFills = true, lastBook = started, lastPing = started;

    function update(row: Row, now: number) {
      const key = row.coin;
      if (typeof key !== 'string' || !COINS.has(key)) return;
      const symbol = key.slice(key.indexOf(':') + 1), xyz = 'xyz:' + symbol, io = 'io:' + symbol;
      const at = id(row.time) && row.time ? row.time : null;
      const prev = newest.get(key);
      metrics?.book(key, now, at, prev);
      function reject(reason: string) {
        gap(symbol, reason, now, key === xyz ? at : times.get(xyz) ?? null, key === io ? at : times.get(io) ?? null);
      }
      if (!at || at > now) return reject(at ? 'future' : 'timestamp');
      if (prev !== undefined && at < prev) return reject('reversed');
      if (prev === at) {
        if (now - at >= TTL_MS) reject('stale');
        return;
      }
      newest.set(key, at);
      times.set(key, at);
      if (now - at >= TTL_MS) return reject('stale');
      const snapshot = book(row, key);
      if (!snapshot) return reject('invalidBook');
      lastBook = now;
      const bid1k = depth(snapshot.bids), ask1k = depth(snapshot.asks);
      if (!bid1k || !ask1k) return reject('depth');
      flush(symbol, now);
      pending.set(key, { at, received: now, bid: Number(snapshot.bids[0].price) / 1e8, ask: Number(snapshot.asks[0].price) / 1e8, bid1k, ask1k });
      const a = pending.get(xyz), b = pending.get(io);
      if (!a || !b) return;
      // 本地时钟可能在两条消息之间回拨，合帧时重新核对较早收到的一腿。
      if (Math.max(a.at, b.at, a.received, b.received) > now) return reject('future');
      if (now - Math.min(a.at, b.at) >= TTL_MS) return reject('stale');
      if (Math.abs(a.at - b.at) > 1_000) return reject('skew');
      if (now - (lastSample.get(symbol) ?? -Infinity) < 1_000) return;
      lastSample.set(symbol, now);
      pending.delete(xyz);
      pending.delete(io);
      const sample: ReferenceSample = {
        symbol: pairKey(symbol), ratio: 1, t: now, receivedAt: now, decisionAt: now,
        aAt: a.at, aDepthAt: a.at, aIndex: null, aBid0: a.bid, aAsk0: a.ask, aBid1k: a.bid1k, aAsk1k: a.ask1k,
        bAt: b.at, bDepthAt: b.at, bIndex: null, bBid0: b.bid, bAsk0: b.ask, bBid1k: b.bid1k, bAsk1k: b.ask1k,
      };
      flush('', now);
      metrics?.sample(sample.symbol);
      emit({ kind: 'sample', observedAt: now, aReceivedAt: a.received, bReceivedAt: b.received, ...sample });
    }

    ws.onopen = () => {
      if (ws !== active) return;
      opened = true;
      started = lastBook = lastPing = clock();
      const subscriptions = [{ type: 'userFills', user: reference, aggregateByTime: false }, { type: 'orderUpdates', user: reference },
        ...Array.from(COINS, coin => ({ type: 'l2Book', coin }))];
      try { for (const subscription of subscriptions) ws.send(JSON.stringify({ method: 'subscribe', subscription })); }
      catch { disconnect('subscribe'); return; }
      emit({ kind: 'connect', observedAt: lastBook });
    };
    ws.onmessage = event => {
      if (ws !== active || !opened) return;
      const now = clock();
      let msg: Row | null = null;
      try { if (typeof event.data === 'string' && event.data.length <= 4_194_304) msg = record(JSON.parse(event.data)); }
      catch { /* 帧内容不进入日志。 */ }
      if (!msg) { gap('', 'invalidFrame', now); return; }
      const data = record(msg.data);
      if (msg.channel === 'l2Book') {
        if (!data || !coin(data.coin)) { gap('', 'invalidBook', now); return; }
        update(data, now);
      }
      if (msg.channel === 'error') gap('', 'subscription', now);
      if (msg.channel === 'subscriptionResponse') {
        const sub = record(data?.subscription);
        if (sub?.type === 'userFills' && own(sub.user)) confirmed = true;
      }
      if (msg.channel === 'userFills') {
        if (!data || typeof data.user !== 'string') { gap('', 'invalidFill', now); return; }
        if (!own(data.user)) return;
        if (!Array.isArray(data.fills)) { gap('', 'invalidFill', now); return; }
        if (data.isSnapshot !== undefined && typeof data.isSnapshot !== 'boolean') { gap('', 'invalidFill', now); return; }
        confirmed = true;
        const isSnapshot = data.isSnapshot ?? firstFills;
        firstFills = false;
        for (const item of data.fills) {
          const raw = record(item);
          if (!raw || typeof raw.coin !== 'string' || !raw.coin || (raw.user !== undefined && !own(raw.user))) {
            gap('', 'invalidFill', now); continue;
          }
          if (!/^(xyz|io):/.test(raw.coin)) continue;
          const f = fill(raw);
          if (!f) { gap('', 'invalidFill', now); continue; }
          const key = `${f.coin}:${f.at}:${f.tid}`;
          if (seen.has(key)) continue;
          seen.add(key);
          if (seen.size > 20_000) seen.delete(seen.values().next().value!);
          beforeAccountEvent(f.coin, now);
          emit({ kind: 'fill', observedAt: now, isSnapshot, ...f });
        }
      }
      if (msg.channel === 'orderUpdates' && Array.isArray(msg.data)) for (const item of msg.data) {
        const update = record(item), order = record(update?.order);
        if (!update || !order || !coin(order.coin) || !id(order.oid) || !id(update.statusTimestamp)
          || (update.user !== undefined && !own(update.user)) || (order.user !== undefined && !own(order.user))) continue;
        beforeAccountEvent(order.coin, now);
        emit({ kind: 'order', observedAt: now, coin: order.coin, oid: order.oid, at: update.statusTimestamp,
          reduceOnly: typeof order.reduceOnly === 'boolean' ? order.reduceOnly : null });
      }
    };
    ws.onclose = () => { if (active === ws) disconnect('closed'); };
    ws.onerror = () => { if (active === ws) disconnect('error'); };
    pulse = setInterval(() => {
      if (active !== ws) return;
      const now = clock();
      if (now < lastBook || now - lastBook >= 20_000 || (!confirmed && now - started >= 30_000)) return disconnect('timeout');
      if (!opened) return;
      if (confirmed && now - started >= 60_000) retryMs = 1_000;
      if (now - lastPing >= 15_000) {
        try { ws.send('{"method":"ping"}'); } catch { disconnect('ping'); return; }
        lastPing = now;
      }
      if (now - started < TTL_MS) return;
      for (const s of SYMBOLS) {
        const a = times.get('xyz:' + s) ?? null, b = times.get('io:' + s) ?? null;
        if (!a || !b || now - Math.min(a, b) >= TTL_MS) gap(s, !a || !b ? 'missingLeg' : 'stale', now, a, b, true);
      }
    }, 1_000);
  }

  connect();
  const period = setInterval(() => {
    const now = clock();
    flushAll(now, true);
    metrics?.snapshot(now);
  }, 15_000).unref();
  return () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(retry);
    clearInterval(period);
    metrics?.close();
    if (active) disconnect('stop');
  };
}
