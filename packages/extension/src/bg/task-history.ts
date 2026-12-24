import type { PageApproval, TaskSummary } from '@browserpilot/protocol'

const key = 'browserpilot_tasks_v1'
const maxHistory = 24
const idPattern = /^(?:sp_[a-z0-9]+_[a-z0-9]+|[\da-f-]{36})$/i
const sources = new Set(['cli', 'mcp', 'flow', 'chat'])
const statuses = new Set(['done', 'stopped', 'unknown', 'failed', 'choice', 'running'])
let history: TaskSummary[] = []
let writes: Promise<void> = Promise.resolve()
const approvals = new Map<string, { prompt: PageApproval; timer: ReturnType<typeof setTimeout> }>()

function record(input: Partial<TaskSummary>): TaskSummary | undefined {
  if (!input || !input.runId || !idPattern.test(input.runId) ||
      !input.source || !sources.has(input.source) || !input.status || !statuses.has(input.status) ||
      !input.startedAt || !Number.isSafeInteger(input.startedAt)) return
  const { source, status, runId, startedAt } = input
  const action = source === 'chat' ? 'chat'
    : input.action && /^[a-z_]{1,48}$/.test(input.action) ? input.action : 'task'
  const row: TaskSummary = { source, status, runId, startedAt, action }
  if (input.outcome && ['verified', 'approval_denied', 'approval_expired', 'approval_changed'].includes(input.outcome)) {
    row.outcome = input.outcome
  }
  if (Number.isSafeInteger(input.tabId)) row.tabId = input.tabId
  if (status !== 'running') row.finishedAt = Number.isSafeInteger(input.finishedAt) ? input.finishedAt : Date.now()
  if (Number.isSafeInteger(input.total) && input.total! > 0 && Number.isSafeInteger(input.completed) &&
      input.completed! >= 0 && input.completed! <= input.total!) {
    row.total = input.total
    row.completed = input.completed
  }
  if (source === 'flow' && input.command && /^[\w-]{1,64}$/.test(input.command)) row.command = input.command
  if (source === 'chat') {
    if (input.agent && /^[\w .()+-]{1,48}$/.test(input.agent)) row.agent = input.agent
    if (input.conversationId && /^conv_[\da-z]+_[\da-z]+$/i.test(input.conversationId)) row.conversationId = input.conversationId
    if (input.replyId && /^a_\d+$/.test(input.replyId)) row.replyId = input.replyId
  }
  return row
}

// Session storage survives closing the panel and MV3 sleep. Never revive a live
// task, approval or control handle based solely on a cached display record.
export async function restoreTasks() {
  const data = await chrome.storage.session?.get(key).catch(() => undefined)
  if (!Array.isArray(data?.[key])) return
  const saved = (data[key] as TaskSummary[]).map(record).filter((r): r is TaskSummary => !!r && r.status !== 'running')
  const ids = new Set(history.map(task => task.runId))
  history = [...history, ...saved.filter(task => !ids.has(task.runId))].slice(0, maxHistory)
}

function persist() {
  writes = writes.then(async () => {
    const items = history.filter(task => task.status !== 'running')
    if (items.length) await chrome.storage.session?.set({ [key]: items })
    else await chrome.storage.session?.remove(key)
  }).catch(() => {})
  return writes
}

export function saveTask(input: Partial<TaskSummary>, replaceId?: string) {
  const task = record(input)
  if (!task) return
  const previous = history.find(item => item.runId === task.runId)
  if (previous?.finishedAt && task.status === 'running') return
  history = [task, ...history.filter(item => item.runId !== task.runId && item.runId !== replaceId)].slice(0, maxHistory)
  if (task.status !== 'running') return persist()
}

export function clearTasks(conversationId?: string) {
  history = history.filter(item => item.status === 'running' || (conversationId && item.conversationId !== conversationId))
  return persist()
}

function removeApproval(id: string) {
  const entry = approvals.get(id)
  if (!entry) return false
  clearTimeout(entry.timer)
  return approvals.delete(id)
}

/** Dropping a connection does not prove that a dispatched action failed. */
export function interruptTasks(tabId?: number) {
  for (const [id, { prompt }] of approvals) {
    if (tabId === undefined || prompt.tabId === tabId) removeApproval(id)
  }
  let changed = false
  history = history.map(task => {
    if (task.status !== 'running' || (tabId !== undefined && task.tabId !== tabId)) return task
    changed = true
    return { ...task, status: 'unknown', finishedAt: Date.now() }
  })
  if (changed) return persist()
}

export function setPageApproval(data: Partial<PageApproval> & { closed?: boolean }, change: () => void) {
  const { id, tabId, action, expiresAt, source } = data
  if (!id || !idPattern.test(id)) return
  if (data.closed) { if (removeApproval(id)) change(); return }
  if (typeof tabId !== 'number' || !Number.isSafeInteger(tabId) || !source || !sources.has(source) ||
      !action || !/^[a-z_]{1,48}$/.test(action) || !expiresAt || !Number.isSafeInteger(expiresAt) ||
      expiresAt <= Date.now() || expiresAt > Date.now() + 60_000) return
  removeApproval(id)
  const timer = setTimeout(() => { if (approvals.delete(id)) change() }, expiresAt - Date.now())
  const runId = data.runId && idPattern.test(data.runId) ? data.runId : undefined
  approvals.set(id, { prompt: { id, runId, tabId, action, expiresAt, source }, timer })
  change()
}

export function recentTasks() { return history.slice() }
export function pendingApprovals() { return [...approvals.values()].map(entry => entry.prompt).filter(item => item.expiresAt > Date.now()) }

