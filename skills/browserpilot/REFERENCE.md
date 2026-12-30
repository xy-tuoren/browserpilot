# BrowserPilot Complete Reference

## 1. All 60 MCP tools (`browserpilot mcp --full`)

The default profile advertises 22 tools. Use `--caps` to request additional groups.

| Category | Tools | Key Notes |
| :--- | :--- | :--- |
| **Browser, Tabs, Bookmarks & Frames** | `browser_status`, `browser_tabs`, `browser_bookmarks`, `browser_frames`, `browser_open_tab`, `browser_close_tab`, `browser_select_tab` | `browser_bookmarks` reads, searches, creates, batch-saves (with `skipDuplicates` + `ensureFolder`), updates, moves, and removes Chrome bookmarks directly via `chrome.bookmarks` (syncing with Google Account Bookmarks). `browser_frames` lists main, same-origin, and cross-origin OOPIF frames. `browser_open_tab` normalizes bare domains (`example.com`, `localhost:3000`) and supports `background: true` (non-focusing) and `noGroup: true` (suppresses Chrome Tab Group creation). Keep `reused: true` pages open. Use `reuse: false` to force a new tab. |
| **Navigation & Perception** | `browser_navigate`, `browser_history`, `browser_snapshot`, `browser_screenshot`, `browser_labeled_screenshot`, `browser_clean_html`, `browser_markdown`, `browser_inspect_element`, `browser_pinned` | `browser_snapshot` supports `frame`, `scope` (with Shadow DOM piercing, ARIA landmark fallback, and Portal dialog empty-tree hints), `search`, and incremental diffs. `browser_screenshot` auto-hides overlays and supports `grid` + `zoom`. `browser_inspect_element` returns `recommendedLocator`. |
| **Trusted Interaction & Waits** | `browser_click`, `browser_check`, `browser_fill`, `browser_fill_form`, `browser_type`, `browser_press_key`, `browser_hover`, `browser_scroll`, `browser_drag`, `browser_select_option`, `browser_upload_file`, `browser_handle_dialog`, `browser_wait`, `browser_batch`, `browser_handoff` | `browser_click` & `browser_fill` run Playwright-grade auto-waiting retry loops across DOM remounts, animations, overlays, and disabled states, support `strict` mode, and never scroll already-visible popovers. `browser_upload_file` works on both `<input type="file">` AND dynamic off-DOM file-chooser buttons. `browser_check` handles `sr-only` switches wrapped in `<label>`. `browser_wait` supports `selector`+`state`, `text`+`gone`, `url`, `responseUrl`, `fn`, `popup`, and `frame`. |
| **Context & System Control** | `browser_clipboard`, `browser_pdf`, `browser_init_script`, `browser_permissions`, `browser_emulate`, `browser_cookies`, `browser_storage` | `browser_clipboard` reads/writes plain text & rich HTML. `browser_pdf` exports PDF via CDP `Page.printToPDF`. `browser_init_script` injects scripts before page JS across navigations. `browser_permissions` grants/resets browser permissions. |
| **DevTools Debugging** | `browser_evaluate`, `browser_console`, `browser_network`, `browser_network_intercept`, `browser_styles`, `browser_react_info`, `browser_debugger`, `browser_live_edit`, `browser_performance`, `browser_cdp` | `browser_evaluate` supports `frame` targeting. `browser_network` with `requestId` returns headers, timing, initiator stack, and body. `browser_styles` returns clean author rules with `file:line`. |
| **Tab context and search** | `browser_tabs_context`, `browser_find` | Read a set of tabs or find targets on a specific page. Pass `clientId` with the appropriate tab IDs. |
| **Touch and diagnostics** | `browser_touch`, `browser_gif`, `browser_trace` | Tap or swipe, record visual steps, or inspect an execution trace. |
| **Saved tasks** | `browser_shortcuts`, `browser_schedule`, `browser_memory` | Save and replay declarative step flows (including direct AI save from Side Panel chat), schedule a workflow, or maintain local per-site notes. |
| **Downloads, Media & Sandbox** | `browser_downloads`, `browser_action_recorder`, `browser_record`, `browser_exec` | `browser_action_recorder` captures user steps + concurrent XHR/Fetch API calls & dialogs/errors. `browser_exec` exposes fluent `locator()`, `navigate()`, direct function `evaluate(fn, ...args)`, `onResponse`, `mouse`, `keyboard`, and DevTools handles; suppresses noisy page console/CSP errors to a 1-line summary on success unless `verboseErrors: true`. |

### Chrome tab reuse and groups

- `browser_open_tab` and `browserpilot open` prefer an idle exact URL match in the current window, including query and fragment. They prefer the task’s own page, then an unclaimed page. Independent MCP connections skip each other’s pages even after release.
- Use the same `sessionId` across follow-ups, matching the CLI `--session` to continue a task across clients. With no explicit session, CLI and stdio MCP processes sharing a `CODEX_THREAD_ID` share a task. Use distinct sessions for parallel work.
- **New only** (default) groups new AI tabs and popups by task in each window. The group stays with its task while its pages remain open. **New & controlled** temporarily includes existing ungrouped pages during interaction or debugging. **Off** leaves existing groups intact.
- Automatic group titles use a fixed vocabulary or a stable label such as “AI task A”. The side panel lists controlled pages by task. Page numbers appear when several pages are under control and stay reserved until the tabs close. Use actual `tabId` values from `browser_tabs` in tool calls.

---

## 2. Rich & Chained Locator Syntax

Works across `click`, `check`, `fill`, `type`, `hover`, `scroll`, `select_option`, `upload_file`, `wait`, `inspect_element`, `styles`, and `react_info` — automatically prioritizes visible matches over hidden responsive duplicates and pierces Shadow DOM + same-origin & cross-origin OOPIF iframes:

- **Snapshot ref**: `e1`, `e12` (or `@e12`)
- **CSS selector**: `#submit-btn`, `.modal button[type="submit"]`
- **Chained pipeline (`>>`)**: `.card >> has-text="Pro" >> role=button[name="Upgrade"] >> first`
- **Playwright shorthands**: `button:has-text("Save"):visible`, `.card:has-text("Pro") >> button`
- **ARIA role**: `role=button[name="Save"]`, `role=button[name="Save"][exact=true]`, `role=textbox[name="Email"]`
- **Semantic attributes**: `label=Email address`, `placeholder=Search`, `testid=submit-cta`, `alt=Logo`, `title=Close`
- **Text & XPath**: `text=Continue`, `text="Exact Label"`, `text=/^Sign (in|up)$/i`, `xpath=//button[@data-action="buy"]`
- **Virtual rows**: Search with `scroll --target <list> --until 'role=button[name="Pin item"]'` or `--until 'text=item'`. Quoted text includes child labels such as row numbers. Omit `--amount` to keep successive viewports overlapping. After a miss, observe before continuing. `stoppedBy` distinguishes the attempt limit, an edge and a stalled container.
- **Filters & indices**: `>> has-text="Pro"`, `>> has=.badge`, `>> visible=true|false`, `>> first`, `>> last`, `>> nth=1` / `>> nth=-1`
- **Cross-iframe piercing**: `iframe#checkout >> role=button[name="Pay"]` (works for both same-origin and cross-origin OOPIF iframes)
- **User-pinned element**: `pinned` (element pinned via right-click context menu in Chrome)

---

## 3. CLI Command Reference

```bash
# Diagnostics & daemon lifecycle
browserpilot --help [--all]
browserpilot <command> --help
browserpilot setup [--unpacked] [--dry-run] [--verbose] [--json]
browserpilot doctor [--check | --smoke] [--client <id>] [--json]
browserpilot clients [--json]
browserpilot skill [--path | --raw | --reference]
browserpilot status [--json]
browserpilot ask "<prompt>" [--permission-mode browser-only|ask|auto] [--json]
browserpilot ask --reply <replyId> "<answer>" [--permission-mode browser-only|ask|auto] [--json]
browserpilot daemon start | stop | restart | status
browserpilot browser start [--headless] [--cdp-port 9222]
browserpilot connect-cdp http://127.0.0.1:9222

# Tabs, bookmarks, frames & navigation
browserpilot tabs [--json]
browserpilot bookmarks tree [--folder <path>] [--parent <id>] [--depth <N>] [--folders-only] [--json]
browserpilot bookmarks search "<query>" [--url <url>] [--title <title>] [--limit <N>] [--json]
browserpilot bookmarks add <url> [--title "<name>"] [--folder <path>] [--ensure-folder] [--skip-duplicates] [--json]
browserpilot bookmarks mkdir "<folderName>" [--folder <parentPath>] [--ensure-folder] [--json]
browserpilot bookmarks batch <items.json|-> [--folder <path>] [--no-ensure-folder] [--no-skip-duplicates] [--json]
browserpilot bookmarks update <id> [--title "<name>"] [--url <url>] [--json]
browserpilot bookmarks move <id> [--folder <path>] [--parent <id>] [--index <N>] [--ensure-folder] [--json]
browserpilot bookmarks remove <id> [--recursive] [--json]
browserpilot frames [--tab <id>]
browserpilot open <url> [--session <id>] [--new] [--snapshot] [--tab-group <name>] [--background] [--no-group] [--json]
browserpilot activate [<tabId>] [--tab <id>] [--url <substr>] [--json]   # alias: focus
browserpilot navigate <url> [--snapshot] [--tab <id>] [--json]
browserpilot back | forward | reload [--ignore-cache] [--tab <id>]
browserpilot close [<tabId>] [--tab <id>]

# Perception, locators & screenshots
browserpilot find "<query>" [--frame "<id|name|url|selector>" | --main-only] [--limit <N>] [--viewport] [--tab <id>] [--json]
browserpilot snapshot [--json] [--tab <id>] [--search "<regex>"] [--scope "<css|ref>"] [--frame "<frame>"] [--full]
browserpilot markdown [--search "<regex>"] [--full] [--tab <id>]
browserpilot html [--selector "<css>"] [--search "<regex>"] [--full] [--tab <id>]
browserpilot locator <ref|selector> [--tab <id>]
browserpilot screenshot [outputPath] [--full-page] [--grid] [--zoom x,y,w,h] [--clip x,y,w,h] [--tab <id>]
browserpilot labeled-screenshot [outputPath] [--tab <id>]

# Actions & waits
browserpilot click <ref|locator> [--force] [--strict] [--timeout <ms>] [--double] [--button left|right|middle] [--modifiers Meta,Shift] [--tab <id>]
browserpilot check | uncheck <ref|locator> [--strict] [--timeout <ms>] [--force] [--tab <id>]
browserpilot fill <ref|locator> <value> [--strict] [--timeout <ms>] [--tab <id>]
browserpilot fill-form '<json-fields>' [--tab <id>]
browserpilot select <ref|locator> <val1> [val2...] [--strict] [--timeout <ms>] [--tab <id>]
browserpilot upload <ref|locator> <file1> [file2...] [--tab <id>]
browserpilot type [target] <text> [--tab <id>]
browserpilot key <Enter|Escape|Cmd+a|ArrowDown> [--down|--up] [--repeat <N>] [--tab <id>]
browserpilot hover <ref|locator> [--tab <id>]
browserpilot drag <from> <to> [--steps <N>] | --points "x1,y1;x2,y2;..." [--tab <id>]
browserpilot scroll [down|up|left|right] [--amount <px>] [--target <ref|sel>] [--tab <id>]
browserpilot dialog <accept|dismiss> [--prompt <text>] [--auto] [--tab <id>]
browserpilot batch <json|-> [--client <id>] [--tab <id>] [--operation-id <id>] [--resume-from <step>] [--recover-fields] [--json] [--snapshot]
browserpilot batch --status <operationId> [--client <id>] [--tab <id>] [--json]
browserpilot batch --cancel <operationId> [--client <id>] [--tab <id>] [--json]
browserpilot wait [--selector "<ref|loc>"] [--expected-text <str> | --exact-text <str> | --expected-value <str>] [--json] [--state visible|hidden|attached|detached] [--text "<str>"] [--gone] [--url "<pat>"] [--response "<url>"] [--fn "<js>"] [--popup] [--frame "<f>"] [--ms <N>] [--timeout <ms>]
browserpilot handoff "<message>" [--choices '["CSV","PDF"]'] [--timeout <ms>] [--tab <id>] [--json]

# Context, clipboard, PDF & permissions
browserpilot clipboard <read|write> [text] [--html "<html>"] [--tab <id>]
browserpilot pdf [outputPath] [--landscape] [--scale <N>] [--pages "1-2"] [--tab <id>]
browserpilot init-script <add|remove|list> [jsOrId] [--run-now] [--tab <id>]
browserpilot permissions <grant|reset> [clipboard-read,geolocation,...] [--origin <url>] [--tab <id>]

# DevTools & profiling
browserpilot console [--level error|warn|log] [--search <str>] [--since-last] [--tab <id>]
browserpilot network [--failed] [--search <str>] [--request-id <id>] [--since-last] [--tab <id>]
browserpilot styles <ref|locator> [--tab <id>]
browserpilot react <ref|locator> [--tab <id>]
browserpilot eval '<js>' [--frame "<frame>"] [--tab <id>]
browserpilot perf [metrics|heap|trace_start|trace_stop|cpu_start|cpu_stop] [--tab <id>]

# Downloads & action recording
browserpilot downloads [list|wait|clear] [--dir <path>] [--pattern <regex>] [--tab <id>]
browserpilot record-actions [start|stop|status] [--format all|skill|script|batch] [--tab <id>]

# Record and replay on the same browser
browserpilot codegen --client <id> --tab <tabId> --format batch -o flow.json
browserpilot run flow.json --client <id> --tab <tabId> --trace report.html
browserpilot run flow.json --headless --trace report.html

# Stateful JS sessions
browserpilot session new [--tab-group <name>] [--tab-group-color <color>]
browserpilot session list | update <id> [--tab-group <name>] [--tab-group-color <color>] | reset <id> | close <id>
browserpilot exec [-s <id>] -e '<js>' [--tab <id>] [--timeout <ms>] [--verbose-errors|--console]
browserpilot exec [-s <id>] -f <script.js|-> [--tab <id>] [--verbose-errors|--console]
browserpilot exec [-s <id>] [--tab <id>] - <<'JS'   # or pipe stdin directly when non-TTY
  ...
JS
```

---

## 4. `browserpilot exec` Sandbox API

Inside `browserpilot exec -s <id> -e '...'` (or MCP `browser_exec`):

- `state`: persistent object kept across calls within the same session ID.
- `tabs`: `list()`, `open(url?, { active?, background?, noGroup?, tabGroup?, tabGroupColor? })`, `use(tabOrIdOrUrl)`, `activate(tabOrId?)`, `current()`, `close(tabOrId?)` (`use`/`activate`/`close` accept both tab objects returned by `tabs.open()` and numeric tabIds).
- **Fluent Locators**:
  - `const card = await locator('.card')`
  - `await card.filter({ hasText: 'Pro', has: '.badge' }).locator('button').first().click()`
  - `const frame = await frameLocator('iframe#pay')` -> `await frame.locator('button').click()`
  - Methods: `.click()`, `.dblclick()`, `.rightClick()`, `.hover()`, `.fill()`, `.type()`, `.check()`, `.uncheck()`, `.selectOption()`, `.uploadFiles()`, `.dragTo()`, `.waitFor({ state })`, `.count()`, `.isVisible()`, `.isEnabled()`, `.isChecked()`, `.textContent()`, `.innerText()`, `.inputValue()`, `.getAttribute()`, `.boundingBox()`, `.getLocatorString()`, `.screenshot()`.
- **Direct Actions & Low-Level Input**:
  - `navigate(url, { waitUntil?, tab? })`, `click`, `dblclick`, `rightClick`, `hover`, `fill`, `type`, `pressKey`, `check`, `uncheck`, `selectOption`, `uploadFiles`, `waitForFileChooser({ action?, files?, timeoutMs? })`, `scroll`, `drag`, `mouseStroke`, `fillForm`, `handoff`, `evaluate(fnOrExpr, ...args)` (accepts a JS function with serializable arguments or a string expression, with optional trailing `{ tab?, frame? }`; `tab.page.evaluate(fnOrExpr, ...args)` supports the same signatures), `getLocatorString`, `listFrames`.
  - `mouse`: `move(x, y, { steps? })`, `down(x, y)`, `up(x, y)`, `click(x, y)`, `wheel(dx, dy)`, `stroke(points)`.
  - `keyboard`: `press(key, { repeat? })`, `down(key, { ... })`, `up(key, { ... })`, `type(text)`.
- **Waits, Dynamic Routing & Live Network Callbacks**:
  - `waitForPageLoad`, `waitForSelector(sel, { state?, frame? })`, `waitForText(txt, { gone?, frame? })`, `waitForUrl(pattern)`, `waitForResponse({ url, status?, method? })`, `waitForFunction(expr, { frame? })`, `waitForPopup({ action? })`.
  - `const id = await route('**/api/profile*', async (r) => { const resp = await r.fetch(); const d = await resp.json(); d.plan = 'pro'; await r.fulfill({ json: d }) })` + `route(pattern, fn, { stage: 'Response', times })` + `unroute(id?)`.
  - `const off = await onResponse(async (res) => { if (res.url.includes('/api/')) state.data.push(await res.json()) })` + `onRequest(cb)`.
- **Perception, System Context & DevTools**:
  - `snapshot({ frame?, scope?, search? })`, `screenshot({ grid?, zoom? })`, `pdf(opts)`, `screenshotWithLabels`, `cleanHTML`, `markdown`, `inspect`.
  - `clipboard.read()`, `clipboard.write(text, html?)`, `addInitScript(js, { runNow? })`, `removeInitScript(id)`, `grantPermissions(perms)`, `emulate(opts)`.
  - `getLatestLogs`, `getNetwork`, `getStyles`, `getReactInfo`, `getDebugger()`, `getLiveEditor()`, `getRecorder()`, `getPerformance()`, `downloads`, `actionRecorder`, `cdp(method, params?)`, `sleep(ms)`, `createDemoVideo(opts)`.

---

## 5. Batches and workflow replay

### Agent receipts

The browser-only MCP profile includes `browser_batch`. For other profiles, check `tools/list` or start with `--caps=interaction`. A batch takes a `steps` array. Supply operation controls as top-level MCP arguments or CLI flags. A `batch_controls` error means one of these was misplaced or used the wrong spelling. Use the CLI's `batch -` to stream that array or a versioned workflow object over stdin. A nonzero exit may mean earlier steps ran. Read the JSON line even then.

| Status | Meaning | Next action |
| --- | --- | --- |
| `observed` | A snapshot or find returned. | Pin `clientId` and `tabId`. Inspect `truncated`, `isDiff` and matching refs. |
| `ready` | The ID has no claim at the time of lookup. | Use it for a new plan. A request in transit can still arrive. |
| `running` | A batch is executing. | Check `currentStep` and poll again without steps. |
| `cancelled` | No more steps will run with this ID. | Inspect `completed` and the page for effects. |
| `completed` | The commands ran. A batch lacked a final assertion. | Confirm the result on the page. |
| `verified` | A scoped check passed, or the last batch step was a successful assertion. | Confirm the check corresponds to the user's requested outcome. |
| `rejected` | A request or continuation was refused. | Check the reason and any earlier progress before deciding what to do. |
| `failed` | A step or check failed. | Read the one-based `failedStep` and `reason`. Earlier writes remain in effect. |
| `unknown` | An action may have reached the page. | Inspect current state. A lost reply may leave no known step count. |

### Tracked batches

1. Obtain an `operationId` from `browser_snapshot`, `browser_find`, or an open/navigation with `returnSnapshot: true`. Use the issuing connection, access policy, `clientId`, `tabId` and optional `sessionId`. Each new plan needs a fresh ID. Omit the ID for legacy untracked execution.
2. Send `browser_batch` with the ID and steps. A duplicate returns the running or finished receipt without repeating actions. A different plan with that ID returns `operation_conflict`. A competing tracked batch on the same connection and tab returns `tab_busy`. Wait for it to finish and observe again.
3. For an interrupted request, send the same ID and routing fields without steps. A `cached` receipt refers to the earlier run and contains no saved page. A lost response can trigger a read-only lookup. A new connection, expired operation or evicted receipt can leave the outcome unknown. Inspect the actual page before any further action.
4. Only use `resumeFrom` when provided by the receipt. Send the ID, that step number, the same field recovery setting and `steps.slice(resumeFrom - 1)` from the original plan. The server also accepts the full original list. You may change assertion timeouts. Dropping, adding or changing any remaining step causes a conflict. The CLI uses `--resume-from N` with the remaining steps or original plan. `resumedFrom` records where the current attempt started. Counts and failure positions always refer to the complete plan.

To stop pending steps, pass the routing fields, `operationId` and `cancel: true`. Omit steps and `resumeFrom`. An acknowledgement with `cancelRequested` is provisional. Poll until the status settles. A dispatched write may finish or leave an `unknown` outcome. A cancelled ID also rejects late requests and continuations. Cancelling an already finished operation returns its receipt.

Receipts live in memory on the original connection. Up to 512 IDs are retained per manager. Idle records expire 30 minutes after observation or the last execution. No page content, field values or executable plans are stored in this history. Completed effects are never rolled back.

Set `recoverFields: true` or `--recover-fields` for a batch whose native text fields or selects can remount. Only observed refs used for `fill`, `select_option` and `assert_value` are eligible. The original field must still be attached at the start. Its unique ID, parent, form, type, role and accessible name must agree. Passwords, known sensitive fields, buttons and arbitrary clicks are excluded. On resume, a previously recovered node must still be present and verifiable. `recoveredFields` counts distinct remapped refs. Outside the batch, request a new snapshot for current refs.

### Interpreting results

- Use `returnSnapshot: true` on open or navigation for up to 8,000 characters of page content. MCP batches include a final snapshot after success by default. Explicit `returnSnapshot: true` also includes up to 6,000 characters of the current viewport when a check fails and can be rechecked. This page data appears only in the immediate output. For compact output set `returnSnapshot: false`. CLI batches omit page content unless given `--snapshot`. Snapshot text can include page data. Keep it separate from the compact receipt in logs. A `snapshotUnavailable` result calls for a fresh observation.
- `completed` counts the confirmed prefix of a batch, and `checksPassed` counts passed assertions. A `next` of `observe` calls for new refs or a more precise target. For `recheck`, run just the missing check. For `inspect`, determine whether the page already applied the write. No rollback occurs.
- Use `strict: true` with `click`, `dblclick`, `fill`, `check`, `uncheck` and `select_option` to stop on multiple matches. A `scroll` with `untilTarget` stops the batch if the target cannot be found within `maxScrolls`.
- An element ref such as `e12` or `[e12]` works as the `selector` for `browser_wait`. Use `expectedText` for a visible substring, `expectedExactText` for a whole label or count (case-sensitive with whitespace normalized), or `expectedValue` for the exact field value. For a remount, locate the new element by role and name. Use a fresh snapshot after a document change.

### Human input

- `browser_handoff` can pause on the original page for a manual step, or accept `choices` with 2–6 distinct, single-line labels (1–80 characters). The user selects and submits on that page. Check for `status: "completed"` before reading the zero-based `choiceIndex`. A preference never grants permission. Wait for the person and observe the page after the handoff. Inspect failures, including `handoff_cancelled`, `handoff_expired` and `handoff_changed`, before deciding how to proceed.
- `ask --json` exits 2 for a structured question. Show `questions` to the user. For `next: "reply"`, send the user's answer with the one-use `replyId` within 15 minutes. Repeat the original permission mode and omit target overrides. For `next: "new_prompt"`, review the current page and completed work with the user before starting a new request.

### Reusable fields in saved shortcuts

For `browser_shortcuts` save or `shortcut save`, replace an entire fill value or typed text with `inputName`. Give linked checks the same name. Pass manual answers using `inputs` or `--inputs`. If the user asks for a relative date, add the same `datePreset` to the input and each linked check. Supported rules are `today`, `yesterday`, `tomorrow`, `week-start` (Monday), `month-start`, `previous-month-start`, and `previous-month-end`. The local service calculates `YYYY-MM-DD` once per run. Omit automatic fields from runtime answers. Keep these template fields out of ordinary replay files and batches.

### Replay files

Use a JSON array or a file with `{"version":1,"steps":[...]}`. Older objects with a `steps` array are also accepted. `browser_batch` takes the array. Choose one browser and tab at the start. Reconfirm both after a disconnect. Standalone `run --cdp <url>` requires one page and cannot reuse tab numbers from another connection.

- `check` and `uncheck` set the desired state. `dblclick` keeps both clicks.
- `assert_visible`, `assert_text`, `assert_text_exact` and `assert_value` check a visible `target`. The latter three take a `value` for a substring, a whole text label or the exact form value, respectively. Preserve the original assertion type on resume. Use chained selectors such as `iframe >> #sku` for frames.
- Inspect the failed step in the output or trace. If the result is unknown, check the page before repeating a write. Re-record old exports that lost assertions or gestures.

## 6. Troubleshooting

| Symptom | Cause | Action |
| :--- | :--- | :--- |
| `No browser connected to BrowserPilot daemon` | Chrome is closed or extension not loaded in `chrome://extensions`. | Run `browserpilot doctor`; ask user to verify Chrome is open and BrowserPilot extension is loaded (`~/.browserpilot/extension`). |
| `Another debugger is already attached` | Chrome DevTools or another extension (e.g. Playwriter) is attached to that tab. | Ask user to close DevTools / detach the other extension on that tab, or open a new tab with `browserpilot open`. |
| `Cannot attach chrome.debugger to restricted URL` | Target tab is `chrome://`, `chrome-extension://`, `devtools://`, or Chrome Web Store. | Pass a regular web tab `--tab <id>` or open a new tab. |
| `No changes since last snapshot` | Incremental diff mode detected identical AXTree since previous call. | Pass `--full` (CLI) or `showDiffSinceLastCall: false` (MCP/sandbox). |
| Doctor warns `Version mismatch` | CLI was upgraded while an older daemon is still running. | Run `browserpilot daemon restart`. |
