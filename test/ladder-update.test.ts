import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { manifest as collectorManifest } from '../tools/lab-update.ts';
import {
  BRANCH, baselineDigest, channelUrl, COLLECTOR_FILES, isFundingSettleWindow,
  KNOWN_PRIOR_HASHES, LADDER_FILES, ladderManifest, MAX_ENVELOPE_BYTES, MAX_MANIFEST_BODY_BYTES,
  parseLadderReport, rawBase, runLadderSelfTest, sha, switchLadder,
  treeHashFromHashes, treeHashFromSources, updateCycle, verifyDiagMatchesReport,
  type Envelope, type LiveReport, type PriorPolicy, type StoreDiag, type SwitchOps, type UpdaterState,
} from '../tools/ladder-update.ts';

const COMMIT_A = 'a'.repeat(40);
const COMMIT_B = 'b'.repeat(40);

function makeDualChannel(
  version: number,
  commit: string,
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'],
  opts: { ladderTag?: string; collectorTag?: string; mutateBody?: (obj: Record<string, unknown>) => void } = {},
) {
  const cTag = opts.collectorTag ?? ('v' + version);
  const lTag = opts.ladderTag ?? ('v' + version);
  const collectorSources: Record<string, string> = {};
  for (const name of COLLECTOR_FILES) {
    collectorSources[name] = `// ${name} ${cTag}\n`;
  }
  const ladderSources: Record<string, string> = {};
  for (const rel of LADDER_FILES) {
    ladderSources[rel] = rel.startsWith('src/')
      ? collectorSources[rel.slice(4)]
      : `// ${rel} ${lTag}\n`;
  }
  const hashes = Object.fromEntries(COLLECTOR_FILES.map(n => [n, sha(collectorSources[n])]));
  const ladderHashes = Object.fromEntries(LADDER_FILES.map(rel => [rel, sha(ladderSources[rel])]));
  const obj: Record<string, unknown> = {
    channel: BRANCH,
    commit,
    version,
    hashes,
    ladder: { hashes: ladderHashes },
  };
  opts.mutateBody?.(obj);
  const body = JSON.stringify(obj);
  const envelope: Envelope = {
    body,
    signature: sign(null, Buffer.from(body), privateKey).toString('base64'),
  };
  return { envelope, collectorSources, ladderSources, hashes, ladderHashes };
}

function makeReport(overrides: Partial<LiveReport> = {}): LiveReport {
  const now = overrides.at ?? 1_800_000_900_000;
  return {
    schema: 1,
    at: now,
    symbol: 'NVDA',
    state: 'holding',
    reason: 'ready',
    checkedAt: now - 500,
    rolling: { policy: 'carry-v2' },
    side: 'sellXyz',
    layers: 3,
    cycles: 7,
    xyzQty: -0.27,
    ioQty: 0.27,
    cashUsdc: 0.1234,
    feeUsdc: 0.0456,
    fundingUsdc: 0.0123,
    lastAction: 'open',
    lastAt: now - 10_000,
    ...overrides,
  };
}

function makeDiag(report: LiveReport, overrides: Partial<StoreDiag> = {}): StoreDiag {
  return {
    ok: true,
    stop: null,
    action: report.lastAction,
    nonce: report.lastAt,
    cycles: report.cycles,
    hasCycle: report.layers > 0,
    cycleHalt: false,
    hasUncertainGroup: false,
    activeLayers: report.layers,
    cycleSide: report.side,
    wal: {
      exists: false,
      sizeBytes: 0,
      totalLines: 0,
      validLines: 0,
      corruptLines: 0,
      pendingReplayLines: 0,
    },
    ...overrides,
  };
}

function makeSwitchHarness(opts: {
  now?: number;
  priorPolicy?: PriorPolicy;
  initialReport?: LiveReport;
  pausedReport?: LiveReport | null;
  afterReport?: LiveReport | null;
  rollbackReport?: LiveReport | null;
  preDiag?: StoreDiag | null;
  postStopDiag?: StoreDiag | null;
  identical?: boolean;
  selfTestOk?: boolean;
  flattenFlag?: boolean;
  adminPaused?: boolean;
  oldDexStopped?: boolean;
  stampAfter?: string;
  walEmptyAfter?: boolean;
  newStartOk?: boolean;
} = {}) {
  let clock = opts.now ?? (1_800_000_000_000 + 20 * 60_000); // :20 非整点结算窗
  const initialReport = opts.initialReport ?? makeReport({ at: clock, checkedAt: clock - 500, lastAt: clock - 10_000 });
  const events: string[] = [];
  let swapped = false;
  let adminPaused = opts.adminPaused ?? false;
  let oldUpgrading = false;
  let newUpgrading = false;
  let serviceActive = true;
  let rollbackPhase = false;
  let journalStamp = 'dev:100:2048:1000:1000';
  let walEmpty = true;

  const ops: SwitchOps = {
    now: () => clock,
    sleep: async ms => { clock += ms; },
    oldDexStopped: () => opts.oldDexStopped ?? true,
    isServiceActive: () => serviceActive,
    servicePrecheck: () => null,
    treesIdentical: () => opts.identical ?? false,
    hasFlattenFlag: () => opts.flattenFlag ?? false,
    hasAdminPausedFlag: () => adminPaused,
    runSelfTest: () => { events.push('selfTest'); return opts.selfTestOk ?? true; },
    fetchReport: async optsReport => {
      const { phase, since } = optsReport;
      if (phase === 'before') {
        const r = { ...initialReport, at: clock, checkedAt: clock - 200 };
        return parseLadderReport(r, { now: clock, ...optsReport });
      }
      if (phase === 'paused') {
        const src = rollbackPhase
          ? (opts.rollbackReport === undefined ? { ...initialReport, state: 'halted', reason: 'paused' } : opts.rollbackReport)
          : (opts.pausedReport === undefined ? { ...initialReport, state: 'halted', reason: 'paused' } : opts.pausedReport);
        if (!src) return null;
        const r = { ...src, at: clock, checkedAt: Math.max(since, clock) };
        return parseLadderReport(r, { now: clock, ...optsReport });
      }
      const src = opts.afterReport === undefined
        ? { ...initialReport, state: 'halted', reason: 'paused', rolling: { policy: 'carry-v2' } }
        : opts.afterReport;
      if (!src) return null;
      const r = { ...src, at: clock, checkedAt: Math.max(since, clock) };
      return parseLadderReport(r, { now: clock, ...optsReport });
    },
    runDiagnose: (_dir, useFlock) => {
      events.push(useFlock ? 'postStopDiag' : 'preDiag');
      if (useFlock) return opts.postStopDiag === undefined ? makeDiag(initialReport) : opts.postStopDiag;
      return opts.preDiag === undefined ? makeDiag(initialReport) : opts.preDiag;
    },
    markCandidateUpgrading: () => { newUpgrading = true; events.push('markCandidateUpgrading'); },
    acquireOldPause: (priorPolicy) => {
      events.push('acquireOldPause:' + priorPolicy);
      if (priorPolicy !== 'legacy') {
        oldUpgrading = true;
        return { ok: true, release: () => { oldUpgrading = false; events.push('releaseOldPause'); return true; } };
      }
      return { ok: true, release: () => { events.push('releaseLegacyPause'); return true; } };
    },
    stopService: () => { serviceActive = false; events.push('stopService'); return true; },
    verifyStopped: () => !serviceActive,
    journalStamp: () => (swapped && opts.stampAfter ? opts.stampAfter : journalStamp),
    walIsEmpty: () => (swapped && opts.walEmptyAfter !== undefined ? opts.walEmptyAfter : walEmpty),
    swapInCandidate: () => {
      swapped = true;
      events.push('swapInCandidate');
      return { ok: true, swapped: true, backupPath: '/opt/xyz-io-ladder.r20' };
    },
    startService: () => {
      events.push('startService');
      if (swapped && opts.newStartOk === false) return false;
      serviceActive = true;
      return true;
    },
    clearNewUpgrading: () => { newUpgrading = false; events.push('clearNewUpgrading'); },
    finalizeBackup: (b) => { events.push('finalizeBackup:' + b); },
    ensureRollbackPaused: () => { adminPaused = true; rollbackPhase = true; events.push('ensureRollbackPaused'); return true; },
    restoreFromBackup: () => { swapped = false; oldUpgrading = false; events.push('restoreFromBackup'); return true; },
    resetFailedAndStart: () => { serviceActive = true; events.push('resetFailedAndStart'); return true; },
  };
  return {
    ops,
    events,
    state: () => ({ swapped, adminPaused, oldUpgrading, newUpgrading, serviceActive }),
    setJournalStamp: (s: string) => { journalStamp = s; },
    setWalEmpty: (v: boolean) => { walEmpty = v; },
  };
}

test('双清单 Ed25519 验签严格校核 9+19 文件、共享 src 一致性与字节上限，并完全兼容未改动的采集端 lab-update.ts', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const ch = makeDualChannel(22, COMMIT_A, privateKey);
  assert.ok(Buffer.byteLength(ch.envelope.body, 'utf8') <= MAX_MANIFEST_BODY_BYTES,
    `body 长度 ${Buffer.byteLength(ch.envelope.body, 'utf8')} 必须 <= 4096`);
  assert.ok(Buffer.byteLength(JSON.stringify(ch.envelope), 'utf8') <= MAX_ENVELOPE_BYTES,
    `envelope 长度必须 <= 8192`);

  // 旧采集端 manifest() 零改动即可验签并解析 r22 双清单
  const col = collectorManifest(ch.envelope, publicKey);
  assert.equal(col.version, 22);
  assert.equal(Object.keys(col.hashes).length, 9);

  // 执行器 ladderManifest() 验签并校核 19 文件
  const lad = ladderManifest(ch.envelope, publicKey);
  assert.equal(lad.version, 22);
  assert.equal(Object.keys(lad.ladder.hashes).length, 19);

  // 拒绝：错误公钥、版本 < 22、篡改 body、缺少/多余 ladder 文件、共享 src 哈希与采集端不一致
  assert.throws(() => ladderManifest(ch.envelope));
  assert.throws(() => ladderManifest(makeDualChannel(21, COMMIT_A, privateKey).envelope, publicKey));
  assert.throws(() => ladderManifest({ ...ch.envelope, body: ch.envelope.body + ' ' }, publicKey));
  assert.throws(() => ladderManifest(makeDualChannel(22, COMMIT_A, privateKey, {
    mutateBody: o => { delete (o.ladder as { hashes: Record<string, string> }).hashes['ladder/run.ts']; },
  }).envelope, publicKey));
  assert.throws(() => ladderManifest(makeDualChannel(22, COMMIT_A, privateKey, {
    mutateBody: o => { (o.ladder as { hashes: Record<string, string> }).hashes['ladder/extra.ts'] = '0'.repeat(64); },
  }).envelope, publicKey));
  assert.throws(() => ladderManifest(makeDualChannel(22, COMMIT_A, privateKey, {
    mutateBody: o => { (o.ladder as { hashes: Record<string, string> }).hashes['src/reference-replay.ts'] = 'f'.repeat(64); },
  }).envelope, publicKey));
});

test('执行器 19 文件空目录离线自检通过，任意损坏源文件立即拦截', () => {
  const read = (p: string) => readFileSync(p, 'utf8').replaceAll('\r\n', '\n');
  const realSources = Object.fromEntries(LADDER_FILES.map(rel => [rel, read(rel)]));
  const res = runLadderSelfTest(realSources);
  assert.notEqual(res, 'broken');
  assert.equal((res as { ok: true; algoVersion: string }).algoVersion, 'carry-v3.5');

  const broken = { ...realSources, 'ladder/engine.ts': 'syntax error {{{{' };
  assert.equal(runLadderSelfTest(broken), 'broken');
});

test('parseLadderReport 与 verifyDiagMatchesReport 严格识别健康持仓、空仓与各类不安全阻断条件', () => {
  const r = makeReport();
  const parsed = parseLadderReport(r, { now: r.at + 200, phase: 'before', since: 0, policy: 'carry-v2', allowHolding: true });
  assert.ok(parsed && parsed.holding === true);
  assert.equal(verifyDiagMatchesReport(makeDiag(r), parsed!.report), null);

  // 不允许带仓时（如 r11/r17）必须拒绝对冲持仓
  assert.equal(parseLadderReport(r, { now: r.at + 200, phase: 'before', since: 0, policy: 'carry-v2', allowHolding: false }), null);
  // 单腿失衡必须拒绝
  assert.equal(parseLadderReport({ ...r, ioQty: 0.25 }, { now: r.at + 200, phase: 'before', since: 0, policy: 'carry-v2', allowHolding: true }), null);
  // 超过 3 层或方向符号反向必须拒绝
  assert.equal(parseLadderReport({ ...r, layers: 4 }, { now: r.at + 200, phase: 'before', since: 0, policy: 'carry-v2', allowHolding: true }), null);
  assert.equal(parseLadderReport({ ...r, side: 'buyXyz' }, { now: r.at + 200, phase: 'before', since: 0, policy: 'carry-v2', allowHolding: true }), null);
  // attention / checking / stop(loss/partial/uncertain) 必须拒绝
  for (const bad of [
    { state: 'attention', reason: 'external' },
    { state: 'checking', reason: 'checking' },
    { state: 'halted', reason: 'uncertain' },
    { state: 'halted', reason: 'loss' },
    { state: 'halted', reason: 'partial' },
  ]) {
    assert.equal(parseLadderReport({ ...r, ...bad }, { now: r.at + 200, phase: 'before', since: 0, policy: 'carry-v2', allowHolding: true }), null);
  }
  // 诊断阻断：WAL 非空、stop!=null、cycleHalt、未知订单组、层数不符
  assert.equal(verifyDiagMatchesReport(makeDiag(r, { stop: 'uncertain' }), r), 'STOP_ACTIVE');
  assert.equal(verifyDiagMatchesReport(makeDiag(r, { wal: { exists: true, sizeBytes: 12, totalLines: 1, validLines: 1, corruptLines: 0, pendingReplayLines: 1 } }), r), 'WAL_NOT_EMPTY');
  assert.equal(verifyDiagMatchesReport(makeDiag(r, { cycleHalt: true }), r), 'CYCLE_HALT');
  assert.equal(verifyDiagMatchesReport(makeDiag(r, { hasUncertainGroup: true }), r), 'UNCERTAIN_GROUP');
  assert.equal(verifyDiagMatchesReport(makeDiag(r, { activeLayers: 2 }), r), 'HOLDING_MISMATCH');
  assert.equal(verifyDiagMatchesReport(makeDiag(r, { nonce: r.lastAt! - 1 }), r), 'NONCE_MISMATCH');

  // 整点资费敏感窗判定（UTC :58..:05）
  const hourBase = 1_800_000_000_000;
  assert.equal(isFundingSettleWindow(hourBase + 57 * 60_000), false);
  assert.equal(isFundingSettleWindow(hourBase + 58 * 60_000), true);
  assert.equal(isFundingSettleWindow(hourBase + 2 * 60_000), true);
  assert.equal(isFundingSettleWindow(hourBase + 6 * 60_000), false);
});

test('r24 仅手动交接正式 r23 的待结清平仓，先冻结原账本再验证金额，保留管理员停新', async () => {
  const priorTreeHash = Object.keys(KNOWN_PRIOR_HASHES).find(k => KNOWN_PRIOR_HASHES[k].label === 'r23')!;
  const cfg = { mode: 'manual', candidateDir: 'candidate', priorPolicy: 'carry-v2',
    priorTreeHash, allowHolding: true, waitAttempts: 2 } as const;
  const before = makeReport({ state: 'holding', reason: 'settlement', layers: 0, xyzQty: 0, ioQty: 0,
    lastAction: 'close', cashUsdc: null, feeUsdc: null, fundingUsdc: null });
  const frozen = { ...before, state: 'attention', reason: 'paused' };
  const verified = { ...before, state: 'halted', reason: 'paused', cashUsdc: 0.123, feeUsdc: 0.01, fundingUsdc: -0.001 };
  const diag = makeDiag(before, { hasCycle: true, pendingCloseDigest: 'f'.repeat(64) });
  const data = { initialReport: before, pausedReport: frozen, afterReport: verified, preDiag: diag, postStopDiag: diag };
  const original = makeSwitchHarness(data);
  assert.equal((await switchLadder(original.ops, cfg)).outcome, 'upgraded');
  assert.equal(original.state().adminPaused, false);
  const paused = makeSwitchHarness({ ...data, initialReport: { ...before, state: 'halted', reason: 'paused' }, adminPaused: true });
  assert.equal((await switchLadder(paused.ops, cfg)).outcome, 'upgraded');
  assert.equal(paused.state().adminPaused, true);
  for (const other of [{ ...cfg, mode: 'auto' as const }, { ...cfg, priorTreeHash: 'a'.repeat(64) }]) {
    const h = makeSwitchHarness(data);
    assert.equal((await switchLadder(h.ops, other)).outcome, 'deferred');
    assert.ok(!h.events.includes('stopService'));
  }
  for (const override of [
    { initialReport: { ...before, xyzQty: 0.001 } },
    { initialReport: { ...before, reason: 'unknown' } },
    { initialReport: { ...before, cashUsdc: 0 } },
    { initialReport: { ...before, side: null } },
    { initialReport: { ...before, lastAction: 'reduce' as const } },
    { pausedReport: { ...frozen, cycles: 8 } },
    { pausedReport: { ...frozen, state: 'halted' } },
    { flattenFlag: true }, { preDiag: { ...diag, stop: 'uncertain' } },
    { preDiag: { ...diag, wal: { ...diag.wal, sizeBytes: 1 } } },
    { preDiag: { ...diag, hasUncertainGroup: true } },
    { postStopDiag: { ...diag, pendingCloseDigest: 'e'.repeat(64) } },
    { postStopDiag: { ...diag, activeLayers: 1 } },
  ]) {
    const h = makeSwitchHarness({ ...data, ...override });
    assert.equal((await switchLadder(h.ops, cfg)).outcome, 'deferred');
    assert.ok(!h.events.includes('swapInCandidate'));
    assert.ok(h.state().serviceActive && !h.state().adminPaused);
  }
  for (const override of [
    { afterReport: { ...verified, fundingUsdc: null } }, { afterReport: { ...verified, state: 'attention' } },
    { afterReport: { ...verified, side: null } }, { afterReport: { ...verified, lastAt: before.lastAt! - 1 } },
    { stampAfter: 'changed' }, { walEmptyAfter: false },
  ]) {
    const h = makeSwitchHarness({ ...data, ...override });
    const result = await switchLadder(h.ops, cfg);
    assert.ok(result.outcome === 'rolled-back' && result.rollbackHealthy);
    assert.ok(h.state().adminPaused && !h.state().swapped && !h.events.includes('clearNewUpgrading'));
  }
});

test('方案 A switchLadder：健康 3 层 sellXyz 带仓无损切换成功，绝不覆写/删除管理员 paused 标记', async () => {
  // 1) 未手动 paused：仅用 .upgrading 切换，成功后清除 .upgrading，admin paused 全程为 false
  const h1 = makeSwitchHarness({ adminPaused: false });
  const r1 = await switchLadder(h1.ops, {
    mode: 'manual', candidateDir: '/tmp/c', priorPolicy: 'carry-v2', allowHolding: true, waitAttempts: 3, waitIntervalMs: 1,
  });
  assert.equal(r1.outcome, 'upgraded');
  assert.equal(r1.holding, true);
  assert.equal(h1.state().adminPaused, false, '正常带仓切换不得写入 /etc/xyz-io-ladder/paused');
  assert.equal(h1.state().newUpgrading, false, '验证通过后必须移除 .upgrading 恢复运行');
  assert.ok(h1.events.includes('preDiag') && h1.events.includes('postStopDiag') && h1.events.includes('clearNewUpgrading'));

  // 2) 管理员已手动 paused：切换成功后原样保留 admin paused
  const h2 = makeSwitchHarness({
    adminPaused: true,
    initialReport: makeReport({ state: 'halted', reason: 'paused' }),
  });
  const r2 = await switchLadder(h2.ops, {
    mode: 'auto', candidateDir: '/tmp/c', priorPolicy: 'carry-v2', allowHolding: true, waitAttempts: 3, waitIntervalMs: 1,
  });
  assert.equal(r2.outcome, 'upgraded');
  assert.equal(h2.state().adminPaused, true, '必须完整保留管理员既有 paused 标记');
  assert.equal(h2.state().newUpgrading, false);
});

test('方案 A switchLadder 阻断边界：WAL 非空、stop、flatten+持仓、整点资费窗、停机前盘面漂移均安全拦截不误写 paused', async () => {
  // 1) flatten 激活且持仓 -> 延后，不中断正在执行的安全平仓
  const hFlat = makeSwitchHarness({ flattenFlag: true });
  const rFlat = await switchLadder(hFlat.ops, {
    mode: 'auto', candidateDir: '/tmp/c', priorPolicy: 'carry-v2', allowHolding: true, waitAttempts: 2, waitIntervalMs: 1,
  });
  assert.deepEqual(rFlat, { outcome: 'deferred', reason: 'FLATTEN_IN_PROGRESS' });
  assert.equal(hFlat.state().swapped, false);
  assert.equal(hFlat.state().adminPaused, false);

  // 2) 自动模式持仓遇整点资费结算窗 (:59) -> 延后；空仓遇 (:59) -> 正常放行
  const settleNow = 1_800_000_000_000 + 59 * 60_000;
  const hWin = makeSwitchHarness({ now: settleNow });
  const rWin = await switchLadder(hWin.ops, {
    mode: 'auto', candidateDir: '/tmp/c', priorPolicy: 'carry-v2', allowHolding: true, waitAttempts: 2, waitIntervalMs: 1,
  });
  assert.deepEqual(rWin, { outcome: 'deferred', reason: 'FUNDING_SETTLE_WINDOW' });

  const flatReport = makeReport({ at: settleNow, checkedAt: settleNow - 200, state: 'watching', layers: 0, side: null, xyzQty: 0, ioQty: 0, lastAt: settleNow - 5000 });
  const hWinFlat = makeSwitchHarness({ now: settleNow, initialReport: flatReport });
  const rWinFlat = await switchLadder(hWinFlat.ops, {
    mode: 'auto', candidateDir: '/tmp/c', priorPolicy: 'carry-v2', allowHolding: true, waitAttempts: 2, waitIntervalMs: 1,
  });
  assert.equal(rWinFlat.outcome, 'upgraded');
  assert.equal(rWinFlat.holding, false);

  // 3) 停机前旧版（如 r20）偶发平仓导致 postStopDiag 层数漂移 -> 中止切换、清理 .upgrading 并重启旧版、绝不写 paused
  const baseRep = makeReport();
  const hDrift = makeSwitchHarness({
    initialReport: baseRep,
    postStopDiag: makeDiag(baseRep, { activeLayers: 2, nonce: baseRep.lastAt! + 500 }),
  });
  const rDrift = await switchLadder(hDrift.ops, {
    mode: 'manual', candidateDir: '/tmp/c', priorPolicy: 'carry-v2', allowHolding: true, waitAttempts: 2, waitIntervalMs: 1,
  });
  assert.equal(rDrift.outcome, 'deferred');
  assert.match(rDrift.reason, /^DRIFT_BEFORE_STOP_/);
  assert.equal(hDrift.state().swapped, false);
  assert.equal(hDrift.state().serviceActive, true, '停机前漂移必须立刻重启旧服务');
  assert.equal(hDrift.state().adminPaused, false, '未发生切换绝不可写入管理员 paused');
  assert.equal(hDrift.state().oldUpgrading, false);

  // 4) 候选离线自检失败 -> rejected，不触碰运行中的旧服务
  const hBadSelf = makeSwitchHarness({ selfTestOk: false });
  const rBadSelf = await switchLadder(hBadSelf.ops, {
    mode: 'auto', candidateDir: '/tmp/c', priorPolicy: 'carry-v2', allowHolding: true, waitAttempts: 2, waitIntervalMs: 1,
  });
  assert.deepEqual(rBadSelf, { outcome: 'rejected', reason: 'SELF_TEST_FAILED' });
  assert.equal(hBadSelf.events.includes('stopService'), false);
});

test('方案 A switchLadder 切换后异常自动回滚：新版崩溃、基线不符或意外改写 state.json 均立即回滚旧版并保持停新', async () => {
  // 1) 新版启动崩溃
  const hCrash = makeSwitchHarness({ newStartOk: false });
  const rCrash = await switchLadder(hCrash.ops, {
    mode: 'auto', candidateDir: '/tmp/c', priorPolicy: 'carry-v2', allowHolding: true, waitAttempts: 2, waitIntervalMs: 1,
  });
  assert.deepEqual(rCrash, { outcome: 'rolled-back', reason: 'NEW_START_FAILED', rollbackHealthy: true });
  assert.equal(hCrash.state().swapped, false);
  assert.equal(hCrash.state().adminPaused, true);
  assert.equal(hCrash.state().serviceActive, true);

  // 2) 新版核账基线（cashUsdc/xyzQty/layers）不符 -> 自动回滚
  const baseRep = makeReport();
  const hMismatch = makeSwitchHarness({
    initialReport: baseRep,
    afterReport: { ...baseRep, state: 'halted', reason: 'paused', xyzQty: -0.18, ioQty: 0.18, layers: 2 },
  });
  const rMismatch = await switchLadder(hMismatch.ops, {
    mode: 'manual', candidateDir: '/tmp/c', priorPolicy: 'carry-v2', allowHolding: true, waitAttempts: 2, waitIntervalMs: 1,
  });
  assert.deepEqual(rMismatch, { outcome: 'rolled-back', reason: 'NEW_BASELINE_MISMATCH', rollbackHealthy: true });
  assert.equal(hMismatch.state().adminPaused, true);
  assert.equal(hMismatch.state().swapped, false);

  // 3) 新版在冻结验证期非法改写 state.json -> 自动回滚
  const hMut = makeSwitchHarness({ stampAfter: 'dev:100:2049:9999:9999' });
  const rMut = await switchLadder(hMut.ops, {
    mode: 'auto', candidateDir: '/tmp/c', priorPolicy: 'carry-v2', allowHolding: true, waitAttempts: 2, waitIntervalMs: 1,
  });
  assert.deepEqual(rMut, { outcome: 'rolled-back', reason: 'STATE_MODIFIED_DURING_VERIFY', rollbackHealthy: true });
  assert.equal(hMut.state().adminPaused, true);
  assert.equal(hMut.state().swapped, false);
});

test('updateCycle 自动通道演进：防降级、纯采集升级免重启、下载篡改拦截、故障回滚不循环重跑与延迟恢复', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const ch22 = makeDualChannel(22, COMMIT_A, privateKey, { collectorTag: 'c22', ladderTag: 'l22' });
  const ch23CollectorOnly = makeDualChannel(23, COMMIT_B, privateKey, { collectorTag: 'c22', ladderTag: 'l22' }); // 19 个执行器文件完全不变
  const ch24NewLadder = makeDualChannel(24, COMMIT_B, privateKey, { collectorTag: 'c24', ladderTag: 'l24' });
  const ch25Broken = makeDualChannel(25, COMMIT_A, privateKey, { collectorTag: 'c25', ladderTag: 'l25' });

  let state: UpdaterState = {
    highest: 22,
    activeVersion: 22,
    activeCommit: COMMIT_A,
    activeTreeHash: treeHashFromSources(ch22.ladderSources),
  };
  let currentTree = treeHashFromSources(ch22.ladderSources);
  let switchCalls = 0;
  let downloadedUrls: string[] = [];

  const mkGet = (ch: ReturnType<typeof makeDualChannel>, tamperRel?: string) => async (url: string) => {
    downloadedUrls.push(url);
    if (url === channelUrl) return JSON.stringify(ch.envelope);
    const prefix = rawBase + (JSON.parse(ch.envelope.body) as { commit: string }).commit + '/';
    assert.ok(url.startsWith(prefix));
    const rel = url.slice(prefix.length);
    if (tamperRel === rel) return '// tampered\n';
    return ch.ladderSources[rel];
  };

  const runWith = (
    ch: ReturnType<typeof makeDualChannel>,
    runSwitch: (dir: string, v: number) => Promise<Awaited<ReturnType<typeof switchLadder>>>,
    tamperRel?: string,
  ) => updateCycle({
    key: publicKey,
    now: () => 1_800_000_900_000,
    get: mkGet(ch, tamperRel),
    readState: () => ({ ...state }),
    writeState: s => { state = s; },
    currentTreeHash: () => currentTree,
    stageCandidate: () => '/tmp/stage',
    cleanupStage: () => {},
    runSwitch: async (d, v) => { switchCalls++; return runSwitch(d, v); },
  });

  // 1) 同版与降级严禁触发下载或切换
  const same = await runWith(ch22, async () => ({ outcome: 'noop', reason: 'UNCHANGED' }));
  assert.equal(same.status, 'current');
  assert.equal(switchCalls, 0);
  assert.deepEqual(downloadedUrls, [channelUrl]);

  // 2) 仅改采集端（执行器 19 文件树哈希未变）：推进 highest=23，零文件下载，零服务重启
  downloadedUrls = [];
  const collectorOnly = await runWith(ch23CollectorOnly, async () => { throw Error('不应重启'); });
  assert.equal(collectorOnly.status, 'unchanged');
  assert.equal(collectorOnly.version, 23);
  assert.equal(state.highest, 23);
  assert.equal(switchCalls, 0);
  assert.deepEqual(downloadedUrls, [channelUrl]);

  // 3) 下载篡改文件：验哈希拦截，绝不调用 switchLadder，不推进 highest
  const tampered = await runWith(ch24NewLadder, async () => { throw Error('篡改文件不应切换'); }, 'ladder/engine.ts');
  assert.equal(tampered.status, 'update-unavailable');
  assert.equal(state.highest, 23);
  assert.equal(switchCalls, 0);

  // 4) 新版因整点窗口 deferred：不推进 highest，下一周期自动重试并成功升级
  const def = await runWith(ch24NewLadder, async () => ({ outcome: 'deferred', reason: 'FUNDING_SETTLE_WINDOW' }));
  assert.equal(def.status, 'deferred');
  assert.equal(state.highest, 23);
  const up = await runWith(ch24NewLadder, async () => {
    currentTree = treeHashFromHashes(ch24NewLadder.ladderHashes);
    return { outcome: 'upgraded', holding: true, baseline: baselineDigest(makeReport()), backupPath: '/opt/xyz-io-ladder.previous' };
  });
  assert.equal(up.status, 'upgraded');
  assert.equal(up.version, 24);
  assert.equal(state.highest, 24);
  assert.equal(state.activeVersion, 24);

  // 5) 新版 r25 切后失败自动回滚 -> 推进 highest=25，下一 5 分钟周期直接 ignored 不再反复激活故障版
  const rb = await runWith(ch25Broken, async () => ({ outcome: 'rolled-back', reason: 'NEW_BASELINE_MISMATCH', rollbackHealthy: true }));
  assert.equal(rb.status, 'rolled-back');
  assert.equal(rb.ok, false);
  assert.equal(state.highest, 25);
  assert.equal(state.activeVersion, 24);

  const nextTick = await runWith(ch25Broken, async () => { throw Error('故障版不得再次拉起'); });
  assert.equal(nextTick.status, 'ignored');
  assert.equal(nextTick.version, 24);
});

test('R3 P0-2 / P0-3 回归：换目录后 unit 安装失败必须走 rollback、SIGTERM 中断分阶段恢复、悬空 .upgrading 绝不短路 unchanged', async () => {
  // 1) P0-2：swapInCandidate 已切入新版目录但 install/daemon-reload 失败 -> 必须 rollback（写 paused、还原备份），绝不删 .upgrading 直接起新版
  const hSwapErr = makeSwitchHarness();
  let rollbackCalled = false;
  hSwapErr.ops.swapInCandidate = () => ({ ok: false, swapped: true, backupPath: '/opt/xyz-io-ladder.r20', serviceChanged: true, reason: 'SERVICE_INSTALL_FAILED' });
  const origRestore = hSwapErr.ops.restoreFromBackup;
  hSwapErr.ops.restoreFromBackup = (b, c, sc) => { rollbackCalled = true; assert.equal(sc, true); return origRestore(b, c, sc); };
  const rSwapErr = await switchLadder(hSwapErr.ops, {
    mode: 'manual', candidateDir: '/tmp/c', priorPolicy: 'carry-v2', allowHolding: true, waitAttempts: 2, waitIntervalMs: 1,
  });
  assert.deepEqual(rSwapErr, { outcome: 'rolled-back', reason: 'SERVICE_INSTALL_FAILED', rollbackHealthy: true });
  assert.equal(rollbackCalled, true);
  assert.equal(hSwapErr.state().adminPaused, true);
  assert.equal(hSwapErr.events.includes('clearNewUpgrading'), false);

  // 2) P0-3a：停机前（paused-old）收到 SIGTERM/Abort -> 清理旧 .upgrading，返回 deferred，绝不写 admin paused
  const acPre = new AbortController();
  const hPreAbort = makeSwitchHarness({ pausedReport: null });
  hPreAbort.ops.sleep = async () => { acPre.abort(); };
  const rPreAbort = await switchLadder(hPreAbort.ops, {
    mode: 'auto', candidateDir: '/tmp/c', priorPolicy: 'carry-v2', allowHolding: true, waitAttempts: 5, waitIntervalMs: 10, signal: acPre.signal,
  });
  assert.deepEqual(rPreAbort, { outcome: 'deferred', reason: 'INTERRUPTED_PRE_STOP' });
  assert.equal(hPreAbort.state().oldUpgrading, false);
  assert.equal(hPreAbort.state().adminPaused, false);

  // 3) P0-3b：换目录启动新版验证期收到 SIGTERM/Abort -> 触发完整自动回滚并核实旧版恢复
  const acPost = new AbortController();
  const hPostAbort = makeSwitchHarness({ afterReport: null });
  const origSleep = hPostAbort.ops.sleep;
  hPostAbort.ops.sleep = async (ms, sig) => {
    if (hPostAbort.state().swapped) acPost.abort();
    await origSleep(ms, sig);
  };
  const rPostAbort = await switchLadder(hPostAbort.ops, {
    mode: 'auto', candidateDir: '/tmp/c', priorPolicy: 'carry-v2', allowHolding: true, waitAttempts: 5, waitIntervalMs: 10, signal: acPost.signal,
  });
  assert.deepEqual(rPostAbort, { outcome: 'rolled-back', reason: 'INTERRUPTED_AFTER_SWAP', rollbackHealthy: true });
  assert.equal(hPostAbort.state().swapped, false);
  assert.equal(hPostAbort.state().adminPaused, true);

  // 4) P0-3c：appDir 存在悬空 .upgrading 时，updateCycle 即使 treeHash 相同也绝不可走 unchanged 短路推进 highest
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const ch23 = makeDualChannel(23, COMMIT_B, privateKey, { collectorTag: 'c22', ladderTag: 'l22' });
  let st: UpdaterState = { highest: 22, activeVersion: 22, activeCommit: COMMIT_A };
  const resDangling = await updateCycle({
    key: publicKey,
    now: () => 1_800_000_900_000,
    get: async () => JSON.stringify(ch23.envelope),
    readState: () => ({ ...st }),
    writeState: s => { st = s; },
    currentTreeHash: () => treeHashFromSources(ch23.ladderSources),
    hasUpgradingMarker: () => true,
    stageCandidate: () => '/tmp/stage',
    cleanupStage: () => {},
    runSwitch: async () => { throw Error('不应进入 switch'); },
  });
  assert.equal(resDangling.status, 'deferred');
  assert.equal(resDangling.reason, 'DANGLING_UPGRADING_MARKER');
  assert.equal(st.highest, 22, '存在悬空 .upgrading 时绝不可推进 highest');
});
