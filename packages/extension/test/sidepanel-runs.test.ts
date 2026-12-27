import { Window } from 'happy-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readStoredConversations } from '../src/sidepanel/chat-utils.js'
import { SidePanelChatController } from '../src/sidepanel/chat.js'
import { SidePanelWorkflowsController } from '../src/sidepanel/manage.js'

describe('checking a saved flow from the side panel', () => {
  let win: Window
  let panel: SidePanelWorkflowsController
  let connection: { httpUrl: string; token: string; clientId: string }
  let tab: { tabId: number; url: string; title: string }
  const starts: Record<string, unknown>[] = []
  const controls: Record<string, unknown>[] = []
  const flow = {
    name: 'orders', description: '核对待处理订单', revision: 'revision-1',
    steps: [
      { action: 'click', target: '#pending' },
      { action: 'wait', ms: 600 },
      { action: 'assert_text', target: '#pending-count', value: 'private-expectation' },
    ],
  }
  let sink: ReadableStreamDefaultController<Uint8Array>
  function send(event: Record<string, unknown>) {
    sink.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({ runId: 'r', ...event }) + '\n\n'))
    if (event.type === 'finish') sink.close()
  }
  const button = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!
  const content = () => document.getElementById('task-current')!.textContent || document.getElementById('wf-shortcuts-list')!.textContent

  beforeEach(async () => {
    win = new Window()
    vi.stubGlobal('window', win)
    vi.stubGlobal('document', win.document)
    document.body.innerHTML = '<div id="wf-shortcuts-list"></div><div id="wf-run-strip"></div><div id="task-current"></div><div id="wf-history"></div>'
    starts.length = controls.length = 0
    connection = { httpUrl: 'http://127.0.0.1:1234', token: 'test', clientId: 'ext_a' }
    tab = { tabId: 7, url: 'https://orders.example.test/list?token=private-query', title: '订单后台' }
    vi.stubGlobal('chrome', { runtime: {
      sendMessage: async ({ type }: { type: string }) => type === 'browserpilot:get-daemon-connection' ? connection : tab,
    } })
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url.endsWith('/api/agents')) return Response.json({ agents: [] })
      if (url.endsWith('/api/shortcuts?view=preview')) return Response.json({ shortcuts: [flow] })
      const body = JSON.parse(String(init.body))
      if (url.endsWith('/api/shortcuts/control')) {
        controls.push(body)
        return Response.json({ ok: true })
      }
      if (url.endsWith('/api/shortcuts/recheck')) {
        starts.push(body)
        return new Response(new ReadableStream({ start(c) {
          sink = c
          send({ type: 'start', runId: 'checked', actions: ['assert_text'] })
          send({ type: 'finish', runId: 'checked', status: 'done', completed: 1 })
        } }), { headers: { 'Content-Type': 'text/event-stream' } })
      }
      if (!url.endsWith('/api/shortcuts/run')) throw new Error('Unexpected request ' + url)
      starts.push(body)
      if (new Headers(init.headers).get('Accept') !== 'text/event-stream') return Response.json({ ok: false })
      return new Response(new ReadableStream({
        start(c) {
          sink = c
          send({ type: 'start', actions: flow.steps.map((s) => s.action) })
          send({ type: 'progress', status: 'running', completed: 1 })
        },
      }), { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } })
    })
    panel = new SidePanelWorkflowsController()
    panel.init()
    await panel.refreshShortcuts()
  })

  afterEach(async () => {
    vi.unstubAllGlobals()
    await win.happyDOM.close()
  })

  it('previews the target and steps, then keeps the verified prefix and failed check on screen', async () => {
    expect(content()).toContain('订单后台')
    expect(content()).toContain('orders.example.test')
    expect(content()).toContain('核对待处理订单')
    expect(content()).toContain('#pending-count')
    expect(document.body.innerHTML).not.toMatch(/private-/)
    button('.wf-run-sc').click()
    await vi.waitFor(() => expect(content()).toContain('1 / 3'))
    expect(starts).toEqual([{ name: 'orders', tabId: 7, clientId: 'ext_a', revision: 'revision-1', pageDigest: expect.stringMatching(/^[a-f0-9]{64}$/) }])
    send({ type: 'progress', status: 'running', completed: 2 })
    send({ type: 'finish', status: 'failed', completed: 2, reason: 'assertion' })
    await vi.waitFor(() => expect(content()).toContain('第 3 步'))
    expect(content()).toContain('2 / 3')
    expect(content()).toContain('检查是否包含指定文字')
    expect(content()).not.toContain('核对完整文字')
    expect(content()).toContain('重新运行')
    expect(document.body.innerHTML).not.toMatch(/private-/)
    await panel.refreshShortcuts()
    expect(content()).toContain('第 3 步')
    expect(document.querySelectorAll('#wf-history .flow-history-row')).toHaveLength(0)
    button('.task-back').click()
    expect(document.getElementById('wf-history')?.textContent).toContain('核对待处理订单')
  })

  it('waits for the daemon to confirm takeover and resumes only on the original tab', async () => {
    button('.wf-run-sc').click()
    await vi.waitFor(() => expect(content()).toContain('1 / 3'))
    button('.flow-pause').click()
    await vi.waitFor(() => expect(controls).toEqual([{ action: 'pause', runId: 'r', clientId: 'ext_a', tabId: 7 }]))
    send({ type: 'progress', status: 'pausing', completed: 1 })
    await vi.waitFor(() => expect(content()).toContain('正在暂停'))
    expect(button('.flow-resume')).toBeNull()
    send({ type: 'progress', status: 'paused', completed: 2 })
    await vi.waitFor(() => expect(content()).toContain('已接管'))
    expect(document.getElementById('wf-run-strip')?.textContent).toContain('已接管')
    tab = { ...tab, tabId: 8 }
    button('.flow-resume').click()
    await vi.waitFor(() => expect(content()).toContain('目标页面'))
    expect(controls).toHaveLength(1)
    tab = { ...tab, tabId: 7 }
    button('.flow-resume').click()
    await vi.waitFor(() => expect(controls[1]).toMatchObject({ action: 'resume', runId: 'r', clientId: 'ext_a', tabId: 7 }))
    send({ type: 'progress', status: 'running', completed: 2 })
    send({ type: 'finish', status: 'done', completed: 3 })
    await vi.waitFor(() => expect(content()).toContain('3 / 3'))
    expect(content()).toContain('已完成')
    expect(starts).toHaveLength(1)
  })

  it('requires deliberate full replay and checks the same tab, page and browser again after a lost response', async () => {
    button('.wf-run-sc').click()
    await vi.waitFor(() => expect(content()).toContain('1 / 3'))
    sink.close()
    await vi.waitFor(() => expect(content()).toContain('结果未知'))
    button('.flow-retry').click()
    expect(content()).toContain('从第 1 步')
    expect(starts).toHaveLength(1)
    tab = { ...tab, url: tab.url + '2' }
    button('.flow-confirm-run').click()
    await vi.waitFor(() => expect(document.querySelector('.flow-task .flow-note.is-error')?.textContent).toContain('目标页面'))
    expect(starts).toHaveLength(1)
    tab = { ...tab, url: tab.url.slice(0, -1) }
    connection = { ...connection, clientId: 'ext_b' }
    button('.flow-retry').click()
    button('.flow-confirm-run').click()
    await vi.waitFor(() => expect(document.querySelector('.flow-task .flow-note.is-error')?.textContent).toContain('目标页面'))
    expect(starts).toHaveLength(1)
    connection = { ...connection, clientId: 'ext_a' }
    button('.flow-retry').click()
    const confirm = button('.flow-confirm-run')
    confirm.click()
    confirm.click()
    await vi.waitFor(() => expect(starts).toHaveLength(2))
    expect(starts[1]).toEqual(starts[0])
    send({ type: 'finish', status: 'done', completed: 3 })
    await vi.waitFor(() => expect(content()).toContain('3 / 3'))
    button('.flow-back').click()
    await vi.waitFor(() => expect(button('.wf-run-sc')).toBeTruthy())
  })

  it('shares a slash command with the flow view, including stop, without requiring a local agent', async () => {
    document.body.insertAdjacentHTML('beforeend', '<div id="chat-messages"></div><textarea id="chat-input"></textarea><button id="chat-send"></button>')
    const chat = new SidePanelChatController(panel.flows)
    chat.init()
    chat.onStateChanged('zh', true)
    await chat.loadAgentsAndShortcuts(true)
    chat.sendPromptText('/orders')
    await vi.waitFor(() => expect(content()).toContain('1 / 3'))
    expect(button('#chat-send').disabled).toBe(true)
    chat.sendPromptText('/orders')
    button('.flow-stop').click()
    await vi.waitFor(() => expect(controls).toEqual([{ action: 'stop', clientId: 'ext_a', tabId: 7, runId: 'r' }]))
    send({ type: 'progress', status: 'stopping', completed: 1 })
    send({ type: 'finish', status: 'stopped', completed: 2 })
    await vi.waitFor(() => expect(content()).toContain('已停止'))
    expect(document.getElementById('chat-messages')?.textContent).toContain('已停止')
    expect(starts).toHaveLength(1)
    expect(button('#chat-send').disabled).toBe(false)
  })

  it('allows deleting a saved flow only after confirmation and reports a rejected delete', async () => {
    const remove = vi.fn(async () => Response.json({ ok: false, error: 'busy' }, { status: 409 }))
    vi.stubGlobal('fetch', remove)
    button('.wf-del-sc').click()
    expect(remove).not.toHaveBeenCalled()
    button('.flow-cancel-delete').click()
    expect(remove).not.toHaveBeenCalled()
    button('.wf-del-sc').click()
    button('.flow-confirm-delete').click()
    await vi.waitFor(() => expect(content()).toContain('删除失败'))
    expect(remove).toHaveBeenCalledWith(expect.stringContaining('/api/shortcuts?name=orders'), expect.objectContaining({ method: 'DELETE' }))
    expect(content()).toContain('核对待处理订单')
  })

  it('groups a recheck with its original task even if an older worker update arrives late', async () => {
    button('.wf-run-sc').click()
    await vi.waitFor(() => expect(content()).toContain('1 / 3'))
    send({ type: 'finish', status: 'failed', reason: 'assertion', completed: 2 })
    await vi.waitFor(() => expect(button('.flow-recheck')).toBeTruthy())
    button('.flow-recheck').click()
    await vi.waitFor(() => expect(content()).toContain('仅复查第 3 步'))
    panel.flows.setActivities([], 1, [{
      source: 'flow', runId: 'r', status: 'failed', action: 'shortcuts', startedAt: 123, finishedAt: 125,
    }])
    button('.task-back').click()
    expect(document.querySelectorAll('.flow-history-row')).toHaveLength(1)
    expect(button('.flow-history-row.is-done')).toBeTruthy()
    expect(starts).toHaveLength(2)
  })

  it('opens earlier results from Activity without replaying them and supports clearing them', async () => {
    button('.wf-run-sc').click()
    await vi.waitFor(() => expect(content()).toContain('1 / 3'))
    send({ type: 'finish', status: 'failed', reason: 'timeout', completed: 1 })
    await vi.waitFor(() => expect(content()).toContain('第 2 步'))
    button('.flow-back').click()
    await vi.waitFor(() => expect(button('.wf-run-sc')).toBeTruthy())
    button('#wf-history .flow-history-row').click()
    expect(content()).toContain('第 2 步')
    expect(starts).toHaveLength(1)
    button('.task-back').click()
    button('#wf-history .flow-clear-history').click()
    expect(document.getElementById('wf-history')?.textContent).toContain('还没有任务')
    expect(content()).not.toContain('第 2 步')
  })

  it('tracks tab changes for new starts but always returns to the pinned tab during a run', async () => {
    const events: Array<() => void> = []
    const focus = vi.fn(async (id: number) => ({ id, windowId: 23 }))
    const focusWindow = vi.fn()
    vi.stubGlobal('chrome', {
      runtime: chrome.runtime,
      tabs: {
        onActivated: { addListener: (fn: () => void) => events.push(fn) },
        update: focus,
      },
      windows: { update: focusWindow },
    })
    const view = new SidePanelWorkflowsController()
    view.init()
    await view.refreshShortcuts()
    tab = { ...tab, title: '备用页面', tabId: 8 }
    events.forEach((fn) => fn())
    await vi.waitFor(() => expect(content()).toContain('备用页面'))
    button('.wf-run-sc').click()
    await vi.waitFor(() => expect(content()).toContain('1 / 3'))
    tab = { ...tab, title: '无关页面', tabId: 9 }
    events.forEach((fn) => fn())
    await vi.waitFor(() => expect(button('.flow-focus')).toBeTruthy())
    expect(content()).toContain('备用页面')
    expect(content()).not.toContain('无关页面')
    button('.flow-focus').click()
    await vi.waitFor(() => expect(focusWindow).toHaveBeenCalledWith(23, { focused: true }))
    expect(focus).toHaveBeenCalledWith(8, { active: true })
    connection = { ...connection, clientId: 'other' }
    button('.flow-focus').click()
    await vi.waitFor(() => expect(content()).toContain('目标页面'))
    expect(focus).toHaveBeenCalledTimes(1)
    send({ type: 'finish', status: 'stopped', completed: 2 })
    await vi.waitFor(() => expect(content()).toContain('已停止'))
  })

  it('keeps the active step and controls visible in long runs, with a way to inspect every step', async () => {
    const initial = flow.steps
    flow.steps = Array.from({ length: 30 }, (_, i) => ({ action: 'click', target: '#item-' + (i + 1) }))
    try {
      await panel.refreshShortcuts()
      button('.wf-run-sc').click()
      await vi.waitFor(() => expect(content()).toContain('1 / 30'))
      send({ type: 'progress', status: 'running', completed: 18 })
      await vi.waitFor(() => expect(content()).toContain('18 / 30'))
      expect(document.querySelectorAll('.flow-task .flow-step').length).toBeLessThanOrEqual(5)
      expect(document.querySelector('.flow-step[aria-current="step"]')?.textContent).toContain('#item-19')
      button('.flow-expand-steps').click()
      await vi.waitFor(() => expect(document.querySelectorAll('.flow-task .flow-step')).toHaveLength(30))
      send({ type: 'finish', status: 'failed', completed: 18, reason: 'step' })
      await vi.waitFor(() => expect(content()).toContain('第 19 步'))
    } finally {
      flow.steps = initial
    }
  })

  it('prevents a flow from racing a live agent in the same panel and keeps its page badge pinned', async () => {
    document.body.insertAdjacentHTML('beforeend', '<div id="chat-tab-badge"></div><div id="chat-messages"></div><textarea id="chat-input"></textarea><button id="chat-send"></button>')
    const fetchOther = globalThis.fetch
    let finish!: () => void
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url.endsWith('/api/agents')) return Response.json({ agents: [{ id: 'active', name: 'Active', available: true, protocol: 'acp' }] })
      if (!url.endsWith('/api/agent/chat')) return fetchOther(url, init)
      return new Response(new ReadableStream({
        start(c) {
          finish = () => {
            c.enqueue(new TextEncoder().encode('data: {"runId":"agent","type":"done"}\n\n'))
            c.close()
          }
        },
      }))
    })
    const chat = new SidePanelChatController(panel.flows)
    chat.init()
    chat.onStateChanged('zh', true)
    await chat.loadAgentsAndShortcuts(true)
    chat.sendPromptText('核对订单')
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
    expect(button('.wf-run-sc').disabled).toBe(true)
    tab = { ...tab, title: '其他页面', tabId: 8 }
    chat.onTabActivated()
    await Promise.resolve()
    expect(document.getElementById('chat-tab-badge')?.textContent).toContain('订单后台')
    finish()
    await vi.waitFor(() => expect(button('.wf-run-sc').disabled).toBe(false))
    await vi.waitFor(() => expect(document.getElementById('chat-tab-badge')?.textContent).toContain('其他页面'))
    expect(starts).toHaveLength(0)
  })

  it('keeps the final result reachable after leaving Flows and clears it when opened', async () => {
    const show = vi.fn()
    panel.flows.showTask = show
    button('.wf-run-sc').click()
    await vi.waitFor(() => expect(content()).toContain('1 / 3'))
    send({ type: 'finish', status: 'failed', completed: 1, reason: 'timeout' })
    await vi.waitFor(() => expect(content()).toContain('等待超时'))
    expect(document.getElementById('wf-run-strip')?.textContent).toContain('未通过')
    expect(show).toHaveBeenCalledOnce()
    button('#wf-run-strip button').click()
    expect(show).toHaveBeenCalledTimes(2)
    expect(document.getElementById('wf-run-strip')?.textContent).toBe('')
    expect(starts).toHaveLength(1)
  })

  it('keeps a slash result in its originating chat if the user switches conversations mid-run', async () => {
    vi.stubGlobal('localStorage', win.localStorage)
    document.body.insertAdjacentHTML('beforeend', '<div id="chat-messages"></div><div id="chat-history-row"><select id="chat-history"></select></div><textarea id="chat-input"></textarea><button id="chat-send"></button>')
    const chat = new SidePanelChatController(panel.flows)
    chat.init()
    chat.onStateChanged('zh', true)
    await chat.loadAgentsAndShortcuts(true)
    chat.sendPromptText('/orders')
    await vi.waitFor(() => expect(content()).toContain('1 / 3'))
    chat.startNewConversation()
    send({ type: 'finish', status: 'done', completed: 3 })
    await vi.waitFor(() => expect(content()).toContain('3 / 3'))
    expect(document.getElementById('chat-messages')?.textContent).not.toContain('已完成')
    const id = document.querySelector<HTMLOptionElement>('#chat-history option[value^="conv_"]')?.value
    expect(id).toBeTruthy()
    const stored = (await readStoredConversations())?.conversations.find((c) => c.id === id)
    expect(stored?.messages.at(-1)?.text).toContain('已完成')
    expect(stored?.messages.at(-1)?.cancelled).not.toBe(true)
    chat.switchConversation(id!)
    expect(document.getElementById('chat-messages')?.textContent).toContain('已完成')
    expect(document.getElementById('chat-messages')?.textContent).not.toContain('已取消')
  })

  it('respects the browser-wide pause without disabling stop or resuming a flow on its own', async () => {
    panel.flows.setPaused(true)
    expect(button('.wf-run-sc').disabled).toBe(true)
    expect(content()).toContain('浏览器控制已暂停')
    panel.flows.setPaused(false)
    button('.wf-run-sc').click()
    await vi.waitFor(() => expect(content()).toContain('1 / 3'))
    send({ type: 'progress', status: 'paused', completed: 1 })
    await vi.waitFor(() => expect(button('.flow-resume')).toBeTruthy())
    panel.flows.setPaused(true)
    expect(button('.flow-resume').disabled).toBe(true)
    expect(button('.flow-next').disabled).toBe(true)
    expect(button('.flow-stop').disabled).toBe(false)
    panel.flows.setPaused(false)
    expect(controls).toHaveLength(0)
    send({ type: 'finish', status: 'stopped', completed: 1 })
    await vi.waitFor(() => expect(content()).toContain('已停止'))
  })

  it('shows expected and observed text in the failed step without copying them to the activity list', async () => {
    button('.wf-run-sc').click()
    await vi.waitFor(() => expect(content()).toContain('1 / 3'))
    send({ type: 'progress', status: 'running', completed: 2 })
    send({ type: 'finish', status: 'failed', completed: 2, reason: 'assertion',
      diagnostic: { kind: 'text', problem: 'mismatch', expected: '待处理 3 笔', actual: '待处理 4 笔' } })
    await vi.waitFor(() => expect(content()).toContain('预期包含'))
    expect(content()).toContain('待处理 3 笔')
    expect(content()).toContain('实际读到')
    expect(content()).toContain('待处理 4 笔')
    expect(document.getElementById('wf-history')?.textContent).not.toContain('待处理 4 笔')
    panel.setLanguage('en')
    expect(content()).toContain('Expected to contain')
    expect(content()).toContain('Actual')
    expect(content()).not.toContain('private-')
    panel.flows.clearHistory()
    expect(content()).not.toContain('待处理 4 笔')
  })

  it('keeps the local example in Flows only, including without an agent and after a verified full pass', async () => {
    vi.stubGlobal('localStorage', win.localStorage)
    document.body.insertAdjacentHTML('beforeend', '<div id="chat-messages"></div><div id="chat-banner"></div><textarea id="chat-input">/orders</textarea><button id="chat-send"></button>')
    const chat = new SidePanelChatController(panel.flows)
    chat.init()
    chat.onStateChanged('zh', true)
    await chat.loadAgentsAndShortcuts(true)
    const show = vi.fn()
    panel.flows.showTask = show
    const fetchOther = globalThis.fetch
    const requests: string[] = []
    const demoTab = { tabId: 8, title: '示例', url: 'http://127.0.0.1:7074/orders/private-path' }
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(demoTab.url))
    const pageDigest = Array.from(new Uint8Array(digest), (v) => v.toString(16).padStart(2, '0')).join('')
    tab = { ...tab, url: 'chrome://newtab/' }
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (!url.includes('/api/demo/')) return fetchOther(url, init)
      requests.push(new URL(url).pathname)
      const body = JSON.parse(String(init.body))
      if (url.endsWith('/open')) {
        expect(body).toEqual({ clientId: 'ext_a', language: 'zh' })
        tab = demoTab
        return Response.json({
          clientId: connection.clientId, tabId: 8, pageDigest, title: demoTab.title,
          flow: { ...flow, name: 'demo-orders', steps: [{ action: 'click' }, { action: 'assert_text' }, { action: 'assert_text' }] },
        })
      }
      starts.push(body)
      return new Response(new ReadableStream({
        start(c) {
          sink = c
          send({ type: 'start', actions: ['click', 'assert_text', 'assert_text'] })
          send({ type: 'progress', status: 'running', completed: 1 })
        },
      }), { headers: { 'Content-Type': 'text/event-stream' } })
    })
    expect(button('.wf-open-demo')?.textContent).toContain('运行本地示例')
    expect(document.querySelector('#chat-messages')?.textContent).not.toMatch(/松屿商店|运行本地示例|虚构订单/)
    expect(document.querySelector('.quick-chip')).toBeNull()
    expect(document.querySelector('#chat-messages')?.textContent).toContain('未检测到本地 Agent')
    panel.flows.setPaused(true)
    expect(button('.wf-open-demo').disabled).toBe(true)
    panel.flows.setPaused(false)
    button('.wf-open-demo').click()
    button('.wf-open-demo').click()
    await vi.waitFor(() => expect(content()).toContain('1 / 3'))
    expect(button('#chat-send').disabled).toBe(true)
    expect(requests).toEqual(['/api/demo/open', '/api/demo/run'])
    expect(starts).toEqual([{ name: 'demo-orders', revision: 'revision-1', clientId: 'ext_a', tabId: 8, pageDigest }])
    expect(show).toHaveBeenCalledOnce()
    expect(content()).not.toContain('/demo-orders')
    expect(localStorage.getItem('bp_demo_verified_v1')).toBeNull()
    send({ type: 'progress', status: 'running', completed: 2 })
    send({ type: 'finish', status: 'done', completed: 3 })
    await vi.waitFor(() => expect(content()).toContain('模拟角标出错'))
    expect(button('#chat-send').disabled).toBe(false)
    expect(localStorage.getItem('bp_demo_verified_v1')).toBeNull()
    expect(document.body.innerHTML).not.toContain('private-path')
    expect(document.querySelector('.chat-open-demo')).toBeNull()
    expect(document.querySelector('#chat-messages')?.textContent).toContain('录制')
    button('.flow-back').click()
    await vi.waitFor(() => expect(button('.wf-open-demo')).toBeTruthy())
    expect(button('.wf-run-sc')).toBeTruthy()
  })

  it('shows an offline command, reconnects once, and explains unavailable demo routes without falling through to saved flows', async () => {
    const seen: string[] = []
    vi.stubGlobal('chrome', { runtime: {
      sendMessage: async ({ type }: { type: string }) => {
        seen.push(type)
        return type === 'browserpilot:get-daemon-connection' ? connection : tab
      },
    } })
    document.body.insertAdjacentHTML('beforeend', '<div id="chat-messages"></div><div id="chat-banner"></div>')
    const chat = new SidePanelChatController(panel.flows)
    const fetchOther = globalThis.fetch
    const requests: string[] = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (!url.endsWith('/api/demo/open')) return fetchOther(url, init)
      requests.push(url)
      return new Response('Not found', { status: 404 })
    })
    chat.init()
    chat.onStateChanged('zh', false)
    expect(button('.chat-open-demo')).toBeNull()
    expect(document.querySelector('#start-daemon')?.textContent).toBe('npm i -g browserpilot-cdp && browserpilot setup')
    button('.welcome-reconnect').click()
    await vi.waitFor(() => expect(seen.filter((v) => v.endsWith(':reconnect'))).toHaveLength(1))
    chat.onStateChanged('zh', true)
    expect(button('.welcome-reconnect')).toBeNull()
    button('.wf-open-demo').click()
    await vi.waitFor(() => expect(content()).toContain('更新 BrowserPilot'))
    expect(document.querySelector('.chat-welcome')?.textContent).not.toContain('更新 BrowserPilot')
    expect(requests).toHaveLength(1)
    expect(starts).toEqual([])
    expect(panel.flows.busy).toBe(false)
    expect(button('.wf-open-demo').disabled).toBe(false)
    chat.onStateChanged('en', true)
    expect(content()).toContain('Update BrowserPilot')
    expect(content()).not.toContain('请更新')
    expect(document.querySelector('.chat-welcome')?.textContent).not.toContain('Update BrowserPilot')
  })

  it('refuses an unverified local demo tab, and never treats a JSON response as proof of a pass', async () => {
    vi.stubGlobal('localStorage', win.localStorage)
    const fetchOther = globalThis.fetch
    const requests: string[] = []
    const steps = [
      { action: 'click', target: '#pending' }, { action: 'assert_text', target: '#list-count' },
      { action: 'assert_text', target: '#pending-count' },
    ]
    const demoTab = { tabId: 19, title: '示例', url: 'http://127.0.0.1:7012/orders/ignored-path' }
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(demoTab.url))
    const pageDigest = Array.from(new Uint8Array(hash), (v) => v.toString(16).padStart(2, '0')).join('')
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (!url.includes('/api/demo/')) return fetchOther(url, init)
      requests.push(new URL(url).pathname)
      if (url.endsWith('/open')) {
        tab = requests.length === 1 ? { ...demoTab, url: 'https://example.test/wrong' } : demoTab
        return Response.json({
          clientId: connection.clientId, tabId: 19, pageDigest, title: demoTab.title,
          flow: { name: 'demo-orders', revision: 'rev', description: '核对待处理订单', steps },
        })
      }
      return Response.json({ ok: true, result: { content: [{ text: 'Done!' }] } })
    })
    button('.wf-open-demo').click()
    await vi.waitFor(() => expect(content()).toContain('未能确认示例页'))
    expect(requests).toEqual(['/api/demo/open'])
    expect(starts).toEqual([])
    button('.wf-open-demo').click()
    await vi.waitFor(() => expect(content()).toContain('结果未知'))
    expect(requests).toEqual(['/api/demo/open', '/api/demo/open', '/api/demo/run'])
    expect(content()).not.toContain('Done!')
    expect(localStorage.getItem('bp_demo_verified_v1')).toBeNull()
    expect(content()).toContain('筛选待处理订单')
    expect(content()).toContain('核对列表数量')
    expect(content()).toContain('核对右上角标')
    expect(content()).not.toContain('#pending-count')
    panel.setLanguage('en')
    expect(content()).toContain('Check the badge')
    expect(content()).not.toContain('核对待处理订单')
  })

  it('keeps drafts offline and offers agent settings before asking an unavailable agent to run', async () => {
    document.body.insertAdjacentHTML('beforeend', '<div id="chat-messages"></div><div id="chat-banner"></div><textarea id="chat-input"></textarea><button id="chat-send"></button>')
    const openAgents = vi.fn()
    const chat = new SidePanelChatController(panel.flows, openAgents)
    const fetchOther = globalThis.fetch
    let installed = false
    const agentCalls: string[] = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url.endsWith('/api/agents')) return Response.json({
        agents: [{ id: 'local', name: 'Local', available: installed, protocol: 'acp' }],
      })
      if (url.endsWith('/api/agent/chat')) {
        agentCalls.push(JSON.parse(String(init.body)).prompt)
        return new Response('data: {"type":"done","runId":"agent"}\n\n')
      }
      return fetchOther(url, init)
    })
    chat.init()
    chat.onStateChanged('zh', false)
    expect(button('#chat-send').disabled).toBe(true)
    const input = document.querySelector<HTMLTextAreaElement>('#chat-input')!
    chat.sendPromptText('帮我检查订单')
    expect(input.value).toBe('帮我检查订单')
    chat.onStateChanged('zh', true)
    await chat.loadAgentsAndShortcuts(true)
    button('#chat-send').click()
    await vi.waitFor(() => expect(document.querySelector('#chat-banner')?.textContent).toContain('未检测到本地 Agent'))
    expect(input.value).toBe('帮我检查订单')
    expect(agentCalls).toEqual([])
    button('.welcome-agents').click()
    expect(openAgents).toHaveBeenCalledOnce()
    installed = true
    await chat.loadAgentsAndShortcuts(true)
    expect(input.value).toBe('帮我检查订单')
    expect(document.querySelector('#chat-banner')?.textContent).toBe('')
    expect(document.querySelectorAll('.quick-chip')).toHaveLength(3)
    expect(document.querySelector('.chat-welcome h2')?.textContent).toBe('想在这个网页做什么？')
    expect(document.querySelector('.chat-welcome')?.textContent).not.toMatch(/松屿商店|运行本地示例|虚构订单/)
    expect(agentCalls).toEqual([])
    input.value = '/missing-flow'
    button('#chat-send').click()
    await vi.waitFor(() => expect(document.querySelector('#chat-banner')?.textContent).toContain('未找到这条快捷流'))
    expect(input.value).toBe('/missing-flow')
    expect(agentCalls).toEqual([])
    input.value = '帮我检查订单'
    button('#chat-send').click()
    await vi.waitFor(() => expect(agentCalls).toEqual(['帮我检查订单']))
    expect(input.value).toBe('')
  })

  it('keeps saved slash commands usable when agent discovery fails and ignores stale discovery on reconnect', async () => {
    document.body.insertAdjacentHTML('beforeend', '<div id="chat-messages"></div><div id="chat-banner"></div><button id="chat-refresh-agents"></button><textarea id="chat-input"></textarea><button id="chat-send"></button>')
    const chat = new SidePanelChatController(panel.flows)
    const fetchOther = globalThis.fetch
    let resolveOld!: (response: Response) => void
    let count = 0
    let available = false
    const agentCalls: string[] = []
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url.endsWith('/api/agents')) {
        if (++count === 1) return new Promise<Response>((resolve) => { resolveOld = resolve })
        return available ? Response.json({ agents: [{ id: 'test', name: 'Test', available: true, protocol: 'acp' }] })
          : Response.json({ error: 'Agent probe failed' }, { status: 503 })
      }
      if (url.endsWith('/api/agent/chat')) agentCalls.push(url)
      return fetchOther(url, init)
    })
    chat.init()
    chat.onStateChanged('zh', true)
    chat.onStateChanged('zh', true)
    await vi.waitFor(() => expect(resolveOld).toBeTypeOf('function'))
    expect(count).toBe(1)
    chat.onStateChanged('zh', false)
    chat.onStateChanged('zh', true)
    await vi.waitFor(() => expect(document.querySelector('.chat-welcome')?.textContent).toContain('未能读取 Agent 列表'))
    resolveOld(Response.json({ agents: [{ id: 'old', name: 'Old', available: true, protocol: 'acp' }] }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(document.querySelector('.quick-chip')).toBeNull()
    expect(button('.wf-open-demo').disabled).toBe(false)
    chat.sendPromptText('/orders')
    await vi.waitFor(() => expect(content()).toContain('1 / 3'))
    send({ type: 'finish', status: 'done', completed: 3 })
    await vi.waitFor(() => expect(content()).toContain('3 / 3'))
    expect(agentCalls).toEqual([])
    chat.startNewConversation()
    available = true
    button('#chat-refresh-agents').click()
    await vi.waitFor(() => expect(document.querySelectorAll('.quick-chip')).toHaveLength(3))
    expect(count).toBe(3)
  })

  it('starts a saved flow while the local agent list is still loading', async () => {
    document.body.insertAdjacentHTML('beforeend', '<div id="chat-messages"></div><textarea id="chat-input"></textarea><button id="chat-send"></button>')
    const fetchOther = globalThis.fetch
    let finish!: (r: Response) => void
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url.endsWith('/api/agents')) return new Promise<Response>((resolve) => { finish = resolve })
      return fetchOther(url, init)
    })
    const chat = new SidePanelChatController(panel.flows)
    chat.init()
    chat.onStateChanged('zh', true)
    chat.sendPromptText('/orders')
    try {
      await vi.waitFor(() => expect(content()).toContain('1 / 3'))
      send({ type: 'finish', status: 'done', completed: 3 })
      await vi.waitFor(() => expect(content()).toContain('3 / 3'))
    } finally {
      chat.onStateChanged('zh', false)
      finish(Response.json({ agents: [] }))
    }
  })

  it.each([
    ['readonly', '只读', 'read-only'],
    ['disabled', '禁用', 'disabled'],
    ['occluded', '遮挡', 'covered'],
    ['unstable', '移动', 'moving'],
    ['not-interactive', '交互', 'interactive'],
  ])('explains an action blocked by %s and never offers assertion-only replay', async (reason, zh, en) => {
    button('.wf-run-sc').click()
    await vi.waitFor(() => expect(content()).toContain('1 / 3'))
    send({ type: 'finish', status: 'failed', completed: 1, reason })
    await vi.waitFor(() => expect(content()).toContain('第 2 步'))
    expect(content()).toContain(zh)
    expect(button('.flow-recheck')).toBeNull()
    panel.setLanguage('en')
    expect(content()).toContain(en)
  })

  it('shortens Chrome fallback titles that omit the URL scheme in both Chat and Flows', async () => {
    const id = '91234567-1001-4999-8000-123456789abc'
    const title = '127.0.0.1:8099/orders/' + id + '?key=private-query'
    tab = { ...tab, title, url: 'http://' + title }
    document.body.insertAdjacentHTML('beforeend', '<div id="chat-tab-badge"></div>')
    const chat = new SidePanelChatController(panel.flows)
    chat.init()
    chat.onTabActivated()
    await panel.refreshShortcuts()
    await vi.waitFor(() => expect(document.getElementById('chat-tab-badge')?.textContent).toContain('127.0.0.1'))
    expect(content()).toContain('127.0.0.1')
    expect(document.body.innerHTML).not.toContain(id)
    expect(document.body.innerHTML).not.toContain('private-query')
  })
})
