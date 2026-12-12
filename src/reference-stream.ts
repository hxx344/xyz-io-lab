import { monitorEventLoopDelay } from 'node:perf_hooks';
import { inflateRawSync } from 'node:zlib';
import { book, fixed } from './reference-observe.ts';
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

// l2 只有首幅快照和有序增量。删除位置属于上一幅盘口；不能边遍历边 splice。
type DepthBook = NonNullable<ReturnType<typeof book>>;
type Side = DepthBook['bids'];
type L2Frame = { key: string; value: DepthBook; snapshot: boolean };

function changes(old: Side, remove: unknown, updates: unknown, bid: boolean): Side {
  if (!Array.isArray(remove) || !Array.isArray(updates) || remove.length > old.length || updates.length > 20) {
    throw Error('无效盘口变更');
  }
  const deleted = new Set<number>();
  for (const i of remove) {
    if (!id(i) || i >= old.length || deleted.has(i)) throw Error('删除位置无效');
    deleted.add(i);
  }
  const byPrice = new Map(old.flatMap((level, i) => deleted.has(i) ? [] : [[level.price, level] as const]));
  const changed = new Set<bigint>();
  for (const item of updates) {
    const level = record(item);
    const price = fixed(level?.p), size = fixed(level?.s);
    if (price <= 0n || size <= 0n || changed.has(price)) throw Error('增量价量无效');
    changed.add(price);
    byPrice.set(price, { price, size });
  }
  if (!byPrice.size || byPrice.size > 20) throw Error('重建档数异常');
  return [...byPrice.values()].sort((a, b) => a.price === b.price ? 0 : (a.price > b.price) === bid ? -1 : 1);
}

function unpackDiff(data: string) {
  if (!data.length || data.length > 32_768 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(data)) throw Error('压缩帧格式异常');
  const input = Buffer.from(data, 'base64');
  if (input.toString('base64').replace(/=+$/, '') !== data.replace(/=+$/, '')) throw Error('编码受损');
  const bytes = inflateRawSync(input, { maxOutputLength: 64 * 1024 });
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
}

function reconstruct(data: unknown, books: Map<string, DepthBook>): L2Frame {
  const packet = record(data);
  if (!packet || Object.keys(packet).length !== 1) throw Error('增量包装无效');
  if ('s' in packet) {
    const row = record(packet.s), key = row?.coin;
    if (typeof key !== 'string' || !COINS.has(key)) throw Error('快照标的无效');
    const value = book(row, key);
    if (!value) throw Error('快照无效');
    return { key, value, snapshot: true };
  }
  const diff = record(typeof packet.c === 'string' ? unpackDiff(packet.c) : packet.u);
  if (!diff || typeof diff.c !== 'string' || !COINS.has(diff.c) || !id(diff.t) || !diff.t
    || !Array.isArray(diff.l) || diff.l.length !== 2 || !Array.isArray(diff.r) || diff.r.length !== 2) {
    throw Error('增量结构异常');
  }
  const old = books.get(diff.c);
  if (!old) throw Error('增量缺少快照');
  const bids = changes(old.bids, diff.r[0], diff.l[0], true);
  const asks = changes(old.asks, diff.r[1], diff.l[1], false);
  if (bids[0].price >= asks[0].price) throw Error('重建盘口交叉');
  return { key: diff.c, value: { at: diff.t, bids, asks }, snapshot: false };
}

type Observation = { value: DepthBook; mono: number; snapshot: boolean; usable: boolean; paired: boolean };
type Source = 'l2Book' | 'l2';
const tally = () => ({ frames: 0, fresh: 0, usable: 0, intervals: 0, intervalSum: 0, lagSum: 0 });
const comparison = () => ({ exact: 0, best: 0, full: 0, deep: 0, sameDepth: 0, leadUs: 0 });

function compareAtSource(main: Observation, reconstructed: Observation, counts: ReturnType<typeof comparison>) {
  const a = main.value, b = reconstructed.value;
  const equal = (x: Side[number], y: Side[number]) => x.price === y.price && x.size === y.size;
  const same = (x: Side, y: Side) => x.length === y.length && x.every((level, i) => equal(level, y[i]));
  counts.exact++;
  counts.leadUs += Math.round((main.mono - reconstructed.mono) * 1000);
  if (equal(a.bids[0], b.bids[0]) && equal(a.asks[0], b.asks[0])) counts.best++;
  const full = same(a.bids, b.bids) && same(a.asks, b.asks);
  if (full) counts.full++;
  const bid = depth(a.bids), ask = depth(a.asks), nextBid = depth(b.bids), nextAsk = depth(b.asks);
  if (bid && ask && nextBid && nextAsk) {
    counts.deep++;
    if (bid === nextBid && ask === nextAsk) counts.sameDepth++;
  }
  return full;
}

// 只在内存保留同源核验需要的最近几幅。统计跨 15 秒桶累计，进程重启后重新计数。
function comparisonCounters() {
  const legs = Object.fromEntries([...COINS].map(key => [key, {
    l2Book: tally(), l2: tally(), snapshots: 0, checked: comparison(), initial: comparison(),
  }]));
  const pairs = Object.fromEntries(SYMBOLS.map(s => [s, { l2Book: 0, l2: 0 }]));
  const errors = { resets: 0, invalid: 0, order: 0, future: 0, subscription: 0, transport: 0, timeout: 0, mismatch: 0, clock: 0 };
  const totals = { started: Date.now(), sessions: 0, connected: 0, plain: 0, compressed: 0, snapshots: 0 };
  const pending = new Map<string, Observation>(), lastPair = new Map<string, number>();
  const observations = { l2: new Map<string, Observation[]>(), l2Book: new Map<string, Observation[]>() };
  const received = { l2: new Map<string, number>(), l2Book: new Map<string, number>() };
  const distributions = {
    l2: { interval: histogram(), lag: histogram() }, l2Book: { interval: histogram(), lag: histogram() },
  };

  function reset(source: Source) {
    received[source].clear();
    observations.l2.clear();
    observations.l2Book.clear();
    if (source === 'l2') pending.clear();
  }

  function pair(key: string, row: Observation, now: number) {
    const s = key.slice(key.indexOf(':') + 1), xyz = 'xyz:' + s, io = 'io:' + s;
    if (!row.usable) { pending.delete(xyz); pending.delete(io); return; }
    pending.set(key, row);
    const a = pending.get(xyz), b = pending.get(io);
    if (!a || !b) return;
    if (now - Math.min(a.value.at, b.value.at) >= TTL_MS || Math.abs(a.value.at - b.value.at) > 1000) {
      pending.delete(xyz); pending.delete(io);
      return;
    }
    if (now - (lastPair.get(s) ?? -Infinity) < 1000) return;
    pending.delete(xyz); pending.delete(io);
    lastPair.set(s, now);
    a.paired = b.paired = true;
    pairs[s].l2++;
  }

  function observeBook(source: Source, key: string, value: DepthBook, now: number, mono: number, snapshot: boolean) {
    const leg = legs[key], count = leg[source], prior = received[source].get(key);
    received[source].set(key, now);
    count.frames++;
    if (source === 'l2' && snapshot) leg.snapshots++;
    if (prior !== undefined && now >= prior) {
      count.intervals++;
      count.intervalSum += now - prior;
      observe(distributions[source].interval, now - prior);
    }
    const age = now - value.at;
    count.lagSum += age;
    observe(distributions[source].lag, age);
    if (age < TTL_MS) count.fresh++;
    const usable = age < TTL_MS && !!depth(value.bids) && !!depth(value.asks);
    if (usable) count.usable++;
    const row = { value, mono, snapshot, usable, paired: false };
    const other = observations[source === 'l2' ? 'l2Book' : 'l2'].get(key);
    const index = other?.findIndex(x => x.value.at === value.at) ?? -1;
    if (other && index >= 0) {
      const match = other.splice(index, 1)[0];
      const [main, candidate] = source === 'l2' ? [match, row] : [row, match];
      if (!compareAtSource(main, candidate, candidate.snapshot ? leg.initial : leg.checked)) {
        // 若旧流后到，撤销已确认错误那一帧的可用量及所在候选对。随即清空整条增量连接。
        if (candidate.usable) leg.l2.usable--;
        if (candidate.paired) pairs[key.slice(key.indexOf(':') + 1)].l2--;
        return false;
      }
    } else {
      const list = observations[source].get(key) ?? [];
      list.push(row);
      if (list.length > 16) list.shift();
      observations[source].set(key, list);
    }
    if (source === 'l2') pair(key, row, now);
    return true;
  }
  // 对照也要作废采样限频留下的半边。等下一批到齐再清理会误丢新批次的第一腿。
  function expire(books: Map<string, DepthBook>, now: number) {
    for (const s of SYMBOLS) {
      const a = books.get('xyz:' + s), b = books.get('io:' + s);
      if (!a || !b || now - Math.min(a.at, b.at) >= TTL_MS) {
        pending.delete('xyz:' + s);
        pending.delete('io:' + s);
      }
    }
  }
  return { reset, observeBook, expire, errors, totals, pairs,
    view: () => structuredClone({ ...totals, errors, pairs, legs, distributions }) };
}

// 增量订阅使用另一条只读连接。没有可请求补帧的序号，损坏后整条连接重取基线。
function startComparison() {
  const stats = comparisonCounters(), books = new Map<string, DepthBook>();
  const { errors, totals } = stats;
  let active: WebSocket | undefined, retry: NodeJS.Timeout | undefined, stopped = false;
  let wait = 3000, started = 0, last = 0, ping = 0;
  let wall = Date.now(), expiry: NodeJS.Timeout | undefined;
  function invalidate(reason: keyof typeof errors) {
    const ws = active;
    active = undefined;
    books.clear();
    stats.reset('l2');
    clearInterval(expiry);
    totals.connected = 0;
    try { ws?.close(); } catch { /* 对照连接失效，忽略迟到回调 */ }
    if (stopped || retry) return;
    errors[reason]++;
    errors.resets++;
    retry = setTimeout(connect, wait);
    wait = Math.min(wait * 2, 60_000);
  }

  function ingest(raw: unknown, now: number, mono: number) {
    if (typeof raw !== 'string' || raw.length > 65_536) throw Error('帧大小异常');
    const msg = record(JSON.parse(raw));
    if (!msg || msg.channel === 'error') return invalidate('subscription');
    if (msg.channel === 'subscriptionResponse' || msg.channel === 'pong') return;
    if (msg.channel !== 'l2') throw Error('不是增量盘口');
    const { key, value, snapshot } = reconstruct(msg.data, books);
    const prev = books.get(key);
    if (value.at > now) return invalidate('future');
    if (prev && value.at <= prev.at) return invalidate('order');
    if (snapshot) totals.snapshots++;
    else if (record(msg.data)?.c !== undefined) totals.compressed++;
    else totals.plain++;
    books.set(key, value);
    last = mono;
    if (books.size === COINS.size && mono - started >= 60_000) wait = 3000;
    if (!stats.observeBook('l2', key, value, now, mono, snapshot)) invalidate('mismatch');
  }

  function connect() {
    retry = undefined;
    if (stopped) return;
    started = last = ping = performance.now();
    wall = Date.now();
    let ws: WebSocket;
    try { active = ws = new WebSocket('wss://api.hyperliquid.xyz/ws'); }
    catch { invalidate('transport'); return; }
    ws.onopen = () => {
      if (ws !== active) return;
      totals.sessions++;
      totals.connected = 1;
      const opened = Date.now();
      expiry = setInterval(() => {
        const now = Date.now();
        if (ws === active && now - opened >= TTL_MS) stats.expire(books, now);
      }, 1000);
      try {
        for (const c of COINS) ws.send(JSON.stringify({ method: 'subscribe', subscription: { type: 'l2', c } }));
      } catch { invalidate('transport'); }
    };
    ws.onmessage = event => {
      if (ws !== active) return;
      const now = Date.now(), mono = performance.now();
      if (now < wall) return invalidate('clock');
      wall = now;
      try { ingest(event.data, now, mono); } catch { invalidate('invalid'); }
    };
    ws.onerror = ws.onclose = () => { if (active === ws) invalidate('transport'); };
  }
  connect();
  const timer = setInterval(() => {
    if (!active) return;
    const now = Date.now(), mono = performance.now();
    if (now < wall) return invalidate('clock');
    wall = now;
    if (mono - last >= 45_000 || (books.size < COINS.size && mono - started >= 30_000)) return invalidate('timeout');
    if (totals.connected && mono - ping >= 15_000) {
      try { active.send('{"method":"ping"}'); ping = mono; } catch { invalidate('transport'); }
    }
  }, 1000);
  return {
    view: stats.view,
    sample(s: string) { stats.pairs[s].l2Book++; },
    reference(key: string, value: DepthBook, now: number, mono: number) {
      if (!stats.observeBook('l2Book', key, value, now, mono, true)) invalidate('mismatch');
    },
    reset(clockRollback = false) {
      stats.reset('l2Book');
      if (clockRollback) invalidate('clock');
    },
    close() {
      stopped = true;
      clearTimeout(retry);
      clearInterval(timer);
      invalidate('transport');
    },
  };
}

/** 主连接只读采集。采样、断点、成交均保留本机收到消息的时刻，重连不能复用之前的半幅盘口。 */
export function startStream(reference: string, emit: (row: Row) => void, onStuck?: () => void, onMetrics?: (metrics: Row) => void, compare = false): () => void {
  if (!/^0x[0-9a-fA-F]{40}$/.test(reference)) throw new Error('公开地址无效');
  const own = (v: unknown) => typeof v === 'string' && v.toLowerCase() === reference.toLowerCase();
  const seen = new Set<string>();
  const lastSample = new Map<string, number>(), lastGap = new Map<string, Gap>(), newest = new Map<string, number>();
  const pending = new Map<string, Leg>();
  let trial: ReturnType<typeof startComparison> | undefined;
  const metrics = onMetrics && diagnostics(row => onMetrics(trial ? { ...row, comparison: trial.view() } : row));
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
      trial?.reset(true);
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
    trial?.reset();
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

    function update(row: Row, now: number, mono: number) {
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
      trial?.reference(key, snapshot, now, mono);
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
      trial?.sample(symbol);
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
      const mono = performance.now(), now = clock();
      let msg: Row | null = null;
      try { if (typeof event.data === 'string' && event.data.length <= 4_194_304) msg = record(JSON.parse(event.data)); }
      catch { /* 帧内容不进入日志。 */ }
      if (!msg) { gap('', 'invalidFrame', now); return; }
      const data = record(msg.data);
      if (msg.channel === 'l2Book') {
        if (!data || !coin(data.coin)) { gap('', 'invalidBook', now); return; }
        update(data, now, mono);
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
  if (compare && metrics) trial = startComparison();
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
    trial?.close();
    metrics?.close();
    if (active) disconnect('stop');
  };
}
