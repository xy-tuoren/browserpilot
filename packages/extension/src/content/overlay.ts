import { mountActivity, type ActivityCue } from './activity.js'
import { mountControlBar, type ControlBanner } from './control-bar.js'

/**
 * Closed Shadow Root visual overlay for BrowserPilot Content Script:
 * - Quiet viewport outline while AI controls the tab
 * - Interactive floating control bar (status + Pause/Resume + Stop/Take Over)
 * - Action highlight box, smooth SVG ghost cursor + click ripple, toast, and picker hover box
 */

let hostEl: HTMLDivElement | null = null
let shadowRoot: ShadowRoot | null = null
let controlBar: ReturnType<typeof mountControlBar> | undefined
let activity: ReturnType<typeof mountActivity> | undefined
let cursorAllowed = true
let modeEl: HTMLDivElement | null = null
let isPicking = false
let recording: 'record' | 'assert' | null = null
let currentTheme: 'dark' | 'light' = 'dark'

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
  if (status === 'Connected') return isEn ? 'Connected' : '已连接'
  if (status?.startsWith('Flow ')) return isEn ? status : '快捷流 ' + status.slice(5)
  if (status === 'Paused' || status === '已暂停') return isEn ? 'Paused' : '已暂停'
  return isEn ? 'AI in control' : 'AI 控制中'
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
  hostEl.translate = false
  hostEl.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;'
  hostEl.dataset.theme = currentTheme
  shadowRoot = hostEl.attachShadow({ mode: 'closed' })

  const style = document.createElement('style')
  style.textContent = `
    :host {
      --bp-paper: #202020;
      --bp-ink: #d4d4d4;
      --bp-muted: #acacac;
      --bp-edge: #393939;
      --bp-hover: #303030;
      --bp-action: #383838;
      --bp-action-hover: #444;
      --bp-warn: #e1b979;
      --bp-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      --bp-shadow: 0 2px 8px rgb(0 0 0 / 16%);
    }
    :host([data-theme="light"]) {
      --bp-paper: #fdfdfd;
      --bp-ink: #383838;
      --bp-muted: #686868;
      --bp-edge: #e2e2e2;
      --bp-hover: #f4f4f4;
      --bp-action: #ebebeb;
      --bp-action-hover: #dfdfdf;
      --bp-warn: #865819;
      --bp-shadow: 0 2px 8px rgb(0 0 0 / 8%);
    }
    *, *::before, *::after { box-sizing: border-box; }
    /* Component display rules must never revive a detached or hidden control. */
    [hidden] { display: none !important; }
    @keyframes bp-ripple {
      0% { transform: translate(-50%, -50%) scale(0.35); opacity: 0.9; }
      100% { transform: translate(-50%, -50%) scale(2.4); opacity: 0; }
    }
    /* Silver against dark pages, graphite against light ones. No page-wide tint. */
    .bp-border {
      position: fixed;
      inset: 0;
      pointer-events: none;
      border: 2px solid transparent;
      border-radius: 11px;
    }
    .bp-border.active, .bp-border.paused {
      border-color: rgb(128 128 128 / 68%);
      box-shadow: inset 0 0 0 1px rgb(255 255 255 / 22%), inset 0 0 14px 1px rgb(128 128 128 / 28%);
    }
    .bp-border.active::before {
      content: "";
      position: absolute;
      inset: -2px;
      border-radius: inherit;
      border: 2px solid rgb(128 128 128 / 80%);
      box-shadow: inset 0 0 7px 1px rgb(128 128 128 / 40%), inset 0 0 36px 2px rgb(128 128 128 / 44%);
      opacity: 0;
      transition: opacity 460ms ease-out;
    }
    .bp-border.active[data-working]::before { opacity: 1; transition-duration: 120ms; }
    .bp-border.paused {
      border-color: rgb(180 132 66 / 78%);
      box-shadow: inset 0 0 14px rgb(180 132 66 / 24%);
    }
    .bp-stack {
      position: fixed;
      z-index: 1;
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
    .bp-stack.dock-top { top: 16px; bottom: auto; }
    .bp-pill, .bp-notice, .bp-hint, .dp-toast {
      direction: ltr;
      text-align: left;
      font: 400 13px/1.5 -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", sans-serif;
      -webkit-font-smoothing: antialiased;
      letter-spacing: normal;
      color: var(--bp-ink);
      background: var(--bp-paper);
      border: 1px solid var(--bp-edge);
      border-radius: 8px;
      box-shadow: var(--bp-shadow);
      max-width: 100%;
    }
    .bp-hint.warn, .bp-notice.error { color: var(--bp-warn); }
    .bp-hint { padding: 7px 12px; }
    .bp-hint::before {
      content: "";
      display: inline-block;
      width: 6px;
      height: 6px;
      margin-right: 7px;
      vertical-align: 1px;
      border-radius: 1px;
      background: currentColor;
    }
    .bp-pill, .bp-notice {
      display: flex;
      align-items: center;
      gap: 9px;
      border-radius: 12px;
      padding: 7px 8px 7px 12px;
      font-size: 12px;
      pointer-events: auto;
      user-select: none;
      box-shadow: var(--bp-shadow), 0 8px 24px rgb(0 0 0 / 5%);
    }
    .bp-pill {
      width: 374px;
      max-width: 100%;
    }
    .bp-pill:lang(en) { width: 410px; }
    .bp-notice {
      pointer-events: none;
      padding: 9px 14px;
      overflow-wrap: anywhere;
    }
    .bp-pill svg, .bp-notice svg {
      flex: none;
      width: 15px;
      height: 15px;
      fill: none;
      stroke: currentColor;
      stroke-linecap: round;
      stroke-linejoin: round;
      stroke-width: 1.7;
    }
    .bp-pill > svg {
      width: 27px;
      height: 27px;
      padding: 5px;
      background: var(--bp-hover);
      border: 1px solid var(--bp-edge);
      border-radius: 7px;
      stroke-width: 1.9;
    }
    .bp-pill-text {
      flex: 1;
      display: grid;
      min-width: 0;
      line-height: 16px;
      gap: 1px;
    }
    .bp-pill-brand {
      font: 500 12px/16px var(--bp-mono);
      letter-spacing: -.025em;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .bp-pill-status {
      color: var(--bp-muted);
      font-size: 11.5px;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .bp-pill-status::before {
      content: "";
      display: inline-block;
      width: 5px;
      height: 5px;
      margin-right: 5px;
      vertical-align: 2px;
      border-radius: 50%;
      background: currentColor;
    }
    .bp-pill.working .bp-pill-status { color: var(--bp-ink); }
    .bp-pill.working .bp-pill-status::before {
      width: 3px;
      height: 9px;
      margin: 0 8px 0 3px;
      vertical-align: 0;
      border-radius: 2px;
      box-shadow: -4px 0 0 -1px currentColor, 4px 0 0 -1px currentColor;
      animation: bp-wave 780ms ease-in-out 2;
    }
    @keyframes bp-wave { 50% { transform: scaleY(.48); } }
    .bp-pill.paused .bp-pill-status { color: var(--bp-warn); }
    .bp-pill.paused .bp-pill-status::before {
      background: transparent;
      width: 6px;
      height: 7px;
      border-radius: 0;
      border-inline: 2px solid currentColor;
    }
    .bp-pill-actions { display: flex; align-items: center; gap: 4px; flex: none; }
    .bp-pill-actions::before { content: ""; height: 18px; border-left: 1px solid var(--bp-edge); margin-right: 1px; }
    .bp-pill-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 5px;
      min-height: 32px;
      padding: 4px 9px;
      border: 0;
      border-radius: 7px;
      cursor: pointer;
      background: transparent;
      color: inherit;
      font: inherit;
      font-weight: 450;
      white-space: nowrap;
      transition: background 120ms, transform 90ms;
    }
    .bp-pill-btn:hover { background: var(--bp-hover); }
    .bp-pill-btn.stop { background: var(--bp-action); }
    .bp-pill-btn.stop:hover { background: var(--bp-action-hover); }
    .bp-pill-btn:active { background: var(--bp-action-hover); transform: scale(.97); }
    .bp-pill-btn:focus-visible { outline: 2px solid var(--bp-muted); outline-offset: 1px; }
    .bp-pill-btn[aria-disabled=true] { cursor: progress; }
    .bp-pill-btn[aria-busy=true] svg { animation: bp-spinner 700ms linear infinite; }
    @keyframes bp-spinner { to { transform: rotate(360deg); } }
    @media (max-width: 400px) {
      .bp-pill > svg { display: none; }
      .bp-pill { gap: 5px; }
      .bp-pill-btn { padding-inline: 7px; }
    }
    @media (max-width: 365px) {
      .bp-pill:lang(en) .bp-pill-btn svg { display: none; }
    }
    @media (max-width: 320px) {
      .bp-pill-btn svg, .bp-pill-actions::before { display: none; }
      .bp-pill-btn { padding-inline: 5px; }
    }
    @media (max-width: 310px) {
      .bp-pill { flex-wrap: wrap; padding: 8px; gap: 6px; }
      .bp-pill-text { flex: auto; width: 100%; grid-template-columns: auto minmax(0, 1fr); gap: 8px; padding-inline: 3px; }
      .bp-pill-actions { width: 100%; flex-wrap: wrap; }
      .bp-pill-btn { flex: 1; }
    }
    @media (pointer: coarse) {
      .bp-pill-btn { min-height: 44px; }
    }

    .bp-activity {
      position: fixed;
      inset: 0;
      overflow: clip;
      pointer-events: none;
      direction: ltr;
    }
    .dp-highlight, .dp-ripple, .dp-picker-box {
      position: fixed;
      pointer-events: none;
      border: 1px solid rgb(0 0 0 / 56%);
      box-shadow: 0 0 0 1px rgb(255 255 255 / 56%);
      background: color-mix(in srgb, var(--bp-ink) 6%, transparent);
      border-radius: 4px;
    }
    .dp-highlight, .dp-cursor, .bp-caption {
      position: absolute;
      pointer-events: none;
      opacity: 0;
      transition: opacity 180ms ease-out;
    }
    .bp-activity .visible { opacity: 1; transition-duration: 100ms; }
    .dp-highlight {
      border-radius: 7px;
      box-shadow: 0 0 0 1px rgb(255 255 255 / 70%), 0 0 0 4px rgb(128 128 128 / 14%);
    }
    .dp-cursor {
      width: 25px;
      height: 25px;
      transform: translate(-3px, -3px);
      transition: left 85ms ease-out, top 85ms ease-out, opacity 180ms;
    }
    .dp-cursor::before {
      content: "";
      position: absolute;
      width: 112px;
      height: 112px;
      left: 3px;
      top: 3px;
      transform: translate(-50%, -50%);
      background: radial-gradient(circle, color-mix(in srgb, var(--bp-ink) 16%, transparent), transparent 68%);
    }
    .dp-cursor svg {
      position: relative;
      width: 100%;
      height: 100%;
      filter: drop-shadow(0 1px 2px rgb(0 0 0 / 25%));
      transform-origin: 3px 3px;
      transition: transform 100ms;
    }
    .dp-cursor.clicking svg { transform: scale(.84); }
    .bp-caption {
      display: flex;
      align-items: center;
      gap: 7px;
      max-width: min(254px, calc(100% - 16px));
      color: var(--bp-ink);
      background: var(--bp-paper);
      border: 1px solid var(--bp-edge);
      border-radius: 9px;
      padding: 5px 10px 5px 8px;
      box-shadow: var(--bp-shadow), 0 4px 16px rgb(0 0 0 / 8%);
      font: 450 12px/17px -apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    .bp-caption::before {
      content: "AI";
      font: 500 11px/13px var(--bp-mono);
      color: var(--bp-muted);
      padding-right: 7px;
      border-right: 1px solid var(--bp-edge);
    }
    .bp-caption span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .dp-ripple {
      width: 22px;
      height: 22px;
      border-radius: 50%;
      animation: bp-ripple 460ms cubic-bezier(0.16, 1, 0.3, 1) forwards;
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
      border-style: dashed;
      display: none;
    }
    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after { transition: none !important; animation: none !important; }
      .dp-ripple { display: none; }
      .dp-cursor.clicking svg { transform: none; }
    }
  `
  shadowRoot.appendChild(style)

  const borderEl = document.createElement('div')
  borderEl.className = 'bp-border'
  shadowRoot.appendChild(borderEl)

  const stack = document.createElement('div')
  stack.className = 'bp-stack'
  modeEl = document.createElement('div')
  modeEl.className = 'bp-hint'
  modeEl.setAttribute('role', 'status')
  renderMode()
  stack.appendChild(modeEl)
  activity?.reset()
  controlBar = mountControlBar(stack, borderEl, safeSendRuntimeMessage, () => activity?.reset())
  shadowRoot.appendChild(stack)
  activity = mountActivity(shadowRoot, stack, controlBar.setActivity)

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

export function updateControlBanner(opts: ControlBanner): void {
  setOverlayPreferences(opts)
  if (opts.active && opts.mode !== 'handoff') ensureOverlay()
  else removeOrphanedOverlayHost()

  cursorAllowed = opts.attached !== false && opts.mode !== 'handoff' && !opts.paused && opts.showGhostCursor !== false
  const english = currentLanguage === 'en'
  controlBar?.update(opts, localizeBannerStatus(opts.status, english), english)
  // Older bridges sent transient actions as banner text, including raw selectors.
  const scroll = opts.status?.match(/^Scrolling (up|down|left|right)$/)
  if (scroll) showActivity({ action: 'scroll', direction: scroll[1] as 'up' | 'down' | 'left' | 'right' })
}

export function showActivity(cue: ActivityCue): void {
  activity?.show(cue, currentLanguage === 'en')
}

export function moveGhostCursor(x: number, y: number, clicking?: boolean): void {
  if (!cursorAllowed) return
  ensureOverlay()
  activity?.move(x, y, clicking)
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
