# Agent Control, Tracked Batches & Recovery

[简体中文](./zh-CN/agent-control.md) | **English** · [← Back to README](../README.md)

BrowserPilot provides deterministic, idempotent batch execution so AI agents can observe a page, perform multi-step actions, verify outcomes, and recover cleanly after dropped responses, failed checks, or form remounts.

---

## Check the connection and permissions from the CLI

1. Run `browserpilot doctor --check --json`. Read `stage` and `nextStep`. With several browsers, specify `--client <id>`. Use `doctor --smoke` to test a temporary page. `localAgentAvailable` reports agent detection separately.
2. Use `browserpilot click --help` for one command or `browserpilot --help --all` for the full reference. Scripts can read `--json` with `clients`, `tabs`, `snapshot`, `fill`, `click` and `wait`. Check the intended result after an action completes.
3. Page approval prompts identify the original tab on stderr. They expire after at most 45 seconds, sooner if the caller's deadline is near. MCP clients can send a progress token for notifications. Denial and expiry do not trigger an automatic retry.
4. With `browserpilot ask "..." --permission-mode ask`, choose an agent permission option in an interactive terminal. Blank input, invalid choices, non-interactive input and `--json` deny pending permission requests. Page approval rules still apply independently.

## Tab groups

**Group new AI tabs** is on by default. The first new AI tab in a window starts a `browserpilot` group. Subsequent tabs and concurrent tasks share it. Reading, selecting or controlling an existing tab preserves its group. If the name belongs to a user group, new tabs stay ungrouped.

- Set `--tab-group "name"` on `browserpilot open` or `session new` only when the user requests a separate group. A one-off command does not change the session default.
- For quiet lookups, use `browserpilot open <url> --background --no-group`. Changing this setting only affects future tabs.
- When you move a tab to another group or change a group's name or color, disconnecting preserves your edits. By default, `tabs organize` skips tabs that already belong to a group.

When Chrome automatically pins new groups, closing a window can leave an entry on the bookmarks bar. Disconnecting the tabs in BrowserPilot first removes them from unchanged groups that BrowserPilot created and keeps the pages open. [How Chrome saves and ungroups tabs](https://support.google.com/chrome/answer/2391819?co=GENIE.Platform%3DDesktop&hl=en).

## Observe, Act & Verify

The default **Browser Only** profile for the side panel exposes 21 tools including `browser_batch`. The default external MCP profile exposes 21 tools including `browser_exec`. Add `--caps=interaction` to enable batches for an external MCP client. Tool groups determine discovery. The connection credential determines access.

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
   - On failure, inspect `completed`, `failedStep` (1-based), `reason`, and `next`. For an uncertain submission, inspect the page before taking another action, or recheck just the result with `browser_wait` (`expectedText` / `expectedValue`).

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

---

## TypeScript SDK & Local Verification

- **SDK entry points**: Use `DaemonClient` to connect to the local daemon, resolve a browser and tab once via `resolveTarget`, and reuse that target in `callTool`. For a standalone CDP browser, use `DirectCDPTransport` and `SessionManager`. Load workflow files with `parseWorkflowPayload`.
- **Benchmarks & recovery harness**:
  - `node scripts/agent-eval.mjs` records timing, tool calls, and errors across seven BrowserPilot workflows. See [benchmarks/README.md](../benchmarks/README.md) for paired comparisons.
  - After `pnpm build`, run `node scripts/agent-recovery.mjs --runs 3 --output recovery.json` to run nine deterministic interruption/recovery scenarios in a temporary headless Chrome profile (no model or account required).
- **Full local test suite**: Set `BROWSERPILOT_CHROME_BIN` to your Chrome for Testing binary and run `pnpm -r --workspace-concurrency=1 test` (set `BROWSERPILOT_REQUIRE_BROWSER_TESTS=1` to fail instead of skipping when Chrome is missing).
