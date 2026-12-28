<h1 align="center">QuotaMind · 额度一念</h1>

<p align="center">Check your AI quotas, daily usage and history on your own computer.</p>

<p align="center">
  <a href="README.md">简体中文</a> · English &nbsp;|&nbsp;
  <a href="#whats-new"><strong>What's new</strong></a> ·
  <a href="#run-from-source">Run from source</a> ·
  <a href="https://github.com/louieshadow1/QuotaMind/releases/tag/v1.9.2">Windows v1.9.2</a>
</p>

[![Antigravity counts 2 native, 1 Codex and 1 OpenCode Go request. Gemini web is tracked separately.](docs/media/quotamind-cover.png)](docs/media/quotamind-routing.png)

<p align="center"><sub><a href="docs/media/quotamind-routing.png">View the update poster · Sample data, Chinese</a></sub></p>

## What's new

**QuotaMind now counts Google Antigravity and Gemini web usage separately.** If you switch the orchestrator model mid-conversation, each recorded request follows its actual route.

| Where you work | What QuotaMind counts |
| --- | --- |
| **Antigravity orchestrator** | Requests and tokens for native models, Codex and OpenCode Go. Identified external routes are excluded from native usage to avoid double counting. |
| **Antigravity client** | Local requests and tokens by account and model, plus the remaining five-hour and seven-day quotas for each available pool. |
| **Gemini on the web** | Conversations, Deep Research runs and images per Google account. Local token estimates and the quota reported by Google appear separately. |

For example, make four requests in one conversation, switching from native to Codex, then OpenCode Go and back to native. With four complete records, the breakdown is **2 native, 1 Codex and 1 OpenCode Go**. Open **总览 → 反重力分账与核对** to review the routes.

> These features are on `main`. [Run from source](#run-from-source) and enable the two sources under **管理 → 来源设置**. The [Windows v1.9.2 installer](https://github.com/louieshadow1/QuotaMind/releases/tag/v1.9.2) predates this update.

[Setup and counting rules (Chinese)](docs/usage.md#35-google-antigravity) · [Changelog](CHANGELOG.md) · [17-second introduction](docs/media/quotamind-demo-17s.mp4)

## Everyday use

Compare today, the last seven days and this month across services. Filter trends by source, account or subscription. Expand an OpenCode Go card to check input, output and cached tokens by model. QuotaMind periodically archives daily totals while running and can import CSV or JSON history.

## Get started

### Windows

Download [the Windows x64 installer for v1.9.2](https://github.com/louieshadow1/QuotaMind/releases/tag/v1.9.2), quit any older running version, and open `QuotaMind-Setup.exe`. Once installed, launch **额度一念** from the Start menu. Node.js is included.

To upgrade in place, select the folder where you already run QuotaMind. Choose **Yes** for the default `%LOCALAPPDATA%\quota-board` folder or **No** to select your own folder. Existing accounts, settings and usage history stay with that installation.

The [v1.9.2 release](https://github.com/louieshadow1/QuotaMind/releases/tag/v1.9.2) includes the revised in-app help, the updated three-step introduction, and matching Windows installer and source downloads. The installer is unsigned, so Windows may display an unknown-publisher warning.

### Run from source

Install Node.js 20 or newer. We recommend Node.js 24 for the built-in `node:sqlite` module used to read local Antigravity sessions. Run these commands in a terminal.

```bash
git clone https://github.com/louieshadow1/QuotaMind.git quota-board
cd quota-board
node server.mjs
```

Open [http://127.0.0.1:8799](http://127.0.0.1:8799) on the same computer. Windows users can also double-click `start.cmd`; on macOS or Linux, run `bash start.sh` from the project directory. The supplied frontend files need no build step or `npm install`.

On first launch, the three-page introduction lets you name the dashboard, choose a source and find your way around. You can skip setup and add a source later. See the [usage guide](docs/usage.md) for details (Chinese).

macOS and Linux support running from source; automated tests have run on all three platforms. Desktop environments, tray behavior and real-account scenarios have not all been verified on physical machines. There is no native mobile app.

## Supported sources

| Source | What you can see | Setup |
| --- | --- | --- |
| Google Antigravity | Client requests, tokens, routes and quota pools. | Needs readable local sessions for usage and `agy usage` or compatible local samples for quotas. |
| Gemini web | Counts and token estimates by Google account, plus quota snapshots. | Enter counts manually or use the optional userscript. |
| Codex / ChatGPT | Available account quota windows, reset times and usage; multiple accounts supported. | Can read a local Codex login or use added accounts. Results depend on login, network and service interfaces. |
| OpenCode Go | Quota windows for configured subscriptions. | Requires a Go API key. Per-subscription local DeepSeek Harness usage also needs matching route IDs and readable logs. |
| DeepSeek platform | Available balance, cumulative spending and usage. | Requires the relevant platform login; available data and interfaces may change. |
| Relay services | Account balance or token quota for configured services. | Supports New API account/token, Sub2API and custom HTTP JSON. Available fields and conversion depend on the service. |

## Frequently asked questions

<details>
<summary><strong>Can I look around before adding an API key?</strong></summary>

Yes. Skip the introduction and configure a source later from the settings near the bottom of the page. An unconfigured source may not show a quota.
</details>

<details>
<summary><strong>Why does Windows show an unknown-publisher warning?</strong></summary>

The installer is not currently digitally signed. Download it from the project's [Releases page](https://github.com/louieshadow1/QuotaMind/releases/latest) and, if desired, compare its SHA-256 hash with the value published there. You can also [run from source](#run-from-source).
</details>

<details>
<summary><strong>Why is a figure missing or different from the provider's page?</strong></summary>

Check the card's status, source configuration, login and network. Official responses, local logs, estimates and historical snapshots can cover different things. Refer to the provider for the final bill.
</details>

<details>
<summary><strong>Can I reopen the introduction?</strong></summary>

Yes. Open the “说明” (Help) panel near the bottom of the page and choose to reopen the introduction.
</details>

## Privacy and data

Keep the optional Gemini userscript private. It contains the sync token for your local installation.

The service listens on `127.0.0.1` by default. Configuration, tokens and login snapshots may be stored in the local `data/` directory, and other programs with access to those files may be able to read them. When checking a quota, the app sends the required credentials to the provider or relay you configured. Choose trusted endpoints and never share your real `data/` folder, credentials or logs.

Local log availability and provider responses determine which figures can be shown. Back up history separately. Read the [security notes](SECURITY.md) and [usage guide](docs/usage.md) for more detail (Chinese).

## How it is built

A small Node.js service gathers and normalizes available data; browser files in `public/` display it. The project uses locally supplied frontend assets, with [Apache ECharts](https://github.com/apache/echarts) for charts and [Lucide](https://github.com/lucide-icons/lucide) for icons. See [third-party notices](public/vendor/README.md), [architecture](docs/architecture.md) and [development and testing](docs/development.md).

The project was shaped with help from DeepSeek Harness and OpenAI Codex. Thanks to their teams and to the open-source community. QuotaMind is independent and is not endorsed by the services it displays.

The project's original code is released under the [MIT License](LICENSE); third-party components retain their own licenses.
