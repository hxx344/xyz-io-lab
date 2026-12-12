import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

// 独立制品只从固定版本读取。未打入旧钱包导入、一次性工具、自动更新器或本地记录。
export function ladderPackage(read = (name: string) => readFileSync(name,'utf8').replaceAll('\r\n','\n')) {
  const template = read('deploy/ladder.sh');
  const marker = '# EMBED_LADDER';
  if (template.split(marker).length !== 2) throw Error('安装脚本模板无效');
  const selected = [
    ...['common','network','venue','reconcile','sizing','sign','secp256k1'].map(s => 'live/' + s),
    ...['replay','stream','observe','history','inventory','types'].map(s => 'src/reference-' + s),
    ...['strategy','accounting','store','signer','engine','run'].map(s => 'ladder/' + s),
  ];
  const contents = selected.map(f => {
    const body = read(f + '.ts');
    if (/[\r\0]|^LADDER_CODE$/m.test(body) || !body.endsWith('\n')) throw Error('源文件无效 ' + f);
    return 'cat >"$work/' + f + '.ts" <<\'LADDER_CODE\'\n' + body + 'LADDER_CODE';
  }).join('\n');
  const script = template.replace(marker, () => contents);
  return { script, hash: createHash('sha256').update(script).digest('hex') };
}
if (import.meta.main) {
  mkdirSync('dist',{recursive:true});
  const pack = ladderPackage();
  writeFileSync('dist/nvda-ladder.sh',pack.script, {mode:0o755});
  console.log('独立执行器 SHA-256 ' + pack.hash);
}
