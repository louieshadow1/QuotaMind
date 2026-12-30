# 额度一念 · Linux x64 使用说明

适用于 Debian 13 等采用 glibc 的 Linux x86-64 桌面系统。便携包包含 Node.js 24.24.0、前端和服务端，使用系统的 Bash、flock、xdg-open 及默认浏览器。无需管理员权限，也无需安装 npm 包。

## 添加第二个 DeepSeek 账户

在「管理 → 来源设置 → DeepSeek 平台」将另一个账户的 `userToken` 填入「账户 2」，点击「保存并同步」。原账户的记录会保留。两个账户各自保存凭据和每日用量，导入历史时请核对账户。只用一个账户时无需设置。详见随包提供的 `docs/usage.md`。

## 打开与退出

1. 将压缩包完整解压到自己的目录，双击「启动额度一念.sh」并选择运行。也可以在解压目录运行 `bash start.sh --desktop`。
2. 浏览器会自动打开本机面板。再次启动会重新打开同一服务。默认地址为 `http://127.0.0.1:8799`。如果端口已被其他程序占用，启动器会自动选用空闲端口。
3. 关闭浏览器标签页后服务仍会运行。双击「停止额度一念.sh」或运行 `bash start.sh --stop` 可关闭服务。通过终端在前台启动时也可以按 Ctrl+C。

想在当前文件夹放置两个图标，可运行 `bash start.sh --shortcuts`。如需桌面图标，在解压目录运行 `bash start.sh --shortcuts "$(xdg-user-dir DESKTOP)"`。图标使用绝对路径，移动解压目录后请重新生成。已有的不同内容的同名文件会保留。

## 数据和联网范围

- 桌面模式使用 `~/.local/share/quotamind/data/`，如果设置了 `XDG_DATA_HOME`，则改用其下的 `quotamind/data/`。多个版本共享这份桌面配置，仅监听本机回环地址。换版本前请先停止原服务。
- 首次打开可显示本地 Codex 会话累计等统计。桌面模式默认不自动加载当前 Codex 登录态、不自动备份登录态，也不自动采用环境中的平台密钥或 OpenCode 登录文件。只想试用时可直接打开 `docs/demo.html`。
- 若在「管理 → 来源设置」主动添加账号、密钥或开启同步，应用会使用这些配置查询相应平台并可能在后续启动时自动刷新。配置目录可能包含明文凭据，请勿分享。不要把官方余量与本机统计混为一项。
- 原有源码入口 `bash start.sh [端口]` 和 `node server.mjs` 保留原行为，使用项目的 `data/`，可能读取本机登录态并联网。它们与桌面模式分别运行。仅使用本地用量时请选择上方桌面入口。

## 检查运行环境

- `bash start.sh --status` 显示当前桌面服务地址或停止状态。
- `bash start.sh --check` 检查 Node 版本、SQLite、Zstandard 和 WebSocket。退出码 0 表示全部可用，2 表示只能运行基础功能，1 表示找不到可用的 Node 或版本低于 20。
- 启动器依次选择显式指定的 `QUOTAMIND_NODE`、同目录下的 `runtime/bin/node` 和系统 Node。指定无效路径时会直接报错。使用系统 Node 20 时，反重力 SQLite 会话、Go 压缩日志与浏览器调试端口同步会受到限制。
- 系统没有自动打开浏览器时，可从另一个终端运行 `bash start.sh --status`，然后在本机访问显示的地址。无桌面环境时设置 `QUOTAMIND_NO_OPEN=1` 可跳过打开浏览器。

## 构建与许可

在完整源码根目录运行 `bash packaging/linux/build.sh`，生成 `dist/QuotaMind-Linux-x64.tar.gz` 和校验文件。脚本会下载并校验指定的官方 Node.js 归档。也可传入该归档的绝对路径进行离线构建。此包只面向 Linux x64，未包含 Windows 托盘程序。

应用许可见根目录 LICENSE，Node.js 及其依赖的许可见 runtime/LICENSE，前端组件许可见 public/vendor/licenses/。
