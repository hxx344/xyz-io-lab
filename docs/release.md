## 独立原型 r5

XYZ–IO 的源码、测试、安装验收、签名通道和发行包已迁至独立仓库。保留 r4 的采集、回放和展示协议，不改变交易账户或执行权限。

- 旧机先核对附件 `install.sh` 的 SHA-256，再执行 `sudo bash install.sh --migrate`。已有账户副本、专网取回范围和分片保留。旧通道仍提供 r4。
- 首装执行 `sudo bash install.sh <参考公开地址> [--peer <本机TailscaleIPv4>]`。
- 本机 `npm run status` 可分别核实签名发布号与服务器运行号。发布完成并不表示原机已迁移。

[安装和验证](https://github.com/hxx344/xyz-io-lab#readme) · [迁移与回退](https://github.com/hxx344/xyz-io-lab/blob/main/docs/migration.md)
