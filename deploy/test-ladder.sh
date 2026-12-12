#!/usr/bin/env bash
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
for path in /var/lib/lab-ci /var/lib/xyz-io-ladder /etc/xyz-io-ladder /etc/systemd/system/{trading-platform-dex,xyz-io-ladder}.service; do
  [[ ! -e $path && ! -L $path ]]
done
sudo useradd --system --no-create-home trading-platform-dex
printf '[Service]\nUser=trading-platform-dex\nExecStart=/usr/bin/sleep 300\n' | sudo tee /etc/systemd/system/trading-platform-dex.service >/dev/null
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
  -e 's/now - checked >= 20000/now - checked >= 1000/' \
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
[[ ! -e /etc/xyz-io-ladder ]]
sudo sed -i 's/^IO_ACCOUNT=.*1$/IO_ACCOUNT=0x0000000000000000000000000000000000000003/' "$lab/accounts.env"
if install_ladder; then exit 1; fi
[[ ! -e /etc/xyz-io-ladder ]]
sudo sed -i 's/^IO_ACCOUNT=.*3$/IO_ACCOUNT=0x0000000000000000000000000000000000000001/' "$lab/accounts.env"
# 首次授权落盘后模拟 systemd-run 中断，重试保持同一钱包。
sed 's/^  systemd-run --quiet/  exit 91\n  systemd-run --quiet/' dist/isolated.sh >dist/interrupted.sh
if sudo bash dist/interrupted.sh --activate-nvda-12x3 >/dev/null; then exit 1; else [[ $? == 91 ]]; fi
keyhash=$(sudo sha256sum /etc/xyz-io-ladder/agent)
install_ladder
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
# 仅在隔离 runner 上模拟授权、空仓和旧回报。服务仍使用原有用户、账本、锁、暂停和回环状态。
app=/var/lib/lab-ci/xyz-io-ladder
conf=/etc/xyz-io-ladder
sudo systemctl reset-failed "$unit"
sudo systemctl stop "$unit"
sed -e 's/const until = await agentExpiry(net.info, user, agent, Date.now);/const until = Date.now() + 3600000;/' \
  -e 's/const close = startStream(null, bands.record, .*);/const close = () => {};/' \
  -e '/^  const net = client(new Trace());$/a\  net.info = async q => q.type === "clearinghouseState" ? {time:Date.now(),assetPositions:[]} : [];' \
  -e 's/for attempt in {1..35}/for attempt in {1..9}/' dist/isolated.sh >dist/mock.sh
sed -n '/^cat >"\$work\/ladder\/run.ts" /,/^LADDER_CODE$/p' dist/mock.sh | sed '1d;$d' |
  sed '/^    const result = app.view(row());/a\    if (existsSync("/etc/xyz-io-ladder/simulate-hold")) return {...result,state:"holding",xyzQty:1,ioQty:-1}; return {...result,rolling:undefined};' |
  sudo tee "$app/ladder/run.ts" >/dev/null
grep -Fq 'now - checked >= 1000)' "$app/ladder/engine.ts"
grep -Fq 'now - checked >= 1000)' dist/mock.sh
prior=$(cd "$app" && LC_ALL=C sha256sum ladder/*.ts live/*.ts src/*.ts | sha256sum)
sed -i "s/72b2fbbdea43fc03db0d50c58511075968b86ab517cb6e7601cfdfe03e5211c5/${prior%% *}/" dist/mock.sh
sed "s/policy: 'percentile-v1'/policy: 'rejected-v1'/" dist/mock.sh >dist/fail-upgrade.sh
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
if sudo bash dist/mock.sh --upgrade-rolling; then exit 1; fi
[[ ! -e $conf/paused && $(systemctl show -p MainPID --value "$unit") == "$pid" ]]
sudo rm -- "$conf/simulate-hold"
wait_for '"xyzQty":0'
if sudo bash dist/fail-upgrade.sh --upgrade-rolling; then exit 1; fi
wait_for '"reason":"paused"'
[[ $answer != *'"rolling"'* && -f $conf/paused && ! -e $app.r11 ]]
[[ $(systemctl show -p MainPID --value "$unit") != "$pid" ]]
sudo rm -- "$conf/paused"
wait_for '"reason":"ready"'
sudo systemctl reset-failed "$unit"
if sudo bash dist/crash-upgrade.sh --upgrade-rolling; then exit 1; fi
wait_for '"reason":"paused"'
[[ $answer != *'"rolling"'* && -f $conf/paused && ! -e $app.r11 ]]
sudo rm -- "$conf/paused"
wait_for '"reason":"ready"'
sudo systemctl reset-failed "$unit"
sudo bash dist/mock.sh --upgrade-rolling
wait_for '"reason":"ready"'
[[ $answer == *'"policy":"percentile-v1"'* && ! -e $conf/paused && -d $app.r11 ]]
pid=$(systemctl show -p MainPID --value "$unit")
sudo touch "$conf/paused"
sudo bash dist/mock.sh --upgrade-rolling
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
    sudo bash dist/mock.sh --upgrade-rolling
  else
    wait_for '"reason":"ready"'
    sed '/^    mv -T "\$paused" "\$token"$/i\    touch "$paused"' dist/mock.sh >dist/concurrent.sh
    sudo bash dist/concurrent.sh --upgrade-rolling
  fi
  wait_for '"policy":"percentile-v1"'
  sleep 1
  wait_for '"reason":"paused"'
  [[ -f $conf/paused && ! -e $app/.upgrading ]]
done
[[ $(sudo sha256sum /etc/xyz-io-ladder/agent /var/lib/xyz-io-ladder/state.json) == "$before" ]]
sudo systemctl disable --now "$unit"
