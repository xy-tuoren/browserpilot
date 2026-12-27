import fs from 'node:fs'
import { Window } from 'happy-dom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const markup = fs.readFileSync(new URL('../src/popup.html', import.meta.url), 'utf8')
const save = () => document.querySelector<HTMLButtonElement>('#btn-save-settings')!
const copy = () => document.querySelector<HTMLButtonElement>('#ext-id-row')!
const write = vi.fn(async (_text: string) => {})
const change = vi.fn(async (_patch: Record<string, unknown>) => ({ ok: true }))
let win: Window
let broadcast: (event: unknown) => void

beforeEach(async () => {
  win = new Window()
  vi.stubGlobal('document', win.document)
  vi.stubGlobal('navigator', { clipboard: { writeText: write } })
  document.body.innerHTML = markup.split('<body>')[1].split('<script')[0]
  vi.stubGlobal('chrome', { runtime: {
    sendMessage: async ({ type, patch }: { type: string; patch: Record<string, unknown> }) => {
      if (type === 'browserpilot:update-config') return change(patch)
      if (type === 'browserpilot:get-state') return state()
    },
    onMessage: { addListener: (listener: typeof broadcast) => { broadcast = listener } },
  } })
  await import('../src/popup.js')
  await vi.waitFor(() => expect(document.querySelector('#status-dot.on')).toBeTruthy())
})
function state() {
  return {
    config: { language: 'zh', theme: 'light', autoAttach: false, daemonUrl: 'ws://localhost:9000', authToken: '',
      domainRules: { blockedDomains: ['old.test'], allowedDomains: [] } },
    extensionId: 'sample', connected: true, attachedTabs: [],
  }
}
afterEach(async () => {
  vi.resetModules()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
  await win.happyDOM.close()
})

it('confirms a save only after the worker responds and keeps edits on failure or unrelated updates', async () => {
  const blocked = document.querySelector<HTMLInputElement>('#inp-blocked-domains')!
  blocked.value = 'fresh.test'
  blocked.dispatchEvent(new win.Event('input', { bubbles: true }) as unknown as Event)
  broadcast({ type: 'browserpilot:state-update', state: state() })
  expect(blocked.value).toBe('fresh.test')
  let finish!: (value: { ok: boolean }) => void
  change.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  save().click()
  expect(save().disabled).toBe(true)
  expect(save().textContent).not.toContain('已保存')
  finish({ ok: false })
  await vi.waitFor(() => expect(save().disabled).toBe(false))
  expect(document.querySelector('#popup-feedback')?.textContent).toContain('未保存')
  expect(blocked.value).toBe('fresh.test')
  save().click()
  await vi.waitFor(() => expect(save().textContent).toContain('已保存'))
  expect(change).toHaveBeenLastCalledWith(expect.objectContaining({ domainRules: { blockedDomains: ['fresh.test'] } }))
})

it('exposes a keyboard button for the extension ID and reports a denied clipboard write', async () => {
  expect(copy().tagName).toBe('BUTTON')
  write.mockRejectedValueOnce(new Error('Clipboard unavailable'))
  copy().click()
  await vi.waitFor(() => expect(document.querySelector('#popup-feedback')?.textContent).toContain('复制失败'))
  expect(copy().textContent).not.toContain('已复制')
  copy().click()
  await vi.waitFor(() => expect(copy().textContent).toContain('已复制'))
  expect(write).toHaveBeenCalledWith('sample')
})

it('reflects the real switch value when the worker rejects a preference', async () => {
  const auto = document.querySelector<HTMLInputElement>('#opt-auto-attach')!
  expect(auto.checked).toBe(false)
  change.mockResolvedValueOnce({ ok: false })
  auto.click()
  await vi.waitFor(() => expect(auto.checked).toBe(false))
  expect(change).toHaveBeenCalledWith({ autoAttach: true })
  expect(document.querySelector('#popup-feedback')?.textContent).toContain('未保存')
})
