#!/usr/bin/env bash
# 仅限独立 GitHub 临时主机。运行被替换为合成交易所的临时制品，两个服务都禁止外网。
set -euo pipefail
[[ ${GITHUB_ACTIONS:-} == true && ${RUNNER_ENVIRONMENT:-} == github-hosted ]]
[[ ! -e /opt/xyz-io-lab && ! -e /var/lib/trading-platform-dex && ! -e /var/lib/xyz-io-live-one ]]
! getent passwd trading-platform-dex >/dev/null
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
sudo useradd --system --no-create-home trading-platform-dex
sudo install -d -m 755 /opt/xyz-io-lab
sudo install -m 755 "$(command -v node)" /opt/xyz-io-lab/node
sudo install -d -o trading-platform-dex -m 700 /var/lib/trading-platform-dex
cat <<'EOF' | sudo tee /etc/systemd/system/trading-platform-dex.service >/dev/null
[Service]
User=trading-platform-dex
ExecStart=/usr/bin/sleep 300
EOF
sudo systemctl daemon-reload
node --input-type=module - "$work" <<'JS'
import { readFileSync,writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { addressOf } from './live/sign.ts';
import { livePackage } from './tools/live-package.ts';
import { receiver } from './live/receipt.ts';
const work=process.argv[2], source=path=>readFileSync(path,'utf8');
const key='0x'+randomBytes(32).toString('hex'), user='0x'+'1'.repeat(40), agent=addressOf(key);
const write=(p,s)=>writeFileSync(work+'/'+p,s,{mode:0o600});
write('accounts.env','XYZ_REFERENCE=0x'+'2'.repeat(40)+'\nXYZ_ACCOUNT='+user+'\nIO_ACCOUNT='+user+'\n');
write('test.json', JSON.stringify({version:1,entropy:{address:user,privateKey:key}}));
write('seed',key+'\n');
function replace(s,old,v) { if(s.split(old).length!==2)throw Error('missing fixture point');return s.replace(old,()=>v) }
const mock=replace(source('test/helpers/live-sim.ts').replaceAll('../../live/','./'), 'const agent = addressOf(key).toLowerCase();', "const agent = '"+agent+"';");
const build=livePackage(p=>{
  let s=source(p);
  if (p==='deploy/live-one.sh') {
    s=replace(s,'# EMBED_LIVE_SOURCES', 'cat >"$work/sim.ts" <<\'CI_SIM\'\n'+mock+'CI_SIM\n# EMBED_LIVE_SOURCES');
  }
  if (p==='live/broker.ts') {
    s=replace(s,"'Type=exec', 'DynamicUser=yes'", "'Type=exec', 'PrivateNetwork=yes', 'DynamicUser=yes'");
  }
  if (p==='live/worker.ts') {
    s=replace(s,"import { client, connect } from './network.ts';", "import { simulator } from './sim.ts';\nimport {readFileSync,accessSync,constants} from 'node:fs';");
    s=replace(s,'  const trace = new Trace();', `
      for (const file of ['/opt/xyz-io-lab/accounts.env','/var/lib/trading-platform-dex/live-keys.json']) {
        let readable = true;
        try { accessSync(file,constants.R_OK); } catch { readable = false; }
        if (readable) throw Error('file isolation');
      }
      for(const f of ['cmdline','environ']){
        if(readFileSync('/proc/self/'+f,'utf8').includes(key.slice(2))) throw Error('key leaked');
      }
      const sim=simulator({after:()=>{}});
      const a=sim.args();
      const trace=a.trace;
      if(process.getuid()===0 || process.getuid()===Number(process.env.DEX_UID)) throw Error('uid');
      if((await import('node:fs')).existsSync('/run/xyz-revoke-test')) {
        writeFileSync('ready','1');
        await new Promise(r=>setTimeout(r,1400));
      }
    `.replace("  for (const file", "  const {writeFileSync}=await import('node:fs'); for (const file"));
    s=replace(s,'const http = client(trace);', 'const http={...a.transport,close:()=>{}};');
    s=replace(s,'const socket = connect(user, trace);', 'const socket={feed:a.transport.feed,close:()=>{}};');
  }
  return s;
});
if(!build.script.includes('PrivateNetwork=yes')||build.script.includes(key))throw Error('CI fixture');
write('test.sh',build.script);
write('receiver', receiver(build.hash).address);
JS
sudo install -m 600 "$work/accounts.env" /opt/xyz-io-lab/accounts.env
cred=/var/lib/trading-platform-dex/live-keys.json
sudo install -m 600 -o trading-platform-dex "$work/test.json" "$cred"
state=/var/lib/xyz-io-live-one
invoke() { sudo bash "$work/test.sh" --nvda-one "$(cat "$work/receiver")" >"$work/out" 2>&1; }
blocked() {
  if invoke; then echo 'expected refusal'; exit 1; fi
  if ! grep -Fq "$1" "$work/out"; then
    grep -Eo '"(status|reason)":"[A-Z_]+"' "$work/out" || true
    echo "expected $1"; exit 1
  fi
  [[ ! -e $state/claimed ]] && sudo test ! -f "$state/claimed"
}
sudo systemctl start trading-platform-dex.service
blocked '旧 DEX 签名服务未停用'
sudo systemctl stop trading-platform-dex.service
sudo chmod 644 "$cred"
blocked IMPORT_KEYS
sudo chmod 600 "$cred"
sudo touch /run/xyz-revoke-test
invoke & pid=$!
for _ in {1..140}; do sudo test -e "$state/ready" && break; sleep 0.05; done
sudo test -e "$state/ready"
sudo touch "$cred"
if wait "$pid"; then echo 'revocation bypass'; exit 1; fi
grep -q SOURCE_REVOKED "$work/out"
sudo test ! -f "$state/claimed"
sudo rm /run/xyz-revoke-test
invoke || { grep -Eo '"(status|reason)":"[A-Z_]+"' "$work/out" || true; exit 1; }
node --input-type=module - "$work/out" <<'JS'
import {readFileSync} from 'node:fs';
const r=JSON.parse(readFileSync(process.argv[2],'utf8'));
if (!/^[0-9a-f]{64}$/.test(r.receipt)||r.status!=='FLAT'||r.fillCount!==4||r.ms.batches.length!==2||r.ms.batches[0].xyzFirstFill===null)throw Error('end-to-end');
JS
! grep -qE '0x[0-9a-f]{32}' "$work/out"
sudo test -f "$state/claimed"
sudo test -f "$state/intent.json"
[[ $(sudo stat -c '%a' "$state/claimed") == 600 ]]
box=$(sha256sum /run/xyz-io-timing/report.bin)
saved=$(sudo sha256sum "$state/intent.json" "$state/claimed" "$state/result.json")
invoke
grep -q '"status":"LOCKED"' "$work/out"
[[ $(sha256sum /run/xyz-io-timing/report.bin) == "$box" ]]
[[ $(sudo sha256sum "$state/intent.json" "$state/claimed" "$state/result.json") == "$saved" ]]
sudo journalctl -u xyz-io-live-one.service -u xyz-io-once-guard.service --no-pager >"$work/log"
if sudo grep -r -Fq -f "$work/seed" "$state/" "$work/out" "$work/log"; then echo 'test credential leaked'; exit 1; fi
[[ $(systemctl is-active trading-platform-dex.service) == inactive ]]
echo 'Synthetic systemd one-shot, private IPC, revocation, receipt and restart checks passed'
