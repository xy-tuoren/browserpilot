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
- **DevTools & Network Diagnostics:** Console logs, network request metadata, CSS styles, and download records when debugging commands are requested locally.
- **Optional Flow Recording (User Activity):** Click, input, and navigation steps recorded only while you actively run the Side Panel flow recorder, stored locally with password fields redacted.
- **Local Configuration & Preferences (`chrome.storage.local`):** Extension settings (theme, language, domain allowlist/blocklist, approval mode, pause toggle, local daemon URL/token, and local Side Panel chat history) stored solely inside your browser profile's `chrome.storage.local`.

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
