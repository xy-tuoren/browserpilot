import { CONTROL_BAR_LABEL, type ExtensionConfig } from '@browserpilot/protocol'

export type ControlPreferences = Partial<Pick<ExtensionConfig,
  'theme' | 'language' | 'showGhostCursor' | 'showHighlights' | 'showActionCaptions' | 'showEdgeGlow' | 'showAnimations'>>

export interface ControlBanner extends ControlPreferences {
  active: boolean
  attached?: boolean
  pageMark?: string
  status?: string
  paused?: boolean
  mode?: 'working' | 'handoff'
}

type ControlAction = 'pause' | 'resume' | 'takeover'
type ControlReply = { ok?: boolean; paused?: boolean; attached?: boolean }
type SendControl = (message: { type: string; paused?: boolean }) => Promise<ControlReply | null>

const paths = {
  terminal: 'm4 6 6 6-6 6m9-1h7',
  pause: 'M8 5v14M16 5v14',
  resume: 'M6 4.5 19 12 6 19.5Z',
  takeover: 'M8 11V5a1.6 1.6 0 0 1 3.2 0v5M11.2 6V3.6a1.6 1.6 0 0 1 3.2 0V10m0-4.5a1.6 1.6 0 0 1 3.2 0V11m0-3a1.6 1.6 0 0 1 3.2 0v6.2a7 7 0 0 1-7 7h-1.5a7 7 0 0 1-5.6-2.8l-4-5.2a1.8 1.8 0 0 1 2.7-2.4L8 13.2V11',
  check: 'm4 12 5 5 11-11',
  warning: 'M12 8v5m0 3v.2M12 3 2 21h20Z',
  spinner: 'M12 3a9 9 0 1 0 9 9',
}

function icon(name: keyof typeof paths): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(ns, 'path')
  path.setAttribute('d', paths[name])
  svg.append(path)
  return svg
}

function actionButton(kind: 'pause' | 'stop'): HTMLButtonElement {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'bp-pill-btn ' + kind
  return button
}

function labelButton(button: HTMLButtonElement, action: ControlAction, en: boolean, busy: boolean): void {
  const label = action === 'takeover' ? (en ? 'Take over tab' : '接管此页')
    : action === 'resume' ? (en ? 'Resume all' : '全部恢复')
      : (en ? 'Pause all' : '全部暂停')
  const title = action === 'takeover'
    ? (en ? 'Disconnect this tab only. Keep it open.' : '仅断开当前标签页的控制，保留页面')
    : action === 'resume'
      ? (en ? 'Resume control on all connected tabs' : '恢复所有受控标签页的操作')
      : (en ? 'Pause control on all connected tabs' : '暂停所有受控标签页的操作')
  // Frequent progress updates must not replace the nodes under the pointer.
  if (button.title === title && button.ariaBusy === String(busy)) return
  button.title = title
  button.ariaBusy = String(busy)
  button.replaceChildren(icon(busy ? 'spinner' : action), label)
}

/** A control can be confirmed by either its reply or a matching state broadcast. */
export function mountControlBar(stack: HTMLElement, border: HTMLElement, send: SendControl, onStop?: () => void) {
  const bar = document.createElement('div')
  bar.className = 'bp-pill'
  bar.hidden = true
  bar.setAttribute('role', 'group')

  const brand = document.createElement('span')
  brand.className = 'bp-pill-brand'
  brand.textContent = 'BrowserPilot'
  const owner = document.createElement('span')
  owner.className = 'bp-pill-owner'
  owner.hidden = true
  const status = document.createElement('span')
  status.className = 'bp-pill-status'
  status.setAttribute('role', 'status')
  const text = document.createElement('div')
  text.className = 'bp-pill-text'
  text.append(brand, owner, status)

  const pause = actionButton('pause')
  const take = actionButton('stop')
  const actions = document.createElement('div')
  actions.className = 'bp-pill-actions'
  actions.append(pause, take)
  const terminal = icon('terminal')
  const pageMark = document.createElement('span')
  pageMark.className = 'bp-page-mark'
  pageMark.hidden = true
  bar.append(terminal, pageMark, text, actions)

  const notice = document.createElement('div')
  notice.className = 'bp-notice'
  notice.hidden = true
  stack.append(notice, bar)

  let en = false
  let paused = false
  let currentStatus = ''
  let activity = ''
  let flow = false
  let showActionCaptions = true
  let pending: { action: ControlAction; timer: ReturnType<typeof setTimeout> } | undefined
  let noticeTimer: ReturnType<typeof setTimeout> | undefined
  let resumeTimer: ReturnType<typeof setTimeout> | undefined

  function clearNotice(): void {
    clearTimeout(noticeTimer)
    notice.hidden = true
  }

  function report(message: string, failed = false): void {
    clearTimeout(noticeTimer)
    notice.classList.toggle('error', failed)
    notice.setAttribute('role', failed ? 'alert' : 'status')
    notice.replaceChildren(icon(failed ? 'warning' : 'check'), message)
    notice.hidden = false
    noticeTimer = setTimeout(clearNotice, failed ? 4600 : 2400)
  }

  function statusLabel(): string {
    if (pending?.action === 'takeover') return en ? 'Taking over…' : '正在接管…'
    if (pending?.action === 'pause') return en ? 'Pausing…' : '正在暂停…'
    if (pending?.action === 'resume') return en ? 'Resuming…' : '正在恢复…'
    if (paused) return en ? 'All paused' : '已全部暂停'
    if (resumeTimer) return en ? 'Resumed' : '已恢复控制'
    // The current step number stays visible while the pointer explains the action.
    return flow || !showActionCaptions ? currentStatus : activity || currentStatus
  }

  function render(): void {
    const action = pending?.action
    const label = statusLabel()
    if (status.textContent !== label) status.textContent = label
    status.title = label
    bar.lang = en ? 'en' : 'zh-CN'
    bar.setAttribute('aria-label', en ? CONTROL_BAR_LABEL.en : CONTROL_BAR_LABEL.zh)
    bar.classList.toggle('paused', paused)
    const working = !!activity && !paused && !pending
    bar.classList.toggle('working', working)
    bar.classList.toggle('idle', !working && !paused && !pending && !flow && !resumeTimer)
    // Keep ownership visible next to changing activity without repeating it
    // in the live region on every step.
    const controlLabel = en ? 'AI in control' : 'AI 控制中'
    if (owner.textContent !== controlLabel) owner.textContent = controlLabel
    owner.hidden = paused || !!pending || !!resumeTimer || (!flow && (!working || !showActionCaptions))
    border.className = 'bp-border ' + (paused ? 'paused' : 'active')
    border.toggleAttribute('data-working', working)
    pause.ariaDisabled = take.ariaDisabled = String(!!pending)
    labelButton(pause, paused ? 'resume' : 'pause', en, !!action && action !== 'takeover')
    labelButton(take, 'takeover', en, action === 'takeover')
  }

  function clearPending(): void {
    clearTimeout(pending?.timer)
    pending = undefined
  }

  function hide(): void {
    clearPending()
    activity = ''
    onStop?.()
    clearTimeout(resumeTimer)
    resumeTimer = undefined
    bar.hidden = true
    border.className = 'bp-border'
    border.removeAttribute('data-working')
  }

  function confirm(action: ControlAction): void {
    clearPending()
    if (action === 'takeover') {
      hide()
      report(en ? 'You took over this tab' : '你已接管此页')
      return
    }
    paused = action === 'pause'
    if (paused) {
      activity = ''
      onStop?.()
    }
    if (!paused) {
      resumeTimer = setTimeout(() => {
        resumeTimer = undefined
        if (!bar.hidden) render()
      }, 1800)
    }
    render()
  }

  function fail(message: string): void {
    clearPending()
    render()
    report(message, true)
  }

  async function request(action: ControlAction): Promise<void> {
    if (pending || bar.hidden) return
    clearNotice()
    clearTimeout(resumeTimer)
    resumeTimer = undefined
    const timer = setTimeout(() => fail(en ? 'No confirmation. Please retry.' : '未收到确认，请重试'), 4000)
    const requestState = { action, timer }
    pending = requestState
    render()
    const reply = await send(action === 'takeover'
      ? { type: 'browserpilot:stop-this-tab' }
      : { type: 'browserpilot:toggle-pause', paused: action === 'pause' })
    if (pending !== requestState || !stack.isConnected) return
    if (!reply) {
      fail(en ? 'Extension unavailable. Refresh the page.' : '扩展连接已断开，请刷新页面')
    } else if (reply.ok && (action === 'takeover' ? reply.attached === false : reply.paused === (action === 'pause'))) {
      confirm(action)
    } else if (reply.attached === false) {
      hide()
      report(en ? 'This tab is already disconnected' : '此页已断开控制')
    } else {
      fail(action === 'takeover' ? (en ? 'Could not disconnect. Retry.' : '接管失败，请重试')
        : (en ? 'Could not update controls. Retry.' : '未能更改控制状态，请重试'))
    }
  }

  bar.addEventListener('click', (event) => {
    event.stopPropagation()
    if (event.detail > 1) return
    if (pause.contains(event.target as Node)) void request(paused ? 'resume' : 'pause')
    else if (take.contains(event.target as Node)) void request('takeover')
  })

  function setPageMark(mark?: string): void {
    terminal.toggleAttribute('hidden', !!mark)
    pageMark.hidden = !mark
    pageMark.textContent = mark ?? ''
    pageMark.title = en ? 'Page number in Tasks' : '与侧栏「任务」中的页面编号对应'
  }

  function update(state: ControlBanner, label: string, english: boolean): void {
    en = english
    if (!state.active || state.mode === 'handoff') {
      if (pending?.action === 'takeover' && state.attached === false) confirm('takeover')
      else {
        if (!bar.hidden || state.mode === 'handoff') clearNotice()
        hide()
      }
      return
    }
    if (bar.hidden) clearNotice()
    setPageMark(state.pageMark)
    bar.hidden = false
    border.hidden = state.showEdgeGlow === false
    showActionCaptions = state.showActionCaptions !== false
    currentStatus = label
    flow = !!state.status?.startsWith('Flow ')
    paused = !!state.paused
    if (paused || !flow) {
      activity = ''
      onStop?.()
    }
    if (pending?.action === (paused ? 'pause' : 'resume')) {
      confirm(pending.action)
      return
    }
    render()
  }

  function setActivity(label: string): boolean {
    if (bar.hidden || paused || (label && pending)) return false
    if (activity !== label) {
      activity = label
      render()
    }
    return true
  }

  return { update, setActivity, setPageMark }
}
