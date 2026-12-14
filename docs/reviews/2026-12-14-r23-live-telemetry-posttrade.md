# `r23` 实盘执行事件账本、采集同步扩容与盘后分析闭环 R3 独立审查记录

R3。对照[实盘执行遥测与事件账本设计说明](../ladder-telemetry.md)对 `r23` 全部 22 个改动与新增文件执行两轮独立只读 R3 审查与全量串行验证，最终裁定 **PASS（`0 P0 / 0 P1 / 0 P2 / 0 P3`）**。

- **改动范围与冻结边界**：
  1. **实盘执行事件账本与只读观测端点（`live/network.ts`、`ladder/{store,engine,run}.ts`、`deploy/test-ladder.sh`、`test/ladder.test.ts`）**：在 `/var/lib/xyz-io-ladder/` 新增只追加、双文件 8 MiB × 2 轮转的 `exec-events.jsonl[.1]`（`0600`），记录全部 6 类事件（`dispatch`、`reconcile`、`cycle_close`、`gate_summary`、`circuit`、`lifecycle`），完整保留下单前 BBO / Fix-02 动态限价与参考价、单调时钟全链路时延（决策/签名/WAL/发送/响应头/回执/各腿成交与核账）、脱敏交易所拒单枚举（`classifyExchangeErrors`，不改 `live/reconcile.ts` `Ack`）、逐笔 `adverseSlipBp` 与平仓周期汇总；所有写盘严格避开 `t.exchange()` 之前的热路径，并在 `isUpgradeFrozen()` 冻结期零写入、`try/catch` 非致命降级且强制零 `0x`/`0X`。在 `127.0.0.1:18745` 新增只读 `GET /v1/events` 与 `GET /v1/metrics`（精确 15 个顶层字段），`18745/v1/ladder`（22+23 键、`policy: 'carry-v2'`、10 字段基线）与 `18744/v1/progress` 保持 100% 冻结零改动。全部服务端改动严格留在既有 9+19 自动升级文件清单内（零新增服务端 `.ts` 文件，最大文件 `120.3 KiB <= 256 KiB`），`r22` 主机可 5 分钟内无 SSH 带仓无损自动升级。
  2. **采集容量、代理导出与持续同步（`src/reference-{spool,capture}.ts`、`tools/lab-{archive,sync}.ts`、`test/{spool,archive,capture,sync-events}.test.ts`）**：服务端滚动缓冲 `MAX_SPOOL_BYTES` 提至 `512 MiB`，本机热缓存 `HOT_LIMIT` 同步提至 `1024 MiB`、SQLite 归档上限 `ARCHIVE_LIMIT` 提至 `4096 MiB` 并新增原子校验裁剪命令 `node tools/lab-archive.ts --prune-before <ms> <dir>`；`18743` 专网导出新增严格脱敏代理 `GET /v1/ladder/events` 与 `GET /v1/ladder/metrics`（旧版 `403`/`404` 映射 `404`，故障返回 `503`），`127.0.0.1:18744` 开放只读 `GET /v1/shadow`（固定输出 `compactView()`、`<= 32 KiB`、零 `0x`）；`tools/lab-sync.ts` 新增带游标、2048 尾去重与 `sync_gap` 标记的增量事件拉取、`/v1/monitor + /v1/ladder/metrics + /v1/shadow` 快照留存，以及 `--watch [seconds]` / `--snapshots-only` 模式（对旧版 `403`/`404` 静默跳过）。
  3. **策略门控归因与盘后优化引擎（`src/reference-{types,replay}.ts`、`tools/lab-posttrade.ts`、`package.json`、`test/{carry-v2,carry-v35-parity,posttrade}.test.ts`）**：在保持 `CarryV2Decision.reason` 与交易决策逐位一致的前提下新增只读 `gateDetail` / `wouldPassEdge`、持久化跨重启 `recentFillSlips`（限幅 `[-1000, 1000]`）、导出 `LIVE_NVDA_REPLAY_CONFIG` 与 `simulateCarryV2` 只读 `onTrade`/`onDecision`/`collectGateSummary` 钩子；新增本地离线盘后诊断与迭代 CLI `npm run posttrade`（`tools/lab-posttrade.ts`），输出 7 大章节（数据完整性、逐笔/周期 PnL 与滑点/时延/费率/返佣归因、1s–15m Markout 衰减曲线、实盘 vs `$12×3` 回放 vs 影子三方对拍、门控拒单机会成本与 Fix-02 漏斗、美股分时段与 11 标的二期扩盘榜单、严格时间顺序 50%/50% 样本外参数扫描），强制零 `0x`/`0X` 隐私校验并拒绝写入 Git 仓库目录。

- **两轮独立只读 R3 审查闭环记录**：
  - **首轮高深度 R3 审查（`0 P0 / 3 P1 / 7 P2 / 4 P3`）**：
    - `P1-1`：未限幅的异常 `adverseSlipBp` 写入 `recentFillSlips` / `metricsView` 可致重启触发 `WRONG_STATE` 或平台侧拒收 -> 在 `src/reference-replay.ts`（`recordFillSlippage` / `exportState`）与 `ladder/engine.ts`（`recordAdverseSlip`）统一限幅 `[-1000, 1000]` 并补回归测试；
    - `P1-2`：`step()` 下单前调用 `maybeEmitStartLifecycle()` / `flushGateSummary()` / `flatten_start` 存在热路径写盘 -> 全部移至 `dispatchBatch` 之后及 `finally`（并保留 `housekeep()` / `stop()`），以桩校验 `preExchangeAppendDelta === 0`；
    - `P1-3`：空日志游标驱逐返回旧 `after` 导致每轮 `lab-sync` 重复写 `sync_gap` -> `ladder/store.ts` 空日志驱逐返回 `${bootId}:0`，`tools/lab-sync.ts` 对未推进空页抑制重复 `sync_gap`；
    - `P2-4~10`（全部在 `tools/lab-posttrade.ts`）：修正 HTTP RTT 误加 `sendMs + ackMs` 为 `ackMs`、Markout `fillAt` 优先取双腿真实成交时间、`parseSamplePoint` 优先读 `bookSource` 且默认 `'l2Book'`、`legFillGapMs` 取 `Math.abs`、0-based `rescueAttempt === 0` 正确归类、`extractShadowLedgerDelta` 兼容 `compactView()` 顶层 `symbols`、`0x`/`0X` 大小写不敏感拦截；
    - `P3-1~4`：`wantBootZero` 准确标记轮转截断、`compactView()` 指标限幅 `[-1000, 1000]`/`[0, 1000]`、`reconcile` 事件补充 `side`、兼容字符串 `qty`/`acks[].size`。
  - **二轮独立增量复审**：逐条核实上述全部 14 项关闭与回归测试覆盖，复核跨仓契约（`metricsView()` 15 键与 `compactView()` 13/23/24 键与 `trading-platform/src/service/xyz-lab.ts` 1:1 匹配），裁定 **PASS（`0 P0 / 0 P1 / 0 P2 / 0 P3`）**。

- **本地验证与回滚**：
  - **已运行（Windows 原生）**：`npm run check`（0 错）、`node --test --test-concurrency=1 "test/*.test.ts"`（**355 total / 353 pass / 0 fail / 2 skipped**，2 项为 Windows 无 POSIX 权限/符号链接既有跳过，含热路径 `P50 < 2.0ms / P95 < 3.0ms` 与 `carry-v35` 三端同源对拍）、`npm run build`（9+19 双清单校验通过，6/6 共享 `src/` 哈希一致，`channel.json` `2,605 B <= 4,096 B`，最大文件 `120.3 KiB <= 256 KiB`）、`node tools/ladder-package.ts`（通过）、`bash -n deploy/test-ladder.sh`（通过）、全部改动文件 UTF-8 LF 无 `\r`/`\0`；使用真实本机归档冒烟运行 `lab-posttrade --hours 2 --no-fetch --sweep` 验证通过且零 `0x`。未使用 WSL，未接触生产服务器或私钥。
  - **回滚基线**：`r22`（自动升级失败由方案 A 自动回滚并保持停新；主动回退以 `r22` 源码签发更高版本 `r24`）。
  - **交由主线 CI 实测**：GitHub Actions Ubuntu 24.04 四项工作流（`test`、`install`、`ladder`、`one-shot`）通过后再由发布机执行 `npm run release 23`。
