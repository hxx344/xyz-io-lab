// 开发、持续集成和签发共用同一套打包逻辑。签发时读取已验证的 Git 对象。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { files, launch, manifest, publicKey, sha, type Envelope } from './lab-update.ts';

export function installer(template: string, source: string) {
  const marker = '// LAB_UPDATE_SOURCE';
  if (template.split(marker).length !== 2 || /^XYZ_LAB_ENTRY$/m.test(source)) throw Error('安装模板不匹配');
  return template.replace(marker, () => source.trimEnd());
}

export function build(read = (name: string) => readFileSync(name, 'utf8').replaceAll('\r\n', '\n')) {
  const sources = Object.fromEntries(files.map(name => [name, read('src/' + name)]));
  if (files.some(name => Buffer.byteLength(sources[name]) > 256 * 1024)) throw Error('运行文件超出下载上限');
  if (typeof launch(sources, true) === 'string') throw Error('空目录自检失败');
  const hashes = Object.fromEntries(files.map(name => [name, sha(sources[name])]));
  const script = installer(read('deploy/install-xyz-lab.sh'), read('tools/lab-update.ts'));
  return { hashes, script };
}

export function verifyArtifacts(pack: ReturnType<typeof build>, version: number, commit: string,
  envelope: Envelope, script: string, key = publicKey) {
  const signed = manifest(envelope, key);
  if (signed.version !== version || signed.commit !== commit || script !== pack.script
    || !files.every(name => signed.hashes[name] === pack.hashes[name])) throw Error('签名清单、源提交与构建结果不一致');
}

export function output(pack: ReturnType<typeof build>, dir = 'dist') {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'install.sh'), pack.script, { mode: 0o755 });
  writeFileSync(join(dir, 'hashes.json'), JSON.stringify(pack.hashes, null, 2) + '\n');
  console.log('九文件独立自检通过，安装脚本 SHA-256 ' + sha(pack.script));
}

if (import.meta.main) output(build());
