// 仅在发布机运行。私钥不进入 Git、构建输出、服务器或 CI。
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { sign } from 'node:crypto';
import { BRANCH, REPO, MAX_VERSION, manifest, sha, type Manifest } from './lab-update.ts';
import { ladderManifest, type LadderManifest } from './ladder-update.ts';
import { build, verifyArtifacts } from './lab-build.ts';
export { installer } from './lab-build.ts';

function git(args: string[], input?: string) {
  return execFileSync('git', args, { input, windowsHide: true, timeout: 90_000, encoding: 'utf8' });
}

export type Run = { event: string; headBranch: string; headSha: string; status: string; conclusion: string | null };

export function checkRelease(version: number, previous: number | null, commit: string, remote: string, run?: Run) {
  if (!Number.isSafeInteger(version) || version > MAX_VERSION || version !== (previous ?? 4) + 1) {
    throw Error('首次发布须为 r5，之后在协议范围内逐版递增');
  }
  if (!/^[a-f0-9]{40}$/.test(commit) || commit !== remote || run?.event !== 'push' || run.headBranch !== 'main'
    || run.headSha !== commit || run.status !== 'completed' || run.conclusion !== 'success') {
    throw Error('仅允许签发已通过独立主线 CI 的最新提交');
  }
}

function publish(version: number) {
  if (git(['status', '--porcelain']).trim()) throw Error('请先提交并检查工作区');
  const allowed = ['https://github.com/' + REPO + '.git', 'git@github.com:' + REPO + '.git'];
  for (const flag of [[], ['--push']]) {
    if (!allowed.includes(git(['remote', 'get-url', ...flag, '--all', 'origin']).trim())) throw Error('仓库来源或推送目标不符');
  }
  git(['fetch', 'origin', 'refs/heads/main']);
  const commit = git(['rev-parse', 'HEAD']).trim();
  const main = git(['rev-parse', 'FETCH_HEAD']).trim();
  const runs: Run[] = JSON.parse(execFileSync('gh', [
    'run', 'list', '--repo', REPO, '--workflow', 'ci.yml', '--branch', 'main', '--event', 'push', '--commit', commit,
    '--limit', '1', '--json', 'headSha,status,conclusion,headBranch,event',
  ], { encoding: 'utf8', timeout: 30_000, windowsHide: true }));
  const ref = 'refs/heads/' + BRANCH;
  const tag = 'refs/tags/r' + version;
  const parent = git(['ls-remote', '--heads', 'origin', ref]).trim().split(/\s/)[0];
  let previous: Manifest | undefined;
  if (parent) {
    git(['fetch', 'origin', ref]);
    previous = manifest(JSON.parse(git(['show', parent + ':channel.json'])));
    git(['merge-base', '--is-ancestor', previous.commit, commit]);
  }
  checkRelease(version, previous?.version ?? null, commit, main, runs[0]);
  if (git(['ls-remote', 'origin', tag]).trim()) throw Error('发布标签已存在');
  const pack = build(file => git(['show', commit + ':' + file]));
  const release: LadderManifest = {
    channel: BRANCH,
    commit,
    version,
    hashes: pack.hashes,
    ladder: { hashes: pack.ladderHashes },
  };
  const body = JSON.stringify(release);
  const key = readFileSync(join(homedir(), '.config/xyz-io-lab/signing.pem'));
  const signed = { body, signature: sign(null, Buffer.from(body), key).toString('base64') };
  manifest(signed);
  ladderManifest(signed);
  verifyArtifacts(pack, version, commit, signed, pack.script);
  const blob = (value: string) => git(['hash-object', '-w', '--stdin'], value).trim();
  const tree = git(['mktree'], '100644 blob ' + blob(JSON.stringify(signed) + '\n') + '\tchannel.json\n100755 blob '
    + blob(pack.script) + '\tinstall.sh\n').trim();
  const message = 'chore(xyz-io): 发布独立原型 r' + version + '\n\n更新说明：同步已通过验证的原型版本。\n风险等级：R3（独立升级通道）\n'
    + '已运行：独立主线 CI、空目录离线自检及清单验签。\n源提交：' + commit + '\n\nCo-authored-by: Codex <noreply@openai.com>\n';
  const channel = git(['commit-tree', tree, ...(parent ? ['-p', parent] : [])], message).trim();
  if (git(['log', '-1', '--format=%B', channel]).trim() !== message.trim()) throw Error('提交署名核对失败');
  if (git(['ls-remote', 'origin', 'refs/heads/main']).trim() !== commit + '\trefs/heads/main') throw Error('主线已更新');
  git(['push', '--atomic', 'origin', channel + ':' + ref, commit + ':' + tag]);
  const refs = git(['ls-remote', 'origin', ref, tag]).trim().split(/\r?\n/);
  if (!refs.includes(channel + '\t' + ref) || !refs.includes(commit + '\t' + tag)) throw Error('远端通道或标签未核实');
  console.log(JSON.stringify({ version, commit, channel, installerSha256: sha(pack.script) }));
}

if (import.meta.main) publish(Number(process.argv[2]));
