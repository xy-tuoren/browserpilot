# Changelog

All notable changes to **BrowserPilot** (`browserpilot-cdp`) are documented in this file.

> BrowserPilot follows pre-1.0 Semantic Versioning (`0.x.y`) while core APIs, extension UX, and real-world site compatibility continue to mature toward `1.0.0`.

## [0.6.2] - 2026-12-30

### Changed
- Group AI-created tabs and popups by task by default. Follow-ups reuse the original group while its pages remain open, even after release. **New & controlled** temporarily groups existing tabs during interaction. Pinned tabs and manual groups stay in place.
- Generate short group titles from a fixed vocabulary, falling back to a stable label such as “AI task A”. Automatic titles omit raw prompts and session IDs.
- List controlled pages by task in the side panel. When several pages are under control, match each page to its row by number. The number stays reserved until the tab closes.

### Fixed
- Keep independent MCP connections from automatically reusing another task’s tab at the same URL. CLI and MCP can continue a shared session, including processes in the same Codex thread.
- Keep script state and the last page used by `browser_exec` separate for independent tasks. Disabling tab groups preserves task ownership on existing pages and AI-opened popups.
- Respect manual moves across reattachment and extension worker restarts. Return borrowed pages when their debugger disconnects while the worker is asleep.

## [0.6.1] - 2026-12-28

### Changed
- With the Chrome extension, `browserpilot open` and `browser_open_tab` prefer an idle tab in the same window with the exact URL, including its query and fragment. A reused page keeps its draft and group. If several background tabs match, choose a tab ID.
- Use `open --new` or `reuse: false` to compare two copies. Newly opened AI tabs share one group per window by default. Agent guidance reserves named groups for explicit requests.

### Fixed
- Reading an existing page no longer moves it into an AI group. Follow-up calls can continue on a page the same session already selected or opened through a link.
- End-of-turn cleanup preserves borrowed pages. The service counts live attachments separately from cached tabs, and setup checks older services for stale counts before deferring an update.
- Recordings keep the full video when page audio ends early. Short audio tracks are padded with silence so even a brief sound cannot cut off the picture.

## [0.6.0] - 2026-12-27

### Added
- Reuse a saved flow with today's date, yesterday, tomorrow, this Monday, the start of this month, or either end of last month. Preview dates when saving. Paired checks use the same local calendar day.
- Run `doctor --check` to see update guidance separately from connection readiness. Preview setup with `setup --dry-run` before changing versions.
- Read Markdown tables in chat with aligned columns and a pinned first column on wide tables. Copy the finished reply without tool output or reasoning.
- Reply to structured agent questions in Chat, return to pending answers from Tasks, and review choices before sending. The CLI supports interactive answers and a one-use `ask --reply` address for scripts.
- Ask for a choice on the page with `handoff --choices`. Manual steps, choices and action approvals have distinct controls and a visible deadline.
- Search within a specific iframe using `find --frame` or restrict a search to the main document with `--main-only`. Use `wait --exact-text` or `assert_text_exact` to verify a whole status or count.

### Changed
- Updated the side panel and toolbar popup with monochrome controls, compact line icons and clearer empty states. Agent activity and questions use steel blue, while permission requests retain warning colors.
- Text-only requests leave the tab free until the first browser action. A pending human decision protects the same tab against competing BrowserPilot input on that connection.
- Reusable flows can span a question in chat or on the page. The preview explains which steps will run without asking again. Manual work is excluded from replay.
- Task details explain failed checks, changed targets and blocked clicks, and let users switch back to the tab without repeating the action.

### Fixed
- Search virtual lists with overlapping viewports by default. A miss reports whether scrolling reached an edge, stopped moving or hit the step limit.
- After scrolling to a row, wait for a rendered element to survive the settling interval before returning. A stale snapshot reference still requires a fresh snapshot.
- Accept named inputs in CLI shortcut files. Keep unbound parameters out of direct replay and batch execution. Validate native dates before replacing an existing value.
- Defer service upgrades when a browser has attached tabs. Preserve newer services, stage the unpacked extension before replacing it, verify the restarted version and distinguish a pending browser reconnect from a new install.
- Restrict setup and automatic reloads to the managed unpacked extension, and wait for its profiles to reconnect. Leave store installations, other unpacked directories and newer extensions alone.
- Disable Send for blank drafts while keeping Stop reachable during an agent run. In the popup, preserve unsaved settings across state updates and confirm saves and clipboard copies only on success.
- Match iframe targets through clipped and transformed ancestors. Recheck the parent frames after a person reviews an action. Stop when a frame cannot be projected safely.
- Wait for the daemon handshake before showing Connected. Clear the stale client identity on a native bridge restart and ignore late messages from the old connection.
- Use a paired WebSocket when the initial native handshake stalls or returns a localized error. Keep retrying the same native bridge after a previously successful connection.
- Keep page prompts from interrupting a key press, mouse drag or touch gesture. A separately approved key release still works in strict mode.
- Reject scoped searches, exact checks and on-page choices when a legacy daemon would ignore the required option.
- Keep unsent drafts separate when switching conversations. A failed continuation no longer silently opens a new agent session.
- Restore the original title and conversation link when task history loads before saved chats.

## [0.5.6] - 2026-12-17

### Changed
- A soft blue glow marks the edges of a controlled page. It moves during agent actions, stays still with reduced motion and turns amber when paused. The centre of the page keeps its original colours.
- The control bar keeps “AI in control” visible alongside the current action. Bolder text, a steel-blue indicator and a two-line layout on narrow screens make both easier to read.

### Fixed
- The overlay and click ripple no longer add scrollbars on pages with transformed layouts or site-wide sizing rules. Controls stay in view while scrolling, and buttons at the page edges remain clickable.

## [0.5.5] - 2026-12-16

### Added
- A silver outline marks controlled pages. It brightens during actions, turns amber when paused and disappears when you take over.
- The agent pointer highlights its target and shows a short caption, such as the name of the button being clicked. Typing and form hints omit entered values. The control bar moves out of the way of targets near the bottom of the page.
- The control bar shows when the agent is reading, scrolling or waiting. Pause, resume and takeover now show progress, confirmation and retry messages.

### Changed
- The extension, handoff prompts, Trace viewer and local demo use softer monochrome light and dark themes. In-page feedback respects reduced motion.
- Agent snapshots omit BrowserPilot's own control bar. Its buttons remain available to keyboard and screen reader users.

### Fixed
- Taking over a tab stops pending waits and prevents the previous batch or script from reclaiming the page. End-of-turn cleanup keeps that page open.
- Hidden controls no longer intercept clicks after handoff or disconnection. Double-clicking pause no longer immediately resumes control.
- The local demo opts out of automatic translation so translated labels do not cause false failures in `browserpilot doctor --smoke`.

## [0.5.4] - 2026-12-15

### Changed
- Chat shows the answer first, with tool calls grouped under a step summary. Choose an agent and its permissions next to the message input.
- Activity shows recent actions in a timeline. The recorder lists steps before the expandable code preview. Settings show how the current site's access and approval rules apply.
- The extension uses a shared light and dark palette. The page controls distinguish pausing all tabs from taking over one tab. Long-term site trust is separate from one-time approval.
- The Trace viewer collapses secondary panels on narrow screens and keeps step navigation available alongside the screenshots.

### Fixed
- Chat waits for the daemon to acknowledge a permission decision. Timeouts, expired requests and denials have distinct states. Late replies update the original conversation without restoring deleted chats.
- The element picker keeps its cancellation hint visible and no longer records the selection click as a workflow step.

## [0.5.3] - 2026-12-15

### Added
- **Chrome Web Store Readiness & Privacy Policy (`PRIVACY.md`, `packages/server/src/{native-install,cli/setup-doctor}.ts`, `packages/extension/src/{i18n,bg/state,content/overlay,sidepanel/components/Welcome}.ts*`)**:
  - Automatically allowlisted BrowserPilot's official Chrome Web Store Extension ID (`mpgcgmlcjjgbjbbpliclpebjhkjkaebj`) in `browserpilot setup` Native Messaging host manifests so Chrome Web Store installs pair automatically with zero manual token or `--extension-id` steps.
  - Added [`PRIVACY.md`](PRIVACY.md) documenting the local-only architecture and Chrome Web Store Limited Use compliance.
  - Added browser UI language auto-detection (`detectDefaultExtensionLanguage()`) in the Chrome extension (defaults to English in English Chrome and Chinese in Chinese Chrome, with manual toggle preserved) and updated offline onboarding instructions to `npm i -g browserpilot-cdp && browserpilot setup`.
- **Agent Control, Batch Receipts & Interactive Side Panel Flows**:
  - Agents can track a batch with the `operationId` returned by an observation. Duplicate calls return progress or a prior receipt. After a dropped response the client can recover the receipt without resending the steps.
  - An agent can resume from a failed assertion using just the remaining steps. Explicit `returnSnapshot: true` also includes the current viewport on a failed check. A stale page, changed plan or overlapping tracked task on the same tab stops the request.
  - Opt-in `recoverFields` recognizes native form fields remounted during the batch. The original public refs remain unchanged. The CLI exposes the same controls via `--operation-id`, `--status`, `--resume-from` and `--recover-fields`.
  - Agents can request a stop with `cancel: true` or `batch --cancel <id>`. A cancellation stops pending steps and preserves confirmed progress and uncertain writes.
  - Snapshot refs expire on document changes. Waits and assertions accept refs across frames, read the visible node and detect results inside open shadow roots. Full snapshots include refs for visible status and alert regions.
  - Strict batch actions reject ambiguous controls. A missed scroll target stops the batch. Checkbox actions verify control type and state. Multi-select validates all choices before changing the selection.
  - An unreadable page cannot confirm an element disappeared. A missing post-action snapshot preserves completed steps. Lost mutation replies return an unknown outcome without replaying the request.
  - Browser-only agents get `browser_batch` in their 20-tool profile. MCP hosts receive instructions for the tools they actually advertise. External clients using the standard profile can add `--caps=interaction`.
  - `browser_open_tab` and `browser_navigate` can return fresh refs in the same call. MCP receipts include browser and tab IDs, completed steps, failed step, reason and recovery hints. A final assertion distinguishes a verified result from an executed batch.
  - Shell agents can pipe workflows to `browserpilot batch - --json`, request a snapshot with `--snapshot` and recheck a field or message via `wait --expected-value` or `--expected-text`.
  - Run a three-step order demo in a local tab from Chat or Flows without an agent. The demo can simulate a badge mismatch, recheck the corrected step and return to the previous tab.
  - The panel explains read-only fields, disabled or covered controls and moving targets. A timed-out retry retains the last confirmed interaction problem.
  - Failed side panel checks distinguish missing elements, read failures and mismatches. Short displayable text is compared inline. Field values and recognized sensitive content stay hidden.
  - The Chrome side panel previews saved steps and targets, streams verified progress and supports stepping through a flow, takeover, stop, isolated assertion rechecks and confirmed replay. Chat slash commands share the same run. Activity shows up to eight run summaries for the panel session.
  - A real Chrome side panel test covers manual takeover, switching tabs, failed checks, rechecks, replay and stopping a stepped flow.
  - `doctor --check` reports browser readiness. `doctor --smoke` reads a local demo in a temporary tab. Both support JSON output and return a nonzero status on failure.
  - `skill --path` locates the installable folder with `SKILL.md` and `REFERENCE.md`. Use `--raw` or `--reference` to read either bundled file.
  - Version 1 workflow files support scoped text and value assertions, double clicks and explicit checkbox states. CLI, shortcuts, schedules and MCP batches validate the complete sequence before replay. Traces include element assertions and open on the first failed action.

### Changed
- The npm package includes the English and Chinese quickstarts, changelog and links to the bundled skill.
- The panel requests compact flow previews that omit scripts, form values and URL paths. A slow or unavailable agent list no longer blocks saved slash commands. A draft stays in the composer across a daemon reconnect.
- When multiple browsers are connected, select a client explicitly or use `browserpilot daemon use <id>`. Agent MCP calls use the selected browser and default to the originating tab. Replay, recording and scheduled runs keep their original targets.
- Standalone `run --cdp` requires one page. Use `connect-cdp` followed by `run --client <id> --tab <id>` for multiple tabs. Re-record old exports where an assertion or gesture was already lost.
- Setup hides pairing tokens by default. `setup --dry-run` leaves existing files untouched. Add `--show-token` to display an existing token for manual pairing.
- Ephemeral headless Chrome uses a mock keychain on macOS. Managed launches reject `--ephemeral` with a caller-supplied profile.

### Fixed
- **Windows CLI & Local Daemon Stability (`packages/server/src/{cli,client,daemon,native-host,native-install,cli/daemon-browser,cli/launch,agent/spawn-args,agent/acp-client,agent/runner}.ts`, `packages/core/src/{recorder,gif-encoder}.ts`)**:
  - Added `windowsHide: true` to child `spawn()` calls to prevent flashing console windows on Windows.
  - Flushed stdout/stderr and exited cleanly after one-shot CLI commands so leftover keep-alive sockets or handles cannot leave the CLI hanging.
  - Bounded implicit non-TTY `browserpilot exec` stdin probing with a 1s first-byte timeout so unclosed agent pipes fail fast instead of hanging indefinitely.
  - Added `AbortSignal.timeout()` to `DaemonClient` HTTP requests (`health` 5s, dynamic tool timeouts) and 15s WebSocket `ping`/`pong` heartbeats + closed-socket fail-fast in the daemon, plus `stdin` `close`/`error` teardown in `native-host.ts`.
  - Added `resolveCrossPlatformSpawn()` to unwrap Windows npm `.cmd` agent shims directly to `node.exe <cli.js>` (avoiding `cmd.exe` quoting corruption and orphan processes) and kill Windows process trees cleanly via `taskkill /T /F`.
  - Made `syncExtensionToHome()` retry-resilient against Windows file locks (`maxRetries: 8`, `force: true`) and skipped redundant `chcp 65001` in the `.cmd` Native Messaging wrapper when `node.exe` is ASCII.
- Saved flows reject changed definitions and stale targets before replay. A panel disconnect stops subsequent steps. A lost response during an action is reported as unconfirmed. The activity feed omits duplicate logging calls.
- Saving successful chat turns as shortcuts preserves supported batch actions and element assertions. Cancelled or incomplete turns cannot be saved as successful workflows.
- Failed agent probes, interrupted chats, lost action responses and unsuccessful shortcuts no longer report success. Codegen requires startup confirmation and checks the recording ID before export.
- Repeated recordings start with a clean input history. Password assertions are masked by default and JSON replay stops before entering redaction placeholders.

## [0.5.2] - 2026-12-10

### Added
- **System-Language Auto-Detection for `setup` & `doctor` (`packages/server/src/cli/{locale,setup-doctor,args}.ts`)**:
  - Automatically detects system language (`zh` / `en`) across macOS (`AppleLanguages` even when terminals default `LANG=en_US.UTF-8`), Windows (`Intl.DateTimeFormat`), and Linux (`LANG`/`LC_ALL`), printing localized onboarding & diagnostic reminders for `browserpilot setup` and `browserpilot doctor` (overridable via `--lang zh|en` or `BROWSERPILOT_LANG`).
- **Automatic Stale-Daemon Restart on Upgrade (`packages/server/src/{config,client,cli/setup-doctor,cli/daemon-browser}.ts`)**:
  - Updated `browserpilot setup` to detect version mismatches against an already-running local Daemon, notify connected extensions to reload when synced, gracefully restart the stale Daemon, wait briefly for extension/Native Host reconnection, and display clear status (respecting `--dry-run`).
  - Added zero-overhead idle auto-upgrade in `DaemonClient.connectOrStart()` via single-probe `probeDaemonHealth()` + `compareSemver()`: strictly older idle Daemons (zero attached tabs) restart transparently on the next CLI/MCP invocation without needing manual `browserpilot daemon restart`, while active sessions, newer Daemons, and `BROWSERPILOT_NO_AUTO_RESTART=1` are left untouched.
  - Shared `DaemonClient.restartLocalDaemon()` across `setup`, `connectOrStart`, and `browserpilot daemon restart`, with unit and real HTTP tests in `packages/server/test/daemon-auto-restart.test.ts`.

### Fixed
- **Windows Non-ASCII User Path Native Messaging & Platform-Appropriate Hints (`packages/server/src/{native-install,cli/setup-doctor}.ts`)**:
  - Generated a pure-ASCII Unicode-escaped Windows `.cmd` Native Messaging wrapper when `native-host.js` resides under non-ASCII user profiles (e.g. `C:\Users\我\...`), preventing `cmd.exe` GBK/OEM codepage corruption under headless Chrome stdio pipes.
  - Hid macOS-only Touch ID setup instructions on Windows and Linux.
- **Detached OOPIF Mid-Command Hang & Cross-OS CI Stability (`packages/core/src/{transport,wait}.ts`, `packages/server/src/owner-auth.ts`, `packages/*/test/*`)**:
  - Immediately rejected in-flight `DirectCDPTransport` CDP requests targeting a child session when Chrome emits `Target.detachedFromTarget` or `Target.targetDestroyed`, and bounded `waitForCondition` iterations by the shared deadline — eliminating 30s hangs when cross-origin iframes are removed/replaced during `waitForFunction` / `waitForSelector` / `waitForText`.
  - Stabilized Windows/macOS/Linux test suites (cross-platform `.mjs` mock owner-auth test scripts, `EBUSY`-resilient Chrome profile cleanup, polling approval-card waits, explicit CI timeouts, and eliminating double-navigation race in `review-replay-trace-regressions.test.ts`).

## [0.5.1] - 2026-12-10

### Added
- **Silent Background Tab Opening & Foreground Activation (`packages/core/src/{transport,session-manager,session-sandbox}.ts`, `packages/extension/src/bg/{rpc,tabs}.ts`, `packages/server/src/{tools/navigation,cli/commands,cli/args}.ts`)**:
  - Added `--background` (`active: false`, including Direct CDP `Target.createTarget({ background: true })`) and `--no-group` (explicitly skipping Chrome Tab Group creation even when `groupTabs: true`) across CLI `open`, MCP `browser_open_tab`, and sandbox `tabs.open(url?, { background, noGroup })`.
  - Added strict machine-readable JSON output for `browserpilot open <url> --json` (`{"tabId", "url", "title"}`), new `browserpilot activate [<tabId>] [--tab <id>] [--url <substr>] [--json]` (alias `focus`), and sandbox `tabs.activate(tabOrId?)` + top-level `navigate(url, opts?)`.
- **`browserpilot exec` Stdin & Direct Function `evaluate()` (`packages/server/src/cli/{args,daemon-browser}.ts`, `packages/core/src/{page-controller,session-sandbox}.ts`)**:
  - Added multi-line stdin script support to `browserpilot exec` via `-`, `-f -` / `--file -`, or piped non-TTY stdin (`browserpilot exec --tab <id> - <<'JS'`).
  - Upgraded both sandbox `evaluate(fnOrExpr, ...args)` and `tab.page.evaluate(fnOrExpr, ...args)` to accept direct JavaScript functions with serializable variadic arguments alongside string expressions, eliminating multi-layer shell quote escaping.
- **Portal Dialog Empty-Scope Hints (`packages/core/src/snapshot.ts`)**:
  - Added ARIA landmark fallback (`main` / `nav` / `dialog`) for `snapshot --scope` and actionable 1-line hints recommending `--scope "[role=dialog]"` when a scoped snapshot returns empty while a visible Portal modal/dialog (`[role="dialog"]`, `[aria-modal="true"]`, `dialog[open]`) is rendered outside the scope.

### Changed
- **Deduplicated & Suppressed `exec` Page Error Noise (`packages/server/src/tools/context.ts`, `packages/server/src/cli/daemon-browser.ts`)**:
  - Deduplicated repeated page console/CSP errors with `(×N)` counts and truncated single entries to `<= 240` chars; collapsed page errors into a single summary line by default on successful `exec` runs, with `--verbose-errors` / `--console` (MCP `verboseErrors: true`) to expand the deduplicated list.
- **Streamlined 4-Tab Chrome Side Panel UI & Ceramic Light Icon (`packages/extension/src/{sidepanel.*,sidepanel/*,popup.html,i18n.ts}`, `scripts/gen-icons.mjs`)**:
  - Consolidated the Side Panel into 4 focused tabs (`对话 / Chat`, `动态 / Activity`, `快捷流 / Flows`, `设置 / Settings`) with unified custom popover dropdowns (`CustomSelect`) replacing native OS `<select>` menus, refined light/dark typography and contrast, collapsible resolved permission cards, and uninstalled optional ACP bridge filtering.
  - Updated the Chrome extension icon to the Ceramic Light theme (`#111827` terminal mark with `#0D9488` spark on a frosted porcelain squircle).
- **Modular Core/Extension Architecture & Skill Documentation (`packages/core/src/{snapshot-formatter,session-sandbox,page/frame-geometry}.ts`, `skills/browserpilot/{SKILL,REFERENCE}.md`)**:
  - Extracted focused submodules across `core`, `extension`, and `server` (`spawn-args.ts`), added 3-OS `verify` matrix to `.github/workflows/publish.yml`, and updated `SKILL.md` / `REFERENCE.md` for all new CLI and sandbox capabilities.

### Fixed
- **Agent Ergonomics & Tab/Ref Consistency (`packages/core/src/{snapshot,session-sandbox}.ts`, `packages/server/src/cli/commands.ts`)**:
  - Allowed `browserpilot close` to accept optional positional `<tabId>` or `--tab <id>` (falling back to the active attached tab), made sandbox `tabs.close(tabOrId)` and `tabs.use(tabOrIdOrUrl)` accept both tab objects and numeric IDs, and trimmed whitespace in `SnapshotEngine.getRef` for reliable ref/stale-ref handling (incorporating PR #2 fixes and review follow-ups).
- **Cross-OS CI Test Stability (`packages/core/test/{agent-ergonomics,v02-capabilities}.test.ts`, `packages/extension/test/extension-e2e.test.ts`)**:
  - Eliminated Windows/macOS timing races in `openTab` load ordering, virtual-scroll settling, and extension E2E polling assertions.

## [0.5.0] - 2026-11-29

### Added
- **Task-Named Chrome Tab Groups (`packages/protocol/src/constants.ts`, `packages/core/src/session-manager.ts`, `packages/extension/src/bg/tabs.ts`, `packages/server/src/{mcp,tools,agent/runner,cli/*}.ts`, `skills/browserpilot/SKILL.md`)**:
  - Enabled AI agents (MCP, CLI, and Side Panel Chat) to name Chrome Tab Groups dynamically after the active task (`tabGroup` on `browser_snapshot`/`browser_find`/`browser_select_tab`/`browser_navigate`/`browser_open_tab`/`browser_exec`, global CLI `--tab-group <task>` / `BROWSERPILOT_TAB_GROUP`, and Side Panel `X-BrowserPilot-Tab-Group` task header), with deterministic per-task colors and live in-place renaming on already-attached tabs, while preserving `'browserpilot'` (`green`) as the default fallback when omitted.
- **Refined Chrome Extension Popup & Side Panel UI (`packages/extension/src/{popup,sidepanel}.{html,ts}`, `sidepanel/{chat,manage}.ts`, `i18n.ts`)**:
  - Unified Light & Dark semantic design tokens, 24px pixel-aligned header utility/status pills, balanced 3-column icon action grids, macOS-style grouped settings card, and SVG disclosure chevrons across Popup and Side Panel.
  - Streamlined the Side Panel 7-tab bar with compact tabular-nums count pills and 5px corner indicator dots, replaced raw `#tabId` text wraps with a dedicated active-page status strip (`hostname · title`), upgraded the permission badge into a 3-mode **Agent Permission Selector** (`browser-only` / `ask` / `auto` across ACP, Claude Code `--permission-mode`, and Codex `sandbox_mode`), and upgraded the chat input to a unified auto-growing composer card with zero empty-state scrollbar.
- **Multi-Host MCP Compatibility & Server Instructions (`packages/server/src/mcp.ts`)**:
  - Added concise `BROWSERPILOT_MCP_INSTRUCTIONS` to MCP `initialize` responses (stdio & Streamable HTTP) steering models toward BrowserPilot's pure-CDP loop (`browser_snapshot` / `browser_find` -> `[eN]` refs with `returnDiff: true` -> `browser_exec` -> `browser_handoff`).
  - Added `validateStrictMcpToolSchema` and `normalizeMcpInputSchema` (enforced across all 59 tools by regression tests) guaranteeing `type: "object"` roots and zero top-level `oneOf`/`anyOf`/`allOf`/`not` combinators for strict MCP hosts such as Antigravity CLI and Gemini.
- **Host `Stop` Hook Turn-End Auto-Cleanup (`packages/core/src/session-manager.ts`, `packages/server/src/{daemon,daemon-routes,client,cli/hooks}.ts`)**:
  - Tracked agent-created tabs in `SessionManager` and added `SessionManager.endTurn()` + Daemon `POST /api/turn-ended` + `DaemonClient.notifyTurnEnded()`: cleanly detaches attached tabs at the end of a turn (dismissing the in-page control capsule, Chrome's debugger bar, and ungrouping BrowserPilot-managed tab groups without closing user tabs), with optional `closeOpenedTabs: true` closing only tabs created by the agent during that turn.
  - Added `browserpilot hook turn-ended` (fast silent no-op when daemon is offline; emits `{}` in `--hook-json` mode) and `browserpilot hook print <claude|codex|antigravity|all>` (prints copy-pasteable `Stop` hook snippets without modifying user agent configs).
- **Optional macOS Touch ID / LocalAuthentication Owner Gate & `trust` CLI (`packages/server/src/{owner-auth,daemon-routes,cli/trust}.ts`)**:
  - Added zero-dependency macOS `LocalAuthentication` + `CGSessionCopyCurrentDictionary` (`kCGSSessionOnConsoleKey`) Swift helper lazily compiled and SHA-256 cached into `~/.browserpilot/bin/browserpilot-owner-auth` (fails fast with exit code `2` in headless/SSH sessions instead of hanging).
  - Added `browserpilot trust <list|add|remove|init-auth|auth>` CLI and `GET/POST/DELETE /api/security/trust` Daemon endpoints enforcing opt-in Touch ID / login verification (`BROWSERPILOT_REQUIRE_OWNER_AUTH=1` or `browserpilot trust auth on`), including requiring owner verification before disabling the gate.
- **Unified Local CLI Agent Bridge (ACP / JSONL / Stdio) & Built-in Daemon `/mcp` (`packages/protocol/src/agent.ts`, `packages/server/src/agent/*`, `daemon-routes.ts`, `cli.ts`)**:
  - Built-in adapters for ACP-native CLIs (`agy acp`, `gemini --acp`, `opencode acp`, `claude-agent-acp`, `codex-acp`), structured JSONL CLIs (`claude`, `codex`), and arbitrary custom CLIs configured in `~/.browserpilot/agents.json`.
  - Mounted Streamable HTTP `/mcp` directly on `BrowserPilotDaemon` for zero-cold-start browser tool callbacks, added ACP session pooling + `session/load` resume + interactive `session/request_permission` callbacks, and exposed `browserpilot agents` / `browserpilot ask` CLI commands.
  - Augmented GUI/LaunchAgent executable `PATH` discovery (`~/.local/bin`, NVM Node versions, Homebrew, Volta, Bun, Cargo, etc.) in `resolveExecutable` / `buildAugmentedEnvPath` and added `Local CLI Agents` diagnostics to `browserpilot doctor`.
- **Chrome Side Panel Native AI Chat & Workflows Manager (`packages/extension/src/sidepanel/*`, `sidepanel.{html,ts}`, `i18n.ts`)**:
  - Added streaming **`对话 / Chat`** tab with incremental in-place DOM rendering (preserving expanded `<details>` tool/thinking panels and scroll position), persistent multi-conversation history (`chrome.storage.local`), pinned-element & page-error attachment chips, `/shortcut` slash popover, and live ACP permission cards.
  - Added **`工作流 / Flows`** tab managing Shortcuts, recurring Schedules (including natural-language `agentPrompt` tasks with persisted `lastOutput` & `recentRuns` history), local Site Memory, and visual Local CLI Agents configuration with live connectivity testing (`POST /api/agents/test` & `browserpilot agents test <id>`), plus one-click **`存为快捷流 / Save /shortcut`** in Chat, Record, and Activity tabs.

### Security & Reliability
- Enforced agent browser-only permissions with separate daemon credentials and server-side tool restrictions, including local-file navigation checks; disabled native host tools and inherited third-party MCP servers for browser-only Codex chats. Fixed cancellation during startup, orphaned ACP processes after initialization failures, and unhandled file-lock rejections.
- Applied domain rules to already-attached tabs and navigation targets; kept extension trust profile-scoped so revocation takes effect immediately.
- Redacted password input values and titles in Trace/GIF recordings and extension activity logs using actual element metadata, including snapshot refs, Shadow DOM, iframe targets, and fields that become sensitive on focus; preserved workflow steps for ordinary text input.
- **Strict Daemon CORS & HTTP Body Limits (`packages/server/src/http-utils.ts`, `daemon.ts`, `mcp.ts`)**: Replaced prefix-based CORS matching with parsed `URL` loopback hostname validation and authenticated Chrome extension ID allowlisting; added 32 MiB JSON body limits returning HTTP `413` and malformed JSON / adapter validation returning HTTP `400`.
- **Codex Browser-Only Sandbox Parity & Restricted `exec` Guardrail (`packages/server/src/agent/runner.ts`, `packages/core/src/session-manager.ts`)**: Aligned `codex-config` with Claude Code in default browser-only mode via top-level `-c sandbox_mode="read-only" -c approval_policy="never"`; disabled `eval`/`Function` string code generation in `sandboxMode: 'restricted'` via `vm.createContext(..., { codeGeneration: { strings: false, wasm: false } })`.
- **Serialized Atomic Local JSON Persistence (`packages/server/src/file-store.ts`, `scheduler.ts`, `shortcuts-memory.ts`, `agent/registry.ts`, `config.ts`)**: Wrapped read-modify-write persistence flows in per-path mutex queues and atomic sibling temp-file renames to eliminate lost updates and partial JSON writes under concurrency.

### Fixed
- Corrected offscreen same-origin iframe scrolling and mixed cross-origin/same-origin iframe coordinates; excluded clipped iframe descendants from viewport snapshots.
- Kept Fetch interception active until all in-flight limited-use route handlers finish, reset stateful text locator regular expressions, and replayed assertions through the shared locator resolver.
- Prevented cancelled chat streams and delayed shortcut results from updating a different conversation.
- **Automatic Chrome Tab Grouping & Attached-Tab Drift (`packages/extension/src/{bg/tabs,bg/state,bg/rpc,background,popup}.ts`, `packages/core/src/session-manager.ts`)**:
  - When `groupTabs` is enabled, attaching any ungrouped non-pinned existing tab (via `tabs.attach` or auto-attach) now automatically places it into the default `browserpilot` Tab Group (preserving user-created groups and pinned tabs), cleanly ungroups it on detach, and renders `[groupTitle]` badges in the Popup tab list.
  - Restricted `webNavigation.onCreatedNavigationTarget` child-tab auto-attach to a 10-second window after an AI command on the opener tab (`POPUP_AUTO_ATTACH_WINDOW_MS`) so manual link clicks in idle previously-attached tabs no longer snowball into extra attached tabs.
  - Auto-detached temporary tabs opened/attached solely for `SessionManager.readTabsContext` (`browser_tabs_context` `read_all`) in `finally`, leaving previously-attached tabs intact.
- **Extension RPC Waterfall, Fill Accuracy & Target Container Scrolling (`packages/core/src/{extension-transport,transport,tab,session-manager,wait,page-controller}.ts`, `page/{actionability,forms,context}.ts`, `packages/extension/src/{background,bg/*}.ts`, `packages/server/src/tools/guardrails.ts`)**:
  - Eliminated 5 redundant synchronous RPCs per steady-state Extension click/fill by caching pushed `config.updated` / `extension.getConfig` on `ExtensionBridgeTransport` (replacing `extension.getState` on every click/fill), skipping repeat `tabs.attach` on already-attached tabs (`tabs.attach` now queries only `chrome.tabs.get`), and switching `runWithFeedback` popup/tab detection to event-driven `tab.created` / `Target.targetCreated` tracking instead of dual `tabs.list` polls.
  - Fixed `fill({ clear: false })` overwriting appended text (now places caret at end and preserves appended text), preserved controlled masked/formatted input values (e.g. spaced phone numbers), added fused occlusion / sticky-header / own-pill avoidance to `fill()`, eliminated background-tab 2-rAF `120ms × 2` throttle stalls (`visibilityState === 'hidden'`), and removed double element resolution in `type()`.
  - Fixed `scroll({ target })` and `scrollUntil({ container })` probing the wrong scroll container (`window` instead of the targeted scrollable element), eliminated stacked settle + trailing poll sleeps (`waitForCondition` no longer sleeps past deadline), and pre-filtered scrollable nodes before `getComputedStyle`.
- **Snapshot Ref Stability, Multi-Point Click Accuracy, OOPIF Occlusion & Standard Keyboard Mapping (`packages/core/src/{snapshot.ts,page/actionability.ts,page/input.ts,locator/evaluator.ts}`)**:
  - Preserved `[eN]` refs across same-document `scope` / `viewportOnly` / `returnDiff` / `frame` snapshots by reusing existing refs per `(sessionId, backendDOMNodeId)` and monotonically numbering new controls (resetting cleanly on new-document navigations), and added fast-fail stale-ref errors (<150ms instead of 8s timeout) with suggested `role=...[name="..."]` locators.
  - Extended `viewportOnly` DOMSnapshot visibility filtering across same-origin sub-documents (`contentDocumentIndex`) and OOPIF child frames so visible iframe controls are no longer dropped.
  - Upgraded click hit-testing to probe `getClientRects()` fragments for wrapped inline links, clamp oversized/clipped elements to viewport intersection, try quadrant fallback points when a small badge overlaps exact center, reject offscreen `!hit` instead of falsely passing, pierce Shadow DOM `<slot>` ancestry, enforce internal occlusion inside OOPIFs, scroll N-level nested OOPIF chains, and unify iframe offsets to viewport-relative content quads (`DOM.getContentQuads` + border/padding).
  - Fixed `visible=false` locator filtering to match hidden elements, matched cross-origin iframes by exact CDP `frameId` before URL prefix fallback, and added standard W3C `code`/`windowsVirtualKeyCode` punctuation mappings plus `Shift+` and literal `+` combo parsing (`+`, `Cmd++`, `/`, `?`).
- **Large-DOM Locator/Find Performance, WeakMap Concurrency Safety & RemoteObject GC (`packages/core/src/{locator/evaluator.ts,page/actionability.ts,page/find.ts,page/forms.ts,page/context.ts,page-controller.ts,dom-extract.ts}`)**:
  - Replaced global `globalThis.__bpLastLocatorMeta` with a race-free `WeakMap`, skipped the secondary metadata RPC in non-strict `resolveElement` calls, made `DOM.describeNode` lazy unless scrolling/uploading requires `backendNodeId`, cached Shadow DOM roots per evaluation via `TreeWalker`, pre-filtered `text=` matches using zero-reflow `textContent` before touching `innerText`, and released ephemeral CDP `RemoteObject` handles across interaction/form/inspect paths.
  - Upgraded `browser_find` (`find.ts`) to defer `computeStableDomSelector` until after Top-K slicing, rank cross-frame candidates by raw score before global normalization, exclude `disabled` and `aria-hidden="true"` controls, demote `className` tokens to whole-segment tie-breakers, and fall back cleanly to custom clickable `cursor: pointer` elements.
  - Refreshed `drag()` start coordinates after resolving/scrolling the drop target and pierced Shadow DOM via `deepHit` in HTML5 drag-and-drop.

## [0.4.0] - 2026-11-26

### Added
- **Full Feature Parity & Beyond Claude in Chrome / ChatGPT Browser Extension (`browser_find`, `browser_gif`, `browser_tabs_context`, `browser_shortcuts`, `browser_schedule`, `browser_memory`, `Trust This Site`)**:
  - **Bilingual Natural-Language Fuzzy Element Finder (`browser_find` / `page.find` / `browserpilot find`)**: Multi-signal semantic scorer (English + Chinese synonyms, accessible name, visible text, placeholder, section heading context, role/tag intent) piercing open Shadow DOM, same-origin iframes, and cross-origin OOPIF frames — automatically registering live clickable `[eN]` refs without needing a full-page snapshot (included directly in the default 20-tool `core` MCP profile!).
  - **Native Step-Frame Animated GIF Creator (`browser_gif` / `tab.gif` / `browserpilot gif` + `.gif` in `browser_record`)**: Automatically captures keyframes on browser interactions with red click indicator rings, bilingual action caption pills, and step progress bars, exporting via 2-pass `ffmpeg` `palettegen`+`paletteuse` OR a built-in zero-dependency pure-TypeScript GIF89a LZW encoder (`packages/core/src/gif-encoder.ts`).
  - **Parallel Multi-Tab Context Synthesis & Chrome Tab Group Auto-Organization (`browser_tabs_context` / `browserpilot tabs read-all|group|ungroup|organize` + Side Panel `整理标签`)**: Reads titles, URLs, headings, and compact summaries/Markdown/interactive snapshots across multiple open tabs concurrently via `Promise.all`, and auto-groups Chrome tabs into color-coded Chrome Tab Groups by `domain` or `topic`.
  - **Saved Workflow Shortcuts, Daemon Recurring Scheduler & Local-First Site Memory (`packages/server/src/{shortcuts-memory,scheduler}.ts`)**: Added reusable `/shortcut` flows (`~/.browserpilot/shortcuts/`), Daemon recurring background task scheduler (`~/.browserpilot/schedules.json`, `/api/schedules`, `browser_schedule` / `browserpilot schedule`), and local-first per-domain Site Memory (`~/.browserpilot/memory.json`, `browser_memory` / `browserpilot memory`) with zero cloud upload.
  - **Per-Site Granular Permission Memory (`允许本次` / `信任本站` / `拒绝`)**: Upgraded the in-page high-risk approval card (`packages/core/src/page/handoff.ts`) with a 3rd **`信任本站` (`Trust This Site`)** action persisted to `~/.browserpilot/trusted-domains.json` and synced to the Extension Side Panel **`安全 / Security`** tab where trusted sites can be inspected and revoked anytime.
- **Core CDP & MV3 Extension Performance Overhaul**:
  - **Single-RPC Fused Actionability & Scroll+Rect Fast Path (`packages/core/src/page/actionability.ts`, `page/input.ts`, `page-controller.ts`, `page/forms.ts`)**: Fused 2-rAF bounding-box stability + disabled/pointer-events/Shadow-DOM `elementFromPoint` occlusion + sticky-header nudge into a single in-page `Runtime.callFunctionOn` round-trip, combined scroll-check + viewport rect reads, made non-critical visual cues (`highlightElement`, `moveGhostCursor`, `setControlBanner`) fire-and-forget, and removed unnecessary multi-step mouse interpolation on single clicks — cutting real Chromium click latency by **~26.5%** (`73.6ms -> 54.1ms`, near the 2-rAF hardware floor) and fill latency by **~29.6%** (`40.5ms -> 28.5ms`).
  - **Cached Base Domain Setup, Concurrent Snapshot Capture & Native Skia Screenshot Downscaling (`packages/core/src/{cdp-client,snapshot,tab}.ts`, `page/capture.ts`)**: Cached `ensureBaseDomains()` + per-child `Accessibility.enable`, parallelized `Runtime.evaluate(meta)` + `Accessibility.getFullAXTree` + `DOMSnapshot.captureSnapshot` + OOPIF child AXTree fetches, parallelized `runWithFeedback` pre/post queries, and switched `screenshot({ maxDimension })` to native CDP `Page.captureScreenshot` `clip.scale` hardware downscaling (zero multi-MB base64 JS round-trip, 100% immune to strict `img-src 'self'` CSP).
  - **Eliminated Extension IPC Storm (`packages/extension/src/bg/{rpc,state}.ts`)**: Removed noisy per-command `Runtime.evaluate` / `Input.dispatchMouseEvent` activity logs and added 120ms coalescing throttle to `broadcastUiUpdate()`.
- **Smart Large-Page Snapshot Budgeting (`viewportOnly`, `maxChars`, Shadow-Piercing `scope`) (`packages/core/src/snapshot.ts`, `tools/navigation.ts`, `cli/commands.ts`)**:
  - Added single-call `DOMSnapshot.captureSnapshot` viewport filtering (`viewportOnly: true` / `--viewport`) cutting 11,000-node admin table snapshots by **98.7%** (`20,517 -> 257` tokens) and real public pages (GitHub / Wikipedia / MDN) by **78%–92%**.
  - Added soft `maxChars` budgeting (default `32000` in MCP `browser_snapshot`, `0` disables) applied *after* incremental diffing so diffs remain compact even on gigantic pages, plus Shadow-DOM-piercing `scope` resolution via `DOM.describeNode({ pierce: true })`.
- **Extension Side Panel Security Controls & Live AI Action Feed Export (`packages/extension/src/{sidepanel,background,bg,i18n}`, `packages/server/src/{tools,daemon}.ts`)**:
  - Added a dedicated **`安全 / Security`** tab in the Companion Side Panel for 3-way approval mode switching (`关闭 / 仅高危 / 严格`), live `profileLabel` sync to Daemon, and interactive Blocked/Allowed domain chip lists (with one-click **Block Current Site**).
  - Streamed high-level MCP/CLI tool actions with timing and replayable step metadata into Side Panel **`动态 / Activity`** via `extension.logActivity`, with one-click **`导出 flow.json`** in both Activity and Record tabs.
- **Managed Chrome Launcher & Zero-Daemon Headless CI Replay (`packages/server/src/cli/launch.ts`, `cli/replay.ts`)**:
  - Added `browserpilot launch [--headless] [--port N] [--profile <dir>|--ephemeral] | status | stop` (plus SDK `launchManagedBrowser` / `stopManagedBrowser` / `getManagedBrowserStatus`) with automatic free-port allocation and ephemeral temp-profile cleanup.
  - Added `browserpilot run <flow.json> --headless [--trace report.html]` so the exact same recorded workflow runs zero-edit in both your logged-in Chrome and isolated headless CI with zero daemon dependency.
- **Multi-Archetype Complex-Page E2E Suite & Reproducible MCP Agent Eval (`packages/core/test/complex-pages-{a,b}.test.ts`, `scripts/agent-eval.mjs`)**:
  - Added 7 real-Chromium complex page archetypes (11k-DOM enterprise admin table + cascading selects + Portal combobox + stacked Modal/Drawer, collaborative `contenteditable` slash/`@mention`/CodeMirror editor, 3-level nested Shadow DOM Web Components + `<slot>`, 2-level nested cross-origin + OOPIF iframes, IntersectionObserver infinite scroll + Kanban HTML5 DnD + Pointer sortable list, interactive Canvas + SVG/`foreignObject` + Mobile H5 touch gestures, and strict CSP + History SPA + OAuth popup + 503 route recovery + prompt-injection boundary) plus runnable `node scripts/agent-eval.mjs`.

### Fixed
- **Table-Layout Websites Returning 0 Snapshot Refs (`packages/core/src/snapshot.ts`)**: Stopped hard-skipping `LayoutTable`, `LayoutTableRow`, and `LayoutTableCell` without recursing children, restoring full AXTree refs on table-layout sites such as Hacker News (`0 -> 223` refs) and legacy enterprise ERPs.
- **Same-Site Cross-Origin + Nested OOPIF Locator & Coordinate Resolution (`packages/core/src/locator/evaluator.ts`, `cdp-client.ts`, `page/actionability.ts`)**: Fixed `matchChildSession()` not to fall back blindly to an unrelated OOPIF when `desc.src` does not match, added `session.resolveFrame()` `contextId` handoff for in-process same-site cross-origin iframes (e.g. `app.company.com -> billing.company.com`), enabled recursive `Target.setAutoAttach` inside child iframe sessions, and walked nested `parentSessionId` chains in `getIframeOffset()`.
- **Post-Action `returnDiff: true` Missing Status Text Updates (`packages/server/src/tools/guardrails.ts`)**: Switched `appendPostActionDiff` from `interactiveOnly: true` to `viewportOnly: true, showDiffSinceLastCall: true, maxChars: 6000` so status labels, error toasts, and newly mounted controls all appear cleanly in single-turn diffs.
- **CLI Boolean Flag Parsing (`packages/server/src/cli/args.ts`)**: Prevented strictly boolean CLI flags (such as `--headless`, `--viewport`, `--diff`) from consuming subsequent positional arguments (e.g. `browserpilot run --headless flow.json`).

## [0.3.0] - 2026-11-26

### Changed
- **Full Simplified Chinese Default Across All In-Page UI Surfaces (`packages/extension`, `packages/core/src/page/handoff.ts`)**:
  - In-page floating control capsule (`运行中` / `已暂停` / `暂停` / `恢复` / `接管`), live action status & highlight labels (`正在点击` / `正在输入` / `向下滚动` / `等待你操作…`), Element Picker / Pin / Codegen assertion toasts, right-click context menu (`固定此元素到 BrowserPilot`), and Human Handoff card (`请你手动完成操作` / `我已完成，继续执行` / `取消`) now all default to Simplified Chinese (`zh`) and follow the Popup / Side Panel `中文` <-> `EN` toggle.
  - Added automatic cleanup of orphaned `#__browserpilot_ui_host` overlays (skipping discarded Memory-Saver tabs) and on-demand `content-script.js` injection across already-open tabs after extension reload so open webpages update immediately without refreshing, stripped broken `sourceMappingURL` comments from unpacked extension bundles, and added automated `chrome.developerPrivate` Error Console assertions (`runtimeErrors === []`, `runtimeWarnings === []`, `manifestErrors === []`) to the real Chrome MV3 E2E suite.

### Added
- **Multi-Browser / Multi-Profile Routing & Auto-Start Daemon Service (`packages/server/src/daemon.ts`, `cli/service.ts`)**:
  - Added `browserpilot clients`, `browserpilot daemon use <clientId|browser|profile>`, and `--browser` / `--profile` CLI targeting across concurrent Chrome, Edge, Brave, Opera, Vivaldi, and Direct-CDP connections.
  - Added opt-in cross-platform user auto-start daemon service commands (`browserpilot daemon install-service` / `uninstall-service`) for macOS LaunchAgents, Linux `systemd --user`, and Windows Startup.
- **Windows CI (`windows-latest`), UTF-16LE Extension IDs & Chrome ErrorConsole Gate (`.github/workflows/ci.yml`, `packages/server/src/native-install.ts`, `packages/extension/test/extension-e2e.test.ts`)**:
  - Expanded GitHub Actions CI matrix to `ubuntu-latest`, `macos-latest`, and `windows-latest` with real Chrome for Testing + `ffmpeg`, fixed Windows `computeChromeExtensionId()` to match Chromium's `GenerateIdForPath` (UTF-16LE + uppercase drive letter), and enforced zero `manifestErrors`, `runtimeErrors`, and `runtimeWarnings` via `chrome.developerPrivate.getExtensionsInfo()`.
- **Real-World SPA Interaction Hardening (`packages/core/src/page/{forms,context,input}.ts`, `page-controller.ts`, `tools/interaction.ts`)**:
  - Hardened `fill()` for ProseMirror/Slate/TipTap/Draft.js `contenteditable` editors via native CDP `Cmd/Ctrl+A` + `Backspace` + `insertText` fallback.
  - Added virtual-scroll finder `page.scrollUntil(target, opts)` (`browser_scroll` `untilTarget` / CLI `scroll --until`) for lazily mounted infinite lists and tables.
  - Added auto-detected HTML5 native `draggable="true"` `DataTransfer` drag-and-drop (`mode: 'auto' | 'pointer' | 'html5'`) and mobile CDP Touch gestures (`page.tap` / `page.swipe` / `browser_touch` / CLI `tap` & `swipe`).
- **Single-Turn Post-Action Compact Diff (`returnDiff: true` / `--diff`)**:
  - Interaction tools (`browser_click`, `browser_fill`, `browser_fill_form`, `browser_check`, `browser_select_option`, `browser_press_key`, `browser_scroll`, `browser_drag`, `browser_touch`) can now append a compact interactive AXTree diff right in the action response, cutting LLM round-trips in half.
- **Security Guardrails Suite (`packages/protocol/src/security.ts`, `packages/core/src/page/handoff.ts`, `packages/server/src/tools/guardrails.ts`)**:
  - **Action-Level Risk Approval (`BROWSERPILOT_APPROVAL_MODE=high-risk|strict`)**: Detects high-risk financial/destructive actions and sensitive domains, displaying a bilingual in-page confirmation card (`允许本次` / `拒绝`) before execution.
  - **Default Secret Redaction**: Automatically redacts `Authorization`, `Cookie`, `Set-Cookie`, `X-API-Key`, password values, Bearer tokens, and secret query parameters in Trace reports and `browser_network` detail output (`includeSensitive: true` to opt out).
  - **Prompt-Injection Untrusted Content Boundary**: `--wrap-untrusted` (`wrapUntrusted: true` / `BROWSERPILOT_UNTRUSTED_BOUNDARY=1`) wraps page snapshots, Markdown, and HTML in `<untrusted_page_content>` boundary tags.
  - **Optional Restricted `exec` Sandbox (`--restricted-sandbox` / `BROWSERPILOT_SANDBOX_MODE=restricted`)**: Blocks `child_process`, `fs`, `net`, `http`, and arbitrary module imports inside `browser_exec`.
- **Streamable HTTP MCP Transport & Workflow Replay CLI (`packages/server/src/mcp.ts`, `cli/replay.ts`)**:
  - Added Bearer-token-authenticated Streamable HTTP MCP mode (`browserpilot mcp --http --port 19889`) serving `/mcp` and `/health` via `StreamableHTTPServerTransport`.
  - Added `browserpilot run <flow.json> [--trace report.html] [--open]` to replay recorded Codegen / `browser_batch` workflows with assertions (`assert_visible`, `assert_text`, `assert_value`) and automatic Trace Viewer reporting.
- **Interactive-Only Compact Snapshot Mode (`snapshot -i` / `--interactive` / `interactiveOnly: true`)**:
  - Emits only interactive controls (`[e1]`, `[e2]`...) and enclosing container landmarks that actually hold interactive descendants, cutting snapshot token usage by ~60–75% on content-heavy pages while maintaining independent full vs interactive diff baselines.
- **Tiered Low-Token MCP Tool Profiles (`packages/server/src/mcp.ts`, `cli.ts`)**:
  - `browserpilot mcp` now advertises a lean **19-tool `core` profile** (+ `browser_exec` Code Mode) by default (`12.2 KB` / ~3,038 schema tokens vs `30.8 KB` / ~7,711 tokens in `--full`, cutting upfront MCP schema tokens by **60.6%**); pass `--full` (or `BROWSERPILOT_MCP_CAPS=all`) for all 53 tools, or `--caps=interaction,extraction,devtools,context,media` to enable specific tool groups.
- **Playwright Misuse Guidance Guards in `exec` Sandbox (`packages/core/src/session-manager.ts`)**:
  - Intercepts accidental `page.*`, `context.*`, `browser.*`, `expect()`, and `require('playwright' | 'puppeteer')` calls inside `browserpilot exec` with one-line correction hints pointing to BrowserPilot's pure-CDP globals without interfering with local variables.
- **Idle Unpacked Extension Auto-Reload & Stale-Memory Diagnostics (`packages/extension/src/bg/rpc.ts`, `daemon.ts`, `cli/setup-doctor.ts`)**:
  - Added `extension.reload` bridge RPC and automatic once-per-version idle hot-reload in `BrowserPilotDaemon` when `~/.browserpilot/extension` on disk has been updated, plus live memory-vs-CLI extension version warnings in `browserpilot doctor`.

## [0.2.0] - 2026-11-26

### Changed
- **Pre-1.0 Versioning Reset (`0.2.0`)**:
  - Reset package, Chrome MV3 manifest, CLI, MCP server, and GitHub Release versioning to **`0.2.0`** (`dist-tag: latest`) to accurately reflect the project's pre-1.0 stage, with atomic workspace version synchronization via `scripts/sync-version.mjs`.
- **Modular Pure-CDP Architecture & ~74% Smaller npm Package**:
  - Modularized all four workspace packages (`@browserpilot/protocol`, `@browserpilot/core`, `@browserpilot/extension`, `browserpilot-cdp`) into focused sub-modules (`page/{types,input,actionability,forms,context,capture,handoff}`, `locator/{parser,evaluator}`, `network/router`, `bg/{state,bridge,tabs,rpc}`, `content/{overlay,picker,codegen}`, `tools/{types,validate,navigation,interaction,devtools,context}`, `cli/{args,setup-doctor,daemon-browser,commands}`) with zero files exceeding 750 lines and strict `noUnusedLocals` / `noUnusedParameters` checks across `src/` and `test/`.
  - Re-exported full `@browserpilot/protocol` and `@browserpilot/core` APIs from `browserpilot-cdp` with self-contained `.d.ts` TypeScript declarations, ESM code-splitting (`splitting: true`), and sourcemap-free tarballs (`3.2 MB -> 841 KB` unpacked, `-74%`).

### Added
- **Zero-Click Chrome MV3 Extension & Cross-Platform Native Messaging (`macOS` / `Linux` / `Windows`)**:
  - Connects to the user's running Chrome profile (existing logins, cookies, tabs) with zero per-tab confirmation prompts, automatic Chrome Tab Grouping + auto-ungroup cleanup, MV3 Service Worker sleep/wake state restoration, adaptive byte-safe 64 MB / chunked Native Messaging framing, classic-IIFE idempotent `content-script.js`, and a simplified bilingual (`简体中文` default / `EN` toggle, Dark/Light) Popup, Side Panel, and in-page control capsule.
  - Non-invasive `browserpilot setup` & `browserpilot doctor` auto-syncing `~/.browserpilot/extension` and installing Native Messaging hosts across macOS, Linux, and Windows (`win32` `.cmd` + `HKCU` registry).
- **Playwright-Grade Pure-CDP Browser Control & Chained Locator Engine**:
  - Chained `>>` selector pipeline (`role=`, `label=`, `placeholder=`, `testid=`, `text=`, `xpath=`, `:has-text(...)`, `:visible`, `first`, `last`, `nth=`, `pinned`) piercing Shadow DOM, same-origin `iframe`s, and cross-origin OOPIF frames, backed by canonical cross-realm `computeStableDomSelector()`.
  - 2-frame `requestAnimationFrame` stability checks, Shadow-DOM-aware occlusion detection, sticky-header scroll nudging, background-tab focus emulation (`267x` faster background mouse dispatch), native editor shortcut `commands`, smart inner-container scrolling, dynamic `Fetch` `route()` / `unroute()`, `waitForFileChooser()` custom upload interception, and interactive in-page Human Handoff (`browser_handoff`).
- **52 MCP Tools with JSON-Schema Validation & Stateful JS Sandbox (`browserpilot exec`)**:
  - Unified JSON-Schema validator & safe primitive coercer (`packages/server/src/tools/validate.ts`), bounded long-running Daemon tab/session lifecycle GC, AXTree incremental diff snapshots, Set-of-Mark labeled screenshots, zoom/grid screenshots, PDF export, clipboard, permissions, init scripts, downloads, and smart idle-accelerated MP4/WebM video recording.
- **Multi-Target Live Codegen & Interactive Single-File HTML Trace Viewer**:
  - `browserpilot codegen` / Side Panel **`录制 / Record`** tab compiling live user actions & `Alt+Shift+Click` assertions into **Playwright TS**, **BrowserPilot JS**, **MCP `browser_batch` JSON**, and **Agent Skill Markdown**.
  - `browserpilot trace` / `browser_trace` / `browserpilot exec --trace` generating self-contained XSS-safe HTML Trace Viewer reports with Filmstrip timeline, Before/After/Side-by-Side screenshots + click reticle, Console logs, and Network request/response previews.

## [0.1.0] - 2026-11-23

### Added
- Initialized TypeScript monorepo (`protocol`, `core`, `extension`, `server`), Chrome Native Messaging binary framing, profile-wide destructive CDP command guards, Direct-CDP & MV3 Extension transports, core DevTools inspectors (`ConsoleCollector`, `NetworkInspector`, `StylesInspector`, `JSDebugger`, `LiveEditor`, `ReactInspector`, `PerformanceProfiler`), local authenticated Daemon, CLI, and MCP stdio server.
