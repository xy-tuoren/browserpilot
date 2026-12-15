/**
 * Closed Shadow Root visual overlay for BrowserPilot Content Script:
 * - Quiet viewport outline while AI controls the tab
 * - Interactive floating control capsule (status + Pause/Resume + Stop/Take Over)
 * - Action highlight box, smooth SVG ghost cursor + click ripple, toast, and picker hover box
 */

let hostEl: HTMLDivElement | null = null
let shadowRoot: ShadowRoot | null = null
let borderEl: HTMLDivElement | null = null
let pillEl: HTMLDivElement | null = null
let pillStatusEl: HTMLSpanElement | null = null
let pillPauseBtn: HTMLButtonElement | null = null
let pillStopBtn: HTMLButtonElement | null = null
let modeEl: HTMLDivElement | null = null
let isPicking = false
let recording: 'record' | 'assert' | null = null
let currentTheme: 'dark' | 'light' = 'dark'

let highlightEl: HTMLDivElement | null = null
let highlightLabelEl: HTMLSpanElement | null = null
let highlightTimer: ReturnType<typeof setTimeout> | null = null

let cursorEl: HTMLDivElement | null = null
let cursorIdleTimer: ReturnType<typeof setTimeout> | null = null

let toastEl: HTMLDivElement | null = null
let toastTimer: ReturnType<typeof setTimeout> | null = null

let pickerHoverBox: HTMLDivElement | null = null
let currentLanguage: 'zh' | 'en' =
  typeof navigator !== 'undefined' && typeof navigator.language === 'string' && navigator.language.toLowerCase().startsWith('zh')
    ? 'zh'
    : 'en'

export function getContentLanguage(): 'zh' | 'en' {
  return currentLanguage
}

export function setOverlayPreferences(opts: { language?: 'en' | 'zh'; theme?: 'light' | 'dark' }): void {
  if (opts.language && currentLanguage !== opts.language) {
    currentLanguage = opts.language
    renderMode()
  }
  if (opts.theme && currentTheme !== opts.theme) {
    currentTheme = opts.theme
    if (hostEl) hostEl.dataset.theme = currentTheme
  }
}

export function isOverlayTarget(target: EventTarget | null): boolean {
  return Boolean((target as Element | null)?.closest?.(
    '#__browserpilot_ui_host, #__browserpilot_handoff_host, #__browserpilot_approval_host',
  ))
}

export function showPickerHint(active: boolean): void {
  isPicking = active
  if (active) ensureOverlay()
  renderMode()
}

export function showRecordingHint(active: boolean, assertMode = false): void {
  recording = active ? (assertMode ? 'assert' : 'record') : null
  if (active) ensureOverlay()
  renderMode()
}

function renderMode(): void {
  if (!modeEl) return
  const en = currentLanguage === 'en'
  const mode = isPicking ? 'pick' : recording
  const label = mode === 'pick'
    ? (en ? 'Select an element · Esc to cancel' : '点击选取元素 · Esc 取消')
    : mode === 'assert'
      ? (en ? 'Recording · Click an element to check' : '录制中 · 点击元素添加断言')
      : mode === 'record' ? (en ? 'Recording this tab' : '正在录制此页') : ''
  if (modeEl.textContent !== label) modeEl.textContent = label
  modeEl.hidden = !label
  modeEl.classList.toggle('warn', !!recording && !isPicking)
}

export function removeOrphanedOverlayHost(): void {
  const existing = document.getElementById('__browserpilot_ui_host')
  if (existing && existing !== hostEl) {
    existing.remove()
  }
}

function localizeBannerStatus(status: string | undefined, isEn: boolean): string {
  const fallback = isEn ? 'Active' : '受控中'
  if (!status) return fallback
  if (isEn) {
    if (status === '运行中') return 'Active'
    if (status === '已暂停') return 'Paused'
    return status
  }
  if (status === 'Active' || status === '运行中') return '受控中'
  if (status === 'Connected') return '已连接'
  if (status.startsWith('Flow ')) return `快捷流 ${status.slice('Flow '.length)}`
  if (status === 'Paused') return '已暂停'
  if (status === 'Waiting for you...') return '等待你操作…'
  if (status.startsWith('Clicking ')) return `正在点击 ${status.slice('Clicking '.length)}`
  if (status.startsWith('Filling ')) return `正在输入 ${status.slice('Filling '.length)}`
  if (status === 'Scrolling down') return '向下滚动'
  if (status === 'Scrolling up') return '向上滚动'
  if (status === 'Scrolling left') return '向左滚动'
  if (status === 'Scrolling right') return '向右滚动'
  if (status.startsWith('Scrolling ')) return `正在滚动 ${status.slice('Scrolling '.length)}`
  return status
}

function localizeHighlightLabel(label: string | undefined, isEn: boolean): string {
  if (!label) return 'BrowserPilot'
  if (isEn) return label
  if (label.startsWith('click ')) return `点击 ${label.slice('click '.length)}`
  if (label.startsWith('fill ')) return `输入 ${label.slice('fill '.length)}`
  if (label.startsWith('hover ')) return `悬停 ${label.slice('hover '.length)}`
  return label
}

export function safeSendRuntimeMessage<T = unknown>(message: unknown): Promise<T | null> {
  try {
    if (!chrome?.runtime?.id) return Promise.resolve(null)
    return Promise.resolve(chrome.runtime.sendMessage(message) as Promise<T>).catch(() => null)
  } catch {
    return Promise.resolve(null)
  }
}

export function ensureOverlay(): ShadowRoot {
  if (shadowRoot && hostEl?.isConnected) return shadowRoot
  removeOrphanedOverlayHost()
  hostEl?.remove()
  hostEl = document.createElement('div')
  hostEl.id = '__browserpilot_ui_host'
  hostEl.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;'
  hostEl.dataset.theme = currentTheme
  shadowRoot = hostEl.attachShadow({ mode: 'closed' })

  const style = document.createElement('style')
  style.textContent = `
    :host {
      --bp-paper: #19212b;
      --bp-ink: #edf3f8;
      --bp-edge: #405060;
      --bp-hover: #283746;
      --bp-active: #5ee1d0;
      --bp-warn: #ffca79;
      --bp-shadow: 0 3px 12px rgba(0, 0, 0, .2);
    }
    :host([data-theme="light"]) {
      --bp-paper: #fff;
      --bp-ink: #192530;
      --bp-edge: #d1dbe3;
      --bp-hover: #eaf0f4;
      --bp-active: #0f766e;
      --bp-warn: #8d4f00;
      --bp-shadow: 0 3px 12px rgba(16, 21, 28, .1);
    }
    *, *::before { box-sizing: border-box; }
    [hidden] { display: none; }
    @keyframes bp-ripple {
      0% { transform: translate(-50%, -50%) scale(0.35); opacity: 0.9; }
      100% { transform: translate(-50%, -50%) scale(2.4); opacity: 0; }
    }
    .bp-border {
      position: fixed;
      inset: 0;
      pointer-events: none;
      transition: border-color 160ms ease;
      border: 2px solid transparent;
    }
    .bp-border.active { border-color: rgba(13, 148, 136, .78); }
    .bp-border.paused { border-color: #d18c27; }
    .bp-stack {
      position: fixed;
      bottom: 16px;
      left: 50%;
      transform: translateX(-50%);
      display: flex;
      flex-direction: column;
      align-items: center;
      width: min(520px, calc(100vw - 24px));
      gap: 6px;
      pointer-events: none;
    }
    .bp-pill, .bp-hint, .dp-toast {
      direction: ltr;
      text-align: left;
      font: 500 13px/1.5 -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", sans-serif;
      letter-spacing: normal;
      color: var(--bp-ink);
      background: var(--bp-paper);
      border: 1px solid var(--bp-edge);
      border-radius: 12px;
      box-shadow: var(--bp-shadow);
      max-width: 100%;
    }
    .bp-pill {
      display: flex;
      align-items: center;
      padding: 6px 7px 6px 12px;
      gap: 8px;
      pointer-events: auto;
    }
    .bp-pill-status, .bp-hint { color: var(--bp-active); }
    .bp-pill.paused .bp-pill-status, .bp-hint.warn { color: var(--bp-warn); }
    .bp-pill-status::before, .bp-hint::before {
      content: "";
      display: inline-block;
      width: 7px;
      height: 7px;
      margin-right: 7px;
      vertical-align: 1px;
      border-radius: 50%;
      background: currentColor;
    }
    .bp-hint { padding: 7px 12px; }
    .bp-pill-brand { font-weight: 650; flex: none; }
    .bp-pill-status {
      min-width: 0;
      margin-right: auto;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .bp-pill-btn {
      cursor: pointer;
      border: 1px solid transparent;
      background: transparent;
      color: inherit;
      border-radius: 8px;
      padding: 4px 9px;
      min-height: 32px;
      font: inherit;
      flex: none;
    }
    .bp-pill-btn.stop { border-color: var(--bp-edge); }
    .bp-pill-btn:hover { background: var(--bp-hover); }
    .bp-pill-btn:focus-visible { outline: 2px solid var(--bp-active); outline-offset: 1px; }
    @media (max-width: 490px) {
      .bp-pill-brand { display: none; }
      .bp-pill { gap: 4px; padding-inline: 8px 5px; }
      .bp-pill-btn { padding-inline: 6px; font-size: 12px; }
    }
    @media (max-width: 330px) {
      .bp-pill { flex-wrap: wrap; justify-content: center; }
      .bp-pill-status { margin-right: 0; max-width: 100%; }
      .bp-pill-btn { max-width: 100%; overflow-wrap: anywhere; }
    }
    @media (pointer: coarse) {
      .bp-pill-btn { min-height: 44px; }
    }

    .dp-highlight {
      position: fixed;
      pointer-events: none;
      box-sizing: border-box;
      border: 2px solid #0d9488;
      background: rgba(45, 212, 191, 0.14);
      border-radius: 6px;
      transition: opacity 220ms ease, left 90ms ease, top 90ms ease, width 90ms ease, height 90ms ease;
      opacity: 0;
    }
    .dp-highlight-label {
      position: fixed;
      left: var(--bp-label-x);
      width: max-content;
      background: var(--bp-paper);
      color: var(--bp-active);
      border: 1px solid var(--bp-edge);
      font: 500 12px/1.3 ui-monospace, SFMono-Regular, Menlo, monospace;
      padding: 2px 6px;
      border-radius: 5px;
      white-space: nowrap;
      max-width: min(360px, calc(100vw - var(--bp-label-x) - 8px));
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .dp-cursor {
      position: fixed;
      width: 24px;
      height: 24px;
      transform: translate(-3px, -2px) scale(1);
      transition: left 60ms linear, top 60ms linear, opacity 240ms ease, transform 100ms ease;
      pointer-events: none;
      opacity: 0;
      filter: drop-shadow(0 1px 2px rgba(0, 0, 0, 0.2));
    }
    .dp-cursor.clicking {
      transform: translate(-3px, -2px) scale(0.84);
    }
    .dp-ripple {
      position: fixed;
      width: 22px;
      height: 22px;
      border-radius: 999px;
      border: 2px solid #0d9488;
      background: rgba(13, 148, 136, 0.16);
      pointer-events: none;
      animation: bp-ripple 420ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
    }
    .dp-toast {
      position: fixed;
      top: 16px;
      right: 16px;
      max-width: min(420px, calc(100vw - 32px));
      overflow: hidden;
      white-space: nowrap;
      text-overflow: ellipsis;
      padding: 8px 12px;
      pointer-events: none;
    }
    .dp-picker-box {
      position: fixed;
      border: 2px dashed #0d9488;
      background: rgba(13, 148, 136, .12);
      border-radius: 5px;
      pointer-events: none;
      display: none;
    }
    @media (prefers-reduced-motion: reduce) {
      * { transition: none !important; }
      .dp-ripple { display: none; }
      .dp-cursor.clicking { transform: translate(-3px, -2px); }
    }
  `
  shadowRoot.appendChild(style)

  borderEl = document.createElement('div')
  borderEl.className = 'bp-border'
  shadowRoot.appendChild(borderEl)

  const stack = document.createElement('div')
  stack.className = 'bp-stack'
  modeEl = document.createElement('div')
  modeEl.className = 'bp-hint'
  modeEl.setAttribute('role', 'status')
  renderMode()
  pillEl = document.createElement('div')
  pillEl.className = 'bp-pill'
  pillEl.hidden = true
  pillEl.setAttribute('role', 'group')
  pillEl.setAttribute('aria-label', 'BrowserPilot')
  const brand = document.createElement('span')
  brand.className = 'bp-pill-brand'
  brand.textContent = 'BrowserPilot'
  pillStatusEl = document.createElement('span')
  pillStatusEl.className = 'bp-pill-status'
  pillPauseBtn = document.createElement('button')
  pillPauseBtn.className = 'bp-pill-btn'
  pillPauseBtn.type = 'button'
  pillPauseBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    void safeSendRuntimeMessage({ type: 'browserpilot:toggle-pause' })
  })
  pillStopBtn = document.createElement('button')
  pillStopBtn.className = 'bp-pill-btn stop'
  pillStopBtn.type = 'button'
  pillStopBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    void safeSendRuntimeMessage({ type: 'browserpilot:stop-this-tab' })
  })
  pillEl.append(brand, pillStatusEl, pillPauseBtn, pillStopBtn)
  stack.append(modeEl, pillEl)
  shadowRoot.appendChild(stack)

  highlightEl = document.createElement('div')
  highlightEl.className = 'dp-highlight'
  highlightLabelEl = document.createElement('span')
  highlightLabelEl.className = 'dp-highlight-label'
  highlightEl.appendChild(highlightLabelEl)
  shadowRoot.appendChild(highlightEl)

  cursorEl = document.createElement('div')
  cursorEl.className = 'dp-cursor'
  cursorEl.innerHTML = `<svg width="24" height="24" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M4.5 3.5L19.5 11.2L12.6 13.1L9.8 19.8L4.5 3.5Z" fill="#0f766e" stroke="#ffffff" stroke-width="1.8" stroke-linejoin="round"/></svg>`
  shadowRoot.appendChild(cursorEl)

  toastEl = document.createElement('div')
  toastEl.className = 'dp-toast'
  toastEl.setAttribute('role', 'status')
  toastEl.hidden = true
  shadowRoot.appendChild(toastEl)

  pickerHoverBox = document.createElement('div')
  pickerHoverBox.className = 'dp-picker-box'
  shadowRoot.appendChild(pickerHoverBox)

  ;(document.documentElement || document.body)?.appendChild(hostEl)
  return shadowRoot
}

export function setOverlayVisible(visible: boolean): void {
  if (hostEl) {
    hostEl.style.visibility = visible ? '' : 'hidden'
  }
}

export function getPickerHoverBox(): HTMLDivElement | null {
  ensureOverlay()
  return pickerHoverBox
}

export function updateControlBanner(opts: {
  active: boolean
  status?: string
  paused?: boolean
  theme?: 'dark' | 'light'
  language?: 'zh' | 'en'
  mode?: 'working' | 'handoff'
}): void {
  setOverlayPreferences(opts)
  if (!opts.active || opts.mode === 'handoff') {
    removeOrphanedOverlayHost()
    if (borderEl) borderEl.className = 'bp-border'
    if (pillEl) pillEl.hidden = true
    return
  }
  ensureOverlay()
  if (!borderEl || !pillEl || !pillStatusEl || !pillPauseBtn || !pillStopBtn) return

  const isEn = currentLanguage === 'en'
  borderEl.className = opts.paused ? 'bp-border paused' : 'bp-border active'
  pillEl.classList.toggle('paused', !!opts.paused)
  pillPauseBtn.textContent = opts.paused ? (isEn ? 'Resume all' : '全部恢复') : isEn ? 'Pause all' : '全部暂停'
  pillStopBtn.textContent = isEn ? 'Take over tab' : '接管此页'
  const status = opts.paused ? (isEn ? 'Paused' : '已暂停') : localizeBannerStatus(opts.status, isEn)
  pillStatusEl.textContent = status
  pillStatusEl.title = status
  pillEl.hidden = false
}

export function showHighlight(box: { x: number; y: number; width: number; height: number }, label?: string): void {
  ensureOverlay()
  if (!highlightEl || !highlightLabelEl) return
  highlightEl.style.left = `${box.x}px`
  highlightEl.style.top = `${box.y}px`
  highlightEl.style.width = `${box.width}px`
  highlightEl.style.height = `${box.height}px`
  highlightLabelEl.textContent = localizeHighlightLabel(label, currentLanguage === 'en')
  highlightLabelEl.style.setProperty('--bp-label-x', `clamp(8px, ${box.x}px, 100vw - 180px)`)
  highlightLabelEl.style.top = `clamp(4px, ${box.y >= 26 ? box.y - 25 : box.y + box.height + 3}px, 100vh - 26px)`
  highlightEl.style.opacity = '1'
  if (highlightTimer) clearTimeout(highlightTimer)
  highlightTimer = setTimeout(() => {
    if (highlightEl) highlightEl.style.opacity = '0'
  }, 950)
}

function spawnClickRipple(x: number, y: number): void {
  const root = ensureOverlay()
  const ripple = document.createElement('div')
  ripple.className = 'dp-ripple'
  ripple.style.left = `${x}px`
  ripple.style.top = `${y}px`
  root.appendChild(ripple)
  setTimeout(() => ripple.remove(), 450)
}

export function moveGhostCursor(x: number, y: number, clicking?: boolean): void {
  ensureOverlay()
  if (!cursorEl) return
  cursorEl.style.left = `${x}px`
  cursorEl.style.top = `${y}px`
  cursorEl.style.opacity = '1'
  cursorEl.classList.toggle('clicking', Boolean(clicking))
  if (clicking) spawnClickRipple(x, y)
  if (cursorIdleTimer) clearTimeout(cursorIdleTimer)
  cursorIdleTimer = setTimeout(() => {
    if (cursorEl) cursorEl.style.opacity = '0'
  }, 3500)
}

export function showToast(text: string): void {
  ensureOverlay()
  if (!toastEl) return
  toastEl.textContent = text
  toastEl.hidden = false
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    if (toastEl) toastEl.hidden = true
  }, 2400)
}
