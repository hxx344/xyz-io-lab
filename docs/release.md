## XYZ–IO Lab r19

`carry-v2` 独立实盘执行器 `nvda-ladder.sh` 紧急生产热修，修复线上实测发现的两项 P0 缺陷并补齐 `r18 -> r19` 无缝升级支持（采集端与只读看板 `src/` 全部 9 个文件严格保持不变）：

- 修复 `ladder/engine.ts` 中 `enrichTick()` 注入 `cachedContext` 时返回浅拷贝对象导致 `ladder/run.ts` `WeakMap` 行情世代校验（`api.valid`）全部失效并静默丢弃行情（`samples: 0`）的 P0 缺陷：所有 `api.valid` 校验及 `sendHot` 入参统一使用原始 `rawTick` 引用，保留不可变 enriched `tick` 供展示与 `carry-v2` 决策使用；
- 修复后台缓存保鲜超额消耗 Hyperliquid `1,060 / 60.1 s` 滚动请求权重触发 `reason: "quota"` 阻断下单的 P0 缺陷：按实测请求权重错峰调优各刷新周期（`verify` / `markets` 180 s、`account` 16 s 含 RTT 宽容窗、`funds` 61 s 且满仓跳过、`context` 65 s、`quiet` 25 s，保留发单后立即 `refreshFunds(true)` 与 `external` 自愈），新增当前整点 `settle()` 结果缓存避免跨整点持仓重复查 `userFunding`，并为非关键刷新与账户刷新设置 `waitFor(600)` / `waitFor(280)` 保护门限，360 s 压测（含主钱包 160 权重 `agentExpiry`、跨 UTC 整点三层持仓与 `ceil(rows/20)` 附权）全程为前台发单保留 `waitFor(400) === 0`；
- `deploy/ladder.sh` 新增正式 `r18` 基线校验哈希（`backup=$app.r18`，`prior_policy=carry-v2`），支持从 `r11`、`r13–r17` 或 `r18` 原位无缝升级与失败自动回滚，保留既有授权与账本。

[carry-v2 升级说明与回滚方案](https://github.com/hxx344/xyz-io-lab/blob/r19/docs/carry-v2.md)
