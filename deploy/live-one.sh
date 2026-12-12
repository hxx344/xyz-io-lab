#!/usr/bin/env bash
# 独立、手动、单次。无启用服务、安装、定时、开放端口或自动重启入口。
set -euo pipefail
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
unset NODE_OPTIONS NODE_PATH NODE_EXTRA_CA_CERTS NODE_TLS_REJECT_UNAUTHORIZED
fail() { printf '%s\n' "$1" >&2; exit 1; }
[[ $EUID == 0 && -d /run/systemd/system && $# == 2 && $1 == --nvda-one && $2 =~ ^[a-zA-Z0-9_-]{43}$ ]] ||
  fail '仅支持原机 root 终端手动启动一次 NVDA 测时'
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
[[ $(systemctl show trading-platform-dex.service -p ActiveState --value) == inactive ]] ||
  fail '旧 DEX 签名服务未停用，未导入、未发单'
if getent passwd xyz-io-live-one >/dev/null; then fail '执行身份已占用，请核查在途状态'; fi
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
chmod 644 "$work"/*.ts
chmod 755 "$work"
# 外层只读旧文件并用匿名管道传递两项必要数据。内层无 root 权限，唯一可写状态目录跨重启保留。
status=0
systemd-run --quiet --collect --wait --unit=xyz-io-once-guard.service \
  --property=Type=exec --property=Restart=no --property=RuntimeMaxSec=135 --property=LimitCORE=0 \
  --property=UMask=0077 --property=NoNewPrivileges=yes --property=ProtectHome=yes \
  --property=PrivateTmp=yes --property=PrivateDevices=yes --property=ProtectSystem=strict \
  --property=RestrictAddressFamilies=AF_UNIX --property=StandardOutput=null --property=StandardError=null \
  --property=WorkingDirectory="$work" --property=ReadWritePaths="$work $dest" \
  /usr/bin/env -i PATH="$PATH" "$node" "$work/broker.ts" || status=$?
out=$work/outcome
[[ -f $out && ! -L $out && $(stat -c '%u:%a:%h' "$out") == 0:600:1 && $(stat -c %s "$out") -le 32000 ]] ||
  fail '进程状态不明，请核查原机单次账本和两腿持仓，不要重新开仓'
cat "$out"
if grep -q '"status":"ATTENTION"' "$out"; then
  fail '需要核实两边的原单和持仓。保持原签名服务停用，不要删除本轮账本'
fi
if grep -q '"status":"BLOCKED"' "$out"; then
  fail '本次检查未通过，没有发送新开仓指令'
fi
exit "$status"
