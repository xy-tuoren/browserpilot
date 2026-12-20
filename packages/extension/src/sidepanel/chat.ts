import {
  deriveTaskTabGroup,
  type AgentActiveTabContext,
  type AgentPermissionMode,
  type AgentPermissionOption,
  type AgentStreamEvent,
  type DetectedAgentInfo,
  type ExtensionLanguage,
} from '@browserpilot/protocol'
import { fetchFlowPreviews, type FlowPreview } from './flow-model.js'
import { PanelFlows } from './flows.js'
import { displayLabel, pageLabel } from '../page-label.js'
import { MESSAGES } from '../i18n.js'
import {
  cancelAgentRun,
  daemonFetchJson,
  fetchDetectedAgents,
  getActiveTabContext,
  streamDaemonChat,
  submitAgentPermission,
} from './api.js'
import {
  archivedPermission,
  filterAgentsForPicker,
  isNearBottom,
  isQuestionTool,
  MAX_CONVERSATIONS,
  PERM_ICONS,
  readStoredConversations,
  setButtonLabel,
  splitAgentDisplayName,
  STORAGE_AGENT_KEY,
  syncTextareaHeight,
  writeStoredConversations,
  type AgentStatus,
  type ChatMessage,
  type ChatPermissionItem,
  type PageIssuesSummary,
  type PersistedConversation,
} from './chat-utils.js'
import { renderChatMessages } from './components/ChatMessages.js'
import { renderAttachmentChips, renderPermissionMenu, renderSlashPopover } from './components/ChatOverlays.js'
import {
  closeAllCustomSelects,
  notifyPopoverOpened,
  onPopoverOpened,
  syncCustomSelect,
} from './components/CustomSelect.js'

export {
  extractReplayStepsFromChatTools,
  renderMarkdownSafe,
  type ChatMessage,
  type ChatPermissionItem,
  type ChatToolItem,
  type PageIssuesSummary,
  type PersistedConversation,
} from './chat-utils.js'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null

export class SidePanelChatController {
  private lang: ExtensionLanguage = 'zh'
  private connected = false
  private agents: DetectedAgentInfo[] = []
  private shortcuts: FlowPreview[] = []
  private selectedAgentId = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_AGENT_KEY) || '' : ''
  private conversations: PersistedConversation[] = []
  private currentConvId: string | null = null
  private sessionId: string | undefined
  private messages: ChatMessage[] = []
  private activeAbort: AbortController | null = null
  private activeRunId: string | null = null
  private includePageContext = true
  private attachPageErrors = false
  private permissionMode: AgentPermissionMode = 'browser-only'
  private permMenuOpen = false
  private activeTabCtx: AgentActiveTabContext | null = null
  private dismissedPinnedKey: string | null = null
  private pageIssues: PageIssuesSummary = { errors: [], failedRequests: [] }
  private initialized = false
  private agentStatus: AgentStatus = 'loading'
  private agentRequest = 0
  private shortcutRequest = 0
  private loading?: { agents: Promise<void>; shortcuts: Promise<void> }
  private agentRequested = false

  constructor(private readonly flows = new PanelFlows(), private readonly openAgents?: () => void) {
    this.flows.onBusyChange = () => {
      this.renderControls()
      if (!this.messages.length) this.renderMessages()
    }
  }

  init(): void {
    if (this.initialized) return
    this.initialized = true

    $<HTMLSelectElement>('chat-agent')?.addEventListener('change', () => {
      const sel = $<HTMLSelectElement>('chat-agent')
      if (sel && sel.value !== this.selectedAgentId) {
        this.selectedAgentId = sel.value
        if (typeof localStorage !== 'undefined') {
          localStorage.setItem(STORAGE_AGENT_KEY, this.selectedAgentId)
        }
        // Reset CLI session ID when switching to a different CLI agent
        this.sessionId = undefined
        this.persistCurrentConversation()
      }
    })

    $<HTMLSelectElement>('chat-history')?.addEventListener('change', () => {
      const sel = $<HTMLSelectElement>('chat-history')
      if (!sel) return
      const targetId = sel.value
      if (!targetId) {
        this.startNewConversation()
      } else {
        this.switchConversation(targetId)
      }
    })

    $('chat-del-conv')?.addEventListener('click', () => {
      if (this.currentConvId) {
        this.deleteConversation(this.currentConvId)
      }
    })

    $('chat-refresh-agents')?.addEventListener('click', () => {
      void this.loadAgentsAndShortcuts(true)
    })

    $('chat-new')?.addEventListener('click', () => {
      this.startNewConversation()
    })

    $('chat-ctx-toggle')?.addEventListener('click', () => {
      this.includePageContext = !this.includePageContext
      this.renderControls()
    })

    $('chat-err-toggle')?.addEventListener('click', () => {
      this.attachPageErrors = !this.attachPageErrors
      this.renderControls()
    })

    $('chat-local-toggle')?.addEventListener('click', (e) => {
      ;(e as { stopPropagation?: () => void })?.stopPropagation?.()
      if ($('chat-perm-menu')) {
        this.permMenuOpen = !this.permMenuOpen
        if (this.permMenuOpen) {
          closeAllCustomSelects()
          notifyPopoverOpened('chat-perm-menu')
        }
      } else {
        const order: AgentPermissionMode[] = ['browser-only', 'ask', 'auto']
        const nextIdx = (order.indexOf(this.permissionMode) + 1) % order.length
        this.permissionMode = order[nextIdx]
      }
      this.renderControls()
    })

    onPopoverOpened((sourceId) => {
      if (this.permMenuOpen && sourceId !== 'chat-perm-menu') {
        this.permMenuOpen = false
        this.renderControls()
      }
    })

    window.addEventListener('click', (e) => {
      if (!this.permMenuOpen) return
      const wrap = $('chat-perm-wrap')
      const target = (e as { target?: unknown })?.target
      if (wrap && typeof wrap.contains === 'function' && target && wrap.contains(target as Node)) {
        return
      }
      this.permMenuOpen = false
      this.renderControls()
    })

    window.addEventListener('keydown', (e) => {
      if (this.permMenuOpen && (e as KeyboardEvent)?.key === 'Escape') {
        this.permMenuOpen = false
        this.renderControls()
      }
    })

    $('chat-send')?.addEventListener('click', () => {
      if (this.activeRunId) {
        this.stopCurrentRun()
      } else {
        void this.sendFromInput()
      }
    })

    const input = $<HTMLTextAreaElement>('chat-input')
    input?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault()
        if (!this.activeRunId) void this.sendFromInput()
      }
    })
    input?.addEventListener('input', () => {
      if (this.agentRequested) {
        this.agentRequested = false
        this.renderControls()
      }
      syncTextareaHeight(input)
      this.updateSlashPopover(input.value)
    })

    window.addEventListener('beforeunload', () => {
      if (this.activeRunId) {
        void cancelAgentRun(this.activeRunId, true)
      }
    })

    this.renderControls()
    this.renderHistorySelect()
    this.renderMessages()
    void this.restorePersistedConversations()
  }

  async restorePersistedConversations(): Promise<void> {
    const stored = await readStoredConversations()
    if (!stored || !stored.conversations.length) {
      this.renderHistorySelect()
      return
    }
    this.conversations = stored.conversations
    // Do not overwrite messages if user already started chatting before storage resolved
    if (this.messages.length === 0) {
      const target =
        this.conversations.find((c) => c.id === stored.activeConversationId) ?? this.conversations[0]
      if (target) {
        this.loadConversationIntoView(target)
      }
    }
    this.renderHistorySelect()
  }

  startNewConversation(): void {
    this.stopCurrentRun()
    this.currentConvId = null
    this.sessionId = undefined
    this.messages = []
    this.renderMessages()
    this.renderHistorySelect()
    void writeStoredConversations({ activeConversationId: null, conversations: this.conversations })
  }

  switchConversation(convId: string): void {
    const found = this.conversations.find((c) => c.id === convId)
    if (!found) return
    this.stopCurrentRun()
    this.loadConversationIntoView(found)
    this.renderHistorySelect()
    void writeStoredConversations({ activeConversationId: found.id, conversations: this.conversations })
  }

  deleteConversation(convId: string): void {
    // Stopping can persist the cancelled message. Remove it only afterwards.
    if (this.currentConvId === convId) this.stopCurrentRun()
    this.conversations = this.conversations.filter((c) => c.id !== convId)
    if (this.currentConvId === convId) {
      if (this.conversations.length > 0) {
        this.loadConversationIntoView(this.conversations[0])
      } else {
        this.currentConvId = null
        this.sessionId = undefined
        this.messages = []
        this.renderMessages()
      }
    }
    this.renderHistorySelect()
    void writeStoredConversations({
      activeConversationId: this.currentConvId,
      conversations: this.conversations,
    })
  }

  private loadConversationIntoView(conv: PersistedConversation): void {
    this.currentConvId = conv.id
    this.sessionId = conv.sessionId
    if (conv.agentId && this.agents.some((a) => a.id === conv.agentId && a.available)) {
      this.selectedAgentId = conv.agentId
      this.renderAgentSelect()
    }
    this.messages = conv.messages.map((m) => ({
      ...m,
      thinking: m.thinking ?? '',
      tools: (m.tools ?? []).map((t) => ({ ...t })),
      permissions: (m.permissions ?? []).map(archivedPermission),
      streaming: false,
    }))
    this.renderMessages({ forceScroll: true })
  }

  persistCurrentConversation(): void {
    if (this.messages.length === 0) return
    const firstUser = this.messages.find((m) => m.role === 'user')
    const title = (firstUser?.text || 'Chat').replace(/\s+/g, ' ').trim().slice(0, 48)
    const now = Date.now()
    if (!this.currentConvId) {
      this.currentConvId = `conv_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`
    }
    const entry: PersistedConversation = {
      id: this.currentConvId,
      title,
      agentId: this.selectedAgentId,
      sessionId: this.sessionId,
      updatedAt: now,
      messages: this.messages,
    }
    const idx = this.conversations.findIndex((c) => c.id === entry.id)
    if (idx >= 0) this.conversations[idx] = entry
    else this.conversations.unshift(entry)
    this.conversations.sort((a, b) => b.updatedAt - a.updatedAt)
    if (this.conversations.length > MAX_CONVERSATIONS) {
      this.conversations.length = MAX_CONVERSATIONS
    }
    this.renderHistorySelect()
    void writeStoredConversations({
      activeConversationId: this.currentConvId,
      conversations: this.conversations,
    })
  }

  private renderHistorySelect(): void {
    $('chat-section')?.classList.toggle('offline-welcome', !this.connected && !this.messages.length && !this.conversations.length)
    const row = $('chat-history-row')
    const sel = $<HTMLSelectElement>('chat-history')
    const delBtn = $('chat-del-conv')
    if (!row || !sel) return
    row.hidden = this.conversations.length === 0
    if (row.hidden) return
    const t = MESSAGES[this.lang]
    sel.innerHTML = ''

    const freshOpt = document.createElement('option')
    freshOpt.value = ''
    freshOpt.textContent = `+ ${t.chatCurrentConv}`
    freshOpt.dataset.label = t.chatCurrentConv
    freshOpt.dataset.icon = 'plus'
    freshOpt.dataset.dividerAfter = 'true'
    if (!this.currentConvId) freshOpt.selected = true
    sel.appendChild(freshOpt)

    for (const conv of this.conversations) {
      const opt = document.createElement('option')
      opt.value = conv.id
      opt.textContent = `${conv.title} (${conv.messages.length})`
      opt.dataset.label = conv.title
      opt.dataset.badge = String(conv.messages.length)
      if (conv.id === this.currentConvId) opt.selected = true
      sel.appendChild(opt)
    }

    syncCustomSelect(sel)

    if (delBtn) {
      delBtn.title = t.chatDeleteConv
      delBtn.setAttribute('aria-label', t.chatDeleteConv)
      delBtn.style.display = this.currentConvId ? '' : 'none'
    }
  }

  onStateChanged(lang: ExtensionLanguage, connected: boolean, issues?: PageIssuesSummary): void {
    this.flows.setLanguage(lang)
    const langChanged = this.lang !== lang
    const connectionChanged = this.connected !== connected
    const reconnected = connectionChanged && connected
    this.lang = lang
    this.connected = connected
    if (connectionChanged && !connected) {
      this.agentRequest++
      this.shortcutRequest++
      this.loading = undefined
      this.agentStatus = 'loading'
      this.agents = []
      this.shortcuts = []
      this.updateSlashPopover('')
    }
    if (issues) {
      this.pageIssues = issues
    }

    this.renderControls()
    this.renderHistorySelect()
    this.renderAttachments()
    if (langChanged || connectionChanged) this.renderAgentSelect()
    if (langChanged || connectionChanged) this.renderMessages()
    if (reconnected) void this.loadAgentsAndShortcuts(true)
    void this.refreshActiveTabBadge()
  }

  onTabActivated(): void {
    void this.refreshActiveTabBadge()
    if (this.connected && this.agentStatus === 'failed') {
      void this.loadAgentsAndShortcuts(false)
    }
  }

  async refreshShortcuts(): Promise<void> {
    if (!this.connected) return
    try {
      const request = ++this.shortcutRequest
      const shortcuts = await fetchFlowPreviews()
      if (request === this.shortcutRequest) this.shortcuts = shortcuts
    } catch {}
  }

  sendPromptText(prompt: string): void {
    const input = $<HTMLTextAreaElement>('chat-input')
    if (!input) return
    input.value = prompt
    this.updateSlashPopover('')
    if (!this.activeRunId) void this.sendFromInput()
  }

  getPermissionMode(): AgentPermissionMode {
    return this.permissionMode
  }

  setPermissionMode(mode: AgentPermissionMode): void {
    this.permissionMode = mode
    this.permMenuOpen = false
    this.renderControls()
  }

  getDetectedAgents(): DetectedAgentInfo[] {
    return this.agents
  }

  async loadAgentsAndShortcuts(force: boolean): Promise<void> {
    if (!this.connected) return
    if (!force && !this.loading && this.agentStatus !== 'loading' && this.agentStatus !== 'failed') return
    if (force || !this.loading) {
      this.loading = { agents: this.refreshAgents(++this.agentRequest), shortcuts: this.refreshShortcuts() }
    }
    const pending = this.loading
    await Promise.all([pending.agents, pending.shortcuts])
    if (this.loading === pending) this.loading = undefined
  }

  private async refreshAgents(request: number): Promise<void> {
    const agents = await fetchDetectedAgents().catch(() => null)
    if (request !== this.agentRequest) return
    this.agents = Array.isArray(agents) ? agents : []
    const available = this.agents.filter((a) => a.available)
    this.agentStatus = !Array.isArray(agents) ? 'failed' : available.length ? 'available' : 'missing'
    if (available.length) this.agentRequested = false
    if (agents && !available.some((a) => a.id === this.selectedAgentId)) {
      this.selectedAgentId = available[0]?.id ?? ''
      if (this.selectedAgentId && typeof localStorage !== 'undefined') {
        localStorage.setItem(STORAGE_AGENT_KEY, this.selectedAgentId)
      }
    }
    this.renderAgentSelect()
    this.renderControls()
    if (!this.messages.length) this.renderMessages()
  }

  private async refreshActiveTabBadge(): Promise<void> {
    if (this.activeRunId) return
    const tab = await getActiveTabContext()
    if (this.activeRunId) return
    this.activeTabCtx = tab
    const badge = $('chat-tab-badge')
    const bar = $('chat-page-bar')
    if (badge) {
      if (tab?.url) {
        let host = ''
        try {
          host = new URL(tab.url).hostname
        } catch {}
        const cleanTitle = tab.title !== tab.url ? displayLabel(tab.title) : ''
        let label = host || cleanTitle || pageLabel(tab.url)
        if (host && cleanTitle && cleanTitle.toLowerCase() !== host.toLowerCase()) {
          label = `${host} · ${cleanTitle}`
        }
        badge.textContent = label.slice(0, 46)
        badge.title = `${cleanTitle ? `${cleanTitle}\n` : ''}${pageLabel(tab.url)}${tab.tabId !== undefined ? `\nTab #${tab.tabId}` : ''}`
        bar?.classList.add('visible')
      } else {
        badge.textContent = ''
        badge.title = ''
        bar?.classList.remove('visible')
      }
    }
    this.renderAttachments()
    this.renderControls()
  }

  private getEffectivePinnedKey(tab: AgentActiveTabContext | null): string | null {
    if (!tab?.pinnedSelector) return null
    return `${tab.tabId ?? ''}:${tab.pinnedSelector}`
  }

  private renderAttachments(): void {
    const box = $('chat-attachments')
    if (!box) return
    const tab = this.activeTabCtx
    const pinnedKey = this.getEffectivePinnedKey(tab)
    const showPinned = Boolean(pinnedKey && pinnedKey !== this.dismissedPinnedKey)
    renderAttachmentChips(box, {
      lang: this.lang,
      pinnedSelector: showPinned ? tab?.pinnedSelector : null,
      onDismissPinned: () => {
        this.dismissedPinnedKey = pinnedKey
        this.renderAttachments()
      },
    })
  }

  private buildDiagnosticsAttachment(): string {
    if (!this.attachPageErrors) return ''
    const tabId = this.activeTabCtx?.tabId
    const errs = this.pageIssues.errors
      .filter((e) => tabId === undefined || e.tabId === tabId)
      .slice(-5)
    const nets = this.pageIssues.failedRequests
      .filter((n) => tabId === undefined || n.tabId === tabId)
      .slice(-5)
    if (!errs.length && !nets.length) return ''
    const lines = ['[Attached Page Diagnostics]']
    if (errs.length) {
      lines.push('Console Errors:')
      for (const e of errs) lines.push(`- ${e.text.slice(0, 220)}`)
    }
    if (nets.length) {
      lines.push('Failed Requests:')
      for (const n of nets) {
        lines.push(`- ${n.method} ${n.status ?? n.errorText ?? 'ERR'} ${n.url.slice(0, 180)}`)
      }
    }
    return lines.join('\n')
  }

  private renderAgentSelect(): void {
    const t = MESSAGES[this.lang]
    const sel = $<HTMLSelectElement>('chat-agent')
    if (!sel) return
    sel.innerHTML = ''
    if (!this.agents.length) {
      const opt = document.createElement('option')
      opt.value = ''
      opt.textContent = !this.connected ? t.statusOffline : this.agentStatus === 'loading' ? '…'
        : this.agentStatus === 'failed' ? 'Agent' : t.chatNotInstalled
      sel.appendChild(opt)
      syncCustomSelect(sel)
      return
    }
    const ordered = filterAgentsForPicker(this.agents)
    if (!ordered.length) {
      const opt = document.createElement('option')
      opt.value = ''
      opt.textContent = t.chatNotInstalled
      sel.appendChild(opt)
      syncCustomSelect(sel)
      return
    }
    for (const agent of ordered) {
      const opt = document.createElement('option')
      const parsed = splitAgentDisplayName(agent.name, agent.protocol)
      opt.value = agent.id
      opt.disabled = !agent.available
      opt.textContent = agent.available ? `${agent.name}` : `${agent.name} (${t.chatNotInstalled})`
      opt.dataset.label = parsed.label
      if (parsed.badge) opt.dataset.badge = parsed.badge
      opt.dataset.dot = agent.available ? 'on' : 'off'
      if (!agent.available) opt.dataset.group = t.chatNotInstalled
      if (agent.id === this.selectedAgentId) opt.selected = true
      sel.appendChild(opt)
    }
    syncCustomSelect(sel)
  }

  private renderControls(): void {
    const t = MESSAGES[this.lang]
    const newBtn = $('chat-new')
    if (newBtn) setButtonLabel(newBtn, t.chatNew)
    const refreshBtn = $('chat-refresh-agents')
    if (refreshBtn) {
      refreshBtn.title = t.chatRefreshAgents
      refreshBtn.setAttribute('aria-label', t.chatRefreshAgents)
    }

    const ctxBtn = $('chat-ctx-toggle')
    if (ctxBtn) {
      setButtonLabel(ctxBtn, t.chatContextLabel)
      ctxBtn.classList.toggle('active-pill', this.includePageContext)
      ctxBtn.setAttribute('aria-pressed', String(this.includePageContext))
      const page = $('chat-tab-badge')?.textContent
      ctxBtn.setAttribute('aria-label', page ? t.chatContextLabel + ' · ' + page : t.chatContextLabel)
    }

    const errBtn = $('chat-err-toggle')
    if (errBtn) {
      const tabId = this.activeTabCtx?.tabId
      const relevantErrs = this.pageIssues.errors.filter((e) => tabId === undefined || e.tabId === tabId)
      const relevantNets = this.pageIssues.failedRequests.filter((n) => tabId === undefined || n.tabId === tabId)
      const issueCount = relevantErrs.length + relevantNets.length
      if (issueCount > 0) {
        errBtn.style.display = ''
        setButtonLabel(errBtn, `${t.chatAttachErrors} (${issueCount})`)
      } else {
        this.attachPageErrors = false
        errBtn.style.display = 'none'
      }
      errBtn.classList.toggle('active-pill', this.attachPageErrors)
      errBtn.setAttribute('aria-pressed', String(this.attachPageErrors))
    }

    const localBtn = $('chat-local-toggle')
    if (localBtn) {
      const chipLabel =
        this.permissionMode === 'auto'
          ? t.chatPermChipAuto
          : this.permissionMode === 'ask'
            ? t.chatPermChipAsk
            : t.chatPermChipBrowser
      const chipTip =
        this.permissionMode === 'auto'
          ? t.chatPermDescAuto
          : this.permissionMode === 'ask'
            ? t.chatPermDescAsk
            : t.chatPermDescBrowser
      setButtonLabel(localBtn, chipLabel)
      localBtn.title = chipTip
      localBtn.setAttribute?.('aria-expanded', String(this.permMenuOpen))
      localBtn.classList.toggle('mode-browser', this.permissionMode === 'browser-only')
      localBtn.classList.toggle('mode-ask', this.permissionMode === 'ask')
      localBtn.classList.toggle('mode-auto', this.permissionMode === 'auto')
      localBtn.classList.toggle('danger', this.permissionMode === 'auto')
      localBtn.classList.remove('active-pill', 'perm-safe')
    }
    const permIcon = $('chat-perm-icon')
    if (permIcon) {
      permIcon.innerHTML = PERM_ICONS[this.permissionMode]
    }
    const menu = $('chat-perm-menu')
    if (menu) {
      renderPermissionMenu(menu, {
        lang: this.lang,
        open: this.permMenuOpen,
        currentMode: this.permissionMode,
        onSelect: (mode) => this.setPermissionMode(mode),
      })
    }

    const sendBtn = $<HTMLButtonElement>('chat-send')
    if (sendBtn) {
      sendBtn.disabled = (!this.connected || this.flows.busy) && !this.activeRunId
      const label = this.activeRunId ? t.chatStop : this.flows.busy ? t.wfRunning : t.chatSend
      setButtonLabel(sendBtn, label)
      sendBtn.title = label
      sendBtn.setAttribute('aria-label', label)
      sendBtn.className = this.activeRunId ? 'danger composer-send' : 'primary composer-send'
    }

    const hintEl = $('chat-hint')
    if (hintEl) hintEl.textContent = t.chatComposerHint

    const input = $<HTMLTextAreaElement>('chat-input')
    if (input) {
      input.placeholder = !this.connected
        ? this.lang === 'zh' ? '重连后即可发送' : 'Reconnect to send'
        : this.agentStatus === 'missing' || this.agentStatus === 'failed'
          ? this.lang === 'zh' ? '输入 / 运行快捷流，或先设置 Agent' : 'Type / for flows or set up an agent'
          : t.chatPlaceholder
    }

    const banner = $('chat-banner')
    if (banner) {
      banner.classList.toggle('is-help', this.connected)
      if (!this.messages.length && !this.agentRequested) {
        banner.style.display = 'none'
        banner.textContent = ''
      } else if (!this.connected) {
        banner.style.display = ''
        banner.textContent = t.chatOfflineHint
      } else if (this.agentStatus === 'missing' || this.agentStatus === 'failed') {
        banner.style.display = ''
        banner.textContent = this.agentStatus === 'failed' ? t.chatAgentsFailed : this.agentRequested
          ? this.lang === 'zh' ? '未检测到本地 Agent。草稿已保留，配置后可重新发送。' : 'No local agent found. Your draft is ready to send after setup.'
          : t.chatNoAgents
      } else {
        banner.style.display = 'none'
        banner.textContent = ''
      }
    }
  }

  private updateSlashPopover(value: string): void {
    const pop = $('chat-slash-pop')
    if (!pop) return
    const trimmed = value.trimStart()
    const matches =
      trimmed.startsWith('/') && !trimmed.includes(' ') && this.shortcuts.length > 0
        ? this.shortcuts.filter((s) => s.name.toLowerCase().includes(trimmed.slice(1).toLowerCase())).slice(0, 6)
        : []
    renderSlashPopover(pop, {
      matches,
      onSelect: (name) => {
        pop.style.display = 'none'
        const inp = $<HTMLTextAreaElement>('chat-input')
        if (inp) {
          inp.value = ''
          syncTextareaHeight(inp)
        }
        void this.runShortcutInline(name)
      },
    })
  }

  private async runShortcutInline(name: string): Promise<void> {
    if (this.activeRunId || this.flows.busy) return
    const requestMessages = this.messages
    const flow = this.shortcuts.find((sc) => sc.name.toLowerCase() === name.toLowerCase())
    if (!flow) return
    const userMsg: ChatMessage = {
      id: `u_${Date.now()}`,
      role: 'user',
      text: `/${name}`,
      thinking: '',
      tools: [],
      permissions: [],
    }
    this.messages.push(userMsg)
    this.renderMessages({ forceScroll: true })

    const reply: ChatMessage = {
      id: `a_${Date.now() + 1}`,
      role: 'assistant',
      text: '',
      thinking: '',
      tools: [{ callId: 'sc', name: `shortcut:/${name}`, status: 'running' }],
      permissions: [],
      streaming: true,
    }
    this.messages.push(reply)
    this.renderMessages({ forceScroll: true })
    this.persistCurrentConversation()
    const conversationId = this.currentConvId

    try {
      const txt = await this.flows.runFromChat(flow, this.activeTabCtx)
      reply.tools[0].status = 'ok'
      reply.tools[0].output = txt
      reply.text = txt
      reply.streaming = false
    } catch (err) {
      reply.tools[0].status = 'error'
      const detail = err instanceof Error ? err.message : String(err)
      if (this.flows.current?.status === 'stopped') reply.text = detail
      else reply.error = detail
      reply.streaming = false
    }
    if (this.currentConvId === conversationId) {
      // Returning to a conversation creates fresh message objects.
      if (this.messages !== requestMessages) {
        const currentReply = this.messages.find((m) => m.id === reply.id)
        if (currentReply) Object.assign(currentReply, reply)
      }
      this.renderMessages({ stickyScroll: true })
      this.persistCurrentConversation()
    } else {
      // A shortcut is owned by the panel. Switching chats doesn't cancel it or
      // give the result to the newly active chat. Never restore a deleted chat.
      const conversation = this.conversations.find((c) => c.id === conversationId)
      const originalReply = conversation?.messages.find((m) => m.id === reply.id)
      if (originalReply) {
        Object.assign(originalReply, reply)
        void writeStoredConversations({ activeConversationId: this.currentConvId, conversations: this.conversations })
      }
    }
  }

  private stopCurrentRun(): void {
    const rid = this.activeRunId
    if (this.activeAbort) {
      this.activeAbort.abort()
      this.activeAbort = null
    }
    if (rid) {
      this.activeRunId = null
      this.flows.setAgentRunning(false)
      void this.refreshActiveTabBadge()
      void cancelAgentRun(rid)
    }
    const last = this.messages[this.messages.length - 1]
    if (last?.streaming && !this.flows.busy) {
      last.cancelled = true
      last.streaming = false
      this.renderMessages({ stickyScroll: false })
      this.persistCurrentConversation()
    }
    this.renderControls()
  }

  private async sendFromInput(): Promise<void> {
    const input = $<HTMLTextAreaElement>('chat-input')
    const raw = input?.value.trim() || ''
    if (!raw || !this.connected || this.activeRunId || this.flows.busy) return
    const requestMessages = this.messages
    const request = this.agentRequest
    const stillCurrent = () => this.connected && this.agentRequest === request && this.messages === requestMessages &&
      !this.activeRunId && !this.flows.busy && raw === input?.value.trim()
    this.updateSlashPopover('')

    // A saved flow is independent of CLI discovery, even on the first keystroke.
    if (raw.startsWith('/') && !raw.includes(' ')) {
      if (this.loading) {
        await this.loading.shortcuts
        if (!stillCurrent()) return
      }
      const scName = raw.slice(1).toLowerCase()
      if (this.shortcuts.some((s) => s.name.toLowerCase() === scName)) {
        if (input) {
          input.value = ''
          syncTextareaHeight(input)
        }
        await this.runShortcutInline(scName)
        return
      }
    }

    if (this.agentStatus === 'loading' && this.loading) {
      await this.loading.agents
      if (!stillCurrent()) return
    }
    if (this.agentStatus === 'failed' || this.agentStatus === 'missing') {
      this.agentRequested = true
      this.renderControls()
      return
    }
    if (input) {
      input.value = ''
      syncTextareaHeight(input)
    }
    await this.refreshActiveTabBadge()
    // The user may have switched conversations while the page context was loading.
    if (this.messages !== requestMessages || this.activeRunId || this.flows.busy) return
    const rawTab = this.activeTabCtx
    const pinnedKey = this.getEffectivePinnedKey(rawTab)
    const activeTab: AgentActiveTabContext | undefined = rawTab
      ? {
          tabId: rawTab.tabId,
          title: rawTab.title,
          url: rawTab.url,
          ...(pinnedKey && pinnedKey !== this.dismissedPinnedKey
            ? { pinnedSelector: rawTab.pinnedSelector, pinnedText: rawTab.pinnedText }
            : {}),
        }
      : undefined

    const diagBlock = this.buildDiagnosticsAttachment()
    if (diagBlock) {
      this.attachPageErrors = false
    }
    const promptPayload = diagBlock ? `${diagBlock}\n\n${raw}` : raw

    const agent = this.agents.find((a) => a.id === this.selectedAgentId)
    const runId = `sp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
    const abort = new AbortController()
    this.activeRunId = runId
    this.flows.setAgentRunning(true)
    this.activeAbort = abort

    const userMsg: ChatMessage = {
      id: `u_${Date.now()}`,
      role: 'user',
      text: raw,
      thinking: '',
      tools: [],
      permissions: [],
    }
    this.messages.push(userMsg)
    this.renderMessages({ forceScroll: true })

    const assistantMsg: ChatMessage = {
      id: `a_${Date.now() + 1}`,
      role: 'assistant',
      text: '',
      thinking: '',
      tools: [],
      permissions: [],
      streaming: true,
      agentName: agent?.name,
    }
    this.messages.push(assistantMsg)
    this.renderControls()
    this.renderMessages({ forceScroll: true })
    this.persistCurrentConversation()

    try {
      const firstUserPrompt = this.messages.find((m) => m.role === 'user')?.text || raw
      const taskTabGroup = deriveTaskTabGroup(firstUserPrompt)
      await streamDaemonChat(
        {
          agentId: this.selectedAgentId || undefined,
          prompt: promptPayload,
          sessionId: this.sessionId,
          runId,
          activeTab,
          includePageContext: this.includePageContext,
          permissionMode: this.permissionMode,
          allowLocalTools: this.permissionMode !== 'browser-only',
          ...(taskTabGroup ? { tabGroup: taskTabGroup } : {}),
        },
        (ev) => {
          if (this.activeRunId === runId && this.messages === requestMessages && !abort.signal.aborted) {
            this.handleStreamEvent(assistantMsg, ev)
          }
        },
        abort.signal,
        this.lang,
      )
    } catch (err) {
      if (!abort.signal.aborted) {
        assistantMsg.error = err instanceof Error ? err.message : String(err)
      }
    } finally {
      assistantMsg.streaming = false
      if (this.activeRunId === runId) {
        this.activeRunId = null
        this.flows.setAgentRunning(false)
        void this.refreshActiveTabBadge()
        this.activeAbort = null
        this.renderControls()
        if (this.messages === requestMessages) {
          this.renderMessages({ stickyScroll: true })
          this.persistCurrentConversation()
        }
      }
    }
  }

  /**
   * Applies a single normalized `AgentStreamEvent` to the target assistant message
   * and reconciles the message list via Preact (preserving open `<details>` state,
   * user text selection, and scroll position when reading earlier history).
   */
  handleStreamEvent(msg: ChatMessage, ev: AgentStreamEvent): void {
    if (ev.type === 'session') {
      this.sessionId = ev.sessionId
      return
    }
    if (ev.type === 'thinking') {
      msg.thinking += ev.text
    } else if (ev.type === 'delta') {
      msg.text += ev.text
    } else if (ev.type === 'tool_call') {
      const existing = msg.tools.find((t) => t.callId === ev.callId)
      if (!existing) {
        msg.tools.push({
          callId: ev.callId,
          name: ev.name,
          input: ev.input,
          status: 'running',
        })
      } else if (ev.input !== undefined) {
        const isIncomingEmptyObj =
          typeof ev.input === 'object' &&
          ev.input !== null &&
          !Array.isArray(ev.input) &&
          Object.keys(ev.input as Record<string, unknown>).length === 0
        if (existing.input === undefined || !isIncomingEmptyObj) {
          existing.input = ev.input
        }
      }
    } else if (ev.type === 'tool_result') {
      const existing = msg.tools.find((t) => t.callId === ev.callId)
      if (existing) {
        existing.status = ev.isError ? 'error' : 'ok'
        existing.output = ev.output
        existing.durationMs = ev.durationMs
      } else {
        msg.tools.push({
          callId: ev.callId,
          name: ev.name || 'tool',
          output: ev.output,
          status: ev.isError ? 'error' : 'ok',
          durationMs: ev.durationMs,
        })
      }
    } else if (ev.type === 'permission') {
      if (msg.permissions.some((p) => p.requestId === ev.requestId)) return
      msg.permissions.push({
        requestId: ev.requestId,
        title: ev.title,
        detail: ev.detail,
        options: ev.options,
      })
    } else if (ev.type === 'done') {
      if (ev.sessionId) this.sessionId = ev.sessionId
      if (ev.text && !msg.text) msg.text = ev.text
      for (const tool of msg.tools) {
        if (tool.status === 'running' && isQuestionTool(tool)) {
          tool.status = 'ok'
          tool.output ??= 'Awaiting user selection'
        }
      }
      msg.durationMs = ev.durationMs
      msg.streaming = false
    } else if (ev.type === 'error') {
      msg.error = ev.message
      msg.streaming = false
    }
    this.renderMessages({ stickyScroll: true })
  }

  private async resolvePermission(msg: ChatMessage, perm: ChatPermissionItem, option: AgentPermissionOption): Promise<void> {
    if (!msg.streaming || !this.messages.includes(msg) || (perm.status && perm.status !== 'failed')) return
    const conversationId = this.currentConvId
    const retry = perm.status === 'failed'
    perm.status = 'submitting'
    this.renderMessages()
    try {
      const accepted = await submitAgentPermission({
        requestId: perm.requestId, optionId: option.id, allow: option.kind !== 'deny',
      })
      if (accepted) {
        perm.status = option.kind === 'allow' ? 'allowed' : option.kind === 'deny' ? 'denied' : 'selected'
        perm.resolvedLabel = option.label || option.id
      } else {
        // A previous POST whose response was lost may have consumed the request.
        perm.status = retry ? 'unconfirmed' : 'expired'
      }
    } catch {
      perm.status = 'failed'
    }
    // Switching back to a conversation creates fresh message objects. Patch
    // the original request in both copies without reopening a deleted chat.
    const updateReceipt = (messages: ChatMessage[]) => {
      const receipt = messages.find((m) => m.id === msg.id)?.permissions.find((p) => p.requestId === perm.requestId)
      if (receipt) Object.assign(receipt, { status: perm.status, resolvedLabel: perm.resolvedLabel })
      return !!receipt
    }
    if (this.currentConvId === conversationId && updateReceipt(this.messages)) {
      this.renderMessages({ stickyScroll: true })
    }
    const original = this.conversations.find((conv) => conv.id === conversationId)
    if (original && updateReceipt(original.messages)) {
      void writeStoredConversations({ activeConversationId: this.currentConvId, conversations: this.conversations })
    }
  }

  private renderMessages(scrollOpts: { forceScroll?: boolean; stickyScroll?: boolean } = {}): void {
    const list = $('chat-messages')
    if (!list) return
    const shouldScroll =
      Boolean(scrollOpts.forceScroll) || (Boolean(scrollOpts.stickyScroll) && isNearBottom(list))

    renderChatMessages(list, {
      lang: this.lang,
      messages: this.messages,
      panel: this.flows,
      connected: this.connected,
      busy: Boolean(this.activeRunId || this.flows.busy),
      agentStatus: this.agentStatus,
      onRefreshAgents: () => void this.loadAgentsAndShortcuts(true),
      onOpenAgents: this.openAgents,
      onQuickPrompt: (prompt) => this.sendPromptText(prompt),
      onAnswerQuestion: (answer) => this.sendPromptText(answer),
      onResolvePermission: (msg, perm, option) => void this.resolvePermission(msg, perm, option),
      onSaveShortcut: async (name, steps) => {
        await daemonFetchJson('/api/shortcuts', {
          method: 'POST',
          body: { name, description: 'Saved from AI Chat', steps },
        })
        void this.refreshShortcuts()
      },
    })

    if (shouldScroll) {
      list.scrollTop = list.scrollHeight
    }
  }
}
