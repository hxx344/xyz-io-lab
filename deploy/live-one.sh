#!/usr/bin/env bash
# 独立、手动、单次。无启用服务、安装、定时、开放端口或自动重启入口。
set -euo pipefail
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
unset NODE_OPTIONS NODE_PATH NODE_EXTRA_CA_CERTS NODE_TLS_REJECT_UNAUTHORIZED
fail() { printf '%s\n' "$1" >&2; exit 1; }
[[ $EUID == 0 && -d /run/systemd/system && $# == 2 && $1 == --nvda-one-1x && $2 =~ ^[a-zA-Z0-9_-]{43}$ ]] ||
  fail '仅支持原机 root 明确授权 NVDA 保留保证金模式设置 1 倍并测时一次'
[[ -x /usr/bin/systemd-run && -x /usr/bin/pgrep ]] || fail '缺少 systemd-run 或 pgrep，未发单'
[[ -d /opt/xyz-io-lab && ! -L /opt/xyz-io-lab && $(stat -c '%u:%a' /opt/xyz-io-lab) == 0:755 ]] ||
  fail '未找到原机原型目录，未发单'
[[ $(stat -c '%u:%a' /run) == 0:755 && ! -L /run ]] || fail '运行目录异常，未发单'
node=
for candidate in /opt/xyz-io-lab/node /usr/bin/node; do
  if [[ -x $candidate && -f $candidate && ! -L $candidate && $(stat -c '%u:%a' "$candidate") == 0:755 ]] &&
    /usr/bin/env -i PATH="$PATH" "$candidate" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a===24 && b>=15?0:1)' 2>/dev/null; then
    node=$candidate
    break
  fi
done
[[ -n $node ]] || fail '需要原机已验证的 Node 24.15+ 运行时，未发单'
guard=/var/lib/xyz-io-once-guard
for parent in / /var /var/lib; do
  [[ -d $parent && ! -L $parent && $(stat -c %u "$parent") == 0 ]] &&
    (( (8#$(stat -c %a "$parent") & 8#022) == 0 )) || fail '单次记录目录异常，请核查上次结果'
done
if [[ -e $guard || -L $guard ]]; then
  [[ -d $guard && ! -L $guard && $(stat -c '%u:%a' "$guard") == 0:700 ]] || fail '单次记录目录异常，请核查上次结果'
fi
if [[ ! -e $guard/imported && ! -L $guard/imported ]]; then
  if getent passwd xyz-io-live-one >/dev/null; then
    fail '执行身份已占用，请核查在途状态'
  else
    [[ $? == 2 ]] || fail '无法确认执行身份，请核查在途状态'
  fi
fi
dest=/run/xyz-io-timing
if [[ ! -e $dest && ! -L $dest ]]; then install -d -m 755 "$dest"; fi
[[ -d $dest && ! -L $dest && $(stat -c '%u:%a' "$dest") == 0:755 ]] || fail '回传目录异常，未发单'
work=$(mktemp -d /run/xyz-io-test.XXXXXXXX)
cleanup() {
  # 连接意外中断时由 systemd 继续完成减险。活动服务仍需读取的目录留在 /run。
  if ! systemctl is-active --quiet xyz-io-once-guard.service && ! systemctl is-active --quiet xyz-io-live-one.service; then
    [[ $work =~ ^/run/xyz-io-test\.[a-zA-Z0-9]{8}$ && ! -L $work ]] && rm -rf -- "$work"
  fi
}
trap cleanup EXIT
printf '%s %s\n' "$2" "$(sha256sum <"$0" | cut -d' ' -f1)" >"$work/receiver"
# EMBED_LIVE_SOURCES
[[ -f $work/broker.ts && -f $work/worker.ts ]] || fail '请使用已校验的单次发行包'
# 核对私有目录里的每个运行文件都和本次校验的包一致，再交给 systemd。
/usr/bin/env -i PATH="$PATH" "$node" --input-type=module - "$0" "$work" <<'CHECK_SOURCES' 2>/dev/null || fail '程序文件校验失败，未导入、未发单'
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
const [file,dir] = process.argv.slice(2);
const text = readFileSync(file,'utf8');
const hash = createHash('sha256').update(text).digest('hex');
if (!readFileSync(dir + '/receiver','utf8').endsWith(' ' + hash + '\n')) process.exit(1);
const names = new Set(readdirSync(dir).filter(n => n.endsWith('.ts')));
for (const [,name,body] of text.matchAll(/^cat >"\$work\/([a-z0-9]+\.ts)" <<'NVDA_ONE_SOURCE'\n([\s\S]*?)^NVDA_ONE_SOURCE$/gm)) {
  const path = dir + '/' + name, st = lstatSync(path);
  if (!names.delete(name) || !st.isFile() || st.uid !== 0 || st.nlink !== 1 || (st.mode & 0o7777) !== 0o600 ||
      !readFileSync(path).equals(Buffer.from(body))) process.exit(1);
}
if (names.size) process.exit(1);
CHECK_SOURCES
chmod 644 "$work"/*.ts
chmod 755 "$work"
# 外层独占永久导入标记。内层无权读取该目录，只有匿名管道可按阶段传递本次授权。
status=0
systemd-run --quiet --collect --wait --unit=xyz-io-once-guard.service \
  --property=Type=exec --property=Restart=no --property=RuntimeMaxSec=195 --property=LimitCORE=0 \
  --property=StateDirectory=xyz-io-once-guard --property=StateDirectoryMode=0700 \
  --property=UMask=0077 --property=NoNewPrivileges=yes --property=ProtectHome=yes \
  --property=PrivateTmp=yes --property=PrivateDevices=yes --property=ProtectSystem=strict \
  --property=RestrictAddressFamilies=AF_UNIX --property=StandardOutput=null --property=StandardError=null \
  --property=WorkingDirectory="$work" --property=ReadWritePaths="$work $dest" \
  /usr/bin/env -i PATH="$PATH" "$node" "$work/broker.ts" || status=$?
out=$work/outcome
[[ -f $out && ! -L $out && $(stat -c '%u:%a:%h' "$out") == 0:600:1 && $(stat -c %s "$out") -le 32000 ]] ||
  fail '进程状态不明，请核查原机单次账本和两腿持仓，不要重新开仓'
cat "$out"
case $(cat "$out") in
  *'"status":"ATTENTION"'*) fail '需要核实两边的原单和持仓。保持原签名服务停用，不要删除本轮账本' ;;
  *'"status":"BLOCKED"'*) fail '本次检查未通过，没有发送新开仓指令' ;;
  *'"status":"LOCKED"'*|*'"status":"FLAT"'*|*'"status":"NO_FILL"'*|*'"status":"PARTIAL_FLAT"'*) ;;
  *) fail '进程状态不明，请核查原机单次账本和两腿持仓' ;;
esac
exit "$status"
