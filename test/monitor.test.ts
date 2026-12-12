import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { monitorPage } from '../src/reference-capture.ts';

test('有效采集报价不代表执行器可以开仓，显示与切换依赖独立状态', () => {
  const script = monitorPage('test').match(/<script nonce="test">([\s\S]+?)<\/script>/)![1];
  const nodes: Record<string, { textContent: string; className: string }> = {};
  const cells: { textContent: string }[] = [];
  const table = { rows: [1], replaceChildren: () => { cells.length = 0; },
    insertRow: () => ({ insertCell: () => { const c = { textContent: '' }; cells.push(c); return c; } }) };
  const document = { hidden: true, addEventListener() {}, getElementById: (key: string) =>
    key === 'rows' ? table : nodes[key] ??= { textContent: '', className: '' } };
  const draw = runInNewContext(script + '\ndraw', {
    document, performance: { now: () => 0 }, clearTimeout() {}, setTimeout() {},
  });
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
