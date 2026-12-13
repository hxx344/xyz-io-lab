# XYZ–IO `carry-v2` 策略与采集架构升级（r18）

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

## 4. 验证清单

- `npm run check` & `npm run build`
- `node src/reference-lab.ts --self-test`
- `node --test test/carry-v2.test.ts test/stream.test.ts test/replay.test.ts test/monitor.test.ts test/capture.test.ts test/progress.test.ts test/update.test.ts test/spool.test.ts`
- 检查 9 个 `src/reference-*.ts` 文件全部 `<= 256 KiB` 且无私钥/下单代码引用。
