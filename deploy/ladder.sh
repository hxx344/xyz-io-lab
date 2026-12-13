#!/usr/bin/env bash
set -euo pipefail
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
export LC_ALL=C
unset NODE_OPTIONS NODE_PATH NODE_EXTRA_CA_CERTS NODE_TLS_REJECT_UNAUTHORIZED
fail() { printf '%s\n' "$1" >&2; exit 1; }
[[ $EUID == 0 && $# == 1 && -d /run/systemd/system ]] || fail '仅供原机管理员使用'
mode=$1
upgrade=false
case "$mode" in
  --activate-nvda-12x3) upgrade=false ;;
  --upgrade-rolling|--upgrade-v2) upgrade=true ;;
  --diagnose|--recover-uncertain) ;;
  *) fail '须明确选择首次启用、升级、诊断或恢复现有执行器' ;;
esac
LADDER_VERSION=__LADDER_VERSION__
lab=/opt/xyz-io-lab
app=/opt/xyz-io-ladder
updater=/opt/xyz-io-ladder-updater
conf=/etc/xyz-io-ladder
unit=xyz-io-ladder.service
service=/etc/systemd/system/$unit
update_unit=xyz-io-ladder-update.service
update_timer=xyz-io-ladder-update.timer
update_service=/etc/systemd/system/$update_unit
update_timer_file=/etc/systemd/system/$update_timer
for dir in / /opt /etc /run /var /var/lib /etc/systemd /etc/systemd/system "$lab"; do
  [[ -d $dir && ! -L $dir && $(stat -c %u "$dir") == 0 ]] &&
    (( (8#$(stat -c %a "$dir") & 8#022) == 0 )) || fail '原机运行目录无效'
done
if [[ $mode != --diagnose ]]; then
  exec 9>/run/xyz-io-ladder.install.lock
  flock -n 9 || fail '已有安装任务'
fi
for exe in systemd-run systemctl pgrep curl useradd getent flock; do command -v "$exe" >/dev/null || fail "缺少 $exe"; done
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
xyz=${rows[1]#*=}; io=${rows[2]#*=}; ref=${rows[0]#*=}
[[ ${xyz,,} == "${io,,}" && ${xyz,,} != "${ref,,}" && ! $xyz =~ ^0x0+$ && ! $ref =~ ^0x0+$ ]] || fail '原机公开账户不一致'
old_dex_stopped() {
  local load active sub main_pid ctrl_pid unit_user ge=0 pg=0
  load=$(systemctl show -p LoadState --value trading-platform-dex.service)
  active=$(systemctl show -p ActiveState --value trading-platform-dex.service)
  sub=$(systemctl show -p SubState --value trading-platform-dex.service)
  main_pid=$(systemctl show -p MainPID --value trading-platform-dex.service)
  ctrl_pid=$(systemctl show -p ControlPID --value trading-platform-dex.service)
  unit_user=$(systemctl show -p User --value trading-platform-dex.service)
  [[ ($load == loaded || $load == not-found || $load == masked) &&
     $active == inactive && $sub == dead && $main_pid == 0 && $ctrl_pid == 0 ]] || return 1
  if [[ $load == loaded && $unit_user != trading-platform-dex ]]; then return 1; fi
  getent passwd trading-platform-dex >/dev/null || ge=$?
  if [[ $ge == 0 ]]; then
    pgrep -u trading-platform-dex >/dev/null || pg=$?
    [[ $pg == 1 ]] || return 1
  elif [[ $ge != 2 ]]; then
    return 1
  fi
  return 0
}
unpack_work() {
  work=$(mktemp -d /opt/.xyz-ladder.XXXXXXXX)
  trap 'rm -rf -- "$work"' EXIT
  mkdir -p "$work/app/src" "$work/app/live" "$work/app/ladder" "$work/updater"
# EMBED_LADDER
# EMBED_UPDATER
  printf '{"type":"module"}\n' >"$work/app/package.json"
  cat >"$work/app/service" <<EOF
[Unit]
Description=XYZ IO independent NVDA ladder
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=300
StartLimitBurst=10

[Service]
Type=simple
User=xyz-io-ladder
Group=xyz-io-ladder
RemoveIPC=yes
RestrictSUIDSGID=yes
RestrictNamespaces=yes
LockPersonality=yes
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
MemoryMax=384M
TasksMax=48

[Install]
WantedBy=multi-user.target
EOF
  cat >"$work/updater/update.service" <<EOF
[Unit]
Description=XYZ IO independent NVDA ladder signed updater
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
RemoveIPC=yes
RestrictSUIDSGID=yes
LockPersonality=yes
StateDirectory=xyz-io-ladder-updater
StateDirectoryMode=0700
WorkingDirectory=/var/lib/xyz-io-ladder-updater
ExecStart=/usr/bin/flock -E 0 -n /run/xyz-io-ladder.install.lock $node $updater/ladder-update.ts
TimeoutStartSec=360
UMask=0077
LimitCORE=0
NoNewPrivileges=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectHome=yes
ProtectSystem=strict
ProtectKernelTunables=yes
ProtectControlGroups=yes
ReadWritePaths=/opt /etc/xyz-io-ladder /run /var/lib/xyz-io-ladder-updater
InaccessiblePaths=-/etc/trading-platform -/etc/trading-platform-dex -/var/lib/trading-platform -/var/lib/trading-platform-dex -/var/lib/xyz-io-once-guard -/var/lib/xyz-io-lab
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
MemoryMax=256M
TasksMax=32
EOF
  cat >"$work/updater/update.timer" <<'EOF'
[Unit]
Description=Check for XYZ IO NVDA ladder signed updates every five minutes

[Timer]
OnActiveSec=5min
OnUnitInactiveSec=5min
AccuracySec=5s

[Install]
WantedBy=timers.target
EOF
  chmod 755 "$work" "$work/app" "$work/app"/{src,live,ladder} "$work/updater"
  chmod 644 "$work/app/package.json" "$work/app/service" "$work/app"/*/*.ts \
    "$work/updater/ladder-update.ts" "$work/updater/update.service" "$work/updater/update.timer"
}
run_ladder_tool() {
  local tool_unit=$1 tool_flag=$2 use_flock=$3
  local cmd=("$node" "$work/app/ladder/run.ts" "$tool_flag")
  if [[ $use_flock == true ]]; then
    cmd=(/usr/bin/flock -n -F .lock "${cmd[@]}")
  fi
  systemd-run --quiet --pipe --wait --collect --unit="$tool_unit" -p User=xyz-io-ladder -p Group=xyz-io-ladder \
    -p StateDirectory=xyz-io-ladder -p StateDirectoryMode=0700 -p WorkingDirectory=/var/lib/xyz-io-ladder \
    -p ProtectSystem=strict -p PrivateNetwork=yes -p NoNewPrivileges=yes -p LimitCORE=0 -p UMask=0077 \
    -p "EnvironmentFile=$accounts" -p "LoadCredential=agent:$conf/agent" "${cmd[@]}"
}
put_root_file() {
  local src=$1 dst=$2 next
  if [[ ! -f $dst || -L $dst || $(stat -c '%u:%a' "$dst") != 0:644 ]] || ! cmp -s "$src" "$dst"; then
    next=$(mktemp "$dst.XXXXXXXX")
    install -m 644 "$src" "$next"
    mv -fT "$next" "$dst"
    return 0
  fi
  return 1
}
install_updater() {
  local unit_changed=0 upd_state_dir=/var/lib/xyz-io-ladder-updater
  if [[ -e $updater || -L $updater ]]; then
    [[ -d $updater && ! -L $updater && $(stat -c %u:%a "$updater") == 0:755 ]] || fail '自动更新器目录无效'
  else
    install -d -m 755 "$updater"
  fi
  if [[ -e $upd_state_dir || -L $upd_state_dir ]]; then
    [[ -d $upd_state_dir && ! -L $upd_state_dir && $(stat -c %u:%a "$upd_state_dir") == 0:700 ]] || fail '自动更新器状态目录无效'
  fi
  put_root_file "$work/updater/ladder-update.ts" "$updater/ladder-update.ts" || true
  if put_root_file "$work/updater/update.service" "$update_service"; then unit_changed=1; fi
  if put_root_file "$work/updater/update.timer" "$update_timer_file"; then unit_changed=1; fi
  if ((unit_changed)); then
    systemctl daemon-reload
  fi
  env -i PATH="$PATH" "$node" "$updater/ladder-update.ts" --init-state \
    --version "$LADDER_VERSION" --app-dir "$app" --lab-dir "$lab" \
    --updater-state-dir "$upd_state_dir" >/dev/null
  systemctl is-enabled --quiet "$update_timer" || systemctl enable "$update_timer" >/dev/null
  systemctl is-active --quiet "$update_timer" || systemctl start "$update_timer"
}
if [[ $mode == --diagnose ]]; then
  state=/var/lib/xyz-io-ladder
  printf '=== xyz-io-ladder.service ===\n'
  systemctl show -p LoadState,ActiveState,SubState,MainPID,ControlPID,Result,ExecMainStatus "$unit" || true
  printf '=== xyz-io-ladder-update.timer ===\n'
  systemctl show -p LoadState,UnitFileState,ActiveState,SubState "$update_timer" || true
  printf '=== trading-platform-dex.service ===\n'
  systemctl show -p LoadState,ActiveState,SubState,MainPID,ControlPID,User trading-platform-dex.service || true
  ge=0; getent passwd trading-platform-dex >/dev/null || ge=$?
  if [[ $ge == 0 ]]; then
    pg=0; pgrep -u trading-platform-dex >/dev/null || pg=$?
    printf 'old_dex_proc=%s\n' "$([[ $pg == 0 ]] && echo active || [[ $pg == 1 ]] && echo none || echo error)"
  else
    printf 'old_dex_user=%s\n' "$([[ $ge == 2 ]] && echo absent || echo error)"
  fi
  printf 'paused=%s flatten=%s upgrading=%s agent=%s\n' \
    "$([[ -e $conf/paused ]] && echo yes || echo no)" \
    "$([[ -e $conf/flatten ]] && echo yes || echo no)" \
    "$([[ -e $app/.upgrading ]] && echo yes || echo no)" \
    "$([[ -f $conf/agent && ! -L $conf/agent ]] && echo present || echo missing)"
  if [[ -f /var/lib/xyz-io-ladder-updater/state.json && ! -L /var/lib/xyz-io-ladder-updater/state.json ]]; then
    upd_state=$(cat /var/lib/xyz-io-ladder-updater/state.json 2>/dev/null || true)
    if [[ -n $upd_state && $upd_state != *'0x'* ]]; then
      printf 'updater_state=%s\n' "$upd_state"
    fi
  fi
  if systemctl is-active --quiet "$unit"; then
    live=$(curl --noproxy '*' -fsS --max-time 1 -H 'X-XYZ-Lab: 1' http://127.0.0.1:18745/v1/ladder 2>/dev/null || true)
    if [[ -n $live && $live != *'0x'* ]]; then
      printf 'live_view=%s\n' "$live"
    else
      printf 'live_view=unavailable\n'
    fi
  fi
  if [[ -f $conf/agent && ! -L $conf/agent && -f $state/state.json && ! -L $state/state.json ]] && id -u xyz-io-ladder >/dev/null 2>&1; then
    unpack_work
    diag_out=$(run_ladder_tool "xyz-io-ladder-diagnose-$$" --diagnose false) || fail '无法读取账本诊断'
    [[ $diag_out != *'0x'* ]] || fail '诊断输出异常'
    printf 'store_diagnosis=%s\n' "$diag_out"
  else
    printf 'store_diagnosis=missing\n'
  fi
  printf '=== recent journal ===\n'
  journalctl -u "$unit" --no-pager -n 30 2>/dev/null || true
  exit 0
fi
if [[ $mode == --recover-uncertain ]]; then
  state=/var/lib/xyz-io-ladder
  old_dex_stopped || fail '旧 DEX 还在运行或状态未知，拒绝恢复'
  [[ -d $app && ! -L $app && $(stat -c %u:%a "$app") == 0:755 ]] || fail '原执行程序目录无效'
  [[ -d $conf && ! -L $conf && $(stat -c %u:%a "$conf") == 0:755 ]] || fail '独立配置异常'
  [[ -f $conf/agent && ! -L $conf/agent && $(stat -c %u:%a "$conf/agent") == 0:600 ]] || fail '独立授权缺失'
  [[ -f $conf/identity && ! -L $conf/identity && $(stat -c %u:%a "$conf/identity") == 0:600 &&
     $(id -u xyz-io-ladder) != 0 && $(id -Gn xyz-io-ladder) == xyz-io-ladder &&
     $(getent passwd xyz-io-ladder) == *:/nonexistent:/usr/sbin/nologin ]] &&
    getent passwd xyz-io-ladder | cmp -s - "$conf/identity" || fail '独立服务身份不符'
  act_state=$(systemctl show -p ActiveState --value "$unit")
  sub_state=$(systemctl show -p SubState --value "$unit")
  [[ ( ( $act_state == inactive && $sub_state == dead ) ||
       ( $act_state == failed && $sub_state == failed ) ) &&
     $(systemctl show -p MainPID --value "$unit") == 0 &&
     $(systemctl show -p ControlPID --value "$unit") == 0 ]] || fail '请先停止 xyz-io-ladder.service 再恢复'
  pg=0; pgrep -u xyz-io-ladder >/dev/null || pg=$?
  [[ $pg == 1 ]] || fail '仍有 xyz-io-ladder 活跃进程'
  [[ -d $state && ! -L $state && $(stat -c %U:%a "$state") == xyz-io-ladder:700 &&
     -f $state/state.json && ! -L $state/state.json && $(stat -c %U:%a "$state/state.json") == xyz-io-ladder:600 ]] ||
    fail '没有有效的既有账本'
  unpack_work
  rec_out=$(run_ladder_tool "xyz-io-ladder-recover-$$" --clear-uncertain true) || fail '不满足受控解除条件，保留原有停新与账本'
  printf '已解除 stop=uncertain：%s\n' "$rec_out"
  if [[ -e $conf/paused || -L $conf/paused ]]; then
    printf '保留原有手动停新标记 /etc/xyz-io-ladder/paused。\n'
  fi
  if [[ -e $conf/flatten || -L $conf/flatten ]]; then
    printf '保留原有安全平仓标记 /etc/xyz-io-ladder/flatten。\n'
  fi
  exit 0
fi
if ! systemctl is-active --quiet "$unit"; then
  env -i PATH="$PATH" "$node" -e 'const s=require("node:net").createServer();s.once("error",()=>process.exit(1));s.listen(18745,"127.0.0.1",()=>s.close())' ||
    fail '执行器回环端口已被占用'
fi
old_dex_stopped || fail '旧 DEX 还在运行或状态未知，未接管'
unpack_work
new=false
if [[ -e $app || -L $app ]]; then
  [[ -d $app && ! -L $app && $(stat -c %u:%a "$app") == 0:755 ]] || fail '原执行程序目录无效'
  $upgrade || diff -qr "$work/app" "$app" >/dev/null ||
    fail '已有其他版本，保留服务和账本，未自动覆盖'
  [[ -d $conf && ! -L $conf && $(stat -c %u:%a "$conf") == 0:755 ]] || fail '独立配置异常'
  if [[ -f $service && ! -L $service ]] && { cmp -s "$work/app/service" "$service" ||
      ($upgrade && { cmp -s <(sed -e 's/^StartLimitIntervalSec=300$/StartLimitIntervalSec=120/' -e 's/^StartLimitBurst=10$/StartLimitBurst=3/' "$work/app/service") "$service" ||
        cmp -s <(sed -e 's/^StartLimitIntervalSec=300$/StartLimitIntervalSec=120/' -e 's/^StartLimitBurst=10$/StartLimitBurst=3/' -e 's/^MemoryMax=384M$/MemoryMax=256M/' "$work/app/service") "$service"; }); }; then
    [[ -f $conf/agent && ! -L $conf/agent && $(stat -c %u:%a "$conf/agent") == 0:600 ]] || fail '独立授权缺失，拒绝重建'
    if ! $upgrade; then printf '版本一致，保留授权及账本，不重启运行中的服务。\n'; fi
  else
    $upgrade && fail '原单元缺失或不匹配，拒绝升级'
    [[ ! -e $service && ! -L $service && -f $conf/installing && ! -L $conf/installing &&
       $(stat -c %u:%a "$conf/installing") == 0:600 ]] || fail '存在其他配置，未覆盖'
    new=true
  fi
else
  $upgrade && fail '升级仅允许已启用的独立执行器，不创建新授权'
  for path in "$service" "$service.d" "$conf" /var/lib/{,private/}xyz-io-ladder; do
    [[ ! -e $path && ! -L $path ]] || fail '已有独立状态，拒绝覆盖'
  done
  if getent passwd xyz-io-ladder >/dev/null; then fail '服务身份已被占用'; else [[ $? == 2 ]] || exit 1; fi
  if getent group xyz-io-ladder >/dev/null; then fail '服务组已被占用'; else [[ $? == 2 ]] || exit 1; fi
  [[ $(systemctl show -p LoadState --value "$unit") == not-found ]] || fail '已有其他服务，未替换'
  install -d -m 755 "$conf"
  install -m 600 /dev/null "$conf/installing"
  mv -T "$work/app" "$app"
  new=true
fi
# Ubuntu 上动态身份的系统总线连接可能被断开。单独建立不能登录、无补充组的低权限系统用户。
if $new && [[ ! -e $conf/identity && ! -L $conf/identity ]]; then
  useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin xyz-io-ladder
  getent passwd xyz-io-ladder >"$conf/identity"
fi
[[ -f $conf/identity && ! -L $conf/identity && $(stat -c %u:%a "$conf/identity") == 0:600 &&
   $(id -u xyz-io-ladder) != 0 && $(id -Gn xyz-io-ladder) == xyz-io-ladder &&
   $(getent passwd xyz-io-ladder) == *:/nonexistent:/usr/sbin/nologin ]] &&
  getent passwd xyz-io-ladder | cmp -s - "$conf/identity" || fail '独立服务身份不符，未启动'

if $upgrade; then
  # 手动 --upgrade-v2 与自动更新器共用同一套方案 A 切换与自动回滚状态机；
  # 仅在切换/核验全部通过后才安装并启用 xyz-io-ladder-update.timer。
  env -i PATH="$PATH" "$node" "$work/updater/ladder-update.ts" --apply-local \
    --stage "$work/app" --lab-dir "$lab" --app-dir "$app" --conf-dir "$conf" \
    --state-dir /var/lib/xyz-io-ladder --updater-state-dir /var/lib/xyz-io-ladder-updater \
    --unit "$unit" --service-file "$service"
  install_updater
  printf '自动升级定时器已启用（xyz-io-ladder-update.timer，r%s 起仅同源 Ed25519 签名通道自动滚动）。\n' "$((LADDER_VERSION + 1))"
  exit 0
fi

if $new; then
  if [[ -e $conf/agent || -L $conf/agent ]]; then
    [[ -f $conf/agent && ! -L $conf/agent && $(stat -c %u:%a "$conf/agent") == 0:600 ]] || fail '原授权异常'
    env -i PATH="$PATH" CREDENTIALS_DIRECTORY="$conf" "$node" "$app/ladder/signer.ts" --address >"$conf/public"
  else
    [[ ! -e /var/lib/xyz-io-ladder && ! -L /var/lib/xyz-io-ladder && ! -e /var/lib/private/xyz-io-ladder ]] ||
      fail '账本已存在，不重置授权'
    env -i PATH="$PATH" "$node" "$app/ladder/signer.ts" --create >"$conf/public"
  fi
  systemd-run --quiet --wait --collect --unit="xyz-io-ladder-enroll-$$" -p User=xyz-io-ladder -p Group=xyz-io-ladder \
    -p StateDirectory=xyz-io-ladder -p StateDirectoryMode=0700 -p ProtectSystem=strict -p PrivateNetwork=yes \
    -p NoNewPrivileges=yes -p LimitCORE=0 -p UMask=0077 -p "EnvironmentFile=$accounts" -p "LoadCredential=agent:$conf/agent" \
    "$node" "$app/ladder/run.ts" --enroll
  install -m 644 "$app/service" "$service"
fi
if [[ -f $conf/installing ]]; then
  systemctl daemon-reload
  rm -- "$conf/installing"
fi
[[ -z $(systemctl show -p DropInPaths --value "$unit") && $(systemctl show -p FragmentPath --value "$unit") == "$service" ]] ||
  fail '存在额外服务配置，未启动'
systemctl enable --now "$unit"
for attempt in {1..25}; do
  if reply=$(curl --noproxy '*' -ifsS --max-time 1 -H 'X-XYZ-Lab: 1' http://127.0.0.1:18745/v1/ladder 2>/dev/null); then
    pid=$(systemctl show -p MainPID --value "$unit")
    [[ $pid =~ ^[1-9][0-9]*$ && $reply == *'"schema":1'* && $reply == *'"symbol":"NVDA"'* ]] &&
      grep -Fxq "X-Worker-Pid: $pid" <<<"${reply//$'\r'/}" && systemctl is-active --quiet "$unit" ||
      fail '执行器回报与进程不符'
    install_updater
    printf 'NVDA 执行器已启动。每腿每档最多 12 USDC，三档上限 36，累计现金亏损 1 USDC 停新。\n'
    if $new || [[ $reply == *'"reason":"authorization"'* ]]; then
      printf '首次使用请在原账户 https://app.hyperliquid.xyz/API 批准下面的专用 API 钱包。使用未占用的新名称，勿替换已有钱包。核实后自动启动交易。\n'
      cat "$conf/public"
    fi
    if [[ $reply == *'"reason":"network"'* || $reply == *'"reason":"blocked"'* ]]; then
      printf '交易所或账户校验暂不可用，等待自动重试，无需重复批准。\n'
    fi
    printf '仅停新并保留减仓能力可运行 sudo touch /etc/xyz-io-ladder/paused\n'
    printf '受控只减仓平净归零并保持停新可运行 sudo touch /etc/xyz-io-ladder/flatten\n'
    printf '签名通道自动升级定时器已开启（xyz-io-ladder-update.timer）。\n'
    if command -v tailscale >/dev/null; then
      host=$(tailscale ip -4 2>/dev/null | head -n1 || true)
      [[ -z $host ]] || printf '指定采集电脑的专网看板 http://%s:18743/monitor\n' "$host"
    fi
    exit 0
  fi
  sleep 1
done
fail '未取得独立执行器状态，保留授权和账本。请检查 xyz-io-ladder.service'
