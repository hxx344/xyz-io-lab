# `r22` 实盘执行器自动升级（方案 A）与受控安全平仓开关 R3 独立审查记录

R3。对照[自动升级与受控安全平仓设计说明](../ladder-autoupdate.md)对独立分支 `feat/r22-ladder-autoupdate-flatten` 全部提交（`1d308e0..6010951`，含基线实现 `650f96a`、首轮修复 `f9fe800` 与二轮修复 `6010951`）执行三轮独立只读 R3 审查，最终裁定 **PASS（`0 P0 / 0 P1 / 0 P2`）**。

- **改动范围与冻结边界**：
  1. **同源 Ed25519 双清单自动升级通道（`tools/{ladder-update,ladder-package,lab-build,lab-publish,lab-dist}.ts`）**：沿用 `codex/xyz-io-stable` 的 `channel.json` 与本地 Ed25519 私钥，单份签名 `body`（实测 `2,605 B <= 4,096 B`，整包 `2,847 B <= 8,192 B`）同步签发采集端 9 文件（`hashes`）与实盘执行器 19 文件（`ladder.hashes`），强制共享 6 个 `src/reference-*.ts` 摘要一致与严格单调版本防降级（`version >= 22`）；`tools/lab-update.ts`、`deploy/install-xyz-lab.sh`、`18744/v1/progress` 保持零改动，`18745/v1/ladder` 保持既有白名单与 `publicExecution()` 100% 兼容。
  2. **独立自动更新单元与方案 A 带仓无损切换（`tools/ladder-update.ts`、`deploy/ladder.sh`、`ladder/{run,engine,store}.ts`）**：新增 `/opt/xyz-io-ladder-updater/ladder-update.ts` 与 `xyz-io-ladder-update.{service,timer}`（每 5 分钟检查，`/etc/systemd/system` 只读，下载 19 文件后在 `DynamicUser=yes + PrivateNetwork=yes` 沙箱运行 `--self-test`）；手动 `--upgrade-v2`（保留 `r11/r17/r18/r19/r20/r21` 六基线哈希）与自动更新器共用 `switchLadder()` 状态机：严格前置核验 `state.json`、`stop === null`、空 WAL、无未知/失衡单、`18745/v1/ladder` 新鲜链上持仓一致、非 `flatten+持仓` 与非整点资费结算窗 -> 仅对 `r17+` 写 `$app/.upgrading`（永不覆盖/删除管理员 `/etc/xyz-io-ladder/paused`）-> 锁定 10 字段基线并停服加锁复核零漂移 -> 备份旧版并原子切换 -> 新版在只读冻结态（零下单、零写盘 `state.json`）复核 10 字段基线与账本指纹不变后仅删 `.upgrading` 恢复；任一步失败立即自动回滚旧版并保留停新。
  3. **管理员受控安全平仓开关 `/etc/xyz-io-ladder/flatten`（`ladder/{run,engine,strategy}.ts`、`deploy/ladder.sh`）**：存在该文件时永久禁开新仓，以最高优先级（仅次于 `upgrading` 冻结与单腿失衡追平）对已核实平衡对冲持仓以双腿 `reduceOnly: true` IOC（`20 bp` 紧急限价、`orderBuyFirst`、残层 `<$10` 向下合并防 `minTradeNtlRejected`）按 LIFO 逐层安全平净并走完真实核账归零，归零后保持停新（不自动删除 `flatten`，由 `ProtectSystem=strict` 物理保证），遇到 `uncertain`/`partial`/未知单/行情过期严格阻断不盲目下单。

- **三轮独立只读 R3 审查闭环记录**：
  - **首轮高深度 R3 审查（针对 `1d308e0..650f96a`，`4 P0 / 5 P1 / 2 P2`）**：
    - `P0-1`：`POST /exchange` 在途期间 `.upgrading` 到达会跳过 `save()` / 正常 `reconcile()` / 同批 `actRescueOnce()` -> 在 `f9fe800` 引入 `inFlightSettlement` 区分启动/空闲只读冻结态与在途发单收敛，且 `ladder/run.ts` 改为直读 `checkUpgrading()` 消除 250ms 滞后；
    - `P0-2`：`swapInCandidate()` 已换目录后 `install`/`daemon-reload` 失败未走 `rollback()` -> 在 `f9fe800` 区分 `swapped: boolean`，切入后任何失败一律走 `rollback()`；
    - `P0-3`：缺少 `SIGTERM`/`SIGINT`/`SIGHUP` 分阶段恢复、`TimeoutStartSec=240` 偏短、悬空 `.upgrading` 可触发 `unchanged` 短路 -> 在 `f9fe800` 增加信号分阶段清理/回滚、墙钟限时 `waitReport`、`TimeoutStartSec=360`，并在 `servicePrecheck()` 与 `updateCycle()` 拒绝悬空 `.upgrading`；
    - `P0-4`：`deploy/test-ladder.sh` `userFunding` mock 硬编码 `szi: "-0.27"` 与 `time: h + 100` 在整点后 10 秒触发 `FUNDING_CONFLICT`/`FUNDING_ROW` -> 在 `f9fe800` 改为 `time: h` 并按 `m.fills.filter(f => f.time < h)` 动态汇总真实净仓；
    - `P1-1~P1-5` 及 `P2-1~P2-2`：`backgroundTick()` 提交临界区复检 `isUpgrading()`、`finalizeBackup()` 统一清理旧备份目录 `.upgrading`、`systemd-run` 瞬态单元名唯一化、移除 `--apply-local` 绕过预检的提前短路并严检 21 文件精确布局、夹具升级后关闭测试定时器、加固 `put_root_file`/`--init-state`/`flock -E 0`/`lab-build.ts` 零 CR/NUL/`stageDownloadedSources()` 失败清理 -> 均在 `f9fe800` 闭环并补齐回归单测。
  - **二轮独立增量复审（针对 `650f96a..f9fe800`，`1 阻塞 / 1 P2`）**：确认首轮 4 P0 / 5 P1 全部闭环，额外检出 `verifyStopped()` 未兼容崩溃触发重启上限进入 `ActiveState=failed && SubState=failed` 态导致 `rollback()` 放弃还原备份，以及 `deploy/test-ladder.sh:95` GNU `sed a\` 吞掉正则反斜杠 -> 均在 `6010951` 修复。
  - **三轮独立增量复审（针对 `f9fe800..6010951`）**：核实 `verifyStopped()` 精确限定 `(inactive/dead || failed/failed) && MainPID=0 && ControlPID=0 && pgrep=1`（同时保障崩溃回滚与切前停机安全），且 `String(Number((pos/100).toFixed(2)))` 彻底消除 `sed` 转义风险，裁定 **PASS（`0 P0 / 0 P1 / 0 P2`）**。

- **本地验证与未运行项**：
  - **已运行（Windows 原生，基于 `6010951`）**：`npm run check`（0 错）、`npm test`（`334 total / 332 pass / 0 fail / 2 skipped`，2 项为 Windows 无文件符号链接权限既有跳过，覆盖 `test/ladder-update.test.ts`、`test/ladder.test.ts`、`test/release.test.ts`、`test/update.test.ts` 全新增用例）、`npm run build`（9+19 双端离线自检通过，`install.sh` SHA-256 `8ce3c029f4efc526c2d9847413013d2492457652096a043617faf42ba5aa8d8d` 零字节漂移）、`node tools/ladder-package.ts`（SHA-256 `dc499a654bf500186915dc7e2f1367bdb9f0155186c05b309bad4059ee2bae33`）、全部改动文件 100% UTF-8 LF 无 `\r`/`\0`；未读取任何私钥/凭据，未接触生产服务器，未使用 WSL。
  - **交由发布门禁实测**：GitHub Actions Ubuntu 24.04 真实 Linux `systemd` CI（`test`、`install` 含双清单 `channel.json` 迁移升级、`ladder` 含 `r20->r22` 带 3 层 `sellXyz` 持仓切换/阻断/回滚、`r21->r22`、`xyz-io-ladder-update.service` 全链路签名自动升级与回滚及 `flatten` 隔离、`one-shot`）与 `npm run release -- 22` 签名发布核验。
