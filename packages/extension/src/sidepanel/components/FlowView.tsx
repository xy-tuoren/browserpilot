import { render } from 'preact'
import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { ExtensionLanguage } from '@browserpilot/protocol'
import { MESSAGES } from '../../i18n.js'
import { PanelIllustration } from './PanelIllustration.js'
import { PageMark } from './ControlledTabs.js'
import { AgentTaskView, TaskLog } from './AgentTaskView.js'
import { PageApprovals, requestTitle, sourceLabel, TaskSummaryRow } from './TaskHistory.js'
import { canReplace, copyFlow } from './CopyFlow.js'
import { taskStatus } from '../task-model.js'
import { positionMenu } from './PanelDialog.js'
import { flowSites, samePage, type FlowPreview, type PanelRun } from '../flow-model.js'
import type { PanelFlows } from '../flows.js'
import { dateLabel, inputLabel } from '../shortcut-editor.js'
import { demoRepairHint, flowTitle, runMessage, runStatus, stepLabel, stepSummary } from '../flow-copy.js'

const icons = {
  copy: 'M8 8h12v12H8z M4 16V4h12',
  pin: 'M6 3h12m-2 0v7l3 5H5l3-5V3m4 12v7',
  edit: 'M4 16 16 4l4 4L8 20H4zm10-10 4 4',
  list: 'M8 6h12M8 12h12M8 18h12M3 6h.5M3 12h.5M3 18h.5',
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
  const page = panel.controlledTab?.(target.tabId)
  return <div class="flow-target">
    {page?.pageMark ? <PageMark tab={page} lang={panel.lang} /> : <Icon name="tab" />}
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
          {!flow.demo && (step.inputName || step.detail) && <code title={step.detail}>
            {step.inputName ? inputLabel(step.inputName, zh) : step.detail}
            {step.datePreset && ' · ' + dateLabel(step.datePreset, zh)}
          </code>}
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
  const original = run.original ?? run
  if (panel.confirming) return <div class="flow-confirm">
    <div class="flow-note" role="alert">{run.flow.demo
      ? zh ? '将重新筛选示例订单，并核对列表和角标。' : 'Filter the sample orders again and check both counts.'
      : zh ? '会从第 1 步重新执行，之前的填写或提交可能重复。请先核对原页面。'
      : 'This starts again at step 1. Check the original page first to avoid duplicate entries or submissions.'}</div>
    <div class="flow-actions">
      <button onClick={() => panel.confirmReplay(false)}>{zh ? '取消' : 'Cancel'}</button>
      <button class="flow-confirm-run primary" disabled={!!panel.blocked} onClick={() => void panel.run(original.flow, original.target).catch(() => {})}>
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
      {run.status === 'failed' && panel.onRunTab && !run.flow.demo && run.reason !== 'blocked' && panel.openAgent &&
        <button class="flow-repair" disabled={panel.busy || !!panel.blocked} onClick={() => void panel.diagnose(run)}>
          {zh ? '请 AI 排查' : 'Ask AI to diagnose'}
        </button>}
      {(run.recheckIndex === undefined || run.original) && run.reason !== 'changed' && run.reason !== 'invalid' &&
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
  if (panel.busy && run.finishedAt) return <div class="flow-task is-starting" role="status">
    {zh ? '正在核对目标页面…' : 'Checking the target page…'}
  </div>
  return <div class={'flow-task is-' + status}>
    <div class="task-kicker">
      <span>{flow.demo ? zh ? '本地示例' : 'Local example' : run.original ? zh ? '复查快捷流' : 'Recheck' : zh ? '快捷流任务' : 'Flow task'}</span>
      <span class="flow-state" role="status">{runStatus(run, lang)}</span>
    </div>
    <div class="flow-heading"><h2>{flowTitle(flow, lang)}</h2></div>
    <Target panel={panel} task={run} />
    <div class="task-progress">
      <div class="flow-meter" aria-live="polite">
        <span>{!run.finishedAt && completed < flow.steps.length ? stepSummary(flow, completed, lang, run.recheckIndex)
          : status === 'done' ? zh ? '已完成步骤' : 'Completed steps' : zh ? '已确认进度' : 'Confirmed progress'}</span>
        <strong>{completed} / {flow.steps.length}</strong>
      </div>
      <progress aria-label={zh ? '已完成步骤' : 'Completed steps'} value={completed} max={flow.steps.length} />
      <Controls panel={panel} run={run} />
    </div>
    {note && <div class="flow-note" role={status === 'failed' || status === 'unknown' ? 'alert' : 'status'}>
      {note}<CheckDetails run={run} lang={lang} />
      {status === 'failed' && run.reason !== 'blocked' && !run.flow.demo && run.flow.revision && panel.onRunTab &&
        panel.target?.pageDigest && samePage(panel.target, run.checkedPage ?? run.target) &&
        canReplace(run.flow.steps[completed]) && run.diagnostic?.problem !== 'mismatch' &&
        <button class="flow-replace-target" disabled={!!panel.blocked}
          onClick={() => copyFlow(panel, (run.original ?? run).flow, run.recheckIndex ?? completed)}>
          {zh ? '修复此步并另存' : 'Fix this step in a copy'}
        </button>}
      {repairHint && <p class="flow-practice">{repairHint}</p>}
    </div>}
    {panel.blocked && <div class="flow-note" role="status">{panel.blocked}</div>}
    {panel.error && <div class="flow-note is-error" role="alert">{panel.error}</div>}
    {run.finishedAt && <Replay panel={panel} run={run} />}
    <Steps key={run.startedAt} flow={flow} run={run} lang={lang} />
    {run.original && <details class="task-log previous-checks">
      <summary>{zh ? '首次未通过 · 查看经过' : 'Initial check failed · View history'}</summary>
      {[run.original, ...(run.checks || [])].map(previous => <div key={previous.startedAt}>
        <p>{new Date(previous.startedAt).toTimeString().slice(0, 8)} · {runMessage(previous, lang)}</p>
        <CheckDetails run={previous} lang={lang} />
      </div>)}
    </details>}
    <TaskLog panel={panel} runId={run.runId} />
  </div>
}

function ManageFlow({ panel, flow }: { panel: PanelFlows; flow: FlowPreview }) {
  const zh = panel.lang === 'zh'
  const dialog = useRef<HTMLDialogElement>(null)
  const deleting = panel.deleting === flow.name
  const title = flowTitle(flow, panel.lang)
  const [value, setValue] = useState(flow.description || flow.name)
  const cancel = () => deleting ? panel.confirmDelete() : panel.editTitle()
  useLayoutEffect(() => {
    const el = dialog.current!
    el.showModal()
    el.querySelector('input')?.select()
    return () => el.close()
  }, [])
  const header = deleting ? zh ? '删除快捷流？' : 'Delete flow?' : zh ? '重命名快捷流' : 'Rename flow'
  return <dialog ref={dialog} class="flow-dialog manage-flow" aria-label={header} onCancel={e => {
    e.preventDefault()
    if (!panel.deletePending) cancel()
  }}>
    <form onSubmit={e => {
      e.preventDefault()
      if (deleting) void panel.remove(flow.name)
      else if (value.trim()) panel.updateDisplay(flow, { title: value.trim() })
    }}>
      <header><h2>{header}</h2></header>
      <div class="flow-dialog-body">
        {deleting ? <>
          <strong>{title}{title !== '/' + flow.name && <bdi> · /{flow.name}</bdi>}</strong>
          <p>{zh ? '将从本机删除此快捷流，无法恢复。' : 'This permanently deletes this flow from your computer.'}</p>
        </> : <>
          <label>{zh ? '显示名称' : 'Display name'}
            <input required maxLength={64} class="flow-rename-input" autoComplete="off" value={value}
              onInput={event => setValue(event.currentTarget.value)} />
          </label>
          <p>{zh ? '仅更改此浏览器的显示名称。原命令保持为 ' : 'Only the name in this browser changes. Keep using '}<bdi>/{flow.name}</bdi></p>
        </>}
        {panel.error && <div class="flow-save-error" role="alert">{panel.error}</div>}
      </div>
      <footer>
        <button type="button" autoFocus={deleting} class="flow-cancel-delete" disabled={panel.deletePending} onClick={cancel}>{zh ? '取消' : 'Cancel'}</button>
        {deleting
          ? <button type="submit" class="flow-confirm-delete danger" disabled={panel.deletePending}>{panel.deletePending ? zh ? '正在删除…' : 'Deleting…' : zh ? '确认删除' : 'Delete'}</button>
          : <button type="submit" class="primary flow-rename-save" disabled={!value.trim()}>{zh ? '保存' : 'Save'}</button>}
      </footer>
    </form>
  </dialog>
}

function FlowEntry({ panel, flow }: { panel: PanelFlows; flow: FlowPreview }) {
  const { lang, current: run } = panel
  const t = MESSAGES[lang]
  const zh = lang === 'zh'
  const active = flow.name === run?.flow.name
  const menu = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const details = useRef<HTMLDetailsElement>(null)
  const sites = flowSites(flow)
  const title = flowTitle(flow, lang)
  const [open, setOpen] = useState(false)
  const managed = panel.deleting === flow.name || panel.renaming === flow.name
  const unavailable = panel.busy || panel.deletePending || !!panel.deleting || !!panel.renaming
  useLayoutEffect(() => {
    if (!open) return
    const el = menu.current!
    const anchor = button.current!
    const update = () => {
      const rect = anchor.getBoundingClientRect()
      if (!rect.width || rect.top < 0 || rect.bottom > innerHeight) {
        el.hidePopover()
        return
      }
      positionMenu(el, anchor)
    }
    const main = document.getElementById('sp-main')
    window.addEventListener('resize', update)
    main?.addEventListener('scroll', update)
    return () => {
      window.removeEventListener('resize', update)
      main?.removeEventListener('scroll', update)
    }
  }, [open])
  useLayoutEffect(() => {
    const el = menu.current!
    button.current!.popoverTargetElement = el
    const update = () => {
      const shown = el.matches(':popover-open')
      if (shown && button.current) positionMenu(el, button.current)
      setOpen(shown)
    }
    el.addEventListener('toggle', update)
    return () => el.removeEventListener('toggle', update)
  }, [])
  const close = () => {
    if (menu.current?.hidePopover) menu.current.hidePopover()
    button.current?.focus({ preventScroll: true })
  }
  return <div class="flow-entry" data-command={flow.name}>
    <details ref={details}>
      <summary title={title}>
        <Icon name="chevron" />
        <span class="flow-label">
          <strong><bdi>{title}</bdi>{!flow.description && /^\d+$/.test(flow.name) && <small>/{flow.name}</small>}
            {flow.pinned && <span class="flow-pinned" title={zh ? '已置顶' : 'Pinned'}><Icon name="pin" /></span>}</strong>
          <span>
            {sites.length > 0 && <bdi>{sites.join(' → ')}</bdi>}
            <span>{flow.steps[0]?.action === 'script' ? zh ? '脚本' : 'Script'
              : flow.steps.length + (zh ? ' 步' : flow.steps.length === 1 ? ' step' : ' steps')}</span>
            {flow.steps.some(s => s.inputName && !s.datePreset) && <span>{zh ? '需填写' : 'Inputs'}</span>}
            {flow.steps.some(s => s.datePreset) && <span>{zh ? '动态日期' : 'Auto dates'}</span>}
          </span>
        </span>
      </summary>
      <div class="flow-scope">
        <bdi>/{flow.name} · </bdi>
        {zh ? '运行页面' : 'Run on'} · {panel.target ? <bdi>{[...new Set([panel.target.host, panel.target.title, panel.target.browser].filter(Boolean))].join(' · ')}</bdi> : t.wfTargetMissing}
      </div>
      <Steps flow={flow} lang={lang} />
      {flow.revision && panel.target?.pageDigest && flow.steps.length > 1 && <div class="flow-stepping">
        <button class="flow-run-one" disabled={unavailable || !!panel.blocked}
          onClick={() => void panel.run(flow, panel.target, { kind: 'step' }).catch(() => {})}>
          <Icon name="next" />{zh ? '逐步运行' : 'Step through'}
        </button>
        <span>{zh ? '先执行第 1 步，之后逐步确认。' : 'Run step 1, then confirm each step.'}</span>
      </div>}
    </details>
    <div class="flow-row-actions">
      <button type="button" class="wf-run-sc" disabled={!panel.target || unavailable || !!panel.blocked}
        aria-label={t.wfRun + ' ' + title}
        onClick={() => void panel.run(flow).catch(() => {})}>
        <Icon name="play" />{active && run?.status === 'starting' ? t.wfRunning : active && run?.legacy && run.status === 'done' ? t.wfRanOk : t.wfRun}
      </button>
      <button class="flow-more" ref={button} disabled={unavailable} aria-expanded={open}
        title={zh ? '管理快捷流' : 'Manage flow'} aria-label={(zh ? '管理 ' : 'Manage ') + title}
        onClick={event => {
          event.preventDefault()
          const el = menu.current!
          el.togglePopover()
          if (el.matches(':popover-open')) {
            positionMenu(el, button.current!)
            el.querySelector('button')?.focus({ preventScroll: true })
          }
        }}>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="4" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="20" cy="12" r="1.8"/></svg>
      </button>
      <div class="panel-menu flow-menu" ref={menu} popover="auto">
        <button class="menu-item flow-show-steps" onClick={() => {
          close()
          details.current!.open = true
          details.current!.querySelector('summary')?.focus()
        }}><Icon name="list" />{zh ? '查看步骤' : 'View steps'}</button>
        {flow.revision && flow.steps[0]?.action !== 'script' &&
          <button class="menu-item flow-copy" onClick={() => { close(); copyFlow(panel, flow) }}>
            <Icon name="copy" />{zh ? '另存为模板' : 'Save as template'}</button>}
        <button class="menu-item flow-rename" onClick={() => { close(); panel.editTitle(flow) }}>
          <Icon name="edit" />{zh ? '重命名' : 'Rename'}</button>
        <button class="menu-item flow-pin" onClick={() => { close(); panel.updateDisplay(flow, { pinned: !flow.pinned }) }}>
          <Icon name="pin" />{flow.pinned ? zh ? '取消置顶' : 'Unpin' : zh ? '置顶' : 'Pin to top'}</button>
        <button class="menu-item wf-del-sc" onClick={() => { close(); panel.confirmDelete(flow.name) }}>
          <Icon name="trash" />{zh ? '删除快捷流' : 'Delete flow'}</button>
      </div>
    </div>
    {managed && <ManageFlow panel={panel} flow={flow} />}
  </div>
}

function Library({ panel }: { panel: PanelFlows }) {
  const t = MESSAGES[panel.lang]
  const zh = panel.lang === 'zh'
  const [filter, setFilter] = useState('')
  const searchable = panel.items.length > 5 || !!filter
  const matches = panel.items.filter(flow =>
    [flowTitle(flow, panel.lang), '/' + flow.name, ...flowSites(flow)].join(' ').toLowerCase().includes(filter.trim().toLowerCase()))
  return <>
    {panel.blocked && <div class="flow-note" role="status">{panel.blocked}</div>}
    {panel.error && <div class="flow-note is-error" role="alert">{panel.error}</div>}
    {!!panel.items.length && !panel.target && !panel.error && <div class="flow-note" role="status">{t.wfTargetMissing}</div>}
    {searchable && <label class="flow-search">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" aria-hidden="true"><circle cx="10" cy="10" r="6.6"/><path d="m15 15 5 5"/></svg>
      <input type="search" value={filter}
      placeholder={zh ? '搜索名称、网站或命令' : 'Search by name, site or command'}
      aria-label={zh ? '搜索快捷流' : 'Search flows'} onInput={e => setFilter(e.currentTarget.value)} /></label>}
    {!panel.items.length && !panel.error && <div class="flow-empty">
      <PanelIllustration scene="flows" />
      <strong>{zh ? '把常做的事存下来' : 'Save a task you repeat'}</strong>
      <p>{t.wfNoShortcuts}</p>
    </div>}
    {!!panel.items.length && !matches.length && <p class="muted" role="status">{zh ? '没有匹配的快捷流' : 'No matching flows'}</p>}
    <div key="library" class="flow-library">
      {matches.map(flow => <FlowEntry key={flow.name} panel={panel} flow={flow} />)}
    </div>
    <div class="flow-example">
      <button type="button" class="wf-open-demo" title={zh ? '在新标签页用虚构订单练习核对页面' : 'Check sample orders in a new tab'}
        disabled={panel.busy || !!panel.blocked || panel.deletePending || !!panel.deleting}
        onClick={() => void panel.run('demo').catch(() => {})}>
        <Icon name="play" />
        {panel.openingDemo ? (zh ? '正在打开示例…' : 'Opening demo…') : (zh ? '运行本地示例' : 'Run local demo')}
      </button>
      {panel.demoError && <p class="flow-demo-error" role="alert">{panel.demoError}</p>}
    </div>
  </>
}

function History({ panel }: { panel: PanelFlows }) {
  const { lang } = panel
  const [all, setAll] = useState(false)
  const zh = lang === 'zh'
  const live = [...panel.recent, ...panel.agentHistory]
  const shown = new Set([...live, panel.current, panel.agentTask].map(item => item?.runId))
  for (const reply of panel.pendingReplies) shown.add(reply.runId)
  if (panel.agentTask?.previousRunId) shown.add(panel.agentTask.previousRunId)
  for (const prompt of panel.approvals) {
    if (prompt.expiresAt > Date.now() && prompt.runId) shown.add(prompt.runId)
  }
  // The worker can still be publishing the previous summary while a local
  // recheck is already shown. A full replay has no original and stays distinct.
  for (const item of [...panel.recent, panel.current]) {
    if (!item?.original) continue
    shown.add(item.original.runId)
    for (const prior of item.checks ?? []) shown.add(prior.runId)
  }
  const archived = panel.summaries.filter(item => !shown.has(item.runId) && item.status !== 'choice')
  const items = [...live, ...archived]
    .filter(item => item !== panel.current && item !== panel.agentTask && item.status !== 'choice')
    .sort((a, b) => (b.finishedAt ?? Infinity) - (a.finishedAt ?? Infinity) || b.startedAt - a.startedAt)
  if (!items.length && !panel.current && !panel.agentTask && !panel.controlledCount && !panel.approvals.length && !panel.pendingReplies.length) return <div class="flow-empty task-empty">
    <PanelIllustration scene="tasks" />
    <strong>{zh ? '还没有任务' : 'No tasks yet'}</strong>
    <p>{zh ? '开始任务后，在这里查看进度和结果。' : 'Track progress and results here once a task starts.'}</p>
    <div class="task-start">
      <button type="button" onClick={() => document.getElementById('tab-chat')?.click()}>{zh ? '去对话' : 'Go to Chat'}</button>
      <button type="button" onClick={() => document.getElementById('tab-workflows')?.click()}>{zh ? '查看快捷流' : 'View flows'}</button>
    </div>
  </div>
  if (!items.length) return null
  const actionsOnly = items.every(item => 'source' in item && (item.source === 'cli' || item.source === 'mcp'))
  return <div class="flow-history">
    <div class="section-head">
      <h2>{actionsOnly ? zh ? '最近操作' : 'Recent actions' : zh ? '最近任务' : 'Recent tasks'}</h2>
      <div class="head-actions">
        {items.length > 3 && <button class="fmt-btn" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? zh ? '收起' : 'Less' : zh ? '全部记录' : 'View all'}
        </button>}
        {items.some(item => item.finishedAt) && <button class="fmt-btn flow-clear-history" onClick={() => panel.clearHistory()}>{zh ? '清空记录' : 'Clear history'}</button>}
      </div>
    </div>
    {(all ? items : items.slice(0, 3)).map(item => {
      if ('source' in item) return <TaskSummaryRow key={item.runId} item={item} panel={panel} />
      const flow = 'flow' in item
      const title = flow ? flowTitle(item.flow, lang) : item.title
      const host = flow ? item.target.host : item.host
      const time = new Date(item.startedAt).toTimeString().slice(0, 5)
      return <button class={'flow-history-row is-' + item.status} key={item.runId || item.startedAt}
        onClick={() => flow ? panel.review(item) : panel.reviewAgent(item)} disabled={panel.busy || panel.runningAgent}>
        <span class="flow-label">
          <strong>{title}</strong>
          <span>{time}{host && <bdi>{host}</bdi>}
            {flow && item.original && <span>{zh ? '含复查' : 'Rechecked'}</span>}
          </span>
        </span>
        <span class="flow-state">{flow ? runStatus(item, lang) : taskStatus(item.status, lang)}</span>
        <Icon name="chevron" />
      </button>
    })}
  </div>
}

function PendingReplies({ panel }: { panel: PanelFlows }) {
  const zh = panel.lang === 'zh'
  const pending = panel.pendingReplies.filter(reply => reply.runId !== panel.agentTask?.runId)
  const [all, setAll] = useState(false)
  if (!pending.length) return null
  return <section class="task-replies">
    <div class="section-head">
      <h2>{zh ? '等你回答' : 'Needs your reply'} <span>{pending.length}</span></h2>
      {pending.length > 2 && <button class="fmt-btn" aria-expanded={all} onClick={() => setAll(!all)}>
        {all ? zh ? '收起' : 'Less' : zh ? '查看全部' : 'View all'}
      </button>}
    </div>
    {(all ? pending : pending.slice(0, 2)).map(item => <button key={item.runId} class="task-reply"
      disabled={panel.busy || panel.runningAgent} onClick={() => panel.openChat?.(item)}>
      <span class="flow-label">
        <strong>{item.title}</strong>
        <span>{item.agent && <bdi>{item.agent}</bdi>}
          <span>{zh ? item.questions + ' 个问题' : item.questions + (item.questions === 1 ? ' question' : ' questions')}</span>
        </span>
      </span>
      <span>{zh ? '继续回答' : 'Reply'}</span>
      <Icon name="chevron" />
    </button>)}
  </section>
}

export function renderFlows(panel: PanelFlows): void {
  const box = document.getElementById('wf-shortcuts-list')
  if (box) render(<Library panel={panel} />, box)
  const strip = document.getElementById('wf-run-strip')
  const run = panel.current
  const agent = panel.agentTask
  const current = document.getElementById('task-current')
  if (current) render(<>
    {panel.approvals.length > 0 && <PageApprovals panel={panel} />}
    <PendingReplies panel={panel} />
    {(run?.finishedAt || agent?.finishedAt) && <button class="task-back" onClick={() => panel.closeTask()}>
      <Icon name="chevron" />{panel.lang === 'zh' ? '全部任务' : 'All tasks'}
    </button>}
    {agent ? <AgentTaskView key={agent.runId} task={agent} panel={panel} />
      : run ? <Task key={run.startedAt} panel={panel} run={run} /> : null}
  </>, current)
  const approval = panel.approvals.find(item => item.expiresAt > Date.now())
  const zh = panel.lang === 'zh'
  if (strip) render(approval ? <div class="flow-strip is-paused approval-strip">
    <button onClick={() => panel.showTask?.()}>
      <span role="status">{sourceLabel(approval.source, zh)} · {requestTitle(approval.action, zh)}</span>
      <span>{zh ? '查看' : 'Review'}</span>
      <Icon name="chevron" />
    </button>
  </div> : run && (panel.busy || panel.unread) ? <div class={'flow-strip is-' + run.status}>
    <button onClick={() => { panel.dismiss(); panel.showTask?.() }}>
      <span>{flowTitle(run.flow, panel.lang)}</span>
      <span role="status">{runStatus(run, panel.lang)} {run.completed} / {run.flow.steps.length}</span>
      <Icon name="chevron" />
    </button>
    {!panel.busy && <button class="flow-dismiss" aria-label={panel.lang === 'zh' ? '收起结果' : 'Dismiss result'}
      onClick={() => panel.dismiss()}><Icon name="close" /></button>}
  </div> : agent && !agent.finishedAt ? <div class={'flow-strip is-' + agent.status}>
    <button onClick={() => panel.showTask?.()}>
      <span>{agent.title}</span>
      <span role="status">{taskStatus(agent.status, panel.lang)}</span>
      <Icon name="chevron" />
    </button>
  </div> : null, strip)
  const history = document.getElementById('wf-history')
  if (history) render(<History panel={panel} />, history)
}
