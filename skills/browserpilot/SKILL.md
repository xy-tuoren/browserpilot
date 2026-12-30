---
name: browserpilot
description: Control, automate, and debug the user's real logged-in Chrome browser (existing cookies, logins, and tabs) via BrowserPilot CLI or MCP. Use when the user asks to open or interact with web pages, click buttons, fill forms, handle JS-heavy or authenticated sites, take screenshots, inspect console errors, failed network requests, CSS styles, React components, performance/Web Vitals, downloads, or record browser flows. Do not use for simple static public page reads that do not need a browser.
---

# BrowserPilot — Real Chrome Automation & DevTools Guide

BrowserPilot controls the user's running Chrome browser (with existing logins, cookies, and tabs) or a Direct CDP Chromium instance via pure CDP with zero per-tab confirmation clicks.

## 1. Choose Mode (MCP vs CLI)

- **If `browser_*` MCP tools are available in this session**: prefer calling them directly (`browser_screenshot` and `browser_labeled_screenshot` return inline image blocks automatically).
- **Otherwise use the `browserpilot` CLI** in the shell.
- Check readiness with `browserpilot doctor --check`. To test the bridge without touching an existing page, use `browserpilot doctor --smoke`. This opens and closes a local demo tab.
- When several browsers are connected, run `browserpilot clients`, then `browserpilot tabs --client <id>`. Pass `--client <id> --tab <tabId>` together or supply `clientId` and `tabId` in MCP. Reconfirm both after a disconnect. Check the actual page before repeating any action that returned an unknown outcome.
- If a command reports no browser connected, run `browserpilot doctor` to diagnose (extension not loaded in `chrome://extensions` vs daemon stopped) and tell the user clearly instead of guessing.

## 2. Core Workflow

### Complete one task

- Keep the same browser and tab for follow-ups. Check `browserpilot tabs` or `browser_tabs` before opening another page. Leave `tabGroup` unset unless the user asks for a separate group. Never turn a task title into a group name.
- Start with the advertised tools. A browser-only agent gets `browser_batch` in its default profile. For a standalone MCP host use `browserpilot mcp --caps=interaction`. If a tool is absent, use the available individual actions and `browser_wait`.
- Open or navigate with `returnSnapshot: true` to get page content and refs together. On existing pages use `browser_snapshot` or `browser_find`. Pin both `clientId` and `tabId` from the result. Use the exact observed refs, including for checks. Refresh after navigation or remounts. A full snapshot also labels visible status and alert regions.
- For known steps on one tab, send one batch with the fresh observation's `operationId`. Use a new ID for each new plan. When a form remounts native fields during the plan, `recoverFields: true` can follow stable, uniquely identified fields. Prefer `strict: true` for named controls. Wait for the page's actual condition before using a newly rendered field. Finish with an assertion on the requested outcome. Set `returnSnapshot: true` explicitly when you need a receipt number or the current view on a failed check. Use `returnSnapshot: false` when the assertion suffices.
- Read MCP `structuredContent` or CLI `--json`, even on an error. Only a passing final assertion yields `verified`. For `completed`, check the business result separately. On interruption, keep the original routing fields and call `browser_batch` with just `operationId` to poll. CLI agents use `batch --status <id> --json`.
- To stop a tracked plan, send `cancel: true` and its ID without steps, or use `batch --cancel <id> --json`. Poll while `cancelRequested` is true. An action already dispatched may still finish.
- If the receipt gives `resumeFrom`, send the ID, that step number, the same field recovery setting and all remaining steps starting at the failed check. If only the last check failed, send just that one step. Earlier actions are skipped. Otherwise inspect `completed`, `failedStep`, `reason` and `next`. Recheck with `browser_wait` and a selector plus `expectedText` (contains), `expectedExactText` (whole text) or `expectedValue` (field). For counts or status labels use `assert_text_exact` in a batch or `wait --selector "#count" --exact-text "1"` in the CLI. Keep that check unchanged on resume. For an unknown outcome, inspect current state before deciding what to do. Never reissue a submission just to verify it.

```sh
# Use the three IDs from snapshot --json on the intended page.
browserpilot batch - --client "$CLIENT_ID" --tab "$TAB_ID" --operation-id "$OPERATION_ID" --json <<'JSON'
[
  {"action":"fill","target":"role=searchbox","value":"Cedar","strict":true},
  {"action":"press_key","key":"Enter"},
  {"action":"assert_text","target":"role=status","value":"Results for Cedar"}
]
JSON
```

### Tool details

1. **Discover the intended tab, bookmarks, and frame**
   ```bash
   browserpilot tabs
   browserpilot tabs read-all --mode summary
   browserpilot bookmarks tree --folders-only
   browserpilot bookmarks batch - --folder "设计与内容/动效" --json <<'JSON'
   [{"title":"Codrops","url":"https://tympanus.net/codrops/"}]
   JSON
   browserpilot frames --tab <id>
   browserpilot open https://example.com
   browserpilot open https://example.com --background --no-group --snapshot --json
   browserpilot activate <tabId>   # or: browserpilot activate --url github.com
   ```
   - Always pass `--tab <id>` (or `tabId` in MCP) when multiple tabs are open so you never act on the wrong tab.
   - **Native Chrome Bookmarks**: use `browser_bookmarks` (CLI: `browserpilot bookmarks tree|search|add|mkdir|batch|update|move|remove`, sandbox: `bookmarks.*`) to inspect folders, search, and batch-save bookmarks directly into Chrome's live synced Bookmarks (with duplicate skipping and `ensureFolder` auto-folder creation) — never try to attach to `chrome://bookmarks` or edit `AccountBookmarks` files directly.
   - **Tab reuse** — In Chrome, `open` prefers this task’s idle page matching the full URL in this window, then an unclaimed match. Independent MCP connections skip each other’s pages even after release. Keep a page marked `reused: true` open. To compare two copies, use `open --new` (MCP `reuse: false`).
   - **Follow-ups** — Keep the same `--session` for one task, including rechecks. To continue it via MCP, pass the same `sessionId`. With no explicit session, CLI and stdio MCP processes sharing a `CODEX_THREAD_ID` share a task. Give parallel tasks distinct sessions.
   - **Groups** — Chrome groups new AI tabs and popups by task by default. The group stays with its task while those pages remain open. Existing tabs stay in place unless the user opts into temporary grouping. Reserve `--tab-group "<name>"` on `open` or `session new` for an explicitly requested group. For a temporary ungrouped lookup use `--background --no-group --json`. Organize existing tabs only on request.
   - Use `browserpilot activate <tabId>` (alias `focus`) or `tabs.activate(tabOrId)` in `exec` to bring a background tab to the foreground when needed, and `browser_tabs_context` (`tabs read-all`) / `tabs organize` to synthesize or organize multiple tabs.
2. **Perceive the page before acting**:
   ```bash
   browserpilot find "search input" --tab <id>
   browserpilot snapshot -i --viewport --tab <id>
   browserpilot snapshot --tab <id> --search "Sign in|Submit"
   browserpilot snapshot --tab <id> --scope "main" --full
   browserpilot labeled-screenshot ./som.png --tab <id>
   ```
   - `browser_find` / `browserpilot find "<query>"` locates elements by English or Chinese natural-language description across DOM, open Shadow DOM, and iframes, returning live clickable `[eN]` refs without pulling a full snapshot. Use `--frame "iframe#orders >> iframe#east" --viewport` for a specific nested view, or `--main-only` for the root. Narrow ambiguous frames before acting.
   - `snapshot -i` (`interactiveOnly: true`) keeps interactive controls and their enclosing landmarks. Use `--viewport` (`viewportOnly: true`) to reduce context on large pages. On the local 11,000-node table this returned about 242 tokens compared with 20,517 for the full snapshot.
   - `browser_snapshot` enforces a soft `maxChars` budget (`32000` by default; `0` disables) so huge pages never blow up context windows; `scope` pierces open Shadow DOM, falls back to ARIA landmarks (`main`/`nav`/`dialog`), and prints an actionable hint (`--scope "[role=dialog]"`) if a scoped snapshot is empty while a visible Portal dialog/modal is open outside the scope.
   - `snapshot` (without `-i`) includes headings and static text; repeated calls return concise diffs by default (pass `--full` / `showDiffSinceLastCall: false` to force full output).
   - Use `labeled-screenshot` (Set-of-Mark overlays) when spatial layout or icon-only buttons matter.
3. **Interact & wait with trusted CDP input**:
   ```bash
   browserpilot fill e4 "alice@example.com" --tab <id>
   browserpilot click '.card:has-text("Pro") >> role=button[name="Continue"]' --tab <id>
   browserpilot wait --selector "#spinner" --state hidden --tab <id>
   browserpilot wait --selector "role=status" --expected-text "Saved" --tab <id> --json
   browserpilot key Enter --tab <id>
   ```
   - Actions: `click` (checks occlusion/stability, reports newly opened popup tabs & JS dialogs; pass `force: true` to override or `returnDiff: true` / `--diff` to append compact interactive AXTree diff immediately), `check`/`uncheck` (idempotent), `fill` (supports inputs, textareas & ProseMirror/Slate/TipTap rich-text `contenteditable` editors), `fill-form`, `type`, `key` (`down`/`up`/`repeat` + macOS/Chrome `Cmd+a/c/v/z` editing commands), `hover`, `scroll` (smart inner SPA container detection + `--until <locator>` virtual-scroll finder), `drag` (auto-detects HTML5 `draggable="true"` `DataTransfer` vs pointer drag + `--points` canvas strokes), `tap`/`swipe` (`browser_touch` mobile CDP Touch Events), `select`, `upload` (including custom file-chooser buttons), `wait` (`selector`+`state`, `text`+`gone`, `url`, `response`, `fn`, `popup`, `frame`), `clipboard`, `pdf`, `init-script`, `permissions`, `batch`, `handoff`.
   - Targets accept refs (`e5`), CSS (`#submit`), chained `>>` pipelines (`.card >> has-text=Pro >> button >> first`), Playwright `:has-text(...)` / `:visible` shorthands, `role=`, `label=`, `placeholder=`, `testid=`, `text=`, `xpath=`, cross-iframe (`iframe#pay >> button`), or `pinned`. Visible elements are prioritized automatically.
4. **DevTools Debugging, Codegen & Visual Trace**:
   ```bash
   browserpilot console --level error --since-last --tab <id>
   browserpilot network --failed --tab <id>
   browserpilot styles "#submit-btn" --tab <id>
   browserpilot react "#submit-btn" --tab <id>
   browserpilot perf metrics --tab <id>
   browserpilot codegen https://example.com --format playwright -o flow.spec.ts
   browserpilot codegen --client <id> --tab <tabId> --format batch -o flow.json
   browserpilot run ./flow.json --client <id> --tab <tabId> --trace ./replay-trace.html --open
   browserpilot run ./flow.json --headless --trace ./ci-trace.html
   browserpilot launch --headless && browserpilot launch status && browserpilot launch stop
   browserpilot trace start --title "Checkout Debug" --tab <id>
   browserpilot trace stop ./trace.html --open --tab <id>
   browserpilot gif start --tab <id> && browserpilot gif export ./demo.gif --tab <id>
   browserpilot shortcut save daily ./flow.json && browserpilot shortcut run daily
   browserpilot schedule add hourly-check --every 1h --flow ./flow.json
   browserpilot memory set github.com merge_btn "button:has-text('Squash')"
   ```
   - `browser_gif` / `browserpilot gif` — records step-by-step interactions with click indicators, action captions, and progress bars into crisp shareable animated `.gif` files (works with `ffmpeg` or built-in zero-dependency GIF89a encoder; `browser_record` also supports `.gif` output).
   - `browser_shortcuts` / `browser_schedule` / `browser_memory` — reusable local `/shortcut` workflows (`~/.browserpilot/shortcuts/`), Daemon recurring scheduled tasks (`~/.browserpilot/schedules.json`), and local-first per-domain site memories (`~/.browserpilot/memory.json`).
   - `browser_network_intercept` / sandbox `route()` — mock, fulfill, modify, or abort API responses via CDP `Fetch`.
   - `browser_debugger` / `browser_live_edit` — breakpoints, call frames, live JS/CSS patching.
   - `browser_action_recorder` / `browserpilot codegen` — records clicks, checks, fills, Shadow DOM/iframes, and `Alt+Shift+Click` assertions into Playwright TS, BrowserPilot JS, `browser_batch` JSON, or Agent Skill Markdown.
   - `browserpilot run <flow.json> [--headless] --trace report.html` — replays recorded JSON / `browser_batch` workflows on either your logged-in Chrome or an ephemeral headless Chrome for CI (`--headless`), with assertions and automatic HTML Trace generation.
   - `browserpilot launch [--headless] | status | stop` — manages isolated Chrome instances with auto-allocated ports and automatic ephemeral profile cleanup.
   - `browser_trace` / `browserpilot trace` / `browserpilot exec --trace report.html` — self-contained interactive HTML Trace Viewer with automatic sensitive header/token redaction, Before/After screenshots, click reticle, DOM summary, Console logs, and Network response previews.

## 3. Stateful JS Sandbox (`browserpilot exec`)

> **Important:** BrowserPilot is **100% pure CDP** — use the built-in sandbox helpers (`locator()`, `frameLocator()`, `route()`, `waitForFileChooser()`, `trace`, `t.page.*`, `mouse`, `keyboard`, `onResponse`) rather than importing Playwright.

```bash
SID=$(browserpilot session new)
browserpilot exec -s "$SID" --trace ./run-trace.html - <<'JS'
  const t = await tabs.open("http://localhost:3000", { background: true, noGroup: true });
  state.tab = t;
  await waitForSelector("#email", { tab: t });
  await fill("#email", "alice@example.com");
  const title = await evaluate((prefix) => `${prefix}: ${document.title}`, "Page", { tab: t });
  const card = await locator(".card");
  await card.filter({ hasText: "Pro" }).locator('role=button[name="Sign in"]').click();
  console.log(title, await snapshot({ tab: t }));
  await tabs.close(t);
JS
```

- **Script input**: pass inline `-e "<js>"`, a file `-f script.js`, or read multi-line scripts directly from stdin via `-`, `-f -`, or a pipe/heredoc without temporary files.
- **Clean stdout**: on successful `exec`, noisy page console/CSP errors are deduplicated and collapsed into a single summary line by default; pass `--verbose-errors` (or `--console`, MCP `verboseErrors: true`) to print the deduplicated error list (each truncated to ≤ 240 chars with `(×N)` counts).
- **Direct JS functions**: `evaluate(fnOrExpr, ...args)` and `tab.page.evaluate(fnOrExpr, ...args)` accept direct functions as well as string expressions — no multi-layer quote escaping required. `tabs.close(tabOrId)` and `tabs.activate(tabOrId)` accept either a tab object from `tabs.open()` or a numeric `tabId`.

Available sandbox globals: `state`, `tabs` (`list`, `open`, `use`, `activate`, `current`, `close`, `readAll`, `group`, `ungroup`, `organize`), `bookmarks` (`tree`, `search`, `create`, `createFolder`, `batchCreate`, `update`, `move`, `remove`), `navigate`, `locator`, `frameLocator`, `find`, `click`, `dblclick`, `rightClick`, `hover`, `fill`, `type`, `pressKey`, `check`, `uncheck`, `selectOption`, `uploadFiles`, `waitForFileChooser`, `route`, `unroute`, `scroll`, `scrollUntil`, `drag`, `tap`, `swipe`, `touch`, `mouseStroke`, `mouse`, `keyboard`, `fillForm`, `handoff`, `evaluate`, `getLocatorString`, `listFrames`, `snapshot`, `screenshot` (`grid`, `zoom`), `pdf`, `screenshotWithLabels`, `cleanHTML`, `markdown`, `inspect`, `clipboard`, `addInitScript`, `removeInitScript`, `grantPermissions`, `emulate`, `getLatestLogs`, `getNetwork`, `onRequest`, `onResponse`, `getStyles`, `getReactInfo`, `waitForPageLoad`, `waitForSelector` (`state`), `waitForText` (`gone`), `waitForUrl`, `waitForResponse`, `waitForFunction`, `waitForPopup`, `getDebugger`, `getLiveEditor`, `getRecorder`, `gif`, `getPerformance`, `downloads`, `actionRecorder`, `trace`, `cdp`, `sleep`, `createDemoVideo`.

## 4. Safety & Pitfalls

- Use `browserpilot <command> --help` for command-specific examples and `browserpilot --help --all` for the full reference. For automation, parse stdout with `--json` and keep stderr separate. A nonzero exit can still include a useful receipt.
- For a user preference, ask via `browser_handoff` with 2–6 distinct `choices` or `browserpilot handoff "Export format?" --choices '["CSV","PDF"]' --json`. On `waiting_for_user`, wait. A successful `choiceIndex` is zero-based. A choice grants no permission. Observe again after any handoff.
- When `ask --json` exits 2 with `needs_input`, present the questions to the user. If `next` is `reply`, use `ask --reply <replyId> "<answer>" --json` within 15 minutes in the same permission mode. Never guess answers or repeat a completed action.
- If stderr reports `waiting_for_approval` or MCP reports a pending page decision, wait for the user on the original tab. Never click an approval card yourself. Verify the outcome before retrying. Interactive agent permissions use `browserpilot ask --permission-mode ask`. Pending permission prompts are denied in machine mode.

- **Confirm before irreversible actions**: ask the user before submitting payments, deletions, account/security modifications, or publishing public posts (or enable `BROWSERPILOT_APPROVAL_MODE=high-risk` for automatic in-page confirmation cards with `Allow Once` / `Trust This Site` / `Deny`).
- **Prompt-injection & secret hygiene**: pass `--wrap-untrusted` (`BROWSERPILOT_UNTRUSTED_BOUNDARY=1`) to wrap external webpage data in `<untrusted_page_content>` tags; sensitive headers (`Authorization`, `Cookie`) and tokens are redacted automatically in Trace reports and `browser_network` details. Use `--restricted-sandbox` (`BROWSERPILOT_SANDBOX_MODE=restricted`) as an accidental-misuse guardrail blocking `fs`/`child_process`/`net` and `eval`/`Function` inside `browser_exec` (note: Node `vm` is not an OS isolation boundary for malicious code).
- **Multi-browser routing**: use `browserpilot clients`, `browserpilot daemon use <client|browser|profile>`, or pass `--browser <name>` / `--profile <label>` when multiple browsers or profiles are connected.
- **Human Handoff for CAPTCHAs / 2FA / Manual steps**: never bypass Cloudflare Turnstile, reCAPTCHA, passkeys, or OTP prompts — use `browser_handoff` / `browserpilot handoff "<instruction>"` so an in-page card appears in Chrome and resumes automatically when the user finishes.
- **Debugger conflict**: if Chrome reports `Another debugger is already attached`, Chrome DevTools or another extension holds that tab — ask the user to close DevTools on that tab or open a fresh tab with `browserpilot open`.
- **Restricted URLs**: Chrome forbids attaching to `chrome://`, `chrome-extension://`, `devtools://`, and Chrome Web Store pages.
- **Profile safety**: never attempt profile-wide cookie/cache wipes (blocked automatically by BrowserPilot); use page-scoped `browser_cookies` instead.

## 5. Detailed Reference

`browserpilot mcp` advertises the 22-tool `core` profile including `browser_exec` by default over stdio or Streamable HTTP (`--http --port 19889`). Pass `--full` or `--caps=interaction,extraction,devtools,context,media` to expose all 60 MCP tools. For full chained/cross-iframe locator grammar, DevTools debugging/live-edit/mocking/codegen/trace workflows, and complete CLI options, read [REFERENCE.md](./REFERENCE.md).
