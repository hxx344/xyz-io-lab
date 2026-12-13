# `r20` 实盘执行器抗抖动、自愈与运维恢复核查

R3。对照[抗抖动、自愈与诊断恢复设计说明](../ladder-resilience.md)对独立实盘执行器（`nvda-ladder.sh`）6 项稳定性与可观测性改造及 `r19 -> r20` 原位升级/回滚链路执行独立审查。

- **6 项问题根治与关键边界**：
  1. `ladder/engine.ts` 与 `live/reconcile.ts` 区分硬冲突（`s.conflicts`、`DUPLICATE_OID`、`INCONSISTENT_PUSH`、`FEED_POLLUTED`、`SNAPSHOT_CONFLICT`、`ACK_FILL_MISMATCH`、`FILL_SEQUENCE`/`EXCESS_*` 等）与瞬时缺数/延迟（`ORDER_STATUS_UNAVAILABLE`、`ORDER_PENDING`、`POS_UNAVAILABLE`、`FILL_LAG` 等），为 `reconcile()`（`1s/2s/4s/8s`）与 `verify()`（`1s/2s/4s/8s/15s`）增加退避冷却，避免瞬时接口缺数打满 `failures` 误锁 `uncertain`。
  2. `reconcile()` 在 100% 证明订单终态闭环（`p.proven`）、双腿持仓归零（`p.flat`）、整点资金费与损益核账完成（`funding !== null && p.accounting`）、无 `intent.halt` 与冲突且高于 `-1 USDC` 停开线时，自动将 `stop = 'uncertain'` 恢复为 `null` 并原子落盘；永久锁存 `'partial'`、`'loss'` 与 WAL 损坏导致 `cycle === null` 的状态。
  3. 明确错误分级映射：`INFO_UNAVAILABLE`/`POSITION_UNAVAILABLE`/`OLD_POSITION` 归为 `'network'`，`NOT_FLAT`/`RECENT_ACTIVITY` 归为 `'external'` 并通过 `restoreSnapshot()` 保留既有快照；`guard()` 区分 `GUARD_TIMEOUT`（前 4 次映射 `'checking'` 阻断下单）与 `OLD_WRITER`；`<= 10s` 轻微时钟回拨优雅等待且在 `view()` 隐藏超前时间戳以兼容 `publicExecution`。
  4. `guard()` 与 `deploy/ladder.sh` 兼容旧 `trading-platform-dex.service` 处于 `loaded | not-found | masked`，仍严格核验活跃 PID、`getent passwd` 与 `pgrep`；`startManagedStream` 在 WS 关闭握手超时 `onStuck` 时隔离旧实例并进程内重建；`createSignerSupervisor` 对存活子进程连续 3 次内 `SIGN_TIMEOUT` 抛 `STALE_BOOK`；`actRescue()` 仅在确认发单后递增 `rescues` 并独立退避；单元限频调整为 `StartLimitIntervalSec=300` / `StartLimitBurst=10`（含 `r11`/`r13–r17`/`r18`/`r19` 兼容与回滚）。
  5. 补齐 60s 去重 `codeOf(err)` 脱敏日志（无 `0x`/凭据泄漏）、`step()` 入口合法帧轻量刷新视图 `sourceAt`，并新增 `--diagnose` 与 `--recover-uncertain` / `--clear-uncertain` 受控运维恢复子命令。

- **三轮独立只读复审全部闭环（最终 `0 P0 / 0 P1 / 0 P2`）**：
  - **首轮 R3 审查（`0 P0 / 1 P1 / 5 P2`）**：定位并修复 `ladder/engine.ts` 中 `p.proven` 后在 `settle()` 前提前调用 `resetReconcileBackoff()` 导致 `SETTLEMENT_PENDING` 退避始终停留在 `1s` 的 P1，以及 5 项 P2（`deploy/ladder.sh --recover-uncertain` 放行 `start-limit-hit` 后 `ActiveState=failed && SubState=failed` 单元、`live/reconcile.ts` `ACK_FILL_MISMATCH` 与 `FILL_LAG` 细化、`updateViewTick()` 防止 `m === null` 畸形/超偏斜帧推高 `lastTick`、`external` 遇单帧无效行情与 `approval === 'checking'` 保留 `'uncertain'` 展示、`ladder/signer.ts` 重建后立即 `SIGN_TIMEOUT` 计入 `consecutiveTimeouts = 1`），并在 `test/ladder.test.ts` 与 `deploy/test-ladder.sh` 补齐对应单测与 systemd 用例。
  - **二轮增量复审（`0 P0 / 1 P1 / 1 P2`）**：确认前 6 项全部闭环，指出新增 `deploy/test-ladder.sh` 临时 drop-in `fail-test.conf` 缺 `Type=oneshot` 与缺 `EXIT` trap 清理。
  - **三轮增量复审（`0 P0 / 0 P1 / 0 P2`）**：确认 `deploy/test-ladder.sh` 已补齐 `Type=oneshot` 与 `cleanup_fail_dropin` `EXIT` 清理，无新增缺陷。

- **本地验证与 Linux 签发门槛**：
  - Windows 原生验证（最终代码/脚本/测试编辑后）：`npm run check`（`tsc --noEmit` 0 错）、`npm test`（296 total / 294 pass / 0 fail / 2 skipped，2 项为 Windows 无文件符号链接创建权限导致的既有跳过）、`npm run build`、`node tools/ladder-package.ts`、`npm run build:one`、`D:\Git\bin\bash.exe -n deploy/ladder.sh deploy/test-ladder.sh dist/nvda-ladder.sh dist/nvda-one.sh` 均退出 0；全仓改动文件均为 LF 且 `git diff --name-only src/` 为空（`src/reference-*.ts` 全部 9 个文件零改动）。未对实盘账户发单，未使用 WSL。
  - Linux systemd 实测（含 `masked` 兼容、`startManagedStream`、`failed` 单元 `--recover-uncertain` 及 `r19 -> r20` 真实服务升级回滚）以 GitHub Actions `ci.yml`（Ubuntu 24.04 `test`、`install`、`ladder`、`one-shot`）4/4 全绿为准，全部通过后执行 `npm run release 20` 发布 `r20`。
