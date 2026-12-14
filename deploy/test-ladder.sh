#!/usr/bin/env bash
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
for path in /var/lib/lab-ci /var/lib/xyz-io-ladder /var/lib/xyz-io-ladder-updater /etc/xyz-io-ladder \
  /etc/systemd/system/{trading-platform-dex,xyz-io-ladder,xyz-io-ladder-update}.service \
  /etc/systemd/system/xyz-io-ladder-update.timer; do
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
# 下方签名通道夹具固定从 r22 开始推进，与本机打包的默认版本无关。
sed -e 's|/opt|/var/lib/lab-ci|g' -e 's/^RestartSec=10$/RestartSec=1/' -e 's/^LADDER_VERSION=[0-9]*$/LADDER_VERSION=22/' \
  -e 's/now - checked >= 20000/now - checked >= 1000/g' \
  -e 's/const ACCOUNT_REFRESH_MS = 16_000;/const ACCOUNT_REFRESH_MS = 1_000;/' \
  -e "s/String(approval) !== 'ready' ? 20000/String(approval) !== 'ready' ? 1000/" \
  -e '/^Type=simple$/a IPAddressDeny=any\nIPAddressAllow=localhost\nRestrictNetworkInterfaces=lo' \
  -e '/^Type=oneshot$/a IPAddressDeny=any\nIPAddressAllow=localhost\nRestrictNetworkInterfaces=lo' \
  dist/nvda-ladder.sh >dist/isolated.sh
install_ladder() { sudo bash dist/isolated.sh --activate-nvda-12x3 >/dev/null; }
unit=xyz-io-ladder.service
update_unit=xyz-io-ladder-update.service
update_timer=xyz-io-ladder-update.timer
trap 'sudo journalctl -u xyz-io-ladder.service -u xyz-io-ladder-update.service -u xyz-io-ladder-enroll --no-pager -n 30' ERR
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
systemctl is-enabled --quiet "$update_timer"
systemctl is-active --quiet "$update_timer"
sudo grep -Fq '"highest":22' /var/lib/xyz-io-ladder-updater/state.json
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
[[ $(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:18745/v1/metrics) == 403 ]]
[[ $(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'X-XYZ-Lab: 1' http://127.0.0.1:18745/v1/metrics) == 403 ]]
[[ $(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:18745/v1/events) == 403 ]]
[[ $(curl -s -o /dev/null -w '%{http_code}' -H 'X-XYZ-Lab: 1' 'http://127.0.0.1:18745/v1/events?after=bad') == 400 ]]
[[ $(curl -s -o /dev/null -w '%{http_code}' -H 'X-XYZ-Lab: 1' 'http://127.0.0.1:18745/v1/events?limit=201') == 400 ]]
[[ $(curl -s -o /dev/null -w '%{http_code}' -H 'X-XYZ-Lab: 1' 'http://127.0.0.1:18745/v1/events?unknown=1') == 400 ]]
for i in {1..10}; do
  answer=$(curl -fsS -H 'X-XYZ-Lab: 1' http://127.0.0.1:18745/v1/ladder)
  if [[ $answer == *'"reason":"network"'* ]]; then break; fi
  sleep 1
done
printf 'isolated state: %s\n' "$(node -e 'const r=JSON.parse(process.argv[1]);console.log(r.state,r.reason)' "$answer")"
[[ $answer == *'"reason":"network"'* && $answer == *'"xyzQty":null'* && $answer != *'0x'* ]]
metrics_out=$(curl -fsS -H 'X-XYZ-Lab: 1' http://127.0.0.1:18745/v1/metrics)
[[ $metrics_out != *'0x'* && $metrics_out != *'0X'* && ${#metrics_out} -le 8192 ]]
node -e 'const m=JSON.parse(process.argv[1]); if(m.schema!==1||m.algoVersion!=="carry-v3.5"||Object.keys(m).length!==15||!/^[0-9a-f]{12}$/.test(m.events?.bootId)) process.exit(1);' "$metrics_out"
events_out=$(curl -fsS -H 'X-XYZ-Lab: 1' 'http://127.0.0.1:18745/v1/events?limit=50')
[[ $events_out != *'0x'* && $events_out != *'0X'* && ${#events_out} -le 262144 ]]
node -e 'const e=JSON.parse(process.argv[1]); if(e.schema!==1||!/^[0-9a-f]{12}$/.test(e.bootId)||!Array.isArray(e.events)||typeof e.truncated!=="boolean"||typeof e.hasMore!=="boolean") process.exit(1);' "$events_out"
sudo -u nobody test ! -r /etc/xyz-io-ladder/agent
sudo -u nobody test ! -r /var/lib/xyz-io-ladder/state.json
sudo systemctl restart "$unit"
sleep 2
systemctl is-active --quiet "$unit"
[[ $(sudo sha256sum /etc/xyz-io-ladder/agent /var/lib/xyz-io-ladder/state.json) == "$before" ]]
[[ ! -e /var/lib/xyz-io-once-guard ]]

# 仅在隔离 runner 上模拟授权、空仓与真实 3 层对冲持仓，验证 r11/r17/r18/r19/r20(带仓)/r21 升级与回滚，
# 以及 xyz-io-ladder-update.service 全链路签名自动升级和 /etc/xyz-io-ladder/flatten 隔离。
app=/var/lib/lab-ci/xyz-io-ladder
updater=/var/lib/lab-ci/xyz-io-ladder-updater
conf=/etc/xyz-io-ladder
sudo systemctl disable --now "$update_timer"
sudo systemctl reset-failed "$unit"
sudo systemctl stop "$unit"

# 构造支持空仓 + 可选 mock 持仓（经 /etc/xyz-io-ladder/mock-venue.json 只读驱动）的离线测试包：
# 仍走 100% 真实 inspect()、settleDetailed()、validateLoadedState() 与 18745/v1/ladder。
sed -e 's/const until = await agentExpiry(net.info, user, agent, Date.now);/const until = Date.now() + 3600000;/' \
  -e 's/const close = startManagedStream(.*);/const close = () => {};/' \
  -e '/^  const net = client(new Trace());$/a\  net.info = async q => { const p="/etc/xyz-io-ladder/mock-venue.json"; if(existsSync(p)){ const m=JSON.parse((await import("node:fs")).readFileSync(p,"utf8")); if(q.type==="clearinghouseState") return {time:Date.now(),assetPositions:m.positions[q.dex]||[]}; if(q.type==="orderStatus") return m.orders[q.oid]||{status:"unknownOid"}; if(q.type==="userFillsByTime") return m.fills||[]; if(q.type==="userFunding"){ const rows=[]; const st=Number(q.startTime), en=Number(q.endTime); for(let h=Math.ceil(st/3600000)*3600000;h<=en;h+=3600000){ if(h<st) continue; for(const cn of ["xyz:NVDA","io:NVDA"]){ const pos=(m.fills||[]).filter(f=>f.coin===cn && f.time<h).reduce((acc,f)=>acc+(f.side==="B"?1:-1)*Math.round(Number(f.sz)*100),0); if(pos!==0) rows.push({time:h,delta:{type:"funding",coin:cn,szi:String(Number((pos/100).toFixed(2))),usdc:"0"}}); } } return rows; } if(q.type==="frontendOpenOrders") return []; return []; } return q.type === "clearinghouseState" ? {time:Date.now(),assetPositions:[]} : []; };' \
  -e 's/const DEFAULT_WAIT_ATTEMPTS = 35;/const DEFAULT_WAIT_ATTEMPTS = 9;/' \
  dist/isolated.sh >dist/mock.sh

# 夹具 1：模拟 r11 旧执行器（无 rolling 字段，只认 paused 不认 .upgrading）。
sed -n '/^cat >"\$work\/app\/ladder\/run.ts" /,/^LADDER_CODE$/p' dist/mock.sh | sed '1d;$d' |
  sed -e '/^    const result = app.view();/a\    if (existsSync("/etc/xyz-io-ladder/simulate-hold")) return {...result,state:"holding",xyzQty:-0.27,ioQty:0.27,layers:3,side:"sellXyz"}; const {rolling:_r,...legacy}=result; return legacy;' \
      -e 's/const checkUpgrading = () => !!lstatSync(upgradingUrl, { throwIfNoEntry: false });/const checkUpgrading = () => false;/' |
  sudo tee "$app/ladder/run.ts" >/dev/null
grep -Fq 'now - checked >= 1000)' "$app/ladder/engine.ts"
grep -Fq 'now - checked >= 1000)' dist/mock.sh
grep -Fq 'const ACCOUNT_REFRESH_MS = 1_000;' "$app/ladder/engine.ts"
grep -Fq 'c04ab22f9bd507a5a66b486548feaa8565d0d0d41ecfec572926d73ea7ea671e' dist/nvda-ladder.sh
grep -Fq '82ff1d5c3b80f00300a95f68a3dcc45ad504191e334011901a3f7d66d0e270f9' dist/nvda-ladder.sh
grep -Fq 'fd964e5ecd1ae60c506a2fa72815835bbce06548ac17c3e4d5ac7e8e5c315ef8' dist/nvda-ladder.sh
grep -Fq 'a057cf7168171fd9b0f13fac1c9212ae191838cf61b4fd644d0dde6d0d553f69' dist/nvda-ladder.sh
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
# r11 (legacy) 严禁带仓升级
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
systemctl is-enabled --quiet "$update_timer"
systemctl is-active --quiet "$update_timer"
sudo systemctl disable --now "$update_timer"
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
    sed 's/renameSync(pausedFile, tokenPath);/writeFileSync(pausedFile, "admin"); renameSync(pausedFile, tokenPath);/' dist/mock.sh >dist/concurrent.sh
    sudo bash dist/concurrent.sh --upgrade-v2
  fi
  wait_for '"policy":"carry-v2"'
  sleep 1
  wait_for '"reason":"paused"'
  [[ -f $conf/paused && ! -e $app/.upgrading ]]
  sudo systemctl disable --now "$update_timer"
done

# 夹具 2：模拟原机已存在 $app.r11 且线上运行 r17 (percentile-v1 + 旧版 MemoryMax=256M & StartLimitBurst=3) -> 升级与失败回滚。
sudo systemctl reset-failed "$unit"
sudo systemctl stop "$unit"
sudo rm -- "$conf/paused"
[[ -d $app.r11 ]]
sudo sed -i -e 's/^MemoryMax=384M$/MemoryMax=256M/' -e 's/^StartLimitIntervalSec=300$/StartLimitIntervalSec=120/' -e 's/^StartLimitBurst=10$/StartLimitBurst=3/' "$app/service" "/etc/systemd/system/$unit"
sudo systemctl daemon-reload
sed -n '/^cat >"\$work\/app\/ladder\/run.ts" /,/^LADDER_CODE$/p' dist/mock.sh | sed '1d;$d' |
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
sudo systemctl disable --now "$update_timer"

# 夹具 3：模拟 r18 (carry-v2 + StartLimitBurst=3) -> 升级与回滚。
sudo systemctl reset-failed "$unit"
sudo systemctl stop "$unit"
[[ -d $app.r11 && -d $app.r17 && ! -e $app.r18 ]]
sudo sed -i -e 's/^StartLimitIntervalSec=300$/StartLimitIntervalSec=120/' -e 's/^StartLimitBurst=10$/StartLimitBurst=3/' "$app/service" "/etc/systemd/system/$unit"
sudo systemctl daemon-reload
sed -n '/^cat >"\$work\/app\/ladder\/run.ts" /,/^LADDER_CODE$/p' dist/mock.sh | sed '1d;$d' |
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
sudo systemctl disable --now "$update_timer"

# 夹具 4：模拟 r19 -> 升级与回滚。
sudo systemctl reset-failed "$unit"
sudo systemctl stop "$unit"
[[ -d $app.r11 && -d $app.r17 && -d $app.r18 && ! -e $app.r19 ]]
sudo sed -i -e 's/^StartLimitIntervalSec=300$/StartLimitIntervalSec=120/' -e 's/^StartLimitBurst=10$/StartLimitBurst=3/' "$app/service" "/etc/systemd/system/$unit"
sudo systemctl daemon-reload
sed -n '/^cat >"\$work\/app\/ladder\/run.ts" /,/^LADDER_CODE$/p' dist/mock.sh | sed '1d;$d' |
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
[[ -f $conf/paused && -d $app.r11 && -d $app.r17 && -d $app.r18 && ! -e $app.r19 ]]
sudo rm -- "$conf/paused"
wait_for '"reason":"ready"'
sudo systemctl reset-failed "$unit"
sudo bash dist/mock19.sh --upgrade-v2
wait_for '"policy":"carry-v2"'
wait_for '"reason":"ready"'
[[ ! -e $conf/paused && -d $app.r11 && -d $app.r17 && -d $app.r18 && -d $app.r19 ]]
sudo systemctl disable --now "$update_timer"

# 默认模拟 r20 三层 sellXyz，split-close 模拟 r23 跨整点分笔开仓后已平仓。
seed_ladder_cycle() {
  sudo systemd-run --quiet --pipe --wait --collect -p User=xyz-io-ladder -p Group=xyz-io-ladder \
    -p "Environment=LAB_FIXTURE=${1:-holding}" \
    -p StateDirectory=xyz-io-ladder -p StateDirectoryMode=0700 -p WorkingDirectory=/var/lib/xyz-io-ladder \
    -p ProtectSystem=strict -p PrivateNetwork=yes -p "EnvironmentFile=$lab/accounts.env" -p "LoadCredential=agent:$conf/agent" \
    "$lab/node" --input-type=module -e '
      import { createHash } from "node:crypto";
      import { readFileSync, writeFileSync } from "node:fs";
      const raw = JSON.parse(readFileSync("state.json", "utf8"));
      const cur = JSON.parse(raw.data);
      const split = process.env.LAB_FIXTURE === "split-close";
      const t0 = split ? Math.floor(Date.now()/3600000)*3600000 - 3660000 : Date.now() - 10000;
      const groups = [];
      const layersMeta = [];
      const orders = {};
      const fills = [];
      let xyzPos = 0, ioPos = 0;
      for (let i = 0; i < (split ? 1 : 3); i++) {
        const nonce = t0 + i * 2000;
        const clX = "0x" + ("aa" + String(i + 1).padStart(2, "0")).repeat(8);
        const clI = "0x" + ("bb" + String(i + 1).padStart(2, "0")).repeat(8);
        const oidI = 200 + i * 2 + 1, oidX = 200 + i * 2 + 2;
        groups.push({
          seq: i + 1, kind: "entry", nonce, expiresAfter: nonce + 3000,
          orders: [
            { dex: "io", asset: 120001, buy: true, size: "0.09", price: "120.00", reduceOnly: false, cloid: clI },
            { dex: "xyz", asset: 130001, buy: false, size: "0.09", price: "120.10", reduceOnly: false, cloid: clX },
          ],
          ack: [
            { state: "fill", oid: oidI, size: "0.09" },
            { state: "fill", oid: oidX, size: "0.09" },
          ],
        });
        orders[clI] = { status: "order", order: { status: "filled", statusTimestamp: nonce + 50, order: { oid: oidI, cloid: clI, coin: "io:NVDA", side: "B", origSz: "0.09", limitPx: "120.00", sz: "0", reduceOnly: false, timestamp: nonce + 10 } } };
        orders[clX] = { status: "order", order: { status: "filled", statusTimestamp: nonce + 50, order: { oid: oidX, cloid: clX, coin: "xyz:NVDA", side: "A", origSz: "0.09", limitPx: "120.10", sz: "0", reduceOnly: false, timestamp: nonce + 10 } } };
        fills.push(
          { coin: "io:NVDA", oid: oidI, tid: 1000 + oidI, px: "120.00", sz: "0.09", fee: "0.001", feeToken: "USDC", closedPnl: "0", startPosition: String(Number(ioPos.toFixed(2))), side: "B", time: nonce + 20 },
          { coin: "xyz:NVDA", oid: oidX, tid: 1000 + oidX, px: "120.10", sz: "0.09", fee: "0.001", feeToken: "USDC", closedPnl: "0", startPosition: String(Number(xyzPos.toFixed(2))), side: "A", time: nonce + 20 },
        );
        ioPos += 0.09; xyzPos -= 0.09;
        layersMeta.push({ entryAt: nonce, side: "sellXyz", qty: "0.09", notionalUsd: 10.809, openEdgeBp: 8.33, xyzEntryPx: 120.10, ioEntryPx: 120.00, fundingUsd: 0, lastFundingHour: Math.floor(nonce / 3600000) * 3600000 });
      }
      if (split) {
        const nonce = t0 + 180000;
        const first = fills[1];
        first.sz = "0.08";
        first.px = "120.11";
        fills.push({ ...first, tid: 3000, startPosition: "-0.08", sz: "0.01", px: "120.10" });
        const exit = { seq: 2, kind: "exit", nonce, expiresAfter: nonce + 3000, orders: [], ack: [] };
        for (const original of groups[0].orders) {
          const buy = !original.buy, oid = buy ? 401 : 402;
          const cloid = "0x" + (buy ? "cc" : "dd").repeat(16);
          const coin = original.dex + ":NVDA", price = buy ? "120.07" : "120";
          const side = buy ? "B" : "A";
          exit.orders.push({ ...original, buy, cloid, price, reduceOnly: true });
          exit.ack.push({ state: "fill", oid, size: original.size });
          orders[cloid] = { status: "order", order: { status: "filled", statusTimestamp: nonce + 50,
            order: { oid, cloid, coin, side, origSz: original.size, limitPx: price, sz: "0", reduceOnly: true, timestamp: nonce + 10 } } };
          fills.push({ coin, oid, tid: 1000 + oid, px: price, sz: original.size, fee: "0.001", feeToken: "USDC",
            closedPnl: buy ? "0.00342" : "0", startPosition: buy ? "-0.09" : "0.09", side, time: nonce + 20 });
        }
        groups.push(exit);
        layersMeta.length = 0;
      }
      const lastNonce = groups.at(-1).nonce;
      const r20State = {
        version: 2, identity: cur.identity, total: cur.total,
        cycle: {
          side: "sellXyz", bands: { open: [3, 4, 5], close: [4.8, 4.4, 4.0] }, rescues: 0,
          intent: {
            version: 1, identity: cur.identity,
            markets: { xyz: { asset: 130001, szDecimals: 3 }, io: { asset: 120001, szDecimals: 3 } },
            at: groups[0].nonce, cap: "36", estimatedLoss: "0", groups,
            attempts: { xyz: 0, io: 0 }, halt: false, done: false,
            observed: { xyz: {}, io: {} }, conflicts: { xyz: false, io: false },
          },
        },
        nonce: lastNonce, cycles: 2, stop: null, action: split ? "close" : "open",
        lastFillBook: { xyz: lastNonce, io: lastNonce },
        circuit: { rejects: [], level: 0, until: 0 },
        layersMeta, cycleFundingUnits: "0",
      };
      const data = JSON.stringify(r20State);
      const checksum = createHash("sha256").update(data).digest("hex");
      writeFileSync("state.json", JSON.stringify({ data, checksum }), { mode: 0o600 });
      process.stdout.write(JSON.stringify({
        positions: split ? { xyz: [], io: [] } : {
          xyz: [{ position: { coin: "xyz:NVDA", szi: "-0.27" } }],
          io: [{ position: { coin: "io:NVDA", szi: "0.27" } }],
        },
        orders, fills, funding: [],
      }));
    ' | sudo tee "$conf/mock-venue.json" >/dev/null
  sudo chmod 644 "$conf/mock-venue.json"
}

restore_flat_fixture() {
  sudo rm -f "$conf/mock-venue.json"
  sudo systemd-run --quiet --pipe --wait --collect -p User=xyz-io-ladder -p Group=xyz-io-ladder \
    -p StateDirectory=xyz-io-ladder -p StateDirectoryMode=0700 -p WorkingDirectory=/var/lib/xyz-io-ladder \
    -p ProtectSystem=strict -p PrivateNetwork=yes -p "EnvironmentFile=$lab/accounts.env" -p "LoadCredential=agent:$conf/agent" \
    "$lab/node" --input-type=module -e '
      import { createHash } from "node:crypto";
      import { readFileSync, writeFileSync } from "node:fs";
      const raw = JSON.parse(readFileSync("state.json", "utf8"));
      const cur = JSON.parse(raw.data);
      const flat = {
        version: 2, identity: cur.identity, total: { gross: "0", fee: "0", funding: "0", positiveIo: "0" },
        cycle: null, nonce: 0, cycles: 0, stop: null, action: null,
        lastFillBook: { xyz: 0, io: 0 }, circuit: { rejects: [], level: 0, until: 0 }, layersMeta: [], cycleFundingUnits: "0",
      };
      const data = JSON.stringify(flat);
      const checksum = createHash("sha256").update(data).digest("hex");
      writeFileSync("state.json", JSON.stringify({ data, checksum }), { mode: 0o600 });
    '
}

# 夹具 5（核心方案 A）：模拟现网 r20 持有 NVDA 3 层 sellXyz 仓位 -> 阻断拦截、切后回滚与无损带仓升级 r22！
sudo systemctl disable --now "$update_timer"
sudo systemctl reset-failed "$unit"
sudo systemctl stop "$unit"
[[ -d $app.r11 && -d $app.r17 && -d $app.r18 && -d $app.r19 && ! -e $app.r20 ]]
seed_ladder_cycle
sed -n '/^cat >"\$work\/app\/ladder\/run.ts" /,/^LADDER_CODE$/p' dist/mock.sh | sed '1d;$d' |
  sed '/^    const result = app.view();/i\    // r20-fixture' |
  sudo tee "$app/ladder/run.ts" >/dev/null
prior20=$(cd "$app" && LC_ALL=C sha256sum ladder/*.ts live/*.ts src/*.ts | sha256sum)
sed "s/fd964e5ecd1ae60c506a2fa72815835bbce06548ac17c3e4d5ac7e8e5c315ef8/${prior20%% *}/" dist/mock.sh >dist/mock20.sh
sed "s/policy: 'carry-v2' as const/policy: 'rejected-v2' as const/" dist/mock20.sh >dist/fail20.sh
sudo systemctl start "$unit"
wait_for '"state":"holding"'
wait_for '"layers":3'
[[ $answer == *'"side":"sellXyz"'* && $answer == *'"xyzQty":-0.27'* && $answer == *'"ioQty":0.27'* ]]
# 5a) 持仓期间存在 /etc/xyz-io-ladder/flatten -> 拒绝带仓切换
sudo touch "$conf/flatten"
if out5a=$(sudo bash dist/mock20.sh --upgrade-v2 2>&1); then exit 1; fi
grep -Fq 'FLATTEN_IN_PROGRESS' <<<"$out5a"
[[ ! -e $conf/paused && ! -e $app.r20 ]]
sudo rm -- "$conf/flatten"
wait_for '"state":"holding"'
# 5b) 持仓期间 WAL 非空 -> 拒绝带仓切换（先删旧文件再以 0400 建新 inode，避免运行中服务旧 walFd 1s 刷盘误截断测试夹具）
sudo systemd-run --quiet --wait --collect -p User=xyz-io-ladder -p Group=xyz-io-ladder \
  -p StateDirectory=xyz-io-ladder -p StateDirectoryMode=0700 -p WorkingDirectory=/var/lib/xyz-io-ladder \
  /bin/sh -c 'rm -f intent.wal && printf "pending\n" > intent.wal && chmod 0400 intent.wal'
if out5b=$(sudo bash dist/mock20.sh --upgrade-v2 2>&1); then exit 1; fi
grep -Fq 'PRE_WAL_NOT_EMPTY' <<<"$out5b"
[[ ! -e $conf/paused && ! -e $app.r20 ]]
sudo rm -f /var/lib/xyz-io-ladder/intent.wal
# 5c) 带仓切后基线失败 -> 自动回滚 r20、写 paused、保持 3 层仓位零损
if sudo bash dist/fail20.sh --upgrade-v2; then exit 1; fi
wait_for '"reason":"paused"'
[[ $answer == *'"layers":3'* && $answer == *'"xyzQty":-0.27'* && $answer == *'"ioQty":0.27'* ]]
[[ -f $conf/paused && ! -e $app.r20 ]]
sudo rm -- "$conf/paused"
wait_for '"state":"holding"'
sudo systemctl reset-failed "$unit"
# 5d) 带仓 r20 -> r22 成功无损切换！保留 3 层 sellXyz 仓位与 agent 密钥，装入自动更新器
sudo bash dist/mock20.sh --upgrade-v2
wait_for '"state":"holding"'
[[ $answer == *'"policy":"carry-v2"'* && $answer == *'"layers":3'* && $answer == *'"side":"sellXyz"'* && $answer == *'"xyzQty":-0.27'* && $answer == *'"ioQty":0.27'* && $answer == *'"cycles":2'* ]]
[[ ! -e $conf/paused && ! -e $app/.upgrading && -d $app.r20 && ! -e $app.r20/.upgrading ]]
grep -Fq '// r20-fixture' "$app.r20/ladder/run.ts"
! grep -Fq '// r20-fixture' "$app/ladder/run.ts"
[[ $(sudo sha256sum /etc/xyz-io-ladder/agent) == "$keyhash" ]]
systemctl is-enabled --quiet "$update_timer"
systemctl is-active --quiet "$update_timer"

# 夹具 6：模拟 r21 -> r22 升级与回滚（核实 r21_hash 升级基线）
sudo systemctl disable --now "$update_timer"
sudo systemctl reset-failed "$unit"
sudo systemctl stop "$unit"
restore_flat_fixture
[[ ! -e $app.r21 ]]
sed -n '/^cat >"\$work\/app\/ladder\/run.ts" /,/^LADDER_CODE$/p' dist/mock.sh | sed '1d;$d' |
  sed '/^    const result = app.view();/i\    // r21-fixture' |
  sudo tee "$app/ladder/run.ts" >/dev/null
prior21=$(cd "$app" && LC_ALL=C sha256sum ladder/*.ts live/*.ts src/*.ts | sha256sum)
sed "s/a057cf7168171fd9b0f13fac1c9212ae191838cf61b4fd644d0dde6d0d553f69/${prior21%% *}/" dist/mock.sh >dist/mock21.sh
sed "s/policy: 'carry-v2' as const/policy: 'rejected-v2' as const/" dist/mock21.sh >dist/fail21.sh
sudo systemctl start "$unit"
wait_for '"policy":"carry-v2"'
wait_for '"reason":"ready"'
if sudo bash dist/fail21.sh --upgrade-v2; then exit 1; fi
wait_for '"reason":"paused"'
[[ -f $conf/paused && ! -e $app.r21 ]]
sudo rm -- "$conf/paused"
wait_for '"reason":"ready"'
sudo systemctl reset-failed "$unit"
sudo bash dist/mock21.sh --upgrade-v2
wait_for '"policy":"carry-v2"'
wait_for '"reason":"ready"'
[[ ! -e $conf/paused && -d $app.r21 ]]
grep -Fq '// r21-fixture' "$app.r21/ladder/run.ts"
! grep -Fq '// r21-fixture' "$app/ladder/run.ts"

# r23 旧判定无法解释 80 微美元差额。候选须重查订单，并在解除冻结后只结清一次。
sudo systemctl disable --now "$update_timer"
sudo systemctl stop "$unit"
seed_ladder_cycle split-close
sudo sed -i 's/if (external || !matchesTruncatedEntryPnl(p, m))/if (true \/\* r23-strict-pnl \*\/)/' "$app/ladder/engine.ts"
grep -Fq 'r23-strict-pnl' "$app/ladder/engine.ts"
prior23=$(cd "$app" && LC_ALL=C sha256sum ladder/*.ts live/*.ts src/*.ts | sha256sum)
sed "s/f5c25cbe7f83bb98a3651e41b9931c9fef4b4732400d20ec3c527a7e8caef33b/${prior23%% *}/" dist/mock.sh >dist/mock23.sh
sudo systemctl reset-failed "$unit"
sudo systemctl start "$unit"
wait_for '"reason":"settlement"'
[[ $answer == *'"cashUsdc":null'* && $answer == *'"cycles":2'* && $answer == *'"layers":0'* ]]
sudo bash dist/mock23.sh --upgrade-v2
wait_for '"cycles":3'
[[ $answer == *'"side":null'* && $answer == *'"cashUsdc":-0.0015'* && -d $app.r23 && ! -e $conf/paused ]]
[[ $(sudo sha256sum /etc/xyz-io-ladder/agent) == "$keyhash" ]]
sudo systemctl restart "$unit"
wait_for '"cashUsdc":-0.0015'
[[ $answer == *'"cycles":3'* && ! -e $app/.upgrading ]]

# 夹具 7：真实 systemd 验收 xyz-io-ladder-update.service 全链路签名自动升级（验签、防降级、纯采集免重启、带仓自动升级 r24、故障 r25 自动回滚+防循环）
sudo systemctl disable --now "$update_timer"
sudo systemctl stop "$unit"
restore_flat_fixture
seed_ladder_cycle
sudo systemctl start "$unit"
wait_for '"state":"holding"'
wait_for '"layers":3'

channel_work=$(mktemp -d)
cleanup_channel() {
  if [[ -n ${channel_pid:-} ]]; then kill "$channel_pid" 2>/dev/null || true; fi
  rm -rf "$channel_work"
}
trap cleanup_channel EXIT
node --input-type=module - "$channel_work" "$app" <<'JS'
import { generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BRANCH, COLLECTOR_FILES, LADDER_FILES, publicKey as origKey, sha } from './tools/ladder-update.ts';

const [outDir, appDir] = process.argv.slice(2);
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const der = key => key.export({ type: 'spki', format: 'der' }).toString('base64');
writeFileSync(join(outDir, 'orig-key.txt'), der(origKey));
writeFileSync(join(outDir, 'test-key.txt'), der(publicKey));

const baseSources = Object.fromEntries(LADDER_FILES.map(rel => [rel, readFileSync(join(appDir, rel), 'utf8')]));
const collectorBase = Object.fromEntries(COLLECTOR_FILES.map(name => [
  name,
  LADDER_FILES.includes('src/' + name) ? baseSources['src/' + name] : readFileSync('src/' + name, 'utf8'),
]));

function makeRelease(version, commit, ladderOverride = {}, badSig = false) {
  const ladderSources = { ...baseSources, ...ladderOverride };
  const hashes = Object.fromEntries(COLLECTOR_FILES.map(n => [
    n,
    sha(LADDER_FILES.includes('src/' + n) ? ladderSources['src/' + n] : collectorBase[n]),
  ]));
  const ladderHashes = Object.fromEntries(LADDER_FILES.map(rel => [rel, sha(ladderSources[rel])]));
  const body = JSON.stringify({ channel: BRANCH, commit, version, hashes, ladder: { hashes: ladderHashes } });
  const signature = badSig ? 'AAAA' : sign(null, Buffer.from(body), privateKey).toString('base64');
  return { commit, envelope: JSON.stringify({ body, signature }), sources: ladderSources };
}

const releases = {
  bad: makeRelease(23, '1'.repeat(40), {}, true),
  downgrade: makeRelease(22, '2'.repeat(40), {}),
  unchanged23: makeRelease(23, '3'.repeat(40), {}),
  good24: makeRelease(24, '4'.repeat(40), {
    'ladder/run.ts': baseSources['ladder/run.ts'] + '// r24-auto-upgraded\n',
  }),
  broken25: makeRelease(25, '5'.repeat(40), {
    'ladder/engine.ts': (() => {
      const next = baseSources['ladder/engine.ts'].replace("policy: 'carry-v2' as const", "policy: 'rejected-v2' as const");
      if (next === baseSources['ladder/engine.ts']) throw Error('broken25 夹具替换失败');
      return next;
    })(),
  }),
};
writeFileSync(join(outDir, 'releases.json'), JSON.stringify(releases));
writeFileSync(join(outDir, 'mode.txt'), 'bad');
JS

node --input-type=module - "$channel_work" <<'SERVER' &
import { createServer } from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [dir] = process.argv.slice(2);
const releases = JSON.parse(readFileSync(join(dir, 'releases.json'), 'utf8'));
const srv = createServer((req, res) => {
  const mode = readFileSync(join(dir, 'mode.txt'), 'utf8').trim();
  const rel = releases[mode];
  if (!rel) { res.writeHead(404).end(); return; }
  if (req.url === '/codex/xyz-io-stable/channel.json') {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(rel.envelope);
    return;
  }
  const prefix = '/' + rel.commit + '/';
  if (req.url?.startsWith(prefix)) {
    const file = req.url.slice(prefix.length);
    if (rel.sources[file] !== undefined) {
      res.writeHead(200, { 'Content-Type': 'text/plain' }).end(rel.sources[file]);
      return;
    }
  }
  res.writeHead(404).end();
});
srv.listen(0, '127.0.0.1', () => {
  const addr = srv.address();
  writeFileSync(join(dir, 'port.txt'), String(addr.port));
});
SERVER
channel_pid=$!
for _ in {1..30}; do
  if [[ -s $channel_work/port.txt ]]; then break; fi
  sleep 0.2
done
ch_port=$(cat "$channel_work/port.txt")
orig_key=$(cat "$channel_work/orig-key.txt")
test_key=$(cat "$channel_work/test-key.txt")

# 仅对测试副本的 ladder-update.ts 指向本地 127.0.0.1 模拟通道与一次性测试公钥，并屏蔽整点时间窗避免整点 CI 抖动
sudo sed -i \
  -e "s|$orig_key|$test_key|g" \
  -e "s|https://raw.githubusercontent.com/' + REPO + '/'|http://127.0.0.1:${ch_port}/'|g" \
  -e 's/return m >= 58 || m <= 5;/return false;/' \
  "$updater/ladder-update.ts"
grep -Fq "$test_key" "$updater/ladder-update.ts"
grep -Fq "http://127.0.0.1:${ch_port}/" "$updater/ladder-update.ts"

# 7a) 坏签名拒收
printf 'bad' >"$channel_work/mode.txt"
pid=$(systemctl show -p MainPID --value "$unit")
sudo systemctl start "$update_unit"
[[ $(systemctl show -p MainPID --value "$unit") == "$pid" ]]
sudo grep -Fq '"lastStatus":"update-unavailable"' /var/lib/xyz-io-ladder-updater/state.json

# 7b) 防降级（同版 r22 忽略）
printf 'downgrade' >"$channel_work/mode.txt"
sudo systemctl start "$update_unit"
[[ $(systemctl show -p MainPID --value "$unit") == "$pid" ]]
sudo grep -Fq '"highest":22' /var/lib/xyz-io-ladder-updater/state.json

# 7c) 纯采集更新 r23（19 文件树哈希未变）：推进 highest=23，不重启实盘执行器
printf 'unchanged23' >"$channel_work/mode.txt"
sudo systemctl start "$update_unit"
[[ $(systemctl show -p MainPID --value "$unit") == "$pid" ]]
sudo grep -Fq '"highest":23' /var/lib/xyz-io-ladder-updater/state.json
sudo grep -Fq '"lastStatus":"unchanged"' /var/lib/xyz-io-ladder-updater/state.json

# 7d) 带仓 3 层 sellXyz 自动升级 r24（验证真 systemd 验签、降权断网自检、原子切换、保留 .previous、不写 paused）
printf 'good24' >"$channel_work/mode.txt"
sudo systemctl start "$update_unit"
wait_for '"state":"holding"'
[[ $answer == *'"layers":3'* && $answer == *'"side":"sellXyz"'* && $answer == *'"xyzQty":-0.27'* && $answer == *'"ioQty":0.27'* ]]
grep -Fq '// r24-auto-upgraded' "$app/ladder/run.ts"
[[ -d $app.previous && ! -e $app.previous/.upgrading && ! -e $conf/paused && ! -e $app/.upgrading ]]
sudo grep -Fq '"highest":24' /var/lib/xyz-io-ladder-updater/state.json
sudo grep -Fq '"lastStatus":"upgraded"' /var/lib/xyz-io-ladder-updater/state.json

# 7e) 故障 r25 带仓自动回滚至 r24、保留停新、推进 highest=25 防循环
printf 'broken25' >"$channel_work/mode.txt"
if sudo systemctl start "$update_unit" 2>/dev/null; then exit 1; fi
wait_for '"reason":"paused"'
[[ $answer == *'"layers":3'* && $answer == *'"xyzQty":-0.27'* && $answer == *'"ioQty":0.27'* ]]
grep -Fq '// r24-auto-upgraded' "$app/ladder/run.ts"
[[ -f $conf/paused && ! -e $app/.upgrading ]]
sudo grep -Fq '"highest":25' /var/lib/xyz-io-ladder-updater/state.json
sudo grep -Fq '"lastStatus":"rolled-back"' /var/lib/xyz-io-ladder-updater/state.json
sudo rm -- "$conf/paused"
wait_for '"state":"holding"'
pid_after_rb=$(systemctl show -p MainPID --value "$unit")
# 再次触发更新器：因 highest 已推进至 25，直接 ignored，绝不循环激活故障 r25
sudo systemctl start "$update_unit"
[[ $(systemctl show -p MainPID --value "$unit") == "$pid_after_rb" ]]
sudo grep -Fq '"lastStatus":"ignored"' /var/lib/xyz-io-ladder-updater/state.json

cleanup_channel
trap - EXIT

# 夹具 8：/etc/xyz-io-ladder/flatten 权限隔离、18745 兼容、/v1/metrics modeFlags 与 --diagnose 输出
sudo touch "$conf/flatten"
sudo -u xyz-io-ladder test ! -w "$conf/flatten"
wait_for '"reason":"paused"'
[[ $answer == *'"state":"halted"'* && $answer == *'"reason":"paused"'* ]]
metrics_flat=$(curl -fsS -H 'X-XYZ-Lab: 1' http://127.0.0.1:18745/v1/metrics)
[[ $metrics_flat != *'0x'* && $metrics_flat == *'"flatten":true'* ]]
diag_flat=$(sudo bash dist/isolated.sh --diagnose)
grep -Fq 'flatten=yes' <<<"$diag_flat"
grep -Fq 'updater_state=' <<<"$diag_flat"
grep -Fq '"activeLayers":3' <<<"$diag_flat"
grep -Fq '"cycleSide":"sellXyz"' <<<"$diag_flat"
[[ $diag_flat != *'0x'* ]]
sudo rm -- "$conf/flatten"
wait_for '"state":"holding"'
metrics_hold=$(curl -fsS -H 'X-XYZ-Lab: 1' http://127.0.0.1:18745/v1/metrics)
[[ $metrics_hold != *'0x'* && $metrics_hold == *'"flatten":false'* ]]

# 验证在线 --diagnose 与停机 --recover-uncertain（以及运行中、非空 WAL、partial 拦截）
sudo systemctl stop "$unit"
restore_flat_fixture
sudo systemctl start "$unit"
wait_for '"reason":"ready"'
diag_live=$(sudo bash dist/isolated.sh --diagnose)
grep -Fq 'store_diagnosis=' <<<"$diag_live"
grep -Fq 'flatten=no' <<<"$diag_live"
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
  -p StateDirectory=xyz-io-ladder -p StateDirectoryMode=0700 -p WorkingDirectory=/var/lib/xyz-io-ladder \
  /bin/sh -c 'printf "bad\n" > intent.wal'
if sudo bash dist/isolated.sh --recover-uncertain 2>/dev/null; then exit 1; fi
sudo rm -f /var/lib/xyz-io-ladder/intent.wal
sudo touch "$conf/paused"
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
sudo systemctl disable --now "$update_timer"
sudo systemctl disable --now "$unit"
