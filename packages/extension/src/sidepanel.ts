import {
  formatStepsAsCode,
  type ApprovalMode,
  type CodegenFormat,
  type ExtensionLanguage,
  type ExtensionState,
} from '@browserpilot/protocol'
import { MESSAGES, resolveLang } from './i18n.js'
import { daemonFetchJson, safeSendMessage } from './sidepanel/api.js'
import { SidePanelChatController } from './sidepanel/chat.js'
import { SidePanelWorkflowsController } from './sidepanel/manage.js'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
let state: ExtensionState | null = null
let activeTab: 'chat' | 'activity' | 'workflows' | 'record' | 'security' | 'errors' | 'network' = 'chat'
let codeFormat: CodegenFormat = 'playwright'

const chatCtrl = new SidePanelChatController()
const workflowsCtrl = new SidePanelWorkflowsController(
  () => chatCtrl.getDetectedAgents(),
  () => void chatCtrl.refreshShortcuts(),
  () => void chatCtrl.loadAgentsAndShortcuts(true),
)
chatCtrl.init()
workflowsCtrl.init()

function downloadFlowJson(name: string, steps: Array<Record<string, unknown>>): void {
  const payload = JSON.stringify({ name, steps }, null, 2) + '\n'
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
  $('rec-steps-heading').textContent = `${t.recordHeading} (${cg.steps.length})`
  $('rec-copy').textContent = t.recordCopy

  $('fmt-pw').classList.toggle('active-pill', codeFormat === 'playwright')
  $('fmt-bp').classList.toggle('active-pill', codeFormat === 'browserpilot')
  $('fmt-skill').classList.toggle('active-pill', codeFormat === 'skill')
  $('fmt-batch').classList.toggle('active-pill', codeFormat === 'batch')

  const codeEl = $('rec-code')
  const stepsEl = $('rec-steps')
  stepsEl.innerHTML = ''

  if (cg.steps.length === 0) {
    codeEl.style.display = 'none'
    stepsEl.className = 'empty-box'
    stepsEl.textContent = t.recordEmpty
    return
  }

  stepsEl.className = ''
  codeEl.style.display = 'block'
  codeEl.textContent = formatStepsAsCode(cg.steps, codeFormat)

  cg.steps.forEach((step, idx) => {
    const card = document.createElement('div')
    card.className = 'card'
    const summary =
      step.action === 'navigate'
        ? step.url
        : step.action === 'press_key'
          ? step.key || ''
          : step.value !== undefined
            ? `${step.target || ''} = "${step.value}"`
            : step.target || ''
    card.innerHTML =
      `<div class="entry-head"><span class="ok">#${idx + 1} ${escapeHtml(step.action)}</span>` +
      `<button class="step-del" data-del="${idx}" title="Delete">×</button></div>` +
      (summary ? `<div class="detail">${escapeHtml(summary)}</div>` : '')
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

function renderDomainChips(
  containerId: string,
  domains: string[],
  kind: 'blocked' | 'allowed' | 'trusted',
  emptyText: string,
): void {
  const box = $(containerId)
  box.innerHTML = ''
  if (!domains.length) {
    box.innerHTML = `<span class="muted">${escapeHtml(emptyText)}</span>`
    return
  }
  for (const domain of domains) {
    const chip = document.createElement('span')
    chip.className = `chip ${kind === 'trusted' ? 'allowed' : kind}`
    chip.innerHTML = `${escapeHtml(domain)}<button data-remove="${escapeHtml(domain)}" title="Remove">×</button>`
    box.appendChild(chip)
  }
  box.querySelectorAll<HTMLButtonElement>('button[data-remove]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!state) return
      const target = btn.dataset.remove
      const current = state.config.domainRules
      const nextRules =
        kind === 'blocked'
          ? { ...current, blockedDomains: current.blockedDomains.filter((d) => d !== target) }
          : kind === 'trusted'
            ? { ...current, trustedDomains: (current.trustedDomains ?? []).filter((d) => d !== target) }
            : { ...current, allowedDomains: current.allowedDomains.filter((d) => d !== target) }
      void safeSendMessage({ type: 'browserpilot:update-config', patch: { domainRules: nextRules } }).then(() =>
        refresh(),
      )
    })
  })
}

function renderSecurityPanel(next: ExtensionState): void {
  const lang = resolveLang(next.config.language)
  const t = MESSAGES[lang]
  const mode: ApprovalMode = next.config.approvalMode ?? 'off'

  $('sec-prefs-heading').textContent = t.settingsTitle
  $('sp-lbl-auto-attach').textContent = t.autoAttach
  $('sp-row-auto-attach').title = t.autoAttachTip
  $('sp-lbl-highlights').textContent = t.highlights
  $('sp-row-highlights').title = t.highlightsTip
  $('sp-lbl-cursor').textContent = t.ghostCursor
  $('sp-row-cursor').title = t.ghostCursorTip
  $('sp-lbl-groups').textContent = t.groupTabs
  $('sp-row-groups').title = t.groupTabsTip
  $<HTMLInputElement>('sp-opt-auto-attach').checked = next.config.autoAttach
  $<HTMLInputElement>('sp-opt-highlights').checked = next.config.showHighlights
  $<HTMLInputElement>('sp-opt-cursor').checked = next.config.showGhostCursor
  $<HTMLInputElement>('sp-opt-groups').checked = next.config.groupTabs

  $('sp-lbl-advanced').textContent = t.advancedTitle
  $('sp-lbl-daemon-url').textContent = t.daemonUrlLabel
  $('sp-lbl-auth-token').textContent = t.authTokenLabel
  const daemonInp = $<HTMLInputElement>('sp-inp-daemon-url')
  const tokenInp = $<HTMLInputElement>('sp-inp-auth-token')
  tokenInp.placeholder = t.authTokenPlaceholder
  if (document.activeElement !== daemonInp) daemonInp.value = next.config.daemonUrl
  if (document.activeElement !== tokenInp) tokenInp.value = next.config.authToken
  $('sp-conn-save').textContent = t.save
  $('sp-reconnect').textContent = t.reconnect
  $('sp-lbl-ext-id').textContent = t.extIdLabel
  $('sp-ext-id').textContent = next.extensionId

  $('sec-approval-heading').textContent = t.securityApprovalHeading
  $('appr-off').textContent = t.approvalOff
  $('appr-high').textContent = t.approvalHighRisk
  $('appr-strict').textContent = t.approvalStrict
  $('appr-off').classList.toggle('active-pill', mode === 'off')
  $('appr-high').classList.toggle('active-pill', mode === 'high-risk')
  $('appr-strict').classList.toggle('active-pill', mode === 'strict')
  $('sec-approval-desc').textContent =
    mode === 'strict' ? t.approvalDescStrict : mode === 'high-risk' ? t.approvalDescHighRisk : t.approvalDescOff

  $('sec-profile-heading').textContent = t.profileLabelHeading
  const profInput = $<HTMLInputElement>('sec-profile-input')
  profInput.placeholder = t.profileLabelPlaceholder
  if (document.activeElement !== profInput) {
    profInput.value = next.config.profileLabel ?? ''
  }
  $('sec-profile-save').textContent = t.save

  $('sec-blocked-heading').textContent = t.blockedHeading
  $('sec-allowed-heading').textContent = t.allowedHeading
  $('sec-trusted-heading').textContent = t.trustedHeading
  $('sec-trusted-hint').textContent = t.trustedHint
  $<HTMLInputElement>('sec-blocked-input').placeholder = t.domainInputPlaceholder
  $<HTMLInputElement>('sec-allowed-input').placeholder = t.domainInputPlaceholder
  $('sec-blocked-add').textContent = t.addDomain
  $('sec-allowed-add').textContent = t.addDomain
  $('sec-block-current').textContent = t.blockCurrentSite
  $('sec-allowed-hint').textContent = t.allowedDomainsHint

  renderDomainChips('sec-blocked-chips', next.config.domainRules.blockedDomains, 'blocked', t.noDomainsConfigured)
  renderDomainChips('sec-allowed-chips', next.config.domainRules.allowedDomains, 'allowed', t.noDomainsConfigured)
  renderDomainChips('sec-trusted-chips', next.config.domainRules.trustedDomains ?? [], 'trusted', t.noDomainsConfigured)
}

function render(next: ExtensionState): void {
  state = next
  const lang = resolveLang(next.config.language)
  const t = MESSAGES[lang]
  const isDark = next.config.theme !== 'light'
  document.documentElement.dataset.theme = isDark ? 'dark' : 'light'
  document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN'
  document.title = t.companionTitle

  $('sp-title').textContent = t.companionTitle
  $('sp-lang').textContent = lang === 'zh' ? 'EN' : '中文'
  $('sp-lang').title = t.langToggleTitle
  $('sp-theme').textContent = isDark ? t.themeDark : t.themeLight
  $('sp-theme').title = t.themeTitle

  setButtonLabel($('sp-pick'), t.pickElement)
  setButtonLabel($('sp-detach-all'), t.detachAll)
  $('tab-chat').textContent = t.tabChat
  $('tab-activity').textContent = t.tabActivity
  $('tab-workflows').textContent = t.tabWorkflows
  const tabRecordEl = $('tab-record')
  tabRecordEl.textContent = t.tabRecord
  tabRecordEl.classList.toggle('has-dot', Boolean(next.codegen?.active))
  tabRecordEl.classList.toggle('dot-rec', Boolean(next.codegen?.active))

  const tabSecEl = $('tab-security')
  tabSecEl.textContent = t.tabSecurity
  const hasSecRules =
    (next.config.approvalMode && next.config.approvalMode !== 'off') ||
    next.config.domainRules.blockedDomains.length > 0 ||
    next.config.domainRules.allowedDomains.length > 0
  tabSecEl.classList.toggle('has-dot', Boolean(hasSecRules))
  $('lbl-tab-errors').textContent = t.tabErrors
  $('lbl-tab-network').textContent = t.tabNetwork
  $('tabs-heading').textContent = t.activeTabsHeading
  $('sp-organize-tabs').textContent = t.organizeTabs
  $('act-save-sc').textContent = t.saveAsShortcut
  $<HTMLInputElement>('act-sc-name').placeholder = t.shortcutNamePh
  $('act-sc-confirm').textContent = t.save
  $('act-export').textContent = t.exportFlow
  $('act-clear').textContent = t.clearActivity

  const errs = next.recentErrors ?? []
  const nets = next.recentFailedRequests ?? []
  chatCtrl.onStateChanged(lang, next.connected, { errors: errs, failedRequests: nets })
  workflowsCtrl.setLanguage(lang)

  const dotEl = document.getElementById('sp-dot')
  const statusEl = $('sp-status')
  statusEl.title = t.reconnect
  const pauseBtn = $('sp-pause')
  if (next.config.paused) {
    if (dotEl) dotEl.className = 'dot paused'
    statusEl.textContent = t.statusPaused
    statusEl.className = 'pill paused'
    setButtonLabel(pauseBtn, t.resume)
    pauseBtn.className = 'warn'
  } else if (next.connected) {
    if (dotEl) dotEl.className = 'dot on'
    statusEl.textContent = next.transport === 'native' ? t.statusNative : t.statusWs
    statusEl.className = 'pill on'
    setButtonLabel(pauseBtn, t.pause)
    pauseBtn.className = ''
  } else {
    if (dotEl) dotEl.className = 'dot'
    statusEl.textContent = t.statusOffline
    statusEl.className = 'pill'
    setButtonLabel(pauseBtn, t.pause)
    pauseBtn.className = ''
  }

  const errCountEl = $('err-count')
  errCountEl.textContent = String(errs.length)
  errCountEl.classList.toggle('is-zero', errs.length === 0)

  const netCountEl = $('net-count')
  netCountEl.textContent = String(nets.length)
  netCountEl.classList.toggle('is-zero', nets.length === 0)
  netCountEl.classList.toggle('has-items', nets.length > 0)

  $('tab-chat').classList.toggle('active', activeTab === 'chat')
  $('tab-activity').classList.toggle('active', activeTab === 'activity')
  $('tab-workflows').classList.toggle('active', activeTab === 'workflows')
  $('tab-record').classList.toggle('active', activeTab === 'record')
  $('tab-security').classList.toggle('active', activeTab === 'security')
  $('tab-errors').classList.toggle('active', activeTab === 'errors')
  $('tab-network').classList.toggle('active', activeTab === 'network')

  const isChatTab = activeTab === 'chat'
  const isWorkflowsTab = activeTab === 'workflows'
  const isRecordTab = activeTab === 'record'
  const isSecurityTab = activeTab === 'security'
  const isFeedTab = activeTab === 'activity' || activeTab === 'errors' || activeTab === 'network'

  $('sp-main').classList.toggle('chat-mode', isChatTab)
  $('chat-section').style.display = isChatTab ? 'flex' : 'none'
  $('workflows-section').style.display = isWorkflowsTab ? '' : 'none'
  $('tabs-section').style.display = isFeedTab ? '' : 'none'
  $('feed-section').style.display = isFeedTab ? '' : 'none'
  $('record-section').style.display = isRecordTab ? '' : 'none'
  $('security-section').style.display = isSecurityTab ? '' : 'none'
  $('activity-actions').style.display = activeTab === 'activity' ? 'flex' : 'none'

  if (isChatTab || isWorkflowsTab) {
    return
  }
  if (isRecordTab) {
    renderRecordPanel(next)
    return
  }
  if (isSecurityTab) {
    renderSecurityPanel(next)
    return
  }

  const tabsEl = $('sp-tabs')
  tabsEl.innerHTML = ''
  if (next.attachedTabs.length === 0) {
    tabsEl.className = 'empty-box'
    tabsEl.textContent = t.noTabsShort
  } else {
    tabsEl.className = ''
    for (const tab of next.attachedTabs) {
      const card = document.createElement('div')
      card.className = 'card'
      card.innerHTML = `<div class="entry-head"><span>${escapeHtml(tab.title || t.untitled)}</span><span class="ok">CDP</span></div><div class="detail">${escapeHtml(tab.url)}</div>`
      tabsEl.appendChild(card)
    }
  }

  const heading = $('feed-heading')
  const feedEl = $('sp-feed')
  feedEl.innerHTML = ''

  if (activeTab === 'activity') {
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
      card.className = 'card'
      const dur = item.durationMs !== undefined ? ` (${item.durationMs}ms)` : ''
      card.innerHTML =
        `<div class="entry-head"><span class="${item.status}">${escapeHtml(item.action)}${dur}</span><span class="time">${fmtTime(item.timestamp)}</span></div>` +
        (item.detail ? `<div class="detail">${escapeHtml(item.detail)}</div>` : '')
      feedEl.appendChild(card)
    }
  } else if (activeTab === 'errors') {
    heading.textContent = t.errorsHeading
    const list = [...errs].reverse()
    if (!list.length) {
      feedEl.className = 'empty-box'
      feedEl.textContent = t.noErrors
      return
    }
    feedEl.className = ''
    for (const item of list) {
      const card = document.createElement('div')
      card.className = 'card'
      card.innerHTML =
        `<div class="entry-head"><span class="error">${escapeHtml(t.tabPrefix)}${item.tabId}</span><span class="time">${fmtTime(item.timestamp)}</span></div>` +
        `<div class="detail">${escapeHtml(item.text)}</div>`
      feedEl.appendChild(card)
    }
  } else {
    heading.textContent = t.networkHeading
    const list = [...nets].reverse()
    if (!list.length) {
      feedEl.className = 'empty-box'
      feedEl.textContent = t.noFailedRequests
      return
    }
    feedEl.className = ''
    for (const item of list) {
      const card = document.createElement('div')
      card.className = 'card'
      const badge = item.status ? `${item.method} ${item.status}` : `${item.method} ${item.errorText || 'ERR'}`
      card.innerHTML =
        `<div class="entry-head"><span class="error">${escapeHtml(badge)}</span><span class="time">${fmtTime(item.timestamp)}</span></div>` +
        `<div class="detail">${escapeHtml(item.url)}</div>`
      feedEl.appendChild(card)
    }
  }
}

async function refresh(): Promise<void> {
  const s = await safeSendMessage<ExtensionState>({ type: 'browserpilot:get-state' })
  if (s) render(s)
}

$('tab-chat').addEventListener('click', () => {
  activeTab = 'chat'
  if (state) render(state)
  chatCtrl.onTabActivated()
})
$('tab-activity').addEventListener('click', () => {
  activeTab = 'activity'
  if (state) render(state)
})
$('tab-workflows').addEventListener('click', () => {
  activeTab = 'workflows'
  if (state) render(state)
  void workflowsCtrl.refresh()
})
$('tab-record').addEventListener('click', () => {
  activeTab = 'record'
  if (state) render(state)
})
$('tab-security').addEventListener('click', () => {
  activeTab = 'security'
  if (state) render(state)
})
$('tab-errors').addEventListener('click', () => {
  activeTab = 'errors'
  if (state) render(state)
})
$('tab-network').addEventListener('click', () => {
  activeTab = 'network'
  if (state) render(state)
})

$('rec-toggle').addEventListener('click', () => {
  const active = Boolean(state?.codegen?.active)
  void safeSendMessage({ type: active ? 'browserpilot:codegen-stop' : 'browserpilot:codegen-start' }).then(() =>
    refresh(),
  )
})
$('rec-assert').addEventListener('click', () => {
  void safeSendMessage({ type: 'browserpilot:codegen-assert' }).then(() => refresh())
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
  const replaySteps = steps.map((s) => ({
    action: s.action,
    ...(s.action === 'navigate' ? { url: s.url } : {}),
    ...(s.target ? { target: s.target } : {}),
    ...(s.value !== undefined ? { value: s.value } : {}),
    ...(s.key ? { key: s.key } : {}),
  }))
  downloadFlowJson('BrowserPilot Recorded Workflow', replaySteps)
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
  getSteps: () =>
    (state?.codegen?.steps ?? []).map((s) => ({
      action: s.action,
      ...(s.action === 'navigate' ? { url: s.url } : {}),
      ...(s.target ? { target: s.target } : {}),
      ...(s.value !== undefined ? { value: s.value } : {}),
      ...(s.key ? { key: s.key } : {}),
    })),
})

wireInlineSaveShortcut({
  openBtnId: 'act-save-sc',
  barId: 'act-sc-bar',
  inputId: 'act-sc-name',
  confirmBtnId: 'act-sc-confirm',
  cancelBtnId: 'act-sc-cancel',
  errorId: 'act-sc-error',
  description: 'Saved from AI Activity Feed',
  getSteps: () =>
    (state?.recentActivity ?? [])
      .filter((entry) => entry.status === 'ok' && entry.step && typeof entry.step === 'object')
      .map((entry) => entry.step as Record<string, unknown>),
})

$('act-clear').addEventListener('click', () => {
  void safeSendMessage({ type: 'browserpilot:clear-activity' }).then(() => refresh())
})

$('act-export').addEventListener('click', () => {
  const lang = resolveLang(state?.config.language)
  const steps = (state?.recentActivity ?? [])
    .filter((entry) => entry.status === 'ok' && entry.step && typeof entry.step === 'object')
    .map((entry) => entry.step as Record<string, unknown>)
  if (!steps.length) {
    $('act-export').textContent = MESSAGES[lang].noExportableSteps
    setTimeout(() => {
      if (state) $('act-export').textContent = MESSAGES[resolveLang(state.config.language)].exportFlow
    }, 1200)
    return
  }
  downloadFlowJson('BrowserPilot AI Session Flow', steps)
  $('act-export').textContent = MESSAGES[lang].exported
  setTimeout(() => {
    if (state) $('act-export').textContent = MESSAGES[resolveLang(state.config.language)].exportFlow
  }, 1200)
})

function setApprovalMode(mode: ApprovalMode): void {
  void safeSendMessage({ type: 'browserpilot:update-config', patch: { approvalMode: mode } }).then(() => refresh())
}
$('appr-off').addEventListener('click', () => setApprovalMode('off'))
$('appr-high').addEventListener('click', () => setApprovalMode('high-risk'))
$('appr-strict').addEventListener('click', () => setApprovalMode('strict'))

$('sec-profile-save').addEventListener('click', () => {
  const val = $<HTMLInputElement>('sec-profile-input').value.trim()
  const lang = resolveLang(state?.config.language)
  void safeSendMessage({ type: 'browserpilot:update-config', patch: { profileLabel: val } }).then(() => {
    $('sec-profile-save').textContent = MESSAGES[lang].saved
    setTimeout(() => {
      if (state) $('sec-profile-save').textContent = MESSAGES[resolveLang(state.config.language)].save
    }, 1000)
    void refresh()
  })
})

function addDomainRule(kind: 'blocked' | 'allowed', rawInput: string): void {
  if (!state) return
  const normalized = rawInput.trim().toLowerCase().replace(/^https?:\/\//, '').split('/')[0]
  if (!normalized) return
  const rules = state.config.domainRules
  const list = kind === 'blocked' ? rules.blockedDomains : rules.allowedDomains
  if (list.includes(normalized)) return
  const nextRules =
    kind === 'blocked'
      ? { ...rules, blockedDomains: [...rules.blockedDomains, normalized] }
      : { ...rules, allowedDomains: [...rules.allowedDomains, normalized] }
  void safeSendMessage({ type: 'browserpilot:update-config', patch: { domainRules: nextRules } }).then(() => refresh())
}

$('sec-blocked-add').addEventListener('click', () => {
  const inp = $<HTMLInputElement>('sec-blocked-input')
  addDomainRule('blocked', inp.value)
  inp.value = ''
})
$('sec-allowed-add').addEventListener('click', () => {
  const inp = $<HTMLInputElement>('sec-allowed-input')
  addDomainRule('allowed', inp.value)
  inp.value = ''
})
$('sec-block-current').addEventListener('click', () => {
  void safeSendMessage<{ hostname?: string | null }>({ type: 'browserpilot:get-active-domain' }).then((res) => {
    if (res?.hostname) addDomainRule('blocked', res.hostname)
  })
})

$('sp-lang').addEventListener('click', () => {
  const curr = resolveLang(state?.config.language)
  const nextLang: ExtensionLanguage = curr === 'zh' ? 'en' : 'zh'
  void safeSendMessage({
    type: 'browserpilot:update-config',
    patch: { language: nextLang },
  }).then(() => refresh())
})

$('sp-theme').addEventListener('click', () => {
  if (!state) return
  const nextTheme = state.config.theme === 'light' ? 'dark' : 'light'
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
$('sp-detach-all').addEventListener('click', () => {
  void safeSendMessage({ type: 'browserpilot:detach-all' }).then(() => refresh())
})
$('sp-organize-tabs').addEventListener('click', () => {
  const lang = resolveLang(state?.config.language)
  void safeSendMessage({ type: 'browserpilot:organize-tabs', strategy: 'domain' }).then(() => {
    $('sp-organize-tabs').textContent = MESSAGES[lang].organizedTabs
    setTimeout(() => {
      if (state) $('sp-organize-tabs').textContent = MESSAGES[resolveLang(state.config.language)].organizeTabs
    }, 1200)
    void refresh()
  })
})

$('sp-status').addEventListener('click', () => {
  void safeSendMessage({ type: 'browserpilot:reconnect' }).then(() => setTimeout(refresh, 350))
})
$('sp-opt-auto-attach').addEventListener('change', (e) => {
  void safeSendMessage({
    type: 'browserpilot:update-config',
    patch: { autoAttach: (e.target as HTMLInputElement).checked },
  }).then(() => refresh())
})
$('sp-opt-highlights').addEventListener('change', (e) => {
  void safeSendMessage({
    type: 'browserpilot:update-config',
    patch: { showHighlights: (e.target as HTMLInputElement).checked },
  }).then(() => refresh())
})
$('sp-opt-cursor').addEventListener('change', (e) => {
  void safeSendMessage({
    type: 'browserpilot:update-config',
    patch: { showGhostCursor: (e.target as HTMLInputElement).checked },
  }).then(() => refresh())
})
$('sp-opt-groups').addEventListener('change', (e) => {
  void safeSendMessage({
    type: 'browserpilot:update-config',
    patch: { groupTabs: (e.target as HTMLInputElement).checked },
  }).then(() => refresh())
})
$('sp-reconnect').addEventListener('click', () => {
  void safeSendMessage({ type: 'browserpilot:reconnect' }).then(() => setTimeout(refresh, 350))
})
$('sp-conn-save').addEventListener('click', () => {
  const daemonUrl = $<HTMLInputElement>('sp-inp-daemon-url').value.trim()
  const authToken = $<HTMLInputElement>('sp-inp-auth-token').value.trim()
  const lang = resolveLang(state?.config.language)
  void safeSendMessage({
    type: 'browserpilot:update-config',
    patch: { daemonUrl, authToken },
  }).then(() => {
    $('sp-conn-save').textContent = `${MESSAGES[lang].saved} ✓`
    setTimeout(() => {
      if (state) $('sp-conn-save').textContent = MESSAGES[resolveLang(state.config.language)].save
    }, 1200)
    void refresh()
  })
})
$('sp-ext-id-row').addEventListener('click', () => {
  const extId = state?.extensionId
  if (!extId) return
  void navigator.clipboard?.writeText(extId).catch(() => {})
  const lang = resolveLang(state?.config.language)
  $('sp-lbl-ext-id').textContent = `${MESSAGES[lang].copied} ✓`
  setTimeout(() => {
    if (state) $('sp-lbl-ext-id').textContent = MESSAGES[resolveLang(state.config.language)].extIdLabel
  }, 1100)
})

chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'browserpilot:state-update' && msg.state) {
    render(msg.state as ExtensionState)
  }
})

void refresh()
