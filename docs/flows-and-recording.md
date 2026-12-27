# Side Panel Flows, Live Takeover & Workflow Recording

[简体中文](./zh-CN/flows-and-recording.md) | **English** · [← Back to README](../README.md)

Use the Chrome Side Panel to run the built-in local demo, step through saved workflows, pause or take over any controlled tab in real time, and record/replay verified JSON flows from either the UI or CLI.

---

## Start in Chat

Select a suggestion to edit it first. If you have an unsent draft, append the suggestion, replace the draft or keep it unchanged. The page chip above the composer lets you select a tab for the next message. **Omit page context** excludes the title, URL, selected element and attached errors. Browser tools can still target the tab by ID. Site approval settings are independent of the agent’s local permissions.

Use **+** to pick an element, inspect page errors, open Flows or organize this window. Review the groups by site before confirming. Pinned and grouped tabs stay as they are. The panel checks the targets again and offers an immediate undo.

## When the agent needs an answer

- In **Tasks**, select **Reply** to return to the conversation. Pick options or add your own text, review the answers, then select **Send answer**. With the question card focused, number keys select options and Esc collapses the card. Each conversation keeps its own draft and partial answers in the open panel. Closing or reloading the panel clears unsent text and selections.
- Agents that support resuming a session can continue a pending question after you reopen the panel. BrowserPilot checks the original page, session and permission mode before sending. If the target changed or the agent cannot resume, select **Edit in composer**. Include completed steps and check the target before sending a new request.
- For a manual step, page choice or approval, return to the original tab from **Tasks**. A preference grants no permission to act. Check the proposed action and its target before approving it.

A flow can include reusable steps from both sides of a question. Reply in the original conversation with the same page and permission mode. The daemon keeps reusable steps in memory for up to 15 minutes. Check the preview for the expected actions and the final check before saving. Replay follows the actions that resulted from the choice and skips the question. Variable fields can still ask for new values on each run. If you took over the page for a manual step, start a fresh flow after that step.

## Save an AI task as a flow

1. Choose **Flows → New → Do it once with AI**, or ask for the task in **Chat** as usual. Include where to start, what to do, and what to check. For example, ask the agent to search the current page for wireless keyboards and check that results appear. Example prompts fill the composer. Sending the request performs the task once.
2. Click **Save as flow** below the reply. Review the proposed title, slash command, and ordered steps. Snapshots and lookups are omitted. A single batch can become several steps. **Last step checked** refers to a successful final check during this turn. Saving does not replay the task or replace an existing command.
3. Text and date inputs default to **Ask each run**. To use a constant, choose **Fixed text** and enter it explicitly. Fixed values are stored in plain text on this computer. Keep credentials and verification codes out of flows.
4. Click **Run** or type the slash command in chat. Replay uses the current tab by default without starting an agent. Review the confirmation before running on a specified tab or visiting another site. If the first step does not open a URL, start on the original page. Site access and page approval settings still apply.

For the MCP connection injected by the side panel, the daemon tries to turn snapshot refs into locators before each action and checks that they identify the same element. Ambiguous elements, detected sensitive fields, actions spanning multiple tabs, coordinates or scripts can prevent saving. Other agents can only supply steps through their tool events. Expired snapshot refs cannot be recovered after a page change. Update the extension and daemon together.

If a check fails, review completed steps in **Tasks**. **Recheck this step only** repeats just the check. **Ask AI to diagnose** prepares an editable draft. When you send it, BrowserPilot gives the agent a separate connection limited to snapshots and element searches on the original page, even if the regular permission mode allows local tools. Recheck the page if the tab closes or navigates.

For CLI replay, inspect `inputName` with `browserpilot shortcut get search`, then run `browserpilot shortcut run search --inputs '{"query":"wireless keyboards"}'`. Use non-sensitive values only. Shell history may retain arguments. All required inputs are checked before the first action.

---

## Practice Fixing a Failed Check (Built-in Local Demo)

In the Side Panel, choose **Flows → Run local demo**. BrowserPilot opens a local tab, filters fictional orders, and verifies that both the list and header badge show `3` pending orders. The demo requires no AI agent or API key and never modifies your saved flows.

1. Click **Simulate mismatch** on the demo page — the badge changes to `4` while the list still shows `3` orders.
2. In the Side Panel, choose **Run again → Confirm replay**. Step 3 stops at **2 / 3**, highlighting the expected `3` vs observed `4`.
3. Click **Fix badge** on the page, then choose **Recheck this step only** in the panel. **1 / 1** confirms the failed assertion passed without replaying earlier clicks.
4. Click **Previous tab** to return to your original page. Closing the demo tab automatically stops its temporary local server.

If the extension is offline, run `browserpilot daemon start` and click **Reconnect**. The demo respects global pause and site rules on `127.0.0.1`.

---

## Manage Saved Flows

Click a name to expand the steps. The **⋯** button next to **Run** offers **View steps**, **Rename**, **Pin to top** and **Delete flow**. Display names and pins apply to the current browser profile. Slash commands and steps stay unchanged. Confirming deletion removes the flow from this computer. With more than five flows you can search by name, site or command.

## Calculate dates at run time

For a monthly report, choose **Start of last month** and **End of last month** when saving, and leave the region on **Ask each run**. Use **Save as template** to make a copy of an existing flow. You can preview both dates before saving. At run time only the region needs an answer.

Dates use the local calendar. A run starting in March 2024 uses `2024-02-29` for the last day of the previous month. Fields and linked checks share one date reference throughout the run, even across midnight. Check that custom widgets accept `YYYY-MM-DD`.

For CLI use, adapt the selectors to your report and save this as `report.json`.

```json
[
  { "action": "fill", "target": "#start", "inputName": "start_date", "datePreset": "previous-month-start" },
  { "action": "assert_value", "target": "#start", "inputName": "start_date", "datePreset": "previous-month-start" },
  { "action": "fill", "target": "#end", "inputName": "end_date", "datePreset": "previous-month-end" },
  { "action": "assert_value", "target": "#end", "inputName": "end_date", "datePreset": "previous-month-end" },
  { "action": "fill", "target": "#region", "inputName": "region" }
]
```

Run `browserpilot shortcut save monthly report.json`. On the report page run `browserpilot shortcut run monthly --inputs '{"region":"West"}'`. Only supply manual fields. Use identical rules on a named input and its checks. Substitution is limited to whole field values and checks. Selectors, URLs and scripts remain literal.

## Make a template or repair a target

- Choose **Flows → ⋯ → Save as template** to create a new command and keep the original. **Replace fixed text with inputs** lets you choose a date or a prompt for each field. Fixed text kept in the copy is stored locally in plain text.
- If a flow starts with a navigation and subsequent steps remain on one origin, **Start on the current page of this site** skips the first navigation. The scheme, host and port must match.
- Clicks, double-clicks, visibility checks and text checks can use a replacement locator. Select **Fix this step in a copy** after a failure or **Review suggested fix** when AI supplies a usable target. Return to the original page, review the step, locator and new command, then choose **Check and save**.
- Saving checks for one visible match without running any step. Verify the copy on a suitable page before relying on it.

## Review, Step Through & Take Over Saved Flows

Open **Chat** to converse with a local CLI agent (answers appear first with tool calls collapsed under a step summary) or type `/name` to run a saved shortcut without starting an agent. Saved flows remain usable even if agent discovery is slow or unavailable, and composer drafts survive daemon reconnects.

1. Open the target page and go to **Flows**. Confirm the browser, profile label, and site, then expand a flow to preview its steps (previews omit form values, expected assertion text, script source, and URL paths/queries).
2. Click **Run** for the full sequence, or **Step through** to pause after step 1 and advance with **Next step**, **Run rest**, or **Stop**.
3. Follow progress in **Tasks**. Select **Take over** and wait for **In your hands** before editing the page. **Go to tab** brings you back to the target. Resuming verifies the page again. The separate in-page takeover control releases the browser connection to that tab and may interrupt the current action.
4. When a text, value, or visibility check fails, fix the page and click **Recheck this step only** (no prior writes repeat). **Run again** asks for confirmation before restarting from step 1. For an **Unconfirmed** outcome, inspect the page first.

- **Failure diagnostics**: The panel flags read-only inputs, disabled controls, moving targets, and overlapping dialogs. For short ordinary labels, **Expected to contain** and **Actual** show normalized comparisons while omitting form values, editable content, long text, and recognized sensitive text.
- **Tasks** collects chat, flow, CLI and MCP browser activity. Up to 24 recent summaries stay in the current browser session across panel closes. **Clear history** removes finished summaries. Restarting the browser clears them too. Conversations and saved flows are managed separately.
- When **Page approval needed** appears, open the banner and choose **Review in tab**. Approve or deny on the page itself. If the connection drops, check the page before retrying an **Unconfirmed** operation.

---

## Record & Replay Verified Workflows (`codegen` / `run`)

In the Side Panel, open **Flows → New → Manual recording**, start recording, interact with the page, click **+ Assert** to select elements to verify, then save as a shortcut or export `flow.json`.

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
