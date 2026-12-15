# BrowserPilot

> **Zero-click, 100% pure-CDP Chrome Extension, MCP Server & CLI for AI Agents.**  
> Control, inspect, record, and debug your real logged-in Chrome browser — zero Playwright/Puppeteer runtime bloat, zero per-tab icon clicking, and zero repetitive Chrome `--autoConnect` "Allow" popups.

[![npm version](https://img.shields.io/npm/v/browserpilot-cdp?color=0ea5e9)](https://www.npmjs.com/package/browserpilot-cdp)
[![CI](https://github.com/xy-tuoren/browserpilot/actions/workflows/ci.yml/badge.svg)](https://github.com/xy-tuoren/browserpilot/actions/workflows/ci.yml)
[![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

**English** | [简体中文](./README.zh-CN.md)

---

## First connection

Start with Chrome and Node.js 22 or newer. You can verify a page read before configuring an agent or model account.

```bash
npm install -g browserpilot-cdp
browserpilot setup
```

1. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and choose the extension directory printed by setup. The default directory is `~/.browserpilot/extension`. On macOS, press `Cmd + Shift + G` to enter the path.
2. The extension connects to the daemon via Native Messaging. Run `browserpilot doctor --smoke` to open a temporary local demo page, verify a fresh marker and close that tab.
3. For multiple connections, run `browserpilot clients` and then `browserpilot doctor --smoke --client <id>`. Use `browserpilot doctor --check` for connection readiness or `browserpilot doctor --json` for the full report. Failed checks and smoke tests exit with a nonzero status.

Setup syncs the extension, creates the local configuration, and registers the browser bridge. It leaves agent settings alone. Preview these changes with `browserpilot setup --dry-run`. Native Messaging handles pairing automatically. For manual pairing, `browserpilot setup --dry-run --show-token` reveals the existing token. Keep that output private.

To try the current source, run `pnpm install && pnpm build` and substitute `node packages/server/dist/cli.js` for `browserpilot` in the examples.

### Connect an agent

BrowserPilot's built-in agent runs in browser-only mode by default. Its 20 tools include `browser_batch`. For an external MCP client, start with the stdio configuration below. `--caps=interaction` adds batches to the standard core profile. Tool groups control discovery. Access is determined by the credentials used for the connection.

#### Observe, act and verify

1. Call `browser_open_tab` or `browser_navigate` with `returnSnapshot: true` to get a fresh page and refs in one call. For a tab already open, use `browser_snapshot` or `browser_find`. Keep the returned `clientId`, `tabId` and `operationId` together. For the CLI, copy these fields from `browserpilot snapshot --json` on the chosen tab into `CLIENT_ID`, `TAB_ID` and `OPERATION_ID`.
2. Batch known actions on that tab. End with a check on the intended result. The following CLI example assumes a search field and a status message. Substitute targets from the current page.

   ```sh
   browserpilot batch - --client "$CLIENT_ID" --tab "$TAB_ID" --operation-id "$OPERATION_ID" --json <<'JSON'
   [
     {"action":"fill","target":"role=searchbox","value":"Cedar","strict":true},
     {"action":"click","target":"role=button[name=\"Search\"]","strict":true},
     {"action":"assert_text","target":"role=status","value":"Results for Cedar"}
   ]
   JSON
   ```
3. Read `structuredContent` in MCP or the JSON line on stdout. `verified` means the final assertion passed. `completed` means the steps ran without a final assertion. On failure, read `completed`, `failedStep` (one-based), `reason` and `next`. For an uncertain submission, inspect the page before taking another action. Recheck just the result with `browser_wait` and `expectedText` or `expectedValue`.

#### Recover an interrupted batch

Use a fresh observation's `operationId` for each new plan. The first request claims it. Repeating that plan with the same ID returns its receipt without repeating the actions. Omitting the ID runs an untracked batch. Put operation controls in MCP arguments or CLI flags. Keep the workflow file and individual steps free of these controls.

- **Lost reply or `running`** — Call `browser_batch` with the same routing fields and just the ID. The CLI equivalent is `browserpilot batch --status "$OPERATION_ID" --client "$CLIENT_ID" --tab "$TAB_ID" --json`. A `cached` receipt describes that execution. Inspect a fresh snapshot for current page data.
- **Stop** — Send the ID and `cancel: true` without steps, or use `browserpilot batch --cancel "$OPERATION_ID" --client "$CLIENT_ID" --tab "$TAB_ID" --json`. While `cancelRequested` is true, poll for a terminal receipt. An action already dispatched can finish. `cancelled` prevents remaining steps and preserves earlier effects.
- **Failed check** — Request `returnSnapshot: true` explicitly (CLI `--snapshot`) to include the visible page when a check fails. If the receipt includes `resumeFrom`, send that one-based step number with the ID, the same field recovery setting and the remaining steps starting at the failed assertion. For a failed last step, send just that assertion. The full original list also works. On the CLI, add `--resume-from N`. You may increase assertion timeouts.
- **Dynamic forms** — Opt in with `recoverFields: true` or `--recover-fields` to match a remounted native field during a batch. The ID, parent, form, role and label must still agree. This only applies to `fill`, `select_option` and `assert_value`. It never retries a click.
- **Uncertain outcome** — If the ID is missing, expired or belongs to a lost connection, inspect the page before considering any new action. IDs stay in memory on the issuing connection for up to 30 minutes after observation or completion, with up to 512 records. Concurrent tracked plans on one tab return `tab_busy`. Another tab can continue independently.

#### Integration options

- **Option A — Agent Skill + CLI (Lowest context token usage):**
  ```bash
  npx skills add xy-tuoren/browserpilot
  ```
  With the CLI installed, run `browserpilot skill --path` and copy the entire directory to your project’s `.claude/skills/browserpilot/` or `.agents/skills/browserpilot/`. Keep `SKILL.md` and `REFERENCE.md` together. Use `browserpilot skill` to read the guide.

- **Option B — MCP Server over stdio (Default 20-tool low-token `core` profile + `browser_find` + `browser_exec`; add `"--full"` for all 59 tools or `"--caps=devtools,media"` for specific groups):**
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

- **Option C — MCP Server over Streamable HTTP (Multi-client & remote/tunnel ready, Bearer-token authenticated):**
  ```bash
  browserpilot mcp --http --port 19889
  # Serves http://127.0.0.1:19889/mcp (Authorization: Bearer <token>) and /health
  ```

### Practice fixing a failed check

**Run local demo** opens a local tab in this browser, filters fictional orders and checks that the list and badge each show 3 pending orders. The demo runs without an agent and leaves your saved flows untouched. After a full pass, the welcome prompt disappears. **Flows → Saved → Run local demo** stays available.

1. Click **Simulate mismatch** on the demo page. The badge changes to 4 while the list still shows 3 orders.
2. In the side panel, choose **Run again → Confirm replay**. The third step fails at **2 / 3**. The detail highlights the expected 3 and the observed 4.
3. Click **Fix badge** on the page, then **Recheck this step only** in the panel. **1 / 1** confirms that the failed check passed. No clicks are replayed.
4. Use **Previous tab** to return to your original page when available. Close the demo tab when finished to stop its temporary local server.

If disconnected, run `browserpilot daemon start` in a terminal and choose **Reconnect**. The demo respects global pause and site restrictions on `127.0.0.1`.

### Record and verify a task

Open your test page. Choose **Flows → Record** in the side panel and start recording. Perform an action, click **+ Assert**, then click the element whose state should be checked. Stop, review the steps, and save a shortcut or export `flow.json`. The same workflow is available from the CLI.

```bash
browserpilot clients
browserpilot tabs --client <id>
browserpilot codegen --client <id> --tab <tabId> --format batch -o flow.json
browserpilot run flow.json --client <id> --tab <tabId> --trace replay.html
```

Use `Alt + Shift + Click` to capture an assertion and `Ctrl + C` to finish recording. Replay validates every step before acting. Text checks look inside the selected element. Form values must match exactly. Checks, unchecks and double clicks keep their original meaning. On failure, inspect the step number and the local trace. If the outcome is unknown, check the page before repeating a write.

- With multiple browsers, pass `--client <id>` or set a default using `browserpilot daemon use <id>`. Tab numbers belong to a browser connection. Reconfirm both IDs after reconnecting. Standalone `run --cdp <url>` requires a single page. For multiple pages, use `browserpilot connect-cdp <url>` and select the browser and tab as above.
- `run --headless` uses a fresh temporary profile without your desktop logins. Ephemeral headless runs on macOS use a mock keychain. Omit `--ephemeral` when specifying a profile directory.
- Legacy arrays and unversioned objects with `steps` remain supported. Re-record any old exports that converted assertions to waits or gestures to clicks. Password placeholders block JSON replay. Complete sign-in manually and remove those steps before running the flow.

### Alternative: Build from Source / Direct CDP (No Extension)

```bash
git clone https://github.com/xy-tuoren/browserpilot.git
cd browserpilot
pnpm install && pnpm build
node packages/server/dist/cli.js setup
```

Or connect MCP directly to a `--remote-debugging-port` Chrome without loading the extension:

```json
{
  "mcpServers": {
    "browserpilot": {
      "command": "npx",
      "args": ["-y", "browserpilot-cdp@latest", "mcp", "--cdp", "http://127.0.0.1:9222"]
    }
  }
}
```

---

## Why BrowserPilot?

| Capability | Playwriter | Chrome DevTools MCP | Claude in Chrome | ChatGPT Browser Ext | **BrowserPilot** |
| :--- | :---: | :---: | :---: | :---: | :---: |
| Uses your real logged-in Chrome (cookies, logins, extensions) | Yes | Yes | Yes | Yes | **Yes** |
| Zero clicks to attach to already-open tabs | No | No | Partial | Yes | **Yes (Zero-Click)** |
| Zero Playwright / Puppeteer runtime dependency | No | No | Yes | Yes | **Yes (100% Pure CDP)** |
| Low-Token Tiered MCP (`core` 20 tools vs `--full` 59 tools) + Streamable HTTP | Partial | No | Closed | Closed | **Yes (-64% schema tokens + HTTP)** |
| Natural-Language Fuzzy Find (`browser_find`) + Interactive/Viewport Snapshot (`-i --viewport`) | No | No | Partial | No | **Yes (EN/ZH + Shadow/OOPIF + -98.7% tokens)** |
| Multi-Tab Parallel Context Synthesis & Auto Tab Group Organization | No | No | Partial | Yes | **Yes (`read_all` + `organize`)** |
| Native Animated GIF Creator (`browser_gif`) + Live Codegen + Replay + HTML Trace | No | No | GIF only | No | **Yes (Zero-Dep GIF + Full Loop)** |
| Saved `/shortcut` Workflows, Daemon Recurring Scheduler & Local-First Site Memory | No | No | Shortcuts/Sched | Memories | **Yes (All 3, 100% Local)** |
| Granular Per-Site Trust Approval (`Allow Once` / `Trust This Site` / `Deny`) + Guardrails | No | No | Partial | Yes | **Yes (Closed-Shadow UI + Side Panel)** |
| Full DevTools (JS Debugger, Live Edit, Network Mock, React Fiber, Perf) + 3-OS CI | Partial | Yes | Partial | No | **Yes (macOS/Linux/Windows CI)** |

### Context, latency and package size

The table includes results from earlier runs. For a fresh run, `node scripts/agent-eval.mjs` records timing, tool calls and errors for seven BrowserPilot workflows. The [benchmark guide](benchmarks/README.md) describes the separate repeated comparison with the official browser tool.

After `pnpm build` in a source checkout, run `node scripts/agent-recovery.mjs --runs 3 --output recovery.json` to test interrupted tasks. Each run uses a temporary headless Chrome profile. Nine scripted scenarios compare MCP receipts with the page's event counts, including remounts, delayed confirmation, duplicates, cancellation, competing batches and changed targets. No model or account is required. The report path must be new.

| Metric | Baseline | BrowserPilot Optimized | Delta |
| :--- | :---: | :---: | :---: |
| MCP upfront tool schema payload (`tools/list`) | 59 tools (`--full`): `35.9 KB` (~9,194 tokens) | 20-tool `core` default (+ `browser_find` + `browser_exec`): `12.6 KB` (~3,231 tokens) | **-64.9% tokens** |
| Hot-path interaction latency (real Chromium) | `click`: `73.6ms`, `fill`: `40.5ms` | Fused single-RPC 2-rAF actionability: `click`: `54.1ms`, `fill`: `28.5ms` | **-26.5% / -29.6%** |
| 11,000-node enterprise admin table snapshot | Full AXTree: `20,517` tokens | `snapshot -i --viewport`: `257` tokens (`scope`: `53` tokens) | **-98.7% tokens** |
| Real public pages (`GitHub` / `Wikipedia` / `MDN`) | Full AXTree: `10.8k` / `22.4k` / `6.0k` tokens | `snapshot -i --viewport`: `1.4k` / `1.7k` / `1.3k` tokens | **-78% to -92% tokens** |
| Tool calls to observe the page after clicking | `click` + separate `snapshot` (2 calls) | `click --diff` / `returnDiff: true` (1 call) | **1 fewer call** |
| Published npm tarball (`browserpilot-cdp`) | `3.2 MB` unpacked | `~950 KB` unpacked (ESM code-split + full `.d.ts` SDK) | **-70% size** |

---

## Architecture

```text
AI Coding Agents (Claude Code / Cursor / Codex / Antigravity / Custom SDK)
        │   MCP stdio or Streamable HTTP (`--http`)  /  CLI (`browserpilot`)  /  TypeScript SDK
        ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│  @browserpilot/server   Authenticated Local Daemon (127.0.0.1 + 256-bit token)   │
│                     + Multi-Browser Router (--browser / --profile / clients)     │
│                     + Chrome Native Messaging Host (`com.browserpilot.bridge`)   │
│  @browserpilot/core     100% Pure-CDP Engine (Trusted Input, AXTree, DevTools)   │
└──────────────────────────┬───────────────────────────────┬───────────────────┘
                           │ Native Messaging (primary)    │ Direct CDP WS
                           │ or Auth WebSocket (fallback)  │ (--cdp <url>)
                           ▼                               ▼
┌─────────────────────────────────────────────┐   ┌────────────────────────────┐
│  @browserpilot/extension (Manifest V3)      │   │ Chrome / Chromium          │
│  • Zero-click chrome.debugger (CDP v1.3)    │   │ --remote-debugging-port    │
│  • OOPIF iframes & popup Tab Groups         │   └────────────────────────────┘
│  • Closed-Shadow-DOM capsule (简体中文/EN)   │
│  • Companion Side Panel + Live Codegen      │
└─────────────────────────────────────────────┘
```

---

## CLI Usage & Workflows

### Stateful Multi-Step Sandbox (`browserpilot exec`)
```bash
# Create an isolated session grouped into its own Chrome Tab Group
browserpilot session new --tab-group app --tab-group-color cyan

# Execute stateful JS with full pure-CDP & DevTools helpers (add --restricted-sandbox to block fs/child_process/net)
browserpilot exec -s 1 --trace ./run-trace.html -e '
  const t = await tabs.open("http://localhost:3000");
  state.tab = t;
  console.log(await snapshot({ tab: t, interactiveOnly: true }));
  await fill("#composer", "Hello from pure CDP!");
  await scrollUntil("text=\"Order #42\"", { maxScrolls: 15 });
  await drag("#card-1", "#done-col"); // Auto-detects HTML5 draggable="true" vs pointer drag
  await tap("#mobile-btn");           // Real CDP Input.dispatchTouchEvent
'
```

### Local CLI Agent Bridge & Chrome Side Panel Assistant (`browserpilot ask` / `agents`)
```bash
# Detect logged-in local CLI agents (Antigravity ACP, Claude Code, Codex CLI, Gemini CLI, OpenCode, or ~/.browserpilot/agents.json)
browserpilot agents

# Ask any local CLI agent to inspect or drive your active Chrome tab (zero API keys; browser-only MCP access by default)
browserpilot ask "Summarize this page and check console errors" --tab 1
browserpilot ask "Run the checkout check" --agent claude-code --local
```
Open **Chat** in the Chrome side panel to talk to a local agent, inspect tool calls, respond to ACP permission requests or run a saved shortcut with `/`. **Flows** contains saved shortcuts and the recorder. Use `browserpilot schedule` for recurring tasks and `browserpilot memory` for site notes.

Without an agent, try the local demo, record a task or type a saved `/name`. Saved flows stay usable if agent discovery takes time or fails. A draft stays in the composer across a daemon reconnect until you send it. The Chat and Flows lists request previews. A matching daemon omits field values, expected text, script source, URL paths and query parameters from these responses.

Agent chats use browser-only credentials by default. The daemon allows individual tools on web pages and rejects arbitrary `browser_exec`, raw CDP, local file pages and paths, and stored workflow execution for these credentials. Built-in Codex chats also disable native host tools and inherited third-party MCP servers. Use `--local` or enable **Allow Local Tools** when the agent needs those capabilities. Regular CLI/MCP connections retain their existing capabilities. Custom CLI adapters remain trusted local programs; the scoped MCP credentials do not sandbox the adapter process itself.

#### Review and run a saved flow

1. Open the intended web page and select **Flows → Saved**. Check the browser, optional profile label and site. Expand a flow to preview its steps. You can also type its exact `/name` in Chat without starting a CLI agent.
2. Choose **Run** for the full sequence. For a multi-step flow, **Step through** executes the first action and waits. Choose **Next step**, **Run rest** or **Stop**.
3. During automatic replay, choose **Take over** and wait for **In your hands** before editing the page. If you switch tabs, **Go to tab** returns to the original one. Resume checks the page address recorded at handoff. Stop lets the current action finish and keeps previous changes. A single script or a final action already in progress cannot be paused.
4. If a text, field value or visibility check fails, correct the page and choose **Recheck this step only**. No other actions run. **Run again** asks for confirmation and starts at step 1, which may repeat a submission. For an **Unconfirmed** result, inspect the page first.

If an action fails, the panel flags read-only fields, disabled controls, moving targets and overlapping dialogs. Check whether earlier actions can safely run again before replaying.

Failed checks distinguish hidden targets, failed reads and mismatches. For short ordinary labels, **Expected to contain** and **Actual** show the same normalized whitespace used by the check. Field values, editable content, long text and recognized sensitive text are omitted. Detection has limits, so keep secrets out of text assertions. The comparison stays in the run details for this panel session. Clear the history or close the panel to remove it.

**Activity** lists up to eight recent runs for the current panel session. Opening an entry only shows its details. Clear these summaries separately or close the panel to discard them. Chat history and the activity feed are managed separately. Closing the panel requests a stop before the next step. Use a matching daemon for live controls. Older daemons return only the final result.

### Direct One-Liner Shortcuts
```bash
browserpilot clients                                 # List connected browsers/profiles (* = default)
browserpilot daemon use edge                         # Pin default target browser/profile
browserpilot tabs --browser chrome                   # List open tabs in a specific browser
browserpilot open https://example.com                # Open & zero-click attach a tab
browserpilot snapshot -i --viewport                  # Interactive + viewport-only AXTree (-87% to -98.7% tokens)
browserpilot snapshot --scope "#modal" --max-chars 8000 # Shadow-piercing scoped + char-budgeted snapshot
browserpilot snapshot --frame 'iframe#outer >> iframe#inner' --full  # Read controls and refs in a nested frame
browserpilot click e3 --diff                         # Trusted click + inline post-action page diff
browserpilot fill e4 "hello world" --diff            # Rich-text & SPA-safe input + inline diff
browserpilot scroll down --until 'text="Load More"'  # Virtual-scroll finder
browserpilot drag "#card" "#column" --mode auto      # Pointer or HTML5 DataTransfer drag-and-drop
browserpilot tap "#cta"                              # Mobile CDP touch tap
browserpilot swipe "#slide-1" "#slide-2"             # Mobile CDP touch swipe
browserpilot screenshot ./page.png --full-page       # CSS-scaled screenshot (--grid / --zoom)
browserpilot labeled-screenshot ./som.png            # Vimium-style Set-of-Mark labeled shot
browserpilot console --level error --since-last      # Incremental console errors & exceptions
browserpilot network --failed                        # Failed HTTP requests (sensitive headers auto-redacted)
browserpilot styles "#submit-btn"                    # DevTools Styles cascade (file:line)
browserpilot react "#submit-btn"                     # React Fiber component + _debugSource
browserpilot perf metrics                            # Core Web Vitals + CDP metrics
browserpilot codegen https://example.com --format batch -o flow.json  # Live workflow recorder
browserpilot run flow.json --trace replay.html --open                 # Replay in logged-in Chrome + visual Trace
browserpilot run flow.json --headless --trace ci-replay.html          # Zero-daemon headless CI replay + Trace
browserpilot launch --headless && browserpilot launch status && browserpilot launch stop  # Managed isolated Chrome
browserpilot trace open replay.html                                   # Open single-file HTML Trace Viewer
```

---

## Complete MCP Tool Matrix (59 Tools, Tiered by Profile)

Default `browserpilot mcp` advertises the **20-tool `core` profile** (`--caps` unlocks optional groups; `--full` exposes all 59):

| Profile / Group | Tools |
| :--- | :--- |
| **`core` (Default — 20 tools)** | `browser_status`, `browser_tabs`, `browser_open_tab`, `browser_select_tab`, `browser_close_tab`, `browser_navigate`, `browser_snapshot` (`interactiveOnly`, `wrapUntrusted`, `frame`, `scope`, `search`), `browser_find` (EN/ZH fuzzy element finder across DOM/Shadow/OOPIF), `browser_screenshot` (`grid`, `zoom`, `clip`), `browser_labeled_screenshot`, `browser_click` (`returnDiff`), `browser_fill` (`returnDiff`, ProseMirror/Slate safe), `browser_select_option`, `browser_press_key`, `browser_scroll` (`untilTarget` virtual-scroll), `browser_wait`, `browser_handoff`, `browser_console`, `browser_network` (auto-redacted), `browser_exec` (Code Mode + `sandboxMode`) |
| **`interaction` (9 tools)** | `browser_check`, `browser_fill_form`, `browser_type`, `browser_hover`, `browser_drag` (Pointer + HTML5 `DataTransfer` + canvas `points`), `browser_touch` (`tap`/`swipe`), `browser_upload_file`, `browser_handle_dialog`, `browser_batch` |
| **`extraction` (7 tools)** | `browser_tabs_context` (parallel multi-tab `read_all` + tab group `organize`/`group`/`ungroup`), `browser_frames`, `browser_clean_html`, `browser_markdown`, `browser_inspect_element`, `browser_pinned`, `browser_evaluate` |
| **`devtools` (7 tools)** | `browser_network_intercept`, `browser_styles`, `browser_react_info`, `browser_debugger`, `browser_live_edit`, `browser_performance`, `browser_cdp` |
| **`context` (11 tools)** | `browser_history`, `browser_clipboard`, `browser_pdf`, `browser_init_script`, `browser_permissions`, `browser_emulate`, `browser_cookies`, `browser_storage`, `browser_shortcuts` (reusable `/shortcut` workflows), `browser_schedule` (daemon recurring tasks), `browser_memory` (local per-site memory) |
| **`media` (5 tools)** | `browser_record`, `browser_gif` (zero-dep animated GIF creator), `browser_downloads`, `browser_action_recorder`, `browser_trace` |

---

## Safety & Built-in Guardrails

1. Configure approval mode, profile labels and domain rules in the side panel under **Settings**. You can also set `BROWSERPILOT_APPROVAL_MODE=high-risk|strict`. Actions requiring confirmation show an in-page approval card.
2. Use **Activity** to review action status and timing or clear the log. Export `flow.json` from **Flows → Record**.
3. **Automatic Secret Redaction**: `Authorization`, `Cookie`, `Set-Cookie`, `X-API-Key`, password fields, Bearer tokens, and secret query params are redacted by default in HTML Trace reports and `browser_network` detail responses (`includeSensitive: true` to inspect explicitly).
4. **Prompt-Injection Untrusted Content Boundary**: Pass `--wrap-untrusted` (`wrapUntrusted: true` or `BROWSERPILOT_UNTRUSTED_BOUNDARY=1`) on `snapshot` / `markdown` / `html` to wrap external webpage data in `<untrusted_page_content>` boundary tags.
5. **Optional Restricted `exec` Guardrail**: Set `--restricted-sandbox` (`BROWSERPILOT_SANDBOX_MODE=restricted`) to block `child_process`, `fs`, `net`, `http`, arbitrary module imports, and dynamic `eval`/`Function` code generation inside `browser_exec` while keeping all pure-CDP browser APIs intact. *(Note: implemented on Node.js `vm` as an accidental-misuse guardrail for AI-generated scripts, not an OS-level isolation boundary against actively malicious code.)*
6. **Profile-Wide Wipe Protection & Domain Rules**: Destructive CDP commands (`Network.clearBrowserCookies`, `Network.clearBrowserCache`) are hard-blocked at both core and extension layers; domain denylists and one-click `Pause` live right in the extension popup.
7. **Zero-Error Chrome MV3 Verification**: Automated CI (`ubuntu-latest`, `macos-latest`, `windows-latest`) verifies Chrome's real `chrome://extensions` Developer Mode Error Console (`chrome.developerPrivate.getExtensionsInfo()`) records **0** `manifestErrors`, `runtimeErrors`, and `runtimeWarnings`.

---

## SDK entry points and local tests

For a new integration, use `DaemonClient` to connect to the daemon, resolve a browser and tab once with `resolveTarget`, and reuse that target in `callTool`. For a separately managed CDP browser, use `DirectCDPTransport` and `SessionManager`. Read workflow files with `parseWorkflowPayload`. The existing top-level exports remain available for compatibility.

After building the workspace, set `BROWSERPILOT_CHROME_BIN` to the Chrome for Testing executable and run `pnpm -r --workspace-concurrency=1 test`. Set `BROWSERPILOT_REQUIRE_BROWSER_TESTS=1` to fail when the browser is missing. Otherwise local browser tests show up as skipped. The tests use temporary profiles and wait for Chrome to exit before cleanup.

## Packages

- [`packages/protocol`](./packages/protocol) — Shared types, JSON-RPC bridge schema, Native Messaging framing codec (64 MB incoming + chunking), redaction & risk-classification guards.
- [`packages/core`](./packages/core) — 100% pure-CDP automation (rich text, virtual scroll, HTML5 DnD, mobile touch), perception, DevTools debugging suite, ffmpeg recorder, Trace Viewer, and stateful sandbox.
- [`packages/extension`](./packages/extension) — Zero-click Chrome Manifest V3 extension with Simplified Chinese default / English toggle, closed-Shadow-DOM floating capsule, Popup, and Companion Side Panel.
- [`packages/server`](./packages/server) — Publishable npm package `browserpilot-cdp` (authenticated multi-browser Daemon, auto-start service manager, Native Messaging Host installer, stdio & Streamable HTTP MCP Server, CLI, workflow replay runner, and TypeScript SDK).
- [`skills/browserpilot/SKILL.md`](./skills/browserpilot/SKILL.md) — Ready-to-deploy skill instructions for AI coding agents.

## License

[MIT](./LICENSE) — see [CHANGELOG.md](./CHANGELOG.md) for full iteration history.
