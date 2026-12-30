import { useEffect, useState } from 'preact/hooks'
import { isRestrictedUrl, type ExtensionState, type TaskSummary } from '@browserpilot/protocol'
import { safeSendMessage } from '../api.js'
import { displayLabel } from '../../page-label.js'
import type { PanelFlows } from '../flows.js'
import { summaryOutcome } from '../flow-copy.js'
import { readableAction, taskStatus } from '../task-model.js'
import { TaskLog } from './AgentTaskView.js'
import { PageMark } from './ControlledTabs.js'

export function sourceLabel(source: TaskSummary['source'], zh: boolean) {
  if (source === 'chat') return zh ? '对话' : 'Chat'
  if (source === 'flow') return zh ? '快捷流' : 'Flow'
  return source.toUpperCase()
}

export function requestTitle(action: string, zh: boolean) {
  if (action === 'handoff_choice') return zh ? '请你选择' : 'Choose an option'
  return action === 'handoff' ? zh ? '需要你操作' : 'Your turn'
    : zh ? '等待网页确认' : 'Page approval needed'
}

async function focusTab(tabId: number) {
  const current = await chrome.tabs.get(tabId)
  if (current.id !== tabId || isRestrictedUrl(current.pendingUrl || current.url)) throw new Error()
  const tab = await chrome.tabs.update(tabId, { active: true })
  if (tab?.id !== tabId) throw new Error()
  await chrome.windows.update(tab.windowId, { focused: true })
}

export function PageApprovals({ panel }: { panel: PanelFlows }) {
  const zh = panel.lang === 'zh'
  const [now, setNow] = useState(Date.now)
  const [failed, setFailed] = useState('')
  const [locating, setLocating] = useState('')
  const [located, setLocated] = useState('')
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  const locate = async (id: string) => {
    if (locating) return
    setLocating(id)
    setFailed('')
    setLocated('')
    try {
      const state = await safeSendMessage<ExtensionState>({ type: 'browserpilot:get-state' })
      const prompt = state?.pageApprovals?.find(item => item.id === id && item.expiresAt > Date.now())
      if (!prompt || !state?.attachedTabs.some(tab => tab.tabId === prompt.tabId)) return setFailed(id)
      await focusTab(prompt.tabId)
      setLocated(id)
    } catch { setFailed(id) }
    finally { setLocating('') }
  }
  return <>{panel.approvals.map(prompt => {
    const seconds = Math.ceil((prompt.expiresAt - now) / 1000)
    if (seconds <= 0) return null
    const tab = panel.controlledTab?.(prompt.tabId)
    const title = displayLabel(tab?.title).slice(0, 64)
    const task = displayLabel(tab?.taskLabel)
    const manual = prompt.action === 'handoff'
    const time = seconds > 59 ? Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0')
      : zh ? seconds + ' 秒' : seconds + 's'
    return <div key={prompt.id} class="task-approval">
      <div class="task-approval-head">
        <strong role="status">{requestTitle(prompt.action, zh)}</strong>
        <time>{zh ? '剩余 ' + time : time + ' left'}</time>
      </div>
      <span><PageMark tab={tab} lang={panel.lang} /> {sourceLabel(prompt.source, zh)}
        {!(manual || prompt.action === 'handoff_choice') && ' · ' + readableAction(prompt.action, panel.lang)}
        {task && task !== title && <>{' · '}<bdi>{task}</bdi></>}
        {' · '}<bdi>{title || (zh ? '目标页面' : 'Target page')}</bdi></span>
      <div>
        <button class="primary" disabled={!!locating} onClick={() => void locate(prompt.id)}>{locating === prompt.id
          ? zh ? '正在切换…' : 'Switching…'
          : prompt.action === 'handoff_choice' ? zh ? '前往网页选择 ↗' : 'Choose in tab ↗'
            : manual ? zh ? '前往网页操作 ↗' : 'Go to tab ↗' : zh ? '前往网页确认 ↗' : 'Review in tab ↗'}</button>
      </div>
      {located === prompt.id && <span role="status">{zh ? '已切回原网页，请在页面卡片上操作。' : 'Tab opened. Use the card on the page.'}</span>}
      {failed === prompt.id && <span role="alert">{zh ? '网页已关闭或请求已失效。' : 'Page closed or request expired.'}</span>}
    </div>
  })}</>
}

export function TaskSummaryRow({ item, panel }: { item: TaskSummary; panel: PanelFlows }) {
  const { lang } = panel
  const zh = lang === 'zh'
  const source = sourceLabel(item.source, zh)
  const tab = item.tabId == null ? undefined : panel.controlledTab?.(item.tabId)
  const action = readableAction(item.action, lang)
  const conversation = item.source === 'chat' ? panel.archivedTitle?.(item) : undefined
  const label = conversation || (item.command ? '/' + item.command : action)
  const duration = item.finishedAt && Math.max(0, item.finishedAt - item.startedAt)
  const waiting = item.status === 'running' && panel.approvals.some(p => p.runId === item.runId)
  const state = waiting ? 'approval' : item.status
  const { label: outcome, hint } = summaryOutcome(item, lang)
  const [locating, setLocating] = useState<'idle' | 'pending' | 'found' | 'gone'>('idle')
  useEffect(() => {
    if (locating !== 'found') return
    const timeout = setTimeout(() => setLocating('idle'), 1800)
    return () => clearTimeout(timeout)
  }, [locating])
  const locate = async () => {
    if (item.tabId == null || locating === 'pending') return
    setLocating('pending')
    try {
      await focusTab(item.tabId)
      setLocating('found')
    } catch { setLocating('gone') }
  }
  const metadata = [
    source, new Date(item.startedAt).toLocaleTimeString(), duration != null ? duration + ' ms' : undefined,
    item.tabId != null ? (zh ? '标签页 ' : 'Tab ') + item.tabId : undefined,
  ].filter(Boolean).join(' · ')
  const status = outcome ?? (waiting && item.action === 'handoff' ? zh ? '等你操作' : 'Your turn'
    : waiting && item.action === 'handoff_choice' ? zh ? '等你选择' : 'Your choice'
    : item.status === 'done' && item.action === 'handoff_choice' ? zh ? '已回答' : 'Answered'
    : taskStatus(state, lang))
  return <details class={'task-summary is-' + state} data-source={item.source}>
    <summary class="flow-history-row">
      <PageMark tab={tab} lang={lang} />
      <span class="flow-label">
        <strong>{label}</strong>
        <span><time>{new Date(item.startedAt).toTimeString().slice(0, 5)}</time>
          <bdi>{item.agent || source}</bdi>
          {item.total != null ? <span>{item.completed} / {item.total}</span>
            : duration != null && <span>{duration < 1000 ? '<1' : Math.round(duration / 1000)}{zh ? ' 秒' : 's'}</span>}
        </span>
      </span>
      <span class="flow-state">{status}</span>
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>
    </summary>
    <div class="summary-info">
      {conversation && item.conversationId && item.replyId &&
        <button class="task-chat" disabled={panel.busy || panel.runningAgent} onClick={() => panel.openChat?.({
          runId: item.runId, replyId: item.replyId!, conversationId: item.conversationId!,
        })}>{zh ? '回到对话' : 'Open chat'}</button>}
      {(hint || (item.tabId != null && item.action !== 'close_tab')) && <div class="task-guidance">
        {hint && <span>{hint}</span>}
        {item.tabId != null && <button type="button" class="task-locate" disabled={locating === 'pending'} onClick={() => void locate()}>
          {locating === 'pending' ? zh ? '正在定位…' : 'Opening…'
            : locating === 'found' ? zh ? '已定位' : 'Tab opened'
              : zh ? '查看标签页' : 'View tab'}
        </button>}
        {locating === 'gone' && <span role="status">{zh ? '标签页已关闭或无法访问。' : 'This tab is closed or unavailable.'}</span>}
      </div>}
      <TaskLog panel={panel} runId={item.runId} metadata={metadata} />
    </div>
  </details>
}
