# XYZ–IO 独立实盘执行器抗抖动、自愈与诊断恢复（R3 / r20）

本说明记录 `nvda-ladder`（`r20`）针对实盘执行器停新锁死、瞬时错报、WS/Signer 重启撞限及无日志运维难的 6 项系统性改造。`src/` 全部 9 个只读采集与看板文件及 `live/engine.ts` 保持零改动。

## 1. 行为变化与范围

1. **`reconcile()` 冷却退避与冲突分级**：
   - `live/reconcile.ts` 的 `inspect()` 在 `Proof` 中新增向后兼容字段 `hardConflict: boolean` 与脱敏枚举 `issue: string | null`。
   - 仅硬冲突（`s.conflicts` 标记、`ACK_CONFLICT`、`ORDER_MISMATCH`、`EXTERNAL_FILL`、`DUPLICATE_TRADE`、`FILL_PRICE`、`TRADE_CLOCK`、`FILL_TIME`、`observed` 指纹不一致、重复 `oid`、`inconsistentPush`、`FILL_SEQUENCE`/`EXCESS_*` 等）标记 `hardConflict = true` 并立即锁存 `s.stop ??= 'uncertain'`；瞬时缺数与索引延迟（`pos.unavailable`、`orderStatus === null/unknownOid`、未达终态、仓位同步延迟）标记 `hardConflict = false`，绝不打满锁死 `'uncertain'`。
   - `ladder/engine.ts` 为 `reconcile()` 与 `verify()` 增加指数退避冷却（`1s -> 2s -> 4s -> 8s` 与 `1s -> 2s -> 4s -> 8s -> 15s`），未到冷却期绝不重入，同时在 `step()` 冷却门控处阻断下单（`refresh(true)` 显式全量刷新可绕过冷却）。

2. **`s.stop === 'uncertain'` 自动自愈**：
   - 当持仓轮次后续 `reconcile()` 满足 `s.stop === 'uncertain' && p.proven && p.flat && funding !== null && p.accounting && !intent.halt && cash(totals) > stopLine && !conflicts` 时，自动清除 `s.stop = null` 并原子落盘、截断 `intent.wal`。
   - 若 `cash(totals) <= stopLine` 且非 `'partial'`，升级并锁存为 `'loss'`；永久保留 `'partial'`、`'loss'`、未归零、跨整点资费未就绪（`funding === null`）、WAL 无 `cycle` 损坏行等场景的停新锁存。

3. **瞬时错误映射、有效快照保留与轻微时钟回拨**：
   - `reconcile()` 进入前先暂存既有 `checked`/`snapshotAt`/`proof`/`totals`（`sendHot()` 发单后主动清零除外）；遇到 `INFO_UNAVAILABLE`、`OLD_POSITION`、`NOT_FLAT` 时恢复上次有效快照，不擦除账户数值，并进入对应冷却。
   - `step()` 与 `housekeep()` 共用错误分类：`INFO_UNAVAILABLE` / `OLD_POSITION` / `NO_ACK` / `MISSING_RECEIPT` 映射 `'network'`；`NOT_FLAT` / `RECENT_ACTIVITY` 映射 `'external'`；`AGENT_*` / `API_WALLET_REQUIRED` / `PRIMARY_ACCOUNT_REQUIRED` / `DUPLICATE_AGENT` 映射 `'authorization'`；`GUARD_TIMEOUT`（含 Node `execFile` 超时 `killed=true`/`ETIMEDOUT`）前 4 次映射 `'checking'` 并阻断下单，连续 5 次及以上升级 `'blocked'`。
   - 轻微时钟回拨（`0 < watermark - now <= 10_000 ms`）进入去重日志 `CLOCK_ROLLBACK_WAIT`、置 `reason = 'checking'` 并优雅等待，不置 `'blocked'`、不擦除 `totals`；超过 10s 仍报 `CLOCK` 进入 `'blocked'`。
   - `view()` 将 `reason === 'network'` 统一纳入 `state = 'attention'`。

4. **兼容已卸载或屏蔽的旧 DEX 单元**：
   - `ladder/run.ts` 的 `guard()` 与 `deploy/ladder.sh` 允许 `trading-platform-dex.service` 处于 `LoadState=loaded | not-found | masked`，均强制要求 `ActiveState=inactive && SubState=dead && MainPID=0 && ControlPID=0`（`loaded` 且存在 `User` 时须为 `trading-platform-dex`），并用 `getent passwd trading-platform-dex` + `pgrep -u trading-platform-dex` 确保无任何活跃旧签名进程。

5. **进程内恢复防撞 `StartLimitBurst`**：
   - `ladder/run.ts` 封装 `startManagedStream`：WS 关闭握手超时 `onStuck` 时注销旧实例事件回调、清队列、轮换 `streamEpoch`、调用 `app.onGap(false)` 并在 500ms 后进程内重建 `startStream`，不再 `process.exit(1)`。
   - `ladder/signer.ts`：`SIGN_TIMEOUT` 若 `current.alive()` 为真，连续 3 次内记录 `SIGN_TIMEOUT_ALIVE` 并抛 `STALE_BOOK` 交由下帧重评，不杀子进程、不消耗 `maxRestarts` 配额。
   - `ladder/engine.ts`：`actRescue()` 仅在确认通过新鲜校验并准备发送后才递增 `rescues`；遇到 `STALE_BOOK` / `INFO_UNAVAILABLE` 走独立退避并映射 `'stale'` / `'network'`，绝不误落入 `'blocked'`。
   - `deploy/ladder.sh` 将 `[Unit]` 调整为 `StartLimitIntervalSec=300`、`StartLimitBurst=10`，升级检查同时兼容 `r11`/`r17`（`256M`, `120/3`）、`r18`/`r19`（`384M`, `120/3`）与 `r20`（`384M`, `300/10`）。

6. **脱敏日志、阻塞期行情遥测与官方诊断/恢复命令**：
   - `engine.ts`、`store.ts`、`run.ts` 在关键状态跃迁与异常处通过 `codeOf(err)` 输出 60s 去重脱敏日志，严禁输出私钥、`0x` 地址、`cloid` 或请求体。
   - `step()` 获取互斥锁后先校验原始引用 `api.valid(rawTick)` 并轻量刷新视图行情字段（`lastTick`/`lastSourceAt` 等），确保 `blocked`/`unknown`/`halt`/`network` 期间看板行情源时间持续保鲜。
   - `ladder/store.ts`、`ladder/run.ts` 与 `deploy/ladder.sh` 新增只读 `--diagnose`（不抢占 `.lock`、支持运行中与停机状态）和受控 `--recover-uncertain` / `--clear-uncertain`（在服务完全停止且持有 `.lock` 与安装锁下，强制校验 `intent.wal` 为空、`cycle === null`、`layersMeta` 为空、checksum 合法、净现金 `> -1 USDC` 且 `stop === 'uncertain'` 后原子写回 `stop = null`，严禁解除 `'partial'` 与 `'loss'`，并保留既有 `paused` 标记）。

## 2. 影响面、失败处置与回滚

- **影响面**：仅改动独立实盘执行器（`ladder/`、`live/reconcile.ts`、`deploy/ladder.sh`）及对应测试与发布说明；`src/` 9 文件（`codex/xyz-io-stable` 通道）、一次性 `live/engine.ts` 与采集端数据结构保持不变。
- **失败处置与安全底线**：
  - 冷却期间、核账未就绪或 `guardOk === false` 时绝不进入下单热路径。
  - `'partial'`、`'loss'`、未归零敞口、跨整点未核实资费及带 WAL 的损坏状态绝不自动或人工误放行。
  - `--diagnose` 与 `--recover-uncertain` 均通过 `systemd-run` 以低权限用户 `xyz-io-ladder` 执行，禁止 root 直接写账本改变属主（遵守 L201/L063）。
- **升级与回滚**：
  - `deploy/ladder.sh` 新增 `r19` 基线哈希 `82ff1d5c3b80f00300a95f68a3dcc45ad504191e334011901a3f7d66d0e270f9`，支持从 `r11`、`r13–r17`、`r18` 或 `r19` 原位升级与失败自动回退（含恢复旧 `service` 单元与 `StartLimitBurst=3`）。
  - 线上如遇非预期异常，先 `sudo touch /etc/xyz-io-ladder/paused` 停新，核实归零无挂单后停止服务并回退 `/opt/xyz-io-ladder.r19` 及其 `service` 单元，执行 `systemctl daemon-reload` 重启旧版；若 `r19` 停留在 `start-limit-hit` 或 `uncertain`，可先用新版 `nvda-ladder.sh --diagnose` 核查并在空仓无 WAL 确认后用 `--recover-uncertain` 解除，再启动旧版完成 `--upgrade-v2`。

## 3. 待改文件清单

- `live/reconcile.ts`
- `ladder/store.ts`
- `ladder/signer.ts`
- `ladder/engine.ts`
- `ladder/run.ts`
- `deploy/ladder.sh`
- `test/ladder.test.ts`
- `deploy/test-ladder.sh`
- `docs/release.md`、`docs/reviews/2026-12-13-r20-resilience.md`
