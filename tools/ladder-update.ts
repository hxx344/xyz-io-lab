// 独立实盘执行器签名通道更新器与方案 A 带仓无损切换引擎。
// 严格自包含（仅依赖 node:*），信任根 Ed25519 公钥随安装固定，不经通道自更新。
import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, closeSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { get as httpGet } from 'node:http';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';

export const BRANCH = 'codex/xyz-io-stable';
export const REPO = 'hxx344/xyz-io-lab';
export const MAX_VERSION = 1e13 - 1;
export const MIN_LADDER_VERSION = 22;
export const DEFAULT_LADDER_VERSION = 25;
export const MAX_MANIFEST_BODY_BYTES = 4096;
export const MAX_ENVELOPE_BYTES = 8192;
export const MAX_FILE_BYTES = 256 * 1024;
export const rawBase = 'https://raw.githubusercontent.com/' + REPO + '/';
export const channelUrl = rawBase + BRANCH + '/channel.json';
export const publicKey = createPublicKey({
  format: 'der',
  type: 'spki',
  key: Buffer.from('MCowBQYDK2VwAyEANhCQfLC3RABmth7NOkZVkd9b1MOBc1eTSQne61zkMkI=', 'base64'),
});

export const COLLECTOR_FILES = [
  'reference-types.ts', 'reference-history.ts', 'reference-inventory.ts', 'reference-replay.ts',
  'reference-observe.ts', 'reference-lab.ts', 'reference-stream.ts', 'reference-spool.ts', 'reference-capture.ts',
] as const;

// 按 LC_ALL=C 字典序排列，与 deploy/ladder.sh 既有 sha256sum ladder/*.ts live/*.ts src/*.ts 完全一致。
export const LADDER_FILES = [
  'ladder/accounting.ts',
  'ladder/engine.ts',
  'ladder/run.ts',
  'ladder/signer.ts',
  'ladder/store.ts',
  'ladder/strategy.ts',
  'live/common.ts',
  'live/network.ts',
  'live/reconcile.ts',
  'live/secp256k1.ts',
  'live/sign.ts',
  'live/sizing.ts',
  'live/venue.ts',
  'src/reference-history.ts',
  'src/reference-inventory.ts',
  'src/reference-observe.ts',
  'src/reference-replay.ts',
  'src/reference-stream.ts',
  'src/reference-types.ts',
] as const;

export type PriorPolicy = 'legacy' | 'percentile-v1' | 'carry-v2';
const R23_TREE = 'f5c25cbe7f83bb98a3651e41b9931c9fef4b4732400d20ec3c527a7e8caef33b';
export const KNOWN_PRIOR_HASHES: Readonly<Record<string, { label: string; policy: PriorPolicy }>> = {
  '72b2fbbdea43fc03db0d50c58511075968b86ab517cb6e7601cfdfe03e5211c5': { label: 'r11', policy: 'legacy' },
  '2c484bddc5523c327aec81be9cb8e8451132d3ab6fd518ddddd9c61588ce953c': { label: 'r17', policy: 'percentile-v1' },
  'c04ab22f9bd507a5a66b486548feaa8565d0d0d41ecfec572926d73ea7ea671e': { label: 'r18', policy: 'carry-v2' },
  '82ff1d5c3b80f00300a95f68a3dcc45ad504191e334011901a3f7d66d0e270f9': { label: 'r19', policy: 'carry-v2' },
  'fd964e5ecd1ae60c506a2fa72815835bbce06548ac17c3e4d5ac7e8e5c315ef8': { label: 'r20', policy: 'carry-v2' },
  'a057cf7168171fd9b0f13fac1c9212ae191838cf61b4fd644d0dde6d0d553f69': { label: 'r21', policy: 'carry-v2' },
  [R23_TREE]: { label: 'r23', policy: 'carry-v2' },
  '380bf6a5a718c944f450b726523b99a6d581d59fbd53a70b0f6f1ecdfffc9738': { label: 'r24', policy: 'carry-v2' },
};

export const sha = (body: string | Buffer) => createHash('sha256').update(body).digest('hex');

export interface Envelope { body: string; signature: string }
export interface LadderManifest {
  channel: string;
  version: number;
  commit: string;
  hashes: Record<string, string>;
  ladder: { hashes: Record<string, string> };
}
export interface UpdaterState {
  highest: number;
  activeVersion?: number;
  activeCommit?: string;
  activeTreeHash?: string;
  lastStatus?: string;
  lastReason?: string | null;
  checkedAt?: number;
}
export interface LiveReport {
  schema: 1;
  at: number;
  symbol: 'NVDA';
  state: string;
  reason: string;
  checkedAt: number;
  rolling?: { policy?: string };
  side: 'sellXyz' | 'buyXyz' | null;
  layers: number;
  cycles: number;
  xyzQty: number;
  ioQty: number;
  cashUsdc: number | null;
  feeUsdc: number | null;
  fundingUsdc: number | null;
  lastAction: 'open' | 'close' | 'reduce' | null;
  lastAt: number | null;
}
export interface StoreDiag {
  ok: boolean;
  stop: string | null;
  action: string | null;
  nonce: number | null;
  cycles: number | null;
  hasCycle: boolean;
  cycleHalt: boolean;
  hasUncertainGroup: boolean;
  activeLayers: number;
  cycleSide: 'sellXyz' | 'buyXyz' | null;
  pendingCloseDigest?: string | null;
  wal: {
    exists: boolean;
    sizeBytes: number;
    totalLines: number;
    validLines: number;
    corruptLines: number;
    pendingReplayLines: number;
  };
}

export function ladderManifest(release: Envelope, key: KeyObject = publicKey): LadderManifest {
  if (!release || typeof release !== 'object' || Array.isArray(release)) throw Error('通道签名无效');
  const { body, signature } = release;
  if (typeof body !== 'string' || Buffer.byteLength(body, 'utf8') > MAX_MANIFEST_BODY_BYTES
    || typeof signature !== 'string'
    || !verify(null, Buffer.from(body), key, Buffer.from(signature, 'base64'))) {
    throw Error('通道签名无效');
  }
  if (Buffer.byteLength(JSON.stringify(release), 'utf8') > MAX_ENVELOPE_BYTES) throw Error('通道清单超出大小限制');
  const m = JSON.parse(body) as LadderManifest;
  if (!m || typeof m !== 'object' || Array.isArray(m)
    || m.channel !== BRANCH
    || !Number.isSafeInteger(m.version) || m.version < MIN_LADDER_VERSION || m.version > MAX_VERSION
    || !/^[a-f0-9]{40}$/.test(m.commit)
    || !m.hashes || typeof m.hashes !== 'object' || Array.isArray(m.hashes)
    || Object.keys(m.hashes).length !== COLLECTOR_FILES.length
    || !COLLECTOR_FILES.every(name => /^[a-f0-9]{64}$/.test(m.hashes[name]))
    || !m.ladder || typeof m.ladder !== 'object' || Array.isArray(m.ladder)
    || Object.keys(m.ladder).length !== 1 || !('hashes' in m.ladder)
    || !m.ladder.hashes || typeof m.ladder.hashes !== 'object' || Array.isArray(m.ladder.hashes)
    || Object.keys(m.ladder.hashes).length !== LADDER_FILES.length
    || !LADDER_FILES.every(name => /^[a-f0-9]{64}$/.test(m.ladder.hashes[name]))) {
    throw Error('执行器更新清单格式错误');
  }
  for (const rel of LADDER_FILES) {
    if (rel.startsWith('src/')) {
      const base = rel.slice(4);
      if (m.ladder.hashes[rel] !== m.hashes[base]) throw Error('执行器与采集端共享文件摘要不一致');
    }
  }
  return m;
}

export function treeHashFromHashes(hashes: Readonly<Record<string, string>>): string {
  const lines = LADDER_FILES.map(rel => {
    const h = hashes[rel];
    if (!/^[a-f0-9]{64}$/.test(h)) throw Error('缺少执行器文件摘要 ' + rel);
    return `${h}  ${rel}\n`;
  }).join('');
  return sha(lines);
}

export function treeHashFromSources(sources: Readonly<Record<string, string>>): string {
  const hashes = Object.fromEntries(LADDER_FILES.map(rel => [rel, sha(sources[rel])]));
  return treeHashFromHashes(hashes);
}

export function treeHashFromDir(dir: string): string {
  const hashes: Record<string, string> = {};
  for (const rel of LADDER_FILES) {
    hashes[rel] = sha(readFileSync(join(dir, rel)));
  }
  return treeHashFromHashes(hashes);
}

// 空目录离线自检（本地构建与测试通用）：绝不访问网络或读取凭据。
export function runLadderSelfTest(sources: Readonly<Record<string, string>>, timeoutMs = 10_000): { ok: true; algoVersion: string; at: number } | 'broken' {
  const dir = mkdtempSync(join(tmpdir(), 'xyz-ladder-selftest-'));
  try {
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, 'live'), { recursive: true });
    mkdirSync(join(dir, 'ladder'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}\n', { flag: 'wx', mode: 0o600 });
    for (const rel of LADDER_FILES) {
      const body = sources[rel];
      if (typeof body !== 'string' || Buffer.byteLength(body, 'utf8') > MAX_FILE_BYTES) return 'broken';
      writeFileSync(join(dir, rel), body, { flag: 'wx', mode: 0o600 });
    }
    const { SystemRoot } = process.env;
    const child = spawnSync(process.execPath, [join(dir, 'ladder/run.ts'), '--self-test'], {
      cwd: dir,
      windowsHide: true,
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer: 64 * 1024,
      encoding: 'utf8',
      env: SystemRoot ? { SystemRoot } : {},
    });
    if (child.status !== 0) return 'broken';
    const out = JSON.parse(child.stdout) as { ok?: unknown; algoVersion?: unknown; at?: unknown };
    if (out?.ok === true && typeof out.algoVersion === 'string' && Number.isSafeInteger(out.at)
      && Math.abs(Date.now() - Number(out.at)) < 90_000) {
      return { ok: true, algoVersion: out.algoVersion, at: Number(out.at) };
    }
    return 'broken';
  } catch {
    return 'broken';
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const normZero = (v: number | null) => (Object.is(v, -0) ? 0 : v);

export function baselineDigest(r: Pick<LiveReport, 'cycles' | 'cashUsdc' | 'feeUsdc' | 'fundingUsdc' | 'xyzQty' | 'ioQty' | 'layers' | 'side' | 'lastAt' | 'lastAction'>): string {
  const state = [
    r.cycles,
    normZero(r.cashUsdc),
    normZero(r.feeUsdc),
    normZero(r.fundingUsdc),
    normZero(r.xyzQty),
    normZero(r.ioQty),
    r.layers,
    r.side,
    r.lastAt,
    r.lastAction,
  ];
  return sha(JSON.stringify(state));
}

export function isFundingSettleWindow(nowMs: number): boolean {
  const m = new Date(nowMs).getUTCMinutes();
  return m >= 58 || m <= 5;
}

type ReportOptions = {
  phase: 'before' | 'paused' | 'after';
  since: number;
  policy: PriorPolicy;
  allowHolding: boolean;
  r23Close?: 'detect' | 'frozen' | 'verified' | 'rollback';
};
type ParsedReport = { report: LiveReport; baseline: string; holding: boolean };

export function parseLadderReport(raw: unknown, opts: ReportOptions & { now: number }): ParsedReport | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const { now, phase, since, policy, allowHolding } = opts;
  if (r.schema !== 1 || r.symbol !== 'NVDA') return null;
  if (typeof r.at !== 'number' || !Number.isSafeInteger(r.at) || r.at > now || now - r.at > 3000) return null;
  if (typeof r.checkedAt !== 'number' || !Number.isSafeInteger(r.checkedAt) || r.checkedAt > r.at
    || now - r.checkedAt > 30_000 || r.checkedAt < since) return null;
  if (typeof r.cycles !== 'number' || !Number.isSafeInteger(r.cycles) || r.cycles < 0) return null;
  const amounts = [r.cashUsdc, r.feeUsdc, r.fundingUsdc];
  const knownAmounts = amounts.every(v => typeof v === 'number' && Number.isFinite(v));
  if (![r.xyzQty, r.ioQty].every(v => typeof v === 'number' && Number.isFinite(v))) return null;
  if (![null, 'open', 'close', 'reduce'].includes(r.lastAction as null | string)) return null;
  if (r.lastAt !== null && (typeof r.lastAt !== 'number' || !Number.isSafeInteger(r.lastAt) || r.lastAt <= 0 || r.lastAt > r.at)) return null;
  if (policy === 'legacy') {
    if ('rolling' in r) return null;
  } else {
    const rolling = r.rolling as Record<string, unknown> | undefined;
    if (!rolling || typeof rolling !== 'object' || rolling.policy !== policy) return null;
  }
  const paused = r.state === 'halted' && r.reason === 'paused';
  const close = opts.r23Close;
  const closing = !!close && policy === 'carry-v2' && allowHolding &&
    r.xyzQty === 0 && r.ioQty === 0 && r.layers === 0 && (r.side === 'sellXyz' || r.side === 'buyXyz') &&
    r.lastAction === 'close' && typeof r.lastAt === 'number' && r.lastAt <= r.checkedAt;
  if (closing) {
    // r23 把冻结中的已归零周期标成 attention/paused。候选须重查成功才会给出 halted/paused 与有限金额。
    if (close === 'verified') {
      if (phase !== 'after' || !paused || !knownAmounts) return null;
    } else {
      if (!amounts.every(v => v === null)) return null;
      if (close === 'detect' && (phase !== 'before' || !(paused || (r.state === 'holding' && r.reason === 'settlement')))) return null;
      if (close === 'frozen' && (phase !== 'paused' || r.state !== 'attention' || r.reason !== 'paused')) return null;
      if (close === 'rollback' && (phase !== 'paused' || !paused)) return null;
    }
  } else if (!knownAmounts || (close && close !== 'detect')) {
    return null;
  } else if (phase === 'before') {
    const allowedStates = allowHolding ? ['waiting', 'watching', 'holding'] : ['waiting', 'watching'];
    if (!paused && !allowedStates.includes(String(r.state))) return null;
  } else if (!paused) {
    return null;
  }
  const xyzQty = r.xyzQty as number;
  const ioQty = r.ioQty as number;
  const layers = r.layers as number;
  const side = r.side as 'sellXyz' | 'buyXyz' | null;
  const isFlat = xyzQty === 0 && ioQty === 0 && layers === 0 && side === null;
  const isHealthyHolding = allowHolding
    && typeof layers === 'number' && Number.isSafeInteger(layers) && layers >= 1 && layers <= 3
    && ((side === 'sellXyz' && xyzQty < 0 && ioQty > 0) || (side === 'buyXyz' && xyzQty > 0 && ioQty < 0))
    && Math.abs(xyzQty + ioQty) <= 1e-8;
  if (!closing && !isFlat && !isHealthyHolding) return null;
  const report: LiveReport = {
    schema: 1,
    at: r.at,
    symbol: 'NVDA',
    state: String(r.state),
    reason: String(r.reason),
    checkedAt: r.checkedAt,
    rolling: r.rolling as { policy?: string } | undefined,
    side,
    layers,
    cycles: r.cycles,
    xyzQty,
    ioQty,
    cashUsdc: r.cashUsdc as number | null,
    feeUsdc: r.feeUsdc as number | null,
    fundingUsdc: r.fundingUsdc as number | null,
    lastAction: r.lastAction as LiveReport['lastAction'],
    lastAt: r.lastAt as number | null,
  };
  return { report, baseline: baselineDigest(report), holding: isHealthyHolding };
}

export function verifyDiagMatchesReport(diag: StoreDiag, report: LiveReport, pendingClose = false): string | null {
  if (!diag || !diag.ok) return 'DIAG_NOT_OK';
  if (diag.stop !== null) return 'STOP_ACTIVE';
  if (diag.wal.sizeBytes !== 0 || diag.wal.totalLines !== 0 || diag.wal.corruptLines !== 0 || diag.wal.pendingReplayLines !== 0) {
    return 'WAL_NOT_EMPTY';
  }
  if (diag.cycleHalt) return 'CYCLE_HALT';
  if (diag.hasUncertainGroup) return 'UNCERTAIN_GROUP';
  if (diag.cycles !== report.cycles) return 'CYCLES_MISMATCH';
  if ((diag.nonce ?? null) !== report.lastAt) return 'NONCE_MISMATCH';
  if (diag.action !== report.lastAction) return 'ACTION_MISMATCH';
  if (pendingClose) {
    if (!diag.hasCycle || diag.activeLayers !== 0 || diag.cycleSide !== report.side ||
        typeof diag.pendingCloseDigest !== 'string' || !/^[a-f0-9]{64}$/.test(diag.pendingCloseDigest)) return 'CLOSE_MISMATCH';
  } else if (report.layers === 0) {
    if (diag.hasCycle || diag.activeLayers !== 0 || diag.cycleSide !== null) return 'FLAT_MISMATCH';
  } else {
    if (!diag.hasCycle || diag.activeLayers !== report.layers || diag.cycleSide !== report.side) return 'HOLDING_MISMATCH';
  }
  return null;
}

export type SwitchResult =
  | { outcome: 'noop'; reason: 'UNCHANGED' }
  | { outcome: 'upgraded'; holding: boolean; baseline: string; backupPath: string }
  | { outcome: 'deferred'; reason: string }
  | { outcome: 'rejected'; reason: string }
  | { outcome: 'rolled-back'; reason: string; rollbackHealthy: boolean };

export interface SwitchOps {
  now: () => number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  oldDexStopped: () => boolean;
  isServiceActive: () => boolean;
  servicePrecheck: () => string | null;
  treesIdentical: (candidateDir: string) => boolean;
  hasFlattenFlag: () => boolean;
  hasAdminPausedFlag: () => boolean;
  runSelfTest: (candidateDir: string) => boolean;
  fetchReport: (opts: ReportOptions) => Promise<ParsedReport | null>;
  runDiagnose: (candidateDir: string, useFlock: boolean) => StoreDiag | null;
  markCandidateUpgrading: (candidateDir: string) => void;
  // 为旧版施加临时升级标记（r17+ 只写 $app/.upgrading 绝不碰 /etc/xyz-io-ladder/paused；r11 用非覆盖 hardlink）。
  acquireOldPause: (priorPolicy: PriorPolicy) => { ok: boolean; release: () => boolean; reason?: string };
  stopService: () => boolean;
  verifyStopped: () => boolean;
  journalStamp: () => string | null;
  walIsEmpty: () => boolean;
  swapInCandidate: (candidateDir: string) => { ok: boolean; swapped: boolean; backupPath: string; serviceChanged?: boolean; reason?: string };
  startService: () => boolean;
  clearNewUpgrading: () => void;
  finalizeBackup: (backupPath: string) => void;
  ensureRollbackPaused: () => boolean;
  restoreFromBackup: (backupPath: string, candidateDir: string, serviceChanged?: boolean) => boolean;
  resetFailedAndStart: () => boolean;
  log?: (msg: string) => void;
}

export interface SwitchConfig {
  mode: 'manual' | 'auto';
  candidateDir: string;
  priorPolicy: PriorPolicy;
  priorTreeHash?: string;
  allowHolding: boolean;
  waitAttempts?: number;
  waitIntervalMs?: number;
  waitTimeoutMs?: number;
  signal?: AbortSignal;
}

// 手动 --upgrade-v2 与自动更新器共用同一套方案 A 状态机。
export async function switchLadder(ops: SwitchOps, cfg: SwitchConfig): Promise<SwitchResult> {
  const attempts = cfg.waitAttempts ?? 35;
  const intervalMs = cfg.waitIntervalMs ?? 1000;
  const waitTimeoutMs = cfg.waitTimeoutMs ?? (attempts * intervalMs);
  const allowHolding = cfg.allowHolding && cfg.priorPolicy === 'carry-v2';
  const detectClose = cfg.mode === 'manual' && allowHolding && cfg.priorTreeHash === R23_TREE;
  let pendingClose = false;

  const waitReport = async (
    phase: 'paused' | 'after',
    since: number,
    policy: PriorPolicy,
    expectedBaseline?: string,
    ignoreAbort = false,
  ): Promise<ParsedReport | null> => {
    const deadline = ops.now() + waitTimeoutMs;
    for (let i = 0; i < attempts; i++) {
      if (!ignoreAbort && cfg.signal?.aborted) return null;
      const r23Close = !pendingClose ? undefined : phase === 'after' ? 'verified' : ignoreAbort ? 'rollback' : 'frozen';
      const res = await ops.fetchReport({ phase, since, policy, allowHolding, r23Close });
      if (res) {
        // 只有已核实的候选能将三项未知变为实值，另外七项必须与旧快照完全一致。
        const compare = r23Close === 'verified'
          ? baselineDigest({ ...res.report, cashUsdc: null, feeUsdc: null, fundingUsdc: null })
          : res.baseline;
        if (!expectedBaseline || compare === expectedBaseline) return res;
      }
      if (i + 1 >= attempts || ops.now() >= deadline) break;
      if (!ignoreAbort && cfg.signal?.aborted) return null;
      const remain = Math.min(intervalMs, Math.max(1, deadline - ops.now()));
      try {
        await ops.sleep(remain, ignoreAbort ? undefined : cfg.signal);
      } catch {
        if (!ignoreAbort && cfg.signal?.aborted) return null;
      }
    }
    return null;
  };

  if (!ops.oldDexStopped()) return { outcome: 'deferred', reason: 'OLD_DEX_ACTIVE' };
  const svcErr = ops.servicePrecheck();
  if (svcErr) return { outcome: 'deferred', reason: svcErr };
  if (ops.treesIdentical(cfg.candidateDir)) return { outcome: 'noop', reason: 'UNCHANGED' };

  if (!ops.runSelfTest(cfg.candidateDir)) return { outcome: 'rejected', reason: 'SELF_TEST_FAILED' };

  const pre = await ops.fetchReport({ phase: 'before', since: 0, policy: cfg.priorPolicy, allowHolding,
    r23Close: detectClose ? 'detect' : undefined });
  if (!pre) return { outcome: 'deferred', reason: allowHolding ? 'NOT_HEALTHY_BEFORE' : 'NOT_FLAT_BEFORE' };
  pendingClose = detectClose && pre.report.cashUsdc === null;
  if (pendingClose && pre.report.reason === 'paused' && !ops.hasAdminPausedFlag()) {
    return { outcome: 'deferred', reason: 'PAUSE_MISMATCH' };
  }

  if (pre.holding || pendingClose) {
    if (ops.hasFlattenFlag()) return { outcome: 'deferred', reason: 'FLATTEN_IN_PROGRESS' };
    if (cfg.mode === 'auto' && isFundingSettleWindow(ops.now())) {
      return { outcome: 'deferred', reason: 'FUNDING_SETTLE_WINDOW' };
    }
  }

  const preDiag = ops.runDiagnose(cfg.candidateDir, false);
  if (!preDiag) return { outcome: 'deferred', reason: 'PRE_DIAG_FAILED' };
  const preDiagErr = verifyDiagMatchesReport(preDiag, pre.report, pendingClose);
  if (preDiagErr) return { outcome: 'deferred', reason: 'PRE_' + preDiagErr };
  if (cfg.signal?.aborted) return { outcome: 'deferred', reason: 'INTERRUPTED_BEFORE_PAUSE' };

  ops.markCandidateUpgrading(cfg.candidateDir);
  const pauseHandle = ops.acquireOldPause(cfg.priorPolicy);
  if (!pauseHandle.ok) return { outcome: 'deferred', reason: pauseHandle.reason ?? 'PAUSE_ACQUIRE_FAILED' };

  let phase: 'paused-old' | 'stopped' | 'swapped' | 'done' = 'paused-old';
  let lockedBaseline = '';
  let swapBackupPath = '';
  let swapServiceChanged = false;

  const rollback = async (failReason: string): Promise<SwitchResult> => {
    ops.log?.('切换未完成（' + failReason + '），保留停新并自动回滚旧版');
    const pausedOk = ops.ensureRollbackPaused();
    const stoppedOk = ops.stopService() && ops.verifyStopped();
    const restored = stoppedOk && ops.restoreFromBackup(swapBackupPath, cfg.candidateDir, swapServiceChanged);
    if (!pausedOk || !restored) return { outcome: 'rolled-back', reason: failReason, rollbackHealthy: false };
    const restartAt = ops.now();
    if (!ops.resetFailedAndStart()) return { outcome: 'rolled-back', reason: failReason, rollbackHealthy: false };
    const oldBack = await waitReport('paused', restartAt, cfg.priorPolicy, lockedBaseline, true);
    return { outcome: 'rolled-back', reason: failReason, rollbackHealthy: Boolean(oldBack) };
  };

  try {
    const pausedAt = ops.now();
    // 对于 r11 空仓，必须与停新前基线一致；对于 r18–r21 持仓，接受停新后最新健康核账并锁死该 10 字段基线（r20 停新仍允许平仓，故停机后二次核验零漂移）。
    const pausedRes = await waitReport('paused', pausedAt, cfg.priorPolicy, pre.holding ? undefined : pre.baseline);
    if (!pausedRes) {
      pauseHandle.release();
      return { outcome: 'deferred', reason: cfg.signal?.aborted ? 'INTERRUPTED_PRE_STOP' : 'PAUSE_VERIFY_TIMEOUT' };
    }
    if ((pausedRes.holding || pendingClose) && ops.hasFlattenFlag()) {
      pauseHandle.release();
      return { outcome: 'deferred', reason: 'FLATTEN_IN_PROGRESS' };
    }
    if (cfg.signal?.aborted) {
      pauseHandle.release();
      return { outcome: 'deferred', reason: 'INTERRUPTED_PRE_STOP' };
    }
    lockedBaseline = pausedRes.baseline;

    if (!ops.stopService() || !ops.verifyStopped()) {
      pauseHandle.release();
      if (!ops.isServiceActive()) ops.startService();
      return { outcome: 'deferred', reason: 'STOP_FAILED' };
    }
    phase = 'stopped';

    if (cfg.signal?.aborted) {
      pauseHandle.release();
      ops.startService();
      return { outcome: 'deferred', reason: 'INTERRUPTED_STOPPED' };
    }

    const postStopDiag = ops.runDiagnose(cfg.candidateDir, true);
    const postStopErr = !postStopDiag ? 'POST_STOP_DIAG_FAILED'
      : pendingClose && postStopDiag.pendingCloseDigest !== preDiag.pendingCloseDigest ? 'CLOSE_CHANGED'
      : verifyDiagMatchesReport(postStopDiag, pausedRes.report, pendingClose);
    if (postStopErr) {
      // 旧版停机前瞬间发生盘面变化或 WAL 非空：原样重启旧版，绝不误写 admin paused。
      pauseHandle.release();
      ops.startService();
      return { outcome: 'deferred', reason: 'DRIFT_BEFORE_STOP_' + postStopErr };
    }
    const stampBefore = ops.journalStamp();
    if (!stampBefore || !ops.walIsEmpty()) {
      pauseHandle.release();
      ops.startService();
      return { outcome: 'deferred', reason: 'JOURNAL_UNSTABLE_BEFORE_SWAP' };
    }
    if (cfg.signal?.aborted) {
      pauseHandle.release();
      ops.startService();
      return { outcome: 'deferred', reason: 'INTERRUPTED_STOPPED' };
    }

    const swap = ops.swapInCandidate(cfg.candidateDir);
    swapBackupPath = swap.backupPath;
    swapServiceChanged = Boolean(swap.serviceChanged);
    if (swap.swapped) phase = 'swapped';
    if (!swap.ok) {
      if (swap.swapped) {
        // 目录已切入新版后任何失败（含 unit 安装或 daemon-reload 失败）严禁走 deferred 删 .upgrading，必须完整回滚！
        return await rollback(swap.reason ?? 'SWAP_POST_FAILED');
      }
      pauseHandle.release();
      ops.startService();
      return { outcome: 'deferred', reason: swap.reason ?? 'SWAP_FAILED' };
    }

    // r11 临时停新标记必须在启动新版前归还/清理（新版靠 $app/.upgrading 保持冻结态，绝不覆盖管理员同时新建的 paused）。
    if (cfg.priorPolicy === 'legacy' && !pauseHandle.release()) {
      return await rollback('LEGACY_PAUSE_CONFLICT');
    }

    if (cfg.signal?.aborted) return await rollback('INTERRUPTED_AFTER_SWAP');
    const startedAt = ops.now();
    if (!ops.startService()) return await rollback('NEW_START_FAILED');

    const afterRes = await waitReport('after', startedAt, 'carry-v2', lockedBaseline);
    if (!afterRes) {
      return await rollback(cfg.signal?.aborted ? 'INTERRUPTED_AFTER_SWAP' : 'NEW_BASELINE_MISMATCH');
    }

    const stampAfter = ops.journalStamp();
    if (stampAfter !== stampBefore || !ops.walIsEmpty()) {
      return await rollback('STATE_MODIFIED_DURING_VERIFY');
    }
    if (pendingClose && ops.hasFlattenFlag()) return await rollback('FLATTEN_IN_PROGRESS');
    if (cfg.signal?.aborted) return await rollback('INTERRUPTED_AFTER_SWAP');

    ops.clearNewUpgrading();
    phase = 'done';
    ops.finalizeBackup(swap.backupPath);
    return { outcome: 'upgraded', holding: afterRes.holding, baseline: lockedBaseline, backupPath: swap.backupPath };
  } catch {
    if (phase === 'swapped') return await rollback('SWITCH_EXCEPTION');
    pauseHandle.release();
    if (phase === 'stopped' && !ops.isServiceActive()) ops.startService();
    return { outcome: 'deferred', reason: 'SWITCH_EXCEPTION_PRE_SWAP' };
  }
}

export interface UpdateCycleResult {
  version: number;
  status: 'current' | 'ignored' | 'unchanged' | 'upgraded' | 'deferred' | 'rejected' | 'rolled-back' | 'update-unavailable';
  ok: boolean;
  reason?: string;
}

export interface UpdateCycleDeps {
  key?: KeyObject;
  now?: () => number;
  get?: (url: string, maxBytes: number) => Promise<string>;
  readState: () => UpdaterState;
  writeState: (state: UpdaterState) => void;
  currentTreeHash: () => string;
  hasUpgradingMarker?: () => boolean;
  stageCandidate: (sources: Record<string, string>) => string;
  cleanupStage: (dir: string) => void;
  runSwitch: (candidateDir: string, version: number) => Promise<SwitchResult>;
}

async function downloadText(url: string, maxBytes: number): Promise<string> {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15_000), credentials: 'omit' });
  if (!response.ok || !response.body) throw Error('未取得执行器更新');
  const parts: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.length;
    if (total > maxBytes) throw Error('更新超出大小限制');
    parts.push(chunk);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts));
}

export async function updateCycle(deps: UpdateCycleDeps): Promise<UpdateCycleResult> {
  const key = deps.key ?? publicKey;
  const now = deps.now ?? Date.now;
  const get = deps.get ?? downloadText;
  const state = deps.readState();
  if (!Number.isSafeInteger(state.highest) || state.highest < 0) throw Error('更新器状态损坏');
  const activeVer = state.activeVersion ?? state.highest;

  let m: LadderManifest;
  try {
    const raw = await get(channelUrl, MAX_ENVELOPE_BYTES);
    m = ladderManifest(JSON.parse(raw) as Envelope, key);
  } catch {
    deps.writeState({ ...state, lastStatus: 'update-unavailable', checkedAt: now() });
    return { version: activeVer, status: 'update-unavailable', ok: true };
  }

  if (m.version <= state.highest) {
    const isSame = m.version === state.activeVersion && m.commit === state.activeCommit;
    const status = isSame ? 'current' : 'ignored';
    deps.writeState({ ...state, lastStatus: status, lastReason: null, checkedAt: now() });
    return { version: activeVer, status, ok: true };
  }

  if (deps.hasUpgradingMarker?.()) {
    deps.writeState({ ...state, lastStatus: 'deferred', lastReason: 'DANGLING_UPGRADING_MARKER', checkedAt: now() });
    return { version: activeVer, status: 'deferred', ok: true, reason: 'DANGLING_UPGRADING_MARKER' };
  }

  const candidateTree = treeHashFromHashes(m.ladder.hashes);
  const currentTree = deps.currentTreeHash();
  if (candidateTree === currentTree) {
    deps.writeState({
      ...state,
      highest: m.version,
      activeVersion: m.version,
      activeCommit: m.commit,
      activeTreeHash: currentTree,
      lastStatus: 'unchanged',
      lastReason: null,
      checkedAt: now(),
    });
    return { version: m.version, status: 'unchanged', ok: true };
  }

  let sources: Record<string, string>;
  try {
    const entries = await Promise.all(LADDER_FILES.map(async rel => {
      const content = await get(rawBase + m.commit + '/' + rel, MAX_FILE_BYTES);
      if (/[\r\0]/.test(content) || sha(content) !== m.ladder.hashes[rel]) throw Error('执行器文件摘要不符');
      return [rel, content] as const;
    }));
    sources = Object.fromEntries(entries);
    if (treeHashFromSources(sources) !== candidateTree) throw Error('执行器文件树摘要不符');
  } catch {
    deps.writeState({ ...state, lastStatus: 'update-unavailable', lastReason: 'DOWNLOAD_OR_HASH_FAILED', checkedAt: now() });
    return { version: activeVer, status: 'update-unavailable', ok: true };
  }

  const stageDir = deps.stageCandidate(sources);
  try {
    const res = await deps.runSwitch(stageDir, m.version);
    if (res.outcome === 'upgraded') {
      deps.writeState({
        ...state,
        highest: m.version,
        activeVersion: m.version,
        activeCommit: m.commit,
        activeTreeHash: candidateTree,
        lastStatus: 'upgraded',
        lastReason: null,
        checkedAt: now(),
      });
      return { version: m.version, status: 'upgraded', ok: true };
    }
    if (res.outcome === 'noop') {
      deps.writeState({
        ...state,
        highest: m.version,
        activeVersion: m.version,
        activeCommit: m.commit,
        activeTreeHash: currentTree,
        lastStatus: 'unchanged',
        lastReason: null,
        checkedAt: now(),
      });
      return { version: m.version, status: 'unchanged', ok: true };
    }
    if (res.outcome === 'rejected') {
      deps.writeState({
        ...state,
        highest: Math.max(state.highest, m.version),
        lastStatus: 'rejected',
        lastReason: res.reason,
        checkedAt: now(),
      });
      return { version: activeVer, status: 'rejected', ok: true, reason: res.reason };
    }
    if (res.outcome === 'deferred') {
      deps.writeState({
        ...state,
        lastStatus: 'deferred',
        lastReason: res.reason,
        checkedAt: now(),
      });
      return { version: activeVer, status: 'deferred', ok: true, reason: res.reason };
    }
    // rolled-back：推进 highest 防止 5 分钟定时器循环拉起故障版本。
    deps.writeState({
      ...state,
      highest: Math.max(state.highest, m.version),
      lastStatus: 'rolled-back',
      lastReason: res.reason,
      checkedAt: now(),
    });
    return { version: activeVer, status: 'rolled-back', ok: false, reason: res.reason };
  } finally {
    deps.cleanupStage(stageDir);
  }
}

// ==================== Linux 生产运行时适配层 ====================

const DEFAULT_LAB_DIR = '/opt/xyz-io-lab';
const DEFAULT_APP_DIR = '/opt/xyz-io-ladder';
const DEFAULT_CONF_DIR = '/etc/xyz-io-ladder';
const DEFAULT_STATE_DIR = '/var/lib/xyz-io-ladder';
const DEFAULT_UPDATER_STATE_DIR = '/var/lib/xyz-io-ladder-updater';
const DEFAULT_UNIT = 'xyz-io-ladder.service';
const DEFAULT_SERVICE_FILE = '/etc/systemd/system/' + DEFAULT_UNIT;
const DEFAULT_WAIT_ATTEMPTS = 35;

const SYS_ENV = { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LC_ALL: 'C' };

function runCmd(cmd: string, args: string[], timeout = 30_000): { ok: boolean; status: number; stdout: string; stderr: string } {
  const r = spawnSync(cmd, args, {
    encoding: 'utf8',
    timeout,
    maxBuffer: 1024 * 1024,
    env: SYS_ENV,
  });
  return {
    ok: r.status === 0 && !r.error,
    status: r.status ?? -1,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
  };
}

function findNode(labDir: string): string {
  for (const file of [join(labDir, 'node'), '/usr/bin/node']) {
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile() || st.uid !== 0 || (st.mode & 0o777) !== 0o755) continue;
    const chk = runCmd(file, ['-e', 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a===24 && b>=15?0:1)'], 5000);
    if (chk.ok) return file;
  }
  throw Error('缺少原机 Node 24.15+');
}

function oldDexStoppedLinux(): boolean {
  const show = (prop: string) => runCmd('/usr/bin/systemctl', ['show', '-p', prop, '--value', 'trading-platform-dex.service'], 5000);
  const load = show('LoadState').stdout.trim();
  const active = show('ActiveState').stdout.trim();
  const sub = show('SubState').stdout.trim();
  const mainPid = show('MainPID').stdout.trim();
  const ctrlPid = show('ControlPID').stdout.trim();
  const unitUser = show('User').stdout.trim();
  if (!['loaded', 'not-found', 'masked'].includes(load)) return false;
  if (active !== 'inactive' || sub !== 'dead' || mainPid !== '0' || ctrlPid !== '0') return false;
  if (load === 'loaded' && unitUser !== 'trading-platform-dex') return false;
  const ge = runCmd('/usr/bin/getent', ['passwd', 'trading-platform-dex'], 5000);
  if (ge.status === 0) {
    const pg = runCmd('/usr/bin/pgrep', ['-u', 'trading-platform-dex'], 5000);
    return pg.status === 1;
  }
  return ge.status === 2;
}

function isTreeCleanRoot(dir: string): boolean {
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory() || st.uid !== 0 || (st.mode & 0o022) !== 0) return false;
  const walk = (cur: string): boolean => {
    for (const ent of readdirSync(cur, { withFileTypes: true })) {
      const p = join(cur, ent.name);
      const s = lstatSync(p);
      if (s.uid !== 0 || (s.mode & 0o022) !== 0) return false;
      if (s.isSymbolicLink()) return false;
      if (s.isDirectory()) {
        if (!walk(p)) return false;
      } else if (!s.isFile()) {
        return false;
      }
    }
    return true;
  };
  return walk(dir);
}

function fileEqual(a: string, b: string): boolean {
  try {
    return readFileSync(a).equals(readFileSync(b));
  } catch {
    return false;
  }
}

const EXPECTED_APP_FILES = new Set<string>([...LADDER_FILES, 'package.json', 'service']);
const EXPECTED_APP_DIRS = new Set<string>(['src', 'live', 'ladder']);

function hasExactAppLayout(dir: string): boolean {
  const seen = new Set<string>();
  const walk = (cur: string, relBase: string): boolean => {
    for (const ent of readdirSync(cur, { withFileTypes: true })) {
      const rel = relBase ? `${relBase}/${ent.name}` : ent.name;
      const full = join(cur, ent.name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) return false;
      if (st.isDirectory()) {
        if (!EXPECTED_APP_DIRS.has(rel)) return false;
        if (!walk(full, rel)) return false;
      } else if (st.isFile()) {
        if (!EXPECTED_APP_FILES.has(rel)) return false;
        seen.add(rel);
      } else {
        return false;
      }
    }
    return true;
  };
  return walk(dir, '') && seen.size === EXPECTED_APP_FILES.size;
}

function dirsIdentical(candidateDir: string, appDir: string, compareService: boolean): boolean {
  if (!hasExactAppLayout(appDir)) return false;
  if (!fileEqual(join(candidateDir, 'package.json'), join(appDir, 'package.json'))) return false;
  if (compareService && !fileEqual(join(candidateDir, 'service'), join(appDir, 'service'))) return false;
  for (const rel of LADDER_FILES) {
    if (!fileEqual(join(candidateDir, rel), join(appDir, rel))) return false;
  }
  return true;
}

function fetchHttpReport(unit: string, opts: ReportOptions): Promise<ParsedReport | null> {
  const pidRes = runCmd('/usr/bin/systemctl', ['show', '-p', 'MainPID', '--value', unit], 3000);
  const pid = pidRes.stdout.trim();
  if (!pidRes.ok || !/^[1-9][0-9]*$/.test(pid)) return Promise.resolve(null);
  if (!runCmd('/usr/bin/systemctl', ['is-active', '--quiet', unit], 3000).ok) return Promise.resolve(null);
  return new Promise(resolve => {
    const req = httpGet({
      hostname: '127.0.0.1',
      port: 18745,
      path: '/v1/ladder',
      headers: { 'X-XYZ-Lab': '1' },
      signal: AbortSignal.timeout(1200),
      agent: false,
    }, res => {
      if (res.statusCode !== 200 || res.headers['x-worker-pid'] !== pid || res.headers['content-type'] !== 'application/json') {
        res.destroy();
        resolve(null);
        return;
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('error', () => resolve(null));
      res.on('data', chunk => {
        body += chunk;
        if (body.length > 16384) { res.destroy(); resolve(null); }
      });
      res.on('end', () => {
        if (!res.complete) { resolve(null); return; }
        try {
          resolve(parseLadderReport(JSON.parse(body), { now: Date.now(), ...opts }));
        } catch {
          resolve(null);
        }
      });
    });
    req.on('error', () => resolve(null));
    req.on('upgrade', (_r, sock) => { sock.destroy(); resolve(null); });
  });
}

function saveUpdaterState(dir: string, state: UpdaterState) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, 'state.json');
  writeFileSync(file + '.new', JSON.stringify(state) + '\n', { mode: 0o600, flush: true });
  renameSync(file + '.new', file);
}

function readUpdaterState(dir: string): UpdaterState {
  const file = join(dir, 'state.json');
  if (!existsSync(file)) return { highest: 0 };
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as UpdaterState;
  if (!parsed || typeof parsed !== 'object' || !Number.isSafeInteger(parsed.highest) || parsed.highest < 0) {
    throw Error('更新器状态损坏');
  }
  return parsed;
}

function createLinuxSwitchOps(params: {
  mode: 'manual' | 'auto';
  labDir: string;
  appDir: string;
  confDir: string;
  stateDir: string;
  unit: string;
  serviceFile: string;
  node: string;
  backupPath: string;
  rotatePrevious: boolean;
  allowedServices?: string[];
}): SwitchOps {
  const { mode, labDir, appDir, confDir, stateDir, unit, serviceFile, node, backupPath, rotatePrevious, allowedServices } = params;
  const accounts = join(labDir, 'accounts.env');
  const pausedFile = join(confDir, 'paused');
  const flattenFile = join(confDir, 'flatten');
  const stateJson = join(stateDir, 'state.json');
  const walFile = join(stateDir, 'intent.wal');

  const statKey = (p: string): string | null => {
    const st = lstatSync(p, { throwIfNoEntry: false, bigint: true });
    if (!st || st.isSymbolicLink() || !st.isFile()) return null;
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  };

  let transientSeq = 0;

  return {
    now: () => Date.now(),
    sleep: (ms: number, signal?: AbortSignal) => delay(ms, undefined, signal ? { signal } : undefined),
    oldDexStopped: oldDexStoppedLinux,
    isServiceActive: () => runCmd('/usr/bin/systemctl', ['is-active', '--quiet', unit], 3000).ok,
    servicePrecheck: () => {
      if (lstatSync(join(confDir, 'installing'), { throwIfNoEntry: false })) return 'INSTALLING_MARKER';
      if (lstatSync(join(appDir, '.upgrading'), { throwIfNoEntry: false })) return 'DANGLING_UPGRADING_MARKER';
      const svcSt = lstatSync(serviceFile, { throwIfNoEntry: false });
      if (!svcSt || svcSt.isSymbolicLink() || !svcSt.isFile() || svcSt.uid !== 0 || (svcSt.mode & 0o777) !== 0o644) {
        return 'SERVICE_FILE_INVALID';
      }
      const dropIn = runCmd('/usr/bin/systemctl', ['show', '-p', 'DropInPaths', '--value', unit], 3000).stdout.trim();
      const frag = runCmd('/usr/bin/systemctl', ['show', '-p', 'FragmentPath', '--value', unit], 3000).stdout.trim();
      const reload = runCmd('/usr/bin/systemctl', ['show', '-p', 'NeedDaemonReload', '--value', unit], 3000).stdout.trim();
      if (dropIn !== '' || frag !== serviceFile || reload !== 'no') return 'UNIT_STATE_MISMATCH';
      if (!runCmd('/usr/bin/systemctl', ['is-active', '--quiet', unit], 3000).ok) return 'SERVICE_NOT_ACTIVE';
      const dirSt = lstatSync(stateDir, { throwIfNoEntry: false });
      const stFile = lstatSync(stateJson, { throwIfNoEntry: false });
      const uidRes = runCmd('/usr/bin/id', ['-u', 'xyz-io-ladder'], 3000);
      const ladderUid = Number(uidRes.stdout.trim());
      if (!uidRes.ok || !Number.isSafeInteger(ladderUid) || ladderUid === 0) return 'IDENTITY_INVALID';
      if (!dirSt || dirSt.isSymbolicLink() || !dirSt.isDirectory() || dirSt.uid !== ladderUid || (dirSt.mode & 0o777) !== 0o700) {
        return 'STATE_DIR_INVALID';
      }
      if (!stFile || stFile.isSymbolicLink() || !stFile.isFile() || stFile.uid !== ladderUid || (stFile.mode & 0o777) !== 0o600) {
        return 'STATE_FILE_INVALID';
      }
      if (!isTreeCleanRoot(appDir)) return 'APP_TREE_INVALID';
      if (!fileEqual(join(appDir, 'service'), serviceFile)) return 'APP_SERVICE_MISMATCH';
      if (allowedServices && allowedServices.length > 0) {
        const curSvc = readFileSync(serviceFile, 'utf8');
        if (!allowedServices.includes(curSvc)) return 'SERVICE_TEMPLATE_MISMATCH';
      }
      if (!rotatePrevious && backupPath && lstatSync(backupPath, { throwIfNoEntry: false })) return 'BACKUP_EXISTS';
      return null;
    },
    treesIdentical: (candidateDir: string) => dirsIdentical(candidateDir, appDir, mode === 'manual'),
    hasFlattenFlag: () => Boolean(lstatSync(flattenFile, { throwIfNoEntry: false })),
    hasAdminPausedFlag: () => Boolean(lstatSync(pausedFile, { throwIfNoEntry: false })),
    runSelfTest: (candidateDir: string) => {
      const r = runCmd('/usr/bin/systemd-run', [
        '--quiet', '--pipe', '--wait', '--collect', `--unit=xyz-io-ladder-selftest-${process.pid}-${++transientSeq}`,
        '-p', 'DynamicUser=yes', '-p', 'PrivateNetwork=yes', '-p', 'ProtectSystem=strict',
        '-p', 'NoNewPrivileges=yes', '-p', 'PrivateTmp=yes', '-p', 'PrivateDevices=yes',
        '-p', 'ProtectHome=yes', '-p', 'LimitCORE=0',
        '--', node, join(candidateDir, 'ladder/run.ts'), '--self-test',
      ], 15_000);
      if (!r.ok || r.stdout.includes('0x')) return false;
      try {
        const out = JSON.parse(r.stdout) as { ok?: unknown; algoVersion?: unknown; at?: unknown };
        return out?.ok === true && typeof out.algoVersion === 'string' && Number.isSafeInteger(out.at)
          && Math.abs(Date.now() - Number(out.at)) < 90_000;
      } catch {
        return false;
      }
    },
    fetchReport: (opts) => fetchHttpReport(unit, opts),
    runDiagnose: (candidateDir: string, useFlock: boolean) => {
      const cmd = useFlock
        ? ['/usr/bin/flock', '-n', '-F', '.lock', node, join(candidateDir, 'ladder/run.ts'), '--diagnose']
        : [node, join(candidateDir, 'ladder/run.ts'), '--diagnose'];
      const r = runCmd('/usr/bin/systemd-run', [
        '--quiet', '--pipe', '--wait', '--collect', `--unit=xyz-io-ladder-diagnose-${process.pid}-${++transientSeq}`,
        '-p', 'User=xyz-io-ladder', '-p', 'Group=xyz-io-ladder',
        '-p', 'StateDirectory=xyz-io-ladder', '-p', 'StateDirectoryMode=0700',
        '-p', 'WorkingDirectory=' + stateDir,
        '-p', 'ProtectSystem=strict', '-p', 'PrivateNetwork=yes',
        '-p', 'NoNewPrivileges=yes', '-p', 'LimitCORE=0', '-p', 'UMask=0077',
        '-p', 'EnvironmentFile=' + accounts,
        '-p', 'LoadCredential=agent:' + join(confDir, 'agent'),
        '--', ...cmd,
      ], 15_000);
      if (!r.ok || r.stdout.includes('0x')) return null;
      try {
        return JSON.parse(r.stdout) as StoreDiag;
      } catch {
        return null;
      }
    },
    markCandidateUpgrading: (candidateDir: string) => {
      const p = join(candidateDir, '.upgrading');
      writeFileSync(p, '', { mode: 0o644 });
      chmodSync(p, 0o644);
    },
    acquireOldPause: (priorPolicy: PriorPolicy) => {
      if (priorPolicy !== 'legacy') {
        // r17–r21 及 r22+ 均识别 $app/.upgrading，全程绝不触碰 /etc/xyz-io-ladder/paused！
        const oldUpgrading = join(appDir, '.upgrading');
        let created = false;
        if (!lstatSync(oldUpgrading, { throwIfNoEntry: false })) {
          try {
            const fd = openSync(oldUpgrading, 'wx', 0o644);
            closeSync(fd);
            chmodSync(oldUpgrading, 0o644);
            created = true;
          } catch {
            return { ok: false, release: () => true, reason: 'UPGRADING_MARK_FAILED' };
          }
        }
        return {
          ok: true,
          release: () => {
            if (created) {
              try { unlinkSync(oldUpgrading); } catch {}
            }
            return true;
          },
        };
      }
      // r11 仅识别 /etc/xyz-io-ladder/paused，保留原有非覆盖 hardlink 语义。
      const existing = lstatSync(pausedFile, { throwIfNoEntry: false });
      if (existing) {
        if (existing.isSymbolicLink() || !existing.isFile() || existing.uid !== 0) {
          return { ok: false, release: () => true, reason: 'PAUSED_INVALID' };
        }
        return { ok: true, release: () => true };
      }
      const tokenPath = join(confDir, '.pause.' + createHash('sha256').update(String(Date.now()) + Math.random()).digest('hex').slice(0, 12));
      let ownKey = '';
      try {
        writeFileSync(tokenPath, '', { flag: 'wx', mode: 0o600 });
        const st = lstatSync(tokenPath, { bigint: true });
        ownKey = `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}`;
        linkSync(tokenPath, pausedFile);
        unlinkSync(tokenPath);
      } catch {
        try { unlinkSync(tokenPath); } catch {}
        return { ok: false, release: () => true, reason: 'PAUSE_LINK_FAILED' };
      }
      let released = false;
      return {
        ok: true,
        release: () => {
          if (released) return true;
          released = true;
          try {
            // 先移走再核对，管理员在切换期间 touch 的标记保留在原处或还原原件。
            renameSync(pausedFile, tokenPath);
            const cur = lstatSync(tokenPath, { bigint: true });
            const curKey = `${cur.dev}:${cur.ino}:${cur.size}:${cur.mtimeNs}`;
            if (curKey === ownKey) {
              unlinkSync(tokenPath);
              return true;
            }
            linkSync(tokenPath, pausedFile);
            unlinkSync(tokenPath);
            return true;
          } catch {
            return false;
          }
        },
      };
    },
    stopService: () => runCmd('/usr/bin/systemctl', ['stop', unit], 35_000).ok,
    verifyStopped: () => {
      const act = runCmd('/usr/bin/systemctl', ['show', '-p', 'ActiveState', '--value', unit], 3000).stdout.trim();
      const sub = runCmd('/usr/bin/systemctl', ['show', '-p', 'SubState', '--value', unit], 3000).stdout.trim();
      const mpid = runCmd('/usr/bin/systemctl', ['show', '-p', 'MainPID', '--value', unit], 3000).stdout.trim();
      const cpid = runCmd('/usr/bin/systemctl', ['show', '-p', 'ControlPID', '--value', unit], 3000).stdout.trim();
      const stoppedState = (act === 'inactive' && sub === 'dead') || (act === 'failed' && sub === 'failed');
      if (!stoppedState || mpid !== '0' || cpid !== '0') return false;
      const pg = runCmd('/usr/bin/pgrep', ['-u', 'xyz-io-ladder'], 3000);
      return pg.status === 1;
    },
    journalStamp: () => statKey(stateJson),
    walIsEmpty: () => {
      const st = lstatSync(walFile, { throwIfNoEntry: false });
      if (!st) return true;
      return !st.isSymbolicLink() && st.isFile() && st.size === 0;
    },
    swapInCandidate: (candidateDir: string) => {
      try {
        renameSync(appDir, backupPath);
      } catch {
        return { ok: false, swapped: false, backupPath, reason: 'BACKUP_RENAME_FAILED' };
      }
      try {
        renameSync(candidateDir, appDir);
      } catch {
        try { renameSync(backupPath, appDir); } catch {}
        return { ok: false, swapped: false, backupPath, reason: 'CANDIDATE_RENAME_FAILED' };
      }
      let serviceChanged = false;
      if (mode === 'manual' && !fileEqual(join(appDir, 'service'), serviceFile)) {
        const inst = runCmd('/usr/bin/install', ['-m', '644', join(appDir, 'service'), serviceFile], 5000);
        const rel = inst.ok && runCmd('/usr/bin/systemctl', ['daemon-reload'], 10_000).ok;
        if (!rel) return { ok: false, swapped: true, backupPath, serviceChanged: true, reason: 'SERVICE_INSTALL_FAILED' };
        serviceChanged = true;
      }
      return { ok: true, swapped: true, backupPath, serviceChanged };
    },
    startService: () => runCmd('/usr/bin/systemctl', ['start', unit], 20_000).ok,
    clearNewUpgrading: () => {
      const p = join(appDir, '.upgrading');
      if (lstatSync(p, { throwIfNoEntry: false })) unlinkSync(p);
    },
    finalizeBackup: (bPath: string) => {
      // 统一清理旧备份目录内残留的 .upgrading，确保管理员日后人工回退 .r20/.r21/.previous 不会被隐藏标记卡死。
      const oldUpg = join(bPath, '.upgrading');
      if (lstatSync(oldUpg, { throwIfNoEntry: false })) {
        try { unlinkSync(oldUpg); } catch {}
      }
      if (!rotatePrevious) return;
      // 仅在新版验证通过后再轮换 .previous，清理更早一版备份。
      const prevDir = appDir + '.previous';
      const oldPrev = appDir + '.previous.old.' + Date.now();
      try {
        if (lstatSync(prevDir, { throwIfNoEntry: false })) renameSync(prevDir, oldPrev);
        renameSync(bPath, prevDir);
        if (lstatSync(oldPrev, { throwIfNoEntry: false })) rmSync(oldPrev, { recursive: true, force: true });
      } catch { /* 保留 bPath，不破坏已生效新版 */ }
    },
    ensureRollbackPaused: () => {
      const existing = lstatSync(pausedFile, { throwIfNoEntry: false });
      if (existing) return !existing.isSymbolicLink() && existing.isFile() && existing.uid === 0;
      try {
        const fd = openSync(pausedFile, 'wx', 0o600);
        closeSync(fd);
        return true;
      } catch {
        const again = lstatSync(pausedFile, { throwIfNoEntry: false });
        return Boolean(again && !again.isSymbolicLink() && again.isFile() && again.uid === 0);
      }
    },
    restoreFromBackup: (bPath: string, candidateDir: string, serviceChanged?: boolean) => {
      try {
        if (lstatSync(bPath, { throwIfNoEntry: false })?.isDirectory()) {
          if (lstatSync(appDir, { throwIfNoEntry: false })?.isDirectory()) {
            renameSync(appDir, candidateDir);
          }
          renameSync(bPath, appDir);
          const upg = join(appDir, '.upgrading');
          if (lstatSync(upg, { throwIfNoEntry: false })) {
            try { unlinkSync(upg); } catch {}
          }
          if (serviceChanged || (mode === 'manual' && existsSync(join(appDir, 'service')) && !fileEqual(join(appDir, 'service'), serviceFile))) {
            if (!runCmd('/usr/bin/install', ['-m', '644', join(appDir, 'service'), serviceFile], 5000).ok) return false;
            if (!runCmd('/usr/bin/systemctl', ['daemon-reload'], 10_000).ok) return false;
          }
        }
        return true;
      } catch {
        return false;
      }
    },
    resetFailedAndStart: () => {
      const rf = runCmd('/usr/bin/systemctl', ['reset-failed', unit], 5000);
      if (!rf.ok && runCmd('/usr/bin/systemctl', ['show', '-p', 'ActiveState', '--value', unit], 3000).stdout.trim() !== 'inactive') {
        return false;
      }
      return runCmd('/usr/bin/systemctl', ['start', unit], 20_000).ok;
    },
    log: msg => console.error(msg),
  };
}

function stageDownloadedSources(parentDir: string, appDir: string, sources: Record<string, string>): string {
  const dir = mkdtempSync(join(parentDir, '.xyz-ladder-stage.'));
  try {
    mkdirSync(join(dir, 'src'), { mode: 0o755 });
    mkdirSync(join(dir, 'live'), { mode: 0o755 });
    mkdirSync(join(dir, 'ladder'), { mode: 0o755 });
    for (const rel of LADDER_FILES) {
      const full = join(dir, rel);
      writeFileSync(full, sources[rel], { flag: 'wx', mode: 0o644 });
      chmodSync(full, 0o644);
    }
    writeFileSync(join(dir, 'package.json'), '{"type":"module"}\n', { flag: 'wx', mode: 0o644 });
    copyFileSync(join(appDir, 'service'), join(dir, 'service'));
    // 显式赋予 0755/0644 权限（绕开 systemd UMask=0077，确保 xyz-io-ladder 可只读执行）。
    for (const p of [dir, join(dir, 'src'), join(dir, 'live'), join(dir, 'ladder')]) {
      chmodSync(p, 0o755);
    }
    chmodSync(join(dir, 'package.json'), 0o644);
    chmodSync(join(dir, 'service'), 0o644);
    return dir;
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

function parseCliArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k.startsWith('--') && i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      out[k.slice(2)] = argv[++i];
    } else if (k.startsWith('--')) {
      out[k.slice(2)] = 'true';
    }
  }
  return out;
}

async function runCli() {
  if (process.platform !== 'linux' || process.getuid?.() !== 0) {
    throw Error('仅限原机 root 管理员或系统更新单元执行');
  }
  const mode = process.argv[2];
  const args = parseCliArgs(process.argv.slice(mode?.startsWith('--') ? 3 : 2));
  const labDir = args['lab-dir'] ?? DEFAULT_LAB_DIR;
  const appDir = args['app-dir'] ?? DEFAULT_APP_DIR;
  const confDir = args['conf-dir'] ?? DEFAULT_CONF_DIR;
  const stateDir = args['state-dir'] ?? DEFAULT_STATE_DIR;
  const updaterStateDir = args['updater-state-dir'] ?? DEFAULT_UPDATER_STATE_DIR;
  const unit = args.unit ?? DEFAULT_UNIT;
  const serviceFile = args['service-file'] ?? DEFAULT_SERVICE_FILE;
  const waitAttempts = Number(args['wait-attempts'] ?? DEFAULT_WAIT_ATTEMPTS);

  const abortCtl = new AbortController();
  const onTerm = () => abortCtl.abort();
  process.on('SIGTERM', onTerm);
  process.on('SIGINT', onTerm);
  process.on('SIGHUP', onTerm);
  const cleanupSignals = () => {
    process.off('SIGTERM', onTerm);
    process.off('SIGINT', onTerm);
    process.off('SIGHUP', onTerm);
  };

  try {
    if (mode === '--init-state') {
      const version = Number(args.version ?? DEFAULT_LADDER_VERSION);
      if (!Number.isSafeInteger(version) || version < MIN_LADDER_VERSION || version > MAX_VERSION) {
        throw Error('无效的执行器版本号');
      }
      const prev = readUpdaterState(updaterStateDir);
      const treeHash = treeHashFromDir(appDir);
      const nextHighest = Math.max(prev.highest, version);
      // 若之前已通过纯采集通道推进至更高 activeVersion，重跑低版脚本不倒退 activeVersion，仅保持单调。
      const nextActive = prev.activeVersion && prev.activeVersion > version && prev.activeTreeHash === treeHash
        ? prev.activeVersion
        : version;
      saveUpdaterState(updaterStateDir, {
        ...prev,
        highest: nextHighest,
        activeVersion: nextActive,
        activeTreeHash: treeHash,
        lastStatus: 'initialized',
        lastReason: null,
        checkedAt: Date.now(),
      });
      console.log(JSON.stringify({ initialized: true, version: nextActive, highest: nextHighest }));
      return;
    }

    if (mode === '--apply-local') {
      const stageDir = args.stage;
      if (!stageDir || !existsSync(stageDir)) throw Error('缺少本地候选目录');
      const node = findNode(labDir);
      const curSvc = existsSync(join(stageDir, 'service')) ? readFileSync(join(stageDir, 'service'), 'utf8') : '';
      const allowedServices = curSvc ? [
        curSvc,
        curSvc.replace(/^StartLimitIntervalSec=300$/m, 'StartLimitIntervalSec=120').replace(/^StartLimitBurst=10$/m, 'StartLimitBurst=3'),
        curSvc.replace(/^StartLimitIntervalSec=300$/m, 'StartLimitIntervalSec=120').replace(/^StartLimitBurst=10$/m, 'StartLimitBurst=3').replace(/^MemoryMax=384M$/m, 'MemoryMax=256M'),
      ] : undefined;

      // 统一经 switchLadder() 先执行 oldDexStopped + servicePrecheck 后再判同版 noop，严禁绕过服务健康检查提前短路。
      const sameTree = dirsIdentical(stageDir, appDir, true);
      let prior: { label: string; policy: PriorPolicy } | undefined;
      const priorHash = sameTree ? undefined : treeHashFromDir(appDir);
      if (!priorHash) {
        prior = { label: 'noop', policy: 'carry-v2' };
      } else {
        prior = KNOWN_PRIOR_HASHES[priorHash];
        if (!prior) {
          try {
            const st = readUpdaterState(updaterStateDir);
            if (st.activeVersion && st.activeVersion >= MIN_LADDER_VERSION && st.activeTreeHash === priorHash) {
              prior = { label: 'r' + st.activeVersion, policy: 'carry-v2' };
            }
          } catch {}
        }
        if (!prior) {
          throw Error('仅支持从正式 r11、r13–r17、r18、r19、r20、r21 或已登记版本升级，原程序和备份保留');
        }
      }

      const backupPath = sameTree ? '' : `${appDir}.${prior.label}`;
      const ops = createLinuxSwitchOps({
        mode: 'manual',
        labDir,
        appDir,
        confDir,
        stateDir,
        unit,
        serviceFile,
        node,
        backupPath,
        rotatePrevious: false,
        allowedServices,
      });
      const res = await switchLadder(ops, {
        mode: 'manual',
        candidateDir: stageDir,
        priorPolicy: prior.policy,
        priorTreeHash: priorHash,
        allowHolding: prior.policy === 'carry-v2',
        waitAttempts,
        signal: abortCtl.signal,
      });
      if (res.outcome === 'noop') {
        console.log('已安装相同 carry-v2 版本，未重启或修改停新状态。');
        return;
      }
      if (res.outcome === 'upgraded') {
        const hasAdminPaused = ops.hasAdminPausedFlag();
        if (hasAdminPaused) {
          console.log('carry-v2（carry-v3.5）已生效，保留管理员停新状态。');
        } else if (res.holding) {
          console.log('carry-v2（carry-v3.5）已带仓无损生效并恢复运行。3 分钟冷预热期间禁开新仓，正常平仓与风控照常执行。');
        } else {
          console.log('carry-v2（carry-v3.5）已生效，恢复原有运行状态。先积累至少 30 组、跨 3 分钟的新行情。');
        }
        return;
      }
      if (res.outcome === 'rolled-back') {
        console.error(res.rollbackHealthy
          ? '已恢复旧程序，保持停新，请核对执行器状态。'
          : '旧程序尚未完成暂停核账，请检查服务，保留暂停');
        process.exitCode = 1;
        return;
      }
      throw Error('升级未执行，原因 ' + res.reason);
    }

    // 默认模式：定时签名通道自动检查与升级（xyz-io-ladder-update.service）。
    const node = findNode(labDir);
    const parentDir = dirname(appDir);
    const result = await updateCycle({
      readState: () => readUpdaterState(updaterStateDir),
      writeState: s => saveUpdaterState(updaterStateDir, s),
      currentTreeHash: () => treeHashFromDir(appDir),
      hasUpgradingMarker: () => Boolean(lstatSync(join(appDir, '.upgrading'), { throwIfNoEntry: false })),
      stageCandidate: sources => stageDownloadedSources(parentDir, appDir, sources),
      cleanupStage: dir => { if (existsSync(dir)) rmSync(dir, { recursive: true, force: true }); },
      runSwitch: async (candidateDir, version) => {
        const backupPath = `${appDir}.rollback.${version}.${Date.now()}`;
        const ops = createLinuxSwitchOps({
          mode: 'auto',
          labDir,
          appDir,
          confDir,
          stateDir,
          unit,
          serviceFile,
          node,
          backupPath,
          rotatePrevious: true,
        });
        return switchLadder(ops, {
          mode: 'auto',
          candidateDir,
          priorPolicy: 'carry-v2',
          allowHolding: true,
          waitAttempts,
          signal: abortCtl.signal,
        });
      },
    });
    console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
  } finally {
    cleanupSignals();
  }
}

if (import.meta.main) {
  runCli().catch(err => {
    console.error(err instanceof Error ? err.message : '执行器更新异常');
    process.exitCode = 1;
  });
}
