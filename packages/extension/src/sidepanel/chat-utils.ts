import {
  extractAgentQuestions, isQuestionTool, activitySummary, chatToolStep, isObservation, makeChatShortcut, shortcutStepIssue, validateWorkflowSteps,
  type ChatShortcut, type ShortcutIssue, type ReplayFlowStep, type AgentPermissionMode, type AgentPermissionOption,
} from '@browserpilot/protocol'
import type { QuestionContext } from './question-context.js'

export type AgentStatus = 'loading' | 'available' | 'missing' | 'failed'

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
  status?: 'submitting' | 'failed' | 'unconfirmed' | 'allowed' | 'denied' | 'selected' | 'expired'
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
  cancelled?: boolean
  interrupted?: boolean
  agentName?: string
  questionContext?: QuestionContext | null
  /** For a submitted answer, text holds one visible answer per question. */
  answerTitles?: string[]
  /** Keep a follow-up answer grouped under the original instruction. */
  instructionId?: string
  shortcut?: ChatShortcut
  creatingShortcut?: boolean
  savedAs?: string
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

export interface ShortcutPreview {
  name: string
  description?: string
}

export interface StoredChatPayload {
  activeConversationId?: string | null
  conversations: PersistedConversation[]
}

export const STORAGE_AGENT_KEY = 'bp_sidepanel_agent_id_v1'
export const STORAGE_CONVERSATIONS_KEY = 'bp_sidepanel_chats_v1'
export const MAX_CONVERSATIONS = 20
export const MAX_MESSAGES_PER_CONVERSATION = 60
export const STICKY_BOTTOM_THRESHOLD_PX = 48

export const PERM_ICONS: Record<AgentPermissionMode, string> = {
  'browser-only':
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>',
  ask:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="M12 8v4"/><path d="M12 16h.01"/></svg>',
  auto:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>',
}

export const PERM_CHECK_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>'

export function setButtonLabel(el: HTMLElement, text: string): void {
  if (typeof el.querySelector === 'function') {
    const span = el.querySelector('.btn-label')
    if (span) {
      span.textContent = text
      return
    }
  }
  el.textContent = text
}

export function syncTextareaHeight(input: HTMLTextAreaElement | null): void {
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

export { escapeHtml, renderMarkdownSafe } from './markdown.js'

/** Compatibility for agents that emit tool events without using the injected MCP connection. */
function chatSteps(tools: ChatToolItem[], requireComplete: boolean): { steps: ReplayFlowStep[]; issue?: ShortcutIssue } {
  const steps: ReplayFlowStep[] = []
  const tabs = new Set<number>()
  const clients = new Set<string>()
  const reject = (issue: ShortcutIssue) => ({ steps: [], issue })
  for (const tool of tools) {
    const name = tool.name.replace(/^mcp__browserpilot__/, '')
    if (isObservation(name)) continue
    if (tool.status !== 'ok') {
      if (requireComplete) return reject('incomplete')
      continue
    }
    if (!name.startsWith('browser_') || !tool.input || typeof tool.input !== 'object' || Array.isArray(tool.input)) {
      return reject('unsupported')
    }
    const args = tool.input as Record<string, unknown>
    if (typeof args.tabId === 'number') tabs.add(args.tabId)
    if (typeof args.clientId === 'string') clients.add(args.clientId)
    if (tabs.size > 1 || clients.size > 1 || name === 'browser_open_tab') return reject('multiple-tabs')
    try {
      const batch = name === 'browser_batch'
      const group = validateWorkflowSteps(batch ? args.steps : [chatToolStep(name, args)])
      for (const step of group) {
        const issue = shortcutStepIssue(step)
        if (issue) {
          if (!requireComplete && !batch && issue === 'sensitive') continue
          return reject(issue)
        }
        steps.push(step)
      }
    } catch { return reject('unsupported') }
  }
  return { steps }
}

/** Legacy display helper. A reusable shortcut always requires the whole action sequence below. */
export function extractReplayStepsFromChatTools(tools: ChatToolItem[]): Array<Record<string, unknown>> {
  return chatSteps(tools, false).steps.map(step => ({ ...step }))
}

export function shortcutForMessage(msg: ChatMessage): ChatShortcut | undefined {
  if (msg.streaming || msg.error || msg.cancelled || msg.interrupted || msg.tools.some(isQuestionTool)) return
  if (msg.tools.some(t => t.status !== 'ok' && !isObservation(t.name.replace(/^mcp__browserpilot__/, '')))) return
  if (msg.shortcut) return msg.shortcut
  if (!msg.tools.some(t => /^(?:mcp__browserpilot__)?browser_/.test(t.name))) return
  const { steps, issue } = chatSteps(msg.tools, true)
  if (issue) return { issue }
  return makeChatShortcut(steps)
}

/** Raw browser tool payloads can echo form data, URL parameters, snapshot
 * contents or script source. Keep questions interactive and store the safe
 * replay template separately from the display-only tool summaries. */
export function toolForDisplay(tool: ChatToolItem): ChatToolItem {
  const name = tool.name.replace(/^mcp__browserpilot__/, '')
  if (!name.startsWith('browser_') && !name.startsWith('shortcut:/')) return tool
  const { input, output: _output, ...meta } = tool
  const args = input && typeof input === 'object' ? input as Record<string, unknown> : undefined
  const { step, detail } = activitySummary(name.slice('browser_'.length), args)
  if (step) return { ...meta, input: { target: step.target } }
  if (detail && detail !== '<REDACTED>') return { ...meta, input: { url: detail } }
  return meta
}

export function redactShortcutTools(msg: ChatMessage): void {
  const sensitive = msg.shortcut && 'issue' in msg.shortcut && msg.shortcut.issue === 'sensitive'
  msg.tools = msg.tools.map(tool => sensitive && !isQuestionTool(tool)
    ? { ...tool, input: undefined, output: undefined } : toolForDisplay(tool))
}

function archivedShortcut(msg: ChatMessage): ChatShortcut | undefined {
  const draft = msg.shortcut ?? shortcutForMessage(msg)
  if (!draft || 'issue' in draft) return draft
  // Never silently truncate a URL and offer to replay a different workflow.
  if (draft.steps.some(s => (s.url && /[?#]/.test(s.url)) ||
      (['fill', 'type', 'assert_value'].includes(s.action) && !!(s.text || s.value)))) {
    return { issue: 'sensitive' }
  }
  return draft
}

export function isNearBottom(el: HTMLElement): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= STICKY_BOTTOM_THRESHOLD_PX
}

// History cannot reopen an unanswered daemon request. Older entries only
// recorded which option was clicked, without verifying daemon acceptance.
export function permissionReceiptStatus(p: ChatPermissionItem) {
  if (p.status === 'submitting' || p.status === 'failed') return 'unconfirmed'
  return p.status ?? (p.resolvedLabel && p.resolvedLabel !== 'expired' ? 'selected' : 'expired')
}

export function archivedPermission(p: ChatPermissionItem): ChatPermissionItem {
  return { ...p, status: permissionReceiptStatus(p) }
}

/** Keep display text for the one question that can still be answered. Adapter
 * metadata and previous question payloads are unnecessary for restoring chat. */
function archivedTools(msg: ChatMessage, pending: boolean): ChatToolItem[] {
  const tools = msg.tools ?? []
  const prompt = pending ? extractAgentQuestions({ tools }) : null
  return tools.map(toolForDisplay).map(tool => {
    const status = tool.status === 'running' ? 'error' : tool.status
    if (!isQuestionTool(tool)) return { ...tool, status, output: tool.output?.slice(0, 1500) }
    const meta = { callId: tool.callId, name: tool.name, status, durationMs: tool.durationMs }
    if (prompt?.callId !== tool.callId) return meta
    return {
      ...meta, output: 'Awaiting user selection',
      input: { questions: prompt.questions.map(q => ({
        header: q.header, question: q.question, multiSelect: q.multiSelect,
        options: q.options.map(option => ({ label: option.rawLabel, description: option.description })),
      })) },
    }
  })
}

export function sanitizeConversationForStorage(conv: PersistedConversation): PersistedConversation {
  const last = conv.messages.at(-1)
  const pending = last?.role === 'assistant' && !last.streaming && !last.interrupted && !last.error && !last.cancelled
    ? last : undefined
  return {
    id: conv.id,
    title: conv.title.slice(0, 60),
    agentId: conv.agentId,
    ...(conv.sessionId ? { sessionId: conv.sessionId } : {}),
    updatedAt: conv.updatedAt,
    messages: conv.messages.slice(-MAX_MESSAGES_PER_CONVERSATION).map((m) => ({
      ...m,
      questionContext: m === pending ? m.questionContext : undefined,
      streaming: false,
      ...(m.streaming ? { interrupted: true } : {}),
      thinking: (m.thinking || '').slice(0, 4000),
      text: (m.text || '').slice(0, 12000),
      answerTitles: m.role === 'user' && Array.isArray(m.answerTitles) && m.answerTitles.join('').length <= 12000 ? m.answerTitles : undefined,
      shortcut: archivedShortcut(m),
      tools: archivedTools(m, m === pending),
      permissions: (m.permissions ?? []).map(archivedPermission),
    })),
  }
}

export async function readStoredConversations(): Promise<StoredChatPayload | null> {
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

export async function writeStoredConversations(payload: StoredChatPayload): Promise<void> {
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

export function splitAgentDisplayName(name: string, protocol?: string): { label: string; badge?: string } {
  const m = name.match(/^(.*?)\s*\((ACP|CLI|JSONL|Stdio)\)\s*$/i)
  if (m && m[1].trim()) {
    return { label: m[1].trim(), badge: m[2].toUpperCase() }
  }
  if (protocol === 'acp') {
    return { label: name.trim(), badge: 'ACP' }
  }
  return { label: name.trim() }
}

const OPTIONAL_BRIDGE_AGENT_IDS = new Set(['claude-acp', 'codex-acp'])

/**
 * Sorts installed agents first and omits uninstalled optional ACP bridge presets
 * (claude-acp / codex-acp) so the same tool never appears twice in the dropdown.
 */
export function filterAgentsForPicker<T extends { id: string; available: boolean }>(agents: T[]): T[] {
  return agents
    .filter((a) => a.available || !OPTIONAL_BRIDGE_AGENT_IDS.has(a.id))
    .sort((a, b) => Number(b.available) - Number(a.available))
}

export {
  extractAgentQuestions, formatAgentQuestionReply, isQuestionTool, stripRedundantQuestionFallback,
  type AgentQuestionPrompt, type AgentQuestionItem, type AgentQuestionOption,
} from '@browserpilot/protocol'
