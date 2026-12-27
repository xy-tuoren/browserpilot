# BrowserPilot Privacy Policy

**Effective Date:** December 15, 2026  
**Project:** BrowserPilot (`browserpilot-cdp`)  
**Repository:** https://github.com/xy-tuoren/browserpilot  
**Contact:** https://github.com/xy-tuoren/browserpilot/issues

---

## 1. Overview (Local-First Architecture)

BrowserPilot is an open-source developer tool and local Chrome DevTools Protocol (CDP) bridge that lets a user's own locally running CLI, MCP server, or local AI coding assistant inspect, automate, and debug tabs in their own Chrome browser.

**BrowserPilot has no remote backend, no analytics, no telemetry, no advertising SDKs, and no developer-operated cloud servers.** All communication happens strictly on your own machine over Chrome Native Messaging (`com.browserpilot.bridge`) or a token-authenticated localhost WebSocket (`ws://127.0.0.1:19888/extension`).

---

## 2. Data Accessed by the Extension

To carry out actions explicitly initiated by you or your locally authorized CLI/AI agent, the BrowserPilot extension may access the following data **strictly on your local device**:

- **Tab Metadata & Web Content:** Tab URLs, titles, DOM/accessibility snapshots, screenshots, and element selectors of tabs you attach or instruct your local agent to inspect.
- **Chrome Bookmarks (`chrome.bookmarks`):** Bookmark folder trees, titles, and HTTP(S) URLs read, searched, organized, or saved strictly on demand when you invoke `browser_bookmarks` / `browserpilot bookmarks` locally. BrowserPilot never reads or uploads bookmarks automatically in the background.
- **DevTools & Network Diagnostics:** Console logs, network request metadata, CSS styles, and download records when debugging commands are requested locally.
- **Optional Flow Recording (User Activity):** Click, input, and navigation steps recorded only while you actively run the Side Panel flow recorder, stored locally with password fields redacted.
- **Local Configuration & Preferences (`chrome.storage.local`):** Extension settings (theme, language, domain allowlist/blocklist, approval mode, pause toggle, local daemon URL/token, and local Side Panel chat history) stored solely inside your browser profile's `chrome.storage.local`.
- **Agent execution preferences** — The side panel stores the selected agent ID and its execution permission in the extension's profile-local `localStorage`. The saved preference includes the adapter type, protocol, command and executable path to distinguish agents. Selecting **Browser Only** removes the saved local tool grant for that agent.
- **Follow-up questions** — Chat history can contain an outstanding question, its options, the selected agent and permission mode, conversation and run IDs, a browser client and tab ID, and a digest of the page URL. If you include page context, the site host may also appear. Unsent answers and per-conversation drafts stay in the open panel's memory. Once sent, answers become chat messages and go to your configured agent. The agent may send them to its provider or retain them in its own history.
- **CLI replies and page choices** — A one-use CLI reply ID refers to local routing information in daemon memory. It expires after 15 minutes or a daemon restart. CLI output can contain the question and options. The original page displays handoff instructions and choices. The selected index goes back to the calling tool. Anyone viewing the screen or a screenshot may see the card. Keep secrets out of prompts, choice labels and shell arguments.
- **Flow display preferences** — Custom display names and pins are stored in the current browser profile's extension `localStorage`, keyed by command and saved revision. Browser activity records use action names, timestamps, status, run and tab identifiers and limited display hints. They omit typed values, script bodies and URL parameters.
- **Task summaries** — Chrome's extension session storage (`chrome.storage.session`) holds up to 24 recent summaries across panel closes. They include the task source, action kind, command or agent name when applicable, result, step counts, times and run, tab or conversation identifiers. They exclude prompt text, selectors, typed values, script bodies and URLs. Approval prompts remain in memory. Clear finished summaries in **Tasks**. They expire on browser restart. Deleting a chat removes its linked summaries.
- **Flow inspection and copies** — Choosing **Ask AI to diagnose** prepares a draft. Sending it lets your configured agent inspect the selected page through a temporary BrowserPilot connection limited to snapshots and element searches. The agent may send that content to its model provider. The connection expires at the end of the turn. A suggested target must be reviewed before saving. Saving writes a separate local flow and runs no steps.
- **Chat flows** — During a side panel turn the local daemon can collect browser actions on the injected MCP connection. A continuation in the same session can reuse recent steps from before a question for up to 15 minutes. Chat history can include a draft with URLs, locators, steps and checks. Confirming a save (or asking the assistant to save a named declarative flow via `browser_shortcuts`) writes the flow to `~/.browserpilot/shortcuts/`. Host JavaScript scripts (`code`) and sensitive fields/credentials are blocked in Browser Only mode. Typed fields default to runtime inputs. Fixed text supplied in the save dialog is stored in plain text. Runtime answers are not added to the saved flow. A dynamic date field stores its calendar rule. The local service calculates the date at run time and supplies it to the website. A page, chat prompt, agent response, trace, or terminal history may still contain sensitive information. Review the draft before saving.

### Sensitive Data Protections
- Password input values are redacted from activity logs, recorded workflows, and trace exports.
- Sensitive HTTP headers (`Authorization`, `Cookie`) and query tokens are redacted in trace reports and network summaries.
- Profile-wide destructive commands (such as clearing all browser cookies or cache) and Chrome restricted pages (`chrome://`, `chrome-extension://`, Chrome Web Store) are blocked.

---

## 3. How Data Is Used and Shared

- **Zero Developer Collection:** The developer of BrowserPilot never receives, collects, stores, sells, or shares any of your browsing data, page content, cookies, credentials, or personal information.
- **User-Configured Local AI Agents:** If you explicitly connect BrowserPilot to a local AI CLI or MCP client (such as Claude Code, Codex CLI, Gemini CLI, OpenCode, or Antigravity) on your computer, data returned to that local tool is governed by the privacy policy of the AI provider you chose and configured yourself.
- **No Remote Code Execution:** All JavaScript executed by the extension is bundled inside the published extension package. BrowserPilot does not download or execute remote code.

---

## 4. User Controls & Data Deletion

You remain in full control at all times:
- **Pause / Detach Anytime:** Click **Pause** or **Detach All** in the BrowserPilot popup or Side Panel (or click **Cancel** on Chrome's active debugging banner) to immediately stop all access.
- **Domain Rules & Approval Mode:** Block specific domains or require explicit per-action approval in the Side Panel **Settings** tab.
- **Delete Local Data:** Removing the extension from `chrome://extensions` deletes all `chrome.storage.local` data; deleting `~/.browserpilot` removes all local daemon configuration, workflows, and logs.

---

## 5. Chrome Web Store Limited Use Disclosure

BrowserPilot's use of information received from Chrome APIs adheres to the [Chrome Web Store User Data Policy](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq/), including the Limited Use requirements.

---

## 6. Changes & Contact

Updates to this policy will be published in this file in the public GitHub repository. For questions or privacy requests, please open an issue at https://github.com/xy-tuoren/browserpilot/issues.
