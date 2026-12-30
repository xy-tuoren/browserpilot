import { useEffect, useState } from 'preact/hooks'
import type { ExtensionLanguage } from '@browserpilot/protocol'
import type { PanelFlows } from '../flows.js'
import { getDaemonConnection } from '../api.js'
import { PageMark } from './ControlledTabs.js'
import { matchingActivity, readableAction, taskStatus, type AgentTask } from '../task-model.js'

function Elapsed({ task, lang }: { task: AgentTask; lang: ExtensionLanguage }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (task.finishedAt) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [task.finishedAt])
  const seconds = Math.max(0, Math.floor(((task.finishedAt || now) - task.startedAt) / 1000))
  return <time>{seconds || '<1'}{lang === 'zh' ? ' 秒' : 's'}</time>
}

export function TaskLog({ panel, runId, earlier, metadata }: {
  panel: PanelFlows; runId?: string; earlier?: AgentTask['earlier']; metadata?: string
}) {
  const entries = [
    ...(earlier ?? []).flatMap(group => matchingActivity(panel.activities, group.runId)),
    ...matchingActivity(panel.activities, runId),
  ]
  if (!entries.length && !metadata) return null
  const zh = panel.lang === 'zh'
  return <details class="task-log">
    <summary>{zh ? '技术详情' : 'Technical details'}</summary>
    {metadata && <div class="task-log-meta">{metadata}</div>}
    {entries.map(e => <div class="task-log-row" key={e.id}>
      <time>{new Date(e.timestamp).toTimeString().slice(0, 8)}</time>
      <code>{e.action}</code>
      <span class={e.status}>{e.status === 'error' ? zh ? '失败' : 'Failed' : e.status === 'ok' ? zh ? '成功' : 'OK' : ''}</span>
      <span>{e.durationMs !== undefined ? e.durationMs + ' ms' : ''}</span>
    </div>)}
  </details>
}

export function AgentTaskView({ task, panel }: { task: AgentTask; panel: PanelFlows }) {
  const { lang } = panel
  const zh = lang === 'zh'
  const [missing, setMissing] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const focus = async () => {
    try {
      const conn = await getDaemonConnection()
      if (!task.clientId || conn?.clientId !== task.clientId || panel.agentTask !== task) throw new Error()
      const tab = await chrome.tabs.update(task.tabId, { active: true })
      if (!tab || tab.id !== task.tabId) throw new Error()
      await chrome.windows.update(tab.windowId, { focused: true })
      setMissing(false)
    } catch { setMissing(true) }
  }
  const { status } = task
  const tools = task.actions
  const observed = matchingActivity(panel.activities, task.runId).filter(e => e.action !== 'batch')
  const running = tools.find(t => t.status === 'running')
  const current = observed.length ? [...observed, ...(running && !task.finishedAt ? [running] : [])] : tools
  const prior = (task.earlier ?? []).flatMap<(typeof current)[number]>(group => {
    const recorded = matchingActivity(panel.activities, group.runId).filter(e => e.action !== 'batch')
    return recorded.length ? recorded : group.actions
  })
  const actions = [...prior, ...current]
  let label = taskStatus(status, lang)
  if (status === 'choice') {
    const count = panel.pendingReplies.find(item => item.runId === task.runId)?.questions
    label = count ? zh ? count + ' 个问题' : count === 1 ? '1 question' : count + ' questions'
      : zh ? '查看 Agent 的问题' : 'Review the question'
  }
  if (status === 'running') label = running ? readableAction(running.action, lang)
    : zh ? '正在处理请求' : 'Working on your request'
  if (status === 'done') label = actions.length
    ? zh ? actions.length + ' 项操作' : actions.length === 1 ? '1 action' : actions.length + ' actions'
    : zh ? '已回复' : 'Reply ready'
  const decision = status === 'approval' || status === 'choice'
  const shown = expanded ? actions : actions.slice(-5)
  return <div class={'flow-task agent-task is-' + status}>
    <div class="task-kicker"><span>{zh ? '对话任务' : 'Chat task'}{task.agent && ' · ' + task.agent}</span><span class="flow-state" role="status">{taskStatus(status, lang)}</span></div>
    <div class="flow-heading"><h2>{task.title}</h2></div>
    <button class="task-host" onClick={() => void focus()} disabled={!task.clientId} title={zh ? '回到起始页' : 'Go to starting tab'}>
      <PageMark tab={panel.controlledTab?.(task.tabId)} lang={lang} />
      <bdi>{task.host || (zh ? '起始页' : 'Starting tab')}</bdi><span aria-hidden="true">↗</span>
    </button>
    {missing && <div class="flow-note is-error" role="alert">{zh ? '原页面已关闭或连接已变化。' : 'Tab closed or connection changed.'}</div>}
    <div class="task-progress">
      <div class="flow-meter"><span>{label}</span>
        {!decision && <span>{prior.length > 0 && (zh ? '本轮 ' : 'This turn ')}<Elapsed task={task} lang={lang} /></span>}
      </div>
      {status === 'unknown' && <p>{zh ? '没有收到完整结果，请核对页面后再操作。' : 'Result unconfirmed. Check the page before retrying.'}</p>}
      {task.takeover && <p role="status">{task.takeover === 'ok' ? zh ? '已交还起始页。' : 'Starting page released.'
        : zh ? '未确认页面已断开，请检查受控标签页。' : 'Release unconfirmed. Check controlled tabs.'}</p>}
      <div class="flow-actions">
        <button class={'task-chat' + (decision ? ' primary' : '')} onClick={() => panel.openChat?.(task)}>
          {status === 'choice' ? zh ? '继续回答' : 'Reply in chat'
            : decision ? zh ? '去对话处理' : 'Respond in chat' : zh ? '查看对话' : 'Open chat'}
        </button>
        {!task.finishedAt && <button class="agent-takeover" disabled={status === 'stopping'} onClick={() => panel.stopChat?.(task)}>
          {zh ? '停止并接管' : 'Stop & take over'}
        </button>}
      </div>
    </div>
    {actions.length > 5 && <button class="flow-expand-steps" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? zh ? '只看最近 5 步' : 'Last 5 actions' : zh ? '查看此前操作' : 'Earlier actions'}
    </button>}
    <ol class="flow-steps">
      {shown.map((action, index) => {
        const active = action.status === 'running' && !task.finishedAt
        const tone = action.status === 'ok' ? 'done' : action.status === 'error' ? 'failed' : active ? 'active' : 'pending'
        const duration = 'durationMs' in action ? action.durationMs : undefined
        const resumed = prior.length > 0 && actions.length - shown.length + index === prior.length
        return <li key={index} class={'flow-step is-' + tone}>
          <span class="flow-marker" aria-hidden="true">{tone === 'done'
            ? <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"><path d="m4 10 4 4 8-8"/></svg>
            : tone === 'failed' ? '!' : '·'}</span>
          <span>{resumed && <small class="task-after-answer">{zh ? '回答后' : 'After reply'}</small>}{readableAction(action.action, lang)}</span>
          <span class="task-outcome">{tone === 'done' ? <>
            <span class="sr-only">{zh ? '已完成' : 'Done'}</span>
            {duration !== undefined && <time>{duration < 1000 ? Math.round(duration) + ' ms'
              : (duration / 1000).toFixed(1) + (zh ? ' 秒' : 's')}</time>}
          </> : tone === 'failed' ? zh ? '失败' : 'Failed' : active ? zh ? '运行中' : 'Running'
            : zh ? '未确认' : 'Unconfirmed'}</span>
        </li>
      })}
    </ol>
    <TaskLog runId={task.runId} panel={panel} earlier={task.earlier} />
  </div>
}
