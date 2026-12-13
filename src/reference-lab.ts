// Node 24.15+。服务器只运行 --self-test 与 --observe，本地可对导入的 JSONL 做回放。
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { readHistory, readRates } from './reference-history.ts';
import { analyzeInventory } from './reference-inventory.ts';
import { observe } from './reference-observe.ts';
import {
  CARRY_ALGO_VERSION, carryV2Costs, carryV2DynamicLimitBps, carryV2FundingCushion,
  createCarryV2Shadow, replayReference,
} from './reference-replay.ts';
import { observeTiming, startCapture } from './reference-capture.ts';
import { ReferenceDataError, type LiveBookTick, type ReferenceSample } from './reference-types.ts';

function address(value?: string) {
  if (!value || !/^0x[0-9a-fA-F]{40}$/.test(value)) throw Error('公开地址无效');
  return value;
}

async function selfTest() {
  if (typeof startCapture !== 'function') throw Error('缺少常驻采集入口');
  const fill = { at: 100, pos: 0, qty: 1, tid: 1, oid: 1, price: 100, realizedPnlUsd: 0, feeUsd: 0, reduceOnly: false };
  const { events } = analyzeInventory([{ ...fill, coin: 'xyz:TEST', side: 'buy' }, { ...fill, coin: 'io:TEST', side: 'sell' }], []);
  const sample = { symbol: 'xyz:TEST|entropy:TEST', t: 110, receivedAt: 110, decisionAt: 110, ratio: 1,
    aAt: 110, bAt: 110, aDepthAt: 110, bDepthAt: 110, aIndex: 100, bIndex: 100, aBid0: 100, aAsk0: 100, aBid1k: 100, aAsk1k: 100,
    bBid0: 100, bAsk0: 100, bBid1k: 100, bAsk1k: 100 };
  const r = replayReference({ symbol: 'TEST', samples: [sample], events, funding: [], mode: 'guarded',
    from: 90, to: 120, delayMs: 10, maxAgeMs: 50, clipUsd: 300, feeBps: 1, slipBps: 0 });
  if (r.entries !== 1 || !r.forcedExit || r.netUsd !== -0.12) throw Error('离线回放失败');
  const empty = await observe({ reference: '0x' + '1'.repeat(40) }, async () => []);
  if (!empty.readOnly || empty.followAllowed || empty.recent.length) throw Error('观察模式自检失败');
  // carry-v2（carry-v3.5）离线确定性自检（零网络、纯只读）
  const costs = carryV2Costs();
  if (Math.abs(costs.rtCashBp - 3.456) > 1e-9 || Math.abs(costs.rtNetBp - 1.2096) > 1e-9) throw Error('carry-v2 费率口径自检失败');
  if (carryV2DynamicLimitBps(2) !== 11 || Math.abs(carryV2DynamicLimitBps(12) - 14.5) > 1e-9 || carryV2DynamicLimitBps(2, undefined, true) !== 20) {
    throw Error('carry-v2 动态限价带宽自检失败');
  }
  const hour = 3_600_000;
  const nearNeg = carryV2FundingCushion(hour - 10 * 60_000, -1.5);
  const farNeg = carryV2FundingCushion(hour - 40 * 60_000, -1.5);
  if (nearNeg.negFundingReliefBp !== 1.5 || nearNeg.imminentFundingBp !== 0 || nearNeg.settleCushionBp !== 0 || farNeg.negFundingReliefBp !== 0) {
    throw Error('carry-v2 资费保护自检失败');
  }
  const shadow = createCarryV2Shadow(['NVDA'], { startedAt: 1_800_000_000_000 });
  const base = 1_800_000_000_000;
  const makeTick = (at: number, ioMid: number): LiveBookTick => ({
    symbol: 'NVDA', observedAt: at, aAt: at, bAt: at, aReceivedAt: at, bReceivedAt: at,
    aBid0: 99.995, aAsk0: 100.005, aBid0Sz: 5, aAsk0Sz: 5, aBid1k: 99.995, aAsk1k: 100.005,
    bBid0: ioMid - 0.005, bAsk0: ioMid + 0.005, bBid0Sz: 5, bAsk0Sz: 5, bBid1k: ioMid - 0.005, bAsk1k: ioMid + 0.005,
    book: 'l2', context: { at, aMark: 100, bMark: ioMid, aOracle: 100, bOracle: ioMid, aFund: 0, bFund: 0,
      aIsolated: false, bIsolated: false, aGrowth: true, bGrowth: true },
  });
  for (let i = 0; i < 32; i++) shadow.onTick(makeTick(base + i * 10_000, 100));
  const spikeAt = base + 320_000;
  shadow.onTick(makeTick(spikeAt, 100.12));
  shadow.onTick(makeTick(spikeAt + 600, 100.12));
  shadow.onTick(makeTick(spikeAt + 800, 100.12));
  shadow.onTick(makeTick(spikeAt + 2_800, 99.98));
  shadow.onTick(makeTick(spikeAt + 3_000, 99.98));
  const sv = shadow.view(spikeAt + 3_000);
  const raw = shadow.exportState();
  const restored = createCarryV2Shadow(['NVDA']);
  if (sv.algoVersion !== CARRY_ALGO_VERSION || sv.ideal.entries < 1 || sv.ideal.naturalCloses < 1
    || sv.conservative.entries < 1 || sv.conservative.naturalCloses < 1 || sv.ideal.expectedRebateUsd <= 0
    || Buffer.byteLength(raw) > 16 * 1024 || !restored.importState(raw)) {
    throw Error('carry-v2 影子引擎自检失败');
  }
  return { readOnly: true };
}

export async function replayWindow(reference: string, dir: string, from: number, to: number, symbols: string[]) {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to <= from || to > Date.now()
    || to - from > 7 * 86400_000 || !symbols.length || symbols.length > 32 || new Set(symbols).size !== symbols.length
    || !symbols.every(s => /^[A-Za-z0-9_.-]{1,32}$/.test(s))) throw Error('回放区间或标的错误');
  const history = await readHistory(address(reference), from, to);
  const { events, summary } = analyzeInventory(history.fills, history.funding);
  const results = [];
  for (const symbol of symbols) {
    const key = 'xyz:' + symbol + '|entropy:' + symbol;
    const file = join(dir, createHash('sha256').update(key).digest('hex') + '.jsonl');
    const samples: ReferenceSample[] = [];
    for await (const line of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
      if (!line.trim()) continue;
      const row = JSON.parse(line);
      if (row.symbol !== key || !Number.isSafeInteger(row.t)) throw Error('样本标的或时间不符');
      if (row.t >= from && row.t < to) samples.push(row);
    }
    const funding = events.some(e => e.symbol === symbol) ? await readRates(symbol, from, to) : [];
    const stat = summary.bySymbol[symbol];
    const variants = [];
    for (const mode of ['direction', 'inventory', 'guarded'] as const) {
      for (const slipBps of [1, 3]) {
        const r = replayReference({ symbol, samples, events, funding, from, to, mode, clipUsd: 300, delayMs: 1000,
          maxAgeMs: 30_000, feeBps: 0.864, slipBps });
        const incomplete = !stat?.fills || stat.chainBreaks || stat.unmatchedFills || history.coverage.fillsStart === 'unknown'
          || (mode !== 'direction' && stat.orders.unknown);
        variants.push({ ...r, slipBps, netUsd: incomplete ? null : r.netUsd, maxDrawdownUsd: incomplete ? null : r.maxDrawdownUsd });
      }
    }
    results.push({ symbol, samples: samples.length, variants });
  }
  return { from, to, coverage: history.coverage, summary, results };
}

if (import.meta.main) {
  const [mode, dir, from, to, symbols] = process.argv.slice(2);
  try {
    let data;
    if (mode === '--self-test') data = await selfTest();
    else {
      const reference = address(process.env.XYZ_REFERENCE);
      const xyz = process.env.XYZ_ACCOUNT ? address(process.env.XYZ_ACCOUNT) : undefined;
      const io = process.env.IO_ACCOUNT ? address(process.env.IO_ACCOUNT) : undefined;
      if (mode === '--observe') {
        const settings = { reference, xyz, io };
        const [market, timing] = await Promise.all([observe(settings), observeTiming(settings)]);
        data = { ...market, timing };
      }
      else if (mode === '--replay') data = await replayWindow(reference, dir, Number(from), Number(to), symbols.split(','));
      else throw Error('未知命令');
    }
    console.log(JSON.stringify({ ok: true, at: Date.now(), data }));
  } catch (err) {
    const upstream = err instanceof ReferenceDataError;
    console.error(upstream ? '交易所暂不可用' : '请核对参数、输入数据和原型版本');
    process.exitCode = upstream ? 75 : 1;
  }
}
