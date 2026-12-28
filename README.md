<h1 align="center">额度一念 QuotaMind</h1>

<p align="center">在自己的电脑上看 AI 剩余额度、每日用量和历史趋势。</p>

<p align="center">
  简体中文 · <a href="README.en.md">English</a> &nbsp;|&nbsp;
  <a href="#本次更新"><strong>本次更新</strong></a> ·
  <a href="#从源码运行">运行最新版源码</a> ·
  <a href="https://github.com/louieshadow1/QuotaMind/releases/tag/v1.9.2">下载 Windows v1.9.2</a> ·
  <a href="docs/usage.md">使用手册</a>
</p>

[![额度一念支持反重力编排器模型路由计数，反重力客户端与 Gemini 网页版独立统计](docs/media/quotamind-cover.png)](docs/media/quotamind-routing.png)

<p align="center"><sub><a href="docs/media/quotamind-routing.png">查看竖版宣传图 · 界面和数字均为示例</a></sub></p>

## 本次更新

**Google Antigravity（谷歌反重力）和 Gemini 网页版现在可以分别计数了。** 在反重力里更换编排器模型，同一段对话也能按每次请求实际走的路由分开统计。

| 使用场景 | 现在能看到什么 |
| --- | --- |
| **切换编排器模型** | 反重力原生、Codex 和 OpenCode Go 各自的请求次数与 Token。已识别的外部路由会从原生用量中扣除，避免重复计数。 |
| **反重力客户端** | 按账号和模型查看本机请求次数与 Token，分别查看各额度池的 5 小时和 7 天余量。 |
| **Gemini 网页版** | 按 Google 账号记录对话、Deep Research 和图像生成次数。网页 Token 为本机估算，官网剩余额度单独显示。 |

例如，一段对话先用反重力原生模型，再切到 Codex、OpenCode Go，最后切回原生。四次请求都有有效记录时，结果是 **原生 2 次、Codex 1 次、OpenCode Go 1 次**。可在「总览 → 反重力分账与核对」查看明细。

> 这三项功能已合入 `main`。[从源码运行](#从源码运行)后，打开「管理 → 来源设置」，分别启用「Google Antigravity（客户端）」和「Gemini 网页端」。[Windows v1.9.2](https://github.com/louieshadow1/QuotaMind/releases/tag/v1.9.2) 仍为上一版，未包含本次更新。

[查看配置与计数规则](docs/usage.md#35-google-antigravity) · [全部更新记录](CHANGELOG.md) · [观看 17 秒介绍片](docs/media/quotamind-demo-17s.mp4)

## 日常使用

- **看额度**。把反重力、Gemini 网页版、Codex、OpenCode Go、DeepSeek 和中转站的可用数据放在同一个页面。展开 OpenCode Go 订阅卡，可查看各模型的输入、输出和缓存 Token。
- **看趋势**。在总览对比今日、近 7 天和本月用量，在趋势图与热力图中按来源、账号或订阅筛选。
- **留记录**。程序运行时定期归档每日数据，也可以导入 CSV 或 JSON。查询失败时，面板会注明使用的历史快照或估算。请另行备份重要记录。

## 怎么开始

### Windows 安装版

1. 前往 [v1.9.2 发布页](https://github.com/louieshadow1/QuotaMind/releases/tag/v1.9.2)，从 Assets 下载 `QuotaMind-Setup.exe`。
2. 覆盖升级前先退出旧版。托盘版可右键退出，终端版可按 `Ctrl+C`，然后双击安装程序。
3. 旧版使用默认位置时选「是」，沿用 `%LOCALAPPDATA%\quota-board`。旧版装在自选位置时选「否」，再选择原来含 `server.mjs` 和 `package.json` 的目录。
4. 从 Windows 开始菜单打开「额度一念」。覆盖同一目录时，原账号、密钥、配置和用量历史继续沿用。

安装包内置 Node.js，不用另行安装。当前安装包尚未数字签名，Windows 可能显示未知发布者提示。

### 从源码运行

需要 **Node.js 20 或更高版本**。要读取反重力本机 SQLite 会话库，推荐使用带内置 `node:sqlite` 的 **Node.js 24**。前端文件已随源码提供，不用先运行 `npm install`，也不需要构建前端。

在终端运行以下命令。

```bash
git clone https://github.com/louieshadow1/QuotaMind.git quota-board
cd quota-board
node server.mjs
```

然后在同一台电脑的浏览器中打开 <http://127.0.0.1:8799>。

Windows 也可以双击 `start.cmd`；macOS 和 Linux 可以在项目目录运行 `bash start.sh`。如果是在终端直接运行，按 `Ctrl+C` 停止服务。需要更换端口时，可使用 `node server.mjs --port 其他端口`。

第一次打开时，跟着引导选一个来源，按页面提示填写对应信息即可。如果暂时没有准备好凭据，跳过也没关系，之后可以在「管理 → 来源设置」里补上。完整步骤和排错方法在 [使用手册](docs/usage.md)。

### 哪些设备能用？

- **Windows**：可以从源码运行，也有由维护者另行提供的 x64 安装包。安装包自带 Node，但目前尚未数字签名。
- **macOS / Linux**：可以从源码运行，需要自行安装 Node。GitHub Actions 覆盖三平台自动测试。图形界面、托盘和真实账号场景还没有全部完成实机验收。
- **手机和平板**：目前没有 iOS、iPadOS 或 Android 原生应用。

查询需要连接相应平台。某些网络环境可能需要代理；启动脚本会在 Node 支持时启用内置代理选项，不支持时会提示并尝试直连。具体还要看你使用的 Node 版本和网络配置。

## 支持哪些来源？

| 来源 | 可以查看 | 配置时需要注意 |
|---|---|---|
| **Google Antigravity** | 客户端原生用量、编排器模型路由分账、额度池和重置时间。 | 按本机可读的会话记录统计。额度需要 `agy usage` 或兼容的本机采样。[配置说明](docs/usage.md#35-google-antigravity) |
| **Gemini 网页版** | 多账号次数、估算 Token 和官网用量快照。 | 可手动补记或使用可选同步脚本。[配置说明](docs/usage.md#36-gemini-网页版) |
| **Codex / ChatGPT** | 可取得的账户额度窗口、重置时间和用量，支持多账户。 | 可读取本机 Codex 登录态，也可以添加其他账户；查询结果受登录状态、接口和网络影响。 |
| **OpenCode Go** | 已配置订阅的额度窗口，支持多个订阅。 | 需要 Go API Key。要按订阅归集 DeepSeek Harness 的本机用量，还需要匹配路由 ID，并有可读取的日志。 |
| **DeepSeek 平台** | 可取得的平台余额、累计消费和用量信息。 | 需要相应平台登录态；部分接口或数据可能随服务商调整而变化。 |
| **中转站** | 已配置站点的账户余额或令牌额度。 | 支持 New API 账户 / 令牌、Sub2API 和自定义 HTTP JSON；显示字段和换算系数以站点实际情况为准。 |

不同平台给出的数据并不一样。页面里的官方返回、本机统计、估算值和历史快照，应当按各自的口径理解；空值也不一定意味着没有使用。

## 看看它长什么样

下面这些卡片来自真实运行的界面，账号名和凭据已隐藏，**图中数字是演示用合成数据**。点击图片可以查看大图。

### 用量趋势与记录

每天用了多少、哪些日子用得多，可以从趋势图和热力图里慢慢看。

<table>
  <tr>
    <td width="50%"><img src="docs/media/03-每日总用量.png" alt="每日总用量趋势" /></td>
    <td width="50%"><img src="docs/media/04-每日热力图.png" alt="每日用量热力图" /></td>
  </tr>
  <tr>
    <td align="center"><sub>每日趋势 · 看看什么时候用得多</sub></td>
    <td align="center"><sub>用量热力图 · 记录冬夏春秋</sub></td>
  </tr>
</table>

<details>
<summary><strong>第一次使用：引导与配置</strong></summary>

第一次打开，跟着三页介绍走一遍就好。下图是在演示环境中渲染的软件界面，不含真实账号数据；点击可查看大图。

| 01 · 欢迎与命名 | 02 · 选择来源 | 03 · 认识面板 |
| :--- | :--- | :--- |
| [![欢迎与命名](docs/media/onboarding-1.png)](docs/media/onboarding-1.png) | [![选择来源](docs/media/onboarding-2.png)](docs/media/onboarding-2.png) | [![认识面板](docs/media/onboarding-3.png)](docs/media/onboarding-3.png) |
| 给面板起个喜欢的名字，也可以暂时留空，以后再改。 | 选择正在使用的平台；不需要一次配完，暂时跳过也可以。 | 看看总览、额度卡片和设置在哪里，然后开始使用。 |

介绍结束后，如果选择了来源，会打开对应设置。还没有准备好凭据？可以之后再添加。

![配置来源](docs/media/06-配置面板.png)

配置和凭据保存在本机；查询时，程序会把查询所需的凭据发送给相应的平台或你填写的中转站。

</details>

<details>
<summary><strong>查看额度、筛选与导入历史</strong></summary>

![额度卡片](docs/media/05-额度卡片.png)

![筛选热力图](docs/media/07-筛选.png)

![导入历史](docs/media/08-导入历史.png)

</details>

### 17 秒介绍片

[![观看 17 秒功能介绍](docs/media/视频封面.png)](docs/media/quotamind-demo-17s.mp4)

添加来源、查看用量、回顾每日趋势，记录冬夏春秋。视频使用模拟数据，并保留中文配音。

## 常见问题

<details>
<summary><strong>第一次打开，还没有准备好 Key，可以先用吗？</strong></summary>

可以先跳过引导，之后在页面下方选择需要的来源并填写配置。没有配置或没有可用数据的来源，不一定会显示额度。
</details>

<details>
<summary><strong>Windows 提示“未知发布者”怎么办？</strong></summary>

目前的安装包尚未数字签名。请从本仓库的 [Releases 页面](https://github.com/louieshadow1/QuotaMind/releases/latest)下载，并可对照发布页上的 SHA-256 校验值检查文件。也可以选择[从源码运行](#从源码运行)。
</details>

<details>
<summary><strong>为什么数字是空的，或者和官方页面不一样？</strong></summary>

先查看卡片上的状态和错误提示，检查来源配置、登录状态以及网络连接。不同来源的数据口径不同：实时结果、本机日志统计、估算值和历史快照不一定一致。账单以服务商的数据为准。
</details>

<details>
<summary><strong>怎样重新查看首次使用介绍？</strong></summary>

在页面下方打开「说明」，选择重新打开使用介绍。
</details>

<details>
<summary><strong>我的配置和用量记录存在哪里？</strong></summary>

默认保存在运行目录的 `data/` 中；Windows 安装版使用自己的安装目录。查询时，程序会向你配置的服务商发送必要的请求和凭据。请不要分享真实的配置文件、登录态和日志，也请另行备份重要历史。详见[隐私与安全](#关于隐私和安全)。
</details>

## 这些数据是从哪里来的？

面板里的数字并非都来自同一个地方。

额度、余额和重置时间通常来自所配置的平台或中转站接口；部分用量来自本机反重力会话、Codex 日志、DeepSeek Harness 会话统计及 Gemini 网页端记录。因此，换一台没有这些日志的电脑，或只配置了其中一部分来源时，看到的明细可能不同。

程序会尝试把采集到的每日数据合并到 `data/daily-history.json`。服务保持运行时，后台默认大约每 30 分钟归档一次；实际能保存什么，取决于采集是否成功以及来源有没有返回数据。导入历史时，同一天的同一字段按较大值合并，较小的更正值不会覆盖已有较大值，建议导入前先备份。

如果你发现数字与官方页面不同，可以先看看页面标记的是实时结果、估算值还是历史快照。不同平台的统计范围也可能不同，最终请以服务商提供的数据为准。

## 这个项目是怎么搭起来的？

最早的想法其实很朴素：**在自己的电脑上留一个页面，需要时打开看一眼，平时不用再到处找。** 围绕这个目标，项目把查询、统计、存档和展示拆开处理：

```text
平台接口 / 中转站 ─┐
本机日志与登录态 ──┼─→ 整理与统计 ─→ 本地服务与存档 ─→ 浏览器页面
手动导入的记录 ────┘
```

代码没有引入前端构建流程，后端主要使用 Node 内置模块。几个主要部分分别负责：

- `server.mjs`：本地服务、接口、缓存和后台归档。
- `lib/adapters.mjs`：适配不同平台的额度查询和返回格式。
- `lib/codex.mjs`、`lib/usage.mjs`：账户识别、本机日志与用量统计。
- `lib/config.mjs`、`lib/daily-history.mjs`：配置、凭据和每日历史的读写与合并。
- `public/`：页面、小窗，以及本地提供的图表和图标资源。
- `test/`：解析、接口、集成和部分对抗性场景的自动测试。

项目会在 Windows、macOS、Linux 的 Node 20 / 22 / 24 组合中运行自动测试。测试能帮我们发现一部分问题，但不代表每一种浏览器、桌面环境和账号情况都已经覆盖。

更多细节可以看 [架构说明](docs/architecture.md)、[设计原则](docs/principles.md) 和 [开发与测试](docs/development.md)。

## 关于隐私和安全

Gemini 网页同步脚本含本机同步令牌。请勿把下载或复制的脚本贴到公开仓库、聊天记录或问题报告中。

配置、令牌及登录态快照可能以文件形式保存在本机 `data/` 目录中；拥有相应本机权限的其他程序仍可能读取它们。Codex 登录态的自动归档可以在配置中关闭。

面板服务默认只监听 `127.0.0.1`，但查询额度时仍要连接你配置的平台或中转站，并发送查询所需的凭据。请确认所填写的站点可信，也不要把真实 `data/`、认证文件、日志或带有个人用量的截图分享出去。

项目做了 Host 白名单、部分跨来源写入检查和请求大小限制，但这些措施不能隔离同机的其他程序，也不能保证没有其他安全问题。多个实例请使用各自的数据目录；历史数据请定期单独备份。详见 [安全说明](SECURITY.md)。

## 致谢

项目最初的需求梳理、原型构建和说明文档，得到了 **DeepSeek Harness** 的协作支持；后续的独立测试、问题修复、界面优化和发布整理，也有 **OpenAI Codex** 的协作。感谢这一路参与项目的工具和开源社区。

图表使用了 [Apache ECharts](https://github.com/apache/echarts)，图标使用了 [Lucide](https://github.com/lucide-icons/lucide)。对应版本、许可证和声明可以在 [第三方组件说明](public/vendor/README.md) 中找到。额度一念是独立项目，致谢不代表相关平台对本项目作出官方认证或背书。

<details>
<summary><strong>回顾 v1.9.2 和 v1.9.1</strong></summary>

### v1.9.2 更新了什么

「管理 → 使用说明」重新整理了各模块的入口、用途和操作步骤。三页使用介绍也已更新，可随时重开。OpenCode Go 小卡的说明补上各订阅的续订账期、月总额度估算的口径和 CSV 备选入口。[下载 v1.9.2 安装包或源码](https://github.com/louieshadow1/QuotaMind/releases/tag/v1.9.2)。

### v1.9.1 更新了什么

![额度一念 v1.9.1 五项功能更新。界面为示意，数值为模拟数据。](docs/media/quotamind-v1.9.1-highlights.png)

这些变化以 [v1.8.1](https://github.com/louieshadow1/QuotaMind/tree/v1.8.1) 为基线。v1.9.1 的源码和 Windows 安装包都可从 [发布页](https://github.com/louieshadow1/QuotaMind/releases/tag/v1.9.1) 下载。

| 功能 | v1.8.1 → v1.9.1 |
|---|---|
| **独立额度小窗** | 在单独的浏览器窗口打开 `/widget.html`，可将关键额度从主面板分开查看。新版小窗会随套餐显示对应的额度窗口，并与主面板共用配色设置。 |
| **ChatGPT Pro 订阅显示** | Codex 账户卡区分 Pro、Pro Lite 等套餐，按接口实际返回的额度窗口显示已用比例和重置时间。多账号可分别查看各自的套餐与额度，也可通过设备码添加独立托管账号。 |
| **用量趋势环形图** | 「用量趋势 → 用量占比」新增环形图，按来源显示全部已记录的 Token 用量和百分比。上方每日用量图仍可单独切换日期范围。 |
| **外观配色** | 「管理 → 外观配色」支持浅色、深色和跟随系统，提供五套可预览的预设，也可单独调整强调色和各来源的模块色。 |
| **OpenCode Go 模型前三名** | 每条订阅按自己的续订账期同步官网工作区用量，显示预计消耗最多的三个模型。每项百分比以本期月总额度为分母，卡片标注「估算」。同步成功时显示「官网自动更新」，也可手动导入 CSV。 |
| **DeepSeek 平台** | 累计用量纳入本机已归档的逐日数据，另列近 30 天用量和官方累计消费。长期统计取决于本机实际保存的历史。 |
| **侧栏导航** | 可在总览、用量趋势和管理之间切换。 |
| **隐私与升级** | 上游报错改为简明提示，配置响应减少敏感字段，本机接口增加同源限制，静态文件采用允许列表。Windows 安装器支持覆盖原目录并保留本机数据。 |

</details>

## 更多文档

[使用手册](docs/usage.md) · [架构说明](docs/architecture.md) · [设计原则](docs/principles.md) · [开发与测试](docs/development.md) · [安全说明](SECURITY.md) · [变更记录](CHANGELOG.md)

本项目原创部分采用 [MIT 许可证](LICENSE)，允许按照许可证使用、修改、再分发和商业使用；第三方组件继续遵循各自的许可证。
