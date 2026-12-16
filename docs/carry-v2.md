# XYZ–IO `carry-v2` 策略与采集架构升级（r18）

## r25 · NVDA 实盘双腿源时间对齐（R3）

**行为。** NVDA 实盘和对应回放预设将 `syncSkewMs` 从 750 改为 0。普通开仓、加仓和止盈只接受 XYZ 与 IO 的交易所源时间戳完全相同的盘口。即使两次消息在本机收到的时间不同，也可以配对。错时帧不初始化公允基差、不累计确认，也不打断已有效的确认。组单前复核实际取价的两腿时间，覆盖 WebSocket 与 REST 回退。过期、缺腿、深度和仓位保护继续生效。

**影响。** 保留原有持仓和已持久化的估计器、熔断及结算状态。普通交易机会可能减少，长时间没有同步行情时可能延后止盈。逐仓风险减仓、硬止损、持仓超时、人工清仓和单腿追平仍遵循各自的风险控制，不等待同毫秒。其他交易参数、通用研究与多标的影子默认值不变。历史回放复现旧版时显式指定 `syncSkewMs: 750`。

**采样与重启。** 错时更新仅推进去重所需的源时间水位，不能缩短下一个同步样本的衰减间隔。连续 30 分钟以上没有同步样本时重新预热。若重置后在首个同步样本之前触发紧急退出，沿用原有保存时机与账本格式，保存空估计器和独立风控状态。重启后保留同向冷却和滑点记录，不复用重置前的均价。升级冻结、停新及清仓的写入限制不变。

**失败与回滚。** 找不到同步报价就等待后续行情，不用旧价拼凑。沿用[签名升级和失败回退](ladder-autoupdate.md)。升级失败保留原账本与暂停状态，已发布后如需撤回，用递增版号恢复 r24 规则，不重写标签、不回填账本。

**文件。** `src/reference-replay.ts`、`ladder/strategy.ts`、`ladder/engine.ts`、`tools/ladder-update.ts`、`test/ladder.test.ts`、`test/carry-v35-parity.test.ts`、本文、发布说明与审查记录。

## 1. 背景与行为变化

`r17` 的静态 1 小时经验分位（`percentile-v1`）存在两大结构短板：
- 在 1 小时窗口内以单侧 1k 深度正分位定档，缺乏跨期公平基差与波动自适应，同时把 IO 130% 返佣（80% 自返 + 50% 推荐）剥离在决策之外，导致绝大部分可执行边际被过度保守的 `4 bp` 费用线拒之门外；
- 未接入实时资金费率与临近整点结算节奏，容易在负套息整点前逆势开仓或在正套息整点前过早平仓错失整点资费。

`r18` 引入只读纯算法引擎 **`carry-v2`** 作为采集端影子模拟、离线回测与独立实盘执行器的唯一真相源：

1. **核心数学与风控定义（`src/reference-replay.ts`）**：
   - **因果公平基差与尺度**：严格无前视（先决策、后更新）时间衰减 EWMA `fairBasisBp` 与 `MAD` 尺度 `sigmaBp = max(1.0, 1.4826 * mad)`（半衰期 `240 min`，预热 `30` 样本且跨 `5 min`，仅在 `l2_conflict` 或 `>30 min` 断流时全量重置，单帧 `stale` 不重置）。
   - **双口径成本模型**：单边基准费率 `f = 0.864 bp`（保守含滑点/延迟对标 `150ms`）与 `0.8208 bp`（理想对照 `0ms`）；往返现金成本 `4f = 3.456 bp`，计入 130% IO 返佣后净成本 `2f(2 - 1.30) = 1.2096 bp`。
   - **临近资费结算安全垫（`carryV2FundingCushion`）**：
     - 距整点 `25 → 15 min` 线性开启 `wSettle`，`settleCushionBp = clamp(wSettle * c_d, -4.0, +4.0)`；
     - 与长周期套息折现 `kappaBp = clamp(8 * c_d, -3.0, +3.0)` 按同号不重复计入（正取 `max`、负取 `min`）直接参与开仓净边际与纯现金底线（`-0.5 bp`）；
     - 末 `15 min` 持有正套息仓（`c_d > 0.15 bp/h`）时将平仓目标抬高 `imminentFundingBp` 暂留收息（状态 `holding_for_funding`）；持负套息仓（`c_d < -0.15 bp/h`）则降低平仓目标最多 `2.0 bp` 提前避费离场。
   - **低延迟同步确认与执行风控**：
     - 双腿同步（`skew <= 600 ms`）默认 `confirmFrames = 2`、零人工延时（`minConfirmMs = 0`），强偏离（超出开仓线 `>= 2.0 bp`）支持单帧快确认；双腿错时 `> 600 ms` 强制跨帧且持续 `>= 600 ms` 过滤伪脉冲；
     - LIFO 最多 `5` 层、单品种保证金上限 `25%`、动态手数 `clamp(0.70 * BBO_IO_USD, $10, $100)`、IO 1k 穿档保护 `<= 4.0 bp`；
     - 熔断（`cbThreshold = 4` / `60s` 窗 / 退避 `15s → 60s → 300s`）仅由真实单腿折损或预言机拒单触发，绝不因常规 IOC 零成交误熔断；
     - 强平距离守卫（`<12%` 停新、`<8%` 减仓）仅作用于逐仓（`isolated / noCross`）标的，绝不误伤全仓标的。

2. **采集与只读看板升级（`src/reference-stream.ts`、`src/reference-capture.ts`、`src/reference-lab.ts`）**：
   - `startStream` 新增第 6 可选参数 `{ symbols?, sampleIntervalMs?, context?, onBook? }`，缺省调用 100% 保持原 7 标的 + `1000 ms` 行为；
   - 主采集扩展至 `Expand11`（`NVDA, DRAM, SNDK, EWY, MU, SOXL, NBIS, SKHX, GOOGL, META, AAPL`）、`250 ms` 落盘，每 `60 s` 异步只读拉取 `xyz/io` `metaAndAssetCtxs` 填充 `aIndex/bIndex` 与可选扩展字段（`aMark/bMark/aFund/bFund/aBid0Sz/aAsk0Sz/bBid0Sz/bAsk0Sz/ctxAt`），并通过 `0 ms` `onBook` 驱动 24/7 双口径影子引擎；
   - 新增专网只读端点 `GET /v1/shadow`（受 `authorized()` 保护、`<= 32 KiB`、无 `0x`）与 `<16 KiB` 原子快照 `shadow-v1.json`，在 `/monitor` 页面展示 `carry-v2` 实时影子面板；
   - `publicExecution` 与 `readExecution`（`16 KiB` 上限）三代向后兼容 `r11`、`percentile-v1` 与 `carry-v2`；
   - `--self-test` 增加零网络确定性 `carry-v2` 费率/安全垫/影子闭环自检。

## 2. 影响面与冻结边界

| 接口 / 路径 | 影响 | 保障措施 |
| --- | --- | --- |
| `src/` 9 文件签名自动升级通道 | 修改 `reference-types.ts`, `reference-replay.ts`, `reference-stream.ts`, `reference-capture.ts`, `reference-lab.ts` | 全部纯只读、零密钥/零下单、每文件 `< 80 KiB`（远低于 `256 KiB` 门槛） |
| `GET /v1/progress`（端口 `18744` & `18743`） | **零变更（严格冻结）** | 维持精确 7 标的 `LAB_SYMBOLS` 与既有 JSON 键集合，不破坏 `trading-platform` 的 `exactSecretKeys` 校验 |
| `GET /v1/bands`、`GET /v1/index` | 向后兼容 | `/v1/bands` 保持 7 标的；`/v1/index` 遥测超 `30 KiB` 自动剥离 `comparison` 兜底 |
| `GET /v1/shadow` | 新增专网只读 | 仅 `18743` 对端可读，回环 `18744` 返回 `403`，不含任何 `0x` 地址或凭据 |
| 分片文件 `*.jsonl.gz` | 兼容扩展 | `KINDS` 仍为 6 种，新字段仅作为 `sample` 可选属性写入，旧工具可无损读取 |
| `GET /v1/ladder` -> `publicExecution` | 向后兼容扩展 | 原 `r11` 与 `percentile-v1` 校验逻辑一字未松动，`carry-v2` 走独立白名单投影 |

## 3. 失败模式与回滚方案

1. **上线门禁**：自动更新器在切换前必须通过 `node src/reference-lab.ts --self-test`、签名验真与首样本封口检查；任何启动异常或首样本未封口都会由 `capture-good.json` 自动回退至已验证的 `r17`。
2. **上下文/影子隔离**：
   - `metaAndAssetCtxs` 轮询独立 `8s` 超时、失败静默跳过，5 分钟自动过期，绝不阻塞 WebSocket；
   - `shadow.onTick`、`shadow.onGap`、`shadow-v1.json` 读写全部 `try/catch` 隔离，任何异常不影响主采集分片落盘与 `/v1/progress`；
   - 损坏的 `shadow-v1.json` 启动时静默忽略并以空账本重启，不写入分片目录之外。
3. **版本回滚**：若 `r18` 在服务器实跑中出现非预期回归，只需以 `r17` 的 9 个 `src/` 文件按单调递增版本号重新签名发布 **`r19`**（因自动更新器拒绝降级版本号），无需停机或手工干预服务器，历史分片与 `progress-v1.json` 全部向前兼容。

## 4. 算法迭代升级：`carry-v3.5`（保持线协议 `policy = 'carry-v2'` 兼容）

为解决旧版 `carry-v2`（240m 慢锚、5 层死扛、8h 虚账套息抵扣、`5/6bp` 窄限价触发单腿中止与缺乏止损/老化机制）在连续实盘中的僵尸仓与回撤风险，引擎唯一真相源 `src/reference-replay.ts` 升级至 **`algoVersion = 'carry-v3.5'`**，同时严守既有线协议与平台白名单零破坏：

1. **核心策略变更（冻结参数，三端同源）**：
   - **连续时间无偏因果估计器**：半衰期由 `240 min` 收紧至 **`60 min`**（`fairNum/fairDen`、`madNum/madDen`、`baNum/baDen`，`minSigmaBp = 0.8`，预热 `30` 同步样本且跨 `3 min`），仅在双腿同步帧（`skewMs <= 750 ms`）更新，异步帧跳过且不清零确认计数。
   - **纯因果微结构准入（无标的硬编码黑名单）**：开仓限制 `baB <= 6.0 bp`、`baRt <= 10.0 bp`、`baRt <= 2.0 × normalBa`、双腿 `slip1k <= 4.5 bp`、`walk <= 2.0 bp`、双腿顶档可吃量 `0.42 × min(xyzBboUsd, ioBboUsd) >= clipMinUsd`。
   - **反 Lead-Lag 确认与入场门槛**：彻底废除 1 帧 `fastConfirm`，开仓强制 `openConfirmFrames = 2` 且跨 `>= 500 ms`（严格要求 `advanced` 新源时间帧推进，重复帧不计数；确认期内中价跳动 `> 8 bp` 重置）；门槛 `max(exitHalfBa + 2.4, 1.2 * sigma) + count * 1.0`，叠加整点前 `6 min` 静默保护（`effCarry >= 1.0 bp/h` 例外）与负套息（`< -0.15 bp/h`）禁止加层。
   - **高纯现金平仓与完备风控**：彻底废除 8h 虚账套息抵扣与 `holding_for_funding`；首层平仓毛利+已结资费目标 **`4.8 bp`**（覆盖 `3.456 bp` 纯现金往返费），按正/负套息差异化衰减（`0.30 / 0.70 bp/h`，底线 `1.2 / 0.2 bp`），保留末 `15 min` 负套息提前让利（上限 `2.0 bp`）；新增确认制 **MTM 硬止损**（`-15 bp`，观察期 `>= 0.15 h`，3 帧/`2000 ms` 确认，止损后同向冷却 `5 min`）与 **库存老化退场**（正套息 `8 h` / 中性负套息 `4 h`，2 帧/`250 ms` 确认）；单标最多 `3` 层、`2×` 跨所保证金单标 `<= 30%` / 全组合 `<= 90%`。
   - **`Fix-02` 动态 IOC 限价带宽与成交后逆向滑点保护**：统一由 `carryV2DynamicLimitBps()` 输出常规 `11–18 bp`（`clamp(max(11, baRt + 2.5), 11, 18)`）、紧急态（`liqguard`/`mtm_stop`/`time_stop`）`20 bp`，消除平行跳价导致的单腿中止；成交后以 `totalAdverseSlipBp = xyzSlipBp + ioSlipBp`（平行跳价正负抵消为 `0 bp`）喂入 `recordFillSlippage()`，单笔 `> 10 bp` 或滚动 3 笔均值 `> 6 bp` 触发三级熔断（`30s → 120s → 300s`，映射既有 `'circuit'`），`recordCleanFill()` 仅重置 `cbStage = 0` 不清空滑窗。
2. **协议与持久化兼容**：
   - `18744/v1/progress` 冻结零改动；`18745/v1/ladder` 保持 `rolling.policy = 'carry-v2'` 与既有白名单键/原因；`/v1/shadow`、`shadow-v1.json`、`state.json` 标注 `algoVersion: 'carry-v3.5'`；
   - `shadow-v1.json` 升级拒绝旧无 `algoVersion` 快照以防混账，11 品种×3 层满载双账本序列化 `< 10 KiB`（远低于 `16 KiB` 上限）；`state.json` 的 `CarryV2EstimatorPersisted` 新增字段全部可选，向前/向后双向兼容升级与回滚。

## 5. 验证清单

- `npm run check` & `npm run build`
- `node src/reference-lab.ts --self-test`
- `node --test test/carry-v2.test.ts test/strategy-replay.test.ts test/stream.test.ts test/replay.test.ts test/monitor.test.ts test/capture.test.ts test/progress.test.ts test/update.test.ts test/spool.test.ts`
- 检查 9 个 `src/reference-*.ts` 文件全部 `<= 256 KiB` 且无私钥/下单代码引用。
