import {
  colorForGroupName,
  DEFAULT_TAB_GROUP_TITLE,
  isRestrictedUrl,
  tabControlStatus,
  type SessionInfo,
  type TabGroupColor,
  type TabInfo,
} from '@browserpilot/protocol'
import {
  executeInSessionSandbox,
  type SessionExecOptions,
  type SessionExecResult,
} from './session-sandbox.js'
import { BrowserPilotTab } from './tab.js'
import type { AttachTabOptions, CDPTransport, CreateTabOptions } from './transport.js'
import { assertNoPendingUserInput, isUserInputPending } from './user-input.js'
import { sleep } from './wait.js'

export type { ExecSandboxMode, SessionExecOptions, SessionExecResult } from './session-sandbox.js'

export interface TurnEndCleanupOptions {
  /** Optional session ID to scope cleanup to (omitting cleans up all attached tabs on this manager) */
  sessionId?: string
  /** Detach to remove the controls and return temporarily grouped tabs (default: true). */
  detachTabs?: boolean
  /** Close tabs created by the agent during this turn (default: false; never closes pre-existing user tabs) */
  closeOpenedTabs?: boolean
}

export interface TurnEndCleanupResult {
  detachedTabIds: number[]
  closedTabIds: number[]
}

interface InternalSession {
  identity: symbol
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

function unambiguousTab(tabs: TabInfo[]) {
  // Several Chrome windows can each have an active tab. Direct CDP cannot
  // infer focus from the order of target discovery either.
  const active = tabs.filter(tab => tab.active)
  const selected = active.length === 1 ? active[0] : tabs.length === 1 ? tabs[0] : undefined
  if (!selected || isRestrictedUrl(selected.url)) {
    throw new Error('Cannot confirm the active tab. List browserpilot tabs and specify --tab <id> (MCP tabId).')
  }
  return selected
}

/**
 * Multi-session manager + isolated stateful JS execution sandbox.
 * Replaces Playwriter's `session new / exec -s <id> -e ...` with pure-CDP helpers.
 */
export class SessionManager {
  private readonly transport: CDPTransport
  private tabs = new Map<number, BrowserPilotTab>()
  private attachedTabIds = new Set<number>()
  private tabGroupHints = new Map<number, { name?: string; task?: string; label?: string; noGroup?: boolean }>()
  private openedByAgentTabs = new Map<number, { sessionId?: string; openedAt: number }>()
  private sessions = new Map<string, InternalSession>()
  private nextSessionNum = 1
  private unsubDetach?: () => void

  constructor(transport: CDPTransport) {
    this.transport = transport
    this.unsubDetach = transport.onTabDetached?.((tabId, reason) => {
      const tab = this.tabs.get(tabId)
      this.attachedTabIds.delete(tabId)
      this.tabGroupHints.delete(tabId)
      if (reason === 'user_takeover') {
        // Do not let a poll from the old task (or end-of-turn cleanup) reclaim
        // or close a page that is now in the user's hands.
        this.openedByAgentTabs.delete(tabId)
        tab?.session.releaseToUser()
        tab?.page.invalidateDocument()
        this.discardTabState(tabId)
        return
      }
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
    // A temporary detach keeps the tab object for a later session resume.
    return this.attachedTabIds.size
  }

  /** Drop cached observations for one tab without detaching it or resetting sessions. */
  discardTabState(tabId: number): void {
    const tab = this.tabs.get(tabId)
    if (tab) {
      tab.dispose()
      this.tabs.delete(tabId)
    }
    this.attachedTabIds.delete(tabId)
    this.tabGroupHints.delete(tabId)
  }

  async getOrAttachTab(
    tabId: number,
    options?: AttachTabOptions,
  ): Promise<BrowserPilotTab> {
    assertNoPendingUserInput(this.transport, tabId)
    const name = !options?.noGroup ? options?.tabGroup?.trim() : undefined
    const task = options?.groupTask ?? options?.sessionId
    const label = options?.groupTaskLabel
    const hint = { name, task, label, noGroup: options?.noGroup }
    const existing = this.tabs.get(tabId)
    if (existing?.isInitialized() && this.attachedTabIds.has(tabId)) {
      const prior = this.tabGroupHints.get(tabId)
      // A passive snapshot can initialize the tab before we know the task or
      // the user's --no-group choice. Forward changes once on the cached path.
      if ((name && name !== DEFAULT_TAB_GROUP_TITLE && name !== prior?.name) ||
          (options?.noGroup && !prior?.noGroup) || (task && task !== prior?.task) || (label && label !== prior?.label)) {
        await this.transport.attachTab(tabId, options)
        this.tabGroupHints.set(tabId, hint)
      }
      return existing
    }
    await this.transport.attachTab(tabId, options)
    this.attachedTabIds.add(tabId)
    this.tabGroupHints.set(tabId, hint)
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

  /** Select a tab for a conversation without acquiring control, showing
   * an overlay, creating a page, or changing the user's tab groups. */
  async previewTab(tabId?: number): Promise<TabInfo> {
    const tabs = await this.listTabs()
    const tab = tabId === undefined ? unambiguousTab(tabs) : tabs.find(item => item.tabId === tabId)
    if (!tab) throw new Error('The selected tab is no longer open. Select another page.')
    let status = tab.controlStatus
    if (!status) {
      // Older extensions do not report per-tab status. Check their rules
      // without attaching. Direct CDP has no extension-specific policy.
      const config = await this.transport.getExtensionConfig?.()
      if (this.transport.getExtensionConfig && !config) throw new Error('Cannot verify current browser access rules.')
      status = tabControlStatus(tab.url, config)
    }
    if (status === 'paused') throw new Error('BrowserPilot is paused. Resume browser control to continue.')
    if (status === 'blocked') throw new Error('Site blocked by BrowserPilot domain rules.')
    if (status === 'navigating') throw new Error('The selected page is navigating. Check the destination before continuing.')
    if (status !== 'ready' || !tab.url || isRestrictedUrl(tab.url)) throw new Error('Cannot access a restricted browser page.')
    return tab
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
          const tab = await this.getOrAttachTab(info.tabId, wasAttached ? undefined : { noGroup: true })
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
            this.attachedTabIds.delete(info.tabId)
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

  async openTab(options?: CreateTabOptions): Promise<BrowserPilotTab> {
    return (await this.openTabWithInfo(options)).tab
  }

  async openTabWithInfo(options?: CreateTabOptions) {
    const { groupTask, groupTaskLabel } = options ?? {}
    const session = options?.sessionId ? this.sessions.get(options.sessionId) : undefined
    const tabGroup = options?.noGroup ? undefined : options?.tabGroup?.trim() || session?.tabGroup
    const sessionColor = tabGroup === session?.tabGroup ? session?.tabGroupColor : undefined
    const tabGroupColor = options?.noGroup ? undefined : options?.tabGroupColor ?? sessionColor
    const info = await this.transport.createTab({
      ...options,
      tabGroup,
      tabGroupColor,
      reuse: options?.reuse === true && !options.noGroup && (!tabGroup || tabGroup === DEFAULT_TAB_GROUP_TITLE),
    })
    const reused = info.reused === true
    if (reused) {
      // Reopening a page we still own does not end that ownership. Borrowing
      // a released page must never make it a target for closeOpenedTabs.
      const owner = this.openedByAgentTabs.get(info.tabId)
      if (!this.attachedTabIds.has(info.tabId) || owner?.sessionId !== options?.sessionId) {
        this.openedByAgentTabs.delete(info.tabId)
      }
    } else {
      this.openedByAgentTabs.set(info.tabId, {
        sessionId: options?.sessionId,
        openedAt: Date.now(),
      })
    }
    const tab = await this.getOrAttachTab(
      info.tabId,
      options?.noGroup
        ? { noGroup: true, sessionId: options.sessionId, groupTask, groupTaskLabel }
        : { tabGroup, tabGroupColor, sessionId: options?.sessionId, groupTask, groupTaskLabel },
    )
    return { tab, reused }
  }

  async closeTab(tabId: number): Promise<void> {
    assertNoPendingUserInput(this.transport, tabId)
    this.openedByAgentTabs.delete(tabId)
    const tab = this.tabs.get(tabId)
    if (tab) {
      tab.dispose()
      this.tabs.delete(tabId)
    }
    this.attachedTabIds.delete(tabId)
    this.tabGroupHints.delete(tabId)
    await this.transport.closeTab(tabId)
    for (const s of this.sessions.values()) {
      if (s.activeTabId === tabId) s.activeTabId = undefined
    }
  }

  /**
   * End-of-turn cleanup hook (invoked by host `Stop` hooks via `browserpilot hook turn-ended`):
   * - Optionally closes tabs explicitly opened by the agent during this turn (never pre-existing user tabs).
   * - Cleanly detaches remaining attached tabs in scope, removing the in-page control capsule,
   *   Chrome's debugger banner, and returning temporarily grouped pages to their original positions.
   */
  async endTurn(options: TurnEndCleanupOptions = {}): Promise<TurnEndCleanupResult> {
    const detachTabs = options.detachTabs !== false
    const closeOpenedTabs = Boolean(options.closeOpenedTabs)
    const targetIds = new Set<number>()

    if (options.sessionId) {
      const sess = this.sessions.get(options.sessionId)
      if (sess?.activeTabId !== undefined && (this.tabs.has(sess.activeTabId) || this.attachedTabIds.has(sess.activeTabId))) {
        targetIds.add(sess.activeTabId)
      }
      for (const [tabId, meta] of this.openedByAgentTabs) {
        if (meta.sessionId === options.sessionId) targetIds.add(tabId)
      }
    } else {
      for (const tabId of this.tabs.keys()) targetIds.add(tabId)
      for (const tabId of this.attachedTabIds) targetIds.add(tabId)
      for (const tabId of this.openedByAgentTabs.keys()) targetIds.add(tabId)
    }

    for (const id of targetIds) {
      if (isUserInputPending(this.transport, id)) targetIds.delete(id)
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
          this.attachedTabIds.delete(tabId)
        }
        targetIds.delete(tabId)
      }
    }

    if (detachTabs) {
      for (const tabId of targetIds) {
        const wasTracked = this.tabs.has(tabId) || this.attachedTabIds.has(tabId)
        const tab = this.tabs.get(tabId)
        if (tab) {
          tab.dispose()
          this.tabs.delete(tabId)
        }
        this.attachedTabIds.delete(tabId)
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
  async resolveActiveTab(options?: AttachTabOptions & {
    tabId?: number
    createIfNone?: boolean
    /** A multi-step operation needs a known active page or a single accessible tab. */
    requireUnambiguous?: boolean
  }): Promise<BrowserPilotTab> {
    const session = options?.sessionId ? this.sessions.get(options.sessionId) : undefined
    const { groupTask, groupTaskLabel } = options ?? {}
    const noGroup = Boolean(options?.noGroup)
    const tabGroup = noGroup ? undefined : options?.tabGroup?.trim() || session?.tabGroup
    const sessionColor = tabGroup === session?.tabGroup ? session?.tabGroupColor : undefined
    const tabGroupColor = noGroup ? undefined : options?.tabGroupColor ?? sessionColor
    const attachOpts = noGroup
      ? { noGroup: true, sessionId: options?.sessionId, groupTask, groupTaskLabel }
      : tabGroup || tabGroupColor || options?.sessionId || groupTask
        ? { tabGroup, tabGroupColor, sessionId: options?.sessionId, groupTask, groupTaskLabel }
        : undefined

    if (options?.tabId !== undefined) {
      const tab = await this.getOrAttachTab(options.tabId, attachOpts)
      if (session) session.activeTabId = tab.tabId
      return tab
    }

    if (session?.activeTabId !== undefined) {
      const liveTab = this.tabs.get(session.activeTabId)
      if (liveTab?.isInitialized() && this.attachedTabIds.has(session.activeTabId)) {
        return await this.getOrAttachTab(session.activeTabId, attachOpts)
      }
      const existingList = await this.listTabs()
      if (existingList.some((t) => t.tabId === session.activeTabId)) {
        return await this.getOrAttachTab(session.activeTabId, attachOpts)
      }
      session.activeTabId = undefined
    }

    const allTabs = await this.listTabs()
    const attachable = allTabs.filter((t) => !isRestrictedUrl(t.url))
    if (options?.requireUnambiguous) {
      const selected = unambiguousTab(allTabs)
      const tab = await this.getOrAttachTab(selected.tabId, attachOpts)
      if (session) session.activeTabId = tab.tabId
      return tab
    }
    const candidate =
      attachable.find((t) => t.active && /^https?:\/\//i.test(t.url)) ??
      attachable.find((t) => t.active) ??
      attachable.find((t) => /^https?:\/\//i.test(t.url)) ??
      attachable[0]
    if (candidate) {
      const tab = await this.getOrAttachTab(candidate.tabId, attachOpts)
      if (session) session.activeTabId = tab.tabId
      return tab
    }

    if (options?.createIfNone !== false) {
      const created = await this.openTab({
        url: 'about:blank', sessionId: options?.sessionId,
        tabGroup, tabGroupColor, noGroup, groupTask, groupTaskLabel,
      })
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
      identity: Symbol(), id,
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

  /** Read the current lifetime without creating or extending a session. Reset invalidates its identity. */
  sessionToken(id: string): symbol | undefined {
    return this.sessions.get(id)?.identity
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
      identity: Symbol(), id,
      tabGroup: prev?.tabGroup ?? DEFAULT_TAB_GROUP_TITLE,
      tabGroupColor: prev?.tabGroupColor ?? colorForGroupName(prev?.tabGroup ?? DEFAULT_TAB_GROUP_TITLE),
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
    signal?: AbortSignal
  } = {}): Promise<BrowserPilotTab> {
    const timeoutMs = options.timeoutMs ?? 15_000
    options.signal?.throwIfAborted()
    const beforeIds = new Set((await this.listTabs()).map((t) => t.tabId))
    options.signal?.throwIfAborted()
    if (options.action) {
      await options.action()
    }
    const deadline = Date.now() + timeoutMs
    while (Date.now() <= deadline) {
      options.signal?.throwIfAborted()
      const current = await this.listTabs()
      options.signal?.throwIfAborted()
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
  /**
   * Runs user/agent JavaScript in an isolated stateful session sandbox with full
   * pure-CDP automation and DevTools debugging helpers.
   */
  exec(sessionId: string, code: string, options: SessionExecOptions = {}): Promise<SessionExecResult> {
    return executeInSessionSandbox(
      {
        transport: this.transport,
        getOrCreateSession: (id) => this.getOrCreateSession(id),
        resolveActiveTab: (opts) => this.resolveActiveTab(opts),
        getTrackedTab: (tabId) => this.tabs.get(tabId),
        listTabs: () => this.listTabs(),
        openTab: (opts) => this.openTab(opts),
        closeTab: (tabId) => this.closeTab(tabId),
        readTabsContext: (opts) => this.readTabsContext(opts),
        waitForPopup: (opts) => this.waitForPopup(opts),
      },
      sessionId,
      code,
      options,
    )
  }

  dispose(): void {
    this.unsubDetach?.()
    for (const tab of this.tabs.values()) tab.dispose()
    this.tabs.clear()
    this.attachedTabIds.clear()
    this.tabGroupHints.clear()
    this.openedByAgentTabs.clear()
    this.sessions.clear()
  }
}
