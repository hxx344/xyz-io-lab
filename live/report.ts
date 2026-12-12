import { check, decimal, integer, list, markNames, record, type LiveResult, type Mark, type MarkName } from './common.ts';

// 限定跨权限边界的输出字段。外部文本、原始请求和账户/订单标识都没有传递路径。
export function safeResult(raw: unknown): LiveResult {
  const r = record(raw);
  const statuses = ['BLOCKED', 'ATTENTION', 'FLAT', 'NO_FILL', 'LOCKED', 'PARTIAL_FLAT'];
  check(typeof r.status === 'string' && statuses.includes(r.status) && typeof r.reason === 'string'
    && /^[A-Z][A-Z_]{1,50}$/.test(r.reason) && typeof r.consumed === 'boolean' && typeof r.halt === 'boolean', 'RESULT_INVALID');
  const money = (v: unknown) => v === null ? null : decimal(v);
  const events = list(r.trace);
  check(events.length <= 600, 'RESULT_OVERSIZE');
  const trace = events.map((event): Mark => {
    const m = record(event);
    check(markNames.some(n => n === m.name) && (m.dex === 'io' || m.dex === 'xyz' || m.dex === undefined), 'RESULT_FIELD');
    return { name: m.name as MarkName, seq: integer(m.seq), at: integer(m.at), us: integer(m.us),
      dex: m.dex, source: m.source === undefined ? undefined : integer(m.source) };
  });
  return {
    status: r.status as LiveResult['status'], reason: r.reason, consumed: r.consumed, halt: r.halt,
    netUsdc: money(r.netUsdc), feeUsdc: money(r.feeUsdc), fundingUsdc: money(r.fundingUsdc), capUsdc: money(r.capUsdc),
    qty: money(r.qty), fillCount: integer(r.fillCount), entryFills: integer(r.entryFills), exitFills: integer(r.exitFills), trace,
  };
}

export function summary(r: LiveResult) {
  const first = (n: MarkName) => r.trace.find(m => m.name === n);
  const last = (n: MarkName) => r.trace.findLast(m => m.name === n);
  const diff = (a?: Mark, b?: Mark) => a && b && b.us >= a.us ? (b.us - a.us) / 1000 : null;
  const batches = r.trace.filter(m => m.name === 'dispatch').map(start => {
    const seq = start.seq;
    const marks = r.trace.filter(m => m.seq === seq);
    const find = (n: MarkName) => marks.find(m => m.name === n);
    const observed = marks.filter(m => m.name === 'book').at(-1);
    const push = (leg: string) => marks.filter(m => m.name === 'fillPush' && m.dex === leg);
    const duration = (n: MarkName) => diff(start, find(n));
    return { seq, type: find('cancelStart') ? 'cancel' : seq === 1 ? 'entry' : 'reduceOnly',
      sentUtcMs: start.at, reused: !!find('reused'),
      bookToDecision: diff(observed, find('decision')), bookToDispatch: diff(observed, start),
      sign: diff(find('signStart'), find('signed')), persist: diff(find('persistStart'), find('persisted')),
      socket: duration('socket'), dns: duration('lookup'), tcp: duration('connected'), tls: duration('tls'),
      flush: duration('flushed'), headers: duration('headers'), ack: duration('ack'),
      xyzFirstFill: diff(start, push('xyz')[0]), ioFirstFill: diff(start, push('io')[0]),
      xyzLastFill: diff(start, push('xyz').at(-1)), ioLastFill: diff(start, push('io').at(-1)),
      confirmed: diff(start, marks.findLast(m => m.name === 'orderConfirmed')),
      cancelTotal: diff(find('cancelStart'), find('cancelConfirmed')) };
  });
  const { trace: _, ...outcome } = r;
  return { ...outcome, ms: { startupToFlat: diff(first('start'), last('flat')),
    firstDispatchToFlat: diff(first('dispatch'), last('flat')), batches } };
}
