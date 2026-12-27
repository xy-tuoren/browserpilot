import type { AgentStreamEvent } from './agent.js'

/** The ACP and JSONL adapters describe the same question with different keys.
 * Both the terminal and the extension use this shape and one-based option numbers. */
export interface AgentQuestionTool {
  callId: string
  name: string
  input?: unknown
  status?: 'running' | 'ok' | 'error'
  output?: string
}

/** ACP can deliver a question in pieces. Only retain the latest question
 * payload, never unrelated tool calls, pages or console output. */
export class PendingAgentQuestion {
  private latest?: AgentQuestionTool

  update(event: AgentStreamEvent) {
    if (event.type === 'tool_call') {
      const previous = event.callId === this.latest?.callId ? this.latest : undefined
      if (!previous && !isQuestionTool(event)) return
      const input = event.input && typeof event.input === 'object' && Object.keys(event.input).length
        ? event.input : previous?.input
      this.latest = { callId: event.callId, name: previous?.name ?? event.name, input }
    } else if (event.type === 'tool_result' && this.latest?.callId === event.callId) {
      this.latest.status = event.isError ? 'error' : 'ok'
      this.latest.output = event.output
    }
  }

  read() {
    return this.latest ? extractAgentQuestions({ tools: [this.latest] }) : null
  }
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

const QUESTION_TOOL_RE = /(?:\b|__)(?:ask_question|ask_user_question|askuserquestion|request_user_input(?:_async)?)\b|^(?:run )?question$/i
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

export function isQuestionTool(tool: Pick<AgentQuestionTool, 'name' | 'input'>): boolean {
  if (/^(?:mcp__browserpilot__)?browser_/i.test(tool.name)) return false
  if (QUESTION_TOOL_RE.test(tool.name || '')) return true
  if (!tool.input || typeof tool.input !== 'object' || Array.isArray(tool.input)) return false
  const questions = (tool.input as { questions?: unknown }).questions
  // Some ACP adapters send only a generic tool title. Keep the original
  // question/options shape for those, but do not promote arbitrary title data.
  return Array.isArray(questions) && questions.some(q => q && typeof q.question === 'string' && Array.isArray(q.options))
}

/**
 * Extracts structured multiple-choice questions emitted by ACP/CLI agent question tools
 * (Antigravity `ask_question`, Claude Code `AskUserQuestion`, etc.) so the Side Panel
 * can render clickable selection buttons instead of forcing manual typing.
 */
export function extractAgentQuestions(msg: { tools: readonly AgentQuestionTool[] }): AgentQuestionPrompt | null {
  for (let i = msg.tools.length - 1; i >= 0; i--) {
    const tool = msg.tools[i]
    if (!isQuestionTool(tool)) continue
    // A tool with a result has already been answered, even if an older question
    // is still present in the same turn.
    if (tool.status === 'error' || (tool.output?.trim() && tool.output !== 'Awaiting user selection')) return null
    if (!tool.input || typeof tool.input !== 'object' || Array.isArray(tool.input)) return null
    const rawQuestions = (tool.input as { questions?: unknown }).questions
    if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) return null

    const parsed: AgentQuestionItem[] = []
    for (const item of rawQuestions) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return null
      const q = item as Record<string, unknown>
      const text = q.question ?? (QUESTION_TOOL_RE.test(tool.name) ? q.title : undefined)
      const question = typeof text === 'string' ? text.trim() : ''
      if (q.options !== undefined && !Array.isArray(q.options)) return null
      const rawOpts = Array.isArray(q.options) ? q.options : []
      const options = rawOpts
        .map((opt, idx) => parseQuestionOption(opt, idx))
        .filter((o): o is AgentQuestionOption => o !== null)
      if (!question || options.length !== rawOpts.length || (!options.length && !QUESTION_TOOL_RE.test(tool.name))) return null
      const header = typeof q.header === 'string' && q.header.trim() ? q.header.trim() : undefined
      const multiSelect = (q.is_multi_select ?? q.multiSelect ?? q.isMultiSelect ?? q.multi_select ?? q.multiple) === true
      parsed.push({ question, ...(header ? { header } : {}), multiSelect, options })
    }
    return { callId: tool.callId, questions: parsed }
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
    const custom = (customTexts[qIdx] ?? '').trim()
    if (!q.multiSelect && chosenIndices.length + Number(!!custom) !== 1) return ''
    const parts = chosenIndices
      .map((idx) => q.options.find((o) => o.index === idx))
      .filter((o): o is AgentQuestionOption => Boolean(o))
      .map((o) => `[${o.index}] ${o.label}`)
    if (parts.length !== chosenIndices.length) return ''
    if (custom) {
      parts.push(parts.length > 0 ? `Other: ${custom}` : custom)
    }
    return parts.join('\n')
  }

  if (prompt.questions.length === 1) {
    return formatOne(prompt.questions[0], 0)
  }

  const lines = prompt.questions.map((q, qIdx) => {
    const answer = formatOne(q, qIdx)
    if (!answer) return ''
    return `${qIdx + 1}. ${q.question}\n   → ${answer.replace(/\n/g, '; ')}`
  })
  return lines.every(Boolean) ? lines.join('\n') : ''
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
