// 定时检查与常驻采集分属两个低权限进程。信任根随首次安装固定，不通过通道更新。
import { createHash, createPublicKey, verify } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const BRANCH = 'codex/xyz-io-stable';
// 与原型及只读展示的 schema 1 整数范围一致。
export const MAX_VERSION = 1e13 - 1;
export const REPO = 'hxx344/xyz-io-lab';
const raw = 'https://raw.githubusercontent.com/' + REPO + '/';
export const channelUrl = raw + BRANCH + '/channel.json';
export const files = ['reference-types.ts', 'reference-history.ts', 'reference-inventory.ts', 'reference-replay.ts',
  'reference-observe.ts', 'reference-lab.ts', 'reference-stream.ts', 'reference-spool.ts', 'reference-capture.ts'] as const;
export const publicKey = createPublicKey({ format: 'der', type: 'spki',
  key: Buffer.from('MCowBQYDK2VwAyEANhCQfLC3RABmth7NOkZVkd9b1MOBc1eTSQne61zkMkI=', 'base64') });
export const sha = (body: string) => createHash('sha256').update(body).digest('hex');
export type Sources = Record<string, string>;
export interface Envelope { body: string; signature: string }
export interface Bundle { release: Envelope; sources: Sources }
export interface Manifest {
  channel: string; version: number; commit: string; hashes: Record<string, string>;
}
interface State { highest: number; active?: Bundle; previous?: Bundle }
type Report = { ok: true; at: number; data: object };
type Result = Report | 'unavailable' | 'broken';
const LIMIT = 256 * 1024;

export function manifest(release: Envelope, key = publicKey): Manifest {
  const { body, signature } = release;
  if (typeof body !== 'string' || body.length > 4096 || typeof signature !== 'string'
    || !verify(null, Buffer.from(body), key, Buffer.from(signature, 'base64'))) throw Error('通道签名无效');
  const m: Manifest = JSON.parse(body);
  if (m.channel !== BRANCH || !Number.isSafeInteger(m.version) || m.version <= 0 || m.version > MAX_VERSION
    || !/^[a-f0-9]{40}$/.test(m.commit) || Object.keys(m.hashes).length !== files.length
    || !files.every(name => /^[a-f0-9]{64}$/.test(m.hashes[name]))) throw Error('更新清单格式错误');
  return m;
}

async function download(url: string): Promise<string> {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15_000), credentials: 'omit' });
  if (!response.ok || !response.body) throw Error('未取得更新');
  const parts: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.length;
    if (total > LIMIT) throw Error('更新超出大小限制');
    parts.push(chunk);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts));
}

function save(dir: string, name: string, value: unknown) {
  const path = join(dir, name);
  writeFileSync(path + '.new', JSON.stringify(value) + '\n', { mode: 0o600, flush: true });
  renameSync(path + '.new', path);
}

// 每次都在空目录从已验签的内容运行，断电不留下半套活跃代码。子进程不继承发布机环境。
export function launch(sources: Sources, check: boolean, timeoutMs = check ? 8000 : 60_000): Result {
  const dir = mkdtempSync(join(tmpdir(), 'xyz-lab-'));
  try {
    for (const name of files) writeFileSync(join(dir, name), sources[name], { flag: 'wx', mode: 0o600 });
    const { XYZ_REFERENCE, XYZ_ACCOUNT, IO_ACCOUNT, SystemRoot } = process.env;
    const child = spawnSync(process.execPath, ['reference-lab.ts', check ? '--self-test' : '--observe'], {
      cwd: dir, windowsHide: true, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: LIMIT,
      encoding: 'utf8', env: { XYZ_REFERENCE, XYZ_ACCOUNT, IO_ACCOUNT, SystemRoot },
    });
    // 多页查询的累计耗时可能超过整个观察窗口。离线自检不访问网络，仍按程序故障隔离。
    if (!check && (child.status === 75 || (child.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT')) return 'unavailable';
    if (child.status !== 0) return 'broken';
    try {
      const output = JSON.parse(child.stdout);
      if (output?.ok === true && Number.isSafeInteger(output.at) && output.data && typeof output.data === 'object'
        && Math.abs(Date.now() - output.at) < 90_000) return output;
    } catch { /* 按启动失败处理，避免打印子进程的原始应答。 */ }
    return 'broken';
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

function checkBundle(b: Bundle, key = publicKey) {
  const m = manifest(b.release, key);
  if (!files.every(name => typeof b.sources[name] === 'string' && sha(b.sources[name]) === m.hashes[name]))
    throw Error('版本文件校验失败');
  return m;
}

export async function cycle(dir: string, { key = publicKey, get = download, run = launch } = {}) {
  const path = join(dir, 'versions.json');
  const state: State = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : { highest: 0 };
  if (!Number.isSafeInteger(state.highest) || state.highest < 0) throw Error('版本状态损坏');
  const checked = (b: Bundle) => checkBundle(b, key);
  function intact(bundle?: Bundle): bundle is Bundle {
    if (!bundle) return false;
    try { checked(bundle); return true; } catch { return false; }
  }
  for (const saved of [state.active, state.previous]) {
    if (intact(saved)) state.highest = Math.max(state.highest, manifest(saved.release, key).version);
  }
  function report(bundle: Bundle, status: string, result: Result) {
    const { version, commit } = checked(bundle);
    const ok = typeof result !== 'string';
    save(dir, 'latest.json', { version, commit, status, ok, checkedAt: Date.now(), observation: ok ? result : null });
    return { version, status, ok };
  }
  function attempt(bundle: Bundle, test: boolean): Result {
    try {
      checked(bundle);
      if (test && typeof run(bundle.sources, true) === 'string') return 'broken';
      return run(bundle.sources, false);
    } catch { return 'broken'; }
  }

  let status = 'current', candidate: Bundle | undefined;
  try {
    const release: Envelope = JSON.parse(await get(channelUrl));
    const m = manifest(release, key);
    if (m.version > state.highest) {
      const sources = Object.fromEntries(await Promise.all(files.map(async name =>
        [name, await get(raw + m.commit + '/src/' + name)])));
      checked({ release, sources });
      candidate = { release, sources };
    } else if (m.version !== state.highest || m.version !== (state.active && manifest(state.active.release, key).version)
      || state.active?.release.body !== release.body) status = 'ignored';
  } catch { status = 'update-unavailable'; }

  if (candidate) {
    const result = attempt(candidate, true);
    const version = checked(candidate).version;
    if (typeof result !== 'string') {
      const previous = [state.active, state.previous].find(intact);
      save(dir, 'versions.json', { highest: version, active: candidate, previous });
      return report(candidate, 'upgraded', result);
    }
    if (result === 'broken') {
      state.highest = version; // 不反复激活故障版
      save(dir, 'versions.json', state);
      status = 'rejected';
    } else status = 'deferred'; // 外部数据暂不可用不等于代码故障
  }

  if (!state.active) throw Error('尚无可用版本，状态 ' + status);
  const result = attempt(state.active, false);
  if (result !== 'broken') return report(state.active, status, result);
  if (state.previous) {
    const previous = attempt(state.previous, true);
    if (typeof previous !== 'string') {
      save(dir, 'versions.json', { highest: state.highest, active: state.previous });
      return report(state.previous, 'rolled-back', previous);
    }
  }
  throw Error('当前版本运行失败，未切换到未验证版本');
}

// systemd 重启采集子服务时才加载新代码。下载、自检和 REST 请求都不阻塞 WS 进程。
export async function recorder(dir: string, key = publicKey) {
  const path = join(dir, 'versions.json');
  const original = readFileSync(path, 'utf8');
  const state: State = JSON.parse(original);
  const blocked = join(dir, 'capture-failed');
  // 观察程序启动成功不代表录制程序可启动。为录制单独保留已封存有效双腿样本的签名副本。
  const fallback = join(dir, 'capture-good.json');
  let known: Bundle | undefined;
  try { if (existsSync(fallback)) known = JSON.parse(readFileSync(fallback, 'utf8')); }
  catch { console.error('采集回退副本不可读'); }
  const failed = existsSync(blocked) ? readFileSync(blocked, 'utf8') : '';
  const tmp = mkdtempSync(join(tmpdir(), 'xyz-capture-'));
  let close: (() => void) | undefined;
  let version = 0;
  let promoted = false;
  const tried = new Set<number>();
  // 观察程序回退时可能清空 previous。采集故障标记仍须让位于已验签的独立好副本。
  const candidates = [state.active, known, state.previous].flatMap(current => {
    if (!current) return [];
    try { return [{ current, m: checkBundle(current, key) }]; }
    catch { console.error('采集副本校验失败'); return []; }
  });
  candidates.sort((a, b) => Number(String(a.m.version) === failed) - Number(String(b.m.version) === failed));
  for (const { current, m } of candidates) {
    try {
      if (tried.has(m.version)) continue;
      tried.add(m.version);
      const build = mkdtempSync(join(tmp, 'run-'));
      for (const name of files) writeFileSync(join(build, name), current.sources[name], { flag: 'wx', mode: 0o600 });
      const worker = await import(pathToFileURL(join(build, 'reference-capture.ts')).href);
      const started = worker.startCapture(join(dir, 'segments'), m.version, () => {
        if (promoted || version !== m.version) return;
        try { save(dir, 'capture-good.json', current); promoted = true; }
        catch { console.error('未能保存采集回退副本，等待下一次封口'); }
      });
      if (typeof started !== 'function') throw Error('采集未就绪');
      close = started;
      version = m.version;
      break;
    } catch { console.error('无法激活采集程序，尝试上一版'); }
  }
  if (!close) {
    rmSync(tmp, { recursive: true, force: true });
    throw Error('没有可用采集程序');
  }
  console.log('采集版本 r' + version);
  const bad = () => writeFileSync(blocked, String(version), { mode: 0o600, flush: true });
  const stop = () => {
    // 对端不响应 WebSocket 关闭握手时仍须释放进程锁。封口是同步的。
    if (import.meta.main) setTimeout(() => process.exit(0), 3000).unref();
    clearInterval(timer);
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
    process.off('uncaughtExceptionMonitor', bad);
    close?.();
    rmSync(tmp, { recursive: true, force: true });
  };
  const timer = setInterval(() => {
    try { if (readFileSync(path, 'utf8') !== original) stop(); }
    catch { console.error('无法核对版本状态'); }
  }, 5000);
  process.once('uncaughtExceptionMonitor', bad);
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  return stop;
}

if (import.meta.main && process.argv[2] === '--capture') {
  if (process.getuid?.() === 0) throw Error('仅限独立低权限服务');
  try { await recorder(process.cwd()); } catch {
    console.error('等待有效的采集版本');
    process.exitCode = 1;
  }
} else if (import.meta.main) {
  if (process.getuid?.() === 0) throw Error('仅限独立低权限服务');
  try {
    const result = await cycle(process.cwd());
    console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 75;
  } catch {
    save(process.cwd(), 'latest.json', { ok: false, checkedAt: Date.now() });
    console.error('原型更新或运行失败，等待下一轮');
    process.exitCode = 1;
  }
}
