#!/usr/bin/env bash
set -euo pipefail
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
unset NODE_OPTIONS NODE_PATH NODE_EXTRA_CA_CERTS NODE_TLS_REJECT_UNAUTHORIZED
fail() { printf '%s\n' "$1" >&2; exit 1; }
[[ $EUID == 0 && $# == 1 && $1 == --activate-nvda-12x3 && -d /run/systemd/system ]] ||
  fail '仅供原机管理员明确启用 NVDA 三档实盘，每档每腿上限 12 USDC'
lab=/opt/xyz-io-lab
app=/opt/xyz-io-ladder
conf=/etc/xyz-io-ladder
unit=xyz-io-ladder.service
service=/etc/systemd/system/$unit
for dir in / /opt /etc /run /var /var/lib /etc/systemd /etc/systemd/system "$lab"; do
  [[ -d $dir && ! -L $dir && $(stat -c %u "$dir") == 0 ]] &&
    (( (8#$(stat -c %a "$dir") & 8#022) == 0 )) || fail '原机运行目录无效'
done
exec 9>/run/xyz-io-ladder.install.lock
flock -n 9 || fail '已有安装任务'
for exe in systemd-run systemctl pgrep curl; do command -v "$exe" >/dev/null || fail "缺少 $exe"; done
node=
for file in "$lab/node" /usr/bin/node; do
  if [[ -f $file && ! -L $file && $(stat -c %u:%a "$file") == 0:755 ]] &&
      env -i PATH="$PATH" "$file" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a===24 && b>=15?0:1)'; then
    node=$file
    break
  fi
done
[[ -n $node ]] || fail '缺少原机 Node 24.15+'
accounts=$lab/accounts.env
[[ -f $accounts && ! -L $accounts && $(stat -c %u:%a "$accounts") == 0:600 ]] || fail '缺少原机公开账户配置'
mapfile -t rows < "$accounts"
[[ ${#rows[@]} == 3 && ${rows[0]} =~ ^XYZ_REFERENCE=0x[0-9a-fA-F]{40}$ &&
   ${rows[1]} =~ ^XYZ_ACCOUNT=0x[0-9a-fA-F]{40}$ && ${rows[2]} =~ ^IO_ACCOUNT=0x[0-9a-fA-F]{40}$ ]] || fail '账户配置不完整'
[[ $(systemctl show -p ActiveState --value trading-platform-dex.service) == inactive &&
   $(systemctl show -p LoadState --value trading-platform-dex.service) == loaded ]] || fail '旧 DEX 还在运行或状态未知，未接管'
if pgrep -u trading-platform-dex >/dev/null; then fail '旧签名进程仍在运行'; else [[ $? == 1 ]] || fail '无法核实旧签名身份'; fi
work=$(mktemp -d /opt/.xyz-ladder.XXXXXXXX)
trap 'rm -rf -- "$work"' EXIT
mkdir -p "$work/src" "$work/live" "$work/ladder"
# EMBED_LADDER
printf '{"type":"module"}\n' >"$work/package.json"
chmod 755 "$work" "$work"/{src,live,ladder}
chmod 644 "$work/package.json" "$work"/*/*.ts
cat >"$work/service" <<EOF
[Unit]
Description=XYZ IO independent NVDA ladder
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=120
StartLimitBurst=3

[Service]
Type=simple
User=xyz-io-ladder
DynamicUser=yes
StateDirectory=xyz-io-ladder
StateDirectoryMode=0700
WorkingDirectory=/var/lib/xyz-io-ladder
EnvironmentFile=$accounts
LoadCredential=agent:$conf/agent
ExecStart=/usr/bin/flock -n -F .lock $node $app/ladder/run.ts --nvda-12x3
Restart=on-failure
RestartSec=10
TimeoutStopSec=30
UMask=0077
LimitCORE=0
NoNewPrivileges=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectHome=yes
ProtectSystem=strict
ProtectKernelTunables=yes
ProtectControlGroups=yes
InaccessiblePaths=-/etc/trading-platform -/etc/trading-platform-dex -/var/lib/trading-platform -/var/lib/trading-platform-dex -/var/lib/xyz-io-once-guard -/var/lib/xyz-io-lab
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX AF_NETLINK
MemoryMax=256M
TasksMax=48

[Install]
WantedBy=multi-user.target
EOF
if [[ -e $app || -L $app ]]; then
  [[ -d $app && ! -L $app && $(stat -c %u:%a "$app") == 0:755 && -f $service && ! -L $service ]] &&
    diff -qr "$work" "$app" >/dev/null && cmp -s "$work/service" "$service" ||
    fail '已有其他版本，保留服务和账本，未自动覆盖'
  [[ -d $conf && ! -L $conf && $(stat -c %u:%a "$conf") == 0:755 && -f $conf/agent && ! -L $conf/agent &&
     $(stat -c %u:%a "$conf/agent") == 0:600 ]] || fail '独立授权缺失，拒绝重建'
  printf '版本一致，保留授权及账本，不重启运行中的服务。\n'
else
  for path in "$service" "$service.d" "$conf" /var/lib/{,private/}xyz-io-ladder; do
    [[ ! -e $path && ! -L $path ]] || fail '已有独立状态，拒绝覆盖'
  done
  if getent passwd xyz-io-ladder >/dev/null; then fail '服务身份已被占用'; else [[ $? == 2 ]] || exit 1; fi
  [[ $(systemctl show -p LoadState --value "$unit") == not-found ]] || fail '已有其他服务，未替换'
  install -d -m 755 "$conf"
  mv -T "$work" "$app"
  env -i PATH="$PATH" "$node" "$app/ladder/signer.ts" --create >"$conf/public"
  systemd-run --quiet --wait --collect --unit=xyz-io-ladder-enroll -p DynamicUser=yes -p User=xyz-io-ladder \
    -p StateDirectory=xyz-io-ladder -p StateDirectoryMode=0700 -p ProtectSystem=strict -p PrivateNetwork=yes \
    -p NoNewPrivileges=yes -p LimitCORE=0 -p UMask=0077 -p "EnvironmentFile=$accounts" -p "LoadCredential=agent:$conf/agent" \
    "$node" "$app/ladder/run.ts" --enroll
  install -m 644 "$app/service" "$service"
  systemctl daemon-reload
fi
[[ -z $(systemctl show -p DropInPaths --value "$unit") && $(systemctl show -p FragmentPath --value "$unit") == "$service" ]] ||
  fail '存在额外服务配置，未启动'
systemctl enable --now "$unit"
for attempt in {1..25}; do
  if reply=$(curl --noproxy '*' -fsS --max-time 1 -H 'X-XYZ-Lab: 1' http://127.0.0.1:18745/v1/ladder 2>/dev/null); then
    [[ $reply == *'"schema":1'* ]] || fail '执行器回报不符'
    printf 'NVDA 执行器已启动。每腿每档最多 12 USDC，三档上限 36，累计现金亏损 1 USDC 停新。\n'
    if [[ $reply == *'"reason":"authorization"'* ]]; then
      printf '首次使用请在原账户 https://app.hyperliquid.xyz/API 批准下面的专用 API 钱包。使用未占用的新名称，勿替换已有钱包。核实后自动启动交易。\n'
      cat "$conf/public"
    fi
    printf '仅停新并保留减仓能力可运行 sudo touch /etc/xyz-io-ladder/paused\n'
    if command -v tailscale >/dev/null; then
      host=$(tailscale ip -4 2>/dev/null | head -n1 || true)
      [[ -z $host ]] || printf '指定采集电脑的专网看板 http://%s:18743/monitor\n' "$host"
    fi
    exit 0
  fi
  sleep 1
done
fail '未取得独立执行器状态，保留授权和账本。请检查 xyz-io-ladder.service'
