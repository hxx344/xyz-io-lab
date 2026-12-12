// 指定专网设备的地址仅保存在客户端。服务端不接收本机配置、平台令牌和签名密钥。
import { lstatSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { tailAddress } from '../src/reference-capture.ts';

export function labHost(argument?: string, config = join(homedir(), '.config', 'xyz-io-lab', 'server.txt')) {
  let host = argument;
  if (host === undefined) {
    const stat = lstatSync(config, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.nlink !== 1 || stat.size > 32) throw Error('请配置独立原型的 server.txt');
    host = readFileSync(config, 'utf8').trim();
  }
  if (!tailAddress(host)) throw Error('仅接受单个 Tailscale IPv4');
  return host;
}
