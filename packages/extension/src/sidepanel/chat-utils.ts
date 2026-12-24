import {
  activitySummary, chatToolStep, isObservation, makeChatShortcut, shortcutStepIssue, validateWorkflowSteps,
  type ChatShortcut, type ShortcutIssue, type ReplayFlowStep, type AgentPermissionMode, type AgentPermissionOption,
} from '@browserpilot/protocol'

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

export function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function formatInlineMarkdown(escapedLine: string): string {
  const inlineCodes: string[] = []
  let out = escapedLine.replace(/`([^`\n]+)`/g, (_m, code: string) => {
    const idx = inlineCodes.length
    inlineCodes.push(`<code class="chat-inline-code">${code}</code>`)
    return `__BP_INLINE_${idx}__`
  })
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) => {
    return `<a class="chat-link" href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`
  })
  out = out.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
  inlineCodes.forEach((snippet, idx) => {
    out = out.replace(`__BP_INLINE_${idx}__`, snippet)
  })
  return out
}

/**
 * Compact, XSS-safe block + inline Markdown renderer for narrow Side Panel chat bubbles.
 * Handles fenced code blocks, headings, horizontal rules, ordered/unordered lists,
 * blockquotes, safe HTTP(S) links, bold text, and inline code without double-spaced breaks.
 */
export function renderMarkdownSafe(raw: string): string {
  const normalized = raw.replace(/\r\n?/g, '\n')
  const codeBlocks: string[] = []
  const withPlaceholders = normalized.replace(/```(?:[\w-]+)?\n?([\s\S]*?)```/g, (_m, code: string) => {
    const idx = codeBlocks.length
    codeBlocks.push(`<pre class="chat-code"><code>${escapeHtml(code.replace(/\n$/, ''))}</code></pre>`)
    return `\n__BP_CODE_BLOCK_${idx}__\n`
  })

  const lines = withPlaceholders.split('\n')
  const htmlParts: string[] = []
  let paraBuf: string[] = []

  const flushParagraph = () => {
    if (!paraBuf.length) return
    htmlParts.push(`<p class="chat-p">${paraBuf.join('<br/>')}</p>`)
    paraBuf = []
  }

  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) {
      flushParagraph()
      continue
    }

    const codeMatch = /^__BP_CODE_BLOCK_(\d+)__$/.exec(trimmed)
    if (codeMatch) {
      flushParagraph()
      htmlParts.push(codeBlocks[Number(codeMatch[1])] ?? '')
      continue
    }

    if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
      flushParagraph()
      htmlParts.push('<hr class="chat-hr" />')
      continue
    }

    const headingMatch = /^#{1,4}\s+(.+)$/.exec(trimmed)
    if (headingMatch) {
      flushParagraph()
      htmlParts.push(`<div class="chat-h">${formatInlineMarkdown(escapeHtml(headingMatch[1]))}</div>`)
      continue
    }

    const ulMatch = /^(?:[-*•·])\s+(.+)$/.exec(trimmed)
    if (ulMatch) {
      flushParagraph()
      htmlParts.push(
        `<div class="chat-li"><span class="chat-li-dot" aria-hidden="true">•</span><span class="chat-li-body">${formatInlineMarkdown(escapeHtml(ulMatch[1]))}</span></div>`,
      )
      continue
    }

    const olMatch = /^(\d+)\.\s+(.+)$/.exec(trimmed)
    if (olMatch) {
      flushParagraph()
      htmlParts.push(
        `<div class="chat-ol"><span class="chat-ol-num">${olMatch[1]}.</span><span class="chat-li-body">${formatInlineMarkdown(escapeHtml(olMatch[2]))}</span></div>`,
      )
      continue
    }

    const quoteMatch = /^>\s?(.*)$/.exec(trimmed)
    if (quoteMatch) {
      flushParagraph()
      htmlParts.push(`<div class="chat-quote">${formatInlineMarkdown(escapeHtml(quoteMatch[1]))}</div>`)
      continue
    }

    paraBuf.push(formatInlineMarkdown(escapeHtml(line)))
  }

  flushParagraph()
  return htmlParts.join('')
}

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

export function sanitizeConversationForStorage(conv: PersistedConversation): PersistedConversation {
  return {
    id: conv.id,
    title: conv.title.slice(0, 60),
    agentId: conv.agentId,
    ...(conv.sessionId ? { sessionId: conv.sessionId } : {}),
    updatedAt: conv.updatedAt,
    messages: conv.messages.slice(-MAX_MESSAGES_PER_CONVERSATION).map((m) => ({
      ...m,
      streaming: false,
      ...(m.streaming ? { interrupted: true } : {}),
      thinking: (m.thinking || '').slice(0, 4000),
      text: (m.text || '').slice(0, 12000),
      shortcut: archivedShortcut(m),
      tools: (m.tools ?? []).map(toolForDisplay).map((t) => ({
        ...t,
        status: t.status === 'running' ? 'error' : t.status,
        output: t.output ? t.output.slice(0, 1500) : undefined,
      })),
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

export interface AgentQuestionOption {
  index: number
  label: string
  rawLabel: string
  description?: string
  recommended?: boolean
}

export interface AgentQuestionItem {
  question: string
  header?: string
  multiSelect: boolean
  options: AgentQuestionOption[]
}

export interface AgentQuestionPrompt {
  callId: string
  questions: AgentQuestionItem[]
}

const QUESTION_TOOL_RE = /\b(?:ask_question|ask_user_question|askuserquestion)\b/i
const RECOMMENDED_PREFIX_RE = /^\s*(?:\(recommended\)|（推荐）|\(推荐\))\s*/i
const RECOMMENDED_SUFFIX_RE = /\s*(?:\(recommended\)|（推荐）|\(推荐\))\s*$/i

function parseQuestionOption(raw: unknown, idx: number): AgentQuestionOption | null {
  let rawLabel = ''
  let description: string | undefined
  if (typeof raw === 'string') {
    rawLabel = raw.trim()
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>
    const candidate = obj.label ?? obj.title ?? obj.name ?? obj.value ?? obj.text
    if (typeof candidate === 'string') rawLabel = candidate.trim()
    if (typeof obj.description === 'string' && obj.description.trim()) {
      description = obj.description.trim()
    }
  }
  if (!rawLabel) return null
  const recommended = RECOMMENDED_PREFIX_RE.test(rawLabel) || RECOMMENDED_SUFFIX_RE.test(rawLabel)
  const cleaned = rawLabel.replace(RECOMMENDED_PREFIX_RE, '').replace(RECOMMENDED_SUFFIX_RE, '').trim()
  return {
    index: idx + 1,
    label: cleaned || rawLabel,
    rawLabel,
    ...(description ? { description } : {}),
    ...(recommended ? { recommended: true } : {}),
  }
}

export function isQuestionTool(tool: Pick<ChatToolItem, 'name' | 'input'>): boolean {
  if (QUESTION_TOOL_RE.test(tool.name || '')) return true
  if (!tool.input || typeof tool.input !== 'object' || Array.isArray(tool.input)) return false
  const questions = (tool.input as { questions?: unknown }).questions
  return Array.isArray(questions) && questions.length > 0
}

/**
 * Extracts structured multiple-choice questions emitted by ACP/CLI agent question tools
 * (Antigravity `ask_question`, Claude Code `AskUserQuestion`, etc.) so the Side Panel
 * can render clickable selection buttons instead of forcing manual typing.
 */
export function extractAgentQuestions(msg: Pick<ChatMessage, 'tools'>): AgentQuestionPrompt | null {
  for (let i = msg.tools.length - 1; i >= 0; i--) {
    const tool = msg.tools[i]
    if (!isQuestionTool(tool)) continue
    if (!tool.input || typeof tool.input !== 'object' || Array.isArray(tool.input)) continue
    const rawQuestions = (tool.input as { questions?: unknown }).questions
    if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) continue

    const parsed: AgentQuestionItem[] = []
    for (const item of rawQuestions) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const q = item as Record<string, unknown>
      const question = typeof q.question === 'string' ? q.question.trim() : ''
      const rawOpts = Array.isArray(q.options) ? q.options : []
      const options = rawOpts
        .map((opt, idx) => parseQuestionOption(opt, idx))
        .filter((o): o is AgentQuestionOption => o !== null)
      if (!question || options.length === 0) continue
      const header = typeof q.header === 'string' && q.header.trim() ? q.header.trim() : undefined
      const multiSelect = Boolean(q.is_multi_select ?? q.multiSelect ?? q.isMultiSelect)
      parsed.push({ question, ...(header ? { header } : {}), multiSelect, options })
    }
    if (parsed.length > 0) {
      return { callId: tool.callId, questions: parsed }
    }
  }
  return null
}

/**
 * Formats selected option(s) and/or custom text into a clear, unambiguous user message
 * to send back to the waiting ACP/CLI agent.
 */
export function formatAgentQuestionReply(
  prompt: AgentQuestionPrompt,
  selections: Record<number, number[]>,
  customTexts: Record<number, string> = {},
): string {
  const formatOne = (q: AgentQuestionItem, qIdx: number): string => {
    const chosenIndices = Array.from(new Set(selections[qIdx] ?? [])).sort((a, b) => a - b)
    const parts = chosenIndices
      .map((idx) => q.options.find((o) => o.index === idx))
      .filter((o): o is AgentQuestionOption => Boolean(o))
      .map((o) => `[${o.index}] ${o.label}`)
    const custom = (customTexts[qIdx] ?? '').trim()
    if (custom) {
      parts.push(parts.length > 0 ? `Other: ${custom}` : custom)
    }
    return parts.join('\n')
  }

  if (prompt.questions.length === 1) {
    return formatOne(prompt.questions[0], 0)
  }

  return prompt.questions
    .map((q, qIdx) => {
      const answer = formatOne(q, qIdx)
      if (!answer) return ''
      return `${qIdx + 1}. ${q.question}\n   → ${answer.replace(/\n/g, '; ')}`
    })
    .filter(Boolean)
    .join('\n')
}

/**
 * Removes verbatim question/option fallback lines (e.g. `agy acp`'s synthesized
 * `<question>\n- [1] <option>` dump) from an assistant bubble while the interactive
 * QuestionCard is actively presenting those exact questions one step at a time.
 */
export function stripRedundantQuestionFallback(text: string, prompt: AgentQuestionPrompt): string {
  const knownQuestions = new Set(prompt.questions.map((q) => q.question.trim()))
  const knownOptions = new Set<string>()
  for (const q of prompt.questions) {
    for (const opt of q.options) {
      knownOptions.add(opt.rawLabel.trim())
      knownOptions.add(opt.label.trim())
    }
  }
  const kept: string[] = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed && knownQuestions.has(trimmed)) continue
    const bulletMatch = /^(?:[-*•·]\s*)?\[(\d+)\]\s+(.+)$/.exec(trimmed)
    if (bulletMatch && knownOptions.has(bulletMatch[2].trim())) continue
    kept.push(line)
  }
  return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}
