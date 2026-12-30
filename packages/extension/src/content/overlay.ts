import { mountActivity, type ActivityCue } from './activity.js'
import { mountControlBar, type ControlBanner, type ControlPreferences } from './control-bar.js'
import { resolveTheme, systemTheme } from '../theme.js'

/**
 * Closed Shadow Root visual overlay for BrowserPilot Content Script:
 * - Soft edge lighting while AI controls the tab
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
let currentTheme: ControlPreferences['theme'] = 'dark'
let animationsEnabled = true
const reducedMotion = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')

function applyAppearance(): void {
  if (!hostEl) return
  hostEl.dataset.theme = resolveTheme(currentTheme)
  hostEl.toggleAttribute('data-no-motion', !animationsEnabled || !!reducedMotion?.matches)
}
systemTheme?.addEventListener('change', applyAppearance)
reducedMotion?.addEventListener('change', applyAppearance)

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

export function setOverlayPreferences(opts: ControlPreferences): void {
  if (opts.language && currentLanguage !== opts.language) {
    currentLanguage = opts.language
    renderMode()
  }
  const theme = opts.theme ?? currentTheme
  const animations = opts.showAnimations ?? animationsEnabled
  if (theme !== currentTheme || animations !== animationsEnabled) {
    currentTheme = theme
    animationsEnabled = animations
    applyAppearance()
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
  hostEl.style.cssText = 'all:initial;'
  applyAppearance()
  shadowRoot = hostEl.attachShadow({ mode: 'closed' })

  const style = document.createElement('style')
  style.textContent = `
    /* The host is the only box exposed to site CSS. Collapse it even on
       pages with global !important rules. Capture and click temporarily
       set visibility and display, so leave those two properties alone. */
    :host {
      position: fixed !important;
      inset: 0 auto auto 0 !important;
      z-index: 2147483647 !important;
      width: 0 !important;
      height: 0 !important;
      min-width: 0 !important;
      min-height: 0 !important;
      margin: 0 !important;
      padding: 0 !important;
      border: 0 !important;
      overflow: clip !important;
      pointer-events: none !important;
      --bp-paper: #202020;
      --bp-ink: #d4d4d4;
      --bp-muted: #acacac;
      --bp-edge: #393939;
      --bp-hover: #303030;
      --bp-action: #383838;
      --bp-action-hover: #444;
      --bp-warn: #e1b979;
      --bp-brand: var(--bp-ink);
      --bp-activity: var(--bp-muted);
      --bp-control: #9ab8dc;
      --bp-signal: #85ace2;
      --bp-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      --bp-shadow: 0 2px 8px rgb(0 0 0 / 16%);
    }
    :host::before, :host::after { content: none !important; }
    :host([data-theme="light"]) {
      --bp-paper: #fdfdfd;
      --bp-ink: #383838;
      --bp-muted: #686868;
      --bp-edge: #e2e2e2;
      --bp-hover: #f4f4f4;
      --bp-action: #ebebeb;
      --bp-action-hover: #dfdfdf;
      --bp-warn: #865819;
      --bp-brand: #333333;
      --bp-activity: #777777;
      --bp-control: #426a9e;
      --bp-signal: #528be0;
      --bp-shadow: 0 2px 8px rgb(0 0 0 / 8%);
    }
    *, *::before, *::after { box-sizing: border-box; }
    /* Keep the top layer inside the shadow root so page popover rules cannot style it. */
    .bp-viewport {
      position: fixed;
      inset: 0;
      width: auto;
      height: auto;
      margin: 0;
      padding: 0;
      border: 0;
      background: transparent;
      pointer-events: none;
      overflow: clip;
      contain: strict;
      direction: ltr;
    }
    .bp-viewport::backdrop { display: none; }
    /* Component display rules must never revive a detached or hidden control. */
    [hidden] { display: none !important; }
    @keyframes bp-ripple {
      0% { transform: translate(-50%, -50%) scale(0.35); opacity: 0.9; }
      100% { transform: translate(-50%, -50%) scale(2.4); opacity: 0; }
    }
    /* Feather four narrow strips into the page. The centre is unpainted,
       and the glow can move without filtering or sampling site content. */
    .bp-border {
      --depth: clamp(32px, 8.5vmin, 76px);
      position: absolute;
      inset: 0;
      pointer-events: none;
    }
    .bp-border:is(.active, .paused) > span {
      position: absolute;
      overflow: clip;
      mask-image: linear-gradient(var(--inward),
        #000, rgb(0 0 0 / 74%) 15%, rgb(0 0 0 / 33%) 42%, rgb(0 0 0 / 7%) 72%, transparent);
      background: linear-gradient(var(--along),
        rgb(62 141 235 / 45%), rgb(70 133 230 / 31%), rgb(70 131 236 / 43%));
    }
    .bp-border > :is(.top, .bottom) {
      inset-inline: 0;
      height: var(--depth);
      --along: to right;
      --drift: bp-drift-x;
    }
    .bp-border > :is(.left, .right) {
      inset-block: 0;
      width: var(--depth);
      --along: to bottom;
      --drift: bp-drift-y;
    }
    /* Leave more room for navigation against the top of the page. */
    .bp-border > .top { top: 0; height: min(var(--depth), 52px); --inward: to bottom; }
    .bp-border > .bottom { bottom: 0; --inward: to top; }
    .bp-border > .left { left: 0; --inward: to right; }
    .bp-border > .right { right: 0; --inward: to left; }
    .bp-border.active > span::before, .bp-border.active > span::after {
      content: "";
      position: absolute;
      inset: 0;
      opacity: 0;
      transition: opacity 650ms ease-out;
    }
    .bp-border.active > span::before {
      background: linear-gradient(var(--along), transparent,
        rgb(68 139 230 / 46%) 30%, rgb(67 142 237 / 68%), rgb(72 134 229 / 46%) 70%, transparent);
      animation: var(--drift) 4s ease-in-out infinite alternate paused;
    }
    .bp-border.active > :is(.bottom, .left)::before { animation-direction: alternate-reverse; }
    .bp-border.active > :is(.left, .right)::before { animation-delay: -2s; }
    @keyframes bp-drift-x { from { transform: translateX(-40%); } to { transform: translateX(40%); } }
    @keyframes bp-drift-y { from { transform: translateY(-40%); } to { transform: translateY(40%); } }
    /* Stop the two dot grids from overlapping at each corner. */
    .bp-border.active > span::after {
      mask-image: linear-gradient(var(--along),
        transparent var(--depth), #000 20%, #000 80%, transparent calc(100% - var(--depth)));
      background: radial-gradient(circle, rgb(255 255 255 / 44%) .45px, transparent .95px) 0 0 / 11px 11px;
    }
    .bp-border.active[data-working] > span::before, .bp-border.active[data-working] > span::after {
      opacity: 1;
      transition-duration: 240ms;
      animation-play-state: running;
    }
    .bp-border.paused { --depth: clamp(22px, 5vmin, 48px); }
    .bp-border.paused > span { background: rgb(234 156 49 / 30%); }
    @media (forced-colors: active) {
      .bp-border > span { display: none; }
      .bp-border.active, .bp-border.paused { outline: 3px solid Highlight; outline-offset: -3px; }
      .bp-border.paused { outline-style: dashed; }
    }
    .bp-stack {
      position: absolute;
      z-index: 1;
      bottom: 16px;
      inset-inline: 12px;
      margin-inline: auto;
      display: flex;
      flex-direction: column;
      align-items: center;
      max-width: 520px;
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
      width: 396px;
      max-width: 100%;
      transition: opacity 200ms ease, transform 200ms ease;
    }
    .bp-pill.idle { opacity: .84; }
    .bp-pill.idle:hover, .bp-pill.idle:focus-within { opacity: 1; }
    .bp-pill:lang(en) { width: 462px; }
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
    .bp-pill > svg, .bp-page-mark {
      width: 27px;
      height: 27px;
      padding: 5px;
      background: var(--bp-hover);
      border: 1px solid var(--bp-edge);
      border-radius: 7px;
      stroke-width: 1.9;
    }
    .bp-page-mark {
      flex: none;
      display: grid;
      place-content: center;
      font: 600 12px/1 var(--bp-mono);
      color: var(--bp-control);
    }
    .bp-pill-text {
      flex: 1;
      display: grid;
      container-type: inline-size;
      grid-template-columns: auto minmax(0, 1fr);
      min-width: 0;
      line-height: 16px;
      gap: 1px 4px;
    }
    .bp-pill-text:lang(en) { letter-spacing: -.012em; }
    .bp-pill-brand {
      grid-column: 1 / -1;
      color: var(--bp-brand);
      font: 500 12px/16px var(--bp-mono);
      letter-spacing: -.025em;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .bp-pill-status, .bp-pill-owner {
      color: var(--bp-control);
      font-size: 11.5px;
      font-weight: 700;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    /* PingFang can render the same Chinese glyphs at weights 600 and 700. */
    .bp-pill-owner:lang(zh), .bp-pill-owner[hidden] + .bp-pill-status:lang(zh) {
      -webkit-text-stroke: .15px currentColor;
    }
    .bp-pill-owner[hidden] + .bp-pill-status { grid-column: 1 / -1; }
    .bp-pill-owner:not([hidden]) + .bp-pill-status {
      color: var(--bp-activity);
      font-weight: 600;
    }
    @media (prefers-contrast: more) {
      .bp-pill-text { --bp-activity: var(--bp-ink); }
    }
    .bp-pill-owner:not([hidden]) + .bp-pill-status::before {
      content: "";
      display: inline-block;
      height: 9px;
      margin-right: 4px;
      border-left: 1px solid var(--bp-edge);
    }
    .bp-pill-owner::before, .bp-pill-owner[hidden] + .bp-pill-status::before {
      content: "";
      display: inline-block;
      width: 6px;
      height: 6px;
      margin: 0 6px 0 2px;
      vertical-align: 2px;
      border-radius: 50%;
      background: var(--bp-signal);
      box-shadow: 0 0 0 2px color-mix(in srgb, var(--bp-signal) 15%, transparent);
    }
    .bp-pill.working .bp-pill-owner::before {
      color: var(--bp-signal);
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
      box-shadow: none;
      width: 6px;
      height: 7px;
      border-radius: 0;
      border-inline: 2px solid currentColor;
    }
    @container (width < 144px) {
      .bp-pill-brand:has(+ .bp-pill-owner:not([hidden])) { display: none; }
      .bp-pill-owner, .bp-pill-status { grid-column: 1 / -1; }
      .bp-pill-owner:not([hidden]) + .bp-pill-status::before { display: none; }
    }
    @container (width < 180px) {
      .bp-pill-brand:lang(en):has(+ .bp-pill-owner:not([hidden])) { display: none; }
      .bp-pill-owner:lang(en), .bp-pill-status:lang(en) { grid-column: 1 / -1; }
      .bp-pill-owner:not([hidden]) + .bp-pill-status:lang(en)::before { display: none; }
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
      .bp-page-mark { width: 20px; height: 22px; font-size: 11px; }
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
      .bp-pill-text { flex: auto; width: 100%; padding-inline: 3px; }
      .bp-pill-actions { width: 100%; flex-wrap: wrap; }
      .bp-pill-btn { flex: 1; }
    }
    @media (pointer: coarse) {
      .bp-pill-btn { min-height: 44px; }
    }

    .bp-activity {
      position: absolute;
      inset: 0;
      overflow: clip;
      pointer-events: none;
      direction: ltr;
    }
    .dp-highlight, .dp-ripple, .dp-picker-box {
      position: absolute;
      pointer-events: none;
      border: 1px solid rgb(0 0 0 / 56%);
      box-shadow: 0 0 0 1px rgb(255 255 255 / 56%);
      background: color-mix(in srgb, var(--bp-ink) 6%, transparent);
      border-radius: 4px;
    }
    .dp-highlight, .dp-cursor, .bp-caption {
      pointer-events: none;
      opacity: 0;
      transition: opacity 180ms ease-out;
    }
    .dp-cursor, .bp-caption { position: absolute; }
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
      position: absolute;
      top: 16px;
      right: 16px;
      max-width: min(420px, calc(100% - 32px));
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
    :host([data-no-motion]) *, :host([data-no-motion]) *::before, :host([data-no-motion]) *::after {
      transition: none !important; animation: none !important;
    }
    :host([data-no-motion]) .dp-ripple { display: none; }
    :host([data-no-motion]) .dp-cursor.clicking svg { transform: none; }
  `
  shadowRoot.appendChild(style)

  const viewport = document.createElement('div')
  viewport.className = 'bp-viewport'
  shadowRoot.appendChild(viewport)

  const borderEl = document.createElement('div')
  borderEl.className = 'bp-border'
  borderEl.setAttribute('aria-hidden', 'true')
  for (const side of ['top', 'bottom', 'left', 'right']) {
    const edge = document.createElement('span')
    edge.className = side
    borderEl.appendChild(edge)
  }
  viewport.appendChild(borderEl)

  const stack = document.createElement('div')
  stack.className = 'bp-stack'
  modeEl = document.createElement('div')
  modeEl.className = 'bp-hint'
  modeEl.setAttribute('role', 'status')
  renderMode()
  stack.appendChild(modeEl)
  activity?.reset()
  controlBar = mountControlBar(stack, borderEl, safeSendRuntimeMessage, () => activity?.reset())
  viewport.appendChild(stack)
  activity = mountActivity(viewport, stack, controlBar.setActivity)

  toastEl = document.createElement('div')
  toastEl.className = 'dp-toast'
  toastEl.setAttribute('role', 'status')
  toastEl.hidden = true
  viewport.appendChild(toastEl)

  pickerHoverBox = document.createElement('div')
  pickerHoverBox.className = 'dp-picker-box'
  viewport.appendChild(pickerHoverBox)

  ;(document.documentElement || document.body)?.appendChild(hostEl)
  // A transformed <html> can trap even fixed descendants in its scroll area.
  // A manual popover stays viewport-relative without dismissing site popovers.
  if (typeof viewport.showPopover === 'function') {
    viewport.popover = 'manual'
    try { viewport.showPopover() } catch { viewport.removeAttribute('popover') }
  }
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

export function setPageMark(mark?: string): void {
  controlBar?.setPageMark(mark)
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
