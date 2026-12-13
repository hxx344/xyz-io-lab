## XYZ–IO Lab r18

升级采集端与只读看板，引入 `carry-v2` 唯一真相源算法与 24/7 双口径影子模拟（含 130% IO 返佣与临近资费结算安全垫）：

- 采集范围扩展至 11 标的（`Expand11`）并提升落盘频率至 `250 ms`，每 60 秒异步只读采集 `xyz/io` `metaAndAssetCtxs`（标记价、预言机价、资金费率与逐仓标记），以 `0 ms` 事件流驱动实时影子引擎；
- 新增专网只读端点 `GET /v1/shadow` 与原子持久化快照 `shadow-v1.json`，在 `/monitor` 页面展示保守（`0.864 bp + 150 ms`）与理想（`0.8208 bp + 0 ms`）双账本实时对照及资费安全垫状态；
- `publicExecution` 向后兼容 `r11`、`percentile-v1` 与 `carry-v2`（最多 5 档、负套息平仓底线与准备延迟统计），回环 `/v1/progress` 严格冻结不变；
- 同步产出独立实盘执行器 `nvda-ladder.sh`（`carry-v2`：`< 3 ms` 下单准备热路径、非阻塞风控、临近资费结算安全垫与持仓过结算，支持 `r11`/`r17` 双基线升级与回滚，供管理员手工评估升级）；
- `--self-test` 增加 `carry-v2` 离线确定性自检，全部 9 个 `src/` 文件继续保持严格只读且远小于 `256 KiB`。

[carry-v2 升级说明与回滚方案](https://github.com/hxx344/xyz-io-lab/blob/r18/docs/carry-v2.md)
