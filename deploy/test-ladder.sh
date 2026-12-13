#!/usr/bin/env bash
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
for path in /var/lib/lab-ci /var/lib/xyz-io-ladder /etc/xyz-io-ladder /etc/systemd/system/{trading-platform-dex,xyz-io-ladder}.service; do
  [[ ! -e $path && ! -L $path ]]
done
sudo useradd --system --no-create-home trading-platform-dex
printf '[Service]\nUser=trading-platform-dex\nExecStart=/usr/bin/sleep 300\n' | sudo tee /run/systemd/system/trading-platform-dex.service >/dev/null
sudo systemctl daemon-reload
lab=/var/lib/lab-ci/xyz-io-lab
sudo install -d -m 755 /var/lib/lab-ci "$lab"
sudo install -m 755 "$(command -v node)" "$lab/node"
printf 'XYZ_REFERENCE=0x%040d\nXYZ_ACCOUNT=0x%040d\nIO_ACCOUNT=0x%040d\n' 2 1 1 |
  sudo tee "$lab/accounts.env" >/dev/null
sudo chmod 600 "$lab/accounts.env"
# 托管 runner 的 /opt 可能属于 runner。在受保护的夹具目录验收，内核禁止服务对外收发。
# 缩短离线重试和核账时间，首次安装的旧版和待升级的新版必须使用相同的测试周期。
sed -e 's|/opt|/var/lib/lab-ci|g' -e 's/^RestartSec=10$/RestartSec=1/' \
  -e 's/now - checked >= 20000/now - checked >= 1000/g' \
  -e 's/const ACCOUNT_REFRESH_MS = 16_000;/const ACCOUNT_REFRESH_MS = 1_000;/' \
  -e "s/String(approval) !== 'ready' ? 20000/String(approval) !== 'ready' ? 1000/" \
  -e '/^Type=simple$/a IPAddressDeny=any\nIPAddressAllow=localhost\nRestrictNetworkInterfaces=lo' \
  dist/nvda-ladder.sh >dist/isolated.sh
install_ladder() { sudo bash dist/isolated.sh --activate-nvda-12x3 >/dev/null; }
unit=xyz-io-ladder.service
trap 'sudo journalctl -u xyz-io-ladder.service -u xyz-io-ladder-enroll --no-pager -n 20' ERR
sudo systemctl start trading-platform-dex.service
if install_ladder; then exit 1; fi
sudo systemctl stop trading-platform-dex.service
if sudo bash dist/isolated.sh --upgrade-rolling >/dev/null; then exit 1; fi
if sudo bash dist/isolated.sh --upgrade-v2 >/dev/null; then exit 1; fi
[[ ! -e /etc/xyz-io-ladder ]]
sudo sed -i 's/^IO_ACCOUNT=.*1$/IO_ACCOUNT=0x0000000000000000000000000000000000000003/' "$lab/accounts.env"
if install_ladder; then exit 1; fi
[[ ! -e /etc/xyz-io-ladder ]]
sudo sed -i 's/^IO_ACCOUNT=.*3$/IO_ACCOUNT=0x0000000000000000000000000000000000000001/' "$lab/accounts.env"
# 首次授权落盘后模拟 systemd-run 中断，重试保持同一钱包。
sed 's/^  systemd-run --quiet/  exit 91\n  systemd-run --quiet/' dist/isolated.sh >dist/interrupted.sh
if sudo bash dist/interrupted.sh --activate-nvda-12x3 >/dev/null; then exit 1; else [[ $? == 91 ]]; fi
keyhash=$(sudo sha256sum /etc/xyz-io-ladder/agent)
# 验证旧 DEX 单元处于 masked 时仍可完成首次安装与接管
sudo systemctl mask trading-platform-dex.service
[[ $(systemctl show -p LoadState --value trading-platform-dex.service) == masked ]]
install_ladder
sudo systemctl unmask trading-platform-dex.service
[[ $(systemctl show -p LoadState --value trading-platform-dex.service) == loaded ]]
[[ $(sudo sha256sum /etc/xyz-io-ladder/agent) == "$keyhash" ]]
pid=$(systemctl show -p MainPID --value "$unit")
[[ $pid != 0 ]]
[[ $(ps -o euid= -p "$pid" | tr -d ' ') == "$(id -u xyz-io-ladder)" ]]
[[ $(id -Gn xyz-io-ladder) == xyz-io-ladder && $(id -u xyz-io-ladder) != 0 ]]
sudo -u xyz-io-ladder test ! -r /etc/xyz-io-ladder/agent
sudo -u xyz-io-ladder test ! -r "$lab/accounts.env"
before=$(sudo sha256sum /etc/xyz-io-ladder/agent /var/lib/xyz-io-ladder/state.json)
install_ladder
[[ $(systemctl show -p MainPID --value "$unit") == "$pid" ]]
[[ $(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:18745/v1/ladder) == 403 ]]
[[ $(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'X-XYZ-Lab: 1' http://127.0.0.1:18745/v1/ladder) == 403 ]]
for i in {1..10}; do
  answer=$(curl -fsS -H 'X-XYZ-Lab: 1' http://127.0.0.1:18745/v1/ladder)
  if [[ $answer == *'"reason":"network"'* ]]; then break; fi
  sleep 1
done
printf 'isolated state: %s\n' "$(node -e 'const r=JSON.parse(process.argv[1]);console.log(r.state,r.reason)' "$answer")"
[[ $answer == *'"reason":"network"'* && $answer == *'"xyzQty":null'* && $answer != *'0x'* ]]
sudo -u nobody test ! -r /etc/xyz-io-ladder/agent
sudo -u nobody test ! -r /var/lib/xyz-io-ladder/state.json
sudo systemctl restart "$unit"
sleep 2
systemctl is-active --quiet "$unit"
[[ $(sudo sha256sum /etc/xyz-io-ladder/agent /var/lib/xyz-io-ladder/state.json) == "$before" ]]
[[ ! -e /var/lib/xyz-io-once-guard ]]

# 仅在隔离 runner 上模拟授权、空仓和双基线旧回报（r11 无 rolling + r17 percentile-v1）。
# 服务仍使用原有用户、账本、锁、暂停和回环状态。
app=/var/lib/lab-ci/xyz-io-ladder
conf=/etc/xyz-io-ladder
sudo systemctl reset-failed "$unit"
sudo systemctl stop "$unit"
sed -e 's/const until = await agentExpiry(net.info, user, agent, Date.now);/const until = Date.now() + 3600000;/' \
  -e 's/const close = startStream(null, .*);/const close = () => {};/' \
  -e 's/const close = startManagedStream(.*);/const close = () => {};/' \
  -e '/^  const net = client(new Trace());$/a\  net.info = async q => q.type === "clearinghouseState" ? {time:Date.now(),assetPositions:[]} : [];' \
  -e 's/for attempt in {1..35}/for attempt in {1..9}/' dist/isolated.sh >dist/mock.sh
# 夹具 1：模拟 r11 旧执行器（无 rolling 字段）。
sed -n '/^cat >"\$work\/ladder\/run.ts" /,/^LADDER_CODE$/p' dist/mock.sh | sed '1d;$d' |
  sed '/^    const result = app.view();/a\    if (existsSync("/etc/xyz-io-ladder/simulate-hold")) return {...result,state:"holding",xyzQty:1,ioQty:-1}; const {rolling:_r,...legacy}=result; return legacy;' |
  sudo tee "$app/ladder/run.ts" >/dev/null
grep -Fq 'now - checked >= 1000)' "$app/ladder/engine.ts"
grep -Fq 'now - checked >= 1000)' dist/mock.sh
grep -Fq 'const ACCOUNT_REFRESH_MS = 1_000;' "$app/ladder/engine.ts"
grep -Fq 'c04ab22f9bd507a5a66b486548feaa8565d0d0d41ecfec572926d73ea7ea671e' dist/nvda-ladder.sh
grep -Fq '82ff1d5c3b80f00300a95f68a3dcc45ad504191e334011901a3f7d66d0e270f9' dist/nvda-ladder.sh
grep -Fq 'fd964e5ecd1ae60c506a2fa72815835bbce06548ac17c3e4d5ac7e8e5c315ef8' dist/nvda-ladder.sh
prior=$(cd "$app" && LC_ALL=C sha256sum ladder/*.ts live/*.ts src/*.ts | sha256sum)
sed -i "s/72b2fbbdea43fc03db0d50c58511075968b86ab517cb6e7601cfdfe03e5211c5/${prior%% *}/" dist/mock.sh
sed "s/policy: 'carry-v2' as const/policy: 'rejected-v2' as const/" dist/mock.sh >dist/fail-upgrade.sh
sed 's/^  const close = () => {};$/  process.exit(1);/' dist/mock.sh >dist/crash-upgrade.sh
read_status() { curl -fsS -H 'X-XYZ-Lab: 1' http://127.0.0.1:18745/v1/ladder 2>/dev/null; }
wait_for() {
  for _ in {1..15}; do
    if answer=$(read_status) && [[ $answer == *"$1"* ]]; then return 0; fi
    sleep 1
  done
  return 1
}
sudo touch "$conf/simulate-hold"
sudo systemctl start "$unit"
wait_for '"state":"holding"'
pid=$(systemctl show -p MainPID --value "$unit")
if sudo bash dist/mock.sh --upgrade-v2; then exit 1; fi
[[ ! -e $conf/paused && $(systemctl show -p MainPID --value "$unit") == "$pid" ]]
sudo rm -- "$conf/simulate-hold"
wait_for '"xyzQty":0'
if sudo bash dist/fail-upgrade.sh --upgrade-v2; then exit 1; fi
wait_for '"reason":"paused"'
[[ $answer != *'"rolling"'* && -f $conf/paused && ! -e $app.r11 ]]
[[ $(systemctl show -p MainPID --value "$unit") != "$pid" ]]
sudo rm -- "$conf/paused"
wait_for '"reason":"ready"'
sudo systemctl reset-failed "$unit"
if sudo bash dist/crash-upgrade.sh --upgrade-v2; then exit 1; fi
wait_for '"reason":"paused"'
[[ $answer != *'"rolling"'* && -f $conf/paused && ! -e $app.r11 ]]
sudo rm -- "$conf/paused"
wait_for '"reason":"ready"'
sudo systemctl reset-failed "$unit"
sudo bash dist/mock.sh --upgrade-v2
wait_for '"reason":"ready"'
[[ $answer == *'"policy":"carry-v2"'* && ! -e $conf/paused && -d $app.r11 ]]
pid=$(systemctl show -p MainPID --value "$unit")
sudo touch "$conf/paused"
sudo bash dist/mock.sh --upgrade-v2
wait_for '"reason":"paused"'
[[ $(systemctl show -p MainPID --value "$unit") == "$pid" && -f $conf/paused ]]
# 切换前已经手动停新，或者切换期间管理员追加停新，两种情况均不得意外恢复。
for mark in existing concurrent; do
  sudo systemctl reset-failed "$unit"
  sudo systemctl stop "$unit"
  sudo mv -T "$app" "$app.tested-$mark"
  sudo mv -T "$app.r11" "$app"
  if [[ $mark == concurrent ]]; then sudo rm -- "$conf/paused"; fi
  sudo systemctl start "$unit"
  if [[ $mark == existing ]]; then
    wait_for '"reason":"paused"'
    sudo bash dist/mock.sh --upgrade-v2
  else
    wait_for '"reason":"ready"'
    sed '/^    mv -T "\$paused" "\$token"$/i\    touch "$paused"' dist/mock.sh >dist/concurrent.sh
    sudo bash dist/concurrent.sh --upgrade-v2
  fi
  wait_for '"policy":"carry-v2"'
  sleep 1
  wait_for '"reason":"paused"'
  [[ -f $conf/paused && ! -e $app/.upgrading ]]
done

# 夹具 2：模拟原机已存在 $app.r11 且线上运行 r17 (percentile-v1 + 旧版 MemoryMax=256M & StartLimitBurst=3) -> 升级与失败回滚。
sudo systemctl reset-failed "$unit"
sudo systemctl stop "$unit"
sudo rm -- "$conf/paused"
[[ -d $app.r11 ]]
sudo sed -i -e 's/^MemoryMax=384M$/MemoryMax=256M/' -e 's/^StartLimitIntervalSec=300$/StartLimitIntervalSec=120/' -e 's/^StartLimitBurst=10$/StartLimitBurst=3/' "$app/service" "/etc/systemd/system/$unit"
sudo systemctl daemon-reload
sed -n '/^cat >"\$work\/ladder\/run.ts" /,/^LADDER_CODE$/p' dist/mock.sh | sed '1d;$d' |
  sed '/^    const result = app.view();/a\    return {...result,rolling:{...result.rolling,policy:"percentile-v1"}};' |
  sudo tee "$app/ladder/run.ts" >/dev/null
prior17=$(cd "$app" && LC_ALL=C sha256sum ladder/*.ts live/*.ts src/*.ts | sha256sum)
sed "s/2c484bddc5523c327aec81be9cb8e8451132d3ab6fd518ddddd9c61588ce953c/${prior17%% *}/" dist/mock.sh >dist/mock17.sh
sed "s/policy: 'carry-v2' as const/policy: 'rejected-v2' as const/" dist/mock17.sh >dist/fail17.sh
sudo systemctl start "$unit"
wait_for '"policy":"percentile-v1"'
wait_for '"reason":"ready"'
if sudo bash dist/fail17.sh --upgrade-v2; then exit 1; fi
wait_for '"policy":"percentile-v1"'
wait_for '"reason":"paused"'
grep -Fxq 'MemoryMax=256M' "/etc/systemd/system/$unit"
grep -Fxq 'StartLimitBurst=3' "/etc/systemd/system/$unit"
[[ -f $conf/paused && -d $app.r11 && ! -e $app.r17 ]]
sudo rm -- "$conf/paused"
wait_for '"reason":"ready"'
sudo systemctl reset-failed "$unit"
sudo bash dist/mock17.sh --upgrade-v2
wait_for '"policy":"carry-v2"'
wait_for '"reason":"ready"'
grep -Fxq 'MemoryMax=384M' "/etc/systemd/system/$unit"
grep -Fxq 'StartLimitBurst=10' "/etc/systemd/system/$unit"
[[ ! -e $conf/paused && -d $app.r11 && -d $app.r17 ]]
pid=$(systemctl show -p MainPID --value "$unit")
sudo bash dist/mock17.sh --upgrade-rolling
[[ $(systemctl show -p MainPID --value "$unit") == "$pid" && ! -e $conf/paused ]]
[[ $(sudo sha256sum /etc/xyz-io-ladder/agent /var/lib/xyz-io-ladder/state.json) == "$before" ]]

# 夹具 3：模拟原机已存在 $app.r11 与 $app.r17 且线上运行 r18 (carry-v2 + MemoryMax=384M & StartLimitBurst=3) -> 升级 r19/r20 与失败回滚。
sudo systemctl reset-failed "$unit"
sudo systemctl stop "$unit"
[[ -d $app.r11 && -d $app.r17 && ! -e $app.r18 ]]
sudo sed -i -e 's/^StartLimitIntervalSec=300$/StartLimitIntervalSec=120/' -e 's/^StartLimitBurst=10$/StartLimitBurst=3/' "$app/service" "/etc/systemd/system/$unit"
sudo systemctl daemon-reload
sed -n '/^cat >"\$work\/ladder\/run.ts" /,/^LADDER_CODE$/p' dist/mock.sh | sed '1d;$d' |
  sed '/^    const result = app.view();/i\    // r18-fixture' |
  sudo tee "$app/ladder/run.ts" >/dev/null
prior18=$(cd "$app" && LC_ALL=C sha256sum ladder/*.ts live/*.ts src/*.ts | sha256sum)
sed "s/c04ab22f9bd507a5a66b486548feaa8565d0d0d41ecfec572926d73ea7ea671e/${prior18%% *}/" dist/mock.sh >dist/mock18.sh
sed "s/policy: 'carry-v2' as const/policy: 'rejected-v2' as const/" dist/mock18.sh >dist/fail18.sh
sudo systemctl start "$unit"
wait_for '"policy":"carry-v2"'
wait_for '"reason":"ready"'
if sudo bash dist/fail18.sh --upgrade-v2; then exit 1; fi
wait_for '"policy":"carry-v2"'
wait_for '"reason":"paused"'
grep -Fxq 'StartLimitBurst=3' "/etc/systemd/system/$unit"
[[ -f $conf/paused && -d $app.r11 && -d $app.r17 && ! -e $app.r18 ]]
sudo rm -- "$conf/paused"
wait_for '"reason":"ready"'
sudo systemctl reset-failed "$unit"
sudo bash dist/mock18.sh --upgrade-v2
wait_for '"policy":"carry-v2"'
wait_for '"reason":"ready"'
grep -Fxq 'StartLimitBurst=10' "/etc/systemd/system/$unit"
[[ ! -e $conf/paused && -d $app.r11 && -d $app.r17 && -d $app.r18 ]]
grep -Fq '// r18-fixture' "$app.r18/ladder/run.ts"
! grep -Fq '// r18-fixture' "$app/ladder/run.ts"
[[ $(sudo sha256sum /etc/xyz-io-ladder/agent /var/lib/xyz-io-ladder/state.json) == "$before" ]]

# 夹具 4：模拟线上运行 r19 (carry-v2 + StartLimitBurst=3) -> 升级 r20 与失败回滚。
sudo systemctl reset-failed "$unit"
sudo systemctl stop "$unit"
[[ -d $app.r11 && -d $app.r17 && -d $app.r18 && ! -e $app.r19 ]]
sudo sed -i -e 's/^StartLimitIntervalSec=300$/StartLimitIntervalSec=120/' -e 's/^StartLimitBurst=10$/StartLimitBurst=3/' "$app/service" "/etc/systemd/system/$unit"
sudo systemctl daemon-reload
sed -n '/^cat >"\$work\/ladder\/run.ts" /,/^LADDER_CODE$/p' dist/mock.sh | sed '1d;$d' |
  sed '/^    const result = app.view();/i\    // r19-fixture' |
  sudo tee "$app/ladder/run.ts" >/dev/null
prior19=$(cd "$app" && LC_ALL=C sha256sum ladder/*.ts live/*.ts src/*.ts | sha256sum)
sed "s/82ff1d5c3b80f00300a95f68a3dcc45ad504191e334011901a3f7d66d0e270f9/${prior19%% *}/" dist/mock.sh >dist/mock19.sh
sed "s/policy: 'carry-v2' as const/policy: 'rejected-v2' as const/" dist/mock19.sh >dist/fail19.sh
sudo systemctl start "$unit"
wait_for '"policy":"carry-v2"'
wait_for '"reason":"ready"'
if sudo bash dist/fail19.sh --upgrade-v2; then exit 1; fi
wait_for '"policy":"carry-v2"'
wait_for '"reason":"paused"'
grep -Fxq 'StartLimitBurst=3' "/etc/systemd/system/$unit"
[[ -f $conf/paused && -d $app.r11 && -d $app.r17 && -d $app.r18 && ! -e $app.r19 ]]
sudo rm -- "$conf/paused"
wait_for '"reason":"ready"'
sudo systemctl reset-failed "$unit"
sudo bash dist/mock19.sh --upgrade-v2
wait_for '"policy":"carry-v2"'
wait_for '"reason":"ready"'
grep -Fxq 'StartLimitBurst=10' "/etc/systemd/system/$unit"
[[ ! -e $conf/paused && -d $app.r11 && -d $app.r17 && -d $app.r18 && -d $app.r19 ]]
grep -Fq '// r19-fixture' "$app.r19/ladder/run.ts"
! grep -Fq '// r19-fixture' "$app/ladder/run.ts"
[[ $(sudo sha256sum /etc/xyz-io-ladder/agent /var/lib/xyz-io-ladder/state.json) == "$before" ]]

# 夹具 5：模拟线上运行 r20 (carry-v2 + StartLimitBurst=10) -> 升级 r21 与失败回滚。
sudo systemctl reset-failed "$unit"
sudo systemctl stop "$unit"
[[ -d $app.r11 && -d $app.r17 && -d $app.r18 && -d $app.r19 && ! -e $app.r20 ]]
sed -n '/^cat >"\$work\/ladder\/run.ts" /,/^LADDER_CODE$/p' dist/mock.sh | sed '1d;$d' |
  sed '/^    const result = app.view();/i\    // r20-fixture' |
  sudo tee "$app/ladder/run.ts" >/dev/null
prior20=$(cd "$app" && LC_ALL=C sha256sum ladder/*.ts live/*.ts src/*.ts | sha256sum)
sed "s/fd964e5ecd1ae60c506a2fa72815835bbce06548ac17c3e4d5ac7e8e5c315ef8/${prior20%% *}/" dist/mock.sh >dist/mock20.sh
sed "s/policy: 'carry-v2' as const/policy: 'rejected-v2' as const/" dist/mock20.sh >dist/fail20.sh
sudo systemctl start "$unit"
wait_for '"policy":"carry-v2"'
wait_for '"reason":"ready"'
if sudo bash dist/fail20.sh --upgrade-v2; then exit 1; fi
wait_for '"policy":"carry-v2"'
wait_for '"reason":"paused"'
[[ -f $conf/paused && -d $app.r11 && -d $app.r17 && -d $app.r18 && -d $app.r19 && ! -e $app.r20 ]]
sudo rm -- "$conf/paused"
wait_for '"reason":"ready"'
sudo systemctl reset-failed "$unit"
sudo bash dist/mock20.sh --upgrade-v2
wait_for '"policy":"carry-v2"'
wait_for '"reason":"ready"'
[[ ! -e $conf/paused && -d $app.r11 && -d $app.r17 && -d $app.r18 && -d $app.r19 && -d $app.r20 ]]
grep -Fq '// r20-fixture' "$app.r20/ladder/run.ts"
! grep -Fq '// r20-fixture' "$app/ladder/run.ts"
[[ $(sudo sha256sum /etc/xyz-io-ladder/agent /var/lib/xyz-io-ladder/state.json) == "$before" ]]

# 验证在线 --diagnose 与停机 --recover-uncertain（以及运行中、非空 WAL、partial 拦截）
diag_live=$(sudo bash dist/isolated.sh --diagnose)
grep -Fq 'store_diagnosis=' <<<"$diag_live"
grep -Fq '"canClearUncertain":false' <<<"$diag_live"
[[ $diag_live != *'0x'* ]]
if sudo bash dist/isolated.sh --recover-uncertain 2>/dev/null; then exit 1; fi
sudo systemctl stop "$unit"
set_stop_state() {
  sudo systemd-run --quiet --pipe --wait --collect -p User=xyz-io-ladder -p Group=xyz-io-ladder \
    -p StateDirectory=xyz-io-ladder -p StateDirectoryMode=0700 -p WorkingDirectory=/var/lib/xyz-io-ladder \
    -p ProtectSystem=strict -p PrivateNetwork=yes -p "EnvironmentFile=$lab/accounts.env" -p "LoadCredential=agent:$conf/agent" \
    "$lab/node" -e '
      const { createHash } = require("node:crypto");
      const { readFileSync, writeFileSync } = require("node:fs");
      const nextStop = process.argv[1] === "null" ? null : process.argv[1];
      const raw = JSON.parse(readFileSync("state.json", "utf8"));
      const s = JSON.parse(raw.data);
      s.stop = nextStop;
      const data = JSON.stringify(s);
      const checksum = createHash("sha256").update(data).digest("hex");
      writeFileSync("state.json", JSON.stringify({ data, checksum }), { mode: 0o600 });
    ' "$1"
}
set_stop_state partial
if sudo bash dist/isolated.sh --recover-uncertain 2>/dev/null; then exit 1; fi
set_stop_state uncertain
sudo systemd-run --quiet --wait --collect -p User=xyz-io-ladder -p Group=xyz-io-ladder \
  -p StateDirectory=xyz-io-ladder -p WorkingDirectory=/var/lib/xyz-io-ladder \
  /bin/sh -c 'printf "bad\n" > intent.wal'
if sudo bash dist/isolated.sh --recover-uncertain 2>/dev/null; then exit 1; fi
sudo rm -f /var/lib/xyz-io-ladder/intent.wal
sudo touch "$conf/paused"
# 验证 ActiveState=failed && SubState=failed（如 start-limit-hit）时 --recover-uncertain 同样可直接恢复
cleanup_fail_dropin() {
  sudo rm -rf "/run/systemd/system/$unit.d" 2>/dev/null || true
  sudo systemctl daemon-reload 2>/dev/null || true
  sudo systemctl reset-failed "$unit" 2>/dev/null || true
}
trap cleanup_fail_dropin EXIT
sudo mkdir -p "/run/systemd/system/$unit.d"
printf '[Service]\nType=oneshot\nRestart=no\nExecStart=\nExecStart=/bin/false\n' | sudo tee "/run/systemd/system/$unit.d/fail-test.conf" >/dev/null
sudo systemctl daemon-reload
if sudo systemctl start "$unit" 2>/dev/null; then exit 1; fi
[[ $(systemctl show -p ActiveState --value "$unit") == failed && $(systemctl show -p SubState --value "$unit") == failed ]]
diag_stopped=$(sudo bash dist/isolated.sh --diagnose)
grep -Fq '"canClearUncertain":true' <<<"$diag_stopped"
sudo bash dist/isolated.sh --recover-uncertain >/dev/null
cleanup_fail_dropin
trap - EXIT
[[ -f $conf/paused ]]
[[ $(sudo stat -c %U:%a /var/lib/xyz-io-ladder/state.json) == xyz-io-ladder:600 ]]
diag_after=$(sudo bash dist/isolated.sh --diagnose)
grep -Fq '"stop":null' <<<"$diag_after"
sudo rm -f "$conf/paused"
sudo systemctl disable --now "$unit"
