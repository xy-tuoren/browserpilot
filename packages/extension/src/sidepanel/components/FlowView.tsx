import { render } from 'preact'
import { useState } from 'preact/hooks'
import type { ExtensionLanguage } from '@browserpilot/protocol'
import { MESSAGES } from '../../i18n.js'
import type { FlowPreview, PanelRun } from '../flow-model.js'
import type { PanelFlows } from '../flows.js'
import { DemoButton } from './Welcome.js'
import { demoRepairHint, flowTitle, runMessage, runStatus, stepLabel } from '../flow-copy.js'

const icons = {
  tab: 'M3 5h18v14H3z M3 10h18 M7 7.5h1',
  check: 'm5 12 4 4L19 6',
  close: 'm6 6 12 12M18 6 6 18',
  play: 'M6 4v16l13-8z',
  next: 'M5 5v14l10-7z M19 5v14',
  chevron: 'm9 6 6 6-6 6',
  trash: 'M4 6h16 M9 6V3h6v3 M6 6l1 15h10l1-15 M10 10v7 M14 10v7',
  pause: 'M8 5v14M16 5v14',
  stop: 'M6 6h12v12H6z',
  repeat: 'M4 11a8 8 0 1 1 1 5M4 5v6h6',
}

function Icon({ name }: { name: keyof typeof icons }) {
  return <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"
    stroke-linejoin="round" aria-hidden="true"><path d={icons[name]} /></svg>
}

function Target({ panel, task }: { panel: PanelFlows; task?: PanelRun }) {
  const target = task && (!panel.onRunTab || task.finishedAt) ? task.target : panel.target
  const zh = panel.lang === 'zh'
  if (!target) return <div class="flow-note">{MESSAGES[panel.lang].wfTargetMissing}</div>
  return <div class="flow-target">
    <Icon name="tab" />
    <div>
      <strong>{target.title || (zh ? '目标页面' : 'Target page')}</strong>
      <span>{target.host && target.host !== target.title && <bdi>{target.host}</bdi>}
        <span title={(zh ? '标签页 ' : 'Tab ') + target.tabId}>
          {target.browser || (zh ? '标签页 ' : 'Tab ') + target.tabId}
        </span>
      </span>
    </div>
    {task?.finishedAt && task.flow.demo?.returnTabId !== undefined && panel.onRunTab && (
      <button class="flow-return" disabled={panel.busy} onClick={() => void panel.focusTarget('previous')}>
        {zh ? '返回原标签页' : 'Previous tab'}
      </button>
    )}
    {task && !panel.onRunTab && <button class="flow-focus" onClick={() => void panel.focusTarget()}>
      {zh ? '回到目标页' : 'Go to tab'}
    </button>}
  </div>
}

function Steps({ flow, run, lang }: { flow: FlowPreview; run?: PanelRun; lang: ExtensionLanguage }) {
  const [expanded, setExpanded] = useState(false)
  const zh = lang === 'zh'
  const total = flow.steps.length
  const compact = run && total > 5
  const start = compact && !expanded ? Math.max(0, Math.min(run.completed - 2, total - 5)) : 0
  const visible = compact && !expanded ? flow.steps.slice(start, start + 5) : flow.steps
  return <>
    {compact && <button class="flow-expand-steps" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? (zh ? '聚焦当前步骤' : 'Focus on current step')
        : zh ? '查看全部 ' + total + ' 步' : 'Show all ' + total + ' steps'}
    </button>}
    <ol class={'flow-steps' + (expanded ? ' expanded' : '')} start={start + 1}>
      {visible.map((step, offset) => {
        const index = start + offset
        const here = run && run.completed === index && run.runId
        const status = run && index < run.completed ? 'done'
          : here && run.status === 'failed' ? 'failed' : here && !run.finishedAt ? 'active' : 'pending'
        const marker = (run?.recheckIndex ?? index) + 1
        const label = status === 'done' ? (zh ? '已完成' : 'Done') : status === 'failed' ? (zh ? '未通过' : 'Failed') : ''
        return <li key={index} class={'flow-step is-' + status} aria-current={status === 'active' ? 'step' : undefined}>
          <span class="flow-marker">
            {label ? <><Icon name={status === 'done' ? 'check' : 'close'} /><span class="sr-only">{marker} {label}</span></> : marker}
          </span>
          <span>{stepLabel(flow, index, lang, run?.recheckIndex)}</span>
          {!flow.demo && step.detail && <code title={step.detail}>{step.detail}</code>}
        </li>
      })}
    </ol>
  </>
}

function Controls({ panel, run }: { panel: PanelFlows; run: PanelRun }) {
  const zh = panel.lang === 'zh'
  const paused = run.status === 'paused'
  const more = run.completed + 1 < run.flow.steps.length
  const pending = Boolean(panel.pendingControl)
  if (run.finishedAt || !run.runId || run.status === 'stopping') return null
  if (!paused && !more) {
    return <p class="flow-hint">{zh ? '正在执行最后一步，无法中途接管。' : 'The last step is already in progress.'}</p>
  }
  return <div class="flow-actions flow-controls">
    {paused && more && <button class="flow-next" disabled={pending || !!panel.blocked} onClick={() => void panel.control('next')}>
      <Icon name="next" />{zh ? '下一步' : 'Next step'}
    </button>}
    {paused
      ? <button class="flow-resume primary" disabled={pending || !!panel.blocked} onClick={() => void panel.control('resume')}>
          <Icon name="play" />{more ? (zh ? '继续全部' : 'Run rest') : (zh ? '继续运行' : 'Resume')}
        </button>
      : <button class="flow-pause" disabled={pending || !!panel.blocked || run.status !== 'running'} onClick={() => void panel.control('pause')}>
          <Icon name="pause" />{zh ? '暂停并接管' : 'Take over'}
        </button>}
    <button class="flow-stop" disabled={pending} onClick={() => void panel.control('stop')}>
      <Icon name="stop" />{zh ? '停止' : 'Stop'}
    </button>
  </div>
}

function Replay({ panel, run }: { panel: PanelFlows; run: PanelRun }) {
  const zh = panel.lang === 'zh'
  if (panel.confirming) return <div class="flow-confirm">
    <div class="flow-note" role="alert">{run.flow.demo
      ? zh ? '将重新筛选示例订单，并核对列表和角标。' : 'Filter the sample orders again and check both counts.'
      : zh ? '会从第 1 步重新执行，之前的填写或提交可能重复。请先核对原页面。'
      : 'This starts again at step 1. Check the original page first to avoid duplicate entries or submissions.'}</div>
    <div class="flow-actions">
      <button onClick={() => panel.confirmReplay(false)}>{zh ? '取消' : 'Cancel'}</button>
      <button class="flow-confirm-run primary" disabled={!!panel.blocked} onClick={() => void panel.run(run.flow, run.target).catch(() => {})}>
        {zh ? '确认重跑' : 'Confirm replay'}
      </button>
    </div>
  </div>
  return <>
    {panel.canRecheck && <div class="flow-actions">
      <button class="flow-recheck primary" disabled={panel.busy || !!panel.blocked} onClick={() => panel.recheck()}>
        <Icon name="check" />{zh ? '仅复查本步' : 'Recheck this step only'}
      </button>
    </div>}
    <div class="flow-actions">
      <button class="flow-back" disabled={panel.busy} onClick={() => panel.back()}>{zh ? '返回列表' : 'Back to list'}</button>
      {run.recheckIndex === undefined && run.reason !== 'changed' && run.reason !== 'invalid' &&
        <button class="flow-retry" disabled={panel.busy || !!panel.blocked} onClick={() => panel.confirmReplay(true)}>
          <Icon name="repeat" />{zh ? '重新运行' : 'Run again'}
        </button>}
    </div>
  </>
}

function Difference({ text, other, lang }: { text: string; other: string; lang: ExtensionLanguage }) {
  if (!text) return <em>{lang === 'zh' ? '空文本' : 'Empty text'}</em>
  const value = Array.from(text)
  const reference = Array.from(other)
  const length = Math.min(value.length, reference.length)
  let left = 0
  let right = 0
  while (left < length && value[left] === reference[left]) left++
  while (right < length - left && value.at(-1 - right) === reference.at(-1 - right)) right++
  const end = value.length - right
  return <bdi>{value.slice(0, left).join('')}<mark>{value.slice(left, end).join('')}</mark>{value.slice(end).join('')}</bdi>
}

function CheckDetails({ run, lang }: { run: PanelRun; lang: ExtensionLanguage }) {
  const info = run.diagnostic
  if (info?.kind !== 'text' || info.problem !== 'mismatch' || info.expected === undefined || info.actual === undefined) return null
  return <dl class="flow-comparison">
    <dt>{lang === 'zh' ? '预期包含' : 'Expected to contain'}</dt>
    <dd><Difference text={info.expected} other={info.actual} lang={lang} /></dd>
    <dt>{lang === 'zh' ? '实际读到' : 'Actual'}</dt>
    <dd><Difference text={info.actual} other={info.expected} lang={lang} /></dd>
  </dl>
}

function Task({ panel, run }: { panel: PanelFlows; run: PanelRun }) {
  const { lang } = panel
  const { flow, status, completed } = run
  const note = runMessage(run, lang)
  const repairHint = demoRepairHint(run, lang)
  const zh = lang === 'zh'
  return <div class={'flow-task is-' + status}>
    <div class="flow-heading">
      <h2>{flowTitle(flow, lang)}</h2>
      <span class="flow-state" role="status">{runStatus(run, lang)}</span>
    </div>
    <Target panel={panel} task={run} />
    <div class="flow-meter" aria-live="polite">
      <span>{flow.demo ? (zh ? '本地示例' : 'Local demo') : flow.description ? '/' + flow.name : zh ? '执行进度' : 'Progress'}</span>
      <strong>{completed} / {flow.steps.length}</strong>
    </div>
    <Steps key={run.startedAt} flow={flow} run={run} lang={lang} />
    {note && <div class="flow-note" role={status === 'failed' || status === 'unknown' ? 'alert' : 'status'}>
      {note}<CheckDetails run={run} lang={lang} />
      {repairHint && <p class="flow-practice">{repairHint}</p>}
    </div>}
    {panel.blocked && <div class="flow-note" role="status">{panel.blocked}</div>}
    {panel.error && <div class="flow-note is-error" role="alert">{panel.error}</div>}
    <Controls panel={panel} run={run} />
    {run.finishedAt && <Replay panel={panel} run={run} />}
  </div>
}

function Library({ panel }: { panel: PanelFlows }) {
  const t = MESSAGES[panel.lang]
  const zh = panel.lang === 'zh'
  const run = panel.current
  if (run && !run.legacy && (run.status !== 'starting' || run.flow.demo)) return <Task panel={panel} run={run} />
  return <>
    {panel.items.length > 0 && <Target panel={panel} />}
    {panel.blocked && <div class="flow-note" role="status">{panel.blocked}</div>}
    {panel.error && <div class="flow-note is-error" role="alert">{panel.error}</div>}
    {!panel.items.length && !panel.error && <div class="empty-box">
      <div>{t.wfNoShortcuts}</div>
      <button type="button" class="fmt-btn primary empty-cta wf-go-record" onClick={panel.openRecorder}>{t.wfStartRecordingCta}</button>
    </div>}
    {panel.items.length > 0 && <div class="section-head flow-section-head">
      <h2>{zh ? '我的快捷流' : 'My flows'} <span>{panel.items.length}</span></h2>
      <button class="wf-go-record" onClick={panel.openRecorder}>{zh ? '录制新流程' : 'Record flow'}</button>
    </div>}
    <div key="library" class="flow-library">
      {panel.items.map((flow) => {
        const active = flow.name === run?.flow.name
        return <div key={flow.name} class="flow-entry">
          <details onToggle={(event) => {
            if (!event.currentTarget.open && panel.deleting === flow.name) panel.confirmDelete()
          }}>
            <summary>
              <Icon name="chevron" />
              <span class="flow-label">
                <strong>{flow.description || '/' + flow.name}</strong>
                <span>{flow.description && <bdi>/{flow.name}</bdi>}<span>{flow.steps[0]?.action === 'script'
                  ? (zh ? '脚本' : 'Script') : flow.steps.length + (zh ? ' 步' : flow.steps.length === 1 ? ' step' : ' steps')}</span></span>
              </span>
            </summary>
            <Steps flow={flow} lang={panel.lang} />
            {flow.revision && panel.target?.pageDigest && flow.steps.length > 1 && <div class="flow-stepping">
              <button class="flow-run-one" disabled={panel.busy || !!panel.blocked || panel.deletePending || !!panel.deleting}
                onClick={() => void panel.run(flow, panel.target, { kind: 'step' }).catch(() => {})}>
                <Icon name="next" />{zh ? '逐步运行' : 'Step through'}
              </button>
              <span>{zh ? '先执行第 1 步，之后逐步确认。' : 'Run step 1, then confirm each step.'}</span>
            </div>}
            <div class="flow-delete">
              {panel.deleting === flow.name ? <>
                <span>{zh ? '删除后无法恢复。' : 'This cannot be undone.'}</span>
                <button class="flow-cancel-delete" disabled={panel.deletePending} onClick={() => panel.confirmDelete()}>
                  {zh ? '取消' : 'Cancel'}
                </button>
                <button class="flow-confirm-delete" disabled={panel.deletePending} onClick={() => void panel.remove(flow.name)}>
                  {zh ? '确认删除' : 'Delete'}
                </button>
              </> : <button class="wf-del-sc" disabled={panel.busy || panel.deletePending} onClick={() => panel.confirmDelete(flow.name)}>
                <Icon name="trash" />{zh ? '删除快捷流' : 'Delete flow'}
              </button>}
            </div>
          </details>
          <button type="button" class="wf-run-sc" disabled={!panel.target || panel.busy || !!panel.blocked || panel.deletePending || !!panel.deleting}
            onClick={() => void panel.run(flow).catch(() => {})}>
            <Icon name="play" />{active && run?.status === 'starting' ? t.wfRunning : active && run?.status === 'done' ? t.wfRanOk : t.wfRun}
          </button>
        </div>
      })}
    </div>
    <div class="flow-example">
      <span>{zh ? '用虚构订单练习核对页面' : 'Practice with sample orders'}</span>
      <DemoButton panel={panel} compact />
    </div>
  </>
}

function History({ panel }: { panel: PanelFlows }) {
  if (!panel.recent.length) return null
  const zh = panel.lang === 'zh'
  return <details class="flow-history disclosure">
    <summary>
      <span>{zh ? '快捷流历史' : 'Flow history'}</span>
      <span class="count">{panel.recent.length}</span>
    </summary>
    <div class="section-head">
      <h2>{zh ? '本次侧栏的运行记录' : 'Flows in this session'}</h2>
      <button class="fmt-btn flow-clear-history" onClick={() => panel.clearHistory()}>{zh ? '清空' : 'Clear'}</button>
    </div>
    {panel.recent.map((run) => <button class={'flow-history-row is-' + run.status} key={run.startedAt}
      onClick={() => panel.review(run)} disabled={panel.busy}>
      <span class="flow-label">
        <strong>{flowTitle(run.flow, panel.lang)}</strong>
        {run.recheckIndex !== undefined && <span>{zh ? '复查第 ' + (run.recheckIndex + 1) + ' 步' : 'Recheck step ' + (run.recheckIndex + 1)}</span>}
        <span>{new Date(run.startedAt).toTimeString().slice(0, 8)}　{run.target.host}</span>
      </span>
      <span class="flow-state">{runStatus(run, panel.lang)}</span>
      <Icon name="chevron" />
    </button>)}
  </details>
}

export function renderFlows(panel: PanelFlows): void {
  const box = document.getElementById('wf-shortcuts-list')
  if (box) render(<Library panel={panel} />, box)
  const strip = document.getElementById('wf-run-strip')
  const run = panel.current
  if (strip) render(run && (panel.busy || panel.unread) ? <div class={'flow-strip is-' + run.status}>
    <button onClick={() => { panel.dismiss(); panel.show?.() }}>
      <span>{run.flow.demo ? flowTitle(run.flow, panel.lang) : '/' + run.flow.name}</span>
      <span role="status">{runStatus(run, panel.lang)} {run.completed} / {run.flow.steps.length}</span>
      <Icon name="chevron" />
    </button>
    {!panel.busy && <button class="flow-dismiss" aria-label={panel.lang === 'zh' ? '收起结果' : 'Dismiss result'}
      onClick={() => panel.dismiss()}><Icon name="close" /></button>}
  </div> : null, strip)
  const history = document.getElementById('wf-history')
  if (history) render(<History panel={panel} />, history)
}
