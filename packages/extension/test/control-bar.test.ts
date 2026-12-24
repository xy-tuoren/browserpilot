import { Window } from 'happy-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mountControlBar } from '../src/content/control-bar.js'

type Reply = { ok: boolean; paused?: boolean; attached?: boolean } | null

describe('in-page control feedback', () => {
  let window: Window
  let update: ReturnType<typeof mountControlBar>['update']
  const send = vi.fn<() => Promise<Reply>>()
  const el = (selector: string) => document.querySelector<HTMLElement>(selector)!
  const status = () => el('.bp-pill-status').textContent
  const notice = () => el('.bp-notice').hidden ? '' : el('.bp-notice').textContent

  beforeEach(() => {
    window = new Window()
    vi.stubGlobal('document', window.document)
    vi.useFakeTimers()
    send.mockReset()
    document.body.innerHTML = '<div class="bp-border"></div><div class="bp-stack"></div>'
    update = mountControlBar(el('.bp-stack'), el('.bp-border'), send).update
    update({ active: true }, '受控中', false)
  })

  afterEach(async () => {
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    await window.happyDOM.close()
  })

  it('keeps the requested action visible during progress updates and only accepts one click', async () => {
    let resolve!: (reply: Reply) => void
    send.mockReturnValueOnce(new Promise(done => { resolve = done }))
    el('.pause').click()
    expect(status()).toBe('正在暂停…')
    expect(el('.pause').ariaBusy).toBe('true')
    el('.pause').click()
    el('.stop').click()
    update({ active: true, paused: false }, '正在点击', false)
    expect(status()).toBe('正在暂停…')
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith({ type: 'browserpilot:toggle-pause', paused: true })
    resolve({ ok: true, paused: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(status()).toBe('已全部暂停')
    expect(el('.pause').textContent).toBe('全部恢复')
    expect(el('.pause').ariaBusy).toBe('false')

    send.mockResolvedValueOnce({ ok: true, paused: false })
    el('.pause').click()
    expect(send).toHaveBeenLastCalledWith({ type: 'browserpilot:toggle-pause', paused: false })
    expect(status()).toBe('正在恢复…')
    await vi.advanceTimersByTimeAsync(0)
    expect(status()).toBe('已恢复控制')
    update({ active: true }, '已连接', false)
    await vi.advanceTimersByTimeAsync(2000)
    expect(status()).toBe('已连接')
  })

  it('accepts a detach broadcast before the reply and dismisses the receipt without showing the old bar', async () => {
    send.mockResolvedValueOnce(null)
    el('.stop').click()
    expect(status()).toBe('正在接管…')
    expect(send).toHaveBeenCalledWith({ type: 'browserpilot:stop-this-tab' })
    update({ active: false, attached: false }, '', false)
    await vi.advanceTimersByTimeAsync(0)
    expect(notice()).toBe('你已接管此页')
    expect(el('.bp-pill').hidden).toBe(true)
    expect(el('.bp-border').classList.contains('active')).toBe(false)
    await vi.advanceTimersByTimeAsync(5000)
    expect(notice()).toBe('')
    expect(el('.bp-pill').hidden).toBe(true)
  })

  it('shows an error, leaves the tab controlled and allows an explicit retry', async () => {
    send.mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce({ ok: true, attached: false })
    el('.stop').click()
    await vi.advanceTimersByTimeAsync(0)
    expect(notice()).toContain('接管失败')
    expect(el('.bp-notice').getAttribute('role')).toBe('alert')
    expect(el('.bp-pill').hidden).toBe(false)
    expect(el('.stop').ariaDisabled).toBe('false')
    el('.stop').click()
    await vi.advanceTimersByTimeAsync(0)
    expect(notice()).toBe('你已接管此页')
    expect(el('.bp-pill').hidden).toBe(true)
    update({ active: true }, '受控中', false)
    expect(notice()).toBe('')
    expect(el('.bp-pill').hidden).toBe(false)
  })

  it('times out without replaying or accepting a late reply for a different connection', async () => {
    let resolve!: (reply: Reply) => void
    send.mockReturnValueOnce(new Promise(done => { resolve = done }))
    update({ active: true }, 'Active', true)
    el('.stop').click()
    await vi.advanceTimersByTimeAsync(4100)
    expect(notice()).toContain('No confirmation')
    expect(send).toHaveBeenCalledTimes(1)
    expect(el('.stop').ariaDisabled).toBe('false')
    update({ active: false, attached: false }, '', true)
    update({ active: true }, 'Connected', true)
    resolve({ ok: true, attached: false })
    await vi.advanceTimersByTimeAsync(0)
    expect(el('.bp-pill').hidden).toBe(false)
    expect(status()).toBe('Connected')
    expect(notice()).toBe('')
  })

  it('reports a disconnected extension, without pretending that a pause succeeded', async () => {
    send.mockResolvedValueOnce(null)
    el('.pause').click()
    await vi.advanceTimersByTimeAsync(0)
    expect(notice()).toContain('刷新页面')
    expect(el('.pause').textContent).toBe('全部暂停')
    expect(status()).toBe('受控中')
  })

  it('does not misreport a handoff or a hidden overlay as a successful takeover', async () => {
    send.mockResolvedValueOnce({ ok: true, attached: false })
    el('.stop').click()
    update({ active: true, mode: 'handoff', attached: true }, '', false)
    await vi.advanceTimersByTimeAsync(0)
    expect(el('.bp-pill').hidden).toBe(true)
    expect(notice()).toBe('')
  })

  it('marks the control pill as idle until an active action runs', () => {
    const bar = mountControlBar(el('.bp-stack'), el('.bp-border'), send)
    bar.update({ active: true }, 'AI 控制中', false)
    expect(document.querySelectorAll('.bp-pill')[1].classList.contains('idle')).toBe(true)
    bar.setActivity('正在点击')
    expect(document.querySelectorAll('.bp-pill')[1].classList.contains('idle')).toBe(false)
    expect(document.querySelectorAll('.bp-pill')[1].classList.contains('working')).toBe(true)
    bar.setActivity('')
    expect(document.querySelectorAll('.bp-pill')[1].classList.contains('idle')).toBe(true)
  })
})
