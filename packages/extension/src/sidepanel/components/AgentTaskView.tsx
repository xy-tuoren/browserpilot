import { useEffect, useState } from 'preact/hooks'
import type { ExtensionLanguage } from '@browserpilot/protocol'
import type { PanelFlows } from '../flows.js'
import { getDaemonConnection } from '../api.js'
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

export function TaskLog({ panel, runId }: { panel: PanelFlows; runId?: string }) {
  const entries = matchingActivity(panel.activities, runId)
  if (!entries.length) return null
  const zh = panel.lang === 'zh'
  return <details class="task-log">
    <summary>{zh ? '技术详情' : 'Technical details'}</summary>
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
  const actions = observed.length ? [...observed, ...(running && !task.finishedAt ? [running] : [])] : tools
  let label = taskStatus(status, lang)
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
      <bdi>{task.host || (zh ? '起始页' : 'Starting tab')}</bdi><span aria-hidden="true">↗</span>
    </button>
    {missing && <div class="flow-note is-error" role="alert">{zh ? '原页面已关闭或连接已变化。' : 'Tab closed or connection changed.'}</div>}
    <div class="task-progress">
      <div class="flow-meter"><span>{label}</span><Elapsed task={task} lang={lang} /></div>
      {status === 'unknown' && <p>{zh ? '没有收到完整结果，请核对页面后再操作。' : 'Result unconfirmed. Check the page before retrying.'}</p>}
      {task.takeover && <p role="status">{task.takeover === 'ok' ? zh ? '已交还起始页。' : 'Starting page released.'
        : zh ? '未确认页面已断开，请检查受控标签页。' : 'Release unconfirmed. Check controlled tabs.'}</p>}
      <div class="flow-actions">
        <button class={'task-chat' + (decision || task.finishedAt ? ' primary' : '')} onClick={() => panel.openChat?.(task)}>
          {decision ? zh ? '去对话处理' : 'Respond in chat' : zh ? '查看对话' : 'Open chat'}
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
        return <li key={index} class={'flow-step is-' + tone}>
          <span class="flow-marker" aria-hidden="true">{tone === 'done' ? '✓' : tone === 'failed' ? '!' : '·'}</span>
          <span>{readableAction(action.action, lang)}</span>
          <span class="task-outcome">{tone === 'failed' ? zh ? '失败' : 'Failed' : active ? zh ? '运行中' : 'Running'
            : tone === 'pending' ? zh ? '未确认' : 'Unconfirmed' : zh ? '已完成' : 'Done'}</span>
        </li>
      })}
    </ol>
    <TaskLog runId={task.runId} panel={panel} />
  </div>
}
