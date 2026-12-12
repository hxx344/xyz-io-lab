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
sed -e 's|/opt|/var/lib/lab-ci|g' -e '/^Type=simple$/a IPAddressDeny=any\nIPAddressAllow=localhost\nRestrictNetworkInterfaces=lo' \
  -e "/--property=LoadState,ActiveState,SubState/s/'pipe','ignore'/'pipe','inherit'/" \
  -e '/^  check(lines.length === fields.length/i\  console.error("guard matches", fields.map(f => lines.includes(f)), "total", lines.length, "other", other.status);' \
  -e '/^        approval = code ===/i\        console.error("verification step", /^[A-Z_]+$/.test(code) ? code : "service check", err?.status);' \
  dist/nvda-ladder.sh >dist/isolated.sh
install_ladder() { sudo bash dist/isolated.sh --activate-nvda-12x3 >/dev/null; }
unit=xyz-io-ladder.service
trap 'sudo journalctl -u xyz-io-ladder.service -u xyz-io-ladder-enroll --no-pager -n 20' ERR
sudo systemctl start trading-platform-dex.service
if install_ladder; then exit 1; fi
sudo systemctl stop trading-platform-dex.service
for mode in DynamicUser=yes User=nobody; do
  echo "systemctl read-only guard ($mode)"
  sudo systemd-run --quiet --wait --pipe --collect -p "$mode" /usr/bin/systemctl show trading-platform-dex.service \
    --all --property=LoadState,ActiveState,SubState,MainPID,ControlPID,User || echo "guard unavailable ($mode)"
done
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
sudo systemctl disable --now "$unit"
