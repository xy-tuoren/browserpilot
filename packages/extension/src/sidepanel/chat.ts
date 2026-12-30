import {
  safeTaskLabel,
  type AgentActiveTabContext,
  type AgentPermissionMode,
  type AgentPermissionOption,
  type AgentStreamEvent,
  type DetectedAgentInfo,
  type ExtensionLanguage,
} from '@browserpilot/protocol'
import { fetchFlowPreviews, hostOf, type FlowPreview, type PanelRun } from './flow-model.js'
import { actionLabel, runMessage } from './flow-copy.js'
import { offerRepair } from './components/CopyFlow.js'
import { suggestShortcut } from './shortcut-editor.js'
import { PanelFlows } from './flows.js'
import { lastAgentId, permissionKey, readAgentPermission, rememberAgentId, saveAgentPermission } from './agent-preferences.js'
import { displayLabel, pageLabel } from '../page-label.js'
import { MESSAGES } from '../i18n.js'
import {
  cancelAgentRun,
  DaemonHttpError,
  daemonFetchJson,
  fetchDetectedAgents,
  getDaemonConnection,
  safeSendMessage,
  getActiveTabContext,
  getChosenPage,
  streamDaemonChat,
  submitAgentPermission,
} from './api.js'
import {
  archivedPermission,
  extractAgentQuestions,
  filterAgentsForPicker,
  isNearBottom,
  isQuestionTool,
  MAX_CONVERSATIONS,
  PERM_ICONS,
  readStoredConversations,
  redactShortcutTools,
  setButtonLabel,
  splitAgentDisplayName,
  syncTextareaHeight,
  writeStoredConversations,
  type AgentStatus,
  type ChatMessage,
  type ChatPermissionItem,
  type PageIssuesSummary,
  type PersistedConversation,
} from './chat-utils.js'
import { choose, confirmAction } from './components/PanelDialog.js'
import { choosePage, type PageChoice } from './components/TabActions.js'
import { questionPage, rememberQuestion } from './question-context.js'
import { ChatDrafts } from './chat-drafts.js'
import { earlierActions, taskTitle, updateAgentActions, type AgentTask } from './task-model.js'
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
  private connecting = false
  private agents: DetectedAgentInfo[] = []
  private shortcuts: FlowPreview[] = []
  private selectedAgentId = lastAgentId()
  private conversations: PersistedConversation[] = []
  private currentConvId: string | null = null
  private readonly drafts = new ChatDrafts()
  private sessionId: string | undefined
  private messages: ChatMessage[] = []
  private activeAbort: AbortController | null = null
  private activeRunId: string | null = null
  private pageChoice: PageChoice = 'follow'
  private tabRequest = 0
  private inspection?: { run: PanelRun; previous: PageChoice; draft: string }
  private get includePageContext() { return (this.inspection?.previous ?? this.pageChoice) !== 'omit' }

  private endInspection(restoreDraft = false) {
    if (!this.inspection) return
    const { previous, draft } = this.inspection
    this.inspection = undefined
    this.pageChoice = previous === 'omit' ? 'omit' : 'follow'
    if (restoreDraft) {
      this.pageChoice = previous
      const input = $<HTMLTextAreaElement>('chat-input')
      if (input) { input.value = draft; syncTextareaHeight(input) }
      void this.refreshActiveTabBadge()
    }
  }
  private attachPageErrors = false
  private permissionMode: AgentPermissionMode = 'browser-only'
  private permissionSaveFailed = false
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
  private draftIssue?: 'command' | 'page'
  private creatingShortcut = false

  constructor(private readonly flows = new PanelFlows(), private readonly openAgents?: () => void) {
    this.flows.stopChat = task => void this.takeOver(task)
    this.flows.archivedTitle = task => {
      const conversation = this.conversations.find(conv => conv.id === task.conversationId)
      const reply = conversation?.messages.findIndex(msg => msg.id === task.replyId) ?? -1
      const instructionId = conversation?.messages[reply]?.instructionId
      const prior = instructionId ? conversation?.messages.find(msg => msg.id === instructionId) : conversation?.messages[reply - 1]
      return prior?.role === 'user' ? taskTitle(prior.text, this.lang) : undefined
    }
    this.flows.openChat = task => {
      if (this.activeRunId && this.activeRunId !== task.runId) return
      if (this.currentConvId !== task.conversationId) this.switchConversation(task.conversationId)
      $('tab-chat')?.click()
      if (this.messages.at(-1)?.id === task.replyId) {
        $('chat-pending')?.querySelector<HTMLButtonElement>('.chat-q-resume')?.click()
        const title = $('chat-pending')?.querySelector<HTMLElement>('.chat-q-prompt')
        title?.focus({ preventScroll: true })
      }
      const list = $('chat-messages')
      const reply = list?.querySelector<HTMLElement>('[data-msg-id="' + task.replyId + '"]')
      if (reply) reply.scrollIntoView({ block: 'nearest' })
      else if (list) list.scrollTop = list.scrollHeight
    }
    this.flows.onBusyChange = () => {
      this.renderControls()
      if (!this.messages.length) this.renderMessages()
    }
  }

  init(): void {
    if (this.initialized) return
    this.initialized = true
    $('chat-flow-cancel')?.addEventListener('click', () => {
      if (this.activeRunId) return
      this.endInspection(true)
      this.draftIssue = undefined
      this.creatingShortcut = false
      this.renderControls()
      this.renderMessages()
      $('chat-input')?.focus()
    })

    $<HTMLSelectElement>('chat-agent')?.addEventListener('change', () => {
      const sel = $<HTMLSelectElement>('chat-agent')
      if (sel && sel.value !== this.selectedAgentId) {
        this.selectAgent(sel.value)
        this.renderControls()
        this.persistCurrentConversation()
      }
    })

    window.addEventListener('storage', (event) => {
      if (event.key !== null && event.key !== permissionKey(this.selectedAgentId)) return
      this.permissionMode = readAgentPermission(this.selectedAgent)
      this.permissionSaveFailed = false
      this.renderControls()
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
      $('tab-chat')?.click()
    })

    $('chat-del-conv')?.addEventListener('click', async () => {
      const id = this.currentConvId
      if (!id || this.activeRunId) return
      const zh = this.lang === 'zh'
      const label = this.conversations.find(c => c.id === id)?.title ?? ''
      if (await confirmAction(zh, zh ? '删除当前对话？' : 'Delete this chat?', label, zh ? '确认删除' : 'Delete')) {
        this.deleteConversation(id)
      }
    })

    $('chat-refresh-agents')?.addEventListener('click', () => {
      void this.loadAgentsAndShortcuts(true)
    })

    $('chat-new')?.addEventListener('click', () => {
      if (this.activeRunId) return
      this.startNewConversation()
      $('tab-chat')?.click()
      $('chat-input')?.focus()
    })

    for (const id of ['chat-ctx-toggle', 'chat-select-target']) {
      $(id)?.addEventListener('click', async () => {
        if (this.activeRunId) return
        const choice = await choosePage(this.lang === 'zh', this.pageChoice)
        if (!choice || this.activeRunId) return
        this.pageChoice = choice
        this.draftIssue = undefined
        this.attachPageErrors = false
        await this.refreshActiveTabBadge()
        if (!this.messages.length) this.renderMessages()
        $('chat-input')?.focus()
      })
    }
    $('chat-debug')?.addEventListener('click', () => void this.insertSuggestion(MESSAGES[this.lang].chatPromptDebug))
    const updateTab = () => void this.refreshActiveTabBadge()
    if (typeof chrome !== 'undefined') {
      chrome.tabs?.onActivated?.addListener(updateTab)
      chrome.tabs?.onRemoved?.addListener(updateTab)
      chrome.tabs?.onUpdated?.addListener((id, change, tab) => {
        if ((tab.active || id === this.activeTabCtx?.tabId) && (change.url || change.title || change.status === 'complete')) updateTab()
      })
    }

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
        this.setPermissionMode(order[nextIdx])
        return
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
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault()
        if (!this.activeRunId) void this.sendFromInput()
      }
    })
    input?.addEventListener('input', () => {
      if (this.agentRequested || this.draftIssue) {
        this.agentRequested = false
        this.draftIssue = undefined
        this.renderControls()
      }
      this.syncSendState()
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
    if (this.messages.length === 0 && stored.activeConversationId !== null) {
      const target =
        this.conversations.find((c) => c.id === stored.activeConversationId) ?? this.conversations[0]
      if (target) {
        this.loadConversationIntoView(target)
      }
    }
    this.renderHistorySelect()
    this.flows.refreshArchivedChats()
  }

  private switchDraft(to: string | null): void {
    const input = $<HTMLTextAreaElement>('chat-input')
    if (!input || to === this.currentConvId) return
    const draft = this.drafts.switch(this.currentConvId, to, {
      text: this.inspection?.draft ?? input.value,
      page: this.inspection?.previous ?? this.pageChoice,
      createShortcut: this.creatingShortcut,
    })
    this.endInspection()
    this.pageChoice = draft.page
    this.creatingShortcut = draft.createShortcut
    this.attachPageErrors = false
    this.agentRequested = false
    this.draftIssue = undefined
    this.updateSlashPopover('')
    input.value = draft.text
    syncTextareaHeight(input)
    void this.refreshActiveTabBadge()
  }

  startNewConversation(): void {
    this.stopCurrentRun()
    this.switchDraft(null)
    this.endInspection()
    this.draftIssue = undefined
    this.currentConvId = null
    this.sessionId = undefined
    this.messages = []
    this.renderControls()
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
    this.flows.forgetChat(convId)
    if (this.currentConvId === convId) {
      if (this.conversations.length > 0) {
        this.loadConversationIntoView(this.conversations[0])
      } else {
        this.switchDraft(null)
        this.currentConvId = null
        this.sessionId = undefined
        this.messages = []
        this.renderControls()
        this.renderMessages()
      }
    }
    this.drafts.forget(convId)
    this.renderHistorySelect()
    void writeStoredConversations({
      activeConversationId: this.currentConvId,
      conversations: this.conversations,
    })
  }

  private loadConversationIntoView(conv: PersistedConversation): void {
    this.switchDraft(conv.id)
    this.endInspection()
    this.currentConvId = conv.id
    // History and CLI discovery load independently. Remember the intended agent
    // even when its executable has not yet been resolved.
    if (conv.agentId && (this.agentStatus === 'loading' || this.agents.some(a => a.id === conv.agentId && a.available))) {
      this.selectAgent(conv.agentId)
      this.renderAgentSelect()
    }
    this.sessionId = !conv.agentId || conv.agentId === this.selectedAgentId ? conv.sessionId : undefined
    this.renderControls()
    this.messages = conv.messages.map((m) => ({
      ...m,
      // An archived prompt without a verified target can still be edited as a
      // draft. It must not silently continue on whichever tab happens to be open.
      ...(m.role === 'assistant' && { questionContext: m.questionContext ?? null }),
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
      for (const old of this.conversations.splice(MAX_CONVERSATIONS)) this.drafts.forget(old.id)
    }
    this.renderHistorySelect()
    void writeStoredConversations({
      activeConversationId: this.currentConvId,
      conversations: this.conversations,
    })
  }

  private renderHistorySelect(): void {
    // The transcript survives a worker restart and clearing "Recent tasks".
    // Only a chat's latest unanswered turn can have a live reply button.
    const pending = this.conversations.flatMap(conv => {
      const msg = conv.messages.at(-1)
      const context = msg?.questionContext
      if (!context || msg?.role !== 'assistant' || msg.streaming || msg.error || msg.interrupted || msg.cancelled) return []
      const prompt = extractAgentQuestions(msg)
      if (!prompt) return []
      const instruction = conv.messages.find(m => m.id === msg.instructionId && m.role === 'user')
      return [{
        runId: context.runId, conversationId: conv.id, replyId: msg.id, agent: msg.agentName,
        title: taskTitle(instruction?.text ?? '', this.lang), questions: prompt.questions.length,
      }]
    })
    this.flows.setPendingReplies(pending)
    $('chat-section')?.classList.toggle('offline-welcome', !this.connected && !this.connecting && !this.messages.length && !this.conversations.length)
    const row = $('chat-history-row')
    const sel = $<HTMLSelectElement>('chat-history')
    const delBtn = $('chat-del-conv')
    if (!row || !sel) return
    row.hidden = this.conversations.length === 0
    const t = MESSAGES[this.lang]
    sel.setAttribute('aria-label', this.lang === 'zh' ? '历史对话' : 'Chat history')
    sel.disabled = !!this.activeRunId
    if (delBtn) {
      setButtonLabel(delBtn, t.chatDeleteConv)
      delBtn.hidden = !this.currentConvId
    }
    if (row.hidden) return
    sel.innerHTML = ''

    const freshOpt = document.createElement('option')
    freshOpt.value = ''
    freshOpt.textContent = t.chatNew
    freshOpt.dataset.label = t.chatNew
    freshOpt.dataset.icon = 'plus'
    freshOpt.dataset.dividerAfter = 'true'
    if (!this.currentConvId) freshOpt.selected = true
    sel.appendChild(freshOpt)

    for (const conv of this.conversations) {
      const opt = document.createElement('option')
      opt.value = conv.id
      opt.textContent = `${conv.title} (${conv.messages.length})`
      opt.dataset.label = conv.title
      opt.dataset.badge = pending.some(reply => reply.conversationId === conv.id)
        ? this.lang === 'zh' ? '待回答' : 'Reply' : String(conv.messages.length)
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

  onStateChanged(lang: ExtensionLanguage, connected: boolean, issues?: PageIssuesSummary, connecting = false): void {
    this.flows.setLanguage(lang)
    const langChanged = this.lang !== lang
    const connectionChanged = this.connected !== connected || this.connecting !== connecting
    const reconnected = connectionChanged && connected
    this.lang = lang
    this.connected = connected
    this.connecting = connecting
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
    if (this.connected) void this.refreshShortcuts()
    if (this.connected && this.agentStatus === 'failed') {
      void this.loadAgentsAndShortcuts(false)
    }
  }

  async refreshShortcuts(): Promise<void> {
    if (!this.connected) return
    try {
      const request = ++this.shortcutRequest
      const shortcuts = await fetchFlowPreviews()
      if (request === this.shortcutRequest) {
        this.shortcuts = shortcuts
        const input = $<HTMLTextAreaElement>('chat-input')
        if (input?.value.startsWith('/')) this.updateSlashPopover(input.value)
      }
    } catch {}
  }

  prepareShortcut(run?: PanelRun, page?: AgentActiveTabContext): void {
    const input = $<HTMLTextAreaElement>('chat-input')
    if (!input || this.activeRunId || this.flows.busy) return
    if (!run && !input.value.trim() && this.messages.length) this.startNewConversation()
    if (run) {
      if (!page?.url || !(run.checkedPage ?? run.target).pageDigest) return
      const step = run.flow.steps[run.completed]
      const label = step ? actionLabel(step.action, this.lang) : ''
      const name = '/' + run.flow.name
      const target = step?.detail && /^#[a-zA-Z_][\w-]{0,63}$/.test(step.detail) ? ' ' + step.detail : ''
      const detail = runMessage(run, this.lang, false)
      const number = (run.recheckIndex ?? run.completed) + 1
      const prompt = this.lang === 'zh'
        ? `请排查 ${name} 第 ${number} 步「${label}${target}」失败的原因。\n${detail}\n请给出修复建议，不要重跑或重复提交。`
        : `Inspect ${name}, step ${number} (${label}${target}).\n${detail}\nPropose a fix. Do not replay or resubmit.`
      const draft = input.value
      void this.insertSuggestion(prompt, () => {
        this.creatingShortcut = false
        this.inspection = { run, previous: this.inspection?.previous ?? this.pageChoice, draft }
        this.pageChoice = page
        this.activeTabCtx = page
        this.attachPageErrors = false
        this.permMenuOpen = false
        void this.refreshActiveTabBadge()
        this.renderMessages()
      })
      return
    }
    this.endInspection(true)
    this.creatingShortcut = true
    this.renderControls()
    this.renderMessages()
    input.focus()
  }

  /** Suggestions are editable drafts. Only explicit submissions call sendFromInput. */
  async insertSuggestion(prompt: string, onInsert?: () => void): Promise<void> {
    const input = $<HTMLTextAreaElement>('chat-input')
    if (!input || this.activeRunId) return
    const original = input.value
    const messages = this.messages
    if (original.trim() && original !== prompt) {
      const zh = this.lang === 'zh'
      const action = await choose(zh ? '输入框已有草稿' : 'You have an unsent draft',
        zh ? '保留原稿' : 'Keep draft', [
          { id: 'append', label: zh ? '追加到草稿' : 'Append to draft' },
          { id: 'replace', label: zh ? '替换为新指令' : 'Replace draft' },
        ], { description: prompt, className: 'draft-choice' })
      if (!action || messages !== this.messages || input.value !== original || this.activeRunId) {
        input.focus()
        return
      }
      if (action === 'append') prompt = original + '\n' + prompt
    }
    onInsert?.()
    input.value = prompt
    this.agentRequested = false
    this.draftIssue = undefined
    this.updateSlashPopover('')
    syncTextareaHeight(input)
    this.renderControls()
    input.focus()
    input.setSelectionRange(input.value.length, input.value.length)
  }

  sendPromptText(prompt: string): void {
    const input = $<HTMLTextAreaElement>('chat-input')
    if (!input) return
    input.value = prompt
    this.syncSendState()
    this.updateSlashPopover('')
    if (!this.activeRunId) void this.sendFromInput()
  }

  private get selectedAgent(): DetectedAgentInfo | undefined {
    return this.agents.find(a => a.available && a.id === this.selectedAgentId)
  }

  private selectAgent(id: string): void {
    if (id !== this.selectedAgentId) this.sessionId = undefined
    this.selectedAgentId = id
    this.permissionMode = readAgentPermission(this.selectedAgent)
    this.permissionSaveFailed = false
    this.permMenuOpen = false
    rememberAgentId(id)
  }

  getPermissionMode(): AgentPermissionMode {
    return this.permissionMode
  }

  setPermissionMode(mode: AgentPermissionMode): void {
    const agent = this.selectedAgent
    this.permissionSaveFailed = !!agent && !saveAgentPermission(agent, mode)
    this.permissionMode = mode
    this.permMenuOpen = this.permissionSaveFailed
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
    if (available.length) {
      this.selectAgent(this.selectedAgent?.id ?? available[0].id)
    } else {
      // A temporary discovery failure must not replace the user's agent choice.
      this.permissionMode = 'browser-only'
      this.permMenuOpen = false
      this.permissionSaveFailed = false
    }
    this.renderAgentSelect()
    this.renderControls()
    if (!this.messages.length) this.renderMessages()
  }

  private async refreshActiveTabBadge(): Promise<void> {
    if (this.activeRunId) return
    const id = ++this.tabRequest
    const choice = this.pageChoice
    const tab = await (typeof choice === 'object' ? getChosenPage(choice) : getActiveTabContext())
    if (this.activeRunId || id !== this.tabRequest) return
    if (tab?.tabId !== this.activeTabCtx?.tabId || tab?.url !== this.activeTabCtx?.url) this.attachPageErrors = false
    const hostChanged = hostOf(this.activeTabCtx?.url) !== hostOf(tab?.url)
    this.activeTabCtx = tab
    if (!this.messages.length && hostChanged) this.renderMessages()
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
        const selected = typeof this.pageChoice === 'object'
        badge.textContent = (selected ? this.lang === 'zh' ? '指定 · ' : 'Selected · ' : '') + label.slice(0, 64)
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
    const showPinned = Boolean(this.includePageContext && pinnedKey && pinnedKey !== this.dismissedPinnedKey)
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
    if (!this.includePageContext || !this.attachPageErrors || this.activeTabCtx?.tabId === undefined) return ''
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
      opt.textContent = this.connecting ? t.statusConnecting : !this.connected ? t.statusOffline : this.agentStatus === 'loading' ? '…'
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

  private syncSendState(): void {
    const button = $<HTMLButtonElement>('chat-send')
    if (!button) return
    // A running conversation uses the same control for Stop, even with an empty draft.
    const blank = !$<HTMLTextAreaElement>('chat-input')?.value.trim()
    button.disabled = !this.activeRunId && (blank || !this.connected || this.flows.busy)
  }

  private renderControls(): void {
    const t = MESSAGES[this.lang]
    const zh = this.lang === 'zh'
    const newBtn = $<HTMLButtonElement>('chat-new')
    if (newBtn) {
      setButtonLabel(newBtn, t.chatNew)
      newBtn.title = t.chatNew
      newBtn.disabled = !!this.activeRunId
    }
    const remove = $<HTMLButtonElement>('chat-del-conv')
    if (remove) remove.disabled = !!this.activeRunId
    const pick = $<HTMLButtonElement>('sp-pick')
    if (pick) pick.disabled = !!this.activeRunId || this.pageChoice !== 'follow'
    for (const id of ['chat-ctx-toggle', 'chat-select-target', 'chat-debug']) {
      const button = $<HTMLButtonElement>(id)
      if (button) button.disabled = !!this.activeRunId || !!this.inspection
    }
    const refreshBtn = $('chat-refresh-agents')
    if (refreshBtn) {
      refreshBtn.title = t.chatRefreshAgents
      refreshBtn.setAttribute('aria-label', t.chatRefreshAgents)
    }

    const ctxBtn = $('chat-ctx-toggle')
    if (ctxBtn) {
      const label = !this.includePageContext ? (zh ? '未附带网页信息' : 'No page context')
        : typeof this.pageChoice === 'object' ? zh ? '指定网页已变化，请重选' : 'Page changed. Reselect'
        : zh ? '选择可操作的网页' : 'Choose a web page'
      setButtonLabel(ctxBtn, label)
      ctxBtn.classList.toggle('active-pill', this.includePageContext)
      const page = this.includePageContext && $('chat-tab-badge')?.textContent
      ctxBtn.title = page ? t.chatContextLabel + ' · ' + page : label
      ctxBtn.setAttribute('aria-label', ctxBtn.title)
    }

    const errBtn = $('chat-err-toggle')
    if (errBtn) {
      const tabId = this.activeTabCtx?.tabId
      const relevantErrs = this.pageIssues.errors.filter((e) => tabId === undefined || e.tabId === tabId)
      const relevantNets = this.pageIssues.failedRequests.filter((n) => tabId === undefined || n.tabId === tabId)
      const issueCount = relevantErrs.length + relevantNets.length
      if (issueCount > 0 && this.includePageContext) {
        errBtn.style.display = ''
        setButtonLabel(errBtn, `${t.chatAttachErrors} (${issueCount})`)
      } else {
        this.attachPageErrors = false
        errBtn.style.display = 'none'
      }
      errBtn.classList.toggle('active-pill', this.attachPageErrors)
      errBtn.setAttribute('aria-pressed', String(this.attachPageErrors))
    }

    const shownMode = this.inspection ? 'browser-only' : this.permissionMode
    const localBtn = $('chat-local-toggle')
    if (localBtn) {
      const chipLabel = this.inspection ? zh ? '只读' : 'Read only' :
        shownMode === 'auto'
          ? t.chatPermChipAuto
          : shownMode === 'ask'
            ? t.chatPermChipAsk
            : t.chatPermChipBrowser
      const chipTip =
        shownMode === 'auto'
          ? t.chatPermDescAuto
          : shownMode === 'ask'
            ? t.chatPermDescAsk
            : t.chatPermDescBrowser
      setButtonLabel(localBtn, chipLabel)
      localBtn.title = chipTip
      localBtn.toggleAttribute('disabled', !!this.inspection)
      localBtn.setAttribute?.('aria-expanded', String(this.permMenuOpen))
      localBtn.classList.toggle('mode-browser', shownMode === 'browser-only')
      localBtn.classList.toggle('mode-ask', shownMode === 'ask')
      localBtn.classList.toggle('mode-auto', shownMode === 'auto')
      localBtn.classList.toggle('danger', shownMode === 'auto')
      localBtn.classList.remove('active-pill', 'perm-safe')
    }
    const permIcon = $('chat-perm-icon')
    if (permIcon) {
      permIcon.innerHTML = PERM_ICONS[shownMode]
    }
    const menu = $('chat-perm-menu')
    if (menu) {
      renderPermissionMenu(menu, {
        lang: this.lang,
        open: this.permMenuOpen,
        currentMode: this.permissionMode,
        persistence: this.permissionSaveFailed ? 'failed' : this.selectedAgent ? 'agent' : 'temporary',
        onSelect: (mode) => this.setPermissionMode(mode),
      })
    }

    const sendBtn = $<HTMLButtonElement>('chat-send')
    if (sendBtn) {
      this.syncSendState()
      const label = this.activeRunId ? t.chatStop : this.flows.busy ? t.wfRunning : t.chatSend
      setButtonLabel(sendBtn, label)
      sendBtn.title = label
      sendBtn.setAttribute('aria-label', label)
      sendBtn.className = this.activeRunId ? 'danger composer-send' : 'primary composer-send'
    }

    const intent = $('chat-flow-intent')
    if (intent) {
      intent.hidden = !this.creatingShortcut && !this.inspection
      intent.querySelector('span')!.textContent = this.inspection
        ? zh ? '只读排查 · 仅查看原网页，不重跑' : 'Read only · Original page · No replay'
        : this.lang === 'zh'
        ? '创建快捷流 · AI 操作一次，完成后确认保存' : 'Create a flow · Review and save after AI finishes'
      const exit = $<HTMLButtonElement>('chat-flow-cancel')
      if (exit) {
        exit.disabled = !!this.activeRunId
        exit.title = this.inspection ? zh ? '退出排查' : 'Exit inspection' : zh ? '退出创建' : 'Exit flow creation'
        exit.setAttribute('aria-label', exit.title)
      }
    }
    const launch = $<HTMLButtonElement>('wf-create-ai')
    if (launch) launch.disabled = !!this.activeRunId || this.flows.busy

    const hintEl = $('chat-hint')
    if (hintEl) hintEl.textContent = t.chatComposerHint

    const input = $<HTMLTextAreaElement>('chat-input')
    if (input) {
      input.placeholder = this.connecting
        ? zh ? '可以先写任务，连接后再发送' : 'Draft a task while connecting'
        : !this.connected
        ? this.lang === 'zh' ? '重连后即可发送' : 'Reconnect to send'
        : this.agentStatus === 'missing' || this.agentStatus === 'failed'
          ? this.lang === 'zh' ? '输入 / 运行快捷流，或先设置 Agent' : 'Type / for flows or set up an agent'
          : this.creatingShortcut
            ? this.lang === 'zh' ? '描述要重复的任务，例如筛选待处理订单并核对数量' : 'Describe the task, e.g. filter pending orders and check the count'
            : t.chatPlaceholder
    }

    const banner = $('chat-banner')
    if (banner) {
      banner.classList.toggle('is-help', this.connected || this.connecting)
      if (this.draftIssue && this.connected) {
        banner.style.display = ''
        banner.textContent = this.draftIssue === 'page' ? t.wfTargetMissing
          : zh ? '未找到这条快捷流。请检查命令或打开快捷流列表。' : 'Flow not found. Check the command or open Flows.'
      } else if (!this.messages.length && !this.agentRequested) {
        banner.style.display = 'none'
        banner.textContent = ''
      } else if (!this.connected) {
        banner.style.display = ''
        banner.textContent = this.connecting
          ? zh ? '正在连接本地服务，草稿已保留。' : 'Connecting to BrowserPilot. Your draft is safe.'
          : t.chatOfflineHint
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
          this.syncSendState()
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
    if (this.currentConvId) this.drafts.forget(this.currentConvId)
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

    const selection = this.pageChoice
    try {
      const txt = await this.flows.runFromChat(flow, this.activeTabCtx, typeof selection === 'object')
      reply.tools[0].status = 'ok'
      reply.tools[0].output = txt
      reply.text = txt !== MESSAGES[this.lang].wfRanOk ? txt : this.lang === 'zh'
        ? `已完成 /${name} 的 ${flow.steps.length} 步操作。`
        : `Completed /${name} (${flow.steps.length} ${flow.steps.length === 1 ? 'step' : 'steps'}).`
      reply.streaming = false
    } catch (err) {
      reply.tools[0].status = 'error'
      const detail = err instanceof Error ? err.message : String(err)
      if (err instanceof DOMException && err.name === 'AbortError') {
        reply.tools = []
        reply.text = detail
      } else if (this.flows.current?.status === 'stopped') reply.text = detail
      else reply.error = detail
      reply.streaming = false
    }
    if (this.pageChoice === selection && typeof selection === 'object') {
      this.pageChoice = 'follow'
      void this.refreshActiveTabBadge()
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

  private async takeOver(task: AgentTask): Promise<void> {
    const zh = this.lang === 'zh'
    if (task.runId !== this.activeRunId || task.status === 'stopping') return
    const confirmed = await confirmAction(zh, zh ? '停止并接管此页？' : 'Stop and take over?',
      zh ? '将停止这次对话任务，并断开起始页的浏览器控制。已完成的操作不会撤销，也无法从断点继续。'
        : 'Stop this chat task and release its starting tab. Completed actions stay in place. This task cannot resume.',
      zh ? '停止并接管' : 'Stop and take over')
    if (!confirmed || task.runId !== this.activeRunId || task.finishedAt) return
    task.status = 'stopping'
    this.flows.updateAgent(task)
    const stopped = await cancelAgentRun(task.runId)
    if (!stopped) {
      if (!task.finishedAt) {
        task.status = 'unknown'
        this.flows.updateAgent(task)
      }
      return
    }
    if (this.activeRunId === task.runId) this.stopCurrentRun(true)
    if (this.flows.agentTask !== task || this.activeRunId || this.flows.busy) return
    task.status = 'stopped'
    const result = await safeSendMessage<{ ok: boolean }>({
      type: 'browserpilot:take-over-tab', tabId: task.tabId, clientId: task.clientId,
    })
    task.takeover = result?.ok ? 'ok' : 'failed'
    if (this.flows.agentTask === task) this.flows.updateAgent(task)
  }

  private stopCurrentRun(confirmed = false): void {
    const rid = this.activeRunId
    if (this.activeAbort) {
      this.activeAbort.abort()
      this.activeAbort = null
    }
    if (rid) {
      this.activeRunId = null
      this.endInspection()
      const task = this.flows.agentTask
      if (typeof this.pageChoice === 'object') this.pageChoice = 'follow'
      if (task?.runId === rid) {
        task.finishedAt = Date.now()
        task.status = confirmed ? 'stopped' : 'stopping'
        this.flows.updateAgent(task)
      }
      void this.refreshActiveTabBadge()
      if (!confirmed) void cancelAgentRun(rid).then(ack => {
        if (task?.runId !== rid || !this.flows.agentHistory.includes(task)) return
        task.status = ack ? 'stopped' : 'unknown'
        this.flows.updateAgent(task)
      })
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

  private async sendFromInput(answer?: { message: ChatMessage; text: string; titles: string[]; values: string[] }): Promise<void> {
    const input = $<HTMLTextAreaElement>('chat-input')
    const raw = answer ? answer.text.trim() : input?.value.trim() || ''
    const ensureCanAnswer = () => {
      if (!answer) return
      if (this.inspection || this.creatingShortcut) {
        throw new Error(this.lang === 'zh' ? '请先退出快捷流编辑或排查，再回答。' : 'Exit flow setup or inspection before replying.')
      }
      if (!this.connected || this.activeRunId || this.flows.busy || answer.message !== this.messages.at(-1)) {
        throw new Error(this.lang === 'zh' ? '当前对话暂时无法接收回答，请稍后再试。' : 'This conversation cannot receive your reply right now.')
      }
    }
    ensureCanAnswer()
    if (!raw || !this.connected || this.activeRunId || this.flows.busy) return
    const requestMessages = this.messages
    const request = this.agentRequest
    if (!answer) this.draftIssue = undefined
    const stillCurrent = () => this.connected && this.agentRequest === request && this.messages === requestMessages &&
      !this.activeRunId && !this.flows.busy && (answer ? this.messages.at(-1) === answer.message : raw === input?.value.trim())
    if (!answer) this.updateSlashPopover('')

    // A saved flow is independent of CLI discovery, even on the first keystroke.
    if (!answer && !this.inspection && raw.startsWith('/') && !raw.includes(' ')) {
      if (this.loading) {
        await this.loading.shortcuts
        if (!stillCurrent()) return
      }
      const scName = raw.slice(1).toLowerCase()
      if (!this.shortcuts.some(s => s.name.toLowerCase() === scName)) {
        await this.refreshShortcuts()
        if (!stillCurrent()) return
      }
      if (this.shortcuts.some((s) => s.name.toLowerCase() === scName)) {
        this.updateSlashPopover('')
        if (input) {
          input.value = ''
          this.syncSendState()
          syncTextareaHeight(input)
        }
        await this.runShortcutInline(scName)
        return
      }
      if (/^[\w-]*$/.test(scName)) {
        this.draftIssue = 'command'
        this.renderControls()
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
      if (answer) throw new Error(this.lang === 'zh' ? '原 Agent 不可用，回答未发送。' : 'The original agent is unavailable. Answer not sent.')
      return
    }
    const reviewed = this.activeTabCtx
    const choice = this.pageChoice
    const context = answer?.message.questionContext
    const replyTab = context !== undefined ? await questionPage(context, this.lang === 'zh') : undefined
    if (!replyTab) await this.refreshActiveTabBadge()
    ensureCanAnswer()
    if (!stillCurrent() || choice !== this.pageChoice) return
    if (context && context.agentId !== this.selectedAgentId) {
      throw new Error(this.lang === 'zh' ? `请切回 ${context.agentId} 再回答。` : `Switch back to ${context.agentId} to reply.`)
    }
    if (context && context.permissionMode !== this.permissionMode) {
      throw new Error(this.lang === 'zh' ? '权限已改变。请切回原权限或将回答放入草稿。'
        : 'Permissions changed. Restore the previous mode or edit your answer in the composer.')
    }
    const rawTab = replyTab ?? this.activeTabCtx
    if (rawTab?.tabId === undefined || (!replyTab && reviewed && (rawTab.tabId !== reviewed.tabId || rawTab.url !== reviewed.url))) {
      this.draftIssue = 'page'
      this.renderControls()
      return
    }
    if (!answer && input) {
      input.value = ''
      syncTextareaHeight(input)
    }
    const pinnedKey = !answer && this.getEffectivePinnedKey(rawTab)
    const includePageContext = this.includePageContext && context?.includePageContext !== false
    const activeTab: AgentActiveTabContext = includePageContext
      ? {
          tabId: rawTab.tabId,
          title: rawTab.title,
          url: rawTab.url,
          ...(pinnedKey && pinnedKey !== this.dismissedPinnedKey
            ? { pinnedSelector: rawTab.pinnedSelector, pinnedText: rawTab.pinnedText }
            : {}),
        }
      : { tabId: rawTab.tabId }

    const diagBlock = answer ? '' : this.buildDiagnosticsAttachment()
    if (diagBlock) {
      this.attachPageErrors = false
    }
    const promptPayload = diagBlock ? `${diagBlock}\n\n${raw}` : raw

    const agent = this.selectedAgent
    const inspection = this.inspection?.run
    const inspectedPage = inspection?.checkedPage ?? inspection?.target
    const permissionMode = inspection ? 'browser-only' : this.permissionMode
    const selectedAgentId = this.selectedAgentId
    const sessionId = inspection ? undefined : context ? context.sessionId : this.sessionId
    const createShortcut = !answer && this.creatingShortcut
    if (!answer) this.creatingShortcut = false
    const runId = `sp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`
    const abort = new AbortController()
    this.activeRunId = runId
    this.activeAbort = abort

    const userMsg: ChatMessage = {
      id: `u_${Date.now()}`,
      role: 'user',
      // The adapter needs the original option indices. History uses the labels reviewed by the user.
      text: answer ? answer.values.map(value => value.replace(/[\r\n]+/g, ' ')).join('\n') : raw,
      ...(answer && { answerTitles: answer.titles }),
      thinking: '',
      tools: [],
      permissions: [],
    }
    if (this.currentConvId) this.drafts.forget(this.currentConvId)
    this.messages.push(userMsg)
    this.renderMessages({ forceScroll: true })

    const assistantMsg: ChatMessage = {
      id: `a_${Date.now() + 1}`,
      instructionId: answer?.message.instructionId ?? userMsg.id,
      role: 'assistant',
      text: '',
      thinking: '',
      tools: [],
      permissions: [],
      streaming: true,
      agentName: agent?.name,
      ...(createShortcut && { creatingShortcut: true }),
    }
    this.messages.push(assistantMsg)
    this.renderControls()
    this.renderMessages({ forceScroll: true })
    this.persistCurrentConversation()
    const original = this.messages.find(message => message.id === assistantMsg.instructionId)
    // Keep the first recognizable topic across follow-ups. Answers may contain form values.
    let groupTaskLabel: string | undefined
    for (const message of requestMessages) {
      if (message.role !== 'user' || message.answerTitles) continue
      groupTaskLabel = safeTaskLabel(message.text, this.lang)
      if (groupTaskLabel) break
    }
    const task: AgentTask = {
      runId, previousRunId: context?.runId, agent: agent?.name, startedAt: Date.now(), title: taskTitle(original?.text ?? '', this.lang),
      tabId: rawTab.tabId, host: hostOf(rawTab.url),
      conversationId: this.currentConvId!, replyId: assistantMsg.id, status: 'running', actions: [],
      ...(answer && { earlier: earlierActions(this.messages, answer.message) }),
    }
    const previous = this.flows.agentHistory.find(t => t.conversationId === task.conversationId)
    if (previous?.status === 'choice' && !task.previousRunId) {
      previous.status = 'done'
      this.flows.updateAgent(previous)
    }
    this.flows.updateAgent(task)
    let uncertain = false
    let touchedTabIds: number[] = []
    try {
      const connection = await getDaemonConnection()
      if (this.activeRunId !== runId || abort.signal.aborted) return
      if (context && connection?.clientId !== context.clientId) throw new Error(MESSAGES[this.lang].wfTargetMissing)
      if (inspectedPage && (connection?.clientId !== inspectedPage.clientId || rawTab.tabId !== inspectedPage.tabId || !inspectedPage.pageDigest)) {
        throw new Error(MESSAGES[this.lang].wfTargetMissing)
      }
      task.clientId = connection?.clientId
      const latestShortcut = !inspectedPage && !answer
        ? [...this.messages].reverse().find((m) => m.role === 'assistant' && m.shortcut && !m.tools.some(isQuestionTool))?.shortcut
        : undefined
      const previousShortcutSteps =
        latestShortcut && 'steps' in latestShortcut && latestShortcut.steps.length
          ? latestShortcut.steps
          : undefined
      await streamDaemonChat(
        {
          agentId: selectedAgentId || undefined,
          conversationId: task.conversationId,
          groupTaskLabel,
          ...(task.clientId && { clientId: task.clientId }),
          prompt: promptPayload,
          ...(inspectedPage ? { inspectPageDigest: inspectedPage.pageDigest } : { prepareShortcut: true }),
          ...(createShortcut && { createShortcut: true }),
          ...(previousShortcutSteps ? { previousShortcutSteps } : {}),
          sessionId,
          runId,
          activeTab,
          includePageContext,
          ...(context && { replyPageDigest: context.pageDigest }),
          ...(context && answer?.message.shortcut && { replyRunId: context.runId }),
          permissionMode,
          allowLocalTools: permissionMode !== 'browser-only',
        },
        (ev) => {
          if (this.activeRunId === runId && this.messages === requestMessages && !abort.signal.aborted) {
            if (inspection && ev.type === 'session') return
            if (ev.type === 'done' && Array.isArray(ev.touchedTabIds)) {
              touchedTabIds = ev.touchedTabIds
            }
            this.handleStreamEvent(assistantMsg, inspection && ev.type === 'done'
              ? { ...ev, sessionId: undefined, shortcut: undefined } : ev)
            if (ev.type === 'tool_call' || ev.type === 'tool_result' || ev.type === 'permission') {
              updateAgentActions(task, assistantMsg)
              this.flows.updateAgent(task)
            }
          }
        },
        abort.signal,
        this.lang,
      )
      if (!abort.signal.aborted && extractAgentQuestions(assistantMsg)) {
        assistantMsg.questionContext = inspection || !agent?.supportsResume ? null : await rememberQuestion(connection, rawTab.tabId, {
          runId, agentId: selectedAgentId, permissionMode, includePageContext, sessionId: this.sessionId,
        }).catch(() => null)
      }
    } catch (err) {
      if (!abort.signal.aborted) {
        assistantMsg.error = err instanceof Error ? err.message : String(err)
        uncertain = assistantMsg.error === MESSAGES[this.lang].wfUnknown || err instanceof TypeError
      }
    } finally {
      assistantMsg.streaming = false
      if (this.activeRunId === runId) {
        this.activeRunId = null
        this.endInspection()
        if (!answer && typeof this.pageChoice === 'object') this.pageChoice = 'follow'
        task.finishedAt = Date.now()
        task.status = uncertain ? 'unknown' : assistantMsg.cancelled ? 'stopped'
          : assistantMsg.error || assistantMsg.interrupted ? 'failed' : extractAgentQuestions(assistantMsg) ? 'choice' : 'done'
        if (inspection && task.status === 'done') offerRepair(this.flows, inspection, assistantMsg)
        if (assistantMsg.shortcut && 'steps' in assistantMsg.shortcut && task.title === taskTitle('', this.lang)) {
          task.title = suggestShortcut(assistantMsg.shortcut.steps, this.lang, []).title
        }
        this.flows.updateAgent(task)
        if (!inspection && !assistantMsg.cancelled) {
          const releaseIds = touchedTabIds.length
            ? touchedTabIds
            : task.tabId !== undefined && assistantMsg.tools.some((t) => /^(?:mcp__browserpilot__)?browser_/.test(t.name))
              ? [task.tabId]
              : []
          if (releaseIds.length) {
            void safeSendMessage({ type: 'browserpilot:auto-release-tabs', tabIds: releaseIds, requestedAt: Date.now() })
          }
        }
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
      if (ev.stopReason === 'cancelled') msg.cancelled = true
      if (ev.stopReason && ['max_tokens', 'max_turn_requests', 'refusal'].includes(ev.stopReason)) msg.interrupted = true
      if (ev.sessionId) this.sessionId = ev.sessionId
      if (ev.shortcut) {
        msg.shortcut = ev.shortcut
        redactShortcutTools(msg)
      }
      if (ev.savedShortcut) {
        msg.savedAs = ev.savedShortcut
        void this.refreshShortcuts()
        void this.flows.refresh()
      }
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
      const task = this.flows.agentTask
      if (task?.replyId === msg.id && !task.finishedAt) {
        updateAgentActions(task, msg)
        this.flows.updateAgent(task)
      }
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
      connecting: this.connecting,
      busy: Boolean(this.activeRunId || this.flows.busy),
      agentStatus: this.agentStatus,
      pageHost: this.includePageContext ? hostOf(this.activeTabCtx?.url) : '',
      onRefreshAgents: () => void this.loadAgentsAndShortcuts(true),
      onOpenAgents: this.openAgents,
      creatingShortcut: this.creatingShortcut,
      inspectingFlow: this.inspection?.run.flow.name,
      onFlowExample: (prompt) => void this.insertSuggestion(prompt),
      onQuickPrompt: (prompt) => void this.insertSuggestion(prompt),
      onAnswerQuestion: (message, text, titles, values) => this.sendFromInput({ message, text, titles, values }),
      questionDraft: replyId => this.drafts.answer(this.currentConvId, replyId),
      onEditAnswer: text => void this.insertSuggestion(text),
      onResolvePermission: (msg, perm, option) => void this.resolvePermission(msg, perm, option),
      shortcutNames: this.shortcuts.map(s => s.name),
      onViewShortcuts: () => this.flows.back(),
      onSaveShortcut: async (msg, name, description, steps) => {
        try {
          const route = '/api/shortcuts/from-chat' + (steps.some(step => step.datePreset) ? '/dated' : '')
          const result = await daemonFetchJson<{ ok: boolean; name: string }>(route, {
            method: 'POST', body: { name, description, steps },
          })
          if (!result.ok || result.name !== name) throw new Error(MESSAGES[this.lang].wfUnknown)
        } catch (error) {
          if (error instanceof DaemonHttpError && error.status === 409) {
            throw new Error(this.lang === 'zh' ? '该命令已存在，请换一个。' : 'This command already exists. Choose another.')
          }
          if (error instanceof DaemonHttpError && error.status === 404) {
            throw new Error(this.lang === 'zh' ? '请更新 BrowserPilot 本地服务后再保存。' : 'Update the BrowserPilot daemon before saving.')
          }
          throw error
        }
        msg.savedAs = name
        if (this.messages.includes(msg)) this.persistCurrentConversation()
        await this.refreshShortcuts()
      },
    })

    if (shouldScroll) {
      list.scrollTop = list.scrollHeight
    }
  }
}
