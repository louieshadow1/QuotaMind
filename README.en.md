<h1 align="center">QuotaMind<br><sub>额度一念</sub></h1>

<p align="center">
  <strong>How much quota is left, and when does it reset?</strong><br>
  Track quota and token usage locally for Google Antigravity, Gemini web, Codex, OpenCode Go and DeepSeek.
</p>

<p align="center">
  <strong><a href="https://raw.githubusercontent.com/louieshadow1/QuotaMind/main/docs/media/QuotaMind-demo.zip">Offline demo</a></strong> ·
  <a href="#windows-installer">Windows&nbsp;x64</a> ·
  <a href="#linux-desktop">Linux&nbsp;x64</a> ·
  <a href="README.md">简体中文</a>
</p>

[![QuotaMind on Windows shows remaining quotas in the sidebar and token usage across five sources in the dashboard.](docs/media/quotamind-live-overview.png)](docs/media/quotamind-live-overview.png)

<p align="center">Windows screenshot with sample accounts and usage · <a href="#screenshots">See routing, trends and the widget</a></p>

<p align="center">
  <a href="#run-from-source">Run from source</a> ·
  <a href="#screenshots">Screenshots</a> ·
  <a href="#supported-sources">Sources</a> ·
  <a href="#privacy-and-data">Privacy</a>
</p>

**Try it without an account.** [Download the demo ZIP](https://raw.githubusercontent.com/louieshadow1/QuotaMind/main/docs/media/QuotaMind-demo.zip), unzip it and open `QuotaMind-demo.html` in a browser. Click Codex to take the client total from four requests to five. Now click Deep Research. Only the Gemini web counter moves. This bilingual demo uses sample data, works offline and needs no API key or Node.js. [Inspect the HTML](docs/demo.html).

> **[QuotaMind v1.11.0](https://github.com/louieshadow1/QuotaMind/releases/tag/v1.11.0)** supports two DeepSeek accounts in the [Windows installer](#windows-installer) and [Linux bundle](#linux-desktop). Screenshots and demos use sample data.

## What's new

**Track two DeepSeek accounts together.** Your current login and history stay under 原账户. To add a second login, go to 管理 → 来源设置 → DeepSeek 平台 and save its `userToken` under 账户 2. Keep both tokens private.

Each account has its own balance and recent API usage. The overview adds both accounts’ daily totals. When importing CSV or JSON, choose the matching account. Repeated imports keep the larger value for each metric on each day. [Setup guide in Chinese](docs/usage.md#34-deepseek-平台)

## Antigravity model routes

**Switch orchestrator models mid-chat in Google Antigravity.** QuotaMind attributes each recorded request to the route it actually took. Switching alone adds nothing. Recognized external requests are excluded from native usage.

| One conversation | Native | Codex | OpenCode Go |
| --- | ---: | ---: | ---: |
| Start with a native model | 1 | 0 | 0 |
| Ask a follow-up through Codex | 1 | 1 | 0 |
| Send a request through OpenCode Go | 1 | 1 | 1 |
| Return to a native model and send a request | **2** | **1** | **1** |

With all four records available, you see four requests in total. Open **总览 → 反重力分账与核对** (Overview → Antigravity breakdown) to check token counts by route.

**Gemini web has a separate ledger.** Track prompts, Deep Research runs and generated images by Google account. The dashboard distinguishes local token estimates from the quota reported by Google.

## Screenshots

These captures show **QuotaMind v1.10.0** running on Windows with sample accounts, quotas and usage. The interface is in Chinese. Select an image to open it at full size.

**Antigravity and Gemini web side by side.** The left panel shows two Antigravity quota pools. The right panel separates Google’s reported quota from local counts of prompts, Deep Research runs and generated images.

[![Antigravity quota pools next to Gemini web limits and local counts](docs/media/quotamind-live-google.png)](docs/media/quotamind-live-google.png)

**Where did each request go?** Expand the Antigravity breakdown on the overview. In this example, 36 requests went to Codex, 24 to OpenCode Go and 338 to native Antigravity. The table shows which Go subscription received the routed tokens.

[![Codex, OpenCode Go and native Antigravity requests, with a breakdown by subscription](docs/media/quotamind-live-routes.png)](docs/media/quotamind-live-routes.png)

**Which days had the most activity?** Each bar breaks down a day by source. The dashed line tracks the seven-day average. Switch the ring chart between the selected period and lifetime usage.

[![Daily tokens over 30 days, seven-day moving average and usage shares for five sources](docs/media/quotamind-live-trends.png)](docs/media/quotamind-live-trends.png)

<details>
<summary><strong>Show OpenCode Go subscriptions and the desktop widget</strong></summary>

Switch subscriptions to check five-hour, weekly and monthly quotas, reset times and the models using the largest shares.

[![Two OpenCode Go subscriptions with three quota windows and estimated model shares](docs/media/quotamind-live-quota.png)](docs/media/quotamind-live-quota.png)

Open the widget from the bottom of the sidebar to keep quotas and reset times visible while you work.

<p align="center"><a href="docs/media/quotamind-live-widget.png"><img src="docs/media/quotamind-live-widget.png" alt="Compact desktop view of Codex, OpenCode Go, Antigravity and Gemini web quotas" width="330"></a></p>

</details>

## Run from source

Use **Node.js 24** for the built-in SQLite support needed to read local Antigravity sessions. Basic features require Node.js 20 or later. The frontend is bundled. No build or `npm install` is required.

```sh
git clone --depth 1 https://github.com/louieshadow1/QuotaMind.git quota-board
cd quota-board
node server.mjs
```

Without Git, [download the main branch ZIP](https://github.com/louieshadow1/QuotaMind/archive/refs/heads/main.zip), extract it and run `node server.mjs` in that directory.

1. Open [127.0.0.1:8799](http://127.0.0.1:8799) on the same computer. You can also use `start.cmd` on Windows or `bash start.sh` on macOS and Linux.
2. Choose one source in **管理 → 来源设置** (Manage → Sources). Enable **Google Antigravity（客户端）** and **Gemini 网页端** separately to compare them.
3. Use **总览** for usage, **用量趋势** for daily charts, and **管理 → 账户额度** for quota windows and resets. Press `Ctrl+C` in the terminal to stop the server.

If port 8799 is busy, use `node server.mjs --port 8800` and open [127.0.0.1:8800](http://127.0.0.1:8800).

### Linux desktop

[Download the Linux x64 bundle](https://github.com/louieshadow1/QuotaMind/releases/download/v1.11.0/QuotaMind-Linux-x64.tar.gz) · [SHA-256 file](https://github.com/louieshadow1/QuotaMind/releases/download/v1.11.0/QuotaMind-Linux-x64.tar.gz.sha256) · [v1.11.0 release notes](https://github.com/louieshadow1/QuotaMind/releases/tag/v1.11.0)

Tested on **Debian 13 x86-64**. The bundle includes Node.js 24 and uses glibc, Bash, flock and your desktop browser. Save both files in one directory. Check the hash before extracting and launching the app.

```sh
sha256sum -c QuotaMind-Linux-x64.tar.gz.sha256 &&
tar -xzf QuotaMind-Linux-x64.tar.gz &&
cd QuotaMind-Linux-x64 &&
bash start.sh --desktop
```

The dashboard opens in your browser. A fresh desktop profile shows local usage without connecting existing accounts. Add accounts in **管理 → 来源设置** to query quotas. Launching it again reuses the running service. Closing the tab leaves it running. Use `bash start.sh --stop` from the same directory to quit.

From a source checkout, run `bash start.sh --check` to check your Node.js installation, then `bash start.sh --desktop`. Desktop data lives under `$XDG_DATA_HOME/quotamind/data` (default `~/.local/share/quotamind/data`), separate from a regular source launch. [Launcher guide](packaging/linux/README.md) · [Debian test report in Chinese](packaging/linux/TESTING.md)

### Windows installer

[Download the Windows x64 installer](https://github.com/louieshadow1/QuotaMind/releases/download/v1.11.0/QuotaMind-Setup.exe) · [SHA-256 checksums](https://github.com/louieshadow1/QuotaMind/releases/download/v1.11.0/SHA256SUMS.txt) · [v1.11.0 release notes](https://github.com/louieshadow1/QuotaMind/releases/tag/v1.11.0)

The installer includes Node.js 24 and is unsigned. In PowerShell, run `Get-FileHash .\QuotaMind-Setup.exe -Algorithm SHA256` and compare the result with the matching entry in the checksum file before running the installer.

<details>
<summary>Upgrade an existing installation</summary>

Back up the old `data/` directory and exit the running app before opening `QuotaMind-Setup.exe`. Choose Yes for the default `%LOCALAPPDATA%\quota-board` folder. For a custom location, choose No and select the original folder with `server.mjs` and `package.json`. Launch **额度一念** from the Start menu.

</details>

## Supported sources

| Source | What you can check | Setup |
| --- | --- | --- |
| Google Antigravity | Requests and tokens by route, model pools, five-hour and seven-day limits | Readable local sessions for usage. Quotas require `agy usage` or compatible local samples |
| Gemini web | Per-account activity, token estimates and quota snapshots | Manual entries or an optional userscript. Verify account indexes after switching accounts |
| Codex / ChatGPT | Usage, multiple accounts, remaining quotas and reset times | A local Codex login or an added account |
| OpenCode Go | Subscription limits and model usage | A Go API key. Local usage attribution also needs matching routes and readable logs |
| [DeepSeek](docs/usage.md#34-deepseek-平台) | Separate balances, spending and API usage for up to two accounts | One platform login per account |
| Relay services | Balances or token quotas | New API, Sub2API or a custom HTTP JSON endpoint |

Compare daily usage over time, filter by source, open the quota widget in its own window, or import CSV and JSON history. [See the feature gallery](docs/gallery.md) · [17-second overview in Chinese](docs/media/quotamind-demo-17s.mp4)

## Privacy and data

The server listens on `127.0.0.1` by default. Settings, tokens, login snapshots and usage history may be stored in `data/`. Other programs with access to those files may read them. Keep backups private.

Real quota checks send the required credentials to the provider or relay you configure. Choose trusted endpoints. Keep the generated Gemini userscript private because it contains a sync token. Never post your data directory, account details or raw logs.

**Why is my quota visible but my request count missing?** The service may report remaining quota even when local logs are unavailable. Check your login, local session files and Node.js version. Estimates, official figures and historical snapshots can cover different periods. Check final charges with the provider.

The app runs on a computer. There is no native mobile app. Desktop sign-in and tray behavior have not been tested on every platform.

## Feedback and contributions

If QuotaMind helped you trace a request or avoid hitting a limit, a **Star** helps other developers find it. [Suggest a source](https://github.com/louieshadow1/QuotaMind/issues/new?template=feature_request.yml) or [report a bug](https://github.com/louieshadow1/QuotaMind/issues/new?template=bug_report.yml) with a redacted example.

[Contributing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md) · [Usage guide](docs/usage.md) · [Security](SECURITY.md) · [Architecture](docs/architecture.md) · [Testing](docs/development.md) · [MIT license](LICENSE)

QuotaMind is an independent project. Thanks to DeepSeek Harness and OpenAI Codex for assistance with prototyping, testing and maintenance. The app uses Apache ECharts and Lucide. See the [third-party notices](public/vendor/README.md).
