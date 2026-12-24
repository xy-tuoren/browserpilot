import type { BoundingBox, PageActivity } from '@browserpilot/protocol'

type Point = { x: number; y: number }
export type ActivityCue = PageActivity & {
  label?: string
  showGhostCursor?: boolean
  showHighlights?: boolean
  showActionCaptions?: boolean
}

const labels = {
  click: ['正在点击', 'Clicking'], dblclick: ['正在双击', 'Double-clicking'], rightClick: ['正在右键点击', 'Right-clicking'],
  tap: ['正在点按', 'Tapping'], hover: ['正在悬停', 'Hovering'], drag: ['正在拖动', 'Dragging'], swipe: ['正在滑动', 'Swiping'],
  fill: ['正在填写表单', 'Filling a field'], type: ['正在输入', 'Typing'], check: ['正在勾选', 'Checking'],
  uncheck: ['正在取消勾选', 'Unchecking'], select: ['正在选择', 'Selecting'], key: ['正在按键', 'Using keyboard'],
  scroll: ['正在滚动', 'Scrolling'], navigate: ['正在打开页面', 'Opening page'], read: ['正在读取页面', 'Reading page'],
  wait: ['正在等待', 'Waiting'], verify: ['正在核对页面', 'Verifying page'],
} satisfies Record<PageActivity['action'], [string, string]>

const directions = {
  left: ['向左滚动', 'Scrolling left'], right: ['向右滚动', 'Scrolling right'],
  up: ['向上滚动', 'Scrolling up'], down: ['向下滚动', 'Scrolling down'],
}

function actionName(cue: ActivityCue): PageActivity['action'] | undefined {
  if (Object.hasOwn(labels, cue.action)) return cue.action
  // Older daemons sent e.g. "click #selector". Never put the locator in the UI.
  const verb = typeof cue.label === 'string' ? cue.label.split(' ', 1)[0] : undefined
  if (verb === 'click' || verb === 'fill' || verb === 'hover') return verb
}

// Derive a short caption locally. Do not inspect editable contents, ARIA values,
// hrefs or cross-origin frames. Unnamed controls still get the action verb.
function buttonName(point: Point): string {
  let hit = document.elementFromPoint(point.x, point.y)
  while (hit?.shadowRoot) {
    const child = hit.shadowRoot.elementFromPoint(point.x, point.y)
    if (!child || child === hit) break
    hit = child
  }
  if (!hit || hit.closest('input,textarea,select,[contenteditable],[role="textbox"]')) return ''
  const button = hit.closest<HTMLElement>('button,a[href],[role="button"],[role="tab"],[role="menuitem"]')
  if (!button || button.isContentEditable || button.querySelector('input,textarea,select,[contenteditable]')) return ''
  const name = button.innerText?.trim().replace(/\s+/g, ' ') ?? ''
  if (name.length > 32 || /@|:\/\/|\d{5}|[\u202a-\u202e\u2066-\u2069]/i.test(name)) return ''
  return name
}

function within(value: number, max: number): number {
  return Math.max(8, Math.min(value, max - 8))
}

/** Keep the caption beside the pointer, outside the target and the takeover controls. */
export function captionPosition(point: Point, box: BoundingBox | undefined, size: { width: number; height: number },
  viewport: { width: number; height: number }, controls: Pick<DOMRect, 'top' | 'left' | 'right' | 'bottom'>,
  clear?: (left: number, top: number) => boolean) {
  const { x, y } = point
  const { width, height } = size
  const left = within(x + 16 + width <= viewport.width - 8 ? x + 16 : x - width - 12, viewport.width - width)
  const nearBar = left < controls.right && left + width > controls.left
  const bottom = nearBar && controls.top > viewport.height / 2 ? controls.top : viewport.height
  const topLimit = nearBar && controls.top <= viewport.height / 2 ? controls.bottom : 0
  if (clear && box && box.width <= 206) {
    const beside = Math.max(box.x + box.width + 11, x + 21)
    const top = Math.round(y - height / 2)
    if (beside + width <= viewport.width - 8 && top >= topLimit + 8 && top + height <= bottom - 8 && clear(beside, top)) {
      return { left: beside, top }
    }
  }
  const below = Math.max(y + 20, box ? box.y + box.height + 7 : 0)
  const above = Math.min(y - 12, box ? box.y - 7 : y) - height
  const fitsAbove = above >= topLimit + 8
  const fitsBelow = below + height <= bottom - 8
  const useBelow = fitsBelow && (!fitsAbove || !clear || clear(left, below) || !clear(left, above))
  const top = useBelow ? below : fitsAbove ? above : y + 20
  return { left, top: Math.max(topLimit + 8, within(top, bottom - height)) }
}

export function mountActivity(root: ParentNode, stack: HTMLElement, setActivity: (label: string) => boolean) {
  const layer = document.createElement('div')
  layer.className = 'bp-activity'
  // Assistive technology gets one live announcement from the control bar.
  layer.setAttribute('aria-hidden', 'true')
  const outline = document.createElement('div')
  outline.className = 'dp-highlight'
  const cursor = document.createElement('div')
  cursor.className = 'dp-cursor'
  cursor.innerHTML = '<svg viewBox="0 0 24 24"><path d="M3.5 3.5 20 11.1l-7 2L10 20Z" fill="var(--bp-ink)" stroke="var(--bp-paper)" stroke-width="1.5" stroke-linejoin="round"/></svg>'
  const caption = document.createElement('div')
  caption.className = 'bp-caption'
  const text = document.createElement('span')
  caption.append(text)
  layer.append(outline, cursor, caption)
  root.append(layer)
  let timeout: ReturnType<typeof setTimeout> | undefined
  let pointerTimeout: ReturnType<typeof setTimeout> | undefined
  let following = false
  let pressed = false
  let currentWait: string | undefined
  let pointerHint: ReturnType<typeof setTimeout> | undefined

  // Keep the controls reachable without covering an action near the bottom.
  // Never move them out from under a user who is already interacting with them.
  function avoidTarget(point: Point, box?: BoundingBox): void {
    if (stack.matches(':focus-within, :hover, :active')) return
    const bar = stack.getBoundingClientRect()
    const area = box && box.height < window.innerHeight / 2 ? box : { ...point, width: 1, height: 1 }
    if (area.x + area.width < bar.left || area.x > bar.right ||
        area.y + area.height < bar.top - 8 || area.y > bar.bottom + 8) return
    if (window.innerHeight > 2 * bar.height + 48) stack.classList.toggle('dock-top')
  }

  function restorePosition(): void {
    if (!caption.classList.contains('visible') && !stack.matches(':focus-within, :hover, :active')) {
      stack.classList.remove('dock-top')
    }
  }
  stack.addEventListener('pointerleave', restorePosition)
  stack.addEventListener('focusout', () => queueMicrotask(restorePosition))

  function position(point: Point, box?: BoundingBox): void {
    const size = caption.getBoundingClientRect()
    // Sample the whole width, not just the near edge: the far end may cover a
    // neighbouring control, count or column heading in a compact toolbar.
    const clear = (left: number, top: number) => {
      const y = top + size.height / 2
      const hit = document.elementFromPoint(left + 3, y)
      return !!hit && !hit.closest('button,a,input,textarea,select,label,th,td,b,span,[role],[contenteditable],[tabindex],[aria-live]') &&
        hit === document.elementFromPoint(left + size.width / 2, y) && hit === document.elementFromPoint(left + size.width - 3, y)
    }
    const pos = captionPosition(point, box, size,
      { width: document.documentElement.clientWidth, height: window.innerHeight }, stack.getBoundingClientRect(), box ? clear : undefined)
    caption.style.left = pos.left + 'px'
    caption.style.top = pos.top + 'px'
  }

  function hidePointer(): void {
    clearTimeout(pointerTimeout)
    cursor.classList.remove('visible', 'clicking')
    layer.querySelectorAll('.dp-ripple').forEach(el => el.remove())
    pressed = false
  }

  function clearTarget(): void {
    clearTimeout(pointerHint)
    window.removeEventListener('resize', clearTarget)
    window.removeEventListener('scroll', clearTarget, true)
    following = false
    outline.classList.remove('visible')
    caption.classList.remove('visible')
    restorePosition()
    hidePointer()
  }

  function reset(): void {
    clearTimeout(timeout)
    currentWait = undefined
    clearTarget()
  }

  function endActivity(): void {
    clearTimeout(timeout)
    currentWait = undefined
    setActivity('')
  }

  function move(x: number, y: number, clicking = false): void {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return
    cursor.style.left = x + 'px'
    cursor.style.top = y + 'px'
    cursor.classList.add('visible')
    cursor.classList.toggle('clicking', clicking)
    if (following) position({ x, y })
    // Mouse moves during a drag also have the button down. Draw one press ring.
    if (clicking && !pressed) {
      const ring = document.createElement('div')
      ring.className = 'dp-ripple'
      ring.style.left = x + 'px'
      ring.style.top = y + 'px'
      layer.append(ring)
      setTimeout(() => ring.remove(), 500)
    }
    pressed = clicking
    clearTimeout(pointerTimeout)
    pointerTimeout = setTimeout(hidePointer, 2200)
  }

  function show(cue: ActivityCue, english: boolean): void {
    const action = actionName(cue)
    if (!action) return
    if (cue.finished) {
      if (currentWait && cue.waitId === currentWait) endActivity()
      return
    }
    const { box, direction } = cue
    const point = cue.point ?? (box && { x: box.x + box.width / 2, y: box.y + box.height / 2 })
    const copy = action === 'scroll' && direction && Object.hasOwn(directions, direction) ? directions[direction] : labels[action]
    const status = copy[english ? 1 : 0]
    if (!setActivity(status)) return
    clearTimeout(timeout)
    currentWait = cue.waitId
    // A lost bridge must not leave a permanent "Waiting" status.
    timeout = setTimeout(endActivity, currentWait ? 90_000 : 1700)
    // A read immediately after a click should not erase the target before the
    // user sees it. Moving the viewport, however, invalidates the old geometry.
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) {
      if (action !== 'read' && action !== 'wait' && action !== 'verify') clearTarget()
      return
    }
    clearTimeout(pointerHint)
    pointerHint = setTimeout(clearTarget, 1600)
    window.addEventListener('resize', clearTarget, { passive: true })
    window.addEventListener('scroll', clearTarget, { capture: true, passive: true })
    following = cue.showActionCaptions !== false && (action === 'drag' || action === 'swipe')
    outline.classList.toggle('visible', !!box && cue.showHighlights !== false)
    if (box && cue.showHighlights !== false) {
      outline.style.left = box.x - 2 + 'px'
      outline.style.top = box.y - 2 + 'px'
      outline.style.width = box.width + 4 + 'px'
      outline.style.height = box.height + 4 + 'px'
    }
    avoidTarget(point, box)
    if (cue.showActionCaptions !== false) {
      const name = ['click', 'dblclick', 'rightClick', 'tap', 'hover'].includes(action) ? buttonName(point) : ''
      const verb = status.replace(/^正在/, '')
      text.textContent = name ? (english ? verb + ' “' + name + '”' : verb + '「' + name + '」') : verb
    } else {
      caption.classList.remove('visible')
      text.textContent = ''
    }
    if (cue.showGhostCursor !== false) move(point.x, point.y)
    else hidePointer()
    if (cue.showActionCaptions === false) return
    if (!following || cue.showGhostCursor === false) position(point, box)
    caption.classList.add('visible')
  }

  return { show, move, reset }
}
