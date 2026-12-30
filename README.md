<div align="center">
  <img src="./docs/assets/logo.png" width="76" height="76" alt="BrowserPilot logo" />

  <h1>BrowserPilot</h1>

  <p><strong>Zero-click, 100% pure-CDP Chrome Extension, MCP Server &amp; CLI for AI Agents.</strong><br/>
  Control, inspect, record, and debug your real logged-in Chrome browser — zero Playwright/Puppeteer bloat, zero cloud servers, instant human takeover.</p>

  <p>
    <a href="https://chromewebstore.google.com/detail/browserpilot/mpgcgmlcjjgbjbbpliclpebjhkjkaebj"><img src="https://img.shields.io/chrome-web-store/v/mpgcgmlcjjgbjbbpliclpebjhkjkaebj?label=Chrome%20Web%20Store&color=1a73e8" alt="Chrome Web Store" /></a>
    <a href="https://www.npmjs.com/package/browserpilot-cdp"><img src="https://img.shields.io/npm/v/browserpilot-cdp?color=3b6fb6" alt="npm version" /></a>
    <a href="https://github.com/xy-tuoren/browserpilot/actions/workflows/ci.yml"><img src="https://github.com/xy-tuoren/browserpilot/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D22-4c9a2a.svg" alt="Node.js >= 22" /></a>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-52525b.svg" alt="License: MIT" /></a>
    <a href="./PRIVACY.md"><img src="https://img.shields.io/badge/Privacy-100%25%20Local-18181b.svg" alt="100% Local Privacy" /></a>
  </p>

  <p>
    <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a> ·
    <a href="https://chromewebstore.google.com/detail/browserpilot/mpgcgmlcjjgbjbbpliclpebjhkjkaebj">Chrome Web Store</a> ·
    <a href="#quick-start">Quick Start</a> ·
    <a href="#why-browserpilot">Why BrowserPilot</a> ·
    <a href="#cli-devtools--trace">CLI &amp; Trace</a> ·
    <a href="./docs/agent-control.md">Agent Control</a> ·
    <a href="./PRIVACY.md">Privacy</a>
  </p>
</div>

<p align="center">
  <img src="./docs/assets/hero-showcase.png" width="100%" alt="BrowserPilot controlling a real Chrome tab with steel-blue edge lighting, live action bar, and 4-tab monochrome Side Panel" />
</p>

---

## Highlights

- **Zero-Click Real Chrome (Pure CDP v1.3)** — Reuse your real logged-in browser, cookies, and extensions over Chrome Native Messaging without Playwright/Puppeteer runtime bloat, per-tab icon clicking, or `--autoConnect` popups.
- **Compact context** — MCP exposes 22 tools by default and 60 with `--full`. Narrow a snapshot to the viewport, a search term, a section or an iframe.
- **[Save AI tasks as flows](./docs/flows-and-recording.md)** — Choose **Flows → New → Do it once with AI** or **Save as flow** below a completed chat task. Review the steps, choose which inputs to request, then run the saved command without an agent.
- **Live Visual Feedback & Instant Takeover** — Controlled tabs show a soft blue edge glow, an **AI in control** live action bar, and a 4-tab monochrome Side Panel (**Chat**, **Tasks**, **Flows**, **Settings**). Click **Take over** anytime to halt waits and edit the page yourself, or try **Flows → Run local demo** without setting up an agent.
- **Local browser connection** — The extension talks to your local service. Set site access and review sensitive actions in the browser. Your chosen agent may send page content to its model provider. See [Privacy](./PRIVACY.md).

---

## Quick Start

Requires **Node.js 22+** and **Google Chrome** (macOS, Windows, or Linux; `setup` & extension UI auto-detect system/browser language).

### 1. Install the Chrome Extension (1 click)

Install [**BrowserPilot on the Chrome Web Store →**](https://chromewebstore.google.com/detail/browserpilot/mpgcgmlcjjgbjbbpliclpebjhkjkaebj) (no Developer Mode required).

### 2. Install CLI & auto-connect locally

```bash
npm install -g browserpilot-cdp
browserpilot setup
browserpilot doctor --smoke
```

`setup` pairs the store extension using Native Messaging. `doctor --smoke` checks a temporary local page and closes it afterward. Try **Flows → Run local demo** without an agent. Preview installation with `browserpilot setup --dry-run`.

**Updating an existing install?** Run `npm install -g browserpilot-cdp@latest`, then `browserpilot setup --dry-run`. Use `browserpilot setup --unpacked` for the local unpacked extension or `browserpilot setup` for the store extension. If the service update is deferred because tabs are attached, finish those tasks, release the tabs and run setup again. Check with `browserpilot doctor --check`. Chrome Web Store updates are distributed separately.

### 3. Connect your AI Agent

- **Option A — Agent Skill + CLI (Lowest context token usage)**
  ```bash
  npx skills add xy-tuoren/browserpilot
  # Or copy the bundled skill folder printed by: browserpilot skill --path
  ```
- **Option B — MCP Server over stdio** *(21-tool `core` default; add `--caps=interaction` for tracked `browser_batch`, or `--full` for all 60 tools)*
  ```json
  {
    "mcpServers": {
      "browserpilot": {
        "command": "browserpilot",
        "args": ["mcp", "--caps=interaction"]
      }
    }
  }
  ```
- **Option C — Streamable HTTP MCP or Extension-Free Direct CDP**
  ```bash
  browserpilot mcp --http --port 19889                 # Multi-client HTTP MCP (Bearer token auth)
  browserpilot mcp --cdp http://127.0.0.1:9222         # Direct CDP without loading the extension
  ```

<details>
<summary><strong>Alternative: Load unpacked extension, build from source &amp; multi-browser commands</strong></summary>

- **Unpacked extension (local / latest bleeding-edge build)**: Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select `~/.browserpilot/extension` *(macOS: `Cmd + Shift + G`)*.

```bash
git clone https://github.com/xy-tuoren/browserpilot.git && cd browserpilot
pnpm install && pnpm build
node packages/server/dist/cli.js setup --unpacked
browserpilot clients                                 # Inspect connected browsers/profiles
browserpilot doctor --smoke --client <id>            # Smoke-test a specific browser (--check / --json)
browserpilot setup --dry-run --show-token            # Reveal token for manual pairing (keep private)
```

</details>

---

## Why BrowserPilot?

| What you want to do | Where to start | How to check the result |
| --- | --- | --- |
| Ask about an open page | Choose the page in **Chat** and edit the prompt | Follow progress in **Tasks** and return to the reply |
| Answer a follow-up | Select **Reply** in **Tasks** to reopen the conversation | Review the answers before sending. Approve sensitive actions separately on the original tab |
| Repeat a verified task | Select **Save as flow**, or **Flows → ⋯ → Save as template** | Preview date rules such as **End of last month**, choose what to ask each run and review the final check |
| Fix a broken target | In **Tasks**, select **Ask AI to diagnose** | Review the suggested locator on the original page and save a separate copy |
| Run a script | Start with `browserpilot snapshot -i --viewport --json` | Use the same browser and tab IDs for the action and a `wait` check |
| Monitor an external agent | Open **Tasks** while the CLI or MCP is working | Go to the original page for approvals. Check unconfirmed results before retrying |

### Context measurements

| Local check | Full output | Smaller output | Reduction |
| --- | --- | --- | --- |
| MCP tool definitions | 60 tools, 42,519 bytes with `--full` | 22 tools, 16,103 bytes by default | 62.1% |
| Table with 11,000+ DOM nodes | About 20,517 tokens | About 242 tokens with `snapshot -i --viewport`, 53 with a targeted scope | 98.8% using the viewport |
| Inspect the page after a click | `click` then `snapshot` | `click --diff` or `returnDiff: true` | One fewer tool call |

Run `node scripts/agent-eval.mjs` to reproduce the scripted local checks. Token estimates use UTF-8 bytes divided by four and depend on the page and viewport. For recovery checks, run `node scripts/agent-recovery.mjs`. See the [benchmark guide](./benchmarks/README.md) for the separate paired-agent methodology.

---

## CLI, DevTools & Trace

<p align="center">
  <img src="./docs/assets/cli-devtools-showcase.png" width="100%" alt="BrowserPilot CLI sandbox with direct JS functions, DevTools diagnostics, and self-contained HTML Trace Viewer" />
</p>

### Stateful Pure-CDP Sandbox (`browserpilot exec`)

Pass multi-line scripts over stdin (`-`), call `evaluate(() => ...)` with direct JS functions, open silent background tabs without stealing focus, and capture a single-file HTML Trace:

```bash
browserpilot exec --tab 42 --trace ./replay.html - <<'JS'
const t = await tabs.open("http://localhost:3000", { background: true, noGroup: true });
const title = await evaluate(() => document.title, { tab: t });
await fill("#composer", "Hello from pure CDP!", { tab: t });
await scrollUntil('text="Order #42"', { tab: t, maxScrolls: 15 });
await drag("#card-1", "#done-col", { tab: t });
await tabs.close(t);
return title;
JS
```

### Everyday One-Liners

```bash
browserpilot open https://example.com --background --no-group --json  # Silent background tab + strict JSON
browserpilot snapshot -i --viewport --json                            # Inspect the viewport and get target IDs
browserpilot snapshot --scope "#modal" --frame "iframe#outer >> iframe#inner"
browserpilot find "Check orders" --frame "iframe#outer >> iframe#inner" --viewport --json
browserpilot wait --selector "#count" --exact-text "1" --json         # Match 1 exactly, so 10 fails the check
browserpilot handoff "Choose an export format" --choices '["CSV","PDF"]' --json
browserpilot click e3 --diff && browserpilot fill e4 "hello" --diff   # Trusted action + inline page diff
browserpilot console --level error --since-last                       # Deduplicated incremental console errors
browserpilot network --failed                                         # Failed requests (secrets auto-redacted)
browserpilot styles "#submit-btn" && browserpilot react "#submit-btn" # Matched CSS cascade + React Fiber source
browserpilot codegen https://example.com --format batch -o flow.json  # Record actions + Alt+Shift+Click assertions
browserpilot run flow.json --trace replay.html --open                 # Replay in Chrome (or --headless for CI)
browserpilot ask "Summarize this page and check console errors"       # Local CLI agent bridge (zero API keys)
```

---

## Architecture

```text
AI Coding Agents (Claude Code / Cursor / Codex / Antigravity / Custom SDK)
        │   MCP stdio or Streamable HTTP (--http)  /  CLI (browserpilot)  /  TypeScript SDK
        ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│  @browserpilot/server   Authenticated Local Daemon (127.0.0.1 + 256-bit key) │
│                         + Multi-Browser Router (--browser / clients)         │
│                         + Chrome Native Messaging Host (com.browserpilot.*)  │
│  @browserpilot/core     100% Pure-CDP Engine (Trusted Input, AXTree, Trace)  │
└──────────────────────────┬───────────────────────────────┬───────────────────┘
                           │ Native Messaging (primary)    │ Direct CDP WS
                           │ or Auth WebSocket (fallback)  │ (--cdp <url>)
                           ▼                               ▼
┌─────────────────────────────────────────────┐   ┌────────────────────────────┐
│  @browserpilot/extension (Manifest V3)      │   │ Chrome / Chromium          │
│  • Zero-click chrome.debugger (CDP v1.3)    │   │ --remote-debugging-port    │
│  • Soft blue edge glow & AI action bar      │   └────────────────────────────┘
│  • Auto EN/ZH 4-tab monochrome Side Panel   │
│  • Live Codegen + Instant Tab Takeover      │
└─────────────────────────────────────────────┘
```

---

## Complete MCP Tool Matrix (60 Tools)

Default `browserpilot mcp` advertises the **22-tool `core` profile** (`--caps=interaction,extraction,devtools,context,media` unlocks groups on demand; `--full` exposes all 60 tools):

<details>
<summary><strong>Expand all 60 MCP tools across 6 capability groups</strong></summary>

| Profile / Group | Tools |
| :--- | :--- |
| **`core` (Default — 22 tools)** | `browser_status`, `browser_tabs`, `browser_open_tab`, `browser_select_tab`, `browser_close_tab`, `browser_navigate`, `browser_bookmarks` (native `chrome.bookmarks` tree/search/batch-create with dedupe & account sync), `browser_shortcuts` (reusable `/shortcut` workflows; direct AI save from Side Panel), `browser_snapshot` (`interactiveOnly`, `wrapUntrusted`, `frame`, `scope`, `search`), `browser_find` (EN/ZH fuzzy element finder across DOM/Shadow/OOPIF), `browser_screenshot` (`grid`, `zoom`, `clip`), `browser_labeled_screenshot`, `browser_click` (`returnDiff`), `browser_fill` (`returnDiff`, ProseMirror/Slate safe), `browser_select_option`, `browser_press_key`, `browser_scroll` (`untilTarget` virtual-scroll), `browser_wait`, `browser_handoff`, `browser_console`, `browser_network` (auto-redacted), `browser_exec` (Code Mode + `sandboxMode`) |
| **`interaction` (9 tools)** | `browser_check`, `browser_fill_form`, `browser_type`, `browser_hover`, `browser_drag` (Pointer + HTML5 `DataTransfer` + canvas `points`), `browser_touch` (`tap`/`swipe`), `browser_upload_file`, `browser_handle_dialog`, `browser_batch` |
| **`extraction` (7 tools)** | `browser_tabs_context` (parallel multi-tab `read_all` + tab group `organize`/`group`/`ungroup`), `browser_frames`, `browser_clean_html`, `browser_markdown`, `browser_inspect_element`, `browser_pinned`, `browser_evaluate` |
| **`devtools` (7 tools)** | `browser_network_intercept`, `browser_styles`, `browser_react_info`, `browser_debugger`, `browser_live_edit`, `browser_performance`, `browser_cdp` |
| **`context` (10 tools)** | `browser_history`, `browser_clipboard`, `browser_pdf`, `browser_init_script`, `browser_permissions`, `browser_emulate`, `browser_cookies`, `browser_storage`, `browser_schedule` (daemon recurring tasks), `browser_memory` (local per-site memory) |
| **`media` (5 tools)** | `browser_record`, `browser_gif` (zero-dep animated GIF creator), `browser_downloads`, `browser_action_recorder`, `browser_trace` |

</details>

---

## Safety, Privacy & Documentation

- **Website access** — In the side panel’s **Settings**, **Allow AI control** applies only to the current hostname. Manage blocked, allowed and trusted domains under **Website permissions**. Blocks, including patterns such as `*.example.com`, take priority. An empty allowed list permits all unblocked sites.
- **Action approvals** — New installs default to **High risk**. Updates keep saved choices. Under **Security & permissions**, you can also select Automatic or Strict. Trusted sites skip routine prompts until you remove them. An explicit `BROWSERPILOT_APPROVAL_MODE` on the service (`off`, `high-risk`, or `strict`) overrides the panel selection.
- **One-time approval** — When page interaction tools identify a payment, transfer, order or deletion, each one requires separate approval, even on trusted sites or in Automatic mode. Detection relies on cues such as control labels and cannot cover every site or arbitrary script. Check the account, amount and target before approving.
- **Appearance & preferences** — Under **Control cues**, independently adjust edge glow, AI pointer, highlights, captions and animations. Pause and take over remain available with all cues off.
- **[AI tab groups](./docs/agent-control.md#tab-groups)** — By default, Chrome groups only AI-created tabs and popups by task. Keep the same conversation or `--session` for follow-ups and rechecks. The group stays with the task while its pages remain open. Under **Settings → Advanced settings → AI tab groups**, switch from **New only** to **New & controlled** to include existing tabs temporarily, or choose **Off**.
- **Automatic Secret Redaction**: `Authorization`, `Cookie`, `Set-Cookie`, `X-API-Key`, password inputs, Bearer tokens, and secret query parameters are redacted by default in HTML Traces and `browser_network` details.
- **Prompt-Injection & Execution Guardrails**: Wrap external content with `--wrap-untrusted` (`<untrusted_page_content>`), enable `--restricted-sandbox` to block Node host modules in `browser_exec`, and rely on hard blocks against profile-wide cookie/cache wipes (`Network.clearBrowserCookies` / `Network.clearBrowserCache`).
- **3-OS Zero-Error MV3 CI**: Automated CI across macOS, Linux, and Windows verifies `chrome://extensions` records **0** `manifestErrors`, `runtimeErrors`, and `runtimeWarnings`.

### Deep-Dive Guides

- [Agent Control, Tracked Batches & SDK Guide](./docs/agent-control.md) — `operationId` idempotency, `--resume-from`, `--recover-fields`, `--cancel`, `browserpilot ask`, SDK entry points, and recovery benchmarks.
- [Side Panel Flows, Local Demo & Recording Guide](./docs/flows-and-recording.md) — Built-in 3-order **Run local demo**, stepping & takeover, `codegen` / `run`, and headless CI replay.
- [Privacy Policy](./PRIVACY.md) — Local-first data handling and Chrome Web Store Limited Use disclosure.
- [Benchmark Methodology](./benchmarks/README.md) · [Changelog](./CHANGELOG.md)

### Monorepo Packages

- [`packages/protocol`](./packages/protocol) — Shared types, JSON-RPC schema, Native Messaging 64 MB codec, redaction & risk guards.
- [`packages/core`](./packages/core) — Pure-CDP automation, perception, DevTools suite, ffmpeg/GIF recorder, Trace Viewer, and sandbox.
- [`packages/extension`](./packages/extension) — Zero-click Chrome MV3 extension with auto EN/ZH UI, steel-blue edge glow, action bar, and 4-tab Side Panel.
- [`packages/server`](./packages/server) — Published npm package `browserpilot-cdp` (multi-browser Daemon, Native Host installer, stdio/HTTP MCP, CLI, and TypeScript SDK).
- [`skills/browserpilot/SKILL.md`](./skills/browserpilot/SKILL.md) — Ready-to-install skill instructions for AI coding agents.

## License

[MIT](./LICENSE)
