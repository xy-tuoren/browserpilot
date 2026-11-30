import {
  deriveTaskTabGroup,
  type AgentActiveTabContext,
  type AgentPermissionMode,
  type AgentPermissionOption,
  type AgentStreamEvent,
  type DetectedAgentInfo,
  type ExtensionLanguage,
} from '@browserpilot/protocol'
import { MESSAGES } from '../i18n.js'
import {
  cancelAgentRun,
  daemonFetchJson,
  fetchDetectedAgents,
  getActiveTabContext,
  streamDaemonChat,
  submitAgentPermission,
} from './api.js'

export interface ChatToolItem {
  callId: string
  name: string
  input?: unknown
  output?: string
  status: 'running' | 'ok' | 'error'
  durationMs?: number
}

export interface ChatPermissionItem {
  requestId: string
  title: string
  detail?: string
  options: AgentPermissionOption[]
  resolvedLabel?: string
}

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  thinking: string
  tools: ChatToolItem[]
  permissions: ChatPermissionItem[]
  error?: string
  streaming?: boolean
  agentName?: string
  durationMs?: number
}

export interface PersistedConversation {
  id: string
  title: string
  agentId: string
  sessionId?: string
  updatedAt: number
  messages: ChatMessage[]
}

export interface PageIssuesSummary {
  errors: Array<{ tabId: number; text: string; url?: string }>
  failedRequests: Array<{ tabId: number; method: string; status?: number; url: string; errorText?: string }>
}

interface ToolDomRefs {
  details: HTMLDetailsElement
  iconEl: HTMLSpanElement
  nameEl: HTMLSpanElement
  durEl: HTMLSpanElement
  preEl: HTMLPreElement | null
  signature: string
}

interface PermDomRefs {
  card: HTMLDivElement
  titleEl: HTMLSpanElement
  actionsEl: HTMLDivElement
  renderedResolved: string | undefined
  renderedLang: ExtensionLanguage
}

interface MessageDomRefs {
  wrap: HTMLDivElement
  bubble: HTMLDivElement
  metaEl: HTMLDivElement | null
  thinkingDetails: HTMLDetailsElement | null
  thinkingSummaryEl: HTMLElement | null
  thinkingBodyEl: HTMLPreElement | null
  toolsBox: HTMLDivElement | null
  toolDoms: Map<string, ToolDomRefs>
  permsBox: HTMLDivElement | null
  permDoms: Map<string, PermDomRefs>
  bodyEl: HTMLDivElement | null
  typingEl: HTMLDivElement | null
  errEl: HTMLDivElement | null
  saveBox: HTMLDivElement | null
  renderedMeta: string
  renderedThinking: string
  renderedThinkingLabel: string
  renderedText: string
  renderedError: string
  renderedTyping: boolean
  renderedSaveStepCount: number
}

interface ShortcutPreview {
  name: string
  description?: string
}

const STORAGE_AGENT_KEY = 'bp_sidepanel_agent_id_v1'
const STORAGE_CONVERSATIONS_KEY = 'bp_sidepanel_chats_v1'
const MAX_CONVERSATIONS = 20
const MAX_MESSAGES_PER_CONVERSATION = 60
const STICKY_BOTTOM_THRESHOLD_PX = 48

const PERM_ICONS: Record<AgentPermissionMode, string> = {
  'browser-only':
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>',
  ask:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="M12 8v4"/><path d="M12 16h.01"/></svg>',
  auto:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>',
}
const PERM_CHECK_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null

function setButtonLabel(el: HTMLElement, text: string): void {
  if (typeof el.querySelector === 'function') {
    const span = el.querySelector('.btn-label')
    if (span) {
      span.textContent = text
      return
    }
  }
  el.textContent = text
}

function syncTextareaHeight(input: HTMLTextAreaElement | null): void {
  if (!input) return
  if (!input.value) {
    input.style.height = ''
    input.style.overflowY = 'hidden'
    return
  }
  input.style.height = 'auto'
  const sh = typeof input.scrollHeight === 'number' ? input.scrollHeight : 0
  if (sh > 0) {
    const maxH = 112
    input.style.height = `${Math.min(maxH, Math.max(22, sh))}px`
    input.style.overflowY = sh > maxH ? 'auto' : 'hidden'
  }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/**
 * Compact, XSS-safe Markdown-lite renderer for narrow Side Panel chat bubbles.
 */
export function renderMarkdownSafe(raw: string): string {
  const escaped = escapeHtml(raw)
  const blocks: string[] = []
  const withPlaceholders = escaped.replace(/```(?:[\w-]+)?\n([\s\S]*?)```/g, (_m, code: string) => {
    const idx = blocks.length
    blocks.push(`<pre class="chat-code"><code>${code.trimEnd()}</code></pre>`)
    return `__BP_CODE_BLOCK_${idx}__`
  })

  let html = withPlaceholders
    .replace(/`([^`\n]+)`/g, '<code class="chat-inline-code">$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/^###\s+(.+)$/gm, '<div class="chat-h">$1</div>')
    .replace(/^##\s+(.+)$/gm, '<div class="chat-h">$1</div>')
    .replace(/^[-*]\s+(.+)$/gm, '<div class="chat-li">• $1</div>')
    .replace(/\n/g, '<br/>')

  blocks.forEach((b, i) => {
    html = html.replace(`__BP_CODE_BLOCK_${i}__`, b)
  })
  return html
}

/**
 * Extracts replayable BrowserPilot workflow steps from successful tool calls inside
 * an assistant message so users can promote a proven AI run into a reusable `/shortcut`
 * (automatically skipping password/secret fill inputs).
 */
export function extractReplayStepsFromChatTools(tools: ChatToolItem[]): Array<Record<string, unknown>> {
  const steps: Array<Record<string, unknown>> = []
  for (const tool of tools) {
    if (tool.status !== 'ok') continue
    if (!tool.input || typeof tool.input !== 'object' || Array.isArray(tool.input)) continue
    const args = tool.input as Record<string, unknown>
    const normalizedName = tool.name.replace(/^mcp__browserpilot__/, '')
    const target = typeof args.target === 'string' ? args.target : undefined

    switch (normalizedName) {
      case 'browser_navigate':
        if (typeof args.url === 'string' && args.url) {
          steps.push({ action: 'navigate', url: args.url })
        }
        break
      case 'browser_click':
        if (target) {
          steps.push({ action: Number(args.clickCount) === 2 ? 'dblclick' : 'click', target })
        }
        break
      case 'browser_fill': {
        if (!target) break
        if (/password|passwd|pwd|secret|token/i.test(target)) break
        steps.push({ action: 'fill', target, value: String(args.value ?? '') })
        break
      }
      case 'browser_type':
        if (typeof args.text === 'string') {
          steps.push({ action: 'type', ...(target ? { target } : {}), text: args.text })
        }
        break
      case 'browser_press_key':
        if (typeof args.key === 'string' && args.key) {
          steps.push({ action: 'press_key', key: args.key })
        }
        break
      case 'browser_check':
        if (target) {
          steps.push({ action: args.checked === false ? 'uncheck' : 'check', target })
        }
        break
      case 'browser_select_option':
        if (target) {
          steps.push({ action: 'select_option', target, value: args.values ?? args.value ?? '' })
        }
        break
      case 'browser_scroll':
        steps.push({
          action: 'scroll',
          ...(target ? { target } : {}),
          ...(args.untilTarget ? { untilTarget: String(args.untilTarget) } : {}),
          ...(args.direction ? { direction: String(args.direction) } : {}),
        })
        break
      case 'browser_drag':
        if (args.fromTarget && args.toTarget) {
          steps.push({
            action: 'drag',
            fromTarget: args.fromTarget,
            toTarget: args.toTarget,
            ...(args.mode ? { mode: args.mode } : {}),
          })
        }
        break
      case 'browser_touch':
        if (args.action === 'swipe' && args.fromTarget && args.toTarget) {
          steps.push({ action: 'swipe', fromTarget: args.fromTarget, toTarget: args.toTarget })
        } else if (target) {
          steps.push({ action: 'tap', target })
        }
        break
      default:
        break
    }
  }
  return steps
}

function isNearBottom(el: HTMLElement): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= STICKY_BOTTOM_THRESHOLD_PX
}

function insertBeforeAnchor(parent: HTMLElement, child: HTMLElement, anchors: Array<HTMLElement | null>): void {
  const nextSibling = anchors.find((a): a is HTMLElement => Boolean(a && a.parentNode === parent)) ?? null
  parent.insertBefore(child, nextSibling)
}

function sanitizeConversationForStorage(conv: PersistedConversation): PersistedConversation {
  return {
    id: conv.id,
    title: conv.title.slice(0, 60),
    agentId: conv.agentId,
    ...(conv.sessionId ? { sessionId: conv.sessionId } : {}),
    updatedAt: conv.updatedAt,
    messages: conv.messages.slice(-MAX_MESSAGES_PER_CONVERSATION).map((m) => ({
      ...m,
      streaming: false,
      thinking: (m.thinking || '').slice(0, 4000),
      text: (m.text || '').slice(0, 12000),
      tools: (m.tools ?? []).map((t) => ({
        ...t,
        status: t.status === 'running' ? 'error' : t.status,
        output: t.output ? t.output.slice(0, 1500) : undefined,
      })),
      permissions: (m.permissions ?? []).map((p) => ({
        ...p,
        resolvedLabel: p.resolvedLabel ?? 'expired',
      })),
    })),
  }
}

interface StoredChatPayload {
  activeConversationId?: string | null
  conversations: PersistedConversation[]
}

async function readStoredConversations(): Promise<StoredChatPayload | null> {
  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      const res = (await chrome.storage.local.get(STORAGE_CONVERSATIONS_KEY)) as Record<string, unknown>
      const val = res[STORAGE_CONVERSATIONS_KEY]
      if (val && typeof val === 'object' && Array.isArray((val as StoredChatPayload).conversations)) {
        return val as StoredChatPayload
      }
      return null
    }
  } catch {}
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(STORAGE_CONVERSATIONS_KEY)
      if (!raw) return null
      const parsed = JSON.parse(raw) as StoredChatPayload
      if (parsed && Array.isArray(parsed.conversations)) return parsed
    }
  } catch {}
  return null
}

async function writeStoredConversations(payload: StoredChatPayload): Promise<void> {
  const trimmed: StoredChatPayload = {
    activeConversationId: payload.activeConversationId ?? null,
    conversations: payload.conversations
      .slice()
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_CONVERSATIONS)
      .map(sanitizeConversationForStorage),
  }
  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      await chrome.storage.local.set({ [STORAGE_CONVERSATIONS_KEY]: trimmed })
      return
    }
  } catch {}
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(STORAGE_CONVERSATIONS_KEY, JSON.stringify(trimmed))
    }
  } catch {}
}

export class SidePanelChatController {
  private lang: ExtensionLanguage = 'zh'
  private connected = false
  private agents: DetectedAgentInfo[] = []
  private shortcuts: ShortcutPreview[] = []
  private selectedAgentId = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_AGENT_KEY) || '' : ''
  private conversations: PersistedConversation[] = []
  private currentConvId: string | null = null
  private sessionId: string | undefined
  private messages: ChatMessage[] = []
  private msgDomMap = new Map<string, MessageDomRefs>()
  private welcomeEl: HTMLDivElement | null = null
  private welcomeLang: ExtensionLanguage | null = null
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
  private agentsLoaded = false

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
      } else {
        const order: AgentPermissionMode[] = ['browser-only', 'ask', 'auto']
        const nextIdx = (order.indexOf(this.permissionMode) + 1) % order.length
        this.permissionMode = order[nextIdx]
      }
      this.renderControls()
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
      syncTextareaHeight(input)
      this.updateSlashPopover(input.value)
    })

    window.addEventListener('beforeunload', () => {
      if (this.activeRunId) {
        void cancelAgentRun(this.activeRunId, true)
      }
    })

    this.renderControls()
    this.resetMessagesDom()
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
    this.resetMessagesDom()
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
    this.conversations = this.conversations.filter((c) => c.id !== convId)
    if (this.currentConvId === convId) {
      this.stopCurrentRun()
      if (this.conversations.length > 0) {
        this.loadConversationIntoView(this.conversations[0])
      } else {
        this.currentConvId = null
        this.sessionId = undefined
        this.messages = []
        this.resetMessagesDom()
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
      permissions: (m.permissions ?? []).map((p) => ({ ...p })),
      streaming: false,
    }))
    this.resetMessagesDom()
    for (const msg of this.messages) {
      this.syncMessageDom(msg, { forceScroll: false })
    }
    const list = $('chat-messages')
    if (list) list.scrollTop = list.scrollHeight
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
    const row = $('chat-history-row')
    const sel = $<HTMLSelectElement>('chat-history')
    const delBtn = $('chat-del-conv')
    if (!row || !sel) return
    if (this.conversations.length === 0) {
      row.style.display = 'none'
      return
    }
    const t = MESSAGES[this.lang]
    row.style.display = 'flex'
    sel.innerHTML = ''

    const freshOpt = document.createElement('option')
    freshOpt.value = ''
    freshOpt.textContent = `+ ${t.chatCurrentConv}`
    if (!this.currentConvId) freshOpt.selected = true
    sel.appendChild(freshOpt)

    for (const conv of this.conversations) {
      const opt = document.createElement('option')
      opt.value = conv.id
      opt.textContent = `${conv.title} (${conv.messages.length})`
      if (conv.id === this.currentConvId) opt.selected = true
      sel.appendChild(opt)
    }

    if (delBtn) {
      delBtn.title = t.chatDeleteConv
      delBtn.style.display = this.currentConvId ? '' : 'none'
    }
  }

  onStateChanged(lang: ExtensionLanguage, connected: boolean, issues?: PageIssuesSummary): void {
    const langChanged = this.lang !== lang
    const reconnected = !this.connected && connected
    this.lang = lang
    this.connected = connected
    if (issues) {
      this.pageIssues = issues
    }

    this.renderControls()
    this.renderHistorySelect()
    this.renderAttachments()
    if (langChanged) {
      if (this.messages.length === 0) {
        this.renderWelcomeIfEmpty()
      } else {
        for (const msg of this.messages) {
          this.syncMessageDom(msg, { forceScroll: false })
        }
      }
    }
    if (connected && (!this.agentsLoaded || reconnected)) {
      void this.loadAgentsAndShortcuts(false)
    }
    void this.refreshActiveTabBadge()
  }

  onTabActivated(): void {
    void this.refreshActiveTabBadge()
    if (this.connected && !this.agentsLoaded) {
      void this.loadAgentsAndShortcuts(false)
    }
  }

  async refreshShortcuts(): Promise<void> {
    if (!this.connected) return
    try {
      const scRes = await daemonFetchJson<{ shortcuts?: ShortcutPreview[] }>('/api/shortcuts')
      this.shortcuts = scRes.shortcuts ?? []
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
    if (this.agentsLoaded && !force) return
    try {
      const [agents, scRes] = await Promise.all([
        fetchDetectedAgents(),
        daemonFetchJson<{ shortcuts?: ShortcutPreview[] }>('/api/shortcuts').catch(() => ({ shortcuts: [] })),
      ])
      this.agents = agents
      this.shortcuts = scRes.shortcuts ?? []
      this.agentsLoaded = true

      const available = agents.filter((a) => a.available)
      if (!this.selectedAgentId || !available.some((a) => a.id === this.selectedAgentId)) {
        this.selectedAgentId = available[0]?.id ?? agents[0]?.id ?? ''
        if (this.selectedAgentId && typeof localStorage !== 'undefined') {
          localStorage.setItem(STORAGE_AGENT_KEY, this.selectedAgentId)
        }
      }
      this.renderAgentSelect()
      this.renderControls()
    } catch {
      // Daemon might still be coming up
    }
  }

  private async refreshActiveTabBadge(): Promise<void> {
    const tab = await getActiveTabContext()
    this.activeTabCtx = tab
    const badge = $('chat-tab-badge')
    const bar = $('chat-page-bar')
    if (badge) {
      if (tab?.url) {
        let host = ''
        try {
          host = new URL(tab.url).hostname
        } catch {}
        const cleanTitle = (tab.title || '').trim()
        let label = host || cleanTitle || tab.url
        if (host && cleanTitle && cleanTitle.toLowerCase() !== host.toLowerCase()) {
          label = `${host} · ${cleanTitle}`
        }
        badge.textContent = label.slice(0, 46)
        badge.title = `${cleanTitle ? `${cleanTitle}\n` : ''}${tab.url}${tab.tabId !== undefined ? `\nTab #${tab.tabId}` : ''}`
        bar?.classList.add('visible')
      } else {
        badge.textContent = ''
        badge.title = ''
        bar?.classList.remove('visible')
      }
    }
    this.renderAttachments()
  }

  private getEffectivePinnedKey(tab: AgentActiveTabContext | null): string | null {
    if (!tab?.pinnedSelector) return null
    return `${tab.tabId ?? ''}:${tab.pinnedSelector}`
  }

  private renderAttachments(): void {
    const box = $('chat-attachments')
    if (!box) return
    const t = MESSAGES[this.lang]
    const tab = this.activeTabCtx
    const pinnedKey = this.getEffectivePinnedKey(tab)
    const showPinned = Boolean(pinnedKey && pinnedKey !== this.dismissedPinnedKey)

    box.innerHTML = ''
    if (!showPinned || !tab?.pinnedSelector) {
      box.style.display = 'none'
      return
    }

    const chip = document.createElement('span')
    chip.className = 'chip allowed'
    const label = `${t.chatPinnedChip}: ${tab.pinnedSelector.slice(0, 36)}`
    chip.textContent = `⌖ ${label} `
    const rmBtn = document.createElement('button')
    rmBtn.type = 'button'
    rmBtn.textContent = '×'
    rmBtn.addEventListener('click', () => {
      this.dismissedPinnedKey = pinnedKey
      this.renderAttachments()
    })
    chip.appendChild(rmBtn)
    box.appendChild(chip)
    box.style.display = 'flex'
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
      opt.textContent = t.chatNotInstalled
      sel.appendChild(opt)
      return
    }
    for (const agent of this.agents) {
      const opt = document.createElement('option')
      opt.value = agent.id
      opt.disabled = !agent.available
      opt.textContent = agent.available
        ? `${agent.name}`
        : `${agent.name} (${t.chatNotInstalled})`
      if (agent.id === this.selectedAgentId) opt.selected = true
      sel.appendChild(opt)
    }
  }

  private renderControls(): void {
    const t = MESSAGES[this.lang]
    const newBtn = $('chat-new')
    if (newBtn) setButtonLabel(newBtn, t.chatNew)
    const refreshBtn = $('chat-refresh-agents')
    if (refreshBtn) refreshBtn.title = t.chatRefreshAgents

    const ctxBtn = $('chat-ctx-toggle')
    if (ctxBtn) {
      setButtonLabel(ctxBtn, t.chatContextLabel)
      ctxBtn.classList.toggle('active-pill', this.includePageContext)
    }

    const errBtn = $('chat-err-toggle')
    if (errBtn) {
      const issueCount = this.pageIssues.errors.length + this.pageIssues.failedRequests.length
      if (issueCount > 0) {
        errBtn.style.display = ''
        setButtonLabel(errBtn, `${t.chatAttachErrors} (${issueCount})`)
        errBtn.classList.toggle('active-pill', this.attachPageErrors)
      } else {
        this.attachPageErrors = false
        errBtn.style.display = 'none'
      }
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
    this.renderPermMenu()

    const sendBtn = $<HTMLButtonElement>('chat-send')
    if (sendBtn) {
      if (this.activeRunId) {
        setButtonLabel(sendBtn, t.chatStop)
        sendBtn.className = 'danger composer-send'
      } else {
        setButtonLabel(sendBtn, t.chatSend)
        sendBtn.className = 'primary composer-send'
      }
    }

    const hintEl = $('chat-hint')
    if (hintEl) hintEl.textContent = t.chatComposerHint

    const input = $<HTMLTextAreaElement>('chat-input')
    if (input) input.placeholder = t.chatPlaceholder

    const banner = $('chat-banner')
    if (banner) {
      if (!this.connected) {
        banner.style.display = ''
        banner.textContent = t.chatOfflineHint
      } else if (this.agentsLoaded && !this.agents.some((a) => a.available)) {
        banner.style.display = ''
        banner.textContent = t.chatNoAgents
      } else {
        banner.style.display = 'none'
        banner.textContent = ''
      }
    }
  }

  private renderPermMenu(): void {
    const menu = $('chat-perm-menu')
    if (!menu) return
    menu.style.display = this.permMenuOpen ? 'flex' : 'none'
    if (!this.permMenuOpen) return

    const t = MESSAGES[this.lang]
    menu.innerHTML = ''

    const head = document.createElement('div')
    head.className = 'perm-menu-head'
    head.textContent = t.chatPermMenuHeading
    menu.appendChild(head)

    const options: Array<{
      mode: AgentPermissionMode
      tone: string
      title: string
      desc: string
    }> = [
      {
        mode: 'browser-only',
        tone: 'tone-browser',
        title: t.chatPermOptBrowser,
        desc: t.chatPermDescBrowser,
      },
      {
        mode: 'ask',
        tone: 'tone-ask',
        title: t.chatPermOptAsk,
        desc: t.chatPermDescAsk,
      },
      {
        mode: 'auto',
        tone: 'tone-auto',
        title: t.chatPermOptAuto,
        desc: t.chatPermDescAuto,
      },
    ]

    for (const opt of options) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = `perm-opt${this.permissionMode === opt.mode ? ' active' : ''}`
      btn.dataset.mode = opt.mode

      const iconEl = document.createElement('span')
      iconEl.className = `perm-opt-icon ${opt.tone}`
      iconEl.innerHTML = PERM_ICONS[opt.mode]

      const bodyEl = document.createElement('span')
      bodyEl.className = 'perm-opt-body'
      const titleEl = document.createElement('span')
      titleEl.className = 'perm-opt-title'
      titleEl.textContent = opt.title
      const descEl = document.createElement('span')
      descEl.className = 'perm-opt-desc'
      descEl.textContent = opt.desc
      bodyEl.appendChild(titleEl)
      bodyEl.appendChild(descEl)

      const checkEl = document.createElement('span')
      checkEl.className = 'perm-opt-check'
      checkEl.innerHTML = PERM_CHECK_SVG

      btn.appendChild(iconEl)
      btn.appendChild(bodyEl)
      btn.appendChild(checkEl)

      btn.addEventListener('click', (ev) => {
        ;(ev as { stopPropagation?: () => void })?.stopPropagation?.()
        this.setPermissionMode(opt.mode)
      })
      menu.appendChild(btn)
    }
  }

  private updateSlashPopover(value: string): void {
    const pop = $('chat-slash-pop')
    if (!pop) return
    const trimmed = value.trimStart()
    if (!trimmed.startsWith('/') || trimmed.includes(' ') || this.shortcuts.length === 0) {
      pop.style.display = 'none'
      pop.innerHTML = ''
      return
    }
    const query = trimmed.slice(1).toLowerCase()
    const matches = this.shortcuts.filter((s) => s.name.toLowerCase().includes(query)).slice(0, 6)
    if (!matches.length) {
      pop.style.display = 'none'
      pop.innerHTML = ''
      return
    }
    pop.innerHTML = ''
    for (const sc of matches) {
      const btn = document.createElement('button')
      btn.className = 'slash-item'
      btn.type = 'button'
      btn.innerHTML = `<span class="ok">/${escapeHtml(sc.name)}</span>${sc.description ? `<span class="muted">${escapeHtml(sc.description)}</span>` : ''}`
      btn.addEventListener('click', () => {
        pop.style.display = 'none'
        const inp = $<HTMLTextAreaElement>('chat-input')
        if (inp) {
          inp.value = ''
          syncTextareaHeight(inp)
        }
        void this.runShortcutInline(sc.name)
      })
      pop.appendChild(btn)
    }
    pop.style.display = 'flex'
  }

  private async runShortcutInline(name: string): Promise<void> {
    const requestMessages = this.messages
    const tab = await getActiveTabContext()
    if (this.messages !== requestMessages) return
    const userMsg: ChatMessage = {
      id: `u_${Date.now()}`,
      role: 'user',
      text: `/${name}`,
      thinking: '',
      tools: [],
      permissions: [],
    }
    this.messages.push(userMsg)
    this.syncMessageDom(userMsg, { forceScroll: true })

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
    this.syncMessageDom(reply, { forceScroll: true })

    try {
      const res = await daemonFetchJson<{
        ok: boolean
        result?: { content?: Array<{ text?: string }>; isError?: boolean }
      }>('/api/shortcuts/run', {
        method: 'POST',
        body: { name, ...(tab?.tabId !== undefined ? { tabId: tab.tabId } : {}) },
      })
      const txt = res.result?.content?.map((c) => c.text ?? '').join('\n') || (res.ok ? 'OK' : 'Failed')
      reply.tools[0].status = res.ok ? 'ok' : 'error'
      reply.tools[0].output = txt
      reply.text = txt
      reply.streaming = false
    } catch (err) {
      reply.tools[0].status = 'error'
      reply.error = err instanceof Error ? err.message : String(err)
      reply.streaming = false
    }
    if (this.messages === requestMessages) {
      this.syncMessageDom(reply, { stickyScroll: true })
      this.persistCurrentConversation()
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
      void cancelAgentRun(rid)
    }
    const last = this.messages[this.messages.length - 1]
    if (last?.streaming) {
      last.streaming = false
      this.syncMessageDom(last, { stickyScroll: false })
      this.persistCurrentConversation()
    }
    this.renderControls()
  }

  private async sendFromInput(): Promise<void> {
    const input = $<HTMLTextAreaElement>('chat-input')
    const raw = input?.value.trim() || ''
    if (!raw || !this.connected || this.activeRunId) return
    const requestMessages = this.messages

    this.updateSlashPopover('')

    // Direct /shortcut execution if exact match
    if (raw.startsWith('/') && !raw.includes(' ')) {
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

    if (input) {
      input.value = ''
      syncTextareaHeight(input)
    }
    await this.refreshActiveTabBadge()
    // The user may have switched conversations while the page context was loading.
    if (this.messages !== requestMessages || this.activeRunId) return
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
    this.syncMessageDom(userMsg, { forceScroll: true })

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
    this.syncMessageDom(assistantMsg, { forceScroll: true })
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
      )
    } catch (err) {
      if (!abort.signal.aborted) {
        assistantMsg.error = err instanceof Error ? err.message : String(err)
      }
    } finally {
      assistantMsg.streaming = false
      if (this.activeRunId === runId) {
        this.activeRunId = null
        this.activeAbort = null
        this.renderControls()
        if (this.messages === requestMessages) {
          this.syncMessageDom(assistantMsg, { stickyScroll: true })
          this.persistCurrentConversation()
        }
      }
    }
  }

  /**
   * Applies a single normalized `AgentStreamEvent` to the target assistant message
   * and updates ONLY the affected DOM nodes in place (preserving open `<details>` state,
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
      msg.permissions.push({
        requestId: ev.requestId,
        title: ev.title,
        detail: ev.detail,
        options: ev.options,
      })
    } else if (ev.type === 'done') {
      if (ev.sessionId) this.sessionId = ev.sessionId
      if (ev.text && !msg.text) msg.text = ev.text
      msg.durationMs = ev.durationMs
      msg.streaming = false
    } else if (ev.type === 'error') {
      msg.error = ev.message
      msg.streaming = false
    }
    this.syncMessageDom(msg, { stickyScroll: true })
  }

  private resetMessagesDom(): void {
    const list = $('chat-messages')
    if (!list) return
    list.innerHTML = ''
    this.msgDomMap.clear()
    this.welcomeEl = null
    this.welcomeLang = null
    this.renderWelcomeIfEmpty()
  }

  private renderWelcomeIfEmpty(): void {
    if (this.messages.length > 0) return
    const list = $('chat-messages')
    if (!list) return
    if (this.welcomeEl && this.welcomeLang === this.lang && this.welcomeEl.parentNode === list) {
      return
    }
    list.innerHTML = ''
    const t = MESSAGES[this.lang]
    const chevronSvg =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>'
    const brandSvg =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76"/></svg>'
    const welcome = document.createElement('div')
    welcome.className = 'chat-welcome'
    welcome.innerHTML =
      `<div class="chat-welcome-head"><span class="chat-welcome-icon">${brandSvg}</span><div class="chat-welcome-title">${escapeHtml(t.chatWelcomeTitle)}</div></div>` +
      `<div class="chat-welcome-desc">${escapeHtml(t.chatWelcomeDesc)}</div>` +
      `<div class="chat-quick-prompts">` +
      `<button type="button" class="quick-chip" data-q="0"><span>${escapeHtml(t.chatPromptSummarize)}</span>${chevronSvg}</button>` +
      `<button type="button" class="quick-chip" data-q="1"><span>${escapeHtml(t.chatPromptDebug)}</span>${chevronSvg}</button>` +
      `<button type="button" class="quick-chip" data-q="2"><span>${escapeHtml(t.chatPromptOrganize)}</span>${chevronSvg}</button>` +
      `</div>`
    const presets = [t.chatPromptSummarize, t.chatPromptDebug, t.chatPromptOrganize]
    welcome.querySelectorAll<HTMLButtonElement>('.quick-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        const text = presets[Number(btn.dataset.q)]
        if (text) this.sendPromptText(text)
      })
    })
    list.appendChild(welcome)
    this.welcomeEl = welcome
    this.welcomeLang = this.lang
  }

  private createMessageDom(msg: ChatMessage, list: HTMLElement): MessageDomRefs {
    if (this.welcomeEl && this.welcomeEl.parentNode === list) {
      this.welcomeEl.remove()
      this.welcomeEl = null
      this.welcomeLang = null
    }

    const wrap = document.createElement('div')
    wrap.className = `chat-msg ${msg.role}`
    wrap.dataset.msgId = msg.id

    const bubble = document.createElement('div')
    bubble.className = `chat-bubble ${msg.role}`
    wrap.appendChild(bubble)
    list.appendChild(wrap)

    const refs: MessageDomRefs = {
      wrap,
      bubble,
      metaEl: null,
      thinkingDetails: null,
      thinkingSummaryEl: null,
      thinkingBodyEl: null,
      toolsBox: null,
      toolDoms: new Map(),
      permsBox: null,
      permDoms: new Map(),
      bodyEl: null,
      typingEl: null,
      errEl: null,
      saveBox: null,
      renderedMeta: '',
      renderedThinking: '',
      renderedThinkingLabel: '',
      renderedText: '',
      renderedError: '',
      renderedTyping: false,
      renderedSaveStepCount: 0,
    }
    this.msgDomMap.set(msg.id, refs)
    return refs
  }

  private syncMessageDom(
    msg: ChatMessage,
    scrollOpts: { forceScroll?: boolean; stickyScroll?: boolean } = {},
  ): void {
    const list = $('chat-messages')
    if (!list) return
    const shouldScroll =
      Boolean(scrollOpts.forceScroll) || (Boolean(scrollOpts.stickyScroll) && isNearBottom(list))

    const existing = this.msgDomMap.get(msg.id)
    const refs = existing ?? this.createMessageDom(msg, list)

    if (msg.role === 'user') {
      if (msg.text !== refs.renderedText) {
        refs.bubble.innerHTML = escapeHtml(msg.text).replace(/\n/g, '<br/>')
        refs.renderedText = msg.text
      }
      if (shouldScroll) list.scrollTop = list.scrollHeight
      return
    }

    const t = MESSAGES[this.lang]
    const bubble = refs.bubble

    // 1. Agent / duration meta header
    const metaText = [
      msg.agentName,
      msg.durationMs !== undefined ? `${(msg.durationMs / 1000).toFixed(1)}s` : '',
    ]
      .filter(Boolean)
      .join(' · ')
    if (metaText !== refs.renderedMeta) {
      if (metaText) {
        if (!refs.metaEl) {
          refs.metaEl = document.createElement('div')
          refs.metaEl.className = 'chat-meta'
          insertBeforeAnchor(bubble, refs.metaEl, [
            refs.thinkingDetails,
            refs.toolsBox,
            refs.permsBox,
            refs.bodyEl,
            refs.typingEl,
            refs.errEl,
          ])
        }
        refs.metaEl.textContent = metaText
      } else if (refs.metaEl) {
        refs.metaEl.remove()
        refs.metaEl = null
      }
      refs.renderedMeta = metaText
    }

    // 2. Collapsible thinking trace (preserves open/closed state across streaming chunks)
    if (msg.thinking) {
      if (!refs.thinkingDetails) {
        const det = document.createElement('details')
        det.className = 'chat-thinking'
        const summary = document.createElement('summary')
        const pre = document.createElement('pre')
        pre.className = 'chat-thinking-body'
        det.appendChild(summary)
        det.appendChild(pre)
        insertBeforeAnchor(bubble, det, [refs.toolsBox, refs.permsBox, refs.bodyEl, refs.typingEl, refs.errEl])
        refs.thinkingDetails = det
        refs.thinkingSummaryEl = summary
        refs.thinkingBodyEl = pre
      }
      if (refs.renderedThinkingLabel !== t.chatThinking && refs.thinkingSummaryEl) {
        refs.thinkingSummaryEl.textContent = t.chatThinking
        refs.renderedThinkingLabel = t.chatThinking
      }
      if (refs.renderedThinking !== msg.thinking && refs.thinkingBodyEl) {
        refs.thinkingBodyEl.textContent = msg.thinking
        refs.renderedThinking = msg.thinking
      }
    }

    // 3. Tool calls — each tool keeps its own <details> DOM node keyed by callId so .open never resets
    if (msg.tools.length > 0) {
      if (!refs.toolsBox) {
        refs.toolsBox = document.createElement('div')
        refs.toolsBox.className = 'chat-tools'
        insertBeforeAnchor(bubble, refs.toolsBox, [refs.permsBox, refs.bodyEl, refs.typingEl, refs.errEl])
      }
      for (const tool of msg.tools) {
        const icon = tool.status === 'running' ? '◌' : tool.status === 'ok' ? '✓' : '✕'
        const cls = tool.status === 'running' ? 'info' : tool.status === 'ok' ? 'ok' : 'error'
        const dur =
          tool.durationMs !== undefined
            ? ` (${tool.durationMs}ms)`
            : tool.status === 'running'
              ? ` ${t.chatRunningTool}`
              : ''
        const bodyParts = [
          tool.input !== undefined
            ? `Input:\n${typeof tool.input === 'string' ? tool.input : JSON.stringify(tool.input, null, 2)}`
            : '',
          tool.output ? `Output:\n${tool.output}` : '',
        ].filter(Boolean)
        const bodyText = bodyParts.join('\n\n')
        const sig = `${tool.status}|${tool.name}|${dur}|${bodyText}`

        let toolDom = refs.toolDoms.get(tool.callId)
        if (!toolDom) {
          const det = document.createElement('details')
          det.className = 'chat-tool'
          det.dataset.callId = tool.callId
          const summary = document.createElement('summary')
          const iconEl = document.createElement('span')
          const nameEl = document.createElement('span')
          nameEl.className = 'tool-name'
          const durEl = document.createElement('span')
          durEl.className = 'time'
          summary.append(iconEl, document.createTextNode(' '), nameEl, durEl)
          det.appendChild(summary)
          refs.toolsBox.appendChild(det)
          toolDom = { details: det, iconEl, nameEl, durEl, preEl: null, signature: '' }
          refs.toolDoms.set(tool.callId, toolDom)
        }

        if (toolDom.signature !== sig) {
          toolDom.iconEl.className = cls
          toolDom.iconEl.textContent = icon
          toolDom.nameEl.textContent = tool.name
          toolDom.durEl.textContent = dur
          if (bodyText) {
            if (!toolDom.preEl) {
              const pre = document.createElement('pre')
              pre.className = 'tool-detail'
              toolDom.details.appendChild(pre)
              toolDom.preEl = pre
            }
            toolDom.preEl.textContent = bodyText
          } else if (toolDom.preEl) {
            toolDom.preEl.remove()
            toolDom.preEl = null
          }
          toolDom.signature = sig
        }
      }
    }

    // 4. Interactive permission cards keyed by requestId
    if (msg.permissions.length > 0) {
      if (!refs.permsBox) {
        refs.permsBox = document.createElement('div')
        refs.permsBox.className = 'chat-perms'
        insertBeforeAnchor(bubble, refs.permsBox, [refs.bodyEl, refs.typingEl, refs.errEl])
      }
      for (const perm of msg.permissions) {
        let permDom = refs.permDoms.get(perm.requestId)
        if (!permDom) {
          const pCard = document.createElement('div')
          pCard.className = 'chat-perm-card'
          pCard.dataset.requestId = perm.requestId
          const head = document.createElement('div')
          head.className = 'entry-head'
          const titleEl = document.createElement('span')
          titleEl.className = 'info'
          titleEl.textContent = t.chatPermTitle
          head.appendChild(titleEl)
          const detailEl = document.createElement('div')
          detailEl.className = 'detail'
          detailEl.innerHTML =
            `<strong>${escapeHtml(perm.title)}</strong>` +
            (perm.detail ? `<br/><code>${escapeHtml(perm.detail)}</code>` : '')
          const actionsEl = document.createElement('div')
          actionsEl.className = 'chat-perm-actions'
          pCard.append(head, detailEl, actionsEl)
          refs.permsBox.appendChild(pCard)
          permDom = {
            card: pCard,
            titleEl,
            actionsEl,
            renderedResolved: '__INIT__',
            renderedLang: this.lang,
          }
          refs.permDoms.set(perm.requestId, permDom)
        }

        if (permDom.renderedResolved !== perm.resolvedLabel || permDom.renderedLang !== this.lang) {
          permDom.titleEl.textContent = t.chatPermTitle
          permDom.actionsEl.innerHTML = ''
          if (perm.resolvedLabel) {
            const span = document.createElement('span')
            span.className = 'muted'
            span.textContent = `${t.chatPermResolved}: ${perm.resolvedLabel}`
            permDom.actionsEl.appendChild(span)
          } else {
            for (const opt of perm.options) {
              const btn = document.createElement('button')
              btn.type = 'button'
              btn.className = opt.kind === 'deny' ? 'danger' : 'primary'
              btn.textContent = opt.label || (opt.kind === 'deny' ? t.chatPermDeny : t.chatPermAllow)
              btn.addEventListener('click', () => {
                perm.resolvedLabel = btn.textContent || opt.id
                this.syncMessageDom(msg, { stickyScroll: false })
                void submitAgentPermission({
                  requestId: perm.requestId,
                  optionId: opt.id,
                  allow: opt.kind !== 'deny',
                })
              })
              permDom.actionsEl.appendChild(btn)
            }
          }
          permDom.renderedResolved = perm.resolvedLabel
          permDom.renderedLang = this.lang
        }
      }
    }

    // 5. Assistant Markdown body (updated only when text changes)
    if (msg.text !== refs.renderedText) {
      if (msg.text) {
        if (!refs.bodyEl) {
          refs.bodyEl = document.createElement('div')
          refs.bodyEl.className = 'chat-text'
          insertBeforeAnchor(bubble, refs.bodyEl, [refs.typingEl, refs.errEl])
        }
        refs.bodyEl.innerHTML = renderMarkdownSafe(msg.text)
      } else if (refs.bodyEl) {
        refs.bodyEl.remove()
        refs.bodyEl = null
      }
      refs.renderedText = msg.text
    }

    // 6. Streaming typing placeholder
    const showTyping = Boolean(msg.streaming && !msg.text && !msg.thinking && msg.tools.length === 0)
    if (showTyping !== refs.renderedTyping) {
      if (showTyping) {
        if (!refs.typingEl) {
          refs.typingEl = document.createElement('div')
          refs.typingEl.className = 'muted'
          refs.typingEl.textContent = '…'
          insertBeforeAnchor(bubble, refs.typingEl, [refs.errEl])
        }
      } else if (refs.typingEl) {
        refs.typingEl.remove()
        refs.typingEl = null
      }
      refs.renderedTyping = showTyping
    }

    // 7. Error block
    const errText = msg.error ?? ''
    if (errText !== refs.renderedError) {
      if (errText) {
        if (!refs.errEl) {
          refs.errEl = document.createElement('div')
          refs.errEl.className = 'detail error'
          insertBeforeAnchor(bubble, refs.errEl, [refs.saveBox])
        }
        refs.errEl.textContent = errText
      } else if (refs.errEl) {
        refs.errEl.remove()
        refs.errEl = null
      }
      refs.renderedError = errText
    }

    // 8. One-click promote replayable browser tool steps from this turn into a reusable /shortcut
    const replaySteps = !msg.streaming ? extractReplayStepsFromChatTools(msg.tools) : []
    if (replaySteps.length !== refs.renderedSaveStepCount) {
      if (replaySteps.length > 0 && !refs.saveBox) {
        const box = document.createElement('div')
        box.className = 'chat-actions-row'
        const openBtn = document.createElement('button')
        openBtn.type = 'button'
        openBtn.className = 'fmt-btn chat-save-shortcut-btn'
        openBtn.textContent = `${t.saveAsShortcut} (${replaySteps.length})`

        const formRow = document.createElement('div')
        formRow.className = 'chat-save-inline'
        formRow.style.display = 'none'
        const nameInp = document.createElement('input')
        nameInp.type = 'text'
        nameInp.placeholder = t.shortcutNamePh
        const saveBtn = document.createElement('button')
        saveBtn.type = 'button'
        saveBtn.className = 'fmt-btn primary'
        saveBtn.textContent = t.save
        const statusEl = document.createElement('div')
        statusEl.className = 'form-error'

        openBtn.addEventListener('click', () => {
          const opening = formRow.style.display === 'none'
          formRow.style.display = opening ? 'flex' : 'none'
          statusEl.style.display = 'none'
          if (opening) nameInp.focus?.()
        })

        const doSave = async () => {
          const curLang = MESSAGES[this.lang]
          const scName = nameInp.value.trim()
          const latestSteps = extractReplayStepsFromChatTools(msg.tools)
          if (!scName || !latestSteps.length) {
            statusEl.textContent = curLang.shortcutNamePh
            statusEl.style.display = 'block'
            return
          }
          statusEl.style.display = 'none'
          try {
            await daemonFetchJson('/api/shortcuts', {
              method: 'POST',
              body: { name: scName, description: 'Saved from AI Chat', steps: latestSteps },
            })
            formRow.style.display = 'none'
            nameInp.value = ''
            openBtn.textContent = curLang.shortcutSaved
            void this.refreshShortcuts()
            setTimeout(() => {
              openBtn.textContent = `${MESSAGES[this.lang].saveAsShortcut} (${latestSteps.length})`
            }, 1500)
          } catch (err) {
            statusEl.textContent = err instanceof Error ? err.message : String(err)
            statusEl.style.display = 'block'
          }
        }

        saveBtn.addEventListener('click', () => void doSave())
        nameInp.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            void doSave()
          }
        })

        formRow.append(nameInp, saveBtn)
        box.append(openBtn, formRow, statusEl)
        bubble.appendChild(box)
        refs.saveBox = box
      } else if (replaySteps.length === 0 && refs.saveBox) {
        refs.saveBox.remove()
        refs.saveBox = null
      }
      refs.renderedSaveStepCount = replaySteps.length
    }

    if (shouldScroll) {
      list.scrollTop = list.scrollHeight
    }
  }
}
