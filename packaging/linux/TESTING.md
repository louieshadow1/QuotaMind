# Linux x64 桌面版实测

## v1.11.0 双账户与启动器

2026 年 12 月 31 日在隔离的 Debian 13 x86-64 虚拟机中验证 [v1.11.0 便携包](https://github.com/louieshadow1/QuotaMind/releases/tag/v1.11.0)。测试环境仅启用本机回环网络，使用包内 Node.js 24.24.0。校验归档和解压后的 53 个文件，确认 SQLite、Zstandard 和 WebSocket 可用。

- 7 项 DeepSeek 测试覆盖旧版记录、重复账户、登录态失效、按日汇总、分账户导入、存档重试和环境变量。平台使用模拟响应，未连接真实账户。
- 4 项启动器测试覆盖运行时检查、快捷方式、重复启动、端口占用、异常恢复及停止。桌面模式不会自动使用两个账户的环境凭据。
- 校验、解压和启动步骤见[使用说明](README.md)，校验值见[发行清单](https://github.com/louieshadow1/QuotaMind/releases/download/v1.11.0/SHA256SUMS.txt)。

## v1.10.0 及更早版本的实测记录

2026 年 12 月 28 日在 Debian 13 x86-64 上测试。使用 [v1.10.0 便携包](https://github.com/louieshadow1/QuotaMind/releases/tag/v1.10.0)随附的 Node.js 24.24.0。桌面模式通过本机浏览器打开面板。[启动、退出与打包方法](README.md)

## 为什么随包提供 Node.js 24

| 测试版本 | Node.js | 通过 | 跳过 | 失败 |
| --- | --- | ---: | ---: | ---: |
| [引入 Linux 启动器前](https://github.com/louieshadow1/QuotaMind/commit/5213bddc12899c13450ef6fa6dd7b26126f022eb) | 20.19.2 | 417 | 14 | 0 |
| 同一提交 | 24.24.0 | 431 | 0 | 0 |
| [Linux 预发布版](https://github.com/louieshadow1/QuotaMind/releases/tag/linux-x64-preview-20261228) | 20.19.2 | 423 | 14 | 0 |
| [Linux 预发布版](https://github.com/louieshadow1/QuotaMind/releases/tag/linux-x64-preview-20261228) | 24.24.0 | **437** | **0** | **0** |
| v1.10.0 | 24.24.0 | **437** | **0** | **0** |

本次系统自带的 Node.js 20 缺少内置 SQLite、Zstandard 和 WebSocket，部分会话、Claw 账本和 Go 压缩日志测试跳过。两种运行时均在独立临时目录复测，结果与初测一致。源码根目录可用 `node --test --test-concurrency=2` 复现自动化测试。便携包不包含测试目录，可用 `bash start.sh --check` 检查运行时。

## 实机检查

以下为 Linux 预发布版在 Firefox ESR 153.7 和本机服务上的检查记录。正式版另外验证了解压、启动、重复启动和停止。

- 通过 GIO 启动桌面快捷方式，用 Firefox 无头模式打开面板。写入模拟会话后，总览显示 1,234 个 Token。
- 对照本地 Codex 会话与独立脚本，按响应标识去重后的累计值一致。测试目录中没有真实登录文件，检查时未检测到上游查询。
- 重复启动复用端口，停止后服务退出。预设端口被占用时，启动器改用空闲端口。模拟异常退出后重启，配置仍然保留。
- 新增 4 项 Linux 启动器测试，另加 2 项回归测试，覆盖关闭 Codex 后仍查询账号、Gemini 网页版备用账号用量误显为零的问题。另修复了侧栏标题换行。

## 下载校验与范围

将 `QuotaMind-Linux-x64.tar.gz` 和同名 `.sha256` 文件下载到同一目录，运行 `sha256sum -c QuotaMind-Linux-x64.tar.gz.sha256`。也可从[v1.10.0 校验清单](https://github.com/louieshadow1/QuotaMind/releases/download/v1.10.0/SHA256SUMS.txt)核对文件名和 SHA-256。

压缩包中 51 个应用文件与发布源码逐项一致，另含 Node.js 可执行文件和许可证，均与[对应的 Node.js 发布归档](https://nodejs.org/dist/v24.24.0/)一致。包内没有用户数据目录、登录文件或测试日志。

测试未覆盖真实账号登录、线上余额、官方同步或 Windows 托盘。只在上述 Linux x86-64 环境做过桌面实测，其他发行版、ARM 和 musl 环境未验证。
