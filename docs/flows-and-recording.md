# Side Panel Flows, Live Takeover & Workflow Recording

[简体中文](./zh-CN/flows-and-recording.md) | **English** · [← Back to README](../README.md)

Use the Chrome Side Panel to run the built-in local demo, step through saved workflows, pause or take over any controlled tab in real time, and record/replay verified JSON flows from either the UI or CLI.

---

## Practice Fixing a Failed Check (Built-in Local Demo)

**Run local demo** opens a local tab in your browser, filters fictional orders, and verifies that both the list and header badge show `3` pending orders. It requires no AI agent or API key and never modifies your saved flows. After a full pass, the welcome card collapses and stays available under **Flows → Saved → Run local demo**.

1. Click **Simulate mismatch** on the demo page — the badge changes to `4` while the list still shows `3` orders.
2. In the Side Panel, choose **Run again → Confirm replay**. Step 3 stops at **2 / 3**, highlighting the expected `3` vs observed `4`.
3. Click **Fix badge** on the page, then choose **Recheck this step only** in the panel. **1 / 1** confirms the failed assertion passed without replaying earlier clicks.
4. Click **Previous tab** to return to your original page. Closing the demo tab automatically stops its temporary local server.

If the extension is offline, run `browserpilot daemon start` and click **Reconnect**. The demo respects global pause and site rules on `127.0.0.1`.

---

## Review, Step Through & Take Over Saved Flows

Open **Chat** to converse with a local CLI agent (answers appear first with tool calls collapsed under a step summary) or type `/name` to run a saved shortcut without starting an agent. Saved flows remain usable even if agent discovery is slow or unavailable, and composer drafts survive daemon reconnects.

1. Open the target page and go to **Flows → Saved**. Confirm the browser, profile label, and site, then expand a flow to preview its steps (previews omit form values, expected assertion text, script source, and URL paths/queries).
2. Click **Run** for the full sequence, or **Step through** to pause after step 1 and advance with **Next step**, **Run rest**, or **Stop**.
3. During automatic execution, BrowserPilot highlights the controlled tab with a soft blue edge glow and an **AI in control** live action bar (showing the current action without leaking typed input values). Click **Take over** and wait for **In your hands** to edit the page yourself — takeover stops pending waits and prevents the active batch/script from reclaiming the tab. If you switch tabs, **Go to tab** brings you back; resuming rechecks the page address recorded at handoff.
4. When a text, value, or visibility check fails, fix the page and click **Recheck this step only** (no prior writes repeat). **Run again** asks for confirmation before restarting from step 1. For an **Unconfirmed** outcome, inspect the page first.

- **Failure diagnostics**: The panel flags read-only inputs, disabled controls, moving targets, and overlapping dialogs. For short ordinary labels, **Expected to contain** and **Actual** show normalized comparisons while omitting form values, editable content, long text, and recognized sensitive text.
- **Activity timeline**: **Activity** shows recent actions and up to eight run summaries for the current panel session (managed separately from Chat history; closing the panel requests a stop before the next step).

---

## Record & Replay Verified Workflows (`codegen` / `run`)

In the Side Panel, open **Flows → Record**, start recording, interact with the page, click **+ Assert** to select elements to verify, then save as a shortcut or export `flow.json`.

Or record and replay directly from the CLI:

```bash
browserpilot clients
browserpilot tabs --client <id>
browserpilot codegen --client <id> --tab <tabId> --format batch -o flow.json
browserpilot run flow.json --client <id> --tab <tabId> --trace replay.html --open
```

- Press `Alt + Shift + Click` during CLI recording to insert an assertion and `Ctrl + C` to finish.
- Replay validates the complete workflow before executing step 1. Text checks match inside the target element, form values require exact matches, and check/uncheck/double-click actions preserve their original semantics.
- **Multi-browser & headless CI**:
  - With multiple browsers connected, pass `--client <id>` or pin a default with `browserpilot daemon use <id>`.
  - Standalone `run --cdp <url>` targets a single page; for multi-tab CDP browsers, connect first via `browserpilot connect-cdp <url>`.
  - `browserpilot run flow.json --headless --trace ci-replay.html` launches an isolated temporary profile (using a mock keychain on macOS; omit `--ephemeral` if passing a custom profile directory).
- **Security & legacy files**: Legacy array and unversioned `steps` files remain playable; re-record old exports whose assertions were previously converted to waits. Redacted password placeholders block JSON replay — sign in manually and remove those steps before running.
