# Agent Control, Tracked Batches & Recovery

[简体中文](./zh-CN/agent-control.md) | **English** · [← Back to README](../README.md)

BrowserPilot provides deterministic, idempotent batch execution so AI agents can observe a page, perform multi-step actions, verify outcomes, and recover cleanly after dropped responses, failed checks, or form remounts.

---

## Check the connection and permissions from the CLI

1. Run `browserpilot doctor --check --json`. Read `stage` and `nextStep`. With several browsers, specify `--client <id>`. Use `doctor --smoke` to test a temporary page. `localAgentAvailable` reports agent detection separately.
2. Use `browserpilot click --help` for one command or `browserpilot --help --all` for the full reference. Scripts can read `--json` with `clients`, `tabs`, `snapshot`, `fill`, `click` and `wait`. Check the intended result after an action completes.
3. Page approval prompts identify the original tab on stderr. They expire after at most 45 seconds, sooner if the caller's deadline is near. MCP clients can send a progress token for notifications. Denial and expiry do not trigger an automatic retry.
4. With `browserpilot ask "..." --permission-mode ask`, choose an agent permission option in an interactive terminal. Blank input, invalid choices, non-interactive input and `--json` deny pending permission requests. Page approval rules still apply independently.

The extension shows **Connected** after the local service acknowledges it. You can draft a request while connecting. Send it manually when ready. Expand a failed check in **Tasks** and select **View tab** to return without repeating the action. Technical details include the tab ID.

If a command returns `daemon_update_required`, the running service cannot honor the requested scope, check or choices. Let active tasks finish, check that the CLI and extension are up to date, then run `browserpilot daemon restart` and `browserpilot doctor --check --json`. Observe the page again. Previous reply IDs and batch receipts can expire during a restart.

### Check an update

In `doctor --check --json`, `ready` describes the browser connection. If daemon and CLI versions differ, inspect `update` as well. When `status` is `deferred`, let attached tabs finish and release them for `reason: busy`. Upgrade the CLI first for `reason: newer`. See `extensionUpdates` for guidance per browser. Preview with `setup --dry-run`. A deferred installation returns a nonzero exit code when applied.

### Find a virtual row

`browserpilot scroll down --target '#orders' --until 'role=button[name="View order 347"]' --max-scrolls 80 --json` searches with overlapping viewports. For labels with a nested row number, use `text=Pending` for a substring. Quoted `text="Pending"` matches the whole element including children. Observe the current rows after a miss. If `stoppedBy` is `limit`, you can continue. An `edge` means the end in that direction. For `stalled`, check the container.

## Tab groups

By default, the Chrome extension groups only new AI tabs and AI-triggered popups. Within each window, parallel tasks get separate groups. After release, the group stays reserved for follow-ups as long as it contains pages from the task.

### Continue a task

- In the side panel, stay in the same conversation. **Tasks** lists controlled pages by task. Select a page to return to it. With several pages under control, the number on each page’s control bar (`01`, `02`, …) matches its row. When only one page is under control, its number disappears but stays reserved until the tab closes.
- For the CLI, use the same `--session` across setup, review and rechecks. Give parallel tasks different values. To continue `--session review` via MCP, pass `sessionId: "review"` in the same browser.
- Without an explicit session, CLI and stdio MCP processes that receive the same `CODEX_THREAD_ID` share a task. Otherwise, stateful MCP connections have separate tasks and unscoped CLI calls share a default context.
- `browser_exec` keeps script `state` and the last page used by the script in that same task or explicit session, with ordinary CLI `exec` still defaulting to session `1` outside Codex.

### Reuse a page

Keep the same `clientId` and `tabId` for follow-ups. Get tab IDs from `browserpilot tabs` or `browser_tabs`. The short numbers in **Tasks** are for display only.

`browserpilot open` and `browser_open_tab` look for an idle HTTP(S) page in the current window with the same full URL, including its query and fragment. They prefer this task’s own page, then an unclaimed match. They skip pages belonging to independent tasks, including other MCP connections, even after release. Pinned, loading, discarded and busy pages are also excluded. Keep a page marked `reused: true` open. It was reused without reloading.

If several matches are ambiguous, select a tab by ID. To compare two copies in the same task, use `browserpilot open <url> --new` or MCP `reuse: false`.

### Change grouping

Automatic group names use a fixed vocabulary, such as “Check orders”. If no words match, each task gets a stable letter, as in “AI task A” or “AI task B”. Without a session or thread ID, `browserpilot open` uses the `browserpilot` group. Generated names omit raw instructions and session IDs.

Under **Settings → Advanced settings → AI tab groups**, choose **New only** (default), **New & controlled** or **Off**. **New & controlled** temporarily groups existing ungrouped tabs during interaction or debugging and returns them near their original positions on release. Reading or selecting a tab leaves it in place. BrowserPilot respects pinned tabs, manual groups and changes you make to group membership, names or colors. Turning grouping off leaves existing groups intact.

To name a group explicitly, use `--tab-group "name"` on `open` or `session new`. A one-off command keeps the session default. A named group or `--no-group` requests a new page. For a quiet lookup use `browserpilot open <url> --background --no-group`.

To remove a group while keeping its pages open, [ungroup the tabs in Chrome](https://support.google.com/chrome/answer/2391819?co=GENIE.Platform%3DDesktop&hl=en).

## Observe, Act & Verify

The default **Browser Only** profile for the side panel exposes 22 tools including `browser_batch`. The default external MCP profile exposes 22 tools including `browser_exec`. Add `--caps=interaction` to enable batches for an external MCP client. Tool groups determine discovery. The connection credential determines access.

1. Call `browser_open_tab` or `browser_navigate` with `returnSnapshot: true` to obtain a fresh page and element refs in a single call. For an already-open tab, call `browser_snapshot` or `browser_find`. Keep the returned `clientId`, `tabId`, and `operationId` together. With the CLI, read these fields from `browserpilot snapshot --json`.
2. Batch known actions on that tab and end with an assertion on the intended outcome:

   ```sh
   browserpilot batch - --client "$CLIENT_ID" --tab "$TAB_ID" --operation-id "$OPERATION_ID" --json <<'JSON'
   [
     {"action":"fill","target":"role=searchbox","value":"Cedar","strict":true},
     {"action":"click","target":"role=button[name=\"Search\"]","strict":true},
     {"action":"assert_text","target":"role=status","value":"Results for Cedar"}
   ]
   JSON
   ```

3. Read `structuredContent` in MCP or the JSON line on stdout:
   - `verified` — the final assertion passed.
   - `completed` — all steps ran without a final assertion.
   - On failure, inspect `completed`, `failedStep` (1-based), `reason`, and `next`. For an uncertain submission, inspect the page before taking another action, or recheck just the result with `browser_wait` (`expectedText` / `expectedExactText` / `expectedValue`).

### Scope the search and check the result

```sh
browserpilot find "Check orders" --frame "iframe#orders >> iframe#east" --viewport --json
browserpilot wait --selector "iframe#orders >> iframe#east >> #count" --exact-text "1" --json
```

`find` searches the main document and iframes by default. Use `--main-only` for the main document or `--frame` for a unique frame ID, name, URL or selector chain. Narrow ambiguous matches or use `>> nth=1` to select the second frame. The corresponding `browser_find` fields are `includeIframes: false`, `frame` and `viewportOnly: true`. Viewport filtering accounts for scrolling, clipping and 2D transforms in parent documents. Restore a flat layout if a 3D transform prevents reliable targeting.

| What to check | CLI option with `wait --selector` | MCP field with `browser_wait` | Batch action |
| --- | --- | --- | --- |
| Visible text contains a phrase | `--expected-text` | `expectedText` | `assert_text` |
| Full count or status label | `--exact-text` | `expectedExactText` | `assert_text_exact` |
| Exact form value | `--expected-value` | `expectedValue` | `assert_value` |

Choose one per check. Exact text matching trims and collapses whitespace and preserves case. An expected status of “Confirmed” rejects both “Not Confirmed” and “Confirmed twice”. Keep the original check type and expected value when resuming.

### Ask the user to decide or take over

```sh
browserpilot handoff "Choose an export format" --choices '["CSV","PDF"]' --json
browserpilot handoff "Sign in on this page, then continue" --timeout 120000 --json
```

- `browser_handoff` accepts 2–6 distinct single-line labels in `choices`. When the user selects and sends a preference on the original page, the result includes a zero-based `choiceIndex`. Choosing PDF returns 1. A choice grants no permission to perform another action.
- Omit choices for a manual step. The user completes the task on the page, then selects Continue. A manual handoff can survive a full navigation. A choice or approval expires when the original document goes away. Keep passwords and one-time codes on the site.
- Watch stderr for `waiting_for_user` or request progress notifications in MCP. Other tasks on the same connection should leave that tab alone while the user acts. Inspect the page after completion, cancellation, timeout or navigation. Never infer an answer or replay a submission.

---

## Recover an Interrupted Batch

Use a fresh observation's `operationId` for each new plan. The first request claims the ID; repeating that plan with the same ID returns its receipt without replaying mutations. Omitting the ID runs an untracked batch. Keep operation controls at the MCP top level or CLI flags (never inside workflow files or individual steps).

- **Lost reply or `running`** — Re-send `browser_batch` with the same routing fields and only `operationId` (CLI: `browserpilot batch --status "$OPERATION_ID" --client "$CLIENT_ID" --tab "$TAB_ID" --json`). A `cached` receipt describes that execution; capture a fresh snapshot for live page state.
- **Stop (`cancel`)** — Send `operationId` with `cancel: true` and no steps (CLI: `browserpilot batch --cancel "$OPERATION_ID" --client "$CLIENT_ID" --tab "$TAB_ID" --json`). While `cancelRequested` is true, poll for a terminal receipt. An already-dispatched action may finish; `cancelled` prevents remaining steps while preserving earlier effects.
- **Failed check (`resumeFrom`)** — Pass `returnSnapshot: true` (CLI: `--snapshot`) to include the current viewport when an assertion fails. If the receipt provides `resumeFrom`, send that 1-based step number with the same `operationId`, the same field-recovery setting, and the remaining steps starting at the failed assertion (or the full original list; CLI: `--resume-from N`). You may increase assertion timeouts.
- **Dynamic forms (`recoverFields`)** — Opt in with `recoverFields: true` or `--recover-fields` to re-identify native form controls remounted mid-batch (requires matching ID, parent, form, role, and label). Applies only to `fill`, `select_option`, and `assert_value`; never retries a click.
- **Uncertain outcome & limits** — If an ID is missing, expired, or from a lost connection, inspect the page before acting again. IDs stay in memory on the issuing connection for up to 30 minutes (max 512 records). Overlapping tracked plans on the same tab return `tab_busy` while other tabs continue independently.

---

## Built-in Local CLI Agent Bridge (`browserpilot ask` / `agents`)

```bash
# Detect installed local CLI agents (Antigravity ACP, Claude Code, Codex CLI, Gemini CLI, OpenCode, or ~/.browserpilot/agents.json)
browserpilot agents

# Run a browser-only task on the active Chrome tab (zero API keys)
browserpilot ask "Summarize this page and check console errors" --tab 1

# Opt in to local tools when needed
browserpilot ask "Run the checkout check" --agent claude-code --local
```

Agent chats use **browser-only credentials** by default. The daemon permits individual web-page tools and rejects arbitrary `browser_exec`, raw CDP, local file paths, and stored workflow execution. Built-in Codex chats also disable native host tools and inherited third-party MCP servers. Pass `--local` for local access from the CLI. Custom CLI adapters remain trusted local programs. Scoped MCP credentials do not OS-sandbox the adapter process itself.

The side panel remembers **Agent Permissions** separately for each agent in the current browser profile, including across new chats and browser restarts. **Local Tools** requests approval and **Full Access** automatically approves local tool requests. Choose **Browser Only** to clear the saved grant. Manage in-page action approvals separately under **Settings → Security & permissions**.

### Reply to a follow-up in the terminal

Agents with structured questions can offer options or a custom answer. In a terminal, enter an option number, comma-separated numbers for multiple choices, or your own text. Review before confirming. Press Enter to defer. Sending text alone leaves the tab unattached until the first browser action.

```sh
browserpilot ask "Prepare the orders and ask me which ones to include" --json
# Use the returned replyId only when status is needs_input and next is reply
browserpilot ask --reply "$REPLY_ID" "Pending orders only" --json
```

Machine mode exits with code 2 on `status: "needs_input"`. Show `questions` to the user. A one-use `replyId` lives in the original daemon for up to 15 minutes. Use the original permission mode, repeating `--permission-mode ask` or `auto` if needed. Omit agent, session and browser overrides. If `next` is `new_prompt`, the original page changed or the reply expired, review completed work with the user before starting a new request.

---

## TypeScript SDK & Local Verification

- **SDK entry points**: Use `DaemonClient` to connect to the local daemon, resolve a browser and tab once via `resolveTarget`, and reuse that target in `callTool`. For a standalone CDP browser, use `DirectCDPTransport` and `SessionManager`. Load workflow files with `parseWorkflowPayload`.
- **Benchmarks & recovery harness**:
  - `node scripts/agent-eval.mjs` records timing, tool calls, and errors across seven BrowserPilot workflows. See [benchmarks/README.md](../benchmarks/README.md) for paired comparisons.
  - After `pnpm build`, run `node scripts/agent-recovery.mjs --runs 3 --output recovery.json` to run nine deterministic interruption/recovery scenarios in a temporary headless Chrome profile (no model or account required).
- **Full local test suite**: Set `BROWSERPILOT_CHROME_BIN` to your Chrome for Testing binary and run `pnpm -r --workspace-concurrency=1 test` (set `BROWSERPILOT_REQUIRE_BROWSER_TESTS=1` to fail instead of skipping when Chrome is missing).
