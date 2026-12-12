// 显式枚举，不读取本地配置，不加入原型的九文件更新通道。
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

export const liveFiles = [
  'broker', 'common', 'engine', 'import', 'ledger', 'network', 'onex', 'receipt', 'reconcile', 'report',
  'secp256k1', 'sign', 'sizing', 'venue', 'worker',
] as const;
export function livePackage(read = (path: string) => readFileSync(path, 'utf8').replaceAll('\r\n', '\n')) {
  const template = read('deploy/live-one.sh');
  const marker = '# EMBED_LIVE_SOURCES';
  if (template.split(marker).length !== 2) throw Error('单次包模板无效');
  const heredocs = liveFiles.map(name => {
    const code = read('live/' + name + '.ts');
    if (!code.endsWith('\n') || /^NVDA_ONE_SOURCE$/m.test(code) || /[\0\r]/.test(code)) throw Error('单次包源文件无效');
    return 'cat >"$work/' + name + '.ts" <<\'NVDA_ONE_SOURCE\'\n' + code + 'NVDA_ONE_SOURCE';
  }).join('\n');
  const script = template.replace(marker, () => heredocs);
  if (Buffer.byteLength(script) > 256 * 1024) throw Error('单次包过大');
  return { script, hash: createHash('sha256').update(script).digest('hex') };
}

if (import.meta.main) {
  const { script, hash } = livePackage();
  mkdirSync('dist', { recursive: true });
  writeFileSync('dist/nvda-one.sh', script, { mode: 0o755 });
  writeFileSync('dist/nvda-one.sha256', hash + '  nvda-one.sh\n');
  console.log('单次测时包 SHA-256 ' + hash);
}
