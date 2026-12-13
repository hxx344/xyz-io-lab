## XYZ–IO Lab r20

`carry-v2` 独立实盘执行器 `nvda-ladder.sh` 抗抖动、自愈与运维恢复升级（采集端与只读看板 `src/` 全部 9 个文件严格保持不变）：

- **核账冷却与冲突分级**：`live/reconcile.ts` 区分硬冲突（`hardConflict`）与瞬时缺数/索引延迟（`pos.unavailable`、`orderStatus === null/unknownOid`）；`ladder/engine.ts` 为 `reconcile()`（`1s/2s/4s/8s`）与 `verify()`（`1s/2s/4s/8s/15s`）增加退避冷却并门控重入，瞬时缺数不再打满锁死 `stop = 'uncertain'`；
- **`uncertain` 自动自愈**：后续 `reconcile()` 在 100% 证明订单终态闭环、双腿归零、整点资金费与损益核账完成、无 `intent.halt`/冲突且净现金高于 `-1 USDC` 停开线时，自动清除 `stop = null` 并原子落盘与截断 WAL；永久保留 `'partial'`、`'loss'` 与无活跃轮次 WAL 损坏状态；
- **瞬时错报阻断与时钟回拨容错**：将 `INFO_UNAVAILABLE` / `POSITION_UNAVAILABLE` / `OLD_POSITION` 映射为 `'network'`、将 `reconcile()`/`ensureCaches()` 的 `NOT_FLAT` / `RECENT_ACTIVITY` 映射为 `'external'` 并保留 45s 内有效快照；`guard()` 区分 `GUARD_TIMEOUT`（前 4 次映射 `'checking'` 阻断下单并退避复试）与真实 `OLD_WRITER`；`<= 10s` 轻微时钟回拨优雅等待不抹空账本，且回拨期间隐藏未来 `checkedAt`/`lastAt` 以兼容 `publicExecution`；
- **旧 DEX 卸载兼容与进程内恢复**：`guard()` 与 `deploy/ladder.sh` 支持旧 `trading-platform-dex.service` 处于 `loaded | not-found | masked`（配合 `getent` + `pgrep` 杜绝孤儿进程）；`startManagedStream` 在 WS 关闭握手超时 `onStuck` 时隔离旧流并在进程内重建 `startStream`；`createSignerSupervisor` 对存活子进程连续 3 次内 `SIGN_TIMEOUT` 不误杀重建；`actRescue()` 仅在确认发单后扣减 `rescues` 且 `STALE_BOOK` 走独立退避；`systemd` 限频调整为 `StartLimitIntervalSec=300` / `StartLimitBurst=10`；
- **脱敏日志、阻塞期遥测与官方诊断/恢复命令**：新增 60s 去重 `codeOf(err)` 业务日志（零 `0x`/凭据泄漏）；`step()` 入口在阻塞/停新/冷却期间持续刷新视图 `sourceAt`；`deploy/ladder.sh` 与 `ladder/run.ts` 新增只读 `--diagnose` 与受控 `--recover-uncertain` / `--clear-uncertain`，并新增 `r19` 基线校验哈希支持 `r11`/`r13–r17`/`r18`/`r19` 原位升级与失败回滚。

[抗抖动、自愈与诊断恢复说明](https://github.com/hxx344/xyz-io-lab/blob/r20/docs/ladder-resilience.md)
