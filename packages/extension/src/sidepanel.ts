import {
  activitySummary,
  buildBatchSteps,
  WORKFLOW_VERSION,
  formatStepsAsCode,
  type CodegenFormat,
  type ExtensionState,
} from '@browserpilot/protocol'
import { MESSAGES, resolveLang } from './i18n.js'
import { daemonFetchJson, safeSendMessage } from './sidepanel/api.js'
import { mountSettings } from './sidepanel/settings.js'
import { resolveTheme, systemTheme } from './theme.js'
import { SidePanelChatController } from './sidepanel/chat.js'
import { renderControlledTabs } from './sidepanel/components/ControlledTabs.js'
import { actionLabel } from './sidepanel/flow-copy.js'
import { positionMenu } from './sidepanel/components/PanelDialog.js'
import { organizeWindow } from './sidepanel/components/TabActions.js'
import { closeAllCustomSelects, enhanceCustomSelect } from './sidepanel/components/CustomSelect.js'
import { SidePanelWorkflowsController } from './sidepanel/manage.js'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
let state: ExtensionState | null = null
let activeTab: 'chat' | 'activity' | 'workflows' | 'security' = 'chat'
let flowsSubTab: 'shortcuts' | 'record' = 'shortcuts'
let codeFormat: CodegenFormat = 'playwright'

enhanceCustomSelect(document.getElementById('chat-agent') as HTMLSelectElement | null, {
  variant: 'agent',
  minMenuWidth: 236,
})
enhanceCustomSelect(document.getElementById('chat-history') as HTMLSelectElement | null, {
  variant: 'history',
  align: 'right',
  minMenuWidth: 296,
})
enhanceCustomSelect(document.getElementById('wf-agent-proto') as HTMLSelectElement | null, {
  variant: 'form',
  align: 'right',
  minMenuWidth: 132,
})

const workflowsCtrl = new SidePanelWorkflowsController(
  () => void chatCtrl.refreshShortcuts(),
  () => void chatCtrl.loadAgentsAndShortcuts(true),
  () => {
    activeTab = 'workflows'
    flowsSubTab = 'record'
    if (state) render(state)
  },
)
const chatCtrl = new SidePanelChatController(workflowsCtrl.flows, () => {
  $('tab-security').click()
  const drawer = $<HTMLDetailsElement>('sec-agents-drawer')
  drawer.open = true
  drawer.querySelector('summary')?.focus({ preventScroll: true })
  drawer.scrollIntoView({ block: 'start' })
})
workflowsCtrl.flows.show = () => {
  activeTab = 'workflows'
  flowsSubTab = 'shortcuts'
  if (state) render(state)
  $('sp-main').scrollTop = 0
  void workflowsCtrl.refreshShortcuts()
}
workflowsCtrl.flows.showTask = () => $('tab-activity').click()
workflowsCtrl.flows.controlledTab = id => state?.attachedTabs.find(tab => tab.tabId === id)
workflowsCtrl.flows.onTaskChange = () => {
  const flows = workflowsCtrl.flows
  $('tab-activity').classList.toggle('has-dot', !!flows.hasTask)
  const zh = flows.lang === 'zh'
  const notice = flows.approvals.length ? zh ? '有网页请求等你处理' : 'A page needs your input'
    : flows.pendingReplies.length ? zh ? '有对话等你回答' : 'Chat awaiting a reply'
      : flows.hasTask ? zh ? '有任务进展' : 'Task update available' : ''
  if (notice) $('tab-activity').setAttribute('aria-description', notice)
  else $('tab-activity').removeAttribute('aria-description')
  if (state && activeTab === 'activity') drawControlledTabs(state)
}
workflowsCtrl.flows.openAgent = (run, page) => {
  if (workflowsCtrl.flows.busy) return
  $('tab-chat').click()
  chatCtrl.prepareShortcut(run, page)
}
$('wf-create-ai').addEventListener('click', () => workflowsCtrl.flows.openAgent?.())
chatCtrl.init()
workflowsCtrl.init()

function downloadFlowJson(name: string, steps: Array<Record<string, unknown>>): void {
  const payload = JSON.stringify({ version: WORKFLOW_VERSION, name, steps }, null, 2) + '\n'
  const blob = new Blob([payload], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `browserpilot-flow-${Date.now()}.json`
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function fmtTime(ts: number): string {
  return new Date(ts).toTimeString().slice(0, 8)
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

const SUN_ICON_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><line x1="12" y1="2" x2="12" y2="5"/><line x1="12" y1="19" x2="12" y2="22"/><line x1="4.93" y1="4.93" x2="7.05" y2="7.05"/><line x1="16.95" y1="16.95" x2="19.07" y2="19.07"/><line x1="2" y1="12" x2="5" y2="12"/><line x1="19" y1="12" x2="22" y2="12"/><line x1="4.93" y1="19.07" x2="7.05" y2="16.95"/><line x1="16.95" y1="7.05" x2="19.07" y2="4.93"/></svg>'
const MOON_ICON_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>'
const PAUSE_ICON_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" aria-hidden="true"><line x1="9" y1="5" x2="9" y2="19"/><line x1="15" y1="5" x2="15" y2="19"/></svg>'
const PLAY_ICON_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>'

function setButtonLabel(el: HTMLElement, text: string): void {
  const span = el.querySelector('.btn-label')
  if (span) span.textContent = text
  else el.textContent = text
}

function renderRecordPanel(next: ExtensionState): void {
  const lang = resolveLang(next.config.language)
  const t = MESSAGES[lang]
  const cg = next.codegen ?? { active: false, assertMode: false, steps: [] }

  const toggleBtn = $('rec-toggle')
  toggleBtn.textContent = cg.active ? t.recordStop : t.recordStart
  toggleBtn.className = cg.active ? 'danger' : 'primary'

  const assertBtn = $('rec-assert') as HTMLButtonElement
  assertBtn.disabled = !cg.active
  assertBtn.textContent = cg.assertMode ? t.recordAssertWait : t.recordAssert
  assertBtn.classList.toggle('active-pill', Boolean(cg.assertMode))

  $('rec-clear').textContent = t.recordClear
  $('rec-save-sc').textContent = t.saveAsShortcut
  $('rec-export').textContent = t.exportFlow
  $<HTMLInputElement>('rec-sc-name').placeholder = t.shortcutNamePh
  $('rec-sc-confirm').textContent = t.save
  $('rec-code-heading').textContent = t.recordCodeHeading
  $('rec-format').textContent = { playwright: 'Playwright', browserpilot: 'BrowserPilot', skill: 'Skill', batch: 'Batch' }[codeFormat]
  $('rec-steps-heading').textContent = `${t.recordHeading} (${cg.steps.length})`
  $('rec-copy').textContent = t.recordCopy

  for (const [id, format] of Object.entries({ pw: 'playwright', bp: 'browserpilot', skill: 'skill', batch: 'batch' })) {
    const button = $('fmt-' + id)
    button.classList.toggle('active-pill', codeFormat === format)
    button.setAttribute('aria-pressed', String(codeFormat === format))
  }

  const stepActionsEl = $('rec-step-actions')
  const codeBlockEl = $<HTMLDetailsElement>('rec-code-block')
  const codeEl = $('rec-code')
  const stepsEl = $('rec-steps')
  stepsEl.innerHTML = ''

  if (cg.steps.length === 0) {
    codeBlockEl.open = false
    codeEl.textContent = ''
    stepActionsEl.style.display = 'none'
    codeBlockEl.style.display = 'none'
    stepsEl.className = 'empty-box'
    stepsEl.textContent = t.recordEmpty
    return
  }

  stepActionsEl.style.display = 'flex'
  codeBlockEl.style.display = ''
  stepsEl.className = ''
  if (codeBlockEl.open) codeEl.textContent = formatStepsAsCode(cg.steps, codeFormat)

  cg.steps.forEach((step, idx) => {
    const card = document.createElement('div')
    card.className = 'timeline-row'
    const summary =
      step.action === 'navigate'
        ? step.url
        : step.action === 'press_key'
          ? step.key || ''
          : step.value !== undefined
            ? `${step.target || ''} = "${step.value}"`
            : step.target || ''
    const remove = lang === 'zh' ? `删除第 ${idx + 1} 步` : `Delete step ${idx + 1}`
    card.innerHTML =
      `<span class="marker">${idx + 1}</span><div><strong>${escapeHtml(actionLabel(step.action, lang))}</strong>` +
      (summary ? `<div class="detail">${escapeHtml(summary)}</div>` : '') +
      `</div><button class="step-del" data-del="${idx}" aria-label="${remove}" title="${remove}">×</button>`
    stepsEl.appendChild(card)
  })

  stepsEl.querySelectorAll<HTMLButtonElement>('.step-del').forEach((btn) => {
    btn.addEventListener('click', () => {
      void safeSendMessage({ type: 'browserpilot:codegen-delete-step', index: Number(btn.dataset.del) }).then(() =>
        refresh(),
      )
    })
  })
}

const settings = mountSettings(() => activeTab === 'security', refresh)
function drawControlledTabs(next: ExtensionState) {
  const flows = workflowsCtrl.flows
  const lang = resolveLang(next.config.language)
  renderControlledTabs($('sp-tabs'), next.attachedTabs, lang, next.recentActivity, flows)
}

systemTheme?.addEventListener('change', () => {
  if (state?.config.theme === 'system') render(state)
})
function render(next: ExtensionState): void {
  // Show the task split as soon as another page joins, even during a chat
  // or flow. Respect manual collapse on subsequent activity updates.
  if (next.attachedTabs.length > 1 && (state?.attachedTabs.length ?? 0) < 2) {
    $<HTMLDetailsElement>('controlled-tabs').open = true
  }
  state = next
  const lang = resolveLang(next.config.language)
  const t = MESSAGES[lang]
  const isDark = resolveTheme(next.config.theme) === 'dark'
  document.documentElement.dataset.theme = isDark ? 'dark' : 'light'
  document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN'
  document.title = t.companionTitle

  $('sp-title').textContent = 'BrowserPilot'
  $('sp-title').title = t.companionTitle
  const themeBtn = $('sp-theme')
  themeBtn.innerHTML = (isDark ? SUN_ICON_SVG : MOON_ICON_SVG) + '<span class="btn-label"></span>'
  setButtonLabel(themeBtn, lang === 'zh' ? isDark ? '切换为浅色' : '切换为深色' : isDark ? 'Switch to light' : 'Switch to dark')
  themeBtn.title = `${t.themeTitle} (${isDark ? t.themeDark : t.themeLight})`
  themeBtn.setAttribute('aria-label', themeBtn.title)

  const pickBtn = $('sp-pick')
  setButtonLabel(pickBtn, t.pickElement)
  pickBtn.title = t.pickElement
  pickBtn.setAttribute('aria-label', t.pickElement)
  $('sp-more').setAttribute('aria-label', lang === 'zh' ? '更多操作' : 'More actions')
  $('chat-input').setAttribute('aria-label', lang === 'zh' ? '输入指令' : 'Message')
  setButtonLabel($('chat-refresh-agents'), t.chatRefreshAgents)
  setButtonLabel($('sp-menu-reconnect'), t.reconnect)
  const detachBtn = $<HTMLButtonElement>('sp-detach-all')
  detachBtn.disabled = next.attachedTabs.length === 0
  setButtonLabel(detachBtn, lang === 'zh' ? '断开全部受控页' : 'Detach all controlled tabs')
  detachBtn.title = t.detachAll

  $('lbl-tab-chat').textContent = t.tabChat
  $('lbl-tab-activity').textContent = t.tabActivity
  const tabFlowsEl = $('tab-workflows')
  $('lbl-tab-workflows').textContent = t.tabWorkflows
  const isRecording = Boolean(next.codegen?.active)
  tabFlowsEl.classList.toggle('has-dot', isRecording)
  tabFlowsEl.classList.toggle('dot-rec', isRecording)

  $('wf-sub-shortcuts').textContent = lang === 'zh' ? '← 返回已保存' : '← Saved flows'
  $('wf-create-ai').querySelector('span')!.textContent = lang === 'zh' ? '让 AI 做一次' : 'Do it once with AI'
  const recording = flowsSubTab === 'record'
  $('wf-heading').textContent = recording ? t.tabRecord : lang === 'zh' ? '我的快捷流' : 'My flows'
  $('wf-new').hidden = recording
  setButtonLabel($('wf-new'), lang === 'zh' ? '新建' : 'New')
  $('chat-add').title = lang === 'zh' ? '添加到任务' : 'Add to task'
  $('chat-add').setAttribute('aria-label', $('chat-add').title)
  setButtonLabel($('chat-select-target'), lang === 'zh' ? '选择目标网页' : 'Choose a page')
  setButtonLabel($('chat-open-flows'), lang === 'zh' ? '运行快捷流' : 'Run a flow')
  setButtonLabel($('chat-debug'), lang === 'zh' ? '检查页面报错' : 'Inspect page errors')
  const subRecordEl = $('wf-sub-record')
  $('lbl-wf-record').textContent = t.tabRecord
  subRecordEl.classList.toggle('has-dot', isRecording)
  subRecordEl.classList.toggle('dot-rec', isRecording)

  $('lbl-tab-security').textContent = t.tabSecurity
  $('sp-tabs-count').textContent = String(next.attachedTabs.length)
  $('tabs-heading').textContent = t.activeTabsHeading
  setButtonLabel($('sp-organize-tabs'), t.chatPromptOrganize)
  $('feed-scope').textContent = lang === 'zh' ? '此浏览器最近的操作' : 'Recent browser actions'
  $('act-clear').textContent = t.clearActivity

  const errs = next.recentErrors ?? []
  const nets = next.recentFailedRequests ?? []
  chatCtrl.onStateChanged(lang, next.connected, { errors: errs, failedRequests: nets }, next.connecting)
  workflowsCtrl.setLanguage(lang)
  workflowsCtrl.flows.setPaused(next.config.paused)
  workflowsCtrl.flows.setActivities(next.recentActivity, next.attachedTabs.length, next.recentTasks, next.pageApprovals)

  const paused = next.config.paused
  const status = paused ? 'paused' : next.connected ? 'on' : ''
  $('sp-dot').className = 'dot ' + status
  const statusEl = $('sp-status')
  statusEl.textContent = paused ? t.statusPaused : next.connected ? t.statusNative : next.connecting ? t.statusConnecting : t.statusOffline
  statusEl.title = next.connected && next.transport !== 'native' ? t.statusWs : statusEl.textContent
  $('sp-dot').title = statusEl.title
  statusEl.className = 'status ' + status
  const pauseBtn = $('sp-pause')
  if (pauseBtn.dataset.paused !== String(paused)) {
    pauseBtn.dataset.paused = String(paused)
    pauseBtn.innerHTML = (paused ? PLAY_ICON_SVG : PAUSE_ICON_SVG) + '<span class="btn-label"></span>'
  }
  setButtonLabel(pauseBtn, paused ? t.resume : t.pause)
  pauseBtn.classList.toggle('warn', paused)
  pauseBtn.title = paused ? t.resume : t.pause
  pauseBtn.setAttribute('aria-label', pauseBtn.title)
  pauseBtn.hidden = !next.connected && !paused

  const isChatTab = activeTab === 'chat'
  const isActivityTab = activeTab === 'activity'
  const isWorkflowsTab = activeTab === 'workflows'
  const isSecurityTab = activeTab === 'security'

  $('primary-tabs').setAttribute('aria-label', lang === 'zh' ? '主要页面' : 'Main sections')
  for (const button of primaryTabs) {
    const selected = button.id === 'tab-' + activeTab
    button.classList.toggle('active', selected)
    button.setAttribute('aria-selected', String(selected))
    button.tabIndex = selected ? 0 : -1
  }

  $('wf-sub-shortcuts').hidden = flowsSubTab === 'shortcuts'
  $('wf-create-ai').hidden = flowsSubTab === 'record'
  $<HTMLButtonElement>('wf-sub-record').disabled = flowsSubTab === 'record'
  $('wf-shortcuts-pane').style.display = flowsSubTab === 'shortcuts' ? '' : 'none'
  $('wf-record-pane').style.display = flowsSubTab === 'record' ? '' : 'none'
  $('wf-run-strip').hidden = isActivityTab
  workflowsCtrl.flows.setVisible(isActivityTab)

  $('sp-main').classList.toggle('chat-mode', isChatTab)
  $('chat-section').style.display = isChatTab ? 'flex' : 'none'
  $('tabs-section').style.display = isActivityTab ? '' : 'none'
  $('controlled-tabs').hidden = !next.attachedTabs.length
  // A connection success is already visible in the header. Retain the full
  // technical timeline as soon as there is an operation or a warning.
  $('activity-log').hidden = !next.recentActivity.some(item =>
    item.status === 'error' || (item.action !== 'bridge.connect' && item.action !== 'bridge.ready'))
  $('workflows-section').style.display = isWorkflowsTab ? '' : 'none'
  $('security-section').style.display = isSecurityTab ? '' : 'none'

  if (isChatTab) {
    return
  }
  if (isWorkflowsTab) {
    if (flowsSubTab === 'record') {
      renderRecordPanel(next)
    }
    return
  }
  if (isSecurityTab) {
    settings.render(next)
    return
  }

  drawControlledTabs(next)

  const heading = $('feed-heading')
  const feedEl = $('sp-feed')
  feedEl.innerHTML = ''
  heading.textContent = t.activityHeading
  const entries = [...next.recentActivity].reverse()
  if (!entries.length) {
    feedEl.className = 'empty-box'
    feedEl.textContent = t.waitingCommands
    return
  }
  feedEl.className = ''
  for (const item of entries) {
    const card = document.createElement('div')
    card.className = 'timeline-row'
    const dur = item.durationMs !== undefined ? ` (${item.durationMs}ms)` : ''
    const action = actionLabel(item.action, lang)
    const safe = activitySummary(item.action, item.step, item.detail)
    const detail = [item.tabId !== undefined ? (lang === 'zh' ? '标签页 ' : 'Tab ') + item.tabId : '',
      safe.detail === '<REDACTED>' ? '' : safe.detail].filter(Boolean).join(' · ')
    const mark = item.status === 'ok' ? '✓' : item.status === 'error' ? '!' : 'i'
    const statusText = item.status === 'ok' ? (lang === 'zh' ? '成功' : 'Success')
      : item.status === 'error' ? (lang === 'zh' ? '失败' : 'Failed') : (lang === 'zh' ? '信息' : 'Info')
    card.innerHTML =
      `<span class="marker ${item.status}"><span class="sr-only">${statusText}</span><span aria-hidden="true">${mark}</span></span>` +
      `<div><strong>${escapeHtml(action)}</strong><span class="time">${dur}</span>` +
      (detail ? `<div class="detail">${escapeHtml(detail)}</div>` : '') +
      `</div><time class="time">${fmtTime(item.timestamp)}</time>`
    feedEl.appendChild(card)
  }
}

async function refresh(): Promise<void> {
  const s = await safeSendMessage<ExtensionState>({ type: 'browserpilot:get-state' })
  if (s) render(s)
}

const primaryTabs = Array.from(document.querySelectorAll<HTMLButtonElement>('#primary-tabs [role="tab"]'))
$('primary-tabs').addEventListener('keydown', event => {
  if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || event.isComposing) return
  const index = primaryTabs.indexOf(event.target as HTMLButtonElement)
  if (index < 0) return
  const count = primaryTabs.length
  const next = event.key === 'ArrowRight' ? (index + 1) % count
    : event.key === 'ArrowLeft' ? (index + count - 1) % count
    : event.key === 'Home' ? 0 : event.key === 'End' ? count - 1 : -1
  if (next < 0) return
  event.preventDefault()
  if (next === index) return
  primaryTabs[next].click()
  primaryTabs[next].focus({ preventScroll: true })
})

$('tab-chat').addEventListener('click', () => {
  closeAllCustomSelects()
  activeTab = 'chat'
  if (state) render(state)
  chatCtrl.onTabActivated()
})
$('tab-activity').addEventListener('click', () => {
  closeAllCustomSelects()
  activeTab = 'activity'
  const flows = workflowsCtrl.flows
  if (state?.attachedTabs.length && !flows.current && !flows.agentTask) {
    $<HTMLDetailsElement>('controlled-tabs').open = true
  }
  if (state) render(state)
  $('sp-main').scrollTop = 0
})
$('tab-workflows').addEventListener('click', () => {
  closeAllCustomSelects()
  flowsSubTab = state?.codegen?.active ? 'record' : 'shortcuts'
  activeTab = 'workflows'
  $('sp-main').scrollTop = 0
  if (state) render(state)
  if (flowsSubTab === 'shortcuts') void workflowsCtrl.refreshShortcuts()
})
$('wf-sub-shortcuts').addEventListener('click', () => {
  flowsSubTab = 'shortcuts'
  if (state) render(state)
  void workflowsCtrl.refreshShortcuts()
})
$('wf-sub-record').addEventListener('click', () => {
  flowsSubTab = 'record'
  if (state) render(state)
})
$('tab-security').addEventListener('click', () => {
  closeAllCustomSelects()
  activeTab = 'security'
  settings.activate()
  if (state) render(state)
  const drawer = document.getElementById('sec-agents-drawer') as HTMLDetailsElement | null
  if (drawer?.open) void workflowsCtrl.refreshAgents()
})

async function sendRecordingCommand(action: 'start' | 'stop' | 'assert'): Promise<void> {
  const result = await safeSendMessage<{ ok: boolean }>({ type: `browserpilot:codegen-${action}` })
  const error = $('rec-error')
  error.textContent = result?.ok ? '' : MESSAGES[resolveLang(state?.config.language)].recordFailed
  error.style.display = result?.ok ? 'none' : 'block'
  await refresh()
}

$('rec-toggle').addEventListener('click', () => {
  void sendRecordingCommand(state?.codegen?.active ? 'stop' : 'start')
})
$('rec-assert').addEventListener('click', () => void sendRecordingCommand('assert'))
$('rec-code-block').addEventListener('toggle', () => {
  if (state && $<HTMLDetailsElement>('rec-code-block').open) renderRecordPanel(state)
})
$('rec-clear').addEventListener('click', () => {
  void safeSendMessage({ type: 'browserpilot:codegen-clear' }).then(() => refresh())
})
$('fmt-pw').addEventListener('click', () => {
  codeFormat = 'playwright'
  if (state) render(state)
})
$('fmt-bp').addEventListener('click', () => {
  codeFormat = 'browserpilot'
  if (state) render(state)
})
$('fmt-skill').addEventListener('click', () => {
  codeFormat = 'skill'
  if (state) render(state)
})
$('fmt-batch').addEventListener('click', () => {
  codeFormat = 'batch'
  if (state) render(state)
})
$('rec-copy').addEventListener('click', () => {
  const steps = state?.codegen?.steps ?? []
  if (!steps.length) return
  const code = formatStepsAsCode(steps, codeFormat)
  void navigator.clipboard?.writeText(code)
  const lang = resolveLang(state?.config.language)
  $('rec-copy').textContent = MESSAGES[lang].copied
  setTimeout(() => {
    if (state) $('rec-copy').textContent = MESSAGES[resolveLang(state.config.language)].recordCopy
  }, 1100)
})

$('rec-export').addEventListener('click', () => {
  const steps = state?.codegen?.steps ?? []
  const lang = resolveLang(state?.config.language)
  if (!steps.length) {
    $('rec-export').textContent = MESSAGES[lang].noExportableSteps
    setTimeout(() => {
      if (state) $('rec-export').textContent = MESSAGES[resolveLang(state.config.language)].exportFlow
    }, 1200)
    return
  }
  downloadFlowJson('BrowserPilot Recorded Workflow', buildBatchSteps(steps))
  $('rec-export').textContent = MESSAGES[lang].exported
  setTimeout(() => {
    if (state) $('rec-export').textContent = MESSAGES[resolveLang(state.config.language)].exportFlow
  }, 1200)
})

function wireInlineSaveShortcut(opts: {
  openBtnId: string
  barId: string
  inputId: string
  confirmBtnId: string
  cancelBtnId: string
  errorId: string
  getSteps: () => Array<Record<string, unknown>>
  description: string
}): void {
  const showErr = (msg: string) => {
    const errEl = $(opts.errorId)
    errEl.textContent = msg
    errEl.style.display = msg ? 'block' : 'none'
  }
  const closeBar = () => {
    $(opts.barId).style.display = 'none'
    $<HTMLInputElement>(opts.inputId).value = ''
    showErr('')
  }

  $(opts.openBtnId).addEventListener('click', () => {
    const lang = resolveLang(state?.config.language)
    const steps = opts.getSteps()
    if (!steps.length) {
      $(opts.openBtnId).textContent = MESSAGES[lang].noExportableSteps
      setTimeout(() => {
        if (state) $(opts.openBtnId).textContent = MESSAGES[resolveLang(state.config.language)].saveAsShortcut
      }, 1200)
      return
    }
    const bar = $(opts.barId)
    const opening = bar.style.display !== 'flex'
    bar.style.display = opening ? 'flex' : 'none'
    showErr('')
    if (opening) $<HTMLInputElement>(opts.inputId).focus()
  })

  $(opts.cancelBtnId).addEventListener('click', closeBar)

  const submit = async () => {
    const lang = resolveLang(state?.config.language)
    const name = $<HTMLInputElement>(opts.inputId).value.trim()
    const steps = opts.getSteps()
    if (!name || !steps.length) {
      showErr(MESSAGES[lang].shortcutNamePh)
      return
    }
    showErr('')
    try {
      await daemonFetchJson('/api/shortcuts', {
        method: 'POST',
        body: { name, description: opts.description, steps },
      })
      closeBar()
      void chatCtrl.refreshShortcuts()
      void workflowsCtrl.refreshShortcuts()
      $(opts.openBtnId).textContent = MESSAGES[lang].shortcutSaved
      setTimeout(() => {
        if (state) $(opts.openBtnId).textContent = MESSAGES[resolveLang(state.config.language)].saveAsShortcut
      }, 1400)
    } catch (err) {
      showErr(err instanceof Error ? err.message : String(err))
    }
  }

  $(opts.confirmBtnId).addEventListener('click', () => void submit())
  $<HTMLInputElement>(opts.inputId).addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      void submit()
    } else if (e.key === 'Escape') {
      closeBar()
    }
  })
}

wireInlineSaveShortcut({
  openBtnId: 'rec-save-sc',
  barId: 'rec-sc-bar',
  inputId: 'rec-sc-name',
  confirmBtnId: 'rec-sc-confirm',
  cancelBtnId: 'rec-sc-cancel',
  errorId: 'rec-sc-error',
  description: 'Saved from Side Panel Recorder',
  getSteps: () => buildBatchSteps(state?.codegen?.steps ?? []),
})

$('act-clear').addEventListener('click', () => {
  void safeSendMessage({ type: 'browserpilot:clear-activity' }).then(() => refresh())
})

$('sp-theme').addEventListener('click', () => {
  if (!state) return
  const nextTheme = resolveTheme(state.config.theme) === 'light' ? 'dark' : 'light'
  document.documentElement.dataset.theme = nextTheme
  void safeSendMessage({
    type: 'browserpilot:update-config',
    patch: { theme: nextTheme },
  }).then(() => refresh())
})
$('sp-pick').addEventListener('click', () => {
  void safeSendMessage({ type: 'browserpilot:start-picker' })
})
$('sp-pause').addEventListener('click', () => {
  if (!state) return
  void safeSendMessage({
    type: 'browserpilot:update-config',
    patch: { paused: !state.config.paused },
  }).then(() => refresh())
})
const detachDialog = $<HTMLDialogElement>('detach-dialog')
$('sp-detach-all').addEventListener('click', () => {
  const lang = resolveLang(state?.config.language)
  $('detach-title').textContent = lang === 'zh' ? '断开全部受控页？' : 'Detach all controlled tabs?'
  $('detach-detail').textContent = lang === 'zh'
    ? '正在运行的操作可能会中断。网页会保持打开。'
    : 'Running actions may be interrupted. Your tabs will stay open.'
  $('detach-cancel').textContent = lang === 'zh' ? '取消' : 'Cancel'
  $('detach-confirm').textContent = MESSAGES[lang].detachAll
  detachDialog.returnValue = ''
  detachDialog.showModal()
})
detachDialog.addEventListener('close', () => {
  $('sp-more').focus()
  if (detachDialog.returnValue === 'detach') {
    void safeSendMessage({ type: 'browserpilot:detach-all' }).then(() => refresh())
  }
})
$('sp-organize-tabs').addEventListener('click', () => {
  void organizeWindow(resolveLang(state?.config.language) === 'zh')
})
$('chat-open-flows').addEventListener('click', () => $('tab-workflows').click())
for (const [buttonId, menuId] of [['wf-new', 'wf-create-menu'], ['chat-add', 'chat-add-menu']]) {
  const menu = $(menuId)
  const trigger = $(buttonId)
  const position = () => {
    if (menu.matches(':popover-open')) positionMenu(menu, trigger, buttonId === 'chat-add' ? 'left' : 'right')
  }
  // Chrome posts "toggle" after opening. Place the menu in the same event
  // as the click, before a second pointer event can hit its default position.
  trigger.addEventListener('click', event => {
    event.preventDefault()
    menu.togglePopover()
    position()
  })
  window.addEventListener('resize', position)
  menu.addEventListener('click', (event) => {
    if (event.target instanceof Element && event.target.closest('button') && menu.matches(':popover-open')) menu.hidePopover()
  })
  $('sp-main').addEventListener('scroll', () => {
    if (menu.matches(':popover-open')) menu.hidePopover()
  })
}

$('sp-menu').addEventListener('click', (event) => {
  if (event.target instanceof Element && event.target.closest('button') && $('sp-menu').matches(':popover-open')) {
    $('sp-menu').hidePopover()
  }
})
$('sp-menu-reconnect').addEventListener('click', () => {
  void safeSendMessage({ type: 'browserpilot:reconnect' }).then(() => setTimeout(refresh, 350))
})
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'browserpilot:state-update' && msg.state) {
    render(msg.state as ExtensionState)
  }
})

void refresh()
