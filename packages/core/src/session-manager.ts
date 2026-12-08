import { createRequire } from 'node:module'
import util from 'node:util'
import vm from 'node:vm'
import {
  colorForGroupName,
  DEFAULT_TAB_GROUP_TITLE,
  isRestrictedUrl,
  type SessionInfo,
  type TabGroupColor,
  type TabInfo,
} from '@browserpilot/protocol'
import { formatConsoleLogs, type GetConsoleOptions } from './console-collector.js'
import { Locator } from './locator.js'
import {
  formatNetworkEntries,
  type DynamicRouteHandler,
  type GetNetworkOptions,
  type LiveNetworkResponse,
  type RouteOptions,
  type RouteUrlPattern,
  type WaitForResponseOptions,
} from './network-inspector.js'
import type {
  ClickOptions,
  DragOptions,
  EmulateOptions,
  FillOptions,
  FormFieldInput,
  KeyModifier,
  MouseButton,
  PdfOptions,
  ScrollUntilOptions,
  SwipeOptions,
  WaitForFileChooserOptions,
} from './page-controller.js'
import { createDemoVideo } from './recorder.js'
import { formatStylesAsText } from './styles-inspector.js'
import { BrowserPilotTab } from './tab.js'
import type { CDPTransport } from './transport.js'
import { sleep, waitForFunction, waitForPageLoad, waitForSelector, waitForText, waitForUrl, type WaitSelectorState } from './wait.js'

const requireFromHere = createRequire(import.meta.url)

const BLOCKED_EXTERNAL_BROWSER_LIBS = new Set([
  'playwright',
  '@playwright/test',
  'playwright-core',
  'puppeteer',
  'puppeteer-core',
])

const RESTRICTED_SANDBOX_BLOCKED_MODULES = new Set([
  'child_process',
  'fs',
  'fs/promises',
  'net',
  'tls',
  'dgram',
  'http',
  'https',
  'http2',
  'cluster',
  'worker_threads',
  'vm',
  'os',
  'module',
  'inspector',
  'v8',
  'perf_hooks',
  'dns',
])

/**
 * Execution sandbox mode for `browser_exec`:
 * - `'standard'`: allows Node built-ins via `require` (blocking external browser libs like Playwright/Puppeteer).
 * - `'restricted'`: guardrail mode blocking host I/O/process modules (`fs`, `child_process`, `net`, `http`, etc.)
 *   and disabling dynamic `eval`/`new Function` code generation inside the `node:vm` context.
 *   Note: `node:vm` is an accidental-misuse guardrail for AI-generated scripts, NOT a hardened OS isolation boundary
 *   against actively malicious untrusted code.
 */
export type ExecSandboxMode = 'standard' | 'restricted'

function createSafeSandboxRequire(sandboxMode: ExecSandboxMode): (id: string) => unknown {
  return (id: string) => {
    if (BLOCKED_EXTERNAL_BROWSER_LIBS.has(id)) {
      throw new Error(
        `BrowserPilot exec is 100% pure CDP ("${id}" is not used). Call built-in globals directly: tabs.open(url), tabs.current(), snapshot({ interactiveOnly: true }), click(target), fill(target, val), locator(sel), waitForSelector(sel), waitForText(str), route(pattern, fn).`,
      )
    }
    if (sandboxMode === 'restricted') {
      const normalized = id.startsWith('node:') ? id.slice('node:'.length) : id
      if (RESTRICTED_SANDBOX_BLOCKED_MODULES.has(normalized) || normalized.startsWith('.') || normalized.startsWith('/')) {
        throw new Error(
          `Blocked module "${id}" in restricted exec sandbox mode (BROWSERPILOT_SANDBOX_MODE=restricted). Use built-in BrowserPilot CDP globals instead.`,
        )
      }
    }
    return requireFromHere(id)
  }
}

function createPlaywrightMisuseGuard(globalName: 'page' | 'context' | 'browser' | 'expect'): unknown {
  if (globalName === 'expect') {
    return () => {
      throw new Error(
        'Playwright "expect()" is not used in BrowserPilot exec. Use built-in waits/checks instead: await waitForText("..."), await waitForSelector("#el"), or await (await locator("#el")).innerText().',
      )
    }
  }
  const hints: Record<string, string> = {
    goto: 'await tabs.open(url) (or (await tabs.current()).page.navigate(url))',
    newPage: 'await tabs.open(url)',
    pages: 'await tabs.list()',
    getByRole: 'await locator(\'role=button[name="Save"]\') or await click(\'role=button[name="Save"]\')',
    getByText: 'await locator(\'text="Save"\') or await click(\'text="Save"\')',
    getByLabel: 'await fill(\'label=Email\', value)',
    getByPlaceholder: 'await fill(\'placeholder=Search\', value)',
    getByTestId: 'await click(\'testid=submit\')',
    locator: 'await locator(selector)',
    click: 'await click(target)',
    fill: 'await fill(target, value)',
    waitForSelector: 'await waitForSelector(selector)',
    waitForURL: 'await waitForUrl(pattern)',
    waitForLoadState: 'await waitForPageLoad()',
    screenshot: 'await screenshot({ path })',
    evaluate: 'await evaluate(expression)',
  }
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (typeof prop === 'symbol' || prop === 'then') return undefined
        const suggestion =
          hints[prop] ?? 'built-in BrowserPilot globals (tabs, snapshot, click, fill, locator, waitForSelector, route)'
        throw new Error(
          `Playwright "${globalName}.${prop}()" is not used in BrowserPilot exec (no global "${globalName}" object). Use ${suggestion}.`,
        )
      },
    },
  )
}

export interface SessionExecResult {
  stdout: string
  returnValue?: unknown
  error?: string
  durationMs: number
  uncaughtBrowserErrors: string[]
  tracePath?: string
}

export interface TurnEndCleanupOptions {
  /** Optional session ID to scope cleanup to (omitting cleans up all attached tabs on this manager) */
  sessionId?: string
  /** Detach attached tabs so in-page capsules disappear and BrowserPilot tab groups ungroup cleanly (default: true) */
  detachTabs?: boolean
  /** Close tabs created by the agent during this turn (default: false; never closes pre-existing user tabs) */
  closeOpenedTabs?: boolean
}

export interface TurnEndCleanupResult {
  detachedTabIds: number[]
  closedTabIds: number[]
}

interface InternalSession {
  id: string
  tabGroup: string
  tabGroupColor: TabGroupColor
  state: Record<string, unknown>
  activeTabId?: number
  createdAt: number
  lastUsedAt: number
}

const MAX_NON_DEFAULT_SESSIONS = 50
const SESSION_IDLE_TTL_MS = 24 * 60 * 60 * 1000

/**
 * Multi-session manager + isolated stateful JS execution sandbox.
 * Replaces Playwriter's `session new / exec -s <id> -e ...` with pure-CDP helpers.
 */
export class SessionManager {
  private readonly transport: CDPTransport
  private tabs = new Map<number, BrowserPilotTab>()
  private attachedTabGroups = new Map<number, string | undefined>()
  private openedByAgentTabs = new Map<number, { sessionId?: string; openedAt: number }>()
  private sessions = new Map<string, InternalSession>()
  private nextSessionNum = 1
  private unsubDetach?: () => void

  constructor(transport: CDPTransport) {
    this.transport = transport
    this.unsubDetach = transport.onTabDetached?.((tabId, reason) => {
      const tab = this.tabs.get(tabId)
      this.attachedTabGroups.delete(tabId)
      const permanentlyClosed =
        reason === 'target_closed' || reason === 'target_destroyed' || reason === 'tab_removed'
      if (permanentlyClosed) {
        this.openedByAgentTabs.delete(tabId)
        if (tab) {
          tab.dispose()
          this.tabs.delete(tabId)
        }
        for (const s of this.sessions.values()) {
          if (s.activeTabId === tabId) s.activeTabId = undefined
        }
      } else if (tab) {
        tab.resetAfterDetach()
      }
    })
  }

  getTransport(): CDPTransport {
    return this.transport
  }

  getAttachedTabCount(): number {
    return this.tabs.size
  }

  /** Drop cached observations for one tab without detaching it or resetting sessions. */
  discardTabState(tabId: number): void {
    const tab = this.tabs.get(tabId)
    if (tab) {
      tab.dispose()
      this.tabs.delete(tabId)
    }
    this.attachedTabGroups.delete(tabId)
  }

  async getOrAttachTab(
    tabId: number,
    options?: { tabGroup?: string; tabGroupColor?: TabGroupColor },
  ): Promise<BrowserPilotTab> {
    const existing = this.tabs.get(tabId)
    const currentGroup = this.attachedTabGroups.get(tabId)
    const desiredGroup = options?.tabGroup?.trim() || undefined
    const keepExistingCustomGroup =
      desiredGroup === DEFAULT_TAB_GROUP_TITLE &&
      Boolean(currentGroup && currentGroup !== DEFAULT_TAB_GROUP_TITLE)
    const effectiveGroup = keepExistingCustomGroup ? currentGroup : desiredGroup
    if (
      existing?.isInitialized() &&
      this.attachedTabGroups.has(tabId) &&
      (!effectiveGroup || currentGroup === effectiveGroup)
    ) {
      return existing
    }
    const attachOptions = effectiveGroup
      ? {
          ...options,
          tabGroup: effectiveGroup,
          tabGroupColor: options?.tabGroupColor ?? colorForGroupName(effectiveGroup),
        }
      : options
    await this.transport.attachTab(tabId, attachOptions)
    this.attachedTabGroups.set(tabId, effectiveGroup ?? currentGroup)
    let tab = this.tabs.get(tabId)
    if (!tab) {
      tab = new BrowserPilotTab(this.transport, tabId)
      this.tabs.set(tabId, tab)
    }
    await tab.ensureInitialized()
    return tab
  }

  async listTabs(): Promise<TabInfo[]> {
    return await this.transport.listTabs()
  }

  /**
   * Parallel multi-tab context synthesis: reads title, URL, headings, and compact content
   * (summary, Readability Markdown, or interactive viewport snapshot) across multiple open tabs
   * concurrently in a single call.
   */
  async readTabsContext(options: {
    tabIds?: number[]
    tabGroup?: string
    urlContains?: string
    mode?: 'summary' | 'markdown' | 'snapshot'
    maxTabs?: number
    maxCharsPerTab?: number
    /** Optional caller policy checked before and after extracting each tab. */
    validateTab?: (tab: BrowserPilotTab) => Promise<void>
  } = {}): Promise<{
    tabs: Array<{
      tabId: number
      title: string
      url: string
      active: boolean
      groupTitle?: string
      content: string
      error?: string
    }>
    formatted: string
  }> {
    const mode = options.mode ?? 'summary'
    const maxTabs = Math.max(1, Math.min(20, options.maxTabs ?? 8))
    const maxCharsPerTab = Math.max(300, Math.min(20_000, options.maxCharsPerTab ?? (mode === 'summary' ? 1800 : 3500)))
    const allTabs = await this.listTabs()
    const explicitSet = options.tabIds?.length ? new Set(options.tabIds) : null
    const groupNeedle = options.tabGroup?.trim().toLowerCase()
    const urlNeedle = options.urlContains?.trim().toLowerCase()

    const selected = allTabs
      .filter((t) => {
        if (isRestrictedUrl(t.url)) return false
        if (explicitSet && !explicitSet.has(t.tabId)) return false
        if (groupNeedle && (t.groupTitle || '').toLowerCase() !== groupNeedle) return false
        if (
          urlNeedle &&
          !t.url.toLowerCase().includes(urlNeedle) &&
          !t.title.toLowerCase().includes(urlNeedle)
        ) {
          return false
        }
        return true
      })
      .slice(0, maxTabs)

    type TabContextItem = {
      tabId: number
      title: string
      url: string
      active: boolean
      groupTitle?: string
      content: string
      error?: string
    }

    const results: TabContextItem[] = await Promise.all(
      selected.map(async (info): Promise<TabContextItem> => {
        const wasAttached = Boolean(info.attached) || this.tabs.has(info.tabId)
        try {
          const tab = await this.getOrAttachTab(info.tabId)
          await options.validateTab?.(tab)
          let content = ''
          if (mode === 'markdown') {
            content = await tab.extractor.getPageMarkdown(tab.session, { showDiffSinceLastCall: false })
          } else if (mode === 'snapshot') {
            const snap = await tab.snapshots.capture(tab.session, {
              interactiveOnly: true,
              viewportOnly: true,
              showDiffSinceLastCall: false,
              maxChars: maxCharsPerTab,
            })
            content = snap.text
          } else {
            const summary = await tab.page.evaluate<{
              title: string
              url: string
              headings: string[]
              snippet: string
            }>(`(() => {
              const headings = Array.from(document.querySelectorAll('h1, h2, h3'))
                .map((h) => (h.textContent || '').replace(/\\s+/g, ' ').trim())
                .filter(Boolean)
                .slice(0, 8);
              const main = document.querySelector('main, article, [role="main"]') || document.body;
              const snippet = (main?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, ${maxCharsPerTab});
              return { title: document.title, url: location.href, headings, snippet };
            })()`)
            const parts: string[] = []
            if (summary.headings?.length) parts.push(`Headings: ${summary.headings.join(' | ')}`)
            if (summary.snippet) parts.push(summary.snippet)
            content = parts.join('\n')
          }
          if (content.length > maxCharsPerTab) {
            content = `${content.slice(0, maxCharsPerTab - 1)}…`
          }
          await options.validateTab?.(tab)
          return {
            tabId: info.tabId,
            title: info.title,
            url: info.url,
            active: info.active,
            ...(info.groupTitle ? { groupTitle: info.groupTitle } : {}),
            content,
          }
        } catch (err) {
          return {
            tabId: info.tabId,
            title: info.title,
            url: info.url,
            active: info.active,
            ...(info.groupTitle ? { groupTitle: info.groupTitle } : {}),
            content: '',
            error: err instanceof Error ? err.message : String(err),
          }
        } finally {
          // Do not leave unrelated previously-unattached tabs permanently attached/grouped after read_all
          if (!wasAttached) {
            const tempTab = this.tabs.get(info.tabId)
            if (tempTab) {
              tempTab.dispose()
              this.tabs.delete(info.tabId)
            }
            this.attachedTabGroups.delete(info.tabId)
            await this.transport.detachTab(info.tabId).catch(() => {})
          }
        }
      }),
    )

    const formatted = results
      .map((r) => {
        const hdr = `### Tab [${r.tabId}]${r.active ? ' *' : ''}${r.groupTitle ? ` [${r.groupTitle}]` : ''} ${r.title || '(untitled)'}\nURL: ${r.url}`
        return r.error ? `${hdr}\nError: ${r.error}` : `${hdr}\n${r.content || '(empty page)'}`
      })
      .join('\n\n')

    return { tabs: results, formatted: formatted || '(no matching open tabs)' }
  }

  async openTab(options?: {
    url?: string
    active?: boolean
    tabGroup?: string
    tabGroupColor?: TabGroupColor
    sessionId?: string
  }): Promise<BrowserPilotTab> {
    const info = await this.transport.createTab(options)
    this.openedByAgentTabs.set(info.tabId, {
      sessionId: options?.sessionId,
      openedAt: Date.now(),
    })
    return await this.getOrAttachTab(info.tabId, {
      tabGroup: options?.tabGroup,
      tabGroupColor: options?.tabGroupColor,
    })
  }

  async closeTab(tabId: number): Promise<void> {
    this.openedByAgentTabs.delete(tabId)
    const tab = this.tabs.get(tabId)
    if (tab) {
      tab.dispose()
      this.tabs.delete(tabId)
    }
    this.attachedTabGroups.delete(tabId)
    await this.transport.closeTab(tabId)
    for (const s of this.sessions.values()) {
      if (s.activeTabId === tabId) s.activeTabId = undefined
    }
  }

  /**
   * End-of-turn cleanup hook (invoked by host `Stop` hooks via `browserpilot hook turn-ended`):
   * - Optionally closes tabs explicitly opened by the agent during this turn (never pre-existing user tabs).
   * - Cleanly detaches remaining attached tabs in scope, removing the in-page control capsule,
   *   Chrome's debugger banner, and ungrouping BrowserPilot-managed tab groups.
   */
  async endTurn(options: TurnEndCleanupOptions = {}): Promise<TurnEndCleanupResult> {
    const detachTabs = options.detachTabs !== false
    const closeOpenedTabs = Boolean(options.closeOpenedTabs)
    const targetIds = new Set<number>()

    if (options.sessionId) {
      const sess = this.sessions.get(options.sessionId)
      if (sess?.activeTabId !== undefined && (this.tabs.has(sess.activeTabId) || this.attachedTabGroups.has(sess.activeTabId))) {
        targetIds.add(sess.activeTabId)
      }
      for (const [tabId, meta] of this.openedByAgentTabs) {
        if (meta.sessionId === options.sessionId) targetIds.add(tabId)
      }
    } else {
      for (const tabId of this.tabs.keys()) targetIds.add(tabId)
      for (const tabId of this.attachedTabGroups.keys()) targetIds.add(tabId)
      for (const tabId of this.openedByAgentTabs.keys()) targetIds.add(tabId)
    }

    const closedTabIds: number[] = []
    const detachedTabIds: number[] = []

    if (closeOpenedTabs) {
      for (const tabId of Array.from(targetIds)) {
        if (!this.openedByAgentTabs.has(tabId)) continue
        try {
          await this.closeTab(tabId)
          closedTabIds.push(tabId)
        } catch {
          this.openedByAgentTabs.delete(tabId)
          const tab = this.tabs.get(tabId)
          if (tab) {
            tab.dispose()
            this.tabs.delete(tabId)
          }
          this.attachedTabGroups.delete(tabId)
        }
        targetIds.delete(tabId)
      }
    }

    if (detachTabs) {
      for (const tabId of targetIds) {
        const wasTracked = this.tabs.has(tabId) || this.attachedTabGroups.has(tabId)
        const tab = this.tabs.get(tabId)
        if (tab) {
          tab.dispose()
          this.tabs.delete(tabId)
        }
        this.attachedTabGroups.delete(tabId)
        this.openedByAgentTabs.delete(tabId)
        if (!wasTracked) continue
        await this.transport.detachTab(tabId).catch(() => {})
        detachedTabIds.push(tabId)
      }
    }

    return { detachedTabIds, closedTabIds }
  }

  /**
   * Resolves the target tab automatically (zero-click!):
   * explicit tabId -> session's activeTabId -> active Chrome tab -> first non-restricted tab -> create new tab.
   */
  async resolveActiveTab(options?: {
    tabId?: number
    sessionId?: string
    tabGroup?: string
    tabGroupColor?: TabGroupColor
    createIfNone?: boolean
  }): Promise<BrowserPilotTab> {
    const explicitGroup = options?.tabGroup?.trim() || undefined
    if (options?.sessionId && explicitGroup && explicitGroup !== DEFAULT_TAB_GROUP_TITLE) {
      this.updateSession(options.sessionId, {
        tabGroup: explicitGroup,
        tabGroupColor: options?.tabGroupColor,
      })
    }
    const session = options?.sessionId ? this.sessions.get(options.sessionId) : undefined
    const groupOpts = explicitGroup
      ? {
          tabGroup: explicitGroup,
          tabGroupColor: options?.tabGroupColor ?? colorForGroupName(explicitGroup),
        }
      : session
        ? { tabGroup: session.tabGroup, tabGroupColor: session.tabGroupColor }
        : undefined

    if (options?.tabId !== undefined) {
      const tab = await this.getOrAttachTab(options.tabId, groupOpts)
      if (session) session.activeTabId = tab.tabId
      return tab
    }

    if (session?.activeTabId !== undefined) {
      const liveTab = this.tabs.get(session.activeTabId)
      if (liveTab?.isInitialized() && this.attachedTabGroups.has(session.activeTabId)) {
        return await this.getOrAttachTab(session.activeTabId, groupOpts)
      }
      const existingList = await this.listTabs()
      if (existingList.some((t) => t.tabId === session.activeTabId)) {
        return await this.getOrAttachTab(session.activeTabId, groupOpts)
      }
      session.activeTabId = undefined
    }

    const allTabs = await this.listTabs()
    const attachable = allTabs.filter((t) => !isRestrictedUrl(t.url))
    const candidate =
      attachable.find((t) => t.active && /^https?:\/\//i.test(t.url)) ??
      attachable.find((t) => t.active) ??
      attachable.find((t) => /^https?:\/\//i.test(t.url)) ??
      attachable[0]
    if (candidate) {
      const tab = await this.getOrAttachTab(candidate.tabId, groupOpts)
      if (session) session.activeTabId = tab.tabId
      return tab
    }

    if (options?.createIfNone !== false) {
      const created = await this.openTab({ url: 'about:blank', ...groupOpts, sessionId: options?.sessionId })
      if (session) session.activeTabId = created.tabId
      return created
    }

    throw new Error('No accessible browser tabs available')
  }

  private pruneStaleSessions(now = Date.now(), preserveId?: string): void {
    for (const [sid, s] of this.sessions) {
      if (sid === 'default' || sid === preserveId) continue
      if (now - s.lastUsedAt > SESSION_IDLE_TTL_MS) {
        this.sessions.delete(sid)
      }
    }
    if (this.sessions.size <= MAX_NON_DEFAULT_SESSIONS) return
    const candidates = Array.from(this.sessions.values())
      .filter((s) => s.id !== 'default' && s.id !== preserveId)
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt)
    while (this.sessions.size > MAX_NON_DEFAULT_SESSIONS && candidates.length > 0) {
      const oldest = candidates.shift()!
      this.sessions.delete(oldest.id)
    }
  }

  createSession(options?: { id?: string; tabGroup?: string; tabGroupColor?: TabGroupColor }): SessionInfo {
    const id = options?.id ?? String(this.nextSessionNum++)
    const tabGroup = options?.tabGroup?.trim() || DEFAULT_TAB_GROUP_TITLE
    const tabGroupColor = options?.tabGroupColor ?? colorForGroupName(tabGroup)
    const now = Date.now()
    const sess: InternalSession = {
      id,
      tabGroup,
      tabGroupColor,
      state: {},
      createdAt: now,
      lastUsedAt: now,
    }
    this.sessions.set(id, sess)
    this.pruneStaleSessions(now, id)
    return this.toSessionInfo(sess)
  }

  getOrCreateSession(id: string): InternalSession {
    let sess = this.sessions.get(id)
    if (!sess) {
      this.createSession({ id })
      sess = this.sessions.get(id)!
    }
    const now = Date.now()
    sess.lastUsedAt = now
    this.pruneStaleSessions(now, id)
    return sess
  }

  listSessions(): SessionInfo[] {
    return Array.from(this.sessions.values()).map((s) => this.toSessionInfo(s))
  }

  resetSession(id: string): SessionInfo {
    const prev = this.sessions.get(id)
    const sess: InternalSession = {
      id,
      tabGroup: prev?.tabGroup ?? DEFAULT_TAB_GROUP_TITLE,
      tabGroupColor: prev?.tabGroupColor ?? 'green',
      state: {},
      activeTabId: undefined,
      createdAt: prev?.createdAt ?? Date.now(),
      lastUsedAt: Date.now(),
    }
    this.sessions.set(id, sess)
    return this.toSessionInfo(sess)
  }

  deleteSession(id: string): boolean {
    return this.sessions.delete(id)
  }

  updateSession(id: string, options: { tabGroup?: string; tabGroupColor?: TabGroupColor }): SessionInfo {
    const sess = this.getOrCreateSession(id)
    if (options.tabGroup !== undefined && options.tabGroup.trim()) {
      sess.tabGroup = options.tabGroup.trim()
      if (!options.tabGroupColor) sess.tabGroupColor = colorForGroupName(sess.tabGroup)
    }
    if (options.tabGroupColor !== undefined) {
      sess.tabGroupColor = options.tabGroupColor
    }
    sess.lastUsedAt = Date.now()
    return this.toSessionInfo(sess)
  }

  /**
   * Waits for a newly created tab/popup (e.g. triggered by target="_blank" or window.open),
   * attaches to it, and returns the live BrowserPilotTab handle.
   */
  async waitForPopup(options: {
    action?: () => Promise<unknown>
    timeoutMs?: number
    sessionId?: string
  } = {}): Promise<BrowserPilotTab> {
    const timeoutMs = options.timeoutMs ?? 15_000
    const beforeIds = new Set((await this.listTabs()).map((t) => t.tabId))
    if (options.action) {
      await options.action()
    }
    const deadline = Date.now() + timeoutMs
    while (Date.now() <= deadline) {
      const current = await this.listTabs()
      const created = current.find((t) => !beforeIds.has(t.tabId) && !isRestrictedUrl(t.url))
      if (created) {
        const sess = options.sessionId ? this.getOrCreateSession(options.sessionId) : undefined
        const tab = await this.getOrAttachTab(
          created.tabId,
          sess ? { tabGroup: sess.tabGroup, tabGroupColor: sess.tabGroupColor } : undefined,
        )
        if (sess) sess.activeTabId = tab.tabId
        return tab
      }
      await sleep(100)
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for new popup tab`)
  }

  private toSessionInfo(s: InternalSession): SessionInfo {
    return {
      id: s.id,
      tabGroup: s.tabGroup,
      tabGroupColor: s.tabGroupColor,
      stateKeys: Object.keys(s.state),
      activeTabId: s.activeTabId,
      createdAt: s.createdAt,
      lastUsedAt: s.lastUsedAt,
    }
  }

  /**
   * Runs user/agent JavaScript in an isolated stateful session sandbox with full
   * pure-CDP automation and DevTools debugging helpers.
   */
  async exec(
    sessionId: string,
    code: string,
    options: {
      timeoutMs?: number
      tabId?: number
      tabGroup?: string
      tabGroupColor?: TabGroupColor
      tracePath?: string
      sandboxMode?: ExecSandboxMode
    } = {},
  ): Promise<SessionExecResult> {
    const start = Date.now()
    const timeoutMs = options.timeoutMs ?? 30_000
    const sandboxMode: ExecSandboxMode =
      options.sandboxMode ?? (process.env.BROWSERPILOT_SANDBOX_MODE === 'restricted' ? 'restricted' : 'standard')
    const sess = this.getOrCreateSession(sessionId)
    if (options.tabGroup?.trim() && options.tabGroup.trim() !== DEFAULT_TAB_GROUP_TITLE) {
      this.updateSession(sessionId, {
        tabGroup: options.tabGroup,
        tabGroupColor: options.tabGroupColor,
      })
    }

    const logs: string[] = []
    const captureLog = (...args: unknown[]) => {
      logs.push(args.map((a) => (typeof a === 'string' ? a : util.inspect(a, { depth: 4, maxArrayLength: 50 }))).join(' '))
    }

    let autoTracedTab: BrowserPilotTab | null = null
    const maybeAttachTrace = async (t: BrowserPilotTab): Promise<BrowserPilotTab> => {
      if (options.tracePath && !autoTracedTab && !t.trace.isActive()) {
        autoTracedTab = t
        await t.trace.start({ title: `exec (${sessionId})` }).catch(() => {})
      }
      return t
    }

    const getTab = async (tabOrId?: BrowserPilotTab | number): Promise<BrowserPilotTab> => {
      if (tabOrId instanceof BrowserPilotTab) return await maybeAttachTrace(tabOrId)
      if (typeof tabOrId === 'number') {
        return await maybeAttachTrace(await this.resolveActiveTab({ tabId: tabOrId, sessionId }))
      }
      return await maybeAttachTrace(await this.resolveActiveTab({ tabId: options.tabId, sessionId }))
    }

    // Track initial error cursor on current tab (if any)
    const trackedTab = sess.activeTabId !== undefined ? this.tabs.get(sess.activeTabId) : undefined
    if (trackedTab && options.tracePath) {
      await maybeAttachTrace(trackedTab)
    }
    const beforeErrorId = trackedTab?.console.getLatestId() ?? 0

    const helpers = {
      state: sess.state,
      console: {
        log: captureLog,
        info: captureLog,
        warn: (...a: unknown[]) => captureLog('[warn]', ...a),
        error: (...a: unknown[]) => captureLog('[error]', ...a),
      },
      require: createSafeSandboxRequire(sandboxMode),
      setTimeout,
      clearTimeout,
      URL,
      Buffer,
      fetch,
      sleep,

      // Actionable guidance traps if an LLM accidentally writes Playwright globals (`page.goto`, `context.newPage`, `expect`)
      page: createPlaywrightMisuseGuard('page'),
      context: createPlaywrightMisuseGuard('context'),
      browser: createPlaywrightMisuseGuard('browser'),
      expect: createPlaywrightMisuseGuard('expect'),

      // Tab lifecycle helpers
      tabs: {
        list: () => this.listTabs(),
        open: async (url?: string) => {
          const t = await this.openTab({
            url: url ?? 'about:blank',
            tabGroup: sess.tabGroup,
            tabGroupColor: sess.tabGroupColor,
            sessionId,
          })
          sess.activeTabId = t.tabId
          return await maybeAttachTrace(t)
        },
        use: async (tabIdOrUrl: number | string) => {
          if (typeof tabIdOrUrl === 'number') {
            const t = await this.resolveActiveTab({ tabId: tabIdOrUrl, sessionId })
            sess.activeTabId = t.tabId
            return await maybeAttachTrace(t)
          }
          const all = await this.listTabs()
          const match = [...all].reverse().find((t) => t.url.includes(tabIdOrUrl) || t.title.includes(tabIdOrUrl))
          if (!match) throw new Error(`No tab matching "${tabIdOrUrl}"`)
          const t = await this.resolveActiveTab({ tabId: match.tabId, sessionId })
          sess.activeTabId = t.tabId
          return await maybeAttachTrace(t)
        },
        current: () => getTab(),
        close: (tabId?: number) => this.closeTab(tabId ?? sess.activeTabId ?? -1),
        readAll: (opts?: {
          tabIds?: number[]
          tabGroup?: string
          urlContains?: string
          mode?: 'summary' | 'markdown' | 'snapshot'
          maxTabs?: number
          maxCharsPerTab?: number
        }) => this.readTabsContext(opts),
        group: (opts: { tabIds: number[]; title?: string; color?: TabGroupColor; collapsed?: boolean }) => {
          if (!this.transport.groupTabs) throw new Error('Tab grouping requires the Chrome extension transport')
          return this.transport.groupTabs(opts)
        },
        ungroup: (tabIds: number[]) => {
          if (!this.transport.ungroupTabs) throw new Error('Tab ungrouping requires the Chrome extension transport')
          return this.transport.ungroupTabs(tabIds)
        },
        organize: (opts?: { tabIds?: number[]; strategy?: 'domain' | 'topic'; minGroupSize?: number; collapseOthers?: boolean }) => {
          if (!this.transport.organizeTabs) throw new Error('Tab organization requires the Chrome extension transport')
          return this.transport.organizeTabs(opts)
        },
      },

      // High-level helpers mirroring & expanding Playwriter's sandbox API
      locator: async (selector: string, opts?: { tab?: BrowserPilotTab }): Promise<Locator> => {
        const t = await getTab(opts?.tab)
        return t.locator(selector)
      },
      frameLocator: async (iframeSelector: string, opts?: { tab?: BrowserPilotTab }): Promise<Locator> => {
        const t = await getTab(opts?.tab)
        return t.frameLocator(iframeSelector)
      },
      snapshot: async (opts?: {
        tab?: BrowserPilotTab
        search?: string | RegExp
        showDiffSinceLastCall?: boolean
        interactiveOnly?: boolean
        viewportOnly?: boolean
        maxChars?: number
        scope?: string
        frame?: string
      }) => {
        const t = await getTab(opts?.tab)
        return (await t.snapshots.capture(t.session, opts)).text
      },
      find: async (query: string, opts?: { tab?: BrowserPilotTab; limit?: number; viewportOnly?: boolean; includeIframes?: boolean }) => {
        const t = await getTab(opts?.tab)
        return await t.page.find(query, opts)
      },
      gif: {
        start: async (opts?: { tab?: BrowserPilotTab; clearExisting?: boolean; maxFrames?: number; captureInitial?: boolean }) =>
          (await getTab(opts?.tab)).gif.start(opts),
        frame: async (label?: string, opts?: { tab?: BrowserPilotTab; point?: { x: number; y: number } }) =>
          (await getTab(opts?.tab)).gif.captureFrame(label, opts?.point),
        stop: async (tab?: BrowserPilotTab) => (await getTab(tab)).gif.stop(),
        clear: async (tab?: BrowserPilotTab) => (await getTab(tab)).gif.clear(),
        export: async (opts?: {
          tab?: BrowserPilotTab
          outputPath?: string
          width?: number
          delayMs?: number
          showClickIndicators?: boolean
          showActionLabels?: boolean
          showProgressBar?: boolean
          loop?: number
        }) => (await getTab(opts?.tab)).gif.export(opts),
      },
      listFrames: async (opts?: { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        return await t.page.listFrames()
      },
      click: async (target: string | { x: number; y: number }, opts?: ClickOptions & { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        await t.page.click(target, opts)
      },
      dblclick: async (target: string | { x: number; y: number }, opts?: { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        await t.page.dblclick(target)
      },
      rightClick: async (target: string | { x: number; y: number }, opts?: { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        await t.page.rightClick(target)
      },
      hover: async (target: string | { x: number; y: number }, opts?: { tab?: BrowserPilotTab; timeoutMs?: number }) => {
        const t = await getTab(opts?.tab)
        await t.page.hover(target, opts?.timeoutMs)
      },
      fill: async (target: string, value: string, opts?: FillOptions & { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        await t.page.fill(target, value, opts)
      },
      type: async (target: string | null, text: string, opts?: { tab?: BrowserPilotTab; delayMs?: number }) => {
        const t = await getTab(opts?.tab)
        await t.page.type(target, text, opts)
      },
      pressKey: async (combo: string, opts?: { tab?: BrowserPilotTab; modifiers?: KeyModifier[]; action?: 'press' | 'down' | 'up'; repeat?: number }) => {
        const t = await getTab(opts?.tab)
        await t.page.pressKey(combo, opts)
      },
      check: async (target: string, opts?: { tab?: BrowserPilotTab; timeoutMs?: number; force?: boolean }) => {
        const t = await getTab(opts?.tab)
        return await t.page.check(target, opts)
      },
      uncheck: async (target: string, opts?: { tab?: BrowserPilotTab; timeoutMs?: number; force?: boolean }) => {
        const t = await getTab(opts?.tab)
        return await t.page.uncheck(target, opts)
      },
      selectOption: async (target: string, values: string | string[], opts?: { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        return await t.page.selectOption(target, values)
      },
      uploadFiles: async (target: string, filePaths: string[], opts?: { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        await t.page.uploadFiles(target, filePaths)
      },
      waitForFileChooser: async (opts?: WaitForFileChooserOptions & { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        return await t.page.waitForFileChooser(opts)
      },
      scroll: async (opts: { tab?: BrowserPilotTab; target?: string; deltaX?: number; deltaY?: number; direction?: 'up' | 'down' | 'left' | 'right'; amount?: number } = {}) => {
        const t = await getTab(opts.tab)
        return await t.page.scroll(opts)
      },
      scrollUntil: async (target: string, opts?: ScrollUntilOptions & { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        return await t.page.scrollUntil(target, opts)
      },
      drag: async (from: string | { x: number; y: number }, to: string | { x: number; y: number }, opts?: DragOptions & { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        await t.page.drag(from, to, opts)
      },
      tap: async (target: string | { x: number; y: number }, opts?: { tab?: BrowserPilotTab; timeoutMs?: number }) => {
        const t = await getTab(opts?.tab)
        await t.page.tap(target, opts?.timeoutMs)
      },
      swipe: async (from: string | { x: number; y: number }, to: string | { x: number; y: number }, opts?: SwipeOptions & { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        await t.page.swipe(from, to, opts)
      },
      touch: {
        tap: async (target: string | { x: number; y: number }, opts?: { tab?: BrowserPilotTab; timeoutMs?: number }) =>
          (await getTab(opts?.tab)).page.tap(target, opts?.timeoutMs),
        swipe: async (from: string | { x: number; y: number }, to: string | { x: number; y: number }, opts?: SwipeOptions & { tab?: BrowserPilotTab }) =>
          (await getTab(opts?.tab)).page.swipe(from, to, opts),
      },
      mouseStroke: async (points: Array<{ x: number; y: number }>, opts?: { tab?: BrowserPilotTab; button?: MouseButton; stepsPerSegment?: number; delayMs?: number }) => {
        const t = await getTab(opts?.tab)
        await t.page.mouseStroke(points, opts)
      },
      mouse: {
        move: async (x: number, y: number, opts?: { steps?: number; tab?: BrowserPilotTab }) =>
          (await getTab(opts?.tab)).page.mouseMove(x, y, opts),
        down: async (x?: number, y?: number, opts?: { button?: MouseButton; clickCount?: number; tab?: BrowserPilotTab }) => {
          const t = await getTab(opts?.tab)
          const pos = x !== undefined && y !== undefined ? { x, y } : { x: 0, y: 0 }
          await t.page.mouseDown(pos.x, pos.y, opts)
        },
        up: async (x?: number, y?: number, opts?: { button?: MouseButton; clickCount?: number; tab?: BrowserPilotTab }) => {
          const t = await getTab(opts?.tab)
          const pos = x !== undefined && y !== undefined ? { x, y } : { x: 0, y: 0 }
          await t.page.mouseUp(pos.x, pos.y, opts)
        },
        click: async (x: number, y: number, opts?: { button?: MouseButton; clickCount?: number; tab?: BrowserPilotTab }) =>
          (await getTab(opts?.tab)).page.mouseClick(x, y, opts),
        wheel: async (deltaX: number, deltaY: number, opts?: { x?: number; y?: number; tab?: BrowserPilotTab }) =>
          (await getTab(opts?.tab)).page.wheel(deltaX, deltaY, opts?.x !== undefined && opts?.y !== undefined ? { x: opts.x, y: opts.y } : undefined),
        stroke: async (points: Array<{ x: number; y: number }>, opts?: { button?: MouseButton; stepsPerSegment?: number; delayMs?: number; tab?: BrowserPilotTab }) =>
          (await getTab(opts?.tab)).page.mouseStroke(points, opts),
      },
      keyboard: {
        press: async (key: string, opts?: { modifiers?: KeyModifier[]; repeat?: number; tab?: BrowserPilotTab }) =>
          (await getTab(opts?.tab)).page.pressKey(key, { ...opts, action: 'press' }),
        down: async (key: string, opts?: { modifiers?: KeyModifier[]; tab?: BrowserPilotTab }) =>
          (await getTab(opts?.tab)).page.pressKey(key, { ...opts, action: 'down' }),
        up: async (key: string, opts?: { modifiers?: KeyModifier[]; tab?: BrowserPilotTab }) =>
          (await getTab(opts?.tab)).page.pressKey(key, { ...opts, action: 'up' }),
        type: async (text: string, opts?: { delayMs?: number; tab?: BrowserPilotTab }) =>
          (await getTab(opts?.tab)).page.type(null, text, opts),
      },
      evaluate: async <T = unknown>(
        expression: string | ((...args: any[]) => unknown),
        argOrOpts?: unknown,
        maybeOpts?: { tab?: BrowserPilotTab | number; frame?: string },
      ) => {
        const isEvalOpts = (
          val: unknown,
          fnArity: number,
        ): val is { tab?: BrowserPilotTab | number; frame?: string } => {
          if (!val || typeof val !== 'object' || Array.isArray(val)) return false
          // Objects created inside vm.runInContext come from the sandbox realm,
          // so their prototype is the VM's Object.prototype (whose own prototype is null).
          const proto = Object.getPrototypeOf(val)
          if (proto !== null && Object.getPrototypeOf(proto) !== null) return false
          if (Object.prototype.toString.call(val) !== '[object Object]') return false
          const keys = Object.keys(val)
          if (keys.length === 0) return fnArity === 0
          if (!keys.every((k) => k === 'tab' || k === 'frame')) return false
          const rec = val as Record<string, unknown>
          if ('tab' in rec && !(rec.tab instanceof BrowserPilotTab || typeof rec.tab === 'number' || rec.tab === undefined)) {
            return false
          }
          if ('frame' in rec && typeof rec.frame !== 'string' && rec.frame !== undefined) {
            return false
          }
          if (fnArity > 0 && !(rec.tab instanceof BrowserPilotTab)) return false
          return true
        }

        let args: unknown[] | undefined
        let opts: { tab?: BrowserPilotTab | number; frame?: string } | undefined
        if (typeof expression === 'function') {
          if (maybeOpts !== undefined) {
            args = [argOrOpts]
            opts = maybeOpts
          } else if (isEvalOpts(argOrOpts, expression.length)) {
            opts = argOrOpts
          } else if (argOrOpts !== undefined) {
            args = [argOrOpts]
          }
        } else {
          opts = argOrOpts as { tab?: BrowserPilotTab | number; frame?: string } | undefined
        }
        const t = await getTab(opts?.tab)
        return await t.page.evaluate<T>(expression, { frame: opts?.frame, args })
      },
      getLocatorString: async (target: string, opts?: { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        return await t.page.getLocatorString(target)
      },
      screenshot: async (opts?: {
        tab?: BrowserPilotTab
        path?: string
        fullPage?: boolean
        maxDimension?: number
        grid?: boolean
        gridStep?: number
        zoom?: { x: number; y: number; width: number; height: number; scale?: number }
      }) => {
        const t = await getTab(opts?.tab)
        return await t.page.screenshot(opts)
      },
      pdf: async (opts?: PdfOptions & { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        return await t.page.printToPDF(opts)
      },
      handoff: async (message: string, opts?: { tab?: BrowserPilotTab; timeoutMs?: number }) => {
        const t = await getTab(opts?.tab)
        return await t.page.requestHumanHandoff(message, { timeoutMs: opts?.timeoutMs })
      },
      fillForm: async (fields: FormFieldInput[], opts?: { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        return await t.page.fillForm(fields)
      },
      clipboard: {
        read: async (tab?: BrowserPilotTab) => (await getTab(tab)).page.readClipboard(),
        write: async (text: string, html?: string, tab?: BrowserPilotTab) => (await getTab(tab)).page.writeClipboard(text, html),
      },
      addInitScript: async (script: string, opts?: { tab?: BrowserPilotTab; runNow?: boolean }) => {
        const t = await getTab(opts?.tab)
        return await t.page.addInitScript(script, { runNow: opts?.runNow })
      },
      removeInitScript: async (id: string, opts?: { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        return await t.page.removeInitScript(id)
      },
      grantPermissions: async (permissions: string[], opts?: { tab?: BrowserPilotTab; origin?: string }) => {
        const t = await getTab(opts?.tab)
        await t.page.grantPermissions(permissions, opts?.origin)
      },
      emulate: async (opts: EmulateOptions & { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts.tab)
        await t.page.emulate(opts)
      },
      screenshotWithLabels: async (opts?: { tab?: BrowserPilotTab; path?: string; maxLabels?: number }) => {
        const t = await getTab(opts?.tab)
        return await t.captureLabeledScreenshot(opts)
      },
      cleanHTML: async (opts?: { tab?: BrowserPilotTab; selector?: string; search?: string | RegExp; showDiffSinceLastCall?: boolean; includeStyles?: boolean }) => {
        const t = await getTab(opts?.tab)
        return await t.extractor.getCleanHTML(t.session, opts)
      },
      markdown: async (opts?: { tab?: BrowserPilotTab; search?: string | RegExp; showDiffSinceLastCall?: boolean }) => {
        const t = await getTab(opts?.tab)
        return await t.extractor.getPageMarkdown(t.session, opts)
      },
      inspect: async (target: string, opts?: { tab?: BrowserPilotTab; properties?: string[] }) => {
        const t = await getTab(opts?.tab)
        return (await t.extractor.inspectElement(t.session, t.snapshots, target, opts?.properties)).formatted
      },
      getLatestLogs: async (opts?: GetConsoleOptions & { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        return formatConsoleLogs(t.console.getLogs(opts))
      },
      getNetwork: async (opts?: GetNetworkOptions & { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        return formatNetworkEntries(t.network.getRequests(opts))
      },
      onRequest: async (cb: (req: unknown) => void, opts?: { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        return t.network.onRequest(cb)
      },
      onResponse: async (cb: (res: LiveNetworkResponse) => void, opts?: { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        return t.network.onResponse(cb)
      },
      route: async (
        pattern: RouteUrlPattern,
        handler: DynamicRouteHandler,
        opts?: RouteOptions & { tab?: BrowserPilotTab },
      ) => {
        const t = await getTab(opts?.tab)
        return await t.network.route(pattern, handler, opts)
      },
      unroute: async (patternOrId?: RouteUrlPattern, opts?: { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        return await t.network.unroute(patternOrId)
      },
      getStyles: async (target: string, opts?: { tab?: BrowserPilotTab; includeInherited?: boolean; computedProperties?: string[] }) => {
        const t = await getTab(opts?.tab)
        const styles = await t.styles.getStyles(target, t.snapshots, opts)
        return formatStylesAsText(styles)
      },
      getReactInfo: async (target: string, opts?: { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts?.tab)
        return await t.getReactInfo(target)
      },
      waitForPageLoad: async (opts?: { tab?: BrowserPilotTab; timeoutMs?: number }) => {
        const t = await getTab(opts?.tab)
        return await waitForPageLoad(t.session, opts)
      },
      waitForSelector: async (selector: string, opts?: { tab?: BrowserPilotTab; state?: WaitSelectorState; visible?: boolean; timeoutMs?: number; frame?: string }) => {
        const t = await getTab(opts?.tab)
        return await waitForSelector(t.session, selector, opts)
      },
      waitForText: async (text: string | RegExp, opts?: { tab?: BrowserPilotTab; timeoutMs?: number; frame?: string; gone?: boolean }) => {
        const t = await getTab(opts?.tab)
        return await waitForText(t.session, text, opts)
      },
      waitForUrl: async (pattern: string | RegExp, opts?: { tab?: BrowserPilotTab; timeoutMs?: number }) => {
        const t = await getTab(opts?.tab)
        return await waitForUrl(t.session, pattern, opts)
      },
      waitForResponse: async (opts: WaitForResponseOptions & { tab?: BrowserPilotTab }) => {
        const t = await getTab(opts.tab)
        return await t.network.waitForResponse(opts)
      },
      waitForFunction: async <T = unknown>(expression: string, opts?: { tab?: BrowserPilotTab; timeoutMs?: number; frame?: string }) => {
        const t = await getTab(opts?.tab)
        return await waitForFunction<T>(t.session, expression, opts)
      },
      waitForPopup: async (opts?: { action?: () => Promise<unknown>; timeoutMs?: number }) => {
        return await this.waitForPopup({ ...opts, sessionId })
      },
      cdp: async (method: string, params?: Record<string, unknown>, tab?: BrowserPilotTab) => {
        const t = await getTab(tab)
        return await t.session.send(method, params)
      },
      getDebugger: async (tab?: BrowserPilotTab) => (await getTab(tab)).debugger,
      getLiveEditor: async (tab?: BrowserPilotTab) => (await getTab(tab)).editor,
      getRecorder: async (tab?: BrowserPilotTab) => (await getTab(tab)).recorder,
      getPerformance: async (tab?: BrowserPilotTab) => (await getTab(tab)).performance,
      downloads: {
        configure: async (downloadDir?: string, tab?: BrowserPilotTab) => (await getTab(tab)).downloads.configure(downloadDir),
        list: async (tab?: BrowserPilotTab) => (await getTab(tab)).downloads.list(),
        waitFor: async (opts?: { timeoutMs?: number; filenamePattern?: string | RegExp; tab?: BrowserPilotTab }) =>
          (await getTab(opts?.tab)).downloads.waitForDownload(opts),
      },
      actionRecorder: {
        start: async (opts?: { maskPasswords?: boolean; tab?: BrowserPilotTab }) =>
          (await getTab(opts?.tab)).actionRecorder.start(opts),
        stop: async (tab?: BrowserPilotTab) => (await getTab(tab)).actionRecorder.stop(),
        steps: async (tab?: BrowserPilotTab) => (await getTab(tab)).actionRecorder.getSteps(),
        setAssertMode: async (enabled: boolean, tab?: BrowserPilotTab) =>
          (await getTab(tab)).actionRecorder.setAssertMode(enabled),
      },
      trace: {
        start: async (opts?: { title?: string; screenshots?: boolean; snapshots?: boolean; networkBodies?: boolean; tab?: BrowserPilotTab }) =>
          (await getTab(opts?.tab)).trace.start(opts),
        stop: async (opts?: { path?: string; format?: 'html' | 'json'; tab?: BrowserPilotTab }) =>
          (await getTab(opts?.tab)).trace.stop(opts),
        status: async (tab?: BrowserPilotTab) => (await getTab(tab)).trace.getStatus(),
      },
      createDemoVideo,
    }

    const context = vm.createContext(
      helpers,
      sandboxMode === 'restricted'
        ? { codeGeneration: { strings: false, wasm: false } }
        : undefined,
    )
    const wrapped = `(async () => {\n${code}\n})()`

    let savedTracePath: string | undefined
    const finalizeAutoTrace = async () => {
      const targetTab: BrowserPilotTab | null = autoTracedTab
      if (options.tracePath && targetTab && targetTab.trace.isActive()) {
        const stopped = await targetTab.trace.stop({ path: options.tracePath }).catch(() => null)
        savedTracePath = stopped?.summary.path
      }
    }

    try {
      const script = new vm.Script(wrapped, { filename: `browserpilot-session-${sessionId}.js` })
      const promise = script.runInContext(context, { timeout: timeoutMs }) as Promise<unknown>
      const returnValue = await Promise.race([
        promise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error(`Execution timed out after ${timeoutMs}ms`)), timeoutMs),
        ),
      ])

      await finalizeAutoTrace()

      const activeTabAfter = sess.activeTabId !== undefined ? this.tabs.get(sess.activeTabId) : trackedTab
      const uncaughtBrowserErrors = activeTabAfter
        ? activeTabAfter.console.getErrorsSince(activeTabAfter === trackedTab ? beforeErrorId : 0).map((e) => e.text)
        : []

      return {
        stdout: logs.join('\n'),
        returnValue,
        durationMs: Date.now() - start,
        uncaughtBrowserErrors,
        ...(savedTracePath ? { tracePath: savedTracePath } : {}),
      }
    } catch (err) {
      await finalizeAutoTrace()
      return {
        stdout: logs.join('\n'),
        error: err instanceof Error ? err.stack || err.message : String(err),
        durationMs: Date.now() - start,
        uncaughtBrowserErrors: [],
        ...(savedTracePath ? { tracePath: savedTracePath } : {}),
      }
    }
  }

  dispose(): void {
    this.unsubDetach?.()
    for (const tab of this.tabs.values()) tab.dispose()
    this.tabs.clear()
    this.attachedTabGroups.clear()
    this.openedByAgentTabs.clear()
    this.sessions.clear()
  }
}
