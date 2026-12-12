#!/usr/bin/env bash
# 发布命令把已审查的更新器嵌入此文件。首次安装按需复制两个公开地址，之后完全独立。
set -euo pipefail
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
unset NODE_OPTIONS NODE_PATH
fail() { echo "xyz-io-lab: $1" >&2; exit 1; }
valid_peer() {
  [[ $1 =~ ^100\.([1-9][0-9]{1,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})$ ]] &&
    ((BASH_REMATCH[1] >= 64 && BASH_REMATCH[1] < 128 && BASH_REMATCH[2] <= 255 && BASH_REMATCH[3] <= 255))
}
root_file() {
  [[ -f $1 && ! -L $1 && $(stat -c '%u:%h:%a' "$1") == "0:1:$2" ]]
}
[[ $EUID == 0 && -d /run/systemd/system ]] || fail '请在 Linux systemd 主机以 root 运行'
migrate=0
if [[ ${1:-} == --migrate ]]; then
  [[ $# == 1 ]] || fail '--migrate 只能单独使用，沿用已有配置'
  migrate=1
else
  [[ ${1:-} =~ ^0x[0-9a-fA-F]{40}$ ]] || fail '首装需要参考地址，可选 --import 和 --peer <指定的 Tailscale IPv4>；原机迁移使用 --migrate'
  ref=$1
fi
shift
copy=0
peer=
while (($#)); do
  case "$1" in
    --import) copy=1; shift ;;
    --peer)
      valid_peer "${2:-}" || fail '需要 Tailscale IPv4'
      peer=$2; shift 2 ;;
    *) fail '参数无效' ;;
  esac
done
app=/opt/xyz-io-lab
unit=/etc/systemd/system/xyz-io-lab
if [[ -e $app || -L $app ]]; then
  [[ -d $app && ! -L $app && $(stat -c %u "$app") == 0 && $(stat -c %a "$app") == 755 ]] || fail '程序目录须为 root:0755'
elif ((migrate)); then
  fail '未发现原机安装，无法迁移'
else
  install -d -m 755 "$app"
fi
if [[ -e $app/install.lock || -L $app/install.lock ]]; then
  [[ -f $app/install.lock && ! -L $app/install.lock && $(stat -c '%u:%h' "$app/install.lock") == 0:1 ]] || fail '安装锁异常'
fi
exec 9>>"$app/install.lock"
flock -n 9 || fail '另一个安装进程正在运行'
work=$(mktemp -d "$app/.setup.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
cat >"$work/lab-update.ts" <<'XYZ_LAB_ENTRY'
// LAB_UPDATE_SOURCE
XYZ_LAB_ENTRY
[[ $(stat -c %s "$work/lab-update.ts") -gt 1024 ]] || fail '请使用已发布的安装包'

# 安装、补录和迁移共用此入口检查，在运行 Node、导入地址或改写配置之前完成。
# 旧仓 r1–r4 的 install.sh 写入相同的引导，包含原 Ed25519 公钥。
legacy=bf9b40a692db29898fad3127e7f9afc057d1c0cb20afd494f96b7bef46b92ad8
entry=$app/lab-update.ts
current=0
if [[ -e $entry || -L $entry ]]; then
  root_file "$entry" 644 || fail '原引导权限异常'
  if cmp -s "$work/lab-update.ts" "$entry"; then
    current=1
  else
    printf '%s  %s\n' "$legacy" "$entry" | sha256sum --check --status || fail '原引导摘要不符，未修改'
    ((migrate)) || fail '检测到旧版引导，请仅使用 --migrate 迁移'
  fi
elif ((migrate)); then
  fail '缺少原引导，无法迁移'
else
  for suffix in .service -capture.service .timer; do
    [[ ! -e $unit$suffix && ! -L $unit$suffix &&
       $(systemctl show "xyz-io-lab$suffix" --property=LoadState --value) == not-found ]] || fail '已有服务单元但缺少原引导，未修改'
  done
fi

make_units() {
  local node=$1
cat >"$work/service" <<EOF
[Unit]
Description=XYZ IO read-only prototype
After=network-online.target

[Service]
Type=oneshot
User=xyz-io-lab
DynamicUser=yes
StateDirectory=xyz-io-lab
StateDirectoryMode=0700
WorkingDirectory=/var/lib/xyz-io-lab
EnvironmentFile=$app/accounts.env
ExecStart=/usr/bin/flock -n .lock $node $app/lab-update.ts
TimeoutStartSec=240
UMask=0077
NoNewPrivileges=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectHome=yes
ProtectSystem=strict
ProtectProc=invisible
InaccessiblePaths=-/etc/trading-platform -/etc/trading-platform-dex -/var/lib/trading-platform -/var/lib/trading-platform-dex
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
MemoryMax=384M
TasksMax=48
EOF
sed -e 's/^Type=oneshot$/Type=simple\nRestart=always\nRestartSec=8s\nTimeoutStopSec=12s/' \
  -e 's/^Description=.*/Description=XYZ IO market stream/' \
  -e '/^RestrictAddressFamilies=/s/$/ AF_NETLINK/' \
  -e 's|/accounts.env$|/capture.env|' \
  -e 's|^ExecStart=/usr/bin/flock -n .lock \(.*\)$|ExecStart=/usr/bin/flock -n -F .capture.lock \1 --capture|' \
  "$work/service" >"$work/capture"
printf '\n[Install]\nWantedBy=multi-user.target\n' >>"$work/capture"
grep -q '^ExecStart=.* --capture$' "$work/capture" || fail '采集入口生成失败'
cat >"$work/timer" <<'EOF'
[Unit]
Description=Check for XYZ IO prototype updates and run every five minutes

[Timer]
OnActiveSec=5min
OnUnitInactiveSec=5min
AccuracySec=5s

[Install]
WantedBy=timers.target
EOF
}

# 单元文件匹配不足以证明 systemd 正在使用它，还需排除覆盖、未重载或已停用。
check_unit() {
  local path=$1 template=$2 property info cmd loaded object header arg
  local argv=() auxiliary=(ExecConditionEx ExecStartPreEx ExecStartPostEx ExecStopEx ExecStopPostEx ExecReloadEx) extra=
  local expected=(LoadState=loaded "FragmentPath=$path" DropInPaths= NeedDaemonReload=no)
  local fields=()
  cmp -s "$template" "$path" || fail '原服务单元内容不符，未修改'
  if [[ $path == *.service ]]; then
    expected+=(User=xyz-io-lab DynamicUser=yes WorkingDirectory=/var/lib/xyz-io-lab)
    # 还原旧时间戳时 NeedDaemonReload 可能为 no，另核对内存里唯一的启动命令。
    # ExecStartEx 保留参数边界与执行标志。模板的命令只含固定路径和无空格参数。
    cmd=$(sed -n 's/^ExecStart=//p' "$template")
    read -r -a argv <<<"$cmd"
    object=${path##*/}
    object=${object//-/_2d}
    object=/org/freedesktop/systemd1/unit/${object//./_2e}
    loaded=$(busctl --system get-property org.freedesktop.systemd1 "$object" org.freedesktop.systemd1.Service \
      ExecStartEx "${auxiliary[@]}") || fail '无法核实原服务启动命令'
    header='a(sasasttttuii) 1 "/usr/bin/flock" '"${#argv[@]}"
    for arg in "${argv[@]}"; do header+=" \"$arg\""; done
    header+=' 0 '
    # 仅忽略启动/结束时间、进程号和退出状态，不接受额外命令或身份标志。
    for property in "${auxiliary[@]}"; do extra+=$'\na(sasasttttuii) 0'; done
    [[ ${loaded%%$'\n'*} == "$header"* && $'\n'${loaded#*$'\n'} == "$extra" ]] ||
      fail '原服务加载状态不符，启动命令已变化，未修改'
  fi
  if [[ $path != "$unit.service" ]]; then expected+=(UnitFileState=enabled ActiveState=active); fi
  for property in "${expected[@]}"; do fields+=("--property=${property%%=*}"); done
  info=$(systemctl show "${path##*/}" --all "${fields[@]}") || fail '无法核实原服务状态'
  for property in "${expected[@]}"; do
    grep -Fqx "$property" <<<"$info" || fail '原服务加载状态不符、未启用或已停止，未修改'
  done
}

if ((migrate)); then
  # 只接受原安装器写出的两种账户文件和单一取回范围。配置不作 shell 代码执行。
  for config in "$app/accounts.env" "$app/capture.env"; do
    root_file "$config" 600 || fail '缺少原配置或权限异常'
    [[ $(stat -c %s "$config") -le 512 ]] || fail '原配置过大'
    if IFS= read -r -d '' _ <"$config"; then fail '原配置含无效字符'; fi
  done
  mapfile -t accounts <"$app/accounts.env"
  mapfile -t capture <"$app/capture.env"
  [[ ${accounts[0]:-} =~ ^XYZ_REFERENCE=0x[0-9a-fA-F]{40}$ && ${capture[0]:-} == "${accounts[0]}" ]] || fail '参考地址无效或不一致'
  [[ ${#accounts[@]} == 1 || ( ${#accounts[@]} == 3 && ${accounts[1]} =~ ^XYZ_ACCOUNT=0x[0-9a-fA-F]{40}$ &&
    ${accounts[2]} =~ ^IO_ACCOUNT=0x[0-9a-fA-F]{40}$ ) ]] || fail '原账户配置异常'
  [[ ${#capture[@]} == 2 && ${capture[1]} == XYZ_PEER=* ]] || fail '原采集配置异常'
  [[ ${capture[1]} == XYZ_PEER= ]] || valid_peer "${capture[1]#XYZ_PEER=}" || fail '原取回范围异常'
  for file in "$unit.service" "$unit-capture.service" "$unit.timer"; do
    root_file "$file" 644 || fail '原服务单元缺失或权限异常'
  done
  make_units "$app/node"
  if ! cmp -s "$work/service" "$unit.service"; then make_units /usr/bin/node; fi
  check_unit "$unit.service" "$work/service"
  check_unit "$unit-capture.service" "$work/capture"
  check_unit "$unit.timer" "$work/timer"
  if ((current)); then
    echo '已使用独立更新通道，跳过替换和服务启动'
    exit 0
  fi
  install -m 644 "$entry" "$work/previous"
  chmod 644 "$work/lab-update.ts"
  mv -fT "$work/lab-update.ts" "$entry"
  # 新通道暂时不可用时仍可正常观察旧版。仅在服务本身失败时恢复入口。
  if ! systemctl start xyz-io-lab.service; then
    if ! mv -fT "$work/previous" "$entry"; then
      trap - EXIT
      fail "引导恢复失败，原文件保留在 $work/previous"
    fi
    fail '观察启动失败，已恢复原引导，可重试迁移'
  fi
  echo '已切换至独立更新通道，保留原配置和服务，签名版本由观察服务检查'
  exit 0
fi

supported() { [[ -x $1 ]] && "$1" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a===24 && b>=15?0:1)' &>/dev/null; }
node=$app/node
if ! supported "$node"; then
  if supported /usr/bin/node; then
    node=/usr/bin/node
  else
    case "$(uname -m)" in
      x86_64) arch=x64; checksum=472655581fb851559730c48763e0c9d3bc25975c59d518003fc0849d3e4ba0f6 ;;
      aarch64|arm64) arch=arm64; checksum=f3d5a797b5d210ce8e2cb265544c8e482eaedcb8aa409a8b46da7e8595d0dda0 ;;
      *) fail '仅支持 x64 与 arm64' ;;
    esac
    archive=node-v24.15.0-linux-$arch
    curl --proto '=https' --proto-redir '=https' --max-time 150 --retry 1 -fsSL "https://nodejs.org/dist/v24.15.0/$archive.tar.xz" -o "$work/node.tar.xz"
    printf '%s  %s\n' "$checksum" "$work/node.tar.xz" | sha256sum --check --status || fail 'Node 校验失败'
    tar -xJf "$work/node.tar.xz" -C "$work" --no-same-owner "$archive/bin/node"
    install -m 755 "$work/$archive/bin/node" "$work/node"
    supported "$work/node" || fail '独立运行时不可用'
    mv -fT "$work/node" "$node"
  fi
fi
changed=0
# 先核对两份配置。只允许补齐本脚本写出的单行参考地址，避免覆盖已有账户或改动取回范围。
matches_one() {
  [[ $(grep -Ec "^[[:space:]]*$2[[:space:]]*=" "$1") == 1 ]] && grep -Fqx "$2=$3" "$1"
}
for config in "$app/accounts.env" "$app/capture.env"; do
  if [[ -e $config || -L $config ]]; then
    root_file "$config" 600 || fail '已有配置须为 root:0600 的单链接普通文件'
    matches_one "$config" XYZ_REFERENCE "$ref" || fail '已有其他参考地址，原配置保留'
  fi
done
if [[ -e $app/capture.env && -n $peer ]]; then
  matches_one "$app/capture.env" XYZ_PEER "$peer" || fail '已配置其他取回范围，未修改'
fi

# Linux 默认 ACL 可能替代 umask，明确创建与下次安装校验一致的权限。
install -m 600 /dev/null "$work/accounts.env"
printf 'XYZ_REFERENCE=%s\n' "$ref" >"$work/accounts.env"
imported=0
if ((copy)) && { [[ ! -e $app/accounts.env ]] || cmp -s "$work/accounts.env" "$app/accounts.env"; }; then
  if timeout 5s "$node" --input-type=module - >"$work/imported" <<'XYZ_LAB_IMPORT'
import { readFileSync, lstatSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
const socketPath = '/run/trading-platform-dex/dex.sock';
const stat = path => lstatSync(path, { throwIfNoEntry: false });
let reason = '无法读取本机 DEX 账户接口';
const valid = x => typeof x === 'string' && /^0x[0-9a-fA-F]{40}$/.test(x);
const only = (obj, fields) => obj && typeof obj === 'object' && !Array.isArray(obj)
  && Object.keys(obj).every(key => fields.includes(key));
// 保持与 src/dex/keys.ts 的 v1 校验一致，拼错的 XYZ 不能按缺省同址处理。
function checkAccounts(src) {
  if (!only(src, ['lighter', 'rh', 'entropy', 'xyz', 'entropy_scalp'])) throw Error();
  for (const [venue, value] of Object.entries(src)) {
    if (venue === 'lighter' || venue === 'rh') {
      const index = value?.accountIndex;
      if (!only(value, ['accountIndex']) || !Number.isSafeInteger(index) || index < 0 || index > 2 ** 48 - 2) throw Error();
    } else if (!only(value, ['address']) || !valid(value.address)) throw Error();
  }
  return src;
}
async function online() {
  const response = await new Promise((resolve, reject) => {
    get({ socketPath, path: '/dex/v1/accounts', agent: false, signal: AbortSignal.timeout(2500) }, resolve)
      .on('error', reject);
  });
  if (response.statusCode !== 200) { response.destroy(); throw Error(); }
  let size = 0;
  const chunks = [];
  for await (const chunk of response) {
    if ((size += chunk.length) > 16384) throw Error();
    chunks.push(chunk);
  }
  reason = 'DEX 账户接口未返回有效配置';
  const state = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!only(state, ['accounts', 'problem']) || state.problem !== null) throw Error();
  return checkAccounts(state.accounts);
}
function offline() {
  // 不打开页面凭据。平台离线且可能存在页面覆盖时，不能使用旧的安装地址。
  reason = 'DEX 服务离线，无法确认页面账户';
  if (stat('/var/lib/trading-platform-dex/live-keys.json')) throw Error();
  const dir = '/etc/trading-platform-dex', file = dir + '/keys.env';
  reason = '未找到本机 DEX 服务或公开地址文件';
  const d = lstatSync(dir), f = lstatSync(file);
  reason = '公开地址文件权限或格式不符';
  if (!d.isDirectory() || d.uid !== 0 || (d.mode & 0o022) || !f.isFile() || f.uid !== 0 ||
      f.nlink !== 1 || (f.mode & 0o077) || f.size > 8224) throw Error();
  const [, raw] = /^TP_DEX_KEYS=([A-Za-z0-9_-]{1,8192})\n?$/.exec(readFileSync(file, 'utf8'));
  const { version, ...accounts } = JSON.parse(Buffer.from(raw, 'base64url').toString());
  if (version !== 1) throw Error();
  return checkAccounts(accounts);
}
try {
  const socket = stat(socketPath);
  if (socket && !socket.isSocket()) throw Error();
  const src = socket ? await online() : offline();
  reason = '主 Entropy 公开地址缺失';
  if (!src.entropy) throw Error();
  const io = src.entropy.address, xyz = src.xyz?.address ?? io;
  reason = '无法写入临时地址副本';
  writeFileSync(1, 'XYZ_ACCOUNT=' + xyz + '\nIO_ACCOUNT=' + io + '\n');
} catch { console.error(reason); process.exitCode = 1; }
XYZ_LAB_IMPORT
  then
    cat "$work/imported" >>"$work/accounts.env"
    imported=1
  else
    echo '未导入自有账户，继续采集公开行情。平台就绪后可重跑同一命令补录。' >&2
  fi
elif ((copy)); then
  echo '保留已有账户配置，跳过导入'
fi
if [[ ! -e $app/accounts.env ]] || ((imported)); then
  mv -T "$work/accounts.env" "$app/accounts.env"
  if ((imported)); then echo '已导入 XYZ 和 IO 公开地址，定时观察将使用该副本'; fi
fi
if [[ ! -e $app/capture.env ]]; then
  install -m 600 /dev/null "$work/capture.env"
  printf 'XYZ_REFERENCE=%s\nXYZ_PEER=%s\n' "$ref" "$peer" >"$work/capture.env"
  mv -T "$work/capture.env" "$app/capture.env"
  changed=1
fi

make_units "$node"

put() {
  if ! cmp -s "$1" "$2"; then
    local next
    next=$(mktemp "$2.XXXXXXXX")
    install -m 644 "$1" "$next"
    mv -fT "$next" "$2"
    changed=1
  fi
}
put "$work/lab-update.ts" "$app/lab-update.ts"
put "$work/service" "$unit.service"
put "$work/capture" "$unit-capture.service"
put "$work/timer" "$unit.timer"
if ((changed)); then
  systemctl daemon-reload
  systemctl enable xyz-io-lab.timer xyz-io-lab-capture.service
  systemctl restart xyz-io-lab.timer
  if ! systemctl start xyz-io-lab.service; then
    systemctl start xyz-io-lab-capture.service
    fail '本次未能启动观察，已保留重试任务'
  fi
  systemctl restart xyz-io-lab-capture.service
  echo '已安装独立原型，持续采集与定时升级已开启'
else
  systemctl is-enabled --quiet xyz-io-lab.timer || systemctl enable xyz-io-lab.timer
  systemctl is-active --quiet xyz-io-lab.timer || systemctl start xyz-io-lab.timer
  systemctl is-enabled --quiet xyz-io-lab-capture.service || systemctl enable xyz-io-lab-capture.service
  systemctl is-active --quiet xyz-io-lab-capture.service || systemctl start xyz-io-lab-capture.service
  echo '原型未变，跳过重新安装和重启'
fi
