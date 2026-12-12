## 独立采集器 r7

平台研究室现在可以按任次展示当前课题、最近六轮的研究发现与下一步，并分开显示回放及单次测时声明。原有回放、历史归档和九文件更新通道保持兼容。

- r5、r6 由已签通道自动检查升级。旧仓 r4 先进行一次[迁移](https://github.com/hxx344/xyz-io-lab/blob/main/docs/migration.md)。
- 仅在新版展示端主动请求时返回扩展。旧展示端继续获取原 v1 数据。原型不依赖平台交易进程，不新开端口。
- 开始、阶段切换、结束和交接分别回传。断开连接不影响本机有效计数，重送相同事件不刷新时间。研究与更新程序都不加载下单程序。

[进度回传](https://github.com/hxx344/xyz-io-lab/blob/main/docs/research-progress.md) · [安装与使用](https://github.com/hxx344/xyz-io-lab#readme)
