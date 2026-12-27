import { canPreviewAssertionText, type ActivityLogEntry, type ExtensionLanguage } from '@browserpilot/protocol'
import { actionLabel } from './flow-copy.js'
import { isQuestionTool, type ChatMessage } from './chat-utils.js'

export interface AgentTask {
  agent?: string
  runId: string
  conversationId: string
  replyId: string
  previousRunId?: string
  title: string
  host: string
  tabId: number
  clientId?: string
  startedAt: number
  finishedAt?: number
  status: 'running' | 'approval' | 'choice' | 'stopping' | 'stopped' | 'done' | 'failed' | 'unknown'
  actions: { action: string; status: 'running' | 'ok' | 'error' }[]
  earlier?: { runId?: string; actions: AgentTask['actions'] }[]
  takeover?: 'ok' | 'failed'
}

export type PendingReply = Pick<AgentTask, 'runId' | 'conversationId' | 'replyId' | 'agent' | 'title'> & {
  questions: number
}

export function taskTitle(raw: string, lang: ExtensionLanguage) {
  const first = raw.split(/[\r\n]/)[0].trim()
  // Never carry diagnostics, URLs, quoted data or long prompts into task history.
  if (!first || !canPreviewAssertionText(first) || /["“”'：:?？&]|填写|输入|备注|\b(?:fill|type|enter|note)\b/i.test(first)) {
    return lang === 'zh' ? '网页对话任务' : 'Browser chat task'
  }
  return first.slice(0, 48)
}

export function taskStatus(status: AgentTask['status'], lang: ExtensionLanguage) {
  return ({
    running: ['运行中', 'Running'], approval: ['等你确认', 'Needs approval'], choice: ['等你回答', 'Needs a reply'],
    stopping: ['正在停止', 'Stopping'], stopped: ['已停止', 'Stopped'], done: ['已完成', 'Done'],
    failed: ['未完成', 'Failed'], unknown: ['结果待核对', 'Unconfirmed'],
  })[status][lang === 'zh' ? 0 : 1]
}

export function readableAction(action: string, lang: ExtensionLanguage) {
  const key = action.replace(/^(?:mcp__browserpilot__)?browser_/, '')
  const label = actionLabel(key, lang)
  return label === key ? (lang === 'zh' ? '调用工具' : 'Use tool') : label
}

const messageActions = (msg: ChatMessage) => msg.tools
  .filter(tool => tool.status === 'error' || !isQuestionTool(tool))
  .slice(-24).map(tool => ({ action: tool.name, status: tool.status }))

/** Preserve the steps leading to a question, including across a panel reload.
 * No free text, option labels, field values or tool arguments enter the task. */
export function earlierActions(messages: ChatMessage[], question: ChatMessage) {
  return messages.filter(m => m.role === 'assistant' && (m === question ||
    (question.instructionId && m.instructionId === question.instructionId && m.tools.some(isQuestionTool))))
    .slice(-20).map(m => ({ runId: m.questionContext?.runId, actions: messageActions(m) }))
}

export function updateAgentActions(task: AgentTask, msg: ChatMessage) {
  if (task.finishedAt || task.status === 'stopping') return
  task.status = msg.permissions.some(p => !p.status || p.status === 'submitting' || p.status === 'failed') ? 'approval' : 'running'
  task.actions = messageActions(msg)
}

/** Do not infer ownership from timing, site or tab. Older services won't
 * associate their events, so retain them in the independent technical log. */
export function matchingActivity(entries: ActivityLogEntry[], runId?: string) {
  return runId ? entries.filter(entry => entry.runId === runId) : []
}
