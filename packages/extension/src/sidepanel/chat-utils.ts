import { validateWorkflowSteps, type AgentPermissionMode, type AgentPermissionOption } from '@browserpilot/protocol'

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

const sensitiveField = /password|passwd|pwd|secret|token/i

function chatWaitStep(args: Record<string, unknown>): Record<string, unknown> | null {
  const timeout = typeof args.timeoutMs === 'number' ? { timeoutMs: args.timeoutMs } : {}
  if (args.expectedText !== undefined || args.expectedValue !== undefined) {
    if (typeof args.selector !== 'string' || sensitiveField.test(args.selector)) return null
    const action = args.expectedValue !== undefined ? 'assert_value' : 'assert_text'
    return { action, target: args.selector, value: args.expectedValue ?? args.expectedText, ...timeout }
  }
  if (args.popup || args.responseUrl || args.fn) return null
  const step: Record<string, unknown> = { action: 'wait', ...timeout }
  for (const key of ['selector', 'state', 'text', 'gone', 'url', 'frame', 'ms']) {
    if (args[key] !== undefined) step[key] = args[key]
  }
  return step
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
      case 'browser_batch': {
        // Never turn a partially understood batch into a shorter workflow.
        try {
          const batch = validateWorkflowSteps(args.steps)
          for (const step of batch) {
            if (sensitiveField.test(step.target ?? step.selector ?? '') || step.fn) return []
            steps.push({ ...step })
          }
        } catch {
          return []
        }
        break
      }
      case 'browser_wait': {
        const step = chatWaitStep(args)
        if (!step) return []
        steps.push(step)
        break
      }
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
        if (sensitiveField.test(target)) break
        steps.push({ action: 'fill', target, value: String(args.value ?? '') })
        break
      }
      case 'browser_type':
        if (target && sensitiveField.test(target)) break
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
          ...(typeof args.amount === 'number' ? { amount: args.amount } : {}),
          ...(typeof args.maxScrolls === 'number' ? { maxScrolls: args.maxScrolls } : {}),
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
      tools: (m.tools ?? []).map((t) => ({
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
