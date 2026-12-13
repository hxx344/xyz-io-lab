#!/usr/bin/env bash
# 一次性 GitHub Ubuntu runner。独立测试密钥和行情替身只写入本次测试包。
set -euo pipefail
[[ ${RUNNER_ENVIRONMENT:-} == github-hosted && ${GITHUB_ACTIONS:-} == true ]]
[[ ! -e /opt/xyz-io-lab && ! -e /etc/trading-platform-dex && ! -e /etc/systemd/system/xyz-io-lab.service ]]
[[ ! -e /run/trading-platform-dex && ! -e /var/lib/trading-platform-dex ]]
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
sudo install -d -m 755 /opt/xyz-io-lab /etc/trading-platform-dex
sudo install -m 755 "$(command -v node)" /opt/xyz-io-lab/node
sudo setfacl -m d:u::rwx,d:g::r-x,d:o::--- /opt/xyz-io-lab
node --input-type=module - "$work" <<'JS'
import { generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { installer } from './tools/lab-publish.ts';
import { BRANCH, files, sha, publicKey as original } from './tools/lab-update.ts';
import { LADDER_FILES } from './tools/ladder-update.ts';
const work = process.argv[2];
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const der = key => key.export({ type: 'spki', format: 'der' }).toString('base64');
const read = file => readFileSync(file, 'utf8');
const source = name => read('src/' + name);
const sources = Object.fromEntries(files.map(name => [name, source(name)]));
sources['reference-stream.ts'] = `
export function startStream(ref, emit) {
  if (process.env.XYZ_ACCOUNT || process.env.IO_ACCOUNT || ref !== '0x' + '1'.repeat(40)) throw Error('采集身份错配');
  emit({kind:'connect'});
  return () => emit({kind:'disconnect'});
}`;
sources['reference-history.ts'] += `
globalThis.fetch = async (_url, options) => {
  const {type, dex, user, startTime, endTime, aggregateByTime} = JSON.parse(options.body);
  if (user === '0x' + '4'.repeat(40)) {
    if (type === 'clearinghouseState') return Response.json({time: Date.now(), assetPositions: []});
    if (type !== 'userFillsByTime' || endTime - startTime !== 10000 || aggregateByTime !== false) throw Error('查询范围');
    return Response.json(['xyz','io'].flatMap((leg,i) => [0,1].map(j => ({
      coin:leg+':NVDA', side:i===j?'B':'A', time:endTime-1000+j*500, sz:'1', px:'20',
      feeToken:'USDC', fee:'0.01', closedPnl:'0', startPosition:j?(i?'-1':'1'):'0',
      oid:100+j, tid:200+j, extra:'private'
    }))));
  }
  if (type !== 'clearinghouseState') return Response.json([]);
  if (user !== '0x' + (dex === 'io' ? '2' : '3').repeat(40)) throw Error('账户错配');
  return Response.json({time: Date.now(), assetPositions: []});
};`;
const update = read('tools/lab-update.ts').replace(der(original), der(publicKey));
const template = read('deploy/install-xyz-lab.sh');
// 两个通道共享一次性密钥。仅按完整 URL 应答，路径错配不得退回真实网络。
function fixture(version) {
  const legacy = version === 4, commit = (legacy ? 'a' : 'b').repeat(40);
  const base = 'https://raw.githubusercontent.com/hxx344/' + (legacy ? 'trading-platform/' : 'xyz-io-lab/');
  const path = legacy ? '/tools/varlighter/' : '/src/';
  const hashes = Object.fromEntries(files.map(name => [name, sha(sources[name])]));
  const manifestObj = legacy ? { channel: BRANCH, commit, version, hashes } : {
    channel: BRANCH, commit, version, hashes,
    ladder: {
      hashes: Object.fromEntries(LADDER_FILES.map(rel => [
        rel,
        rel.startsWith('src/') ? hashes[rel.slice(4)] : sha(read(rel)),
      ])),
    },
  };
  const body = JSON.stringify(manifestObj);
  if (Buffer.byteLength(body, 'utf8') > 4096) throw Error('测试双清单超出 4096 字节上限');
  const channel = base + 'codex/xyz-io-stable/channel.json';
  const payload = Object.fromEntries(files.map(name => [base + commit + path + name, sources[name]]));
  payload[channel] = JSON.stringify({body, signature:sign(null, Buffer.from(body), privateKey).toString('base64')});
  const mock = `
if (${!legacy} && process.argv[2] !== '--capture' && existsSync('/opt/xyz-io-lab/test-fail-start')) process.exit(1);
globalThis.fetch = async url => {
  if (${!legacy} && url === '${channel}' && existsSync('/opt/xyz-io-lab/test-bad-signature'))
    return Response.json({body:${JSON.stringify(body)}, signature:'AAAA'});
  const response = ${JSON.stringify(payload)}[url];
  if (!response) throw Error('意外的下载地址');
  return new Response(response);
};
`;
  const updater = legacy ? update.replace('hxx344/xyz-io-lab', 'hxx344/trading-platform').replace("'/src/'", "'/tools/varlighter/'") : update;
  if (!updater.includes('if (import.meta.main &&')) throw Error('无法插入测试网络');
  return updater.replace('if (import.meta.main &&', () => mock + 'if (import.meta.main &&').trimEnd() + '\n';
}
const old = fixture(4), next = fixture(5);
// 只在临时安装包内调整固定旧引导摘要，生产安装器没有传入摘要或替换公钥的接口。
const r4 = 'bf9b40a692db29898fad3127e7f9afc057d1c0cb20afd494f96b7bef46b92ad8';
if (template.match(/^legacy=.*$/gm)?.join('\n') !== 'legacy=' + r4) throw Error('已发布的 r4 引导摘要不符');
const migration = template.replace('legacy=' + r4, 'legacy=' + sha(old));
writeFileSync(work + '/install.sh', installer(template, old));
writeFileSync(work + '/migrate.sh', installer(migration, next));
writeFileSync(work + '/old.ts', old);
writeFileSync(work + '/next.ts', next);
const config = { version: 1, entropy: {address: '0x'+'2'.repeat(40)}, lighter: {accountIndex: 123456} };
writeFileSync(work + '/keys.env', 'TP_DEX_KEYS=' + Buffer.from(JSON.stringify(config)).toString('base64url') + '\n');
JS
ref=0x1111111111111111111111111111111111111111
app=/opt/xyz-io-lab
state=/var/lib/xyz-io-lab
unit=/etc/systemd/system/xyz-io-lab
entry=$app/lab-update.ts
invoke_installer() {
  local status=0
  sudo bash "$work/migrate.sh" "$@" >"$work/result" 2>&1 || status=$?
  if grep -Eq '0x[0-9A-Fa-f]{40}|100\.101\.10\.' "$work/result"; then echo '迁移输出包含配置' >&2; exit 1; fi
  return "$status"
}
migrate() { invoke_installer --migrate; }
reject_install() {
  local reason=$1
  shift
  if invoke_installer "$@"; then echo "本应拒绝安装，预期原因为 $reason" >&2; exit 1; fi
  grep -qF -- "$reason" "$work/result" || { cat "$work/result" >&2; exit 1; }
}
reject_migration() {
  local reason=$1
  shift
  reject_install "$reason" --migrate "$@"
}
reject_migration '缺少原引导'
reject_migration '只能单独使用' --import
[[ ! -e $app/accounts.env && ! -e $app/lab-update.ts && ! -e /etc/systemd/system/xyz-io-lab.timer ]]
# 在一次性 runner 本机模拟专网网卡和指定设备，不访问真实账户或外部网络。
sudo ip link add tailscale0 type dummy
sudo ip addr add 100.101.10.200/32 dev tailscale0
sudo ip link set tailscale0 up
sudo ip addr add 100.101.10.201/32 dev lo
sudo bash "$work/install.sh" "$ref" --import --peer 100.101.10.201 || { sudo journalctl -u xyz-io-lab.service --no-pager; exit 1; }
systemctl is-active --quiet xyz-io-lab.timer
systemctl show xyz-io-lab.service --property=DynamicUser | grep -qx DynamicUser=yes
# 首装缺账户仍能与平台分离运行，再从平台补录地址。所有文件与 IPC 应答只用替身。
accounts=/opt/xyz-io-lab/accounts.env
capture=$app/capture.env
for config in "$accounts" "$capture"; do
  [[ $(sudo stat -c '%u:%h:%a' "$config") == 0:1:600 ]]
done
[[ $(sudo cat "$accounts") == "XYZ_REFERENCE=$ref" ]]
sudo grep -q '"status":"upgraded"' /var/lib/xyz-io-lab/latest.json
sudo grep -q '"accounts":null' /var/lib/xyz-io-lab/latest.json
capture_pid() { systemctl show xyz-io-lab-capture.service --property=MainPID --value; }
pid=$(capture_pid)
[[ $pid != 0 ]]
# 普通入口不得绕过迁移。既有引导、两份配置、服务和 PID 均保持不变。
installed() {
  local files=("$accounts" "$capture" "$unit.service" "$unit-capture.service" "$unit.timer")
  sudo stat -c '%i:%u:%a:%s:%y' "${files[@]}" "$app/node"
  sudo sha256sum "${files[@]}"
  systemctl show xyz-io-lab.timer --property=ActiveEnterTimestampMonotonic
}
before=$(installed)
reject_install '--migrate' "$ref"
reject_install '--migrate' "$ref" --import
sudo mv "$entry" "$work/removed-entry"
reject_install '已有服务单元但缺少原引导' "$ref" --import
[[ ! -e $entry ]]
sudo mv "$work/removed-entry" "$entry"
sudo cmp "$work/old.ts" "$entry"
[[ $(installed) == "$before" && $(capture_pid) == "$pid" ]]
# 未导入自有账户也可迁移。观察启动失败时回退旧引导，采集不受影响。
sudo touch "$app/test-fail-start"
reject_migration '已恢复原引导'
sudo rm "$app/test-fail-start"
sudo cmp "$work/old.ts" "$app/lab-update.ts"
[[ $(capture_pid) == "$pid" ]]
sudo grep -q '"version":4,' "$state/latest.json"
sudo install -m 600 "$work/keys.env" /etc/trading-platform-dex/keys.env
sudo install -d -m 700 /var/lib/trading-platform-dex /run/trading-platform-dex
sudo /opt/xyz-io-lab/node --input-type=module - "$work" "$ref" <<'XYZ_TEST'
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFileSync, writeFileSync, statSync, unlinkSync, openSync, closeSync } from 'node:fs';
import { promisify } from 'node:util';
const [work, ref] = process.argv.slice(2);
const file = '/opt/xyz-io-lab/accounts.env', initial = 'XYZ_REFERENCE=' + ref + '\n';
const io = '0x'+'2'.repeat(40), xyz = '0x'+'3'.repeat(40);
const read = () => readFileSync(file, 'utf8');
const run = async (...args) => {
  const {stdout, stderr} = await promisify(execFile)('/bin/bash', [work+'/install.sh', ref, '--import', ...args], { timeout: 12000 });
  assert.ok(![io, xyz, 'internal-detail'].some(v => (stdout+stderr).includes(v)));
};
const marker = '/var/lib/trading-platform-dex/live-keys.json';
writeFileSync(marker, '{}', { flag: 'wx' });
await run();
assert.equal(read(), initial);
unlinkSync(marker);
const keys = '/etc/trading-platform-dex/keys.env', saved = readFileSync(keys);
for (const bad of [{xyzWrong:{address:xyz}}, {rh:{accountIndex:-1}}, {xyz:{address:xyz, unrecognized:true}}]) {
  const raw = JSON.stringify({version:1, entropy:{address:io}, ...bad});
  writeFileSync(keys, 'TP_DEX_KEYS='+Buffer.from(raw).toString('base64url')+'\n');
  await run();
  assert.equal(read(), initial);
}
writeFileSync(keys, saved);
const importer = readFileSync(work+'/install.sh', 'utf8').split("<<'XYZ_LAB_IMPORT'\n")[1].split('\nXYZ_LAB_IMPORT\n')[0];
const full = openSync('/dev/full', 'w');
try {
  const failure = spawnSync(process.execPath, ['--input-type=module', '-'], {
    stdio:['pipe', full, 'pipe'], input:importer, encoding:'utf8', timeout:5000
  });
  assert.equal(failure.status, 1);
  assert.match(failure.stderr, /无法写入临时地址副本/);
} finally { closeSync(full); }
await run();
assert.equal(read(), initial+'XYZ_ACCOUNT='+io+'\nIO_ACCOUNT='+io+'\n');
writeFileSync(file, initial);

let calls = 0, reply;
const server = createServer((req, res) => {
  assert.equal(req.method, 'GET');
  assert.equal(req.url, '/dex/v1/accounts');
  calls++;
  res.end(JSON.stringify(reply));
});
server.listen('/run/trading-platform-dex/dex.sock');
await once(server, 'listening');
try {
  const accounts = { entropy:{address:io}, xyz:{address:xyz} };
  const invalid = [{accounts, problem:'internal-detail'}, {accounts:{}, problem:null},
    {accounts:{...accounts, xyz:null}, problem:null}, {accounts, problem:null, excess:'x'.repeat(16384)},
    {accounts:{entropy:accounts.entropy, xyzWrong:accounts.xyz}, problem:null}];
  for (reply of invalid) {
    await run();
    assert.equal(read(), initial);
  }
  reply = {accounts, problem:null};
  const capture = '/opt/xyz-io-lab/capture.env', base = readFileSync(capture, 'utf8');
  for (const line of ['XYZ_REFERENCE='+xyz, 'XYZ_PEER=100.101.10.202']) {
    writeFileSync(capture, base + line + '\n');
    await assert.rejects(run('--peer', '100.101.10.201'), /已有其他参考地址|已配置其他取回范围/);
    assert.equal(readFileSync(capture, 'utf8'), base + line + '\n');
  }
  writeFileSync(capture, base);
  await assert.rejects(run('--peer', '100.101.10.202'), /已配置其他取回范围/);
  assert.equal(read(), initial);
  assert.equal(calls, invalid.length);
  await run('--peer', '100.101.10.201');
  assert.equal(read(), initial+'XYZ_ACCOUNT='+xyz+'\nIO_ACCOUNT='+io+'\n');
  const info = statSync(file);
  assert.equal(info.uid, 0);
  assert.equal(info.mode & 0o777, 0o600);
  reply = {accounts:{entropy:{address:io}}, problem:null};
  await run();
  assert.equal(calls, invalid.length+1);
  assert.equal(statSync(file).ino, info.ino);
} finally { server.close(); }
XYZ_TEST
[[ $(capture_pid) == "$pid" ]]
sudo mv /etc/trading-platform-dex/keys.env /etc/trading-platform-dex/test-offline
sudo bash "$work/install.sh" "$ref" --import | grep -q '跳过重新安装'
sudo systemctl start xyz-io-lab.service
sudo grep -Eq '"accounts":\{"xyzAt":[0-9]+,"ioAt":[0-9]+' /var/lib/xyz-io-lab/latest.json
sudo grep -q '"status":"current"' /var/lib/xyz-io-lab/latest.json
systemctl is-active --quiet xyz-io-lab-capture.service
probe=(curl --noproxy '*' -sS --max-time 3 -H 'X-XYZ-Lab: 1' http://100.101.10.200:18743/v1/index)
"${probe[@]}" --interface 100.101.10.201 --retry 5 --retry-connrefused --retry-delay 1 -f | grep -q '"version":4,'
[[ $("${probe[@]}" -o /dev/null -w '%{http_code}') == 403 ]]
# 平台独立账户只需访问回环摘要，只有专网指定设备能提交数字和枚举。
local_view=(curl --noproxy '*' -sS --max-time 3 -H 'X-XYZ-Lab: 1' http://127.0.0.1:18744/v1/progress)
"${local_view[@]}" -f | grep -q '"iteration":null'
# 仅原机 root 写的固定文件可读。回环、错误设备、命名管道、链接和任意文件均不得返回。
sudo install -d -m 755 /run/xyz-io-timing
box=/run/xyz-io-timing/report.bin
timing=(curl --noproxy '*' -sS --max-time 3 -H 'X-XYZ-Lab: 1' http://100.101.10.200:18743/v1/timing)
[[ $("${timing[@]}" -o /dev/null -w '%{http_code}') == 403 ]]
missing_box() { [[ $("${timing[@]}" --interface 100.101.10.201 -o /dev/null -w '%{http_code}') == 404 ]]; }
missing_box
sudo mkfifo "$box"
missing_box
sudo rm "$box"
sudo ln -s /etc/hostname "$box"
missing_box
sudo rm "$box"
sudo install -m 644 /dev/null "$box"
printf 'XYZ-TIME-1\n%0200d' 1 | sudo tee "$box" >/dev/null
"${timing[@]}" --interface 100.101.10.201 -f >"$work/box"
cmp "$box" "$work/box"
sudo chmod 666 "$box"
missing_box
sudo chmod 644 "$box"
sudo truncate -s 131073 "$box"
missing_box
sudo rm "$box"
sudo rmdir /run/xyz-io-timing
read_generation() {
  generation=$(curl --noproxy '*' -fsS --max-time 3 -D - -o /dev/null -H 'X-XYZ-Lab: 1' --interface 100.101.10.201 \
    http://100.101.10.200:18743/v1/progress | awk 'tolower($1) == "x-xyz-generation:" {sub(/\r$/, "", $2);print $2}')
  [[ $generation =~ ^[0-9]+$ ]]
}
post_progress() {
  local revision=$1 published=$2
  shift 2
  curl --noproxy '*' -sS --max-time 3 -H 'X-XYZ-Lab: 1' -H 'Content-Type: application/json' "$@" \
    --data-binary '{"generation":'"$generation"',"task":1,"revision":'"$revision"',"published":'"$published"',"stage":"sync","round":null}' \
    http://100.101.10.200:18743/v1/result
}
read_generation
[[ $(post_progress 0 4 -o /dev/null -w '%{http_code}') == 403 ]]
post_progress 0 4 --interface 100.101.10.201 -f
"${local_view[@]}" -f | grep -q '"stage":"sync"'
[[ $("${local_view[@]}" -X POST -o /dev/null -w '%{http_code}') == 403 ]]
sudo systemctl restart xyz-io-lab-capture.service
"${local_view[@]}" --retry 5 --retry-connrefused --retry-delay 1 -f | grep -q '"revision":1'

# 识别原机失败时不得改变配置、引导或运行中的采集。测试数据全部是本次生成的地址。
pid=$(capture_pid)
sudo cp "$capture" "$work/capture"
sudo cp "$accounts" "$work/accounts"
sudo chmod 644 "$accounts"
reject_migration '权限异常'
sudo chmod 600 "$accounts"
sudo ln "$capture" "$app/extra-link"
reject_migration '权限异常'
sudo rm "$app/extra-link"
printf 'XYZ_REFERENCE=0x%040d\nXYZ_PEER=\n' 0 | sudo tee "$capture" >/dev/null
reject_migration '参考地址无效或不一致'
printf 'XYZ_REFERENCE=%s\nXYZ_PEER=127.0.0.1\n' "$ref" | sudo tee "$capture" >/dev/null
reject_migration '原取回范围异常'
sudo cp "$work/capture" "$capture"
printf 'XYZ_PEER=\n' | sudo tee -a "$capture" >/dev/null
reject_migration '原采集配置异常'
sudo cp "$work/capture" "$capture"
printf 'NODE_OPTIONS=--help\n' | sudo tee -a "$accounts" >/dev/null
reject_migration '原账户配置异常'
sudo cp "$work/accounts" "$accounts"
printf '\0' | sudo tee -a "$accounts" >/dev/null
reject_migration '原配置含无效字符'
sudo cp "$work/accounts" "$accounts"
sudo cmp "$work/old.ts" "$entry"
printf '\n' | sudo tee -a "$entry" >/dev/null
before=$(installed)
unknown=$(sudo sha256sum "$entry")
reject_install '原引导摘要不符' "$ref" --import
reject_migration '原引导摘要不符'
[[ $(installed) == "$before" && $(sudo sha256sum "$entry") == "$unknown" ]]
sudo cp "$work/old.ts" "$entry"
[[ $(capture_pid) == "$pid" ]]

# 停用、被覆盖或与 systemd 内存不一致的单元均不属于可直接迁移的安装。
sudo systemctl stop xyz-io-lab.timer
reject_migration '原服务加载状态不符'
[[ $(systemctl is-active xyz-io-lab.timer) == inactive ]]
sudo systemctl start xyz-io-lab.timer
sudo systemctl disable xyz-io-lab-capture.service
reject_migration '原服务加载状态不符'
[[ $(systemctl is-enabled xyz-io-lab-capture.service) == disabled ]]
sudo systemctl enable xyz-io-lab-capture.service
sudo cp -p "$unit.service" "$work/service"
for change in 's|^ExecStart=.*|ExecStart=/usr/bin/true|' 's|^ExecStart=|ExecStart=:|' 's|-n .lock|"-n .lock"|' '/^ExecStart=/a ExecStopPost=/usr/bin/true'; do
  sudo sed -i "$change" "$unit.service"
  reject_migration '原服务单元内容不符'
  sudo systemctl daemon-reload
  sudo cp -p "$work/service" "$unit.service"
  reject_migration '原服务加载状态不符，启动命令已变化'
done
sudo install -d -m 755 "$unit.service.d"
printf '[Service]\nTimeoutStartSec=241\n' | sudo tee "$unit.service.d/test.conf" >/dev/null
sudo systemctl daemon-reload
reject_migration '原服务加载状态不符'
sudo rm "$unit.service.d/test.conf"
sudo rmdir "$unit.service.d"
sudo systemctl daemon-reload
sudo cmp "$work/old.ts" "$entry"
[[ $(capture_pid) == "$pid" ]]

# 迁移只换更新器，观察、采集的工作目录与身份不变。签名无效时保留 r4，后续周期可自动恢复。
segment=$(sudo find "$state/segments" -type f -name '*.jsonl.gz' -print -quit)
[[ -n $segment ]]
preserved() {
  installed
  sudo sha256sum "$state/segments/progress-v1.json" "$segment"
}
before=$(preserved)
versions=$(sudo sha256sum "$state/versions.json")
sudo touch "$app/test-bad-signature"
migrate
grep -q '已切换至独立更新通道' "$work/result"
sudo cmp "$work/next.ts" "$entry"
sudo grep -q '"version":4,.*"status":"update-unavailable","ok":true' "$state/latest.json"
[[ $(sudo sha256sum "$state/versions.json") == "$versions" && $(capture_pid) == "$pid" && $(preserved) == "$before" ]]
sudo rm "$app/test-bad-signature"
unchanged() { sudo stat -c '%i:%s:%y' "$entry" "$state/latest.json" "$state/versions.json"; }
same=$(unchanged)
migrate
grep -q '跳过替换和服务启动' "$work/result"
[[ $(unchanged) == "$same" && $(capture_pid) == "$pid" ]]
sudo systemctl start xyz-io-lab.service
sudo grep -q '"version":5,.*"status":"upgraded","ok":true' "$state/latest.json"
sudo grep -Eq '"accounts":\{"xyzAt":[0-9]+,"ioAt":[0-9]+' "$state/latest.json"
sudo cat "$state/versions.json" | node --input-type=module -e '
  import {readFileSync} from "node:fs";
  import assert from "node:assert/strict";
  const state = JSON.parse(readFileSync(0));
  assert.equal(state.highest, 5);
  assert.equal(JSON.parse(state.active.release.body).version, 5);
  assert.equal(JSON.parse(state.previous.release.body).version, 4);'
# 旧采集自行检查版本、封口并交给 systemd 拉起新进程，安装器不强制重启。
for ((attempt=0; attempt<30; attempt++)); do
  if "${local_view[@]}" -f 2>/dev/null | grep -q '^{"schema":1,"version":5,'; then break; fi
  sleep 1
done
[[ $(capture_pid) != "$pid" && $(preserved) == "$before" ]]
"${probe[@]}" --interface 100.101.10.201 -f | grep -q '^{"version":5,'
"${local_view[@]}" -f | grep -q '"revision":1,.*"published":4,'
read_generation
post_progress 1 5 --interface 100.101.10.201 -f
[[ $(post_progress 2 4 --interface 100.101.10.201 -o /dev/null -w '%{http_code}') == 409 ]]
"${local_view[@]}" -f | grep -q '"revision":2,.*"published":5,'
# 仅在一次性 runner 以合成归零声明、公开地址、密文和替身行情验收同机读取。
sudo install -d -m 755 /run/xyz-io-timing
sudo install -m 644 "$work/box" "$box"
at=$(node -e 'console.log(Math.floor(require("node:fs").statSync(process.argv[1]).mtimeMs))' "$box")
match=$(node --input-type=module - "$box" "$at" <<'JS'
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {timingMatch} from './src/reference-observe.ts';
const at = Number(process.argv[3]);
console.log(timingMatch(createHash('sha256').update(readFileSync(process.argv[2])).digest('hex'), at,
  {times:[at-1000,at-500,at-1000,at-500],qty:100000000n,fee:4000000n,gross:0n}));
JS
)
curl --noproxy '*' -fsS --max-time 3 --interface 100.101.10.201 -H 'X-XYZ-Lab: 1' -H 'Content-Type: application/json' \
  --data-binary '{"generation":'"$generation"',"revision":2,"previous":0,"board":{"schema":1,"generation":1,"limit":12,"completed":0,"phase":"idle","focus":null,"rows":[],"trial":{"state":"flat","at":'"$at"'}}}' \
  http://100.101.10.200:18743/v1/research
synthetic=$(printf '4%.0s' {1..40})
printf 'XYZ_REFERENCE=%s\nXYZ_ACCOUNT=0x%s\nIO_ACCOUNT=0x%s\n' "$ref" "$synthetic" "$synthetic" | sudo tee "$accounts" >/dev/null
sudo systemctl start xyz-io-lab.service
fills=(curl --noproxy '*' -sS --max-time 3 -H 'X-XYZ-Lab: 1' -H "X-XYZ-Match: $match" http://100.101.10.200:18743/v1/timing/fills)
[[ $("${fills[@]}" -o /dev/null -w '%{http_code}') == 403 ]]
"${fills[@]}" --interface 100.101.10.201 -f | node -e '
  const body = require("fs").readFileSync(0,"utf8"), reply = JSON.parse(body);
  if (reply.state !== "available" || reply.rows.length !== 4 || /private|oid|tid|0x|accounts/.test(body)) process.exit(1);'
sudo cp "$work/accounts" "$accounts"
sudo rm "$box"
sudo rmdir /run/xyz-io-timing
systemctl is-active --quiet xyz-io-lab.timer
sudo systemctl stop xyz-io-lab-capture.service
# 已迁移也必须先核对服务状态，不能误报成功或重启用户停掉的采集。
reject_migration '原服务加载状态不符'
[[ $(systemctl is-active xyz-io-lab-capture.service) == inactive ]]
sudo cmp "$work/next.ts" "$entry"
sudo find /var/lib/xyz-io-lab/segments -name '*.jsonl.gz' -exec gzip -cd {} \; | grep '"kind":"connect"'
sudo systemctl disable xyz-io-lab-capture.service
sudo systemctl disable --now xyz-io-lab.timer
