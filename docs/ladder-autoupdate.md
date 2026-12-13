# XYZ–IO 实盘执行器自动升级（方案 A）与受控安全平仓开关（R3）

本文记录 `r22`（R3 高风险）的精确行为规格、影响面、失败与回滚策略及完整文件清单，覆盖：
1. 独立实盘执行器 `xyz-io-ladder` 接入同源 Ed25519 签名通道自动升级；
2. 方案 A（健康持仓时带仓无损切换，手动 `--upgrade-v2` 与自动更新器共用同一套 `switchLadder()` 协议）；
3. 管理员受控安全平仓开关 `/etc/xyz-io-ladder/flatten`。

---

## 一、精确行为规格

### 1. 同源 Ed25519 双清单签名与自动升级通道
- **签名通道扩展**：沿用 `codex/xyz-io-stable` 分支的 `channel.json` 与发布机本地 Ed25519 私钥，在单份签名 `body` 中同时签发：
  - `hashes`：采集端既有 9 个 `src/reference-*.ts` 文件（文件名 -> 64 位 SHA-256，严格保持 9 键零改动）；
  - `ladder.hashes`：独立实盘执行器 19 个完整源文件清单（`ladder/` 6 文件 + `live/` 7 文件 + `src/reference-*` 6 共享文件，相对路径 -> 64 位 SHA-256），且 6 个共享 `src/` 文件的哈希强制与 `hashes` 逐位一致；
  - 严格控制 `body.length <= 4096`（实测 `~2,680 B`）与整份 `channel.json <= 8192 B`（实测 `~2,980 B`），确保现网已部署的 `r5–r21` 采集端 `lab-update.ts` 与本机 `lab-report.ts` 零改动向后兼容。
- **单调防降级**：版本号须满足 `Number.isSafeInteger(version) && version >= 22 && version <= MAX_VERSION`；更新器持久化 `/var/lib/xyz-io-ladder-updater/state.json`，仅当 `manifest.version > state.highest` 时才拉取候选，绝不降级。若新版本仅改采集端（19 个执行器文件树哈希与当前 `/opt/xyz-io-ladder` 完全一致），仅推进 `highest`，**不重启** `xyz-io-ladder.service`。
- **独立更新器与固定信任根**：
  - 程序安装在独立目录 `/opt/xyz-io-ladder-updater/ladder-update.ts`（`root:0755` / `0644`，不随 `/opt/xyz-io-ladder` 换目录被移走，信任根公钥随安装固定，不经通道自更新）；
  - 新增 `xyz-io-ladder-update.service`（`Type=oneshot`）与 `xyz-io-ladder-update.timer`（`OnActiveSec=5min` / `OnUnitInactiveSec=5min` / `AccuracySec=5s`）；
  - 与 `nvda-ladder.sh` 共用 `/run/xyz-io-ladder.install.lock` 互斥锁；
  - 下载候选 19 文件到临时目录并逐文件校验 SHA-256 后，通过 `systemd-run` 以 `DynamicUser=yes + PrivateNetwork=yes + ProtectSystem=strict + NoNewPrivileges=yes` 降权断网运行 `ladder/run.ts --self-test` 离线自检，通过后方才进入切换。
- **一次性过渡**：现网 `r20` 或 `r21` 仅需最后一次手动执行 `sudo bash nvda-ladder.sh --upgrade-v2`（保留 `r11/r17/r18/r19/r20/r21` 升级哈希基线）即可完成带仓无损切换并装入更新器；自 `r23` 起全自动升级。

### 2. 方案 A：健康持仓带仓无损切换（手动与自动共用 `switchLadder()`）
- **版本边界**：`r11`（`legacy`）与 `r17`（`percentile-v1`）维持空仓门禁；`r18`/`r19`/`r20`/`r21`/`r22+`（`carry-v2`）允许空仓或**健康对冲持仓**无损切换。
- **严格前置门禁（任一项不满足即拒绝/延后，不触碰旧服务）**：
  1. 旧 DEX（`trading-platform-dex.service`）停用且无活跃进程；`xyz-io-ladder.service` 运行中、单元无覆盖、无需 `daemon-reload`；
  2. `18745/v1/ladder` 新鲜核账回报（`X-Worker-Pid === MainPID`、`at` 3 秒内、`checkedAt` 30 秒内）确认：
     - `state` 属于健康态（`waiting` / `watching` / `holding` 或 `halted` 且 `reason === 'paused'`），非 `attention`/`checking`/`loss`/`partial`/`uncertain`/`external`/`network`/`unknown`/`blocked`/`authorization`；
     - 空仓（`xyzQty === 0 && ioQty === 0 && layers === 0 && side === null`）或健康对冲持仓（`1 <= layers <= 3`、`side` 与双腿符号一致、`Math.abs(xyzQty + ioQty) <= 1e-8`、`cycles/cashUsdc/feeUsdc/fundingUsdc` 有限）；
  3. 若当前持仓且 `/etc/xyz-io-ladder/flatten` 存在 -> 拒绝/延后，待安全平仓归零后再升；
  4. 自动模式下若当前持仓且处于整点资费结算敏感窗（UTC 分钟 `>= 58 || <= 5`）-> 延后至下一周期，避免跨整点资费入账造成基线漂移；
  5. 以新版 `ladder/run.ts --diagnose` 只读诊断现有 `/var/lib/xyz-io-ladder/state.json`（零写盘），确认 `ok === true`、`stop === null`、`intent.wal` 为空且无损坏/待回放行、`cycleHalt === false`、`hasUncertainGroup === false`，且 `cycles`/`activeLayers`/`cycleSide` 与 `18745/v1/ladder` 一致（提前证明新版完全兼容旧账本、不会 `WRONG_STATE`）。
- **原子切换流程**：
  1. 在候选目录预置 `.upgrading`；对 `r17+` 仅在旧 `/opt/xyz-io-ladder/.upgrading` 写入临时升级标记（**永不创建、覆盖或删除管理员既有 `/etc/xyz-io-ladder/paused`**；仅空仓限定的 `r11` 保留原有 `ln -T` 非覆盖临时停新）；
  2. 等待旧服务在暂停态产出 `checkedAt >= pauseStartedAt` 的新鲜核账回报，锁定 **10 字段基线摘要**：`sha256([cycles, cashUsdc, feeUsdc, fundingUsdc, xyzQty, ioQty, layers, side, lastAt, lastAction])`；
  3. 平稳执行 `systemctl stop xyz-io-ladder.service` 并确认无 `xyz-io-ladder` 活跃进程；
  4. 停机后加 `flock` 运行新版 `--diagnose`，复核 `state.json` 合法、WAL 为空、且 `cycles`/`nonce`/`action`/`activeLayers`/`cycleSide` 与停机前锁定基线**零漂移**（拦截 `r20/r21` 停机前毫秒间偶发平仓）；记录 `state.json` 的 `dev:ino:size:mtimeMs:ctimeMs` 指纹；
  5. 备份旧程序目录（手动模式保留 `.r11/.r17/.r18/.r19/.r20/.r21`；自动模式先移至临时回滚目录，成功后再原子轮换为 `/opt/xyz-io-ladder.previous`）并原子换入新版目录（原样保留 `/var/lib/xyz-io-ladder/state.json` 与 `/etc/xyz-io-ladder/agent`）；
  6. 启动新版服务：新版检测到 `.upgrading` 进入**全冻结只读核账态**（禁止开仓/平仓/止损/强平/`flatten`/单腿追平，且对 `state.json` **零写盘**、不预打开 `intent.wal`），等待新鲜核账回报确认 10 字段基线与切换前逐位一致，并复核 `state.json` 指纹与空 WAL 未变；
  7. 校验通过后仅删除 `/opt/xyz-io-ladder/.upgrading` 恢复运行（管理员既有 `/etc/xyz-io-ladder/paused` 原样保留）。
- **`r20 -> r22` 带 3 层 `sellXyz` 交接与冷预热兼容**：
  - `r22` `validateLoadedState()` 保持所有 `r21/r22` 新增字段可选，无损读取 `r20` 持仓 `state.json`（不误报 `WRONG_STATE`）；
  - 升级后 `carry-v3.5` 进入 3 分钟 / 30 同步样本冷预热期间自动禁止开新仓，但 `liqguard`、`mtm_stop`、`time_stop` 与正常 LIFO 止盈均在 `isWarmed` 之前评估，允许正常风控、平仓与老化强平。

### 3. 管理员受控安全平仓开关 `/etc/xyz-io-ladder/flatten`
- 管理员执行 `sudo touch /etc/xyz-io-ladder/flatten` 后：
  - 永久禁止开新仓（`allowOpen = false`），覆盖 `paused` 之外的常规持仓等待逻辑；
  - 最高优先级（仅次于 `upgrading` 冻结与单腿失衡追平 `actRescueOnce`）对已核实的平衡对冲持仓（`proof.proven && !proof.flat && !proof.hardConflict && net.xyz === -net.io && !cycle.intent.halt`）以双腿 `reduceOnly: true` IOC（紧急限价缓冲 `20 bp`、`orderBuyFirst`）按 LIFO 逐层安全平净；若非全平残层名义 `< $10`，自动向下合并层直至 `>= $10.5` 或全平 `hedged`，避免 Hyperliquid `minTradeNtlRejected` 死循环；
  - 严格安全护栏：处于 `upgrading`、`stop === 'uncertain'`、`stop === 'partial'`、存在未知/未终态订单组、核账未证明、或行情断流/过期（`!eligibleTick` / `!tickValid`）时绝不盲目下单；每层平仓走完真实 `reconcile()` + `settleDetailed()` 核账归零，零成交按 `1s/2s/4s` 退避防狂刷；
  - 归零后保持停新（`18745/v1/ladder` 沿用既有白名单 `state: 'halted', reason: 'paused'` 零破坏 `publicExecution`），**永不自动删除 `/etc/xyz-io-ladder/flatten`**（由 `ProtectSystem=strict` 物理保证），须管理员核验后手动 `sudo rm /etc/xyz-io-ladder/flatten` 恢复运行。

---

## 二、影响面矩阵

| 模块 / 接口 | 改动性质 | 兼容性与安全边界 |
| --- | --- | --- |
| `tools/lab-update.ts`、`deploy/install-xyz-lab.sh` | **零改动** | 现网 `r5–r21` 采集端自动升级与 `--migrate` 100% 兼容 |
| `codex/xyz-io-stable:channel.json` | 扩展 `body.ladder.hashes` | `body <= 4096 B`、`envelope <= 8192 B`、`hashes` 保持精确 9 键 |
| `18744/v1/progress` | **零改动（冻结）** | 平台侧与采集侧零影响 |
| `18745/v1/ladder` -> `publicExecution` | **零新增键/零新增 reason** | `upgrading`/`flatten` 映射既有 `halted` + `paused`，明细走 journald 与 `--diagnose` |
| `/var/lib/xyz-io-ladder/state.json` | 零新必填字段 | 无损读 `r20`/`r21` 账本，`upgrading` 期间零写盘 |
| `xyz-io-ladder.service` | **零改动** | `/etc/xyz-io-ladder`（`0755`）内 `flatten` 可直接只读检测 |
| `xyz-io-ladder-update.{service,timer}` | 新增独立单元 | `/etc/systemd/system` 对自动更新器只读；离线自检降权断网执行 |

---

## 三、失败模式与自动/手动回滚策略

1. **切换前失败（`systemctl stop` 前）**：通道断网/验签失败/降级、核账瞬断、WAL 非空、`stop !== null`、外部仓单、`flatten` 持仓中、整点资费窗、或停机前旧版偶发成交漂移：
   - 仅清理自身创建的 `$app/.upgrading` 与临时目录，**绝不写入 `/etc/xyz-io-ladder/paused`**；若旧服务已停且检测到停机前漂移，自动重启旧服务并延后；
   - 自动模式下，除候选离线 `--self-test` 失败推进 `highest` 记 `rejected` 防止反复激活外，其余瞬态/业务条件不满足均记 `deferred`（不推进 `highest`，5 分钟后自动重试）。
2. **切换后失败（原子换目录并启动新版后）**：新版崩溃、核账超时、10 字段基线不匹配、`state.json` 被改写或出现 WAL：
   - 立即以 `O_CREAT | O_EXCL` 写入 `/etc/xyz-io-ladder/paused`（永不覆盖管理员已有标记）；
   - 停止新版、原子还原旧程序目录（手动模式同步还原旧 `service` 单元）并移除 `$app/.upgrading`；
   - `systemctl reset-failed` 并启动旧版，等待旧版在停新态复现原 10 字段基线；
   - 自动模式将 `highest` 推进至该故障版本号并记录 `rolled-back`，防止 5 分钟定时器循环激活故障版本。
3. **手动回滚**：若 `r22` 运行一段时间后需人工回退 `r20`/`r21`：先 `sudo touch /etc/xyz-io-ladder/flatten`（或 `paused`）等核账归零 -> `sudo systemctl disable --now xyz-io-ladder-update.timer` -> `sudo systemctl stop xyz-io-ladder.service` -> 将 `/opt/xyz-io-ladder.r20`（或 `.r21`/`.previous`）换回 `/opt/xyz-io-ladder` -> 启动 `xyz-io-ladder.service`（已验证旧版 `validateLoadedState` 忽略可选扩展字段，账本零损）。

---

## 四、待改与新增文件清单

- **新增**：`docs/ladder-autoupdate.md`、`tools/ladder-update.ts`、`test/ladder-update.test.ts`
- **修改**：`ladder/store.ts`、`ladder/strategy.ts`、`ladder/engine.ts`、`ladder/run.ts`、`tools/ladder-package.ts`、`tools/lab-build.ts`、`tools/lab-publish.ts`、`tools/lab-dist.ts`、`deploy/ladder.sh`、`deploy/test-ladder.sh`、`deploy/test-xyz-lab.sh`、`test/ladder.test.ts`、`test/release.test.ts`、`test/update.test.ts`、`.github/workflows/ci.yml`、`docs/release.md`
