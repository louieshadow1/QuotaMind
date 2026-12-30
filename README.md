<h1 align="center">额度一念<br><sub>QuotaMind</sub></h1>

<p align="center">
  <strong>还剩多少额度？什么时候重置？</strong><br>
  在本机查看 Google Antigravity、Gemini 网页版、Codex、OpenCode Go 和 DeepSeek 的额度与 Token 用量。
</p>

<p align="center">
  <strong><a href="https://raw.githubusercontent.com/louieshadow1/QuotaMind/main/docs/media/QuotaMind-demo.zip">离线演示</a></strong> ·
  <a href="#windows-安装版">Windows&nbsp;x64</a> ·
  <a href="#linux-桌面启动">Linux&nbsp;x64</a> ·
  <a href="README.en.md">English</a>
</p>

[![额度一念实机总览。左侧是各账号的剩余额度，右侧对比五个来源的 Token 用量。](docs/media/quotamind-live-overview.png)](docs/media/quotamind-live-overview.png)

<p align="center">Windows 实机截图 · 账号与用量均为示例 · <a href="#实机界面">看分账、趋势和小窗</a></p>

<p align="center">
  <a href="#从源码运行">源码启动</a> ·
  <a href="#实机界面">实机截图</a> ·
  <a href="docs/gallery.md">功能图解</a> ·
  <a href="docs/usage.md">使用手册</a>
</p>

**先试一次。** [下载演示 ZIP](https://raw.githubusercontent.com/louieshadow1/QuotaMind/main/docs/media/QuotaMind-demo.zip)，解压后用浏览器打开 `QuotaMind-demo.html`。点一下 Codex，客户端从 4 次变成 5 次。再点 Deep Research，只有 Gemini 网页端的研报次数会增加。演示可离线使用，支持中英文，无需账号、密钥或 Node.js。[查看演示源码](docs/demo.html)

> **[v1.11.0 正式版](https://github.com/louieshadow1/QuotaMind/releases/tag/v1.11.0)** 已发布。[Windows 安装版](#windows-安装版) 和 [Linux 便携版](#linux-桌面启动) 都支持 DeepSeek 双账户。截图和演示使用示例数据。

## 本次更新

**DeepSeek 现在可以同时查看两个账户。** 升级后，已有登录态和历史记录保留在「原账户」。打开「管理 → 来源设置 → DeepSeek 平台」，在「账户 2」填入另一个账户的 `userToken`，点击「保存并同步」。只用一个账户时无需操作。

「账户额度」分别显示余额和近期 API 用量。总览和每日统计会把两个账户的用量相加。导入 CSV 或 JSON 时请选对账户，同一账户同一天重复导入，各项数值保留较大值。[查看设置和统计规则](docs/usage.md#34-deepseek-平台)

## 反重力模型路由

在 **Google Antigravity（谷歌反重力）** 的同一段对话里更换编排器模型，额度一念按每次请求实际经过的路由统计。切换模型本身不会增加次数。

| 同一段对话中的操作 | 反重力原生 | Codex | OpenCode Go |
| --- | ---: | ---: | ---: |
| 用原生模型提问 | 1 | 0 | 0 |
| 换成 Codex 再问一次 | 1 | 1 | 0 |
| 换成 OpenCode Go 追问 | 1 | 1 | 1 |
| 切回原生模型并发出请求 | **2** | **1** | **1** |

四条记录齐全时合计四次。已识别的外部路由会从原生用量中扣除。在「总览 → 反重力分账与核对」查看每条路由的请求数和 Token。[了解识别规则](docs/usage.md#35-google-antigravity)

**Gemini 网页版单独记账。** 按 Google 账号分别记录对话、Deep Research 和图像生成次数。网页 Token 为本机估算，官网余量另列。[手动补记或启用同步](docs/usage.md#36-gemini-网页版)

## 实机界面

以下截图来自在 Windows 上运行的 **QuotaMind v1.10.0**。账号、额度和用量均为演示数据。点击图片可查看原图。

**反重力和 Gemini 网页版各用了多少？** 在「管理 → 账户额度」里，左边看反重力的两个算力池，右边看 Gemini 官网余量和本地记录的对话、研报、图像次数。

[![反重力的 5 小时和 7 天额度，与 Gemini 网页版官网余量和本地计数并排展示](docs/media/quotamind-live-google.png)](docs/media/quotamind-live-google.png)

**换了编排器模型，请求算在哪儿？** 展开「总览 → 反重力分账与核对」。图中 36 次走 Codex，24 次走 OpenCode Go，338 次走反重力原生。下方可以核对 Go 用量归到了哪个订阅。

[![反重力按 Codex、OpenCode Go 和原生路由分列请求次数与 Token，下方按订阅核对合计](docs/media/quotamind-live-routes.png)](docs/media/quotamind-live-routes.png)

**哪天用得最多？** 「用量趋势」里的柱状图按来源拆分每日用量，虚线是 7 日均线。下方环形图可以在所选时段和累计用量之间切换。

[![近 30 天每日用量、7 日均线和五个来源的用量占比](docs/media/quotamind-live-trends.png)](docs/media/quotamind-live-trends.png)

<details>
<summary><strong>展开查看 OpenCode Go 多订阅和独立额度小窗</strong></summary>

在「管理 → 账户额度」切换订阅，分别看 5 小时、每周和每月的剩余额度、重置时间及模型用量排行。

[![两个 OpenCode Go 订阅、三种额度窗口和模型用量排行](docs/media/quotamind-live-quota.png)](docs/media/quotamind-live-quota.png)

点击侧栏底部的小窗按钮，把常用账号的余量和下次重置时间留在桌面上。

<p align="center"><a href="docs/media/quotamind-live-widget.png"><img src="docs/media/quotamind-live-widget.png" alt="独立额度小窗显示 Codex、OpenCode Go、反重力和 Gemini 网页版的余量" width="330"></a></p>

</details>

## 从源码运行

推荐 **Node.js 24**，支持读取反重力本机 SQLite 会话。基础功能需要 Node.js 20 或更高版本。前端已随源码提供，无需 `npm install`。

```sh
git clone --depth 1 https://github.com/louieshadow1/QuotaMind.git quota-board
cd quota-board
node server.mjs
```

没有 Git 也可以[下载 main 源码 ZIP](https://github.com/louieshadow1/QuotaMind/archive/refs/heads/main.zip)，解压后在目录里运行 `node server.mjs`。

1. 在同一台电脑打开 [127.0.0.1:8799](http://127.0.0.1:8799)。Windows 也可双击 `start.cmd`，macOS 和 Linux 可运行 `bash start.sh`。
2. 到「管理 → 来源设置」先启用一个常用来源。要比较两个 Google 来源，请分别启用「Google Antigravity（客户端）」与「Gemini 网页端」。
3. 回到「总览」查看用量，在「管理 → 账户额度」查看可用额度和重置时间。终端中按 `Ctrl+C` 可停止服务。

端口被占用时，改用 `node server.mjs --port 8800` 并打开 [127.0.0.1:8800](http://127.0.0.1:8800)。[启动与网络排错](docs/usage.md#8-排错)

### Linux 桌面启动

[下载 Linux x64 便携包](https://github.com/louieshadow1/QuotaMind/releases/download/v1.11.0/QuotaMind-Linux-x64.tar.gz) · [SHA-256 校验文件](https://github.com/louieshadow1/QuotaMind/releases/download/v1.11.0/QuotaMind-Linux-x64.tar.gz.sha256) · [v1.11.0 发行说明](https://github.com/louieshadow1/QuotaMind/releases/tag/v1.11.0)

已在 **Debian 13 x86-64** 实测，内含 Node.js 24，无需运行 `npm install`。需要 glibc、Bash、flock 和桌面浏览器。把上面两个文件下载到同一目录，校验通过后再解压启动。

```sh
sha256sum -c QuotaMind-Linux-x64.tar.gz.sha256 &&
tar -xzf QuotaMind-Linux-x64.tar.gz &&
cd QuotaMind-Linux-x64 &&
bash start.sh --desktop
```

也可在解压后双击「启动额度一念.sh」并选择运行。首次以桌面模式启动时，面板只读取本地用量。要查询真实额度，请到「管理 → 来源设置」添加账号。重复启动会打开同一个面板。关掉标签页后服务仍会运行，双击「停止额度一念.sh」或在同一目录运行 `bash start.sh --stop` 可退出。

从源码使用桌面模式时，先运行 `bash start.sh --check` 检查系统 Node.js，再运行 `bash start.sh --desktop`。桌面数据默认保存在 `~/.local/share/quotamind/data/`，与上方普通源码启动方式分开。[启动与数据目录](packaging/linux/README.md) · [Debian 实测结果](packaging/linux/TESTING.md)

### Windows 安装版

[下载 Windows x64 安装包](https://github.com/louieshadow1/QuotaMind/releases/download/v1.11.0/QuotaMind-Setup.exe) · [SHA-256 校验清单](https://github.com/louieshadow1/QuotaMind/releases/download/v1.11.0/SHA256SUMS.txt) · [v1.11.0 发行说明](https://github.com/louieshadow1/QuotaMind/releases/tag/v1.11.0)

安装包内含 Node.js 24，未做数字签名。下载后在 PowerShell 运行 `Get-FileHash .\QuotaMind-Setup.exe -Algorithm SHA256`，与校验清单中的同名文件核对。确认一致后，双击安装包运行。

<details>
<summary>如何覆盖安装旧版并保留本机数据</summary>

先备份原安装目录的 `data/`，退出托盘程序或按 `Ctrl+C` 停止终端版。使用默认目录时选「是」，沿用 `%LOCALAPPDATA%\quota-board`。自选目录时选「否」，找到原来包含 `server.mjs` 与 `package.json` 的目录。安装后从开始菜单打开「额度一念」。

</details>

## 支持哪些来源？

| 来源 | 可以查看 | 需要准备 |
| --- | --- | --- |
| [Google Antigravity](docs/usage.md#35-google-antigravity) | 模型路由、请求次数、Token、5 小时和 7 天额度池 | 可读的本机会话。余量需要 `agy usage` 或兼容采样 |
| [Gemini 网页版](docs/usage.md#36-gemini-网页版) | 多账号对话、研究、生图、估算 Token 与官网额度 | 手动记账或可选同步脚本，注意核对账号索引 |
| [Codex / ChatGPT](docs/usage.md#32-codex--chatgpt) | 多账号额度、重置时间与用量 | 本机 Codex 登录态或单独添加账号 |
| [OpenCode Go](docs/usage.md#33-opencode-go) | 多订阅额度和模型用量 | Go API Key。归集本机用量还需匹配路由和可读日志 |
| [DeepSeek](docs/usage.md#34-deepseek-平台) | 最多两个账户，分别显示余额、累计消费和 API 用量 | 每个账户各自的平台登录态 |
| [中转站](docs/usage.md#3-配置每个来源) | 账户余额或令牌额度 | New API、Sub2API 或自定义 HTTP JSON 配置 |

[按日和来源看趋势](docs/media/quotamind-trends.png) · [把额度放进独立小窗](docs/media/quotamind-widget.png) · [比较反重力算力池](docs/media/quotamind-pools.png) · [导入历史](docs/usage.md#5-查看历史与导入) · [17 秒介绍片](docs/media/quotamind-demo-17s.mp4)

## 关于隐私和安全

- 服务默认监听 `127.0.0.1`。配置、令牌、用量历史和登录快照可能保存在本机 `data/`，有文件访问权限的其他程序也可能读到。请单独备份重要记录。
- 查询真实额度时会向所选平台或中转站发送必要的请求与凭据。请只配置可信地址。Gemini 同步脚本含本机同步令牌，请勿分享。
- 官方余量、本机统计、估算和历史快照可能覆盖不同时间段。空值可能是没有可读记录，账单以服务商为准。[安全说明](SECURITY.md)

## 常见问题

**有余量，为什么次数是空的？** 余量和请求明细来自不同数据源。先检查来源设置、账号和日志可读性。反重力用户还要核对 Node.js 版本与本机 SQLite 会话。[查看排错](docs/usage.md#8-排错)

**能在手机上用吗？** 手机可以查看[功能图](docs/gallery.md)。正式应用在电脑本机运行，目前没有原生手机应用。桌面各平台的实际登录与托盘行为尚未全部实机验证。

**首次引导跳过了怎么办？** 在「管理 → 使用说明」里重新打开介绍。可在「管理 → 来源设置」随时添加来源。

## 反馈与参与

如果它帮你发现了哪条路由在消耗额度，欢迎点页面顶部的 **Star**。希望接入新平台？[告诉我们来源和你想看到的数字](https://github.com/louieshadow1/QuotaMind/issues/new?template=feature_request.yml)。[报告问题](https://github.com/louieshadow1/QuotaMind/issues/new?template=bug_report.yml) 时请删去邮箱、密钥、个人用量和同步脚本。

[参与开发](CONTRIBUTING.md) · [变更记录](CHANGELOG.md) · [架构](docs/architecture.md) · [设计原则](docs/principles.md) · [开发与测试](docs/development.md) · [MIT 许可证](LICENSE)

额度一念是独立项目。感谢 DeepSeek Harness 和 OpenAI Codex 在原型、测试与维护中的协助。图表使用 Apache ECharts，图标使用 Lucide，详见[第三方组件说明](public/vendor/README.md)。
