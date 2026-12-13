import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { DEFAULT_LADDER_VERSION, LADDER_FILES, MIN_LADDER_VERSION } from './ladder-update.ts';

// 独立制品只从固定版本读取。内置同源 Ed25519 公钥的独立更新器与执行器源码。
export function ladderPackage(
  read = (name: string) => readFileSync(name, 'utf8').replaceAll('\r\n', '\n'),
  version = DEFAULT_LADDER_VERSION,
) {
  if (!Number.isSafeInteger(version) || version < MIN_LADDER_VERSION) throw Error('无效的执行器版本号');
  const template = read('deploy/ladder.sh');
  const codeMarker = '# EMBED_LADDER';
  const updaterMarker = '# EMBED_UPDATER';
  const versionMarker = '__LADDER_VERSION__';
  if (template.split(codeMarker).length !== 2 || template.split(updaterMarker).length !== 2 || !template.includes(versionMarker)) {
    throw Error('安装脚本模板无效');
  }
  const contents = LADDER_FILES.map(rel => {
    const body = read(rel);
    if (/[\r\0]|^LADDER_CODE$/m.test(body) || !body.endsWith('\n')) throw Error('源文件无效 ' + rel);
    return 'cat >"$work/app/' + rel + '" <<\'LADDER_CODE\'\n' + body + 'LADDER_CODE';
  }).join('\n');
  const updater = read('tools/ladder-update.ts');
  if (/[\r\0]|^LADDER_UPDATER_CODE$/m.test(updater) || !updater.endsWith('\n')) throw Error('更新器源文件无效');
  const updaterBlock = 'cat >"$work/updater/ladder-update.ts" <<\'LADDER_UPDATER_CODE\'\n' + updater + 'LADDER_UPDATER_CODE';
  const script = template
    .replaceAll(versionMarker, String(version))
    .replace(codeMarker, () => contents)
    .replace(updaterMarker, () => updaterBlock);
  return { script, hash: createHash('sha256').update(script).digest('hex') };
}
if (import.meta.main) {
  mkdirSync('dist', { recursive: true });
  const version = process.argv[2] ? Number(process.argv[2]) : DEFAULT_LADDER_VERSION;
  const pack = ladderPackage(undefined, version);
  writeFileSync('dist/nvda-ladder.sh', pack.script, { mode: 0o755 });
  console.log('独立执行器 SHA-256 ' + pack.hash);
}
