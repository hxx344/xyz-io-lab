// 只读已接收的脱敏结果。无钱包、下单、接收密钥或轮次写入。
import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { safeResult, summary } from '../live/report.ts';
import { PORT, readDocument, type Trial } from '../src/reference-capture.ts';
import { amountText, fixed, timingFills, timingMatch, type TimingRow } from '../src/reference-observe.ts';
import { syncLock } from './lab-archive.ts';
import { labHost } from './lab-host.ts';

const root = join(homedir(), '.cache', 'xyz-io-lab');
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const read = <T>(path: string, max = 16384) => readDocument<T>(path, () => {}, max);
const original = 'nvda-fees-verified.json', report = 'nvda-accounting.json';
type Receipt = { digest: string; release: string; at: number; result: unknown; summary: unknown };
type Legacy = { at: number; schema: number; source: string; fields: string[]; rows: unknown[][]; settledRebateUsdc: unknown };
type Saved = { schema: number; match: string; rows: TimingRow[]; checksum: string };
type Remote = { state: 'available'; at: number; rows: TimingRow[] } |
  { state: 'unavailable' | 'pending' | 'conflict' | 'incomplete' };

function requireMatch(value: unknown): asserts value {
  if (!value) throw Error('测时凭据不一致');
}

export function receiptEvidence(r: Receipt) {
  const v = safeResult(r.result);
  requireMatch(Number.isSafeInteger(r.at) && r.at > 0 && /^[a-f0-9]{64}$/.test(r.digest) && /^[a-f0-9]{64}$/.test(r.release)
    && v.status === 'FLAT' && v.reason === 'VERIFIED' && v.consumed && !v.halt
    && v.fillCount === 4 && v.entryFills === 2 && v.exitFills === 2 && fixed(v.qty) > 0n && fixed(v.fundingUsdc) === 0n);
  const result = summary(v);
  requireMatch(isDeepStrictEqual(JSON.parse(JSON.stringify(result)), r.summary));
  const { batches, entryDispatchToFlat } = result.ms;
  const [entry, exit] = batches;
  requireMatch(batches.length === 2 && entry.type === 'entry' && exit.type === 'reduceOnly' && exit.seq === 2
    && entryDispatchToFlat !== null && entry.bookToDispatch !== null && entry.confirmed !== null
    && entry.xyzLastFill !== null && entry.ioLastFill !== null && exit.confirmed !== null
    && v.trace.filter(m => m.name === 'flat').length === 1 && v.trace.filter(m => m.name === 'fillPush').length === 4);
  const times = (['xyz', 'io'] as const).flatMap(dex => batches.map(({ seq }) => {
    const push = v.trace.find(m => m.name === 'fillPush' && m.seq === seq && m.dex === dex);
    const order = v.trace.find(m => m.name === 'orderConfirmed' && m.seq === seq && m.dex === dex);
    requireMatch(push?.source && order?.source === push.source && push.source <= r.at && push.source >= r.at - 10000
      && Math.floor(push.source / 3600000) === Math.floor(r.at / 3600000));
    return push.source;
  }));
  const fee = fixed(v.feeUsdc), cash = fixed(v.netUsdc), qty = fixed(v.qty);
  const match = timingMatch(r.digest, r.at, { times, qty, fee, gross: cash + fee });
  return { at: r.at, match, cash, fee, qty, times, entryDispatchToFlat, batches,
    delays: { dispatch: entry.bookToDispatch, confirmed: entry.bookToDispatch + entry.confirmed,
      push: entry.bookToDispatch + Math.max(entry.xyzLastFill, entry.ioLastFill) } };
}
type Evidence = ReturnType<typeof receiptEvidence>;

export function reconcileTiming(e: Evidence, input: unknown) {
  const { rows, times, qty, fee, gross, xyz, io } = timingFills(input, e.at);
  requireMatch(isDeepStrictEqual(times, e.times) && qty === e.qty && fee === e.fee && gross - fee === e.cash);
  const tenth = (v: bigint) => amountText(v, 9);
  const rebate = io.positive * 13n;
  const leg = (v: typeof xyz) => {
    const turnover = Number(v.entry.sz) * (Number(v.entry.px) + Number(v.exit.px));
    const rate = (units: bigint) => Number(amountText(units)) * 10_000 / turnover;
    return { grossUsdc: amountText(v.gross), feeUsdc: amountText(v.fee), positiveFeeUsdc: amountText(v.positive),
      cashNetUsdc: amountText(v.gross - v.fee), feeBps: rate(v.fee), positiveFeeBps: rate(v.positive) };
  };
  const legs = { xyz: leg(xyz), io: leg(io) };
  const spread = (x: TimingRow, y: TimingRow) => amountText(fixed(x.px) - fixed(y.px));
  return { rows, legs, qty: amountText(qty), grossUsdc: amountText(gross), feeUsdc: amountText(fee),
    fundingUsdc: '0', cashNetUsdc: amountText(e.cash), expectedSelfUsdc: tenth(io.positive * 8n),
    expectedReferrerUsdc: tenth(io.positive * 5n), expectedRebateUsdc: tenth(rebate),
    expectedNetUsdc: tenth(e.cash * 10n + rebate), settledRebateUsdc: null, settledNetUsdc: null,
    entrySpread: spread(xyz.entry, io.entry), exitSpread: spread(xyz.exit, io.exit),
    breakEvenMovePerUnit: { cash: Number(fee) / Number(qty), expected: Number(fee * 10n - rebate) / Number(qty * 10n) },
    ms: { entryDispatchToFlat: e.entryDispatchToFlat, batches: e.batches },
    calibration: { ...e.delays, xyzFeeBps: legs.xyz.feeBps, ioFeeBps: legs.io.feeBps, ioPositiveBps: legs.io.positiveFeeBps } };
}
export type Calibration = ReturnType<typeof reconcileTiming>['calibration'];

function receipt(dir: string, at: number) {
  const names = readdirSync(dir).filter(n => /^one-[a-f0-9]{64}\.json$/.test(n));
  const candidates = names.flatMap(name => {
    const value = read<Receipt>(join(dir, name), 256 * 1024);
    if (value?.at !== at) return [];
    requireMatch(name === 'one-' + value.digest + '.json');
    return [receiptEvidence(value)];
  });
  requireMatch(candidates.length === 1);
  return candidates[0];
}

// 旧格式仅信任已经独立核实为 USDC 的本机原件。忽略其派生值，始终从四笔重算。
function legacyRows(dir: string, at: number) {
  const old = read<Legacy>(join(dir, original));
  if (!old) return;
  requireMatch(old.schema === 1 && old.at === at && old.source === 'user-verified-server-evidence'
    && isDeepStrictEqual(old.fields, ['coin', 'time', 'side', 'sz', 'px', 'fee', 'closedPnl']) && old.settledRebateUsdc === null);
  return old.rows.map(row => {
    requireMatch(Array.isArray(row) && row.length === 7);
    const [coin, time, side, sz, px, fee, closedPnl] = row;
    return { coin, time, side, sz, px, fee, closedPnl, feeToken: 'USDC' };
  });
}

function fetchRows(host: string, match: string) {
  return new Promise<Remote>((resolve, reject) => {
    const req = get({ host, port: PORT, path: '/v1/timing/fills', agent: false, signal: AbortSignal.timeout(3500),
      headers: { 'X-XYZ-Lab': '1', 'X-XYZ-Match': match } }, res => {
      if (res.statusCode !== 200 || res.headers['content-type'] !== 'application/json') {
        res.destroy(); reject(Error('测时明细不可用')); return;
      }
      let size = 0;
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 4096) res.destroy(Error('测时明细超限'));
        else chunks.push(chunk);
      });
      res.on('error', reject);
      res.on('end', () => {
        try {
          requireMatch(res.complete);
          resolve(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))));
        } catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
  });
}

function store(path: string, value: unknown, check: () => void) {
  check();
  if (isDeepStrictEqual(read(path), JSON.parse(JSON.stringify(value)))) return;
  const part = path + '.' + randomBytes(12).toString('hex') + '.tmp';
  writeFileSync(part, JSON.stringify(value) + '\n', { mode: 0o600, flag: 'wx', flush: true });
  try { check(); renameSync(part, path); }
  catch (error) { check(); unlinkSync(part); throw error; }
}

const states = ['verified','local','pending','incomplete','conflict','unavailable'] as const;
type State = typeof states[number];
type Audit = { schema: 1; state: State; at: number; remote: Remote['state']; accounting: ReturnType<typeof reconcileTiming> | null };

function proof(dir: string, at: number) {
  requireMatch(lstatSync(dir).isDirectory());
  const e = receipt(dir, at);
  const local = legacyRows(dir, at);
  const fallback = local && reconcileTiming(e, local);
  const path = join(dir, 'nvda-fills-' + e.match + '.json');
  const saved = read<Saved>(path);
  if (saved) requireMatch(saved.schema === 1 && saved.match === e.match && hash(saved.rows) === saved.checksum);
  const verified = saved && reconcileTiming(e, saved.rows);
  if (verified && fallback) requireMatch(isDeepStrictEqual(verified.rows, fallback.rows));
  return { e, path, verified, fallback };
}

export async function auditTiming(base: string, fetch: (match: string) => Promise<Remote>) {
  try {
    const trial = read<Trial>(join(base, 'display-trial.json'));
    if (trial?.state !== 'flat') return null;
    const dir = join(base, 'timing');
    const start = lstatSync(dir, { bigint: true });
    const check = () => {
      const now = lstatSync(dir, { bigint: true });
      requireMatch(now.isDirectory() && now.dev === start.dev && now.ino === start.ino
        && isDeepStrictEqual(trial, read(join(base, 'display-trial.json'))));
    };
    check();
    const lock = syncLock(dir, hash('timing'));
    try {
      const audit: Audit = { schema: 1, at: trial.at, state: 'pending', remote: 'pending', accounting: null };
      try {
        const { e, path, verified, fallback } = proof(dir, trial.at);
        const response: Remote = verified ? { state: 'available', at: e.at, rows: verified.rows } :
          await fetch(e.match).catch(() => ({ state: 'unavailable' as const }));
        requireMatch(['available','unavailable','pending','incomplete'].includes(response.state));
        audit.remote = response.state;
        if (response.state === 'available') {
          requireMatch(response.at === e.at);
          const result = verified ?? reconcileTiming(e, response.rows);
          requireMatch(!fallback || isDeepStrictEqual(result.rows, fallback.rows));
          if (!verified) store(path, { schema: 1, match: e.match, rows: result.rows, checksum: hash(result.rows) }, check);
          audit.accounting = result;
          audit.state = 'verified';
        } else {
          audit.accounting = fallback ?? null;
          audit.state = fallback ? 'local' : response.state;
        }
      } catch { audit.state = audit.remote = 'conflict'; audit.accounting = null; }
      store(join(dir, report), audit, check);
      return { state: audit.state, remote: audit.remote, calibration: audit.accounting?.calibration };
    } finally { lock.close(); }
  } catch { return { state: 'unavailable' as const }; }
}

export async function syncTiming(host: string, version?: number): Promise<{ state: State; remote?: Remote['state']; calibration?: Calibration } | null> {
  try {
    if (host !== labHost()) return null;
    return await auditTiming(root, match => version === undefined || version >= 8 ? fetchRows(host, match) : Promise.resolve({ state: 'pending' }));
  } catch { return { state: 'unavailable' as const }; }
}

// 派生报告不充当证据。离线时同样从回执、服务器缓存及既有原件核对分腿，防止总额相同但分配变化。
export function checkedTiming(base: string): { state: State; remote?: Remote['state']; calibration?: Calibration } | null {
  try {
    const trial = read<Trial>(join(base, 'display-trial.json'));
    if (trial?.state !== 'flat') return null;
    const dir = join(base, 'timing');
    requireMatch(lstatSync(dir).isDirectory());
    const audit = read<Audit>(join(dir, report));
    if (!audit || audit.at !== trial.at) return { state: 'pending' as const };
    requireMatch(audit.schema === 1 && states.includes(audit.state)
      && ['available','unavailable','pending','incomplete','conflict'].includes(audit.remote));
    if (audit.state !== 'verified' && audit.state !== 'local') return { state: audit.state, remote: audit.remote };
    const { verified, fallback } = proof(dir, trial.at);
    const result = verified ?? fallback;
    requireMatch(result && (audit.state === 'verified') === !!verified && (audit.remote === 'available') === !!verified
      && audit.remote !== 'conflict' && isDeepStrictEqual(result, audit.accounting));
    return { state: audit.state, remote: audit.remote, calibration: result.calibration };
  } catch { return { state: 'conflict', remote: 'conflict' }; }
}

export function timingStatus(base = root) {
  const t = checkedTiming(base);
  return t && { state: t.state, remote: t.remote };
}

export function localCalibration(storage: string): Calibration | undefined {
  try {
    const source = createHash('sha256').update(labHost()).digest('hex');
    if (storage !== join(root, 'sources', source)) return;
    return checkedTiming(root)?.calibration;
  } catch { return; }
}

if (import.meta.main) {
  const result = await syncTiming(labHost());
  console.log(JSON.stringify(result));
  if (result?.state !== 'verified' && result?.state !== 'local') process.exitCode = 1;
}
