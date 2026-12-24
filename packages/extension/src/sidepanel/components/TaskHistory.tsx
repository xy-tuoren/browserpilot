import { useEffect, useState } from 'preact/hooks'
import type { ExtensionState, TaskSummary } from '@browserpilot/protocol'
import { safeSendMessage } from '../api.js'
import { displayLabel } from '../../page-label.js'
import type { PanelFlows } from '../flows.js'
import { readableAction, taskStatus } from '../task-model.js'
import { TaskLog } from './AgentTaskView.js'

export function sourceLabel(source: TaskSummary['source'], zh: boolean) {
  if (source === 'chat') return zh ? '对话' : 'Chat'
  if (source === 'flow') return zh ? '快捷流' : 'Flow'
  return source.toUpperCase()
}

export function PageApprovals({ panel }: { panel: PanelFlows }) {
  const zh = panel.lang === 'zh'
  const [now, setNow] = useState(Date.now)
  const [failed, setFailed] = useState('')
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  const locate = async (id: string) => {
    const state = await safeSendMessage<ExtensionState>({ type: 'browserpilot:get-state' })
    const prompt = state?.pageApprovals?.find(item => item.id === id && item.expiresAt > Date.now())
    if (!prompt || !state?.attachedTabs.some(tab => tab.tabId === prompt.tabId)) return setFailed(id)
    try {
      const tab = await chrome.tabs.update(prompt.tabId, { active: true })
      if (tab?.id !== prompt.tabId) throw new Error()
      await chrome.windows.update(tab.windowId, { focused: true })
      setFailed('')
    } catch { setFailed(id) }
  }
  return <>{panel.approvals.map(prompt => {
    const seconds = Math.ceil((prompt.expiresAt - now) / 1000)
    if (seconds <= 0) return null
    const title = displayLabel(panel.approvalTitle?.(prompt.tabId)).slice(0, 64)
    return <div key={prompt.id} class="task-approval">
      <strong role="status">{zh ? '等待网页确认' : 'Page approval needed'}</strong>
      <span>{sourceLabel(prompt.source, zh)} · {readableAction(prompt.action, panel.lang)} · <bdi>{title || (zh ? '标签页 ' : 'Tab ') + prompt.tabId}</bdi></span>
      <div>
        <button onClick={() => void locate(prompt.id)}>{zh ? '前往网页确认' : 'Review in tab'} ↗</button>
        <time>{zh ? '剩余 ' + seconds + ' 秒' : seconds + 's left'}</time>
      </div>
      {failed === prompt.id && <span role="alert">{zh ? '网页已关闭或请求已失效。' : 'Page closed or request expired.'}</span>}
    </div>
  })}</>
}

export function TaskSummaryRow({ item, panel }: { item: TaskSummary; panel: PanelFlows }) {
  const { lang } = panel
  const zh = lang === 'zh'
  const source = sourceLabel(item.source, zh)
  const action = readableAction(item.action, lang)
  const conversation = item.source === 'chat' ? panel.archivedTitle?.(item) : undefined
  const label = conversation || (item.command ? '/' + item.command : action)
  const duration = item.finishedAt && Math.max(0, item.finishedAt - item.startedAt)
  const waiting = item.status === 'running' && panel.approvals.some(p => p.runId === item.runId)
  const state = waiting ? 'approval' : item.status
  const status = item.outcome === 'verified' ? zh ? '已核对' : 'Verified'
    : item.outcome === 'approval_denied' ? zh ? '已拒绝' : 'Denied'
    : item.outcome === 'approval_expired' ? zh ? '确认超时' : 'Expired'
    : item.outcome === 'approval_changed' ? zh ? '目标已变' : 'Target changed'
    : taskStatus(state, lang)
  return <details class={'task-summary is-' + state} data-source={item.source}>
    <summary class="flow-history-row">
      <span class="flow-label">
        <strong>{label}</strong>
        <span><time>{new Date(item.startedAt).toTimeString().slice(0, 5)}</time>
          <bdi>{item.agent || source}</bdi>
          {item.total != null && <span>{item.completed} / {item.total}</span>}
        </span>
      </span>
      <span class="flow-state">{status}</span>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>
    </summary>
    <div class="summary-info">
      <span>{source} · {new Date(item.startedAt).toLocaleTimeString()}
        {duration != null && ' · ' + (duration < 1000 ? duration + ' ms' : (duration / 1000).toFixed(1) + ' s')}
        {item.tabId != null && (zh ? ' · 标签页 ' : ' · Tab ') + item.tabId}
      </span>
      {conversation && item.conversationId && item.replyId &&
        <button class="task-chat" disabled={panel.busy || panel.runningAgent} onClick={() => panel.openChat?.({
          runId: item.runId, replyId: item.replyId!, conversationId: item.conversationId!,
        })}>{zh ? '回到对话' : 'Open chat'}</button>}
      <TaskLog panel={panel} runId={item.runId} />
    </div>
  </details>
}
