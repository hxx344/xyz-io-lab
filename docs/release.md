## 独立采集器 r8

已有完整 NVDA 归零回执的指定设备可在常规同步中自动取得四笔脱敏成交，分腿核对实扣和盈亏。IO 预计返佣分列自返与推荐转返，实际到账单独记录。没有凭证时实收保留未知。

- r5 至 r7 复用已有签名通道。无需改服务或手动录入。旧仓 r4 先进行一次[迁移](https://github.com/hxx344/xyz-io-lab/blob/main/docs/migration.md)。
- 原机只做固定时段的公开查询。专网只向指定设备提供回执匹配结果，回环和行情分片不含明细。单次程序、交易权限和现金风控保持隔离。
- 本机增加三种实测延迟下的费用和盈亏平衡测算。原展示基准、历史记录和有效轮数不变。

[自动对账与回放](https://github.com/hxx344/xyz-io-lab/blob/r8/docs/timing-accounting.md) · [安装与使用](https://github.com/hxx344/xyz-io-lab#readme)
