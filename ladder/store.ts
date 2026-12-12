import { createHash, randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { check, integer } from '../live/common.ts';
import { parseUnits } from '../live/sizing.ts';
import { cash, empty, type Totals } from './accounting.ts';
import type { Cycle } from './strategy.ts';

export type State = {
  version: 1; identity: string; total: Totals; cycle: Cycle | null; nonce: number; cycles: number;
  stop: 'loss' | 'partial' | 'uncertain' | null; action: 'open' | 'close' | 'reduce' | null;
};
export const digest = (input: string) => createHash('sha256').update(input).digest('hex');
export const initial = (identity: string): State => ({
  version: 1, identity, cycle: null, total: empty(), nonce: 0, cycles: 0, stop: null, action: null,
});

// 初装时一次性写入。运行期缺文件、错账户或校验失败都不能初始化，未核清的请求原样恢复。
export function journal(dir: string, identity: string) {
  const path = join(dir, 'state.json');
  function save(state: State, first = false) {
    const data = JSON.stringify(state);
    const target = first ? path : path + '.' + randomBytes(12).toString('hex');
    writeFileSync(target, JSON.stringify({ data, checksum: digest(data) }), { flag: 'wx', flush: true, mode: 0o600 });
    if (!first) renameSync(target, path);
    if (process.platform !== 'win32') {
      const fd = openSync(dir, 'r');
      try { fsyncSync(fd); } finally { closeSync(fd); }
    }
  }
  function read(): State {
    const {data, checksum} = JSON.parse(readFileSync(path, 'utf8'));
    check(typeof data === 'string' && digest(data) === checksum, 'BAD_STATE');
    const s: State = JSON.parse(data);
    check(s.version === 1 && s.identity === identity && integer(s.nonce) <= Date.now() && integer(s.cycles) >= 0 &&
      (s.cycle === null || (s.cycle.intent.identity === identity &&
        Math.max(s.cycle.intent.groups.at(-1)?.nonce ?? 0, s.cycle.lastMiss?.nonce ?? 0) === s.nonce)) &&
      (s.stop || cash(s.total) > -parseUnits('1')), 'WRONG_STATE');
    return s;
  }
  return { init: () => save(initial(identity), true), read, save };
}
