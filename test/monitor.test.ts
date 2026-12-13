import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { monitorPage } from '../src/reference-capture.ts';

function monitorFixture() {
  const script = monitorPage('test').match(/<script nonce="test">([\s\S]+?)<\/script>/)![1];
  const nodes: Record<string, { textContent: string; className: string }> = {};
  const cells: { textContent: string; className?: string }[] = [];
  const table = { rows: [1], replaceChildren: () => { cells.length = 0; },
    insertRow: () => ({ insertCell: () => { const c = { textContent: '' }; cells.push(c); return c; } }) };
  const document = { hidden: true, addEventListener() {}, getElementById: (key: string) =>
    key === 'rows' ? table : nodes[key] ??= { textContent: '', className: '' } };
  let now = 0, expire: (() => void) | undefined;
  const draw = runInNewContext(script + '\ndraw', {
    document, performance: { now: () => now }, clearTimeout() { expire = undefined; },
    setTimeout(fn: () => void) { expire = fn; },
  });
  return { draw, nodes, cells, advance(ms: number) { now += ms; assert.ok(expire); expire(); } };
}

test('有效采集报价不代表执行器可以开仓，显示与切换依赖独立状态', () => {
  const { draw, nodes, cells } = monitorFixture();
  const bands = { open: [10, 11, 12], close: [1, 2, 3] };
  const pairs = [{ symbol: 'NVDA', sellXyz: 3, buyXyz: -4, samples: 99,
    sourceAt: 1, bands: { ...bands, open: [15, 16, 17] } }];
  const live = { state: 'waiting', reason: 'ready', bands };
  draw({ at: 2000, pairs, live });
  assert.equal(nodes.status.textContent, '等待执行器有效报价');
  assert.notEqual(nodes.status.className, 'ok');
  assert.deepEqual(cells.slice(0, 4).map(x => x.textContent), ['NVDA', '1999 ms', '3', '-4']);
  assert.match(nodes.targets.textContent, /执行器估计.*10\.0/s);
  assert.match(nodes.quotes.textContent,/仍按旧规则/);
  assert.match(cells[4].textContent, /15\.0/);
  draw({ at: 2001, pairs, live: { ...live, state: 'watching' } });
  assert.equal(nodes.status.className, 'ok');
  assert.deepEqual(cells.slice(1, 4).map(x => x.textContent), ['2.0 秒 · 过期', '—', '—']);
  draw({ at: 2001, pairs, live: { ...live, bands: null } });
  assert.equal(nodes.status.textContent, '等待执行器定档');
  draw({ at: 2001, pairs, live: { ...live, state: 'holding', side: 'sellXyz' } });
  assert.match(nodes.targets.textContent, /本轮锁定.*10\.0/s);
  assert.notEqual(nodes.status.className, 'ok');
  const next = {...live,reason:'cost',layers:0,xyzQty:0,ioQty:0,bands:{open:[2.52],close:[0.63]},
    rolling:{book:'l2',samples:60,sourceAt:1,sellXyz:3.31,buyXyz:-4.13,peakSell:3.21,peakBuy:-3.91,
      reached:5,cost:4,moved:1,submitted:0}};
  draw({ at:2000,pairs,live:next });
  assert.match(nodes.targets.textContent,/动态分位.*2\.52.*0\.63/s);
  assert.match(nodes.status.textContent,/手续费/);
  assert.match(nodes.quotes.textContent,/3\.31.*达到首档.*增量.*60.*3\.21/);
  assert.match(nodes.counts.textContent,/触及开档 5.*费用不足 4.*开仓发单 0/);
  assert.equal(nodes.layers.textContent,'0 / 1');
  draw({ at:2000,pairs,live:{...next,state:'checking',reason:'checking',layers:null,xyzQty:null,ioQty:null} });
  assert.doesNotMatch(nodes.quotes.textContent,/首档/);
  draw({ at:2001,pairs,live:{...next,state:'watching',reason:'ready'} });
  assert.equal(nodes.status.textContent,'等待执行器有效报价');
  assert.notEqual(nodes.status.className,'ok');
  assert.match(nodes.quotes.textContent,/过期/);
  assert.doesNotMatch(nodes.quotes.textContent,/3\.31/);
  draw(null);
  assert.equal(nodes.status.textContent, '连接中断');
  assert.equal(nodes.cash.textContent, '—');
  assert.equal(nodes.counts.textContent, '');
  assert.equal(cells.length, 0);
});

test('价差接近零时仍能区分方向和平价，标色和费用判断使用原值', () => {
  const { draw, nodes, cells, advance } = monitorFixture();
  const quote = { symbol: 'NVDA', sourceAt: 1, sellXyz: 0.000001, buyXyz: -0.000006,
    bands: { open: [0.04], close: [0.01] }, samples: 120 };
  const rolling = { ...quote, peakSell: 0.0081, peakBuy: -0.01 };
  draw({ at: 2000, live: { rolling }, pairs: [quote, { ...quote, symbol: 'MU', sellXyz: 0, buyXyz: -0 },
    { ...quote, symbol: 'EWY', sellXyz: 0.0001, buyXyz: -0.0081 }] });
  assert.deepEqual(cells.slice(2, 4).map(c => c.textContent), ['微正', '微负']);
  assert.equal(cells[2].className, 'pos');
  assert.notEqual(cells[3].className, 'pos');
  assert.deepEqual(cells.slice(9, 11).map(c => c.textContent), ['0', '0']);
  assert.deepEqual(cells.slice(16, 18).map(c => c.textContent), ['0.0001', '-0.0081']);
  assert.match(nodes.quotes.textContent, /卖 XYZ 微正 .*买 XYZ 微负.*最高 0\.0081 bp/);
  assert.match(nodes.feeCheck.textContent, /未达首档/);
  advance(1);
  assert.deepEqual(cells.slice(2, 4).map(c => c.textContent), ['—', '—']);
  assert.match(nodes.quotes.textContent, /报价过期/);
});

test('新鲜报价只计同帧双边可用的品种，自动到期并区分空窗与断线', () => {
  const { draw, nodes, cells, advance } = monitorFixture();
  const quote = { symbol: 'NVDA', sourceAt: 1, sellXyz: 0, buyXyz: -1, samples: 0 };
  const data = { at: 2000, pairs: [quote, { ...quote, symbol: 'MU', sourceAt: 10 },
    { ...quote, symbol: 'EWY', sourceAt: null }, { ...quote, symbol: 'DRAM', sourceAt: 2001 },
    { ...quote, symbol: 'SNDK', sourceAt: 1800, buyXyz: null }] };
  draw(data);
  assert.equal(nodes.freshness.textContent, '新鲜报价 2 / 5');
  assert.deepEqual(cells.slice(29, 32).map(c => c.textContent), ['报价不全', '—', '—']);
  advance(1);
  assert.equal(nodes.freshness.textContent, '新鲜报价 1 / 5');
  assert.equal(cells[22].textContent, '时间异常');
  advance(9);
  assert.equal(nodes.freshness.textContent, '新鲜报价 0 / 5 · 已连接');
  draw({ at: 2000, pairs: [] });
  assert.equal(nodes.freshness.textContent, '暂无采集品种');
  draw(null);
  assert.equal(nodes.freshness.textContent, '等待采集连接');
  draw(data);
  assert.equal(nodes.freshness.textContent, '新鲜报价 2 / 5');
});

test('采集费用取深度触档方向的顶档和首平目标，计入卖出溢价手续费', () => {
  const { draw, nodes } = monitorFixture();
  const nvda = { symbol: 'NVDA', sellXyz: 0.81, buyXyz: -2, sourceAt: 1, samples: 130,
    bands: { open: [0.78, 0.81], close: [0.2, 0.39] }, top: { sellXyz: 3.8, buyXyz: -1 } };
  const live = { state: 'watching', reason: 'ready', bands: { open: [11], close: [1] } };
  const paint = (overrides = {}) => {
    draw({ at: 2000, pairs: [{ ...nvda, symbol: 'MU' }, { ...nvda, ...overrides }], live });
    return nodes.feeCheck.textContent;
  };
  assert.match(paint(), /卖 XYZ.*第 2 档.*顶档 3\.8 bp.*首平 0\.2 bp.*费用缺口小于 0\.001/);
  assert.match(nodes.targets.textContent, /旧版固定加点.*11\.00/s);
  assert.equal(nodes.status.className, 'ok');
  assert.match(paint({ sellXyz: -2, buyXyz: 0.78 - 1e-12, top: { buyXyz: 3.801, sellXyz: -1 } }),
    /买 XYZ.*第 1 档.*抵费后余量小于 0\.001/);
  assert.match(paint({ top: { sellXyz: 40000 / 9999 - 0.2 } }), /无余量/);
  assert.match(paint({ bands: { open: [0.81], close: [0.2] } }), /第 1 档/);
  assert.match(paint({ sellXyz: 0.7799 }), /未达首档/);
  assert.match(paint({ top: { buyXyz: 7 } }), /费用未知/);
  assert.match(paint({ samples: 29, bands: null }), /预热/);
  assert.match(paint({ since: 1, observedAt: 300000, bands: null }), /预热/);
  assert.match(paint({ since: 1, observedAt: 300001, bands: null }), /未定档/);
});

test('采集试算在两秒边界自动隐藏，缺口、异常时间与断线不残留数值', () => {
  const { draw, nodes, advance } = monitorFixture();
  const nvda = { symbol: 'NVDA', sellXyz: 2, buyXyz: -3, samples: 65, sourceAt: 1,
    bands: { open: [1.5], close: [0.38] }, top: { sellXyz: 2.1, buyXyz: -2 } };
  const show = () => draw({ at: 2000, pairs: [nvda], live: null });
  show();
  assert.match(nodes.feeCheck.textContent, /费用缺口/);
  advance(1);
  assert.equal(nodes.feeCheck.textContent, '暂无新鲜报价');
  for (const sourceAt of [null, 2001]) {
    draw({ at: 2000, pairs: [{ ...nvda, sourceAt }] });
    assert.equal(nodes.feeCheck.textContent, '暂无新鲜报价');
  }
  draw({ at: 2000, pairs: [{ ...nvda, symbol: 'MU' }] });
  assert.match(nodes.feeCheck.textContent, /缺少 NVDA/);
  show();
  draw(null);
  assert.equal(nodes.feeCheck.textContent, '等待采集连接');
  show();
  assert.match(nodes.feeCheck.textContent, /费用缺口/);
});

test('monitorPage 兼容 carry-v2 执行器回报与影子面板，缺省 shadow 时隐藏', () => {
  const { draw, nodes } = monitorFixture();
  const nvda = { symbol: 'NVDA', sellXyz: 2, buyXyz: -3, samples: 65, sourceAt: 1,
    bands: { open: [1.5], close: [0.38] } };
  draw({ at: 2000, pairs: [nvda], live: null });
  assert.equal(nodes.shadowPanel.className, 'panel hide');

  const v2Live = {
    state: 'holding', reason: 'holding_for_funding', side: 'buyXyz', layers: 2, xyzQty: 1, ioQty: -1,
    bands: { open: [4.2, 5.1], close: [2.0, 1.7] }, cycles: 3, cashUsdc: 1.25, feeUsdc: 0.4, fundingUsdc: 0.12,
    expectedRebateUsdc: 0.26, selfUsdc: 0.16, referralUsdc: 0.10, checkedAt: 1900, lastAction: 'open', lastAt: 1800,
    rolling: {
      policy: 'carry-v2', book: 'l2', samples: 5000, sourceAt: 1900, sellXyz: -2.1, buyXyz: 4.5,
      peakSell: 3.1, peakBuy: 6.2, reached: 12, cost: 2, moved: 1, submitted: 4,
      fairBasisBp: 0.4, sigmaBp: 1.8, carryBph: 2.5, minsToSettle: 9.5, settleCushionBp: 2.5,
      holdingForFunding: true, prepMs: { last: 8.2, p50: 7.5 },
    },
  };
  const shadow = {
    schema: 1, policy: 'carry-v2', at: 2000, startedAt: 1000, restarts: 0, gapMs: 0, ticks: 120,
    contextAt: 1950, minsToSettle: 9.5,
    conservative: { entries: 4, naturalCloses: 3, legAborts: 0, openLayers: 1, inventoryUsd: 100,
      turnoverUsd: 800, fundingUsd: 0.05, cashNetUsd: 0.12, expectedRebateUsd: 0.09,
      netWithRebateUsd: 0.21, mtmWithRebateUsd: 0.23, maxDrawdownWithRebateUsd: 0.04 },
    ideal: { mtmWithRebateUsd: 0.31 },
    symbols: [],
  };
  draw({ at: 2000, pairs: [nvda], live: v2Live, shadow });
  assert.equal(nodes.shadowPanel.className, 'panel');
  assert.match(nodes.targets.textContent, /Carry-v2 自适应/);
  assert.match(nodes.status.textContent, /暂留收息/);
  assert.match(nodes.counts.textContent, /资费垫 2\.5 bp.*距整点 9\.5m.*收息暂留.*p50 7\.5 ms/);
  assert.match(nodes.shadowMeta.textContent, /帧数 120.*距整点 9\.5 分钟/);
  assert.equal(nodes.shadowConsMtm.textContent, '0.23');
  assert.equal(nodes.shadowConsMtm.className, 'pos');
  assert.equal(nodes.shadowIdealMtm.textContent, '0.31');

  // 结构正基差下 carry-v2 距首档必须扣除 fairBasisBp（不误显“达到首档”）
  const flatV2 = {
    ...v2Live, state: 'watching', reason: 'ready', side: null, layers: 0, xyzQty: 0, ioQty: 0,
    bands: { open: [5.0], close: [2.0] },
    rolling: { ...v2Live.rolling, sellXyz: -11.0, buyXyz: 9.0, fairBasisBp: 8.0 },
  };
  draw({ at: 2000, pairs: [nvda], live: flatV2 });
  assert.doesNotMatch(nodes.quotes.textContent, /达到首档/);
  assert.match(nodes.quotes.textContent, /距首档 3\.00 bp/);
  assert.equal(nodes.shadowPanel.className, 'panel hide');
});
