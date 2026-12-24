import { Window } from 'happy-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { streamDaemonChat } from '../src/sidepanel/api.js'
import { SidePanelWorkflowsController } from '../src/sidepanel/manage.js'

describe('Saved flows in the side panel', () => {
  let win: Window
  let connection: { clientId?: string; httpUrl: string; token: string }
  let tab: { tabId: number } | null
  let result: unknown
  const requests: unknown[] = []

  beforeEach(async () => {
    win = new Window()
    vi.stubGlobal('document', win.document)
    document.body.innerHTML = '<div id="wf-shortcuts-list"></div><div id="task-current"></div>'
    requests.length = 0
    connection = { httpUrl: 'http://127.0.0.1:1234', token: 'test', clientId: 'ext_a' }
    tab = { tabId: 7 }
    result = { ok: true, result: { content: [{ text: 'Saved' }] } }
    vi.stubGlobal('chrome', {
      runtime: {
        sendMessage: async ({ type }: { type: string }) =>
          type === 'browserpilot:get-daemon-connection' ? connection : tab,
      },
    })
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url.endsWith('/api/shortcuts?view=preview')) return Response.json({ shortcuts: [{ name: 'draft' }] })
      if (!url.endsWith('/api/shortcuts/run')) throw new Error('Unexpected request')
      requests.push(JSON.parse(String(init.body)))
      return Response.json(result)
    })
    await new SidePanelWorkflowsController().refreshShortcuts()
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    await win.happyDOM.close()
  })

  it('uses the current browser for agent chat and treats truncated streams as an unknown outcome', async () => {
    const body = 'data: {"type":"delta","text":"完成","runId":"r1"}\r\n\r\n'
    const fetchChat = vi.fn(async (_url: string, init: RequestInit) => {
      requests.push(JSON.parse(String(init.body)))
      return new Response(body)
    })
    vi.stubGlobal('fetch', fetchChat)
    const event = vi.fn()
    await expect(streamDaemonChat({ prompt: 'test', activeTab: { tabId: 7 } }, event, new AbortController().signal))
      .rejects.toThrow(/unknown|未收到/i)
    expect(event).toHaveBeenCalledWith({ type: 'delta', text: '完成', runId: 'r1' })
    expect(requests).toEqual([{ prompt: 'test', activeTab: { tabId: 7 }, clientId: 'ext_a' }])
  })

  it('does not send an agent turn without a confirmed connection and active tab', async () => {
    const fetchChat = vi.fn(async () => new Response(''))
    vi.stubGlobal('fetch', fetchChat)
    const signal = new AbortController().signal
    await expect(streamDaemonChat({ prompt: 'test' }, vi.fn(), signal)).rejects.toThrow()
    connection.clientId = undefined
    await expect(streamDaemonChat({ prompt: 'test', activeTab: { tabId: 7 } }, vi.fn(), signal)).rejects.toThrow()
    expect(fetchChat).not.toHaveBeenCalled()
  })

  it.each([{}, { ok: true }, { ok: true, result: { content: 'missing' } }])('treats incomplete results as unknown (%j)', async (payload) => {
    result = payload
    const run = document.querySelector<HTMLButtonElement>('.wf-run-sc')!
    run.click()
    await vi.waitFor(() => expect(document.body.textContent).toContain('未收到完整'))
    expect(requests).toHaveLength(1)
    expect(document.body.textContent).not.toContain('已完成')
  })

  it('runs on the connection that supplied the active tab', async () => {
    const run = document.querySelector<HTMLButtonElement>('.wf-run-sc')!
    run.click()
    await vi.waitFor(() => expect(run.textContent).toBe('已完成'))
    expect(requests).toEqual([{ name: 'draft', tabId: 7, clientId: 'ext_a' }])
  })

  it.each([false, true])('shows the failed step even for HTTP 200 and ok=%s if the tool failed', async (ok) => {
    result = { ok, result: { isError: true, content: [{ text: 'Step 2/3: expected <draft>' }] } }
    const run = document.querySelector<HTMLButtonElement>('.wf-run-sc')!
    run.click()
    await vi.waitFor(() => expect(document.body.textContent).toContain('Step 2/3: expected <draft>'))
    expect(document.body.textContent).not.toContain('已完成')
    expect(document.querySelector('draft')).toBeNull()
    expect(run.disabled).toBe(false)
    result = { ok: true, result: { content: [{ text: 'Saved' }] } }
    run.click()
    await vi.waitFor(() => expect(run.textContent).toBe('已完成'))
    expect(document.body.textContent).not.toContain('Step 2/3')
  })

  it.each(['browser', 'tab'])('stops before sending the flow if the %s is missing', async (missing) => {
    if (missing === 'browser') connection.clientId = undefined
    else tab = null
    document.querySelector<HTMLButtonElement>('.wf-run-sc')!.click()
    await vi.waitFor(() => expect(document.body.textContent).toContain('目标页面'))
    expect(requests).toEqual([])
  })
})
