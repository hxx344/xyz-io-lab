import assert from 'node:assert/strict';
import test from 'node:test';
import type { ReferenceEvent, ReferenceSample } from '../src/reference-types.ts';
import { replayReference } from '../src/reference-replay.ts';

const sample = (t: number, a = 100, b = 100, other: Partial<ReferenceSample> = {}): ReferenceSample => ({
  aDepthAt: t, bDepthAt: t,
  symbol: 'xyz:NVDA|entropy:NVDA', t, receivedAt: t, decisionAt: t, ratio: 1,
  aAt: t, aIndex: a, aBid0: a, aAsk0: a, aBid1k: a, aAsk1k: a,
  bAt: t, bIndex: b, bBid0: b, bAsk0: b, bBid1k: b, bAsk1k: b,
  ...other,
});
const event = (at: number, before: number, after: number, reduceOnly: boolean | null = false): ReferenceEvent =>
  ({ symbol: 'NVDA', at, before, after, reduceOnly, aPrice: 100, bPrice: 100 });
const run = (override: Partial<Parameters<typeof replayReference>[0]>) => replayReference({
  symbol: 'NVDA', from: 100, to: 500, delayMs: 10, maxAgeMs: 200, clipUsd: 300, feeBps: 0, slipBps: 0,
  mode: 'inventory', funding: [], events: [event(100, 0, 1)], samples: [sample(110), sample(300)], ...override,
});
function near(value: number | null, expected: number) {
  assert.ok(value !== null && Math.abs(value - expected) < 1e-9, `${value} ≠ ${expected}`);
}

test('旧仓减仓、只减仓、标志未知不能新开，纯方向基线能暴露误开', () => {
  for (const mode of ['inventory', 'guarded'] as const) {
    for (const e of [event(100, -2, -1), event(100, 2, 0, true), event(100, 0, 1, true), event(100, 0, -1, null)]) {
      assert.equal(run({ mode, events: [e] }).entries, 0);
    }
    const r = run({ mode, events: [event(100, 1, 2), event(290, 2, 1, true)], samples: [sample(110), sample(300, 97)] });
    assert.equal(r.closed, 1);
    assert.equal(r.netUsd, -9, '价差门槛不能拦截减仓');
  }
  assert.equal(run({ mode: 'direction', events: [event(100, -2, 0, true)] }).entries, 1);
});

test('同帧多个分笔只占一片，已归零不追开，明确翻仓才先平后开', () => {
  const events = [event(100, 0, 1), event(101, 1, 3), event(120, 3, 4)];
  const samples = [sample(140), sample(200), sample(320, 98)];
  assert.equal(run({ events, samples }).endQty, 3);
  assert.equal(run({ events: [...events, event(130, 4, 0, true)], samples }).entries, 0);
  const lagging = run({ events: [event(100, 0, 1), event(115, 1, 0)], samples: [sample(130, 100, 100, { bAt: 122 }), sample(300)] });
  assert.equal(lagging.entries, 0, '已知目标归零但慢腿还未更新，不能追前一个开仓信号');
  const flip = run({ events: [...events, event(180, 4, -1)], samples });
  assert.deepEqual([flip.entries, flip.closed, flip.endQty, flip.forcedExit, flip.netUsd], [2, 1, -3, true, 6]);
  const unknown = run({ events: [...events, event(180, 4, -1, null)], samples });
  assert.deepEqual([unknown.entries, unknown.closed, unknown.endQty], [1, 1, 0]);
  const capped = run({ events: [...events, event(180, 4, -1)], samples, clipUsd: 600 });
  assert.deepEqual([capped.entries, capped.closed, capped.insufficientDepth, capped.netUsd], [1, 1, 1, null]);
});

test('价差恶化门槛按方向比价，2bp 边界可开，拒绝翻仓新片仍平旧片', () => {
  const guarded = (a: number, side: number) => run({ mode: 'guarded', events: [event(100, 0, side)], samples: [sample(110, a)] });
  assert.equal(guarded(100.02, 1).entries, 1);
  assert.equal(guarded(100.03, 1).rejectedOpens, 1);
  assert.equal(guarded(99.97, -1).rejectedOpens, 1);
  const r = run({ mode: 'guarded', events: [event(100, 0, 1), event(290, 1, -1)], samples: [sample(110), sample(300, 99)] });
  assert.deepEqual([r.entries, r.closed, r.rejectedOpens, r.netUsd], [1, 1, 1, -3]);
});

test('延迟后双腿都更新才用第一帧深度，费用和滑点覆盖四次成交，回撤计入未平仓波动', () => {
  const r = run({
    events: [{ ...event(100, 0, 1), aPrice: 1 }, event(290, 1, 0, true)], feeBps: 2, slipBps: 1,
    samples: [sample(109, 50), sample(110, 50, 100, { bAt: 109 }), sample(111, 99, 100, { aAsk1k: 100 }),
      sample(200, 96), sample(300, 104, 100, { aBid1k: 103, bAsk1k: 101 })],
  });
  const volume = 3 * (100 + 100 + 103 + 101);
  near(r.grossUsd, 6);
  near(r.feesUsd, volume * 0.0002);
  near(r.slippageUsd, volume * 0.0001);
  near(r.netUsd, 6 - volume * 0.0003);
  near(r.maxDrawdownUsd, 12 + 3 * (200 + 196) * 0.0003);
});

test('窗口外成交、订单和行情不可见；期末只用最后可信的对手盘并计退出成本', () => {
  const events = [event(99, -1, 0), event(100, 0, 1), event(491, 1, 0), event(500, 0, -1)];
  const r = run({ events, feeBps: 1, samples: [sample(110), sample(300, 99, 100, { aBid1k: 98 }),
    sample(490, 200, 100, { decisionAt: 500 }), sample(500, 200)] });
  assert.deepEqual([r.signals, r.pendingSignals, r.closed, r.endQty, r.forcedExit, r.terminalAt], [1, 1, 0, 3, true, 300]);
  near(r.netUsd, -6 - 3 * 398 * 0.0001);
  for (const samples of [[sample(110), sample(299)], [sample(110), sample(300), sample(400, 99, 100, { bAsk1k: null })]]) {
    const missing = run({ samples });
    assert.deepEqual([missing.endQty, missing.forcedExit, missing.matchedNetUsd, missing.netUsd], [3, false, null, null]);
  }
});

test('错标的、错乘数、深度缺失、倒挂、过期、逆序或断链不造出有效收益', () => {
  for (const s of [sample(110, 100, 100, { symbol: 'xyz:NVDA|entropy:AMD' }), sample(110, 100, 100, { ratio: 2 }),
    sample(110, 100, 100, { aAsk1k: null }), sample(110, 100, 100, { aAsk1k: 99 }),
    sample(110, 100, 100, { bAt: 111 }), sample(311, 100, 100, { aAt: 110 }), sample(311)]) {
    const r = run({ samples: [s] });
    assert.deepEqual([r.entries, r.missedSignals, r.netUsd], [0, 1, null]);
  }
  const reversed = run({ events: [event(180, 0, 1)], samples: [sample(200, 100, 100, { aAt: 150 }), sample(190)] });
  assert.equal(reversed.entries, 0);
  const late = run({ samples: [sample(300, 100, 100, { bAsk1k: null }), sample(110)] });
  assert.equal(late.entries, 0, '坏帧之后不能按更早的报价成交');
  const broken = run({ events: [event(100, 1, 0), event(290, 2, 3)] });
  assert.deepEqual([broken.brokenChain, broken.entries, broken.netUsd], [1, 0, null]);
  const baseline = run({ mode: 'direction', events: [event(100, 0, 1), event(180, 1, 0), event(290, 2, 3)],
    samples: [sample(110), sample(200), sample(300)] });
  assert.deepEqual([baseline.entries, baseline.closed, baseline.netUsd], [1, 1, null]);
  const gap = run({ samples: [sample(110), sample(400)] });
  assert.deepEqual([gap.heldGaps, gap.netUsd, gap.maxDrawdownUsd], [1, null, null]);
  assert.throws(() => run({ clipUsd: 1_001 }), RangeError);
});

test('坏帧的有效腿独立防回退，持有期间按最早确认时间计算空窗', () => {
  for (const field of ['aAt', 'bAt', 'aDepthAt', 'bDepthAt']) {
    const result = run({ to: 400, samples: [sample(170, 105, 100, { bAsk1k: null }),
      sample(180, 100, 100, { [field]: 110 }), sample(380, 105)] });
    assert.deepEqual([result.entries, result.invalidSamples, result.netUsd], [0, 2, null]);
  }
  const gap = run({ to: 400, samples: [sample(250, 100, 100, { aAt: 110 }), sample(380, 102)] });
  assert.deepEqual([gap.heldGaps, gap.netUsd], [1, null]);
});

test('顶档刷新不能为历史深度背书，缺深度时间仅保留片段估计', () => {
  const legacy = run({ samples: [sample(110, 100, 100, { aDepthAt: undefined }), sample(300)] });
  assert.deepEqual([legacy.unverifiedDepth, legacy.matchedNetUsd, legacy.netUsd], [1, 0, null]);
  for (const bDepthAt of [109, 311]) {
    const result = run({ samples: [sample(310, 100, 100, { bDepthAt })] });
    assert.deepEqual([result.entries, result.invalidSamples, result.netUsd], [0, 1, null]);
  }
});

test('整点只为旧仓结算，按实际小时费率和不晚于整点的名义额计，缺行或冲突留空', () => {
  const h = 3_600_000, rate = { at: h, aRate: 0.001, bRate: -0.002 };
  const window = {
    from: h - 50, to: h + 100, events: [event(h - 40, 0, -1), event(h - 10, -1, 0, true)],
    samples: [sample(h - 20), sample(h, 100, 100, { aIndex: 110, bIndex: null })],
  };
  const r = run({ ...window, funding: [rate, { ...rate, at: h * 2 }] });
  assert.deepEqual([r.fundingHours, r.midpointFundingHours, r.closed], [1, 1, 1]);
  near(r.netUsd, 3 * (110 * 0.001 + 100 * 0.002));
  for (const funding of [[], [rate, rate], [{ ...rate, at: h + 1 }]]) {
    const missing = run({ ...window, funding });
    assert.deepEqual([missing.missingFunding, missing.matchedNetUsd, missing.netUsd], [1, null, null]);
  }
  const late = run({ ...window, samples: [sample(h - 20), sample(h + 1, 100, 100, { aIndex: 999 })], funding: [rate] });
  near(late.netUsd, 0.9);
  const gap = run({ ...window, samples: [sample(h - 20), sample(h - 1, 100, 100, { bAsk1k: null }), sample(h + 1)], funding: [rate] });
  assert.deepEqual([gap.missingFunding, gap.matchedNetUsd], [1, null]);
  const openedAtHour = run({ ...window, events: [event(h - 10, 0, 1)] });
  assert.deepEqual([openedAtHour.fundingHours, openedAtHour.netUsd], [0, 0]);
  const beforeHour = run({ ...window, to: h });
  assert.deepEqual([beforeHour.fundingHours, beforeHour.forcedExit, beforeHour.netUsd], [0, true, 0]);
});

test('多小时持仓逐时计费，末小时即使没有信号仍然结算', () => {
  const h = 3_600_000;
  const window = { to: h * 2 + 100, maxAgeMs: h, samples: [sample(110), sample(h), sample(2 * h - 1)] };
  const rates = [{ at: h, aRate: 0.001, bRate: 0 }, { at: 2 * h, aRate: 0, bRate: 0.003 }];
  const r = run({ ...window, funding: rates });
  assert.deepEqual([r.fundingHours, r.forcedExit], [2, true]);
  near(r.netUsd, 0.6);
  near(r.maxDrawdownUsd, 0.3);
  assert.equal(run({ ...window, funding: rates.slice(0, 1) }).netUsd, null);
});
