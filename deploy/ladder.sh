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
lab=/opt/xyz-io-lab
app=/opt/xyz-io-ladder
conf=/etc/xyz-io-ladder
unit=xyz-io-ladder.service
service=/etc/systemd/system/$unit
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
  mkdir -p "$work/src" "$work/live" "$work/ladder"
# EMBED_LADDER
  printf '{"type":"module"}\n' >"$work/package.json"
  chmod 755 "$work" "$work"/{src,live,ladder}
  chmod 644 "$work/package.json" "$work"/*/*.ts
}
run_ladder_tool() {
  local tool_unit=$1 tool_flag=$2 use_flock=$3
  local cmd=("$node" "$work/ladder/run.ts" "$tool_flag")
  if [[ $use_flock == true ]]; then
    cmd=(/usr/bin/flock -n -F .lock "${cmd[@]}")
  fi
  systemd-run --quiet --pipe --wait --collect --unit="$tool_unit" -p User=xyz-io-ladder -p Group=xyz-io-ladder \
    -p StateDirectory=xyz-io-ladder -p StateDirectoryMode=0700 -p WorkingDirectory=/var/lib/xyz-io-ladder \
    -p ProtectSystem=strict -p PrivateNetwork=yes -p NoNewPrivileges=yes -p LimitCORE=0 -p UMask=0077 \
    -p "EnvironmentFile=$accounts" -p "LoadCredential=agent:$conf/agent" "${cmd[@]}"
}
if [[ $mode == --diagnose ]]; then
  state=/var/lib/xyz-io-ladder
  printf '=== xyz-io-ladder.service ===\n'
  systemctl show -p LoadState,ActiveState,SubState,MainPID,ControlPID,Result,ExecMainStatus "$unit" || true
  printf '=== trading-platform-dex.service ===\n'
  systemctl show -p LoadState,ActiveState,SubState,MainPID,ControlPID,User trading-platform-dex.service || true
  ge=0; getent passwd trading-platform-dex >/dev/null || ge=$?
  if [[ $ge == 0 ]]; then
    pg=0; pgrep -u trading-platform-dex >/dev/null || pg=$?
    printf 'old_dex_proc=%s\n' "$([[ $pg == 0 ]] && echo active || [[ $pg == 1 ]] && echo none || echo error)"
  else
    printf 'old_dex_user=%s\n' "$([[ $ge == 2 ]] && echo absent || echo error)"
  fi
  printf 'paused=%s upgrading=%s agent=%s\n' \
    "$([[ -e $conf/paused ]] && echo yes || echo no)" \
    "$([[ -e $app/.upgrading ]] && echo yes || echo no)" \
    "$([[ -f $conf/agent && ! -L $conf/agent ]] && echo present || echo missing)"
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
    diag_out=$(run_ladder_tool xyz-io-ladder-diagnose --diagnose false) || fail '无法读取账本诊断'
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
  rec_out=$(run_ladder_tool xyz-io-ladder-recover --clear-uncertain true) || fail '不满足受控解除条件，保留原有停新与账本'
  printf '已解除 stop=uncertain：%s\n' "$rec_out"
  if [[ -e $conf/paused || -L $conf/paused ]]; then
    printf '保留原有手动停新标记 /etc/xyz-io-ladder/paused。\n'
  fi
  exit 0
fi
if ! systemctl is-active --quiet "$unit"; then
  env -i PATH="$PATH" "$node" -e 'const s=require("node:net").createServer();s.once("error",()=>process.exit(1));s.listen(18745,"127.0.0.1",()=>s.close())' ||
    fail '执行器回环端口已被占用'
fi
old_dex_stopped || fail '旧 DEX 还在运行或状态未知，未接管'
unpack_work
cat >"$work/service" <<EOF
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
new=false
if [[ -e $app || -L $app ]]; then
  [[ -d $app && ! -L $app && $(stat -c %u:%a "$app") == 0:755 ]] || fail '原执行程序目录无效'
  $upgrade || diff -qr "$work" "$app" >/dev/null ||
    fail '已有其他版本，保留服务和账本，未自动覆盖'
  [[ -d $conf && ! -L $conf && $(stat -c %u:%a "$conf") == 0:755 ]] || fail '独立配置异常'
  if [[ -f $service && ! -L $service ]] && { cmp -s "$work/service" "$service" ||
      ($upgrade && { cmp -s <(sed -e 's/^StartLimitIntervalSec=300$/StartLimitIntervalSec=120/' -e 's/^StartLimitBurst=10$/StartLimitBurst=3/' "$work/service") "$service" ||
        cmp -s <(sed -e 's/^StartLimitIntervalSec=300$/StartLimitIntervalSec=120/' -e 's/^StartLimitBurst=10$/StartLimitBurst=3/' -e 's/^MemoryMax=384M$/MemoryMax=256M/' "$work/service") "$service"; }); }; then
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
  mv -T "$work" "$app"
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
# 只检查服务自己的脱敏回报，不读账本内容。回报来自持有互斥锁的既有服务。
flat_report() {
  local pid
  pid=$(systemctl show -p MainPID --value "$unit") || return 1
  [[ $pid =~ ^[1-9][0-9]*$ ]] && systemctl is-active --quiet "$unit" || return 1
  env -i PATH="$PATH" "$node" -e '
    const [pid,phase,since,policy] = process.argv.slice(1);
    const reject = () => process.exit(1);
    const req = require("node:http").get({ hostname:"127.0.0.1", port:18745, path:"/v1/ladder",
      headers:{"X-XYZ-Lab":"1"}, signal:AbortSignal.timeout(1200), agent:false }, res=>{
      if(res.statusCode!==200 || res.headers["x-worker-pid"]!==pid || res.headers["content-type"]!=="application/json") reject();
      let body="";
      res.on("error",reject).on("data",chunk=>{ body+=chunk; if(body.length>16384) reject() }).on("end",()=>{
        const r=JSON.parse(body), now=Date.now();
        if(!res.complete || r.schema!==1 || r.symbol!=="NVDA" || !Number.isSafeInteger(r.at) ||
          r.at>now || now-r.at>3000 || !Number.isSafeInteger(r.checkedAt) || r.checkedAt>r.at ||
          now-r.checkedAt>30000 || r.checkedAt<Number(since) || r.xyzQty!==0 || r.ioQty!==0 ||
          r.layers!==0 || r.side!==null || !Number.isSafeInteger(r.cycles) ||
          ![r.cashUsdc,r.feeUsdc,r.fundingUsdc].every(Number.isFinite)) reject();
        const paused = r.state==="halted" && r.reason==="paused";
        if(phase==="before" ? !(paused || ["waiting","watching"].includes(r.state)) : !paused) reject();
        if(policy==="legacy") { if("rolling" in r) reject(); }
        else if(r.rolling?.policy!==policy) reject();
        const state=[r.cycles,r.cashUsdc,r.feeUsdc,r.fundingUsdc,r.lastAt,r.lastAction];
        console.log(require("node:crypto").createHash("sha256").update(JSON.stringify(state)).digest("hex"));
      });
    });
    req.on("error", reject).on("upgrade", reject);
  ' "$pid" "$1" "$2" "$3" 2>/dev/null
}
wait_flat() {
  local value attempt
  for attempt in {1..35}; do
    if value=$(flat_report "$1" "$2" "$3") && [[ $value == "$baseline" ]]; then return 0; fi
    sleep 1
  done
  return 1
}
restore_ladder() {
  trap - EXIT HUP INT TERM
  printf '切换未完成，保留停新和原有账本。\n' >&2
  # 已把安装器的临时标记移开时，回退仍须先确保旧版能识别停新。
  if [[ ! -e $paused && ! -L $paused ]]; then (set -C; : >"$paused") || exit 1; fi
  [[ -f $paused && ! -L $paused && $(stat -c %u "$paused") == 0 ]] || exit 1
  if [[ -d $backup ]]; then
    systemctl stop "$unit" || exit 1
    if [[ -d $app ]]; then mv -T "$app" "$work" || exit 1; fi
    mv -T "$backup" "$app" || exit 1
    if [[ -f $app/service ]] && ! cmp -s "$app/service" "$service"; then
      install -m 644 "$app/service" "$service" || exit 1
      systemctl daemon-reload || exit 1
    fi
  fi
  # 新程序连续退出可能已耗尽本单元的启动次数。只对原执行器清理失败状态。
  systemctl reset-failed "$unit" || [[ $(systemctl show -p ActiveState --value "$unit") == inactive ]] || exit 1
  local restarted
  restarted=$(date +%s%3N)
  systemctl start "$unit" || exit 1
  wait_flat paused "$restarted" "$prior_policy" || fail '旧程序尚未完成暂停核账，请检查服务，保留暂停'
  printf '已恢复旧程序，保持停新，请核对执行器状态。\n' >&2
  rm -rf -- "$work"
  exit 1
}
if $upgrade; then
  r11_hash=72b2fbbdea43fc03db0d50c58511075968b86ab517cb6e7601cfdfe03e5211c5
  r17_hash=2c484bddc5523c327aec81be9cb8e8451132d3ab6fd518ddddd9c61588ce953c
  r18_hash=c04ab22f9bd507a5a66b486548feaa8565d0d0d41ecfec572926d73ea7ea671e
  r19_hash=82ff1d5c3b80f00300a95f68a3dcc45ad504191e334011901a3f7d66d0e270f9
  r20_hash=fd964e5ecd1ae60c506a2fa72815835bbce06548ac17c3e4d5ac7e8e5c315ef8
  paused=$conf/paused
  state=/var/lib/xyz-io-ladder
  [[ ! -e $conf/installing && ! -L $conf/installing && $(stat -c %u:%a "$service") == 0:644 &&
     -z $(systemctl show -p DropInPaths --value "$unit") && $(systemctl show -p FragmentPath --value "$unit") == "$service" &&
     $(systemctl show -p NeedDaemonReload --value "$unit") == no ]] && systemctl is-active --quiet "$unit" ||
    fail '原执行器未运行或加载配置不一致，未升级'
  [[ -d $state && ! -L $state && $(stat -c %U:%a "$state") == xyz-io-ladder:700 &&
     -f $state/state.json && ! -L $state/state.json && $(stat -c %U:%a "$state/state.json") == xyz-io-ladder:600 ]] ||
    fail '没有有效的既有账本，未升级'
  invalid=$(find "$app" \( ! -uid 0 -o -perm /022 -o ! \( -type d -o -type f \) \) -print -quit)
  [[ -z $invalid ]] && cmp -s "$app/service" "$service" && cmp -s "$app/package.json" "$work/package.json" ||
    fail '原程序或权限不匹配，未升级'
  if diff -qr "$work" "$app" >/dev/null; then
    printf '已安装相同 carry-v2 版本，未重启或修改停新状态。\n'
    exit 0
  fi
  prior=$(cd "$app" && sha256sum ladder/*.ts live/*.ts src/*.ts | sha256sum)
  prior=${prior%% *}
  if [[ $prior == "$r11_hash" ]]; then
    backup=$app.r11
    prior_policy=legacy
  elif [[ $prior == "$r17_hash" ]]; then
    backup=$app.r17
    prior_policy=percentile-v1
  elif [[ $prior == "$r18_hash" ]]; then
    backup=$app.r18
    prior_policy=carry-v2
  elif [[ $prior == "$r19_hash" ]]; then
    backup=$app.r19
    prior_policy=carry-v2
  elif [[ $prior == "$r20_hash" ]]; then
    backup=$app.r20
    prior_policy=carry-v2
  else
    fail '仅支持从正式 r11、r13–r17、r18、r19 或 r20 升级，原程序和备份保留'
  fi
  [[ ! -e $backup && ! -L $backup ]] || fail '已有对应版本备份，原程序和备份保留'
  baseline=$(flat_report before 0 "$prior_policy") || fail '当前未核实双腿空仓无单或仍有在途，原执行器保持运行'
  [[ $baseline =~ ^[0-9a-f]{64}$ ]] || fail '原核账回报不完整'
  token=
  : >"$work/.upgrading"
  if [[ ! -e $paused && ! -L $paused ]]; then
    # 先记录临时停新的身份和修改时间，再无覆盖地发布给旧程序。
    token=$(mktemp "$conf/.pause.XXXXXXXX")
    own_pause=$(stat -c '%d:%i:%s:%y' "$token")
    if ! ln -T "$token" "$paused"; then rm -- "$token"; fail '停新状态有变化，未升级'; fi
    rm -- "$token"
  fi
  [[ -f $paused && ! -L $paused && $(stat -c %u "$paused") == 0 ]] || fail '暂停标记不符，未升级'
  printf '正在停新并等待原执行器再次核实空仓无单，保留原账户、授权及账本。\n'
  wait_flat paused "$(date +%s%3N)" "$prior_policy" || fail '未取得暂停后的空仓证明，保留原进程及停新标记'
  journal_stamp=$(stat -c '%d:%i:%y:%z' "$state/state.json")
  trap restore_ladder EXIT
  trap 'exit 1' HUP INT TERM
  systemctl stop "$unit"
  [[ $(systemctl show -p ActiveState --value "$unit") == inactive && -f $paused &&
     $(stat -c '%d:%i:%y:%z' "$state/state.json") == "$journal_stamp" ]] || fail '停止期间状态发生变化'
  mv -T "$app" "$backup"
  mv -T "$work" "$app"
  if ! cmp -s "$app/service" "$service"; then
    install -m 644 "$app/service" "$service"
    systemctl daemon-reload
  fi
  if [[ -n $token ]]; then
    # 进程已停。先移走再确认，管理员同时 touch 的标记留在原处或恢复原件。
    mv -T "$paused" "$token"
    if [[ $(stat -c '%d:%i:%s:%y' "$token") == "$own_pause" ]]; then
      rm -- "$token"
    elif ln -T "$token" "$paused"; then
      rm -- "$token"
    else
      fail '暂停标记再次变化，保留两份标记'
    fi
  fi
  start=$(date +%s%3N)
  systemctl start "$unit"
  wait_flat after "$start" carry-v2 || fail '新程序未能在停新状态核实原账户与账本'
  [[ $(stat -c '%d:%i:%y:%z' "$state/state.json") == "$journal_stamp" ]] || fail '升级期间原账本发生变化'
  trap - EXIT HUP INT TERM
  rm -- "$app/.upgrading"
  if [[ ! -e $paused && ! -L $paused ]]; then
    printf 'carry-v2（carry-v3.5）已生效，恢复原有运行状态。先积累至少 30 组、跨 3 分钟的新行情。\n'
  else
    printf 'carry-v2（carry-v3.5）已生效，保留管理员停新状态。\n'
  fi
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
  systemd-run --quiet --wait --collect --unit=xyz-io-ladder-enroll -p User=xyz-io-ladder -p Group=xyz-io-ladder \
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
    printf 'NVDA 执行器已启动。每腿每档最多 12 USDC，三档上限 36，累计现金亏损 1 USDC 停新。\n'
    if $new || [[ $reply == *'"reason":"authorization"'* ]]; then
      printf '首次使用请在原账户 https://app.hyperliquid.xyz/API 批准下面的专用 API 钱包。使用未占用的新名称，勿替换已有钱包。核实后自动启动交易。\n'
      cat "$conf/public"
    fi
    if [[ $reply == *'"reason":"network"'* || $reply == *'"reason":"blocked"'* ]]; then
      printf '交易所或账户校验暂不可用，等待自动重试，无需重复批准。\n'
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
