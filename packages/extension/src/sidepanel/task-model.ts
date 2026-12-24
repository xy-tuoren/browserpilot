import { canPreviewAssertionText, type ActivityLogEntry, type ExtensionLanguage } from '@browserpilot/protocol'
import { actionLabel } from './flow-copy.js'
import type { ChatMessage } from './chat-utils.js'

export interface AgentTask {
  agent?: string
  runId: string
  conversationId: string
  replyId: string
  title: string
  host: string
  tabId: number
  clientId?: string
  startedAt: number
  finishedAt?: number
  status: 'running' | 'approval' | 'choice' | 'stopping' | 'stopped' | 'done' | 'failed' | 'unknown'
  actions: { action: string; status: 'running' | 'ok' | 'error' }[]
  takeover?: 'ok' | 'failed'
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
    running: ['运行中', 'Running'], approval: ['等你确认', 'Needs approval'], choice: ['等你回复', 'Needs a reply'],
    stopping: ['正在停止', 'Stopping'], stopped: ['已停止', 'Stopped'], done: ['已完成', 'Done'],
    failed: ['未完成', 'Failed'], unknown: ['结果待核对', 'Unconfirmed'],
  })[status][lang === 'zh' ? 0 : 1]
}

export function readableAction(action: string, lang: ExtensionLanguage) {
  const key = action.replace(/^(?:mcp__browserpilot__)?browser_/, '')
  const label = actionLabel(key, lang)
  return label === key ? (lang === 'zh' ? '调用工具' : 'Use tool') : label
}

export function updateAgentActions(task: AgentTask, msg: ChatMessage) {
  if (task.finishedAt || task.status === 'stopping') return
  task.status = msg.permissions.some(p => !p.status || p.status === 'submitting' || p.status === 'failed') ? 'approval' : 'running'
  task.actions = msg.tools.slice(-24).map(tool => ({ action: tool.name, status: tool.status }))
}

/** Do not infer ownership from timing, site or tab. Older services won't
 * associate their events, so retain them in the independent technical log. */
export function matchingActivity(entries: ActivityLogEntry[], runId?: string) {
  return runId ? entries.filter(entry => entry.runId === runId) : []
}
