import { Window } from 'happy-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { captionPosition, mountActivity } from '../src/content/activity.js'
import { mountControlBar } from '../src/content/control-bar.js'

describe('in-page activity', () => {
  let window: Window
  let root: ShadowRoot
  let bar: ReturnType<typeof mountControlBar>
  let activity: ReturnType<typeof mountActivity>
  const el = (selector: string) => root.querySelector<HTMLElement>(selector)!
  const status = () => el('.bp-pill-status').textContent
  const point = { x: 90, y: 120 }
  const box = { x: 60, y: 100, width: 60, height: 40 }

  beforeEach(() => {
    window = new Window()
    vi.stubGlobal('window', window)
    vi.stubGlobal('document', window.document)
    vi.useFakeTimers()
    const host = document.createElement('div')
    document.body.append(host)
    root = host.attachShadow({ mode: 'closed' })
    root.innerHTML = '<div class="bp-border"></div><div class="bp-stack"></div>'
    bar = mountControlBar(el('.bp-stack'), el('.bp-border'), async () => null, () => activity.reset())
    activity = mountActivity(root, el('.bp-stack'), bar.setActivity)
    bar.update({ active: true }, 'AI 控制中', false)
  })

  afterEach(async () => {
    activity.reset()
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    await window.happyDOM.close()
  })

  it('keeps the real click visible over a subsequent snapshot, then clears the target and the busy state', () => {
    const button = document.createElement('button')
    button.innerText = '待处理'
    document.elementFromPoint = () => button
    activity.show({ action: 'click', box, point, label: 'click #private-selector' }, false)
    expect(el('.bp-caption').textContent).toBe('点击「待处理」')
    expect(el('.bp-border').hasAttribute('data-working')).toBe(true)
    expect(status()).toBe('正在点击')
    vi.advanceTimersByTime(100)
    activity.show({ action: 'read' }, false)
    expect(status()).toBe('正在读取页面')
    expect(el('.bp-caption').classList.contains('visible')).toBe(true)
    expect(root.textContent).not.toContain('private-selector')
    vi.advanceTimersByTime(1800)
    expect(root.querySelector('.visible')).toBeNull()
    expect(el('.bp-border').hasAttribute('data-working')).toBe(false)
    expect(status()).toBe('AI 控制中')
  })

  it('does not read fields or show input data, and handles disabled cursor feedback', () => {
    const field = document.createElement('input')
    field.type = 'password'
    field.value = 'local-test-value'
    document.elementFromPoint = () => field
    activity.show({ action: 'fill', box, point, showGhostCursor: false, label: 'fill #sensitive' }, true)
    expect(el('.bp-caption').textContent).toBe('Filling a field')
    expect(el('.dp-cursor').classList.contains('visible')).toBe(false)
    expect(el('.dp-highlight').classList.contains('visible')).toBe(true)
    expect(root.textContent).not.toMatch(/sensitive|local-test-value/)
    window.dispatchEvent(new window.Event('resize'))
    expect(root.querySelector('.visible')).toBeNull()
  })

  it('keeps progress above action feedback and suspends all effects during pause and handoff', () => {
    bar.update({ active: true, status: 'Flow 2/3' }, '快捷流 2/3', false)
    activity.show({ action: 'drag', point }, false)
    for (let i = 0; i < 8; i++) activity.move(90 + i, 120, true)
    expect(root.querySelectorAll('.dp-ripple')).toHaveLength(1)
    expect(status()).toBe('快捷流 2/3')
    bar.update({ active: true, paused: true }, '', false)
    activity.show({ action: 'type', box, point }, false)
    expect(status()).toBe('已全部暂停')
    expect(root.querySelector('.visible, .dp-ripple')).toBeNull()
    bar.update({ active: true, mode: 'handoff' }, '', false)
    activity.show({ action: 'click', box, point }, false)
    expect(el('.bp-pill').hidden).toBe(true)
    expect(el('.bp-border').className).toBe('bp-border')
    expect(root.querySelector('.visible')).toBeNull()
  })

  it('matches waits to their own completion, never clearing a newer hint', () => {
    activity.show({ action: 'wait', waitId: 'one' }, true)
    vi.advanceTimersByTime(5000)
    expect(status()).toBe('Waiting')
    activity.show({ action: 'verify', waitId: 'two' }, true)
    activity.show({ action: 'wait', waitId: 'one', finished: true }, true)
    expect(status()).toBe('Verifying page')
    activity.show({ action: 'verify', waitId: 'two', finished: true }, true)
    expect(status()).toBe('AI 控制中')
    activity.show({ action: 'scroll', direction: 'left' }, false)
    expect(status()).toBe('向左滚动')
  })

  it('uses empty space on the same row but leaves a neighbouring control clear', () => {
    const size = { width: 114, height: 29 }
    const windowSize = { width: 600, height: 460 }
    const controls = { left: 100, right: 500, top: 383, bottom: 440 }
    const side = captionPosition(point, box, size, windowSize, controls, () => true)
    expect(side.left).toBeGreaterThan(box.x + box.width)
    expect(side.top + size.height).toBeLessThanOrEqual(box.y + box.height)
    expect(captionPosition(point, box, size, windowSize, controls, () => false).top).toBeGreaterThan(box.y + box.height)
    const above = captionPosition(point, box, size, windowSize, controls, (_, y) => y < box.y)
    expect(above.top + size.height).toBeLessThan(box.y)
  })

  it.each([[8, 8], [311, 8], [8, 410], [311, 410]])('keeps labels clear of edges and controls near (%s, %s)', (x, y) => {
    const size = { width: 170, height: 30 }
    const pos = captionPosition({ x, y }, undefined, size, { width: 320, height: 420 },
      { left: 12, right: 308, top: 350, bottom: 404 })
    expect(pos.left).toBeGreaterThanOrEqual(8)
    expect(pos.left + size.width).toBeLessThanOrEqual(312)
    expect(pos.top).toBeGreaterThanOrEqual(8)
    expect(pos.top + size.height).toBeLessThan(350)
  })
})
