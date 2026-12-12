## 独立采集器 r6

加入专网只读的单次测时密文取回。仅允许原先指定的专网设备访问固定路径。采集器不能解密报告，平台研究室与普通回放均不显示测时交易数据。保持九文件签名分发，行情采集与回放口径不变。

- r5 原机从已签通道自动检查更新。旧仓 r4 仅需一次 [迁移](https://github.com/hxx344/xyz-io-lab/blob/main/docs/migration.md)。
- 单次手动测时程序使用独立的 live-N 标签和制品。安装、升级或重启本采集器均不会启动该程序、导入签名钱包或交易。
- 运行版以服务器回读为准。本机可运行 `npm run status`，升级前后分开统计时延和行情窗口。

[安装与使用](https://github.com/hxx344/xyz-io-lab#readme) · [证据与回退](https://github.com/hxx344/xyz-io-lab/blob/main/docs/execution-latency.md)
