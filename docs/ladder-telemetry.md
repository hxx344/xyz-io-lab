# XYZ–IO 实盘执行器只增事件账本与脱敏遥测接口（R3 / r23）

本文记录 `r23`（R3 高风险）为独立实盘执行器 `xyz-io-ladder` 引入的只增执行事件账本、单调时延瀑布采集、脱敏回环查询接口，以及与采集端/本机分析闭环协同的精确行为、影响面、故障回滚策略与文件清单。

---

## 一、行为规格与线协议契约

### 1. 只增执行事件账本 `/var/lib/xyz-io-ladder/exec-events.jsonl`（+ `.1` 轮转）
- **实现位置**：`ladder/store.ts`（`createExecEventLog`），复用现有 `StateDirectory=xyz-io-ladder`（`0700`）与 `UMask=0077`，**不改动** `xyz-io-ladder.service` 单元权限或目录布局，不新增任何服务端 `.ts` 文件（严守固定 19 `LADDER_FILES` + 9 `COLLECTOR_FILES` 自动升级清单）。
- **容量与轮转**：主文件 `exec-events.jsonl`（`0600`）单文件上限 `8 MiB`，超限前关闭 fd 并原子 `renameSync` 轮转至 `exec-events.jsonl.1`（总磁盘硬顶 `16 MiB`）。读取端 `readAfter()` 使用 `64 KiB` 分块 `readSync` 逐行流式扫描 `[.1, active]`，严禁整文件读入内存（严守 `MemoryMax=384M`），自动跳过异常断电残留的损坏/半截尾行。
- **热路径零损耗**：所有事件写入严格发生在 `await t.exchange(payload, g.seq)` 返回/失败之后或非交易路径，**发单前热路径零新增磁盘 I/O**（继续满足 `P50 < 2.0ms`、`P95 < 3.0ms` 微基准）。
- **安全与脱敏不变量**：
  - **升级冻结期零写盘**：`isUpgradeFrozen() === true` 时 `append()` 立即返回 `null`（不建文件、不写盘、不轮转），保证方案 A 带仓升级期间 `state.json`、`intent.wal` 与状态目录完全静止。
  - **非致命容错**：磁盘满/权限错误被 `try/catch` 隔离，递增 `dropped` 计数并 60s 节流输出 `[ladder-store] EXEC_LOG_WRITE_FAILED`，绝不抛出 `JOURNAL_FAILED` 或中断交易/平仓。
  - **零 `0x` 守卫**：单行上限 `16 KiB` 且落盘前强制拦截包含 `0x`/`0X` 的内容；`bootId`（12 位小写十六进制 `[0-9a-f]{12}`）与 `cloidHash`（`sha256(cloid).slice(0, 16)`，不含 `0x`）天然免疫 `0x` 泄露；Hyperliquid 同步拒单文案由 `classifyExchangeErrors()` 映射为 10 个固定小写枚举（`ioc_cancel`/`oracle`/`min_ntl`/`margin`/`reduce_only`/`tick`/`oi_cap`/`max_pos`/`rate_limit`/`other`），绝不落盘原始交易所报错文本，且不改变 `live/reconcile.ts` 的 `Ack` 结构。
- **统一信封与 6 类事件**：
  - 信封：`{ schema: 1, bootId, seq, ts, monoMs, type, ... }`（`seq` 在单次启动 `bootId` 内单调递增；跨重启游标按 `(bootId, seq)` 在 `[.1, active]` 中精确续读）。
  - `dispatch`：在 `await t.exchange()` 后立即落盘，完整记录 `cycleId`/`groupSeq`/`action`/`kind`/`triggerReason`/`side`/`layerIndex`/`urgent`/`flatten`/单腿追平分支与行情源（`rescueAttempt`/`rescueBranch`/`rescueBookSrc`）、Fix-02 限价缓冲与参考/限价、双腿决策盘口快照、全链路进程内单调时延瀑布（`decisionMs`/`signMs`/`walMs`/`prepTotalMs` + 来自 `live/network.ts` 有限 32 槽 `exchangeTiming(seq)` 的 `sendMs`/`headersMs`/`ackMs`/`reusedSocket`）、每腿 `ack` 状态与 `rejectCode`，以及 `carry-v3.5` 决策特征向量 `features`。
  - `reconcile`：在核账证明/单腿暂停/硬冲突时落盘，保留发单前参考价 `xyzRefPx`/`ioRefPx`（不被 `reconcileLayersMetaFromProof` VWAP 回填覆盖）、双腿成交明细摘要（`oid`/`tids`/`placedAt`/`statusAt`/`firstFillAt`/`lastFillAt`/`vwapPx`/`feeUsdc`/`closedPnlUsdc`）、双腿成交时间差 `legFillDeltaMs`、分腿及净逆向滑点 `xyzSlipBp`/`ioSlipBp`/`adverseSlipBp`、`slipTripped` 与终态 `outcome`（`full`/`partial`/`single_leg`/`zero_miss`/`rescued`/`conflict`）。
  - `cycle_close`：在 `reconcile()` 归零（`p.flat`）清空 `s.cycle` 之前落盘整轮归因（耗时、最大层数、开/平/未成/追平次数、毛利、手续费、实结资费、IO 正费与预计 130% 返佣、现金净变动与覆盖整点数）。
  - `gate_summary`：每 `60s`（及停机前）汇总帧数、同步帧数与拆箱后的逐门控拒单直方图（消费 `decision.gateDetail ?? decision.reason` 及执行器侧 `prep_*`/`flat_cooldown`/`ensure_cache_expired`/`still_fresh_expired`/`budget_quota`）和当前估计器水位。
  - `circuit`：在逆向滑点熔断、预言机拒单、单腿追平熔断或干净成交清零阶梯时落盘。
  - `lifecycle`：在非冻结启动、停新锁存/自愈、`flatten` 启止、WS 重置及签名子进程重建时落盘。

### 2. 新增回环只读接口（`127.0.0.1:18745`，`/v1/ladder` 100% 冻结）
`ladder/run.ts` 的 `statusServer(view, extra?)` 保持单参数向后兼容、`maxConnections = 12`，复用既有回环鉴权（`GET`、`127.0.0.1`、`Host: 127.0.0.1:18745`、`origin === undefined`、`X-XYZ-Lab: 1`）：
- **`GET /v1/ladder`**：**零改动**（精确 22 顶层键 + 23 `rolling` 键、`policy: 'carry-v2'`、10 字段 `baselineDigest` 完全不变）。
- **`GET /v1/events?after=<bootId>:<seq>&limit=<1..200>`**：响应上限 `256 KiB`（在 `240 KiB` 处安全截断并置 `hasMore: true`）、非法查询返回 `400`、含 `0x` 防御返回 `503`。返回 `{ schema: 1, at, bootId, headSeq, cursor, truncated, hasMore, events }`，游标可无缝跨越进程重启与 `.1` 轮转。
- **`GET /v1/metrics`**：响应上限 `8 KiB`、零 `0x` 且不含任何 `oid`/`tid`/`cloid`，返回精确 **15 顶层键**匿名健康与执行质量快照：`schema`, `at`, `version`, `algoVersion`, `modeFlags`, `events`, `session`, `lifetime`, `adverseSlipBp`, `prepMs`, `httpRttMs`, `unrealizedUsd`, `periodCashUsdc`, `topGateBlocks`, `walBytes`。

### 3. `state.json` 可选字段向前/向后兼容
- `ladder/store.ts` 的 `validEstimatorState()` 接受可选 `recentFillSlips?: number[]`（长度 `<= 16`，有限数值 `[-1000, 1000]`），确保重启/自动升级保留近 3 笔逆向滑点熔断窗口；`r22` 旧版天然忽略未检字段，回滚零损。

---

## 二、影响面与文件清单（Track 1 独占范围）

| 文件 | 改动性质 | 兼容与安全边界 |
| --- | --- | --- |
| `live/network.ts` | 新增 `ExchangeTiming` 与 32 槽 `exchangeTiming(seq)` | 不改 `exchange()` 签名与 `Trace`，零性能回归 |
| `ladder/store.ts` | 新增 `createExecEventLog`、`walBytes()`、校验可选 `recentFillSlips` | 不改 `state.json`/`intent.wal` 既有格式；`isUpgradeFrozen` 零写盘 |
| `ladder/engine.ts` | 接入 6 类事件落盘、`classifyExchangeErrors`、`metricsView()`、`recordLifecycle()` | `view()`（`18745/v1/ladder`）零变更；发单前热路径零新增 I/O |
| `ladder/run.ts` | 扩展 `statusServer(view, extra?)` 开放 `/v1/metrics` 与 `/v1/events` | 1 参数调用完全向后兼容；`--self-test`/`--diagnose` 无 `0x`、无网络、零写盘 |
| `test/ladder.test.ts` | 新增事件账本、轮转、跨重启游标、冻结零写盘、非致命容错、`/v1/metrics` & `/v1/events` 与全链路测试 | 同步验证热路径 `P50 < 2.0ms / P95 < 3.0ms` |
| `deploy/test-ladder.sh` | 增补真实 systemd 回环 `/v1/metrics` & `/v1/events` 鉴权、格式与零 `0x` 验收 | 保持 `r11–r22` 升级/回滚/自动升级夹具全绿 |

---

## 三、失败模式与回滚策略（基线 `r22`）

1. **事件账本写入异常（磁盘满/只读/超行/含 `0x`）**：`createExecEventLog.append()` 捕获所有错误并递增 `dropped`，绝不影响 `state.json`、`intent.wal`、下单与单腿追平。
2. **断电残留半行损坏**：`scanJsonlLines()` 与 `parseValidExecEvent()` 跳过损坏行，`GET /v1/events` 正常返回其余完整事件。
3. **自动升级失败自动回滚**：在已运行 `r22` 的原机上，`r23` 经 `xyz-io-ladder-update.service`（方案 A）带仓无损切换；若离线 `--self-test`、基线比对、或冻结零写盘任一步失败，自动回滚 `/opt/xyz-io-ladder.previous`（`r22`）、写 `/etc/xyz-io-ladder/paused` 并推进 `highest = 23` 防循环。
4. **手动回滚至 `r22`**：`r22` 的 `validateLoadedState()` 忽略 `state.json` 中可选 `recentFillSlips`，且不干扰既有 `exec-events.jsonl`；可按 `docs/ladder-autoupdate.md` 停新归零后切回 `.previous` 或发布包含 `r22` 源码的单调递增版 `r24`。

---

## 四、验证矩阵

- **本地 Windows 原生**：`npm run check`、`node --test --test-concurrency=1 test/ladder.test.ts`（含热路径微基准）、`npm run build`（验证 9+19 文件全部 `<= 256 KiB`、零 `\r`/`\0`、`channel.json` 清单 `<= 4,096 B` 及离线 `--self-test`）、`node tools/ladder-package.ts`、`bash -n deploy/test-ladder.sh`。
- **GitHub Actions Ubuntu 24.04 CI**：`test`、`install`（`deploy/test-xyz-lab.sh`）、`ladder`（`deploy/test-ladder.sh` 含 `r20/r21/r22` 升级回滚与回环 `/v1/metrics` + `/v1/events` 实测）、`one-shot`。
