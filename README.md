# XYZ–IO Lab

一个独立的行情录制和策略研究程序。服务器直连 Hyperliquid，持续记录 XYZ 和 IO 两腿盘口、公开委托及成交。本机增量取回已封口的分片，按服务器实际接收时间做回放。没有交易接口，不要求安装交易平台。

| 入口 | 用途 |
| --- | --- |
| [src/](src/) | 签名分发的九个运行文件。包括 WebSocket、分片、持仓变化分析和模拟回放 |
| [tools/](tools/) | 版本检查、同步、归档、七标的离线回放、试验轮次与发布 |
| [deploy/](deploy/) | Linux 安装模板和隔离的 systemd 验收 |
| [迁移与恢复](docs/migration.md) | 原机从 r4 切换到独立仓库的范围、验证与回退 |

## 安装和升级

使用 [正式发布](https://github.com/hxx344/xyz-io-lab/releases) 的 `install.sh`，核对发布方给出的 SHA-256。仓库里的安装模板需要先嵌入更新器。安装环境为带 systemd 的 Linux x64 或 arm64，安装器会检测 Node 24.15+ 的 24.x 版本，缺失时安装独立运行时。

已安装旧仓引导的服务器只需迁移一次。用新安装脚本执行以下命令，不需要重复提供地址。

```sh
sudo bash install.sh --migrate
```

新机器在下方命令中替换参考公开地址。只有指定本机 Tailscale IPv4 时才开启受限的分片取回与展示入口。

```sh
sudo bash install.sh <参考公开地址> --peer <本机的TailscaleIPv4>
```

首次安装或补录时可显式加 `--import` 一次性导入同机已配置的两个公开地址。已有副本不会被覆盖。运行期不连接平台账户服务。定时任务约每 5 分钟核验签名版本，采集服务独立常驻。服务器保留当前与上一版，采集异常可回退到曾封口有效样本的版本。

## 本机研究

本机使用相同的 Node 24.x 版本。将指定服务器的单个 Tailscale IPv4 放入 `~/.config/xyz-io-lab/server.txt`。也可以显式传入地址。运行工具只用 Node 内置库，单独使用无需安装开发依赖。

```sh
npm run status
npm run sync
node tools/lab-window.ts <同步返回的storage> --all <起始毫秒> <结束毫秒>
```

- `status` 分别查询已验签版本和服务器实际运行版，不上传结果。版本不同时以运行版标记样本。
- `sync` 校验并增量传输。源文件按分钟或 3 MiB 原文封口，服务器保留 48 小时或 256 MiB 压缩量中先达到的上限。本机缓存和归档在 `~/.cache/xyz-io-lab/`。缺片、同步中或版本切换时不推进收益验证。
- 回放窗口左闭右开，每次最多一天。禁止把历史快照、迟到的只减仓状态或本机时钟倒填到实时信号。固定展示基准按每笔 300 USD、每腿滑点 3 bp、费率 0.864 bp 计算，缺口和无入场保持未知。
- 只有当前研究负责人运行 `npm run report`。该命令核对签名、同步新数据、回放并把枚举与统计摘要回传原型。不要与自动研究进程同时运行。可选的展示程序只读 `127.0.0.1:18744/v1/progress`，原型可脱离展示程序运行。
- `node tools/lab-rounds.ts status` 仅读取已初始化的本机轮次记录。轮次独立于展示历史和收益游标。

## 开发与发布

```sh
npm ci --ignore-scripts
npm run check
npm test
npm run build
```

`dist/install.sh` 包含已嵌入的更新器，`dist/hashes.json` 给出九个运行文件的摘要。CI 在独立的 Ubuntu runner 上用替身数据验证安装、公开地址补录、迁移和回退。

推送 main 并等待该提交的 CI 通过后，在持有原型专用签名密钥的发布机运行 `npm run release -- <递增整数>`。首次为 5。发布工具校验远端和 CI，从 Git 对象重新构建，原子推送签名通道与 rN 标签。标签工作流复核源文件、签名和安装脚本，随后发布附件。私钥仅留在发布机，不放进 GitHub 或安装包。已运行服务器按周期自动检查通道，页面展示与独立版本发布互不阻塞。
