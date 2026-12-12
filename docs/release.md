## XYZ–IO Lab r11

新增七个品种的滚动价差带和原型专网看板。指定取数电脑在采集地址访问 `/monitor`。自动更新依然只更新九个只读文件。

- 独立附件 `nvda-ladder.sh` 仅供原机管理员单独安装。交易需要独立钱包授权和空仓检查。首次授权后，符合条件即自动实盘交易。
- 首版 NVDA 双向三档，每档每腿上限 12 USDC，单侧累计开仓上限 36 USDC，现金累计亏损达到 1 USDC 停新。异常或单腿时可能仍有敞口。
- [运行、限制与回退](https://github.com/hxx344/xyz-io-lab/blob/r11/docs/ladder.md) · [完整说明](https://github.com/hxx344/xyz-io-lab#readme)
