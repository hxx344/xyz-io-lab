# NVDA 单次测时的 1 倍设置（live-2，R3）

## 行为

原机管理员在专门授权后手动使用 `--nvda-one-1x`。仅允许现有统一账户的 XYZ 与 IO 两盘 NVDA 在原有全仓或逐仓模式下设置为 1 倍。已为 1 倍跳过。公开地址、代理归属、空仓空单、近期成交、资金费窗口、交易额度、有效行情与旧进程状态仍需核实。公开预检仅估计可行性。配置动作与订单使用同一签名进程和严格递增的序号，分别留存可核实的阶段，禁止把账户配置当作委托或成交。

每腿最多一次配置写入。改变配置前核对双侧空仓、空单及两侧当前模式，原子持久化意图并再次核实授权。收到响应后按原模式和 1 倍目标逐腿回读。超时只能做有界只读复核，配置不明或任一模式改变都不允许入场。临近入场重新读取两侧实际设置、仓位、挂单和可用余额，符合约束后才执行原单次往返，每腿委托名义额上限为实时可用额的 1.5%，累计亏损达到 1 USDC 停新。单腿异常只撤本轮余单和减本轮已核实的敞口。

## 影响面与失败

发布包独立于常驻原型。延续 live-1 的 root 独占导入标志、运行身份、服务名和订单账本。已经占用的资格不能恢复。锁定配置状态前不能发送设置指令。进程中断后无第二次导入、重复写入或开仓路径。若仅一边设置成功，保留其 1 倍设置并停止，不自动把杠杆改高。任何不确定状态需保留原机记录并人工检查。状态确认失败不会自动重新签名。回退时停用本手动入口，既有设置和记录原样保留，禁用定时触发和自动回滚账户设置。

## 文件与验证

改动限定在 `live/` 的 API 签名、公开信息、签名前后状态校验、单次账本、测时分类和临时进程，手动打包脚本、模拟夹具、相关用例及文档。Windows 原生独立签名向量、混合模式、请求额度、同批上限、超时、回读冲突、撤销、并发与崩溃覆盖。固定差异独立审查后，Ubuntu CI 实测隔离、导入次数、旧参数与新参数。单独核实 live-2 制品后才由管理员手动启用。

[交易所账户设置](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/exchange-endpoint#update-leverage) · [官方 SDK](https://github.com/hyperliquid-dex/hyperliquid-python-sdk/blob/master/hyperliquid/exchange.py) · [签名约束](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/signing) · [请求预算](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api/rate-limits-and-user-limits)
