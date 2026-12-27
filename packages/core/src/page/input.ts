import type { TabCDPSession } from '../cdp-client.js'
import { assertNoPendingUserInput } from '../user-input.js'
import { sleep } from '../wait.js'
import type { KeyModifier, MouseButton } from './types.js'

interface KeyDef {
  key: string
  code: string
  keyCode: number
  text?: string
  unmodifiedText?: string
  shifted?: boolean
}

const SPECIAL_KEYS: Record<string, KeyDef> = {
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ' ': { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  Plus: { key: '+', code: 'Equal', keyCode: 187, text: '+', unmodifiedText: '=', shifted: true },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  Home: { key: 'Home', code: 'Home', keyCode: 36 },
  End: { key: 'End', code: 'End', keyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  Insert: { key: 'Insert', code: 'Insert', keyCode: 45 },
  Control: { key: 'Control', code: 'ControlLeft', keyCode: 17 },
  Shift: { key: 'Shift', code: 'ShiftLeft', keyCode: 16 },
  Alt: { key: 'Alt', code: 'AltLeft', keyCode: 18 },
  Meta: { key: 'Meta', code: 'MetaLeft', keyCode: 91 },
}

for (let i = 1; i <= 12; i++) {
  SPECIAL_KEYS[`F${i}`] = { key: `F${i}`, code: `F${i}`, keyCode: 111 + i }
}

const US_PUNCTUATION_KEYS: Record<string, KeyDef> = {
  '/': { key: '/', code: 'Slash', keyCode: 191, text: '/', unmodifiedText: '/' },
  '?': { key: '?', code: 'Slash', keyCode: 191, text: '?', unmodifiedText: '/', shifted: true },
  '.': { key: '.', code: 'Period', keyCode: 190, text: '.', unmodifiedText: '.' },
  '>': { key: '>', code: 'Period', keyCode: 190, text: '>', unmodifiedText: '.', shifted: true },
  ',': { key: ',', code: 'Comma', keyCode: 188, text: ',', unmodifiedText: ',' },
  '<': { key: '<', code: 'Comma', keyCode: 188, text: '<', unmodifiedText: ',', shifted: true },
  ';': { key: ';', code: 'Semicolon', keyCode: 186, text: ';', unmodifiedText: ';' },
  ':': { key: ':', code: 'Semicolon', keyCode: 186, text: ':', unmodifiedText: ';', shifted: true },
  "'": { key: "'", code: 'Quote', keyCode: 222, text: "'", unmodifiedText: "'" },
  '"': { key: '"', code: 'Quote', keyCode: 222, text: '"', unmodifiedText: "'", shifted: true },
  '[': { key: '[', code: 'BracketLeft', keyCode: 219, text: '[', unmodifiedText: '[' },
  '{': { key: '{', code: 'BracketLeft', keyCode: 219, text: '{', unmodifiedText: '[', shifted: true },
  ']': { key: ']', code: 'BracketRight', keyCode: 221, text: ']', unmodifiedText: ']' },
  '}': { key: '}', code: 'BracketRight', keyCode: 221, text: '}', unmodifiedText: ']', shifted: true },
  '\\': { key: '\\', code: 'Backslash', keyCode: 220, text: '\\', unmodifiedText: '\\' },
  '|': { key: '|', code: 'Backslash', keyCode: 220, text: '|', unmodifiedText: '\\', shifted: true },
  '-': { key: '-', code: 'Minus', keyCode: 189, text: '-', unmodifiedText: '-' },
  _: { key: '_', code: 'Minus', keyCode: 189, text: '_', unmodifiedText: '-', shifted: true },
  '=': { key: '=', code: 'Equal', keyCode: 187, text: '=', unmodifiedText: '=' },
  '+': { key: '+', code: 'Equal', keyCode: 187, text: '+', unmodifiedText: '=', shifted: true },
  '`': { key: '`', code: 'Backquote', keyCode: 192, text: '`', unmodifiedText: '`' },
  '~': { key: '~', code: 'Backquote', keyCode: 192, text: '~', unmodifiedText: '`', shifted: true },
  '!': { key: '!', code: 'Digit1', keyCode: 49, text: '!', unmodifiedText: '1', shifted: true },
  '@': { key: '@', code: 'Digit2', keyCode: 50, text: '@', unmodifiedText: '2', shifted: true },
  '#': { key: '#', code: 'Digit3', keyCode: 51, text: '#', unmodifiedText: '3', shifted: true },
  $: { key: '$', code: 'Digit4', keyCode: 52, text: '$', unmodifiedText: '4', shifted: true },
  '%': { key: '%', code: 'Digit5', keyCode: 53, text: '%', unmodifiedText: '5', shifted: true },
  '^': { key: '^', code: 'Digit6', keyCode: 54, text: '^', unmodifiedText: '6', shifted: true },
  '&': { key: '&', code: 'Digit7', keyCode: 55, text: '&', unmodifiedText: '7', shifted: true },
  '*': { key: '*', code: 'Digit8', keyCode: 56, text: '*', unmodifiedText: '8', shifted: true },
  '(': { key: '(', code: 'Digit9', keyCode: 57, text: '(', unmodifiedText: '9', shifted: true },
  ')': { key: ')', code: 'Digit0', keyCode: 48, text: ')', unmodifiedText: '0', shifted: true },
}

const SHIFTED_VARIANT: Record<string, string> = {
  '/': '?',
  '.': '>',
  ',': '<',
  ';': ':',
  "'": '"',
  '[': '{',
  ']': '}',
  '\\': '|',
  '-': '_',
  '=': '+',
  '`': '~',
  '1': '!',
  '2': '@',
  '3': '#',
  '4': '$',
  '5': '%',
  '6': '^',
  '7': '&',
  '8': '*',
  '9': '(',
  '0': ')',
}

export function modifierBitmask(modifiers?: KeyModifier[]): number {
  if (!modifiers?.length) return 0
  let mask = 0
  for (const m of modifiers) {
    if (m === 'Alt') mask |= 1
    else if (m === 'Control') mask |= 2
    else if (m === 'Meta') mask |= 4
    else if (m === 'Shift') mask |= 8
  }
  return mask
}

export function buttonBitmask(button: MouseButton): number {
  if (button === 'right') return 2
  if (button === 'middle') return 4
  return 1
}

function resolveEditingCommands(key: string, mods: KeyModifier[]): string[] {
  const hasAccel = mods.includes('Meta') || mods.includes('Control')
  const hasShift = mods.includes('Shift')
  const lower = key.toLowerCase()
  if (hasAccel && !mods.includes('Alt')) {
    if (lower === 'a' && !hasShift) return ['selectAll']
    if (lower === 'c' && !hasShift) return ['copy']
    if (lower === 'x' && !hasShift) return ['cut']
    if (lower === 'v' && !hasShift) return ['paste']
    if (lower === 'v' && hasShift) return ['pasteAndMatchStyle']
    if (lower === 'z' && !hasShift) return ['undo']
    if ((lower === 'z' && hasShift) || (lower === 'y' && !hasShift)) return ['redo']
  }
  if (!hasAccel && !mods.includes('Alt')) {
    if (key === 'Backspace') return ['deleteBackward']
    if (key === 'Delete') return ['deleteForward']
  }
  return []
}

function resolveKeyDef(keyName: string, withShift = false): KeyDef {
  if (SPECIAL_KEYS[keyName]) return SPECIAL_KEYS[keyName]
  const effectiveChar =
    withShift && keyName.length === 1
      ? /^[a-z]$/.test(keyName)
        ? keyName.toUpperCase()
        : (SHIFTED_VARIANT[keyName] ?? keyName)
      : keyName
  if (US_PUNCTUATION_KEYS[effectiveChar]) {
    return US_PUNCTUATION_KEYS[effectiveChar]
  }
  if (effectiveChar.length === 1) {
    const ch = effectiveChar
    const upper = ch.toUpperCase()
    const code = /[A-Z]/.test(upper)
      ? `Key${upper}`
      : /[0-9]/.test(ch)
        ? `Digit${ch}`
        : ch
    return {
      key: ch,
      code,
      keyCode: upper.charCodeAt(0),
      text: ch,
      unmodifiedText: /[A-Z]/.test(ch) ? ch.toLowerCase() : ch,
      shifted: /[A-Z]/.test(ch),
    }
  }
  return { key: keyName, code: keyName, keyCode: 0 }
}

const MODIFIER_ALIASES: Record<string, KeyModifier> = {
  cmd: 'Meta',
  meta: 'Meta',
  command: 'Meta',
  ctrl: 'Control',
  control: 'Control',
  alt: 'Alt',
  option: 'Alt',
  shift: 'Shift',
}

function parseKeyCombo(combo: string, extraModifiers?: KeyModifier[]): { mods: KeyModifier[]; keyPart: string } {
  const mods: KeyModifier[] = [...(extraModifiers ?? [])]
  let rest = combo.trim()
  if (!rest) return { mods, keyPart: '' }
  // Peel known modifier prefixes so literal '+' (e.g. "+", "Cmd++", "Control+Shift++") is preserved cleanly
  while (rest.includes('+')) {
    const idx = rest.indexOf('+')
    const prefix = rest.slice(0, idx).trim().toLowerCase()
    const mapped = MODIFIER_ALIASES[prefix]
    if (!mapped) break
    if (!mods.includes(mapped)) mods.push(mapped)
    rest = rest.slice(idx + 1).trim()
    if (!rest) break
  }
  return { mods, keyPart: rest || '+' }
}

/**
 * Low-level browser-trusted CDP mouse & keyboard driver tracking held button
 * and modifier bitmasks across multi-step gestures, strokes, and editor shortcuts.
 */
export class PageInputDriver {
  private readonly session: TabCDPSession
  lastMousePos = { x: 0, y: 0 }
  private pressedButtonsMask = 0
  private activeModifiersMask = 0
  private touchEnabled = false

  constructor(session: TabCDPSession) {
    this.session = session
  }

  private get tabId(): number {
    return this.session.tabId
  }

  async mouseMove(x: number, y: number, options: { steps?: number } = {}): Promise<void> {
    const steps = Math.max(1, options.steps ?? 1)
    const startX = this.lastMousePos.x
    const startY = this.lastMousePos.y
    const heldButton: MouseButton | 'none' =
      this.pressedButtonsMask & 1
        ? 'left'
        : this.pressedButtonsMask & 2
          ? 'right'
          : this.pressedButtonsMask & 4
            ? 'middle'
            : 'none'
    for (let i = 1; i <= steps; i++) {
      const t = i / steps
      const eased = steps > 1 ? 1 - Math.pow(1 - t, 2) : 1
      const cx = startX + (x - startX) * eased
      const cy = startY + (y - startY) * eased
      await this.session.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: cx,
        y: cy,
        button: heldButton,
        buttons: this.pressedButtonsMask,
        modifiers: this.activeModifiersMask,
      })
      if (steps > 1) {
        void this.session.transport.moveGhostCursor?.(this.tabId, cx, cy, this.pressedButtonsMask > 0).catch(() => {})
        await sleep(6)
      }
    }
    this.lastMousePos = { x, y }
    if (steps === 1) {
      void this.session.transport.moveGhostCursor?.(this.tabId, x, y, this.pressedButtonsMask > 0).catch(() => {})
    }
  }

  async mouseDown(
    x: number,
    y: number,
    opts: { button?: MouseButton; clickCount?: number; modifiers?: number } = {},
  ): Promise<void> {
    const button = opts.button ?? 'left'
    assertNoPendingUserInput(this.session.transport, this.tabId)
    // The release of a pipelined click can be sent before this promise settles.
    // Roll back only the button acquired by this press, never the whole mask.
    const added = buttonBitmask(button) & ~this.pressedButtonsMask
    this.pressedButtonsMask |= added
    try {
      await this.session.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x,
        y,
        button,
        buttons: this.pressedButtonsMask,
        clickCount: opts.clickCount ?? 1,
        modifiers: (opts.modifiers ?? 0) | this.activeModifiersMask,
      })
    } catch (error) {
      this.pressedButtonsMask &= ~added
      throw error
    }
    this.lastMousePos = { x, y }
    void this.session.transport.moveGhostCursor?.(this.tabId, x, y, true).catch(() => {})
  }

  async mouseUp(
    x: number,
    y: number,
    opts: { button?: MouseButton; clickCount?: number; modifiers?: number } = {},
  ): Promise<void> {
    const button = opts.button ?? 'left'
    assertNoPendingUserInput(this.session.transport, this.tabId)
    this.pressedButtonsMask &= ~buttonBitmask(button)
    await this.session.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button,
      buttons: this.pressedButtonsMask,
      clickCount: opts.clickCount ?? 1,
      modifiers: (opts.modifiers ?? 0) | this.activeModifiersMask,
    })
    this.lastMousePos = { x, y }
    void this.session.transport.moveGhostCursor?.(this.tabId, x, y, false).catch(() => {})
  }

  async mouseClick(
    x: number,
    y: number,
    opts: { button?: MouseButton; clickCount?: number; modifiers?: number } = {},
  ): Promise<void> {
    const button = opts.button ?? 'left'
    const clicks = opts.clickCount ?? 1
    await this.mouseMove(x, y, { steps: 1 })
    for (let c = 1; c <= clicks; c++) {
      // Pipeline mousePressed + mouseReleased back-to-back over ordered CDP FIFO so fast DOM
      // re-render timers (React/Vue remounts) cannot split mousedown and mouseup across detached nodes.
      const [downRes, upRes] = await Promise.allSettled([
        this.mouseDown(x, y, { button, clickCount: c, modifiers: opts.modifiers }),
        this.mouseUp(x, y, { button, clickCount: c, modifiers: opts.modifiers }),
      ])
      if (downRes.status === 'rejected') throw downRes.reason
      if (upRes.status === 'rejected') {
        const msg = upRes.reason instanceof Error ? upRes.reason.message : String(upRes.reason)
        // Clicking a self-closing OAuth/consent button (window.close() inside click) can detach the
        // target before Chromium returns the mouseReleased ack, especially on Windows.
        if (!/aborted: target (?:detached|closed)|Target closed|Session closed/i.test(msg)) {
          throw upRes.reason
        }
      }
    }
  }

  async wheel(deltaX: number, deltaY: number, pos?: { x: number; y: number }): Promise<void> {
    const x = pos?.x ?? this.lastMousePos.x ?? 400
    const y = pos?.y ?? this.lastMousePos.y ?? 300
    await this.session.send('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x,
      y,
      deltaX,
      deltaY,
    })
  }

  async mouseStroke(
    points: Array<{ x: number; y: number }>,
    options: { button?: MouseButton; stepsPerSegment?: number; delayMs?: number } = {},
  ): Promise<void> {
    if (points.length < 2) {
      throw new Error('mouseStroke requires at least 2 points')
    }
    const button = options.button ?? 'left'
    const steps = Math.max(1, options.stepsPerSegment ?? 6)
    const start = points[0]
    await this.mouseMove(start.x, start.y)
    await this.mouseDown(start.x, start.y, { button })
    try {
      for (let i = 1; i < points.length; i++) {
        await this.mouseMove(points[i].x, points[i].y, { steps })
        if (options.delayMs) await sleep(options.delayMs)
      }
    } catch (error) {
      // Cancel a native drag and release outside the document, never at the requested drop target.
      await this.session.send('Input.cancelDragging').catch(() => {})
      await this.mouseUp(-1, -1, { button }).catch(() => {})
      throw error
    }
    const end = points[points.length - 1]
    await this.mouseUp(end.x, end.y, { button })
  }

  async pressKey(
    combo: string,
    options: { modifiers?: KeyModifier[]; action?: 'press' | 'down' | 'up'; repeat?: number } = {},
  ): Promise<void> {
    assertNoPendingUserInput(this.session.transport, this.tabId)
    const action = options.action ?? 'press'
    const repeat = Math.max(1, Math.min(50, options.repeat ?? 1))

    if (action === 'down') {
      const def = resolveKeyDef(combo.trim())
      const keyMod =
        def.key === 'Alt' || def.key === 'Control' || def.key === 'Meta' || def.key === 'Shift'
          ? modifierBitmask([def.key])
          : 0
      const added = keyMod & ~this.activeModifiersMask
      this.activeModifiersMask |= added
      const mask = modifierBitmask(options.modifiers) | this.activeModifiersMask
      try {
        await this.keyDown(def.key, mask)
      } catch (error) {
        this.activeModifiersMask &= ~added
        throw error
      }
      return
    }
    if (action === 'up') {
      const def = resolveKeyDef(combo.trim())
      const keyMod =
        def.key === 'Alt' || def.key === 'Control' || def.key === 'Meta' || def.key === 'Shift'
          ? modifierBitmask([def.key])
          : 0
      this.activeModifiersMask &= ~keyMod
      const mask = modifierBitmask(options.modifiers) | this.activeModifiersMask
      await this.keyUp(def.key, mask)
      return
    }

    const { mods, keyPart } = parseKeyCombo(combo, options.modifiers)
    for (const mod of ['Alt', 'Control', 'Meta', 'Shift'] as const) {
      if ((this.activeModifiersMask & modifierBitmask([mod])) && !mods.includes(mod)) mods.push(mod)
    }
    const def = resolveKeyDef(keyPart, mods.includes('Shift'))
    const effectiveMods: KeyModifier[] =
      def.shifted && !mods.includes('Shift') ? [...mods, 'Shift'] : mods
    const mask = modifierBitmask(effectiveMods)
    const commands = resolveEditingCommands(def.key, effectiveMods)
    const hasAccel = effectiveMods.includes('Meta') || effectiveMods.includes('Control')

    // Only unwind modifiers acquired by this shortcut. A failed release
    // should neither mask the first error nor leave the remaining keys held.
    const acquired: KeyModifier[] = []
    let failure: { error: unknown } | undefined
    try {
      for (const m of new Set(effectiveMods)) {
        if (this.activeModifiersMask & modifierBitmask([m])) continue
        await this.keyDown(m, this.activeModifiersMask | modifierBitmask([...acquired, m]))
        acquired.push(m)
      }
      for (let r = 0; r < repeat; r++) {
        await this.session.send('Input.dispatchKeyEvent', {
          type: def.text && !hasAccel ? 'keyDown' : 'rawKeyDown',
          key: def.key,
          code: def.code,
          windowsVirtualKeyCode: def.keyCode,
          text: hasAccel ? undefined : def.text,
          unmodifiedText: def.unmodifiedText ?? def.text,
          modifiers: mask,
          ...(commands.length ? { commands } : {}),
        })
        await this.session.send('Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: def.key,
          code: def.code,
          windowsVirtualKeyCode: def.keyCode,
          modifiers: mask,
        })
      }
    } catch (error) {
      failure = { error }
    }
    while (acquired.length) {
      const m = acquired.pop()!
      try {
        await this.keyUp(m, this.activeModifiersMask | modifierBitmask(acquired))
      } catch (error) {
        failure ??= { error }
      }
    }
    if (failure) throw failure.error
  }

  async keyDown(keyName: string, modifiers = 0): Promise<void> {
    const def = resolveKeyDef(keyName)
    await this.session.send('Input.dispatchKeyEvent', {
      type: def.text ? 'keyDown' : 'rawKeyDown',
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.keyCode,
      text: def.text,
      modifiers,
    })
  }

  async keyUp(keyName: string, modifiers = 0): Promise<void> {
    const def = resolveKeyDef(keyName)
    await this.session.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: def.key,
      code: def.code,
      windowsVirtualKeyCode: def.keyCode,
      modifiers,
    })
  }

  private async ensureTouchEnabled(): Promise<void> {
    if (this.touchEnabled) return
    await this.session.send('Emulation.setTouchEmulationEnabled', { enabled: true }).catch(() => {})
    this.touchEnabled = true
  }

  async touchTap(x: number, y: number): Promise<void> {
    await this.ensureTouchEnabled()
    const pt = { x: Math.round(x), y: Math.round(y), radiusX: 4, radiusY: 4, force: 1, id: 1 }
    await this.session.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [pt],
      modifiers: this.activeModifiersMask,
    })
    await sleep(30)
    await this.session.send('Input.dispatchTouchEvent', {
      type: 'touchEnd',
      touchPoints: [],
      modifiers: this.activeModifiersMask,
    })
    this.lastMousePos = { x, y }
    void this.session.transport.moveGhostCursor?.(this.tabId, x, y, true).catch(() => {})
  }

  async touchSwipe(
    from: { x: number; y: number },
    to: { x: number; y: number },
    options: { steps?: number; durationMs?: number } = {},
  ): Promise<void> {
    await this.ensureTouchEnabled()
    const steps = Math.max(2, Math.min(40, options.steps ?? 10))
    const stepDelay = Math.max(8, Math.round((options.durationMs ?? 240) / steps))

    await this.session.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: Math.round(from.x), y: Math.round(from.y), radiusX: 4, radiusY: 4, force: 1, id: 1 }],
      modifiers: this.activeModifiersMask,
    })
    try {
      for (let i = 1; i <= steps; i++) {
        const t = i / steps
        const eased = 1 - Math.pow(1 - t, 2)
        const cx = from.x + (to.x - from.x) * eased
        const cy = from.y + (to.y - from.y) * eased
        await sleep(stepDelay)
        await this.session.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ x: Math.round(cx), y: Math.round(cy), radiusX: 4, radiusY: 4, force: 1, id: 1 }],
          modifiers: this.activeModifiersMask,
        })
      }
    } catch (error) {
      await this.session.send('Input.dispatchTouchEvent', {
        type: 'touchCancel', touchPoints: [], modifiers: this.activeModifiersMask,
      }).catch(() => {})
      throw error
    }
    await this.session.send('Input.dispatchTouchEvent', {
      type: 'touchEnd',
      touchPoints: [],
      modifiers: this.activeModifiersMask,
    })
    this.lastMousePos = { x: to.x, y: to.y }
  }
}
