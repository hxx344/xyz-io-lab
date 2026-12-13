// 按不可变标签复核通道产物。重跑旧发布时只允许匹配该版本及源提交的已签清单。
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { BRANCH, files, manifest } from './lab-update.ts';
import { build, output, verifyArtifacts } from './lab-build.ts';
import { ladderPackage } from './ladder-package.ts';

const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8', windowsHide: true, timeout: 30_000 }).trimEnd();

function packageRelease(tag: string) {
  if (!/^r[1-9][0-9]*$/.test(tag)) throw Error('无效的原型标签');
  const version = Number(tag.slice(1)), commit = git('rev-parse', 'HEAD');
  if (git('rev-parse', 'refs/tags/' + tag + '^{commit}') !== commit) throw Error('发布标签指向了其他源码');
  const read = (ref: string, path: string) => execFileSync('git', ['show', ref + ':' + path], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  const pack = build(path => read(commit, path));
  const history = git('rev-list', '--first-parent', 'refs/remotes/origin/' + BRANCH).split(/\r?\n/);
  for (const ref of history) {
    const raw = read(ref, 'channel.json');
    const envelope = JSON.parse(raw);
    if (manifest(envelope).version !== version) continue;
    verifyArtifacts(pack, version, commit, envelope, read(ref, 'install.sh'));
    output(pack);
    const archive = execFileSync('git', ['archive', '--format=tar.gz', '--prefix=xyz-io-lab-' + tag + '/', commit, '--',
      ...files.map(file => 'src/' + file)], { windowsHide: true, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 });
    const assets: Record<string, Buffer | string> = { 'channel.json': raw, 'install.sh': pack.script,
      'nvda-ladder.sh': ladderPackage(path => read(commit, path), version).script, ['xyz-io-lab-' + tag + '.tar.gz']: archive };
    const sums = Object.entries(assets).map(([name, data]) => {
      writeFileSync('dist/' + name, data);
      return createHash('sha256').update(data).digest('hex') + '  ' + name;
    });
    writeFileSync('dist/SHA256SUMS', sums.join('\n') + '\n');
    return;
  }
  throw Error('通道中找不到对应标签的已签版本');
}

if (import.meta.main) packageRelease(process.argv[2]);
