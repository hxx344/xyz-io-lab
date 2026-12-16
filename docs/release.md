## XYZ–IO Lab r25

NVDA 实盘的开仓、加仓与普通止盈要求两腿行情的交易所时间戳完全一致。两条消息可以先后到达。错时帧不会触发普通委托，取价回退到 REST 快照时也会再次核对。0 ms 指两腿源时间差，行情传输与成交仍有延迟。

保留现有持仓、止盈目标、限价缓冲与风险处置。紧急减仓、止损、持仓超时、人工清仓和单腿追平仍走原路径。普通交易机会可能减少。实盘对齐回放沿用相同条件，多标的研究影子的默认设置不变。

已启用自动更新的主机沿用原签名通道。r23 上仍有待结清周期时，请按[核账交接说明](https://github.com/hxx344/xyz-io-lab/blob/r25/docs/ladder-settlement.md)使用本版附件。

[策略说明](https://github.com/hxx344/xyz-io-lab/blob/r25/docs/carry-v2.md) · [升级与回滚](https://github.com/hxx344/xyz-io-lab/blob/r25/docs/ladder-autoupdate.md)
