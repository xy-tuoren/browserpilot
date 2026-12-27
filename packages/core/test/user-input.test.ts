import { describe, expect, it, vi } from 'vitest'
import { TabCDPSession } from '../src/cdp-client.js'
import type { CDPTransport } from '../src/transport.js'
import { PageInputDriver } from '../src/page/input.js'
import { withUserInput } from '../src/user-input.js'

function sessions() {
  const send = vi.fn(async (_tab: number, _method: string, _args?: Record<string, unknown>) => ({}))
  const transport = { send, onEvent: () => () => {} } as unknown as CDPTransport
  return { send, first: new TabCDPSession(transport, 1), other: new TabCDPSession(transport, 1), secondTab: new TabCDPSession(transport, 2) }
}

const prompt = (session: TabCDPSession) => withUserInput(session, undefined, async () => 'shown')

describe('sharing a tab with the person at the keyboard', () => {
  it.each([
    ['Input.dispatchKeyEvent', { type: 'rawKeyDown', code: 'ShiftLeft' }, { type: 'keyUp', code: 'ShiftLeft' }],
    ['Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left' }, { type: 'mouseReleased', button: 'left' }],
    ['Input.dispatchTouchEvent', { type: 'touchStart' }, { type: 'touchCancel' }],
  ] as const)('keeps a pending %s sequence intact across clients', async (method, press, release) => {
    const { send, first, other, secondTab } = sessions()
    await first.send(method, press)
    await expect(prompt(first)).rejects.toThrow(/input in progress/i)
    await expect(prompt(other)).rejects.toThrow(/input in progress/i)
    expect(await prompt(secondTab)).toBe('shown')
    let done!: () => void
    send.mockImplementationOnce(() => new Promise(resolve => { done = () => resolve({}) }))
    const releasing = first.send(method, release)
    await expect(prompt(other)).rejects.toThrow(/input in progress/i)
    done()
    await releasing
    expect(await prompt(other)).toBe('shown')
  })

  it('does not strand a tab on a failed key down or a disposed owner', async () => {
    const { send, first, other } = sessions()
    const press = () => first.send('Input.dispatchKeyEvent', { type: 'keyDown', code: 'KeyA' })
    send.mockRejectedValueOnce(new Error('Closed'))
    await expect(press()).rejects.toThrow('Closed')
    expect(await prompt(other)).toBe('shown')
    await press()
    first.dispose()
    expect(await prompt(other)).toBe('shown')
  })

  it('clears buttons and modifiers after a failed transport press', async () => {
    const { send, first, other } = sessions()
    const input = new PageInputDriver(first)
    send.mockRejectedValueOnce(new Error('Dispatch failed'))
    await expect(input.mouseDown(5, 5)).rejects.toThrow('Dispatch failed')
    send.mockRejectedValueOnce(new Error('Dispatch failed'))
    await expect(input.pressKey('Shift', { action: 'down' })).rejects.toThrow('Dispatch failed')
    await input.mouseMove(2, 4)
    expect(send.mock.calls.at(-1)?.[2]).toMatchObject({ buttons: 0, button: 'none', modifiers: 0 })
    expect(await prompt(other)).toBe('shown')
  })

  it('unwinds only confirmed shortcut modifiers and preserves the original failure', async () => {
    const { send, first, other } = sessions()
    const input = new PageInputDriver(first)
    send.mockImplementation(async (_, __, params) => {
      if (params?.key === 'X') throw new Error('Key rejected')
      if (params?.key === 'Shift' && params.type === 'keyUp') throw new Error('Release lost')
      return {}
    })
    await expect(input.pressKey('Control+Shift+x')).rejects.toThrow('Key rejected')
    expect(send.mock.calls.map(([, , args]) => [args?.key, args?.type, args?.modifiers])).toEqual([
      ['Control', 'rawKeyDown', 2], ['Shift', 'rawKeyDown', 10], ['X', 'rawKeyDown', 10],
      ['Shift', 'keyUp', 2], ['Control', 'keyUp', 0],
    ])
    expect(await prompt(other)).toBe('shown')
  })

  it('keeps an explicitly held modifier after the shortcut finishes', async () => {
    const { send, first, other } = sessions()
    const input = new PageInputDriver(first)
    await input.pressKey('Shift', { action: 'down' })
    await input.pressKey('Shift+a')
    expect(send.mock.calls.map(([, , args]) => args?.key)).toEqual(['Shift', 'A', 'A'])
    await expect(prompt(other)).rejects.toThrow(/input in progress/i)
    await input.pressKey('Shift', { action: 'up' })
    expect(await prompt(other)).toBe('shown')
  })

  it('does not let a failed drag or swipe strand the next handoff', async () => {
    const { send, first, other } = sessions()
    const input = new PageInputDriver(first)
    send.mockImplementation(async (_, __, params) => {
      if ((params?.type === 'mouseMoved' && params.buttons) || params?.type === 'touchMove') {
        throw new Error('Move failed')
      }
      return {}
    })
    const start = { x: 4, y: 4 }
    const end = { x: 20, y: 20 }
    await expect(input.mouseStroke([start, end])).rejects.toThrow('Move failed')
    expect(send.mock.calls.at(-1)?.[2]).toMatchObject({ type: 'mouseReleased', buttons: 0, x: -1, y: -1 })
    await input.mouseMove(16, 16)
    expect(await prompt(other)).toBe('shown')
    await expect(input.touchSwipe(start, end)).rejects.toThrow('Move failed')
    expect(send.mock.calls.at(-1)?.[2]).toMatchObject({ type: 'touchCancel', touchPoints: [] })
    expect(await prompt(other)).toBe('shown')
  })

  it('never carries a rejected mouse or modifier press into the next gesture', async () => {
    const { send, first, other } = sessions()
    const input = new PageInputDriver(first)
    await withUserInput(other, undefined, async () => {
      await expect(input.mouseDown(5, 5)).rejects.toThrow(/waiting for the user/)
      await expect(input.pressKey('Shift', { action: 'down' })).rejects.toThrow(/waiting for the user/)
    })
    await input.mouseMove(12, 12)
    expect(send.mock.calls.at(-1)?.[2]).toMatchObject({ buttons: 0, modifiers: 0, button: 'none' })
    expect(await prompt(other)).toBe('shown')
  })
})
