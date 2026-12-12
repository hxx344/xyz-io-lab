#!/usr/bin/env bash
# 仅限独立 GitHub 临时主机。不同测试使用各自的单元、账本、导入标志和回传目录，两个进程都禁止外网。
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
[[ ! -e /opt/xyz-io-lab && ! -e /var/lib/trading-platform-dex && ! -e /etc/systemd/system/trading-platform-dex.service ]]
for suffix in '' -bad -pre -main -rev -corrupt; do
  for base in /var/lib/xyz-io-live-one /var/lib/xyz-io-once-guard /run/xyz-io-timing; do
    [[ ! -e $base$suffix && ! -L $base$suffix ]]
  done
done
if getent passwd trading-platform-dex >/dev/null; then
  echo 'unexpected old service identity'; exit 1
else
  [[ $? == 2 ]] || { echo 'getent failed'; exit 1; }
fi
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
sudo useradd --system --no-create-home trading-platform-dex
# 部分托管镜像让 runner 拥有 /opt。此时在 /var/lib 下复现管理员拥有的父目录，不能放宽生产路径校验。
app=/opt/xyz-io-lab
stat -c 'fixture parent %n uid=%u mode=%a' / /opt /run /var/lib
if [[ $(stat -c %u /opt) != 0 ]] || (( (8#$(stat -c %a /opt) & 8#022) != 0 )); then
  [[ ! -e /var/lib/xyz-test-opt && ! -L /var/lib/xyz-test-opt ]]
  sudo install -d -m 755 /var/lib/xyz-test-opt
  app=/var/lib/xyz-test-opt/xyz-io-lab
fi
sudo install -d -m 755 "$app"
sudo install -m 755 "$(command -v node)" "$app/node"
sudo "$app/node" -v
sudo install -d -o trading-platform-dex -m 700 /var/lib/trading-platform-dex
cat <<'EOF' | sudo tee /etc/systemd/system/trading-platform-dex.service >/dev/null
[Service]
User=trading-platform-dex
ExecStart=/usr/bin/sleep 300
EOF
sudo systemctl daemon-reload
node --input-type=module - "$work" "$(id -u trading-platform-dex)" "$app" <<'JS'
import { readFileSync,writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { addressOf } from './live/sign.ts';
import { livePackage } from './tools/live-package.ts';
import { receiver } from './live/receipt.ts';
const work=process.argv[2], dexUid=Number(process.argv[3]), source=path=>readFileSync(path,'utf8');
if (!Number.isSafeInteger(dexUid) || dexUid<=0) throw Error('synthetic uid');
const app=process.argv[4];
if (!['/opt/xyz-io-lab','/var/lib/xyz-test-opt/xyz-io-lab'].includes(app)) throw Error('fixture path');
const random=()=> '0x'+randomBytes(32).toString('hex');
const key=random(), master=random(), user=addressOf(master).toLowerCase(), agent=addressOf(key).toLowerCase();
const write=(p,s)=>writeFileSync(work+'/'+p,s,{mode:0o600});
write('accounts.env','XYZ_REFERENCE=0x'+'2'.repeat(40)+'\nXYZ_ACCOUNT='+user+'\nIO_ACCOUNT='+user+'\n');
write('test.json',JSON.stringify({version:1,entropy:{address:user,privateKey:key}}));
write('main.json',JSON.stringify({version:1,entropy:{address:user,privateKey:master}}));
write('seed',key+'\n'+master+'\n');
function replace(s,old,v) { if(s.split(old).length!==2)throw Error('missing fixture point');return s.replace(old,()=>v) }
let mock=replace(source('test/helpers/live-sim.ts').replaceAll('../../live/','./'),
  'const agent = addressOf(key).toLowerCase();', "const agent = '"+agent+"';");
mock=replace(mock,"const user = '0x' + '1'.repeat(40);","const user = '"+user+"';");
for (const name of ['success','bad','pre','main','rev','corrupt','tamper']) {
  const suffix=name==='success'||name==='tamper'?'':'-'+name;
  const build=livePackage(p=>{
    let s=source(p);
    if (p==='deploy/live-one.sh') {
      s=replace(s,'# EMBED_LIVE_SOURCES', 'cat >"$work/sim.ts" <<\'NVDA_ONE_SOURCE\'\n'+mock+'NVDA_ONE_SOURCE\n# EMBED_LIVE_SOURCES');
      if (name==='tamper') s=replace(s,'# EMBED_LIVE_SOURCES','# EMBED_LIVE_SOURCES\nprintf "x" >>"$work/worker.ts"');
    }
    if (p==='live/broker.ts') {
      s=replace(s,"'Type=exec', 'DynamicUser=yes'", "'Type=exec', 'PrivateNetwork=yes', 'DynamicUser=yes'");
      // 仅临时机可额外报告固定阶段码，不记录异常原文、进程管道或文件内容。
      s=replace(s,"'OLD_SIGNER_PRESENT','API_WALLET_REQUIRED']", "'OLD_SIGNER_PRESENT','API_WALLET_REQUIRED','IMPORT_GUARD','WORKER_FAILED','WORKER_PROTOCOL','HOST_ONLY']");
    }
    if (p==='live/worker.ts') {
      s=replace(s,"import { client, connect } from './network.ts';", "import { simulator } from './sim.ts';\nimport {readFileSync,accessSync,constants,writeFileSync,appendFileSync,existsSync} from 'node:fs';");
      s=replace(s,'  const trace = new Trace();', `
        if(process.getuid()===0 || process.getuid()===${dexUid}) throw Error('uid');
        appendFileSync('starts','1');
        for (const file of ['/opt/xyz-io-lab/accounts.env','/var/lib/trading-platform-dex/live-keys.json','/var/lib/xyz-io-once-guard']) {
          let readable = true;
          try { accessSync(file,constants.R_OK); } catch { readable = false; }
          if (readable) throw Error('file isolation');
        }
        const sim=simulator({after:()=>{}});
        ${name==='pre'?'sim.state.open=true;':''}
        ${name==='success'?"sim.state.settings={xyz:{type:'cross',value:2},io:{type:'isolated',value:3}};":''}
        const a=sim.args();
        const trace=a.trace;
      `);
      s=replace(s,'// KEY_READY',`
        for(const f of ['cmdline','environ']){
          if(readFileSync('/proc/self/'+f,'utf8').includes(key.slice(2))) throw Error('key leaked');
        }
        writeFileSync('key-ready','1');
      `+(name==='rev'?`
        for(let i=0;i<600 && !existsSync('/run/xyz-resume-test');i++) await new Promise(r=>setTimeout(r,10));
        if(!existsSync('/run/xyz-resume-test')) throw Error('sync failed');
      `:''));
      s=replace(s,'const http = client(trace);', 'const http={...a.transport,close:()=>{}};');
      s=replace(s,'const socket = connect(user, trace);', 'const socket={feed:a.transport.feed,close:()=>{}};');
    }
    for (const id of ['xyz-io-live-one','xyz-io-once-guard','xyz-io-timing']) s=s.replaceAll(id,id+suffix);
    return s.replaceAll('/opt/xyz-io-lab',app);
  });
  if(!build.script.includes('PrivateNetwork=yes')||build.script.includes(key)||build.script.includes(master))throw Error('CI fixture');
  write(name+'.sh',build.script);
  if (name==='success') {
    write('receiver',receiver(build.hash).address);
    write('other',receiver(build.hash).address);
  }
}
JS
account=$app/accounts.env
cred=/var/lib/trading-platform-dex/live-keys.json
state=/var/lib/xyz-io-live-one
guard=/var/lib/xyz-io-once-guard
box=/run/xyz-io-timing/report.bin
sudo install -m 600 "$work/accounts.env" "$account"
sudo stat -c 'fixture account uid=%u mode=%a links=%h bytes=%s' "$account"
install_key() { sudo install -m 600 -o trading-platform-dex "$work/$1.json" "$cred"; }
install_key test
invoke() { sudo bash "$work/$1.sh" --nvda-one-1x "$(cat "$work/${2:-receiver}")" >"$work/out" 2>&1; }
expect() {
  if grep -F -- "$1" "$work/out" >/dev/null; then return; else
    [[ $? == 1 ]] || { echo 'grep failed'; exit 1; }
  fi
  echo "expected $1 at check ${BASH_LINENO[1]:-0}"
  grep -oE '"(status|reason)":"[A-Z_]{2,48}"' "$work/out" | head -n 2 || :
  local case_suffix="-$case_name"
  if [[ $case_name == success || $case_name == tamper ]]; then case_suffix=''; fi
  for step in starts key-ready claimed; do
    if sudo test -e "$state$case_suffix/$step"; then echo "reached $step"; fi
  done
  sudo journalctl -u "xyz-io-live-one$case_suffix.service" --no-pager -o cat |
    grep -oE '(code=[a-z]+, status=[0-9]+(/[A-Z_]+)?|Failed at step [A-Z_]+|[Ss]tarted |[Ff]inished )' | tail -n 5 || :
  exit 1
}
absent() {
  if "$@" >/dev/null; then echo 'sensitive value in test output'; exit 1; else
    [[ $? == 1 ]] || { echo 'grep failed'; exit 1; }
  fi
}
case_name=success
blocked() {
  local case_name=$1
  if invoke "$1"; then echo 'expected refusal'; exit 1; fi
  expect "$2"
  absent grep -F -f "$work/seed" "$work/out"
}
# 旧参数不包含修改杠杆的授权，必须在启动服务和导入前拒绝。
if sudo bash "$work/success.sh" --nvda-one "$(cat "$work/receiver")" >"$work/out" 2>&1; then
  echo 'legacy flag accepted'; exit 1
fi
expect '仅支持原机 root 明确授权'
sudo test ! -e "$guard"
sudo test ! -e "$state"
blocked tamper '程序文件校验失败'
sudo test ! -e "$guard/imported"
sudo systemctl start trading-platform-dex.service
blocked bad OLD_SERVICE_ACTIVE
sudo systemctl stop trading-platform-dex.service
sudo chmod 644 "$cred"
blocked bad IMPORT_KEYS
sudo chmod 600 "$cred"
sudo chown root "$cred"
blocked bad IMPORT_KEYS
sudo test ! -e "$guard-bad/imported"
sudo test ! -e "$state-bad/claimed"

# 公开账户预检失败不得打开私钥，连文件都不存在时也应显示原来的公开预检原因。
sudo mv "$cred" "$cred.unavailable"
blocked pre NOT_FLAT
sudo test ! -e "$guard-pre/imported"
sudo test ! -e "$state-pre/key-ready"
sudo test ! -e "$state-pre/one-x.json"

# 所有权和格式检查通过后，损坏的内容和主密钥也消耗本次导入。再换正确文件仍须锁止。
printf 'invalid' | sudo tee "$cred" >/dev/null
sudo chmod 600 "$cred"
sudo chown trading-platform-dex "$cred"
blocked corrupt IMPORT_KEYS
sudo test -f "$guard-corrupt/imported"
install_key test
blocked corrupt IMPORT_STATE_UNVERIFIED
sudo test ! -e "$state-corrupt/key-ready"
install_key main
blocked main API_WALLET_REQUIRED
sudo test -f "$guard-main/imported"
sudo test ! -e "$state-main/key-ready"
sudo test ! -e "$state-main/claimed"
install_key test
blocked main IMPORT_STATE_UNVERIFIED
[[ $(sudo stat -c %s "$state-main/starts") == 1 ]]

# 在已经发放密钥、首次写入之前撤销原文件。放行后必须收到 DENY，不能触发交易。
invoke rev & pid=$!
for _ in {1..140}; do sudo test -e "$state-rev/key-ready" && break; sleep 0.05; done
sudo test -f "$state-rev/key-ready"
sudo test -f "$guard-rev/imported"
sudo touch "$cred"
sudo touch /run/xyz-resume-test
if wait "$pid"; then echo 'revocation bypass'; exit 1; fi
case_name=rev expect SOURCE_REVOKED
sudo test ! -e "$state-rev/claimed"
sudo test ! -e "$state-rev/one-x.json"
blocked rev IMPORT_STATE_UNVERIFIED
[[ $(sudo stat -c %s "$state-rev/starts") == 1 ]]

invoke success || { expect '"status":"FLAT"'; echo 'synthetic one-shot failed'; exit 1; }
sudo "$app/node" --input-type=module - "$work/out" "$state" <<'JS'
import {readFileSync} from 'node:fs';
const r=JSON.parse(readFileSync(process.argv[2],'utf8'));
const state=name=>readFileSync(process.argv[3]+'/'+name,'utf8');
const setup=JSON.parse(state('one-x.json'));
if (!/^[0-9a-f]{64}$/.test(r.receipt)||r.status!=='FLAT'||r.fillCount!==4||
    r.ms.batches.length!==2||r.ms.batches[0].type!=='entry'||r.ms.batches[1].type!=='reduceOnly'||
    r.ms.batches[0].xyzFirstFill===null)throw Error('end-to-end');
if (r.ms.leverage.length!==2||setup.verified!==true||setup.actions.length!==2||
    setup.identity!==state('claimed'))throw Error('leverage journal');
for (const [dex,mode,asset,prior] of [['xyz','cross',130001,2],['io','isolated',120001,3]]) {
  const timing=r.ms.leverage.find(v=>v.dex===dex);
  const action=setup.actions.find(v=>v.dex===dex);
  if (timing?.mode!==mode||timing.confirmed1x!==true||timing.submitted!==true||
      timing.skipped!==false||timing.rejected!==false)throw Error('leverage report');
  if (action?.mode!==mode||action.asset!==asset||action.prior!==prior||
      action.status!=='verified'||action.readback!==1)throw Error('leverage verification');
}
JS
absent grep -E '0x[0-9a-f]{32}' "$work/out"
sudo cmp -s "$work/out" "$guard/outcome"
[[ $(sudo stat -c '%u:%a' "$guard") == 0:700 && $(sudo stat -c '%u:%a:%h' "$guard/imported") == 0:600:1 ]]
[[ $(sudo stat -c '%a' "$state/claimed") == 600 && $(sudo stat -c '%a:%h' "$state/one-x.json") == 600:1 ]]
snapshot() { sudo sha256sum "$state/one-x.json" "$state/intent.json" "$state/claimed" "$state/result.json" "$state/starts" "$guard/outcome" "$guard/verified" "$box"; }
saved=$(snapshot)
sudo mv "$cred" "$cred.saved"
sudo mv "$account" "$account.saved"
invoke success other
expect '"status":"LOCKED"'
expect '"previousStatus":"FLAT"'
[[ $(snapshot) == "$saved" ]]
# 导入标记损坏后仍保持锁止。不能把受损的证据视为已成功归零。
printf 'broken' | sudo tee "$guard/imported" >/dev/null
blocked success IMPORT_STATE_UNVERIFIED
[[ $(snapshot) == "$saved" ]]
sudo journalctl -u 'xyz-io-live-one*.service' -u 'xyz-io-once-guard*.service' --no-pager >"$work/log"
for suffix in '' -bad -pre -main -rev -corrupt; do
  absent sudo grep -arF -f "$work/seed" "$state$suffix/" "$guard$suffix/" "$work/out" "$work/log"
done
[[ $(systemctl is-active trading-platform-dex.service) == inactive ]]
echo 'Synthetic systemd one-shot, private IPC, revocation, receipt and restart checks passed'
