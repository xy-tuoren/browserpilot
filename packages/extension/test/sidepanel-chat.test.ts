import { Window } from 'happy-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as chatApi from '../src/sidepanel/api.js'
import { PanelFlows } from '../src/sidepanel/flows.js'
import {
  STORAGE_CONVERSATIONS_KEY,
  extractAgentQuestions,
  formatAgentQuestionReply,
  readStoredConversations,
  stripRedundantQuestionFallback,
} from '../src/sidepanel/chat-utils.js'
import type { AgentStreamEvent } from '@browserpilot/protocol'
import {
  type ChatMessage,
  extractReplayStepsFromChatTools,
  renderMarkdownSafe,
  SidePanelChatController,
} from '../src/sidepanel/chat.js'

function setScrollMetrics(el: HTMLElement, scrollHeight: number, clientHeight: number): void {
  Object.defineProperty(el, 'scrollHeight', { value: scrollHeight, configurable: true })
  Object.defineProperty(el, 'clientHeight', { value: clientHeight, configurable: true })
}

describe('SidePanelChatController Preact incremental DOM streaming', () => {
  let happyWin: Window
  const prevGlobals: Record<string, unknown> = {}

  const byId = <T extends HTMLElement = HTMLElement>(id: string): T => {
    const el = document.getElementById(id)
    if (!el) throw new Error(`Missing test element #${id}`)
    return el as T
  }

  beforeEach(() => {
    happyWin = new Window()
    prevGlobals.window = (globalThis as Record<string, unknown>).window
    prevGlobals.document = (globalThis as Record<string, unknown>).document
    prevGlobals.localStorage = (globalThis as Record<string, unknown>).localStorage
    prevGlobals.HTMLElement = (globalThis as Record<string, unknown>).HTMLElement
    prevGlobals.Node = (globalThis as Record<string, unknown>).Node
    prevGlobals.Element = (globalThis as Record<string, unknown>).Element
    prevGlobals.Event = (globalThis as Record<string, unknown>).Event
    prevGlobals.MouseEvent = (globalThis as Record<string, unknown>).MouseEvent
    prevGlobals.KeyboardEvent = (globalThis as Record<string, unknown>).KeyboardEvent
    prevGlobals.SVGElement = (globalThis as Record<string, unknown>).SVGElement

    ;(globalThis as Record<string, unknown>).window = happyWin
    ;(globalThis as Record<string, unknown>).document = happyWin.document
    ;(globalThis as Record<string, unknown>).localStorage = happyWin.localStorage
    ;(globalThis as Record<string, unknown>).HTMLElement = happyWin.HTMLElement
    ;(globalThis as Record<string, unknown>).Node = happyWin.Node
    ;(globalThis as Record<string, unknown>).Element = happyWin.Element
    ;(globalThis as Record<string, unknown>).Event = happyWin.Event
    ;(globalThis as Record<string, unknown>).MouseEvent = happyWin.MouseEvent
    ;(globalThis as Record<string, unknown>).KeyboardEvent = happyWin.KeyboardEvent
    ;(globalThis as Record<string, unknown>).SVGElement = happyWin.SVGElement

    happyWin.document.body.innerHTML = `
      <section id="chat-section">
      <select id="chat-agent"></select>
      <button id="chat-refresh-agents" type="button"></button>
      <button id="chat-new" type="button"></button>
      <div id="chat-history-row" hidden>
        <select id="chat-history"></select>
        <button id="chat-del-conv" type="button"></button>
      </div>
      <button id="chat-ctx-toggle" type="button"></button>
      <button id="chat-err-toggle" type="button" style="display:none"></button>
      <div id="chat-perm-wrap">
        <button id="chat-local-toggle" type="button"><span id="chat-perm-icon"></span><span class="btn-label"></span></button>
        <div id="chat-perm-menu" style="display:none"></div>
      </div>
      <button id="chat-send" type="button"></button>
      <textarea id="chat-input"></textarea>
      <div id="chat-banner" style="display:none"></div>
      <div id="chat-slash-pop" style="display:none"></div>
      <div id="chat-attachments" style="display:none"></div>
      <div id="chat-messages"></div>
      <div id="chat-pending"></div>
      <div id="chat-page-bar"><span id="chat-tab-badge"></span></div>
      </section>
    `
    setScrollMetrics(byId('chat-messages'), 400, 400)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    await happyWin.happyDOM.close()
    for (const [k, v] of Object.entries(prevGlobals)) {
      ;(globalThis as Record<string, unknown>)[k] = v
    }
  })

  it('enables Send only for a nonblank draft, including quick suggestions', async () => {
    vi.spyOn(chatApi, 'fetchDetectedAgents').mockResolvedValue([])
    const ctrl = new SidePanelChatController()
    ctrl.init()
    ctrl.onStateChanged('zh', true)
    const input = byId<HTMLTextAreaElement>('chat-input')
    const send = byId<HTMLButtonElement>('chat-send')
    const type = (value: string) => {
      input.value = value
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }
    expect(send.disabled).toBe(true)
    type('   \n')
    expect(send.disabled).toBe(true)
    type('/orders')
    expect(send.disabled).toBe(false)
    type('')
    expect(send.disabled).toBe(true)
    await ctrl.insertSuggestion('汇总订单')
    expect(send.disabled).toBe(false)
  })

  it('shows a pending connection without setup or a false send and keeps the draft across a restart', async () => {
    const ctrl = new SidePanelChatController()
    const agents = vi.spyOn(chatApi, 'fetchDetectedAgents').mockResolvedValue([])
    const stream = vi.spyOn(chatApi, 'streamDaemonChat')
    ctrl.init()
    ctrl.onStateChanged('zh', false, undefined, true)
    const section = byId('chat-section')
    expect(section.textContent).toContain('正在连接本地服务')
    expect(section.textContent).not.toContain('npm i')
    expect(section.classList.contains('offline-welcome')).toBe(false)
    const input = byId<HTMLTextAreaElement>('chat-input')
    input.value = '等我确认后再提交'
    expect(byId<HTMLButtonElement>('chat-send').disabled).toBe(true)
    expect(agents).not.toHaveBeenCalled()
    ctrl.onStateChanged('zh', true)
    await vi.waitFor(() => expect(agents).toHaveBeenCalledTimes(1))
    ctrl.onStateChanged('zh', false, undefined, true)
    expect(input.value).toBe('等我确认后再提交')
    expect(section.textContent).not.toContain('npm i')
    ctrl.onStateChanged('zh', true)
    await vi.waitFor(() => expect(agents).toHaveBeenCalledTimes(2))
    expect(input.value).toBe('等我确认后再提交')
    expect(stream).not.toHaveBeenCalled()
  })

  it('only hides the disconnected welcome controls when history is empty and restores them on reconnect', async () => {
    const ctrl = new SidePanelChatController()
    ctrl.init()
    const section = byId('chat-section')
    expect(section.classList.contains('offline-welcome')).toBe(true)
    vi.spyOn(chatApi, 'fetchDetectedAgents').mockResolvedValue([])
    ctrl.onStateChanged('zh', true)
    expect(section.classList.contains('offline-welcome')).toBe(false)
    const internal = ctrl as unknown as { messages: ChatMessage[] }
    internal.messages.push({ id: 'prompt', role: 'user', text: 'Review', thinking: '', tools: [], permissions: [] })
    ctrl.persistCurrentConversation()
    ctrl.onStateChanged('zh', false)
    ctrl.startNewConversation()
    expect(section.classList.contains('offline-welcome')).toBe(false)
    expect(byId('chat-history').textContent).toContain('Review')
    const id = byId<HTMLSelectElement>('chat-history').options[1].value
    ctrl.deleteConversation(id)
    expect(section.classList.contains('offline-welcome')).toBe(true)
  })

  it('keeps active permissions above the composer, prevents duplicates, and never marks a stale request allowed', async () => {
    const ctrl = new SidePanelChatController()
    ctrl.init()
    const msg: ChatMessage = {
      id: 'approval', role: 'assistant', streaming: true, text: '', thinking: '', tools: [], permissions: [],
    }
    ;(ctrl as unknown as { messages: ChatMessage[] }).messages.push(msg)
    const options = [
      { id: 'read', label: 'Read once', kind: 'allow' as const },
      { id: 'deny', label: 'Reject', kind: 'deny' as const },
    ]
    const ask = (requestId: string) => ctrl.handleStreamEvent(msg, {
      type: 'permission', runId: 'r', requestId, title: 'Read file', detail: 'report.txt', options,
    })
    const list = byId('chat-messages')
    const pending = byId('chat-pending')
    const button = (i: number) => pending.querySelectorAll('button')[i]
    const reply = (resolved: boolean) => Response.json({ ok: true, resolved })
    const request = vi.fn()
      .mockResolvedValueOnce(reply(false))
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(reply(true))
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce(reply(false))
      .mockResolvedValueOnce(reply(true))
    vi.stubGlobal('chrome', { runtime: {
      sendMessage: async () => ({ httpUrl: 'http://127.0.0.1:1234', token: 'test' }),
    } })
    vi.stubGlobal('fetch', request)
    ask('one')
    ask('one')
    expect(pending.querySelectorAll('.chat-perm-card')).toHaveLength(1)
    expect(pending.textContent).toContain('report.txt')
    expect(list.querySelector('.chat-perm-card')).toBeNull()
    button(0).click()
    expect(button(0).disabled && button(1).disabled).toBe(true)
    button(0).click()
    expect(pending.textContent).toContain('正在提交')
    expect(list.querySelector('.chat-perm-card')).toBeNull()
    await vi.waitFor(() => expect(list.textContent).toContain('已失效'))
    expect(request).toHaveBeenCalledOnce()
    expect(request.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal)
    expect(list.querySelector('.ok')).toBeNull()
    expect(pending.children).toHaveLength(0)

    ask('two')
    button(1).click()
    await vi.waitFor(() => expect(pending.querySelector('[role="alert"]')).toBeTruthy())
    expect(button(1).disabled).toBe(false)
    button(1).click()
    await vi.waitFor(() => expect(list.textContent).toContain('已拒绝'))
    expect(list.querySelector('.ok')).toBeNull()
    expect(JSON.parse(request.mock.calls[2][1].body)).toEqual({ requestId: 'two', optionId: 'deny', allow: false })

    ask('lost')
    button(0).click()
    await vi.waitFor(() => expect(pending.querySelector('[role="alert"]')).toBeTruthy())
    button(0).click()
    await vi.waitFor(() => expect(list.textContent).toContain('提交未确认'))
    expect(pending.children).toHaveLength(0)

    ask('three')
    button(0).click()
    ctrl.handleStreamEvent(msg, { type: 'done', runId: 'r', durationMs: 60 })
    expect(pending.children).toHaveLength(0)
    expect(list.querySelector('[data-request-id="three"]')?.textContent).toContain('提交未确认')
    await vi.waitFor(() => expect(list.textContent).toContain('已允许'))
    expect(list.querySelectorAll('.ok')).toHaveLength(1)
    ctrl.persistCurrentConversation()
    const restored = new SidePanelChatController()
    await restored.restorePersistedConversations()
    restored.onStateChanged('en', false)
    expect(list.textContent).toContain('Expired')
    expect(list.textContent).toContain('Denied')
    expect(list.textContent).toContain('Allowed')
    expect(pending.children).toHaveLength(0)
  })

  it('restores the link in an expanded task when its conversation loads after the activity list', async () => {
    document.body.insertAdjacentHTML('beforeend', '<div id="wf-history"></div>')
    const panel = new PanelFlows()
    const chat = new SidePanelChatController(panel)
    panel.setActivities([], 0, [{
      runId: 'chat-1', source: 'chat', action: 'ask', status: 'done',
      conversationId: 'conversation-1', replyId: 'answer-1', startedAt: 10, finishedAt: 20,
    }])
    const summary = document.querySelector<HTMLDetailsElement>('.task-summary')!
    summary.open = true
    expect(summary.querySelector('.task-chat')).toBeNull()
    localStorage.setItem(STORAGE_CONVERSATIONS_KEY, JSON.stringify({
      activeConversationId: null,
      conversations: [{ id: 'conversation-1', title: 'Archived', updatedAt: 20, messages: [
        { id: 'question-1', role: 'user', text: 'Review inventory' },
        { id: 'answer-1', instructionId: 'question-1', role: 'assistant', text: 'Done' },
      ] }],
    }))
    await chat.restorePersistedConversations()
    expect(summary.textContent).toContain('Review inventory')
    expect(document.querySelector('.task-summary[open] .task-chat')).toBeTruthy()
  })

  it.each(['switch', 'return', 'delete'] as const)('routes a late permission acknowledgement after %s without reviving an active request', async (action) => {
    const ctrl = new SidePanelChatController()
    ctrl.init()
    await ctrl.restorePersistedConversations()
    const state = ctrl as unknown as { currentConvId: string; messages: ChatMessage[] }
    const msg: ChatMessage = { id: 'reply', role: 'assistant', text: '', thinking: '', tools: [], permissions: [], streaming: true }
    state.messages.push({ ...msg, id: 'other', role: 'user', text: 'Other conversation', streaming: false })
    ctrl.persistCurrentConversation()
    const other = state.currentConvId
    ctrl.startNewConversation()
    state.messages.push(msg)
    ctrl.persistCurrentConversation()
    const origin = state.currentConvId
    let acknowledge!: (accepted: boolean) => void
    const delayed = new Promise<boolean>((resolve) => { acknowledge = resolve })
    vi.spyOn(chatApi, 'submitAgentPermission').mockReturnValue(delayed)
    ctrl.handleStreamEvent(msg, {
      type: 'permission', runId: 'r', requestId: 'read', title: 'Read file',
      options: [{ id: 'yes', label: 'Approve', kind: 'allow' }],
    })
    const pending = byId('chat-pending')
    pending.querySelector('button')!.click()
    expect(pending.textContent).toContain('正在提交')
    if (action === 'delete') ctrl.deleteConversation(origin)
    else ctrl.switchConversation(other)
    if (action === 'return') ctrl.switchConversation(origin)
    expect(pending.children).toHaveLength(0)
    const current = byId('chat-messages')
    expect(current.textContent).toContain(action === 'return' ? '提交未确认' : 'Other conversation')
    acknowledge(true)
    await delayed
    const stored = await readStoredConversations()
    expect(stored?.activeConversationId).toBe(action === 'return' ? origin : other)
    expect(current.textContent).toContain(action === 'return' ? '已允许' : 'Other conversation')
    const original = stored?.conversations.find((conv) => conv.id === origin)
    if (action === 'delete') expect(original).toBeUndefined()
    else expect(original?.messages[0].permissions[0].status).toBe('allowed')
    expect(pending.children).toHaveLength(0)
  })

  it.each(['new', 'switch'] as const)('ignores a cancelled stream after %s conversation', async (action) => {
    const ctrl = new SidePanelChatController()
    ctrl.init()
    await ctrl.restorePersistedConversations()
    const internal = ctrl as unknown as {
      connected: boolean
      currentConvId: string | null
      sessionId?: string
      messages: Array<{ error?: string; text: string }>
      sendFromInput: () => Promise<void>
    }
    let savedId: string | null = null
    if (action === 'switch') {
      const saved = {
        id: 'saved-user',
        role: 'user' as const,
        text: 'Saved conversation',
        thinking: '',
        tools: [],
        permissions: [],
      }
      internal.messages.push(saved)
      ctrl.persistCurrentConversation()
      savedId = internal.currentConvId
      ctrl.startNewConversation()
    }
    internal.connected = true
    vi.spyOn(chatApi, 'getActiveTabContext').mockResolvedValue({ tabId: 7, url: 'https://example.com' })
    vi.spyOn(chatApi, 'cancelAgentRun').mockResolvedValue(true)
    let emit: ((ev: AgentStreamEvent) => void) | undefined
    let rejectStream: ((reason: Error) => void) | undefined
    const stream = vi.spyOn(chatApi, 'streamDaemonChat').mockImplementation(async (_req, onEvent) => {
      emit = onEvent
      await new Promise<void>((_resolve, reject) => {
        rejectStream = reject
      })
    })
    byId<HTMLTextAreaElement>('chat-input').value = 'Old request'
    const pending = internal.sendFromInput()
    await vi.waitFor(() => expect(stream).toHaveBeenCalledOnce())
    const oldReply = internal.messages[internal.messages.length - 1]
    if (action === 'switch') ctrl.switchConversation(savedId!)
    else ctrl.startNewConversation()
    emit!({ type: 'session', runId: 'old-run', agentId: 'test', sessionId: 'old-session', protocol: 'jsonl' })
    emit!({ type: 'delta', runId: 'old-run', text: 'late output' })
    rejectStream!(new Error('AbortError'))
    await pending
    expect(oldReply.error).toBeUndefined()
    expect(oldReply.text).toBe('')
    expect(internal.sessionId).toBeUndefined()
    expect(internal.messages.map((m) => m.text)).toEqual(action === 'switch' ? ['Saved conversation'] : [])
    expect(byId('chat-messages').querySelectorAll('.chat-text')).toHaveLength(0)
  })

  it('escapes HTML safely in renderMarkdownSafe while formatting headings, rules, lists, links, code blocks, and bold text', () => {
    const html = renderMarkdownSafe(
      [
        '### 3. 建议操作顺序',
        '',
        '- **Invite maintainer**：支持通过 npm 用户名邀请',
        '---',
        '1. **先完成 OIDC 验证**：查看 [文档](https://example.com/docs) 与 [bad](javascript:alert(1))',
        '<script>alert(1)</script> **safe** `code`',
      ].join('\n'),
    )
    expect(html).not.toContain('<script>')
    expect(html).not.toContain('href="javascript:')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).toContain('<div class="chat-h">3. 建议操作顺序</div>')
    expect(html).toContain('<hr class="chat-hr" />')
    expect(html).toContain('<div class="chat-li">')
    expect(html).toContain('<div class="chat-ol"><span class="chat-ol-num">1.</span>')
    expect(html).toContain('<a class="chat-link" href="https://example.com/docs"')
    expect(html).toContain('<strong>safe</strong>')
    expect(html).toContain('<code class="chat-inline-code">code</code>')
  })

  it('renders order summaries as scoped tables without eating prose or literal pipes', () => {
    const target = document.createElement('div')
    target.innerHTML = renderMarkdownSafe([
      '找到 2 笔订单。',
      '| 订单 | 进度 | 金额 |',
      '| :--- | :---: | ---: |',
      '| `SO|100` | **待处理** | 168 |',
      '| A\\|B | [查看](https://example.org/detail) | 99 |',
      '合计 267。',
    ].join('\n'))
    const table = target.querySelector('table')!
    expect(table).toBeTruthy()
    expect(table.querySelectorAll('thead th[scope=col]')).toHaveLength(3)
    expect(table.querySelectorAll('tbody tr')).toHaveLength(2)
    expect(table.querySelector('td code')?.textContent).toBe('SO|100')
    expect(table.querySelector('td strong')?.textContent).toBe('待处理')
    expect(table.querySelector('tbody tr:last-child td')?.textContent).toBe('A|B')
    expect(table.querySelector('td a')?.getAttribute('href')).toBe('https://example.org/detail')
    expect(table.querySelector('td:last-child')?.classList.contains('align-right')).toBe(true)
    expect(target.querySelectorAll('.chat-p')).toHaveLength(2)
    expect(target.textContent).toContain('合计 267。')
  })

  it('keeps fenced examples and malformed rows as text, including untrusted markup', () => {
    const target = document.createElement('div')
    target.innerHTML = renderMarkdownSafe([
      '名称 | 数量',
      '--- | ---',
      '<img src="x"> | 5',
      '[不打开](javascript:void) | 0',
      'A | B | 这行不该丢失',
      '',
      '```md',
      '| a | b |',
      '|---|---|',
      '| 3 | 4 |',
      '```',
      '正文 | 正文',
      '--- | 值',
    ].join('\n'))
    expect(target.querySelectorAll('table')).toHaveLength(1)
    expect(target.querySelector('.chat-code')?.textContent).toContain('| 3 | 4 |')
    expect(target.querySelector('img,a,script')).toBeNull()
    expect(target.querySelector('td')?.textContent).toBe('<img src="x">')
    expect(target.textContent).toContain('A | B | 这行不该丢失')
    expect(target.textContent).toContain('正文 | 正文')
  })

  it('copies only a completed response without the local tool output or reasoning', async () => {
    const writeText = vi.fn(async (_text: string) => {})
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    const ctrl = new SidePanelChatController()
    ctrl.init()
    const msg: ChatMessage = {
      id: 'table-reply', role: 'assistant', text: '', thinking: 'Internal plan',
      tools: [{ callId: 'call', name: 'browser_snapshot', status: 'ok', output: 'Page contents' }],
      permissions: [], streaming: true, agentName: 'Local Agent',
    }
    ;(ctrl as unknown as { messages: ChatMessage[] }).messages.push(msg)
    const markdown = '**Ready**\n\nItem | Count\n--- | ---:\nA | 8'
    ctrl.handleStreamEvent(msg, { type: 'delta', runId: 'r', text: markdown })
    expect(document.querySelector('.chat-copy-reply')).toBeNull()
    ctrl.handleStreamEvent(msg, { type: 'done', runId: 'r', durationMs: 900 })
    const button = document.querySelector<HTMLButtonElement>('.chat-copy-reply')!
    expect(button).toBeTruthy()
    writeText.mockRejectedValueOnce(new Error('denied'))
    button.click()
    await vi.waitFor(() => expect(button.textContent).toMatch(/复制失败|Copy failed/))
    button.click()
    await vi.waitFor(() => expect(button.textContent).toMatch(/已复制|Copied/))
    expect(writeText).toHaveBeenLastCalledWith(markdown)
    expect(document.querySelector('td')?.textContent).toBe('A')
  })

  it('preserves open <details> nodes, DOM identity, thinking blocks, and user scroll position during delta streaming', () => {
    const ctrl = new SidePanelChatController()
    ctrl.init()

    const list = byId('chat-messages')
    const msg = {
      id: 'a_stream_1',
      role: 'assistant' as const,
      text: '',
      thinking: '',
      tools: [],
      permissions: [],
      streaming: true,
      agentName: 'Mock Agent',
    }
    ;(ctrl as unknown as { messages: unknown[] }).messages.push(msg)

    // 1. Stream thinking + tool_call
    ctrl.handleStreamEvent(msg, { type: 'thinking', runId: 'r1', text: 'Planning step 1...' })
    ctrl.handleStreamEvent(msg, {
      type: 'tool_call',
      runId: 'r1',
      callId: 'call_42',
      name: 'browser_snapshot',
      input: { interactiveOnly: true },
    })

    const toolDetailsBefore = list.querySelectorAll<HTMLDetailsElement>('.chat-tool')[0]
    const stepsBefore = list.querySelector<HTMLDetailsElement>('.chat-steps')!
    expect(stepsBefore.querySelector('summary')?.textContent).toMatch(/读取页面|Read page/)
    const thinkingDetailsBefore = list.querySelectorAll<HTMLDetailsElement>('.chat-thinking')[0]
    expect(toolDetailsBefore).toBeDefined()
    expect(thinkingDetailsBefore).toBeDefined()

    // Simulate user expanding both <details> panels AND scrolling up to read earlier history
    stepsBefore.open = true
    toolDetailsBefore.open = true
    thinkingDetailsBefore.open = true
    setScrollMetrics(list, 1200, 300)
    list.scrollTop = 120 // far from bottom (> 48px threshold)

    // 2. Stream tool_result, more thinking, multiple delta tokens, and done
    ctrl.handleStreamEvent(msg, {
      type: 'tool_result',
      runId: 'r1',
      callId: 'call_42',
      output: 'Captured [e1] Submit',
      durationMs: 42,
    })
    ctrl.handleStreamEvent(msg, { type: 'thinking', runId: 'r1', text: ' done.' })
    ctrl.handleStreamEvent(msg, { type: 'delta', runId: 'r1', text: 'Found ' })
    ctrl.handleStreamEvent(msg, { type: 'delta', runId: 'r1', text: '**Submit** button.' })
    ctrl.handleStreamEvent(msg, { type: 'done', runId: 'r1', durationMs: 1200 })

    // 3. Verify exact DOM node identity & .open preservation across all streaming events
    const toolDetailsAfter = list.querySelectorAll<HTMLDetailsElement>('.chat-tool')[0]
    const thinkingDetailsAfter = list.querySelectorAll<HTMLDetailsElement>('.chat-thinking')[0]
    expect(toolDetailsAfter).toBe(toolDetailsBefore)
    expect(list.querySelector('.chat-steps')).toBe(stepsBefore)
    expect(stepsBefore.open).toBe(true)
    expect(toolDetailsAfter.open).toBe(true)
    expect(thinkingDetailsAfter).toBe(thinkingDetailsBefore)
    expect(thinkingDetailsAfter.open).toBe(true)

    // 4. Verify content updates landed cleanly
    const thinkingBody = list.querySelectorAll('.chat-thinking-body')[0]
    expect(thinkingBody.textContent).toBe('Planning step 1... done.')
    expect(toolDetailsAfter.textContent).not.toContain('Captured [e1] Submit')
    expect(toolDetailsAfter.textContent).toContain('42 ms')
    const chatBody = list.querySelectorAll('.chat-text')[0]
    expect(chatBody.innerHTML).toContain('<strong>Submit</strong>')

    // 5. Verify user scroll position was NOT hijacked while scrolled away from bottom
    expect(list.scrollTop).toBe(120)

    // 6. Verify sticky bottom scroll DOES follow when user is near the bottom
    list.scrollTop = 880 // 1200 - 880 - 300 = 20 <= 48
    ctrl.handleStreamEvent(msg, { type: 'delta', runId: 'r1', text: ' More.' })
    expect(list.scrollTop).toBe(1200)
  })

  it('persists conversations across controller restarts, switches/deletes history, and surfaces error attachment badge', async () => {
    const ctrl1 = new SidePanelChatController()
    ctrl1.init()

    const userMsg = {
      id: 'u_1',
      role: 'user' as const,
      text: 'Inspect checkout errors',
      thinking: '',
      tools: [],
      permissions: [],
    }
    const asstMsg = {
      id: 'a_1',
      role: 'assistant' as const,
      text: '',
      thinking: '',
      tools: [],
      permissions: [],
      streaming: true,
      agentName: 'Claude Code',
    }
    ;(ctrl1 as unknown as { messages: unknown[] }).messages.push(userMsg, asstMsg)
    ctrl1.handleStreamEvent(asstMsg, {
      type: 'session',
      runId: 'r1',
      agentId: 'claude-code',
      sessionId: 'sess_persisted_42',
      protocol: 'jsonl',
    })
    ctrl1.handleStreamEvent(asstMsg, { type: 'delta', runId: 'r1', text: 'Found 1 failed request.' })
    ctrl1.handleStreamEvent(asstMsg, { type: 'done', runId: 'r1', durationMs: 320 })
    ctrl1.persistCurrentConversation()

    // Simulate Side Panel reopening: new controller instance restores history & sessionId
    const ctrl2 = new SidePanelChatController()
    ctrl2.init()
    await ctrl2.restorePersistedConversations()

    const list = byId('chat-messages')
    const restoredTexts = list.querySelectorAll('.chat-text')
    expect(restoredTexts.length).toBe(1)
    expect(restoredTexts[0].innerHTML).toContain('Found 1 failed request.')
    expect((ctrl2 as unknown as { sessionId?: string }).sessionId).toBe('sess_persisted_42')

    const historyRow = byId('chat-history-row')
    expect(historyRow.hidden).toBe(false)

    // Start new conversation clears active messages while keeping stored history
    const savedId = (ctrl2 as unknown as { currentConvId: string }).currentConvId
    ctrl2.startNewConversation()
    expect(list.querySelectorAll('.chat-welcome').length).toBe(1)

    // Switch back restores messages cleanly
    ctrl2.switchConversation(savedId)
    expect(list.querySelectorAll('.chat-text')[0].innerHTML).toContain('Found 1 failed request.')

    // Page errors toggle surfaces badge count when errors exist
    ctrl2.onStateChanged('en', true, {
      errors: [{ tabId: 1, text: 'TypeError: boom' }],
      failedRequests: [{ tabId: 1, method: 'POST', status: 500, url: 'https://example.com/api' }],
    })
    const errBtn = byId('chat-err-toggle')
    expect(errBtn.style.display).toBe('')
    expect(errBtn.textContent).toContain('(2)')

    // Deleting the only conversation hides history bar and returns to welcome view
    ctrl2.deleteConversation(savedId)
    expect(historyRow.hidden).toBe(true)
    expect(list.querySelectorAll('.chat-welcome').length).toBe(1)
  })

  it('preserves batch gestures and scoped wait assertions when promoting successful chat tools', () => {
    const steps = [
      { action: 'check', target: '#agree' },
      { action: 'dblclick', target: '#view' },
      { action: 'assert_text', target: '#state', value: 'Ready' },
    ]
    const extracted = extractReplayStepsFromChatTools([
      { callId: 'a', name: 'mcp__browserpilot__browser_batch', input: { steps, clientId: 'ext_a' }, status: 'ok' },
      { callId: 'b', name: 'browser_wait', input: { selector: '#sku', expectedValue: 'test', tabId: 7 }, status: 'ok' },
      { callId: 'c', name: 'browser_wait', input: { selector: '#count', expectedText: '3', timeoutMs: 800 }, status: 'ok' },
      { callId: 'd', name: 'browser_scroll', input: { amount: 640, direction: 'up' }, status: 'ok' },
      { callId: 'e', name: 'browser_type', input: { target: '#password', text: 'sensitive' }, status: 'ok' },
    ])
    expect(extracted).toEqual([
      ...steps,
      { action: 'assert_value', target: '#sku', value: 'test' },
      { action: 'assert_text', target: '#count', value: '3', timeoutMs: 800 },
      { action: 'scroll', direction: 'up', amount: 640 },
    ])
    const unsafe = [...steps, { action: 'fill', target: '#password', value: 'sensitive' }]
    expect(extractReplayStepsFromChatTools([{ callId: 'f', name: 'browser_batch', input: { steps: unsafe }, status: 'ok' }])).toEqual([])
  })

  it('does not promote an interrupted or cancelled turn into a reusable shortcut', () => {
    const ctrl = new SidePanelChatController()
    ctrl.init()
    const msg = {
      id: 'stopped', role: 'assistant' as const, text: '', thinking: '', permissions: [], streaming: true,
      tools: [{ callId: 't', name: 'browser_click', input: { target: '#approve' }, status: 'ok' as const }],
    }
    const state = ctrl as unknown as { messages: unknown[]; stopCurrentRun(): void }
    state.messages.push(msg)
    state.stopCurrentRun()
    const list = byId('chat-messages')
    expect(list.querySelector('.chat-save-shortcut-btn')).toBeNull()
    expect(list.textContent).toContain('已停止')
    const failed = { ...msg, id: 'error', streaming: true, cancelled: false }
    state.messages.push(failed)
    ctrl.handleStreamEvent(failed, { type: 'error', runId: 'test', message: 'offline' })
    expect(list.textContent).toContain('offline')
    expect(list.querySelector('.chat-save-shortcut-btn')).toBeNull()
  })

  it('extracts replayable /shortcut steps from successful Chat tool calls while redacting passwords and renders save action on done', () => {
    const steps = extractReplayStepsFromChatTools([
      { callId: '1', name: 'mcp__browserpilot__browser_navigate', input: { url: 'https://app.example.com' }, status: 'ok' },
      { callId: '2', name: 'mcp__browserpilot__browser_fill', input: { target: '#email', value: 'alice@example.com' }, status: 'ok' },
      { callId: '3', name: 'browser_fill', input: { target: '#password', value: 'super-secret' }, status: 'ok' },
      { callId: '4', name: 'browser_click', input: { target: '#submit' }, status: 'ok' },
      { callId: '5', name: 'browser_click', input: { target: '#failed-btn' }, status: 'error' },
      { callId: '6', name: 'browser_snapshot', input: { viewportOnly: true }, status: 'ok' },
    ])

    expect(steps).toEqual([
      { action: 'navigate', url: 'https://app.example.com' },
      { action: 'fill', target: '#email', value: 'alice@example.com' },
      { action: 'click', target: '#submit' },
    ])

    const ctrl = new SidePanelChatController()
    ctrl.init()
    const list = byId('chat-messages')
    const msg = {
      id: 'a_sc_1',
      role: 'assistant' as const,
      text: '',
      thinking: '',
      tools: [],
      permissions: [],
      streaming: true,
    }
    ;(ctrl as unknown as { messages: unknown[] }).messages.push(msg)

    ctrl.handleStreamEvent(msg, {
      type: 'tool_call',
      runId: 'r_sc',
      callId: 'c1',
      name: 'mcp__browserpilot__browser_click',
      input: { target: '#login-btn' },
    })
    ctrl.handleStreamEvent(msg, {
      type: 'tool_result',
      runId: 'r_sc',
      callId: 'c1',
      output: 'Clicked',
    })
    // Still streaming -> save-as-shortcut button must NOT appear yet
    expect(list.querySelectorAll('.chat-save-shortcut-btn').length).toBe(0)

    ctrl.handleStreamEvent(msg, { type: 'done', runId: 'r_sc', text: 'Done!' })
    const stepsGroup = list.querySelector<HTMLDetailsElement>('.chat-steps')!
    expect(stepsGroup.open).toBe(false)
    expect(stepsGroup.querySelector('summary')?.textContent).toContain('已完成 1 步')
    expect(stepsGroup.previousElementSibling).toBe(list.querySelector('.chat-text'))
    const saveBtns = list.querySelectorAll('.chat-save-shortcut-btn')
    expect(saveBtns.length).toBe(1)
    expect(saveBtns[0].textContent).toContain('(1)')
  })

  it('opens the Agent permission selector menu and sends the chosen permissionMode to streamDaemonChat', async () => {
    const ctrl = new SidePanelChatController()
    ctrl.init()
    ;(ctrl as unknown as { connected: boolean }).connected = true
    vi.spyOn(chatApi, 'getActiveTabContext').mockResolvedValue({ tabId: 3, url: 'https://example.com' })
    const stream = vi.spyOn(chatApi, 'streamDaemonChat').mockResolvedValue()

    const toggle = byId<HTMLButtonElement>('chat-local-toggle')
    const menu = byId('chat-perm-menu')
    expect(ctrl.getPermissionMode()).toBe('browser-only')
    expect(toggle.classList.contains('mode-browser')).toBe(true)
    expect(menu.style.display).toBe('none')

    // Click pill -> opens 3-mode dropdown menu
    toggle.click()
    expect(menu.style.display).toBe('flex')
    const opts = Array.from(menu.querySelectorAll<HTMLButtonElement>('.perm-opt'))
    expect(opts).toHaveLength(3)
    expect(opts.map((o) => o.dataset.mode)).toEqual(['browser-only', 'ask', 'auto'])

    // Select 'ask' mode -> closes menu, updates chip state, and sends permissionMode: 'ask'
    opts[1].click()
    expect(menu.style.display).toBe('none')
    expect(ctrl.getPermissionMode()).toBe('ask')
    expect(toggle.classList.contains('mode-ask')).toBe(true)

    byId<HTMLTextAreaElement>('chat-input').value = 'Check local config'
    await (ctrl as unknown as { sendFromInput: () => Promise<void> }).sendFromInput()
    expect(stream).toHaveBeenLastCalledWith(
      expect.objectContaining({
        permissionMode: 'ask',
        allowLocalTools: true,
      }),
      expect.any(Function),
      expect.any(Object),
      'zh',
    )

    expect(stream.mock.calls.at(-1)?.[0]).not.toHaveProperty('tabGroup')

    // Switch to 'auto' mode -> marks danger/auto class and forwards permissionMode: 'auto'
    toggle.click()
    menu.querySelectorAll<HTMLButtonElement>('.perm-opt')[2].click()
    expect(ctrl.getPermissionMode()).toBe('auto')
    expect(toggle.classList.contains('mode-auto')).toBe(true)
    expect(toggle.classList.contains('danger')).toBe(true)

    byId<HTMLTextAreaElement>('chat-input').value = 'Run automated fix'
    await (ctrl as unknown as { sendFromInput: () => Promise<void> }).sendFromInput()
    expect(stream).toHaveBeenLastCalledWith(
      expect.objectContaining({
        permissionMode: 'auto',
        allowLocalTools: true,
      }),
      expect.any(Function),
      expect.any(Object),
      'zh',
    )
  })

  it('extracts and formats structured ask_question and AskUserQuestion payloads', () => {
    const agyPrompt = extractAgentQuestions({
      tools: [
        {
          callId: 'call_agy_1',
          name: 'Run ask_question',
          status: 'ok',
          input: {
            questions: [
              {
                question: '请选择举报理由',
                is_multi_select: false,
                options: [
                  '(Recommended) 其他内容（注明错版）',
                  '偏离话题',
                  '垃圾信息（推荐）',
                ],
              },
            ],
          },
        },
      ],
    })
    expect(agyPrompt).toEqual({
      callId: 'call_agy_1',
      questions: [
        {
          question: '请选择举报理由',
          multiSelect: false,
          options: [
            { index: 1, label: '其他内容（注明错版）', rawLabel: '(Recommended) 其他内容（注明错版）', recommended: true },
            { index: 2, label: '偏离话题', rawLabel: '偏离话题' },
            { index: 3, label: '垃圾信息', rawLabel: '垃圾信息（推荐）', recommended: true },
          ],
        },
      ],
    })
    expect(formatAgentQuestionReply(agyPrompt!, { 0: [1] })).toBe('[1] 其他内容（注明错版）')

    const claudePrompt = extractAgentQuestions({
      tools: [
        {
          callId: 'call_cc_1',
          name: 'AskUserQuestion',
          status: 'ok',
          input: {
            questions: [
              {
                header: 'Scope',
                question: 'Which checks should run?',
                multiSelect: true,
                options: [
                  { label: 'Unit tests', description: 'Fast vitest suite' },
                  { label: 'Typecheck', description: 'tsc --noEmit' },
                ],
              },
              {
                header: 'Target',
                question: 'Deploy after checks?',
                multiSelect: false,
                options: [{ label: 'Yes' }, { label: 'No' }],
              },
            ],
          },
        },
      ],
    })
    expect(claudePrompt?.questions).toHaveLength(2)
    expect(claudePrompt?.questions[0]).toMatchObject({
      header: 'Scope',
      multiSelect: true,
    })
    expect(claudePrompt?.questions[0].options[0]).toMatchObject({
      index: 1,
      label: 'Unit tests',
      description: 'Fast vitest suite',
    })
    expect(formatAgentQuestionReply(claudePrompt!, { 0: [2, 1], 1: [2] }, { 0: 'Also lint' })).toBe(
      '1. Which checks should run?\n   → [1] Unit tests; [2] Typecheck; Other: Also lint\n2. Deploy after checks?\n   → [2] No',
    )
  })

  it('renders an interactive QuestionCard for ask_question, cleans up pending status on done/restore, and sends clicked replies', async () => {
    const ctrl = new SidePanelChatController()
    ctrl.init()
    ;(ctrl as unknown as { connected: boolean }).connected = true
    vi.spyOn(chatApi, 'getActiveTabContext').mockResolvedValue({ tabId: 9, url: 'https://linux.do/t/topic/1' })
    const stream = vi.spyOn(chatApi, 'streamDaemonChat').mockResolvedValue()

    const msg: ChatMessage = {
      id: 'a_q_1',
      role: 'assistant',
      text: '',
      thinking: '',
      tools: [],
      permissions: [],
      streaming: true,
      agentName: 'Antigravity (ACP)',
    }
    ;(ctrl as unknown as { messages: ChatMessage[] }).messages.push(msg)

    // Tool arrives with empty input first, then receives structured questions on update
    ctrl.handleStreamEvent(msg, {
      type: 'tool_call',
      runId: 'r_q',
      callId: 'ask_1',
      name: 'Run ask_question',
      input: {},
    })
    ctrl.handleStreamEvent(msg, {
      type: 'tool_call',
      runId: 'r_q',
      callId: 'ask_1',
      name: 'Run ask_question',
      input: {
        questions: [
          {
            question: '请选择举报理由并确认提交',
            is_multi_select: false,
            options: ['(Recommended) 其他内容（错版交易帖）', '偏离话题', '垃圾信息'],
          },
        ],
      },
    })
    // While still streaming, QuestionCard must not appear yet
    const pending = byId('chat-pending')
    expect(pending.querySelector('.chat-question-card')).toBeNull()

    ctrl.handleStreamEvent(msg, { type: 'delta', runId: 'r_q', text: '已打开举报弹窗，请选择：' })
    // Simulate older daemon that sends `done` without an explicit tool_result for ask_question
    ctrl.handleStreamEvent(msg, { type: 'done', runId: 'r_q', durationMs: 800 })

    // Pending question tool must be resolved to 'ok' (never stuck as 未完成 or degraded to error on persist)
    expect(msg.tools[0].status).toBe('ok')
    expect(byId('chat-messages').textContent).not.toContain('未完成')

    // Persistence round-trip preserves 'ok' status
    ctrl.persistCurrentConversation()
    const stored = await readStoredConversations()
    expect(stored?.conversations[0].messages[0].tools[0].status).toBe('ok')

    // Interactive QuestionCard renders inside #chat-pending with clickable buttons + Recommended badge
    const card = pending.querySelector('.chat-question-card')!
    expect(card).toBeTruthy()
    const optBtns = Array.from(card.querySelectorAll<HTMLButtonElement>('.chat-q-opt'))
    expect(optBtns).toHaveLength(3)
    expect(optBtns[0].querySelector('.chat-q-label')?.textContent).toBe('其他内容（错版交易帖）')
    expect(optBtns[0].querySelector('.chat-q-rec')?.textContent).toBe('推荐')
    expect(optBtns[1].querySelector('.chat-q-rec')).toBeNull()

    const draft = byId<HTMLTextAreaElement>('chat-input')
    draft.value = '这条草稿暂时不要发出'
    optBtns[1].click()
    await vi.waitFor(() => expect(optBtns[1].getAttribute('aria-pressed')).toBe('true'))
    expect(stream).not.toHaveBeenCalled()
    optBtns[0].click()
    await vi.waitFor(() => expect(optBtns[0].getAttribute('aria-pressed')).toBe('true'))
    expect(optBtns[1].getAttribute('aria-pressed')).toBe('false')
    const submit = card.querySelector<HTMLButtonElement>('.chat-q-submit')!
    expect(submit.textContent).toContain('发送回答')
    submit.click()
    submit.click()
    await vi.waitFor(() => expect(stream).toHaveBeenCalledOnce())
    expect(stream.mock.calls[0][0].prompt).toBe('[1] 其他内容（错版交易帖）')
    expect(document.querySelector('.chat-answer dd')?.textContent).toBe('其他内容（错版交易帖）')
    expect(draft.value).toBe('这条草稿暂时不要发出')
    expect(pending.querySelector('.chat-question-card')).toBeNull()
  })

  it('does not interrupt typing, scopes number keys to the question and never auto-sends after composition', async () => {
    vi.spyOn(chatApi, 'fetchDetectedAgents').mockResolvedValue([])
    const stream = vi.spyOn(chatApi, 'streamDaemonChat').mockResolvedValue()
    const ctrl = new SidePanelChatController()
    ctrl.init()
    const input = byId<HTMLTextAreaElement>('chat-input')
    input.value = 'My draft'
    input.focus()
    ;(ctrl as unknown as { messages: ChatMessage[] }).messages.push({
      id: 'question', role: 'assistant', text: '', thinking: '', permissions: [], tools: [{
        callId: 'q', name: 'AskUserQuestion', status: 'ok', input: { questions: [
          { question: 'Format?', options: ['PDF', 'CSV'] }, { question: 'Label?' },
        ] },
      }],
    })
    ctrl.onStateChanged('zh', true)
    const pending = byId('chat-pending')
    expect(pending.querySelector('.chat-q-resume')).toBeTruthy()
    expect(document.activeElement).toBe(input)
    pending.querySelector<HTMLButtonElement>('.chat-q-resume')!.click()
    const sendKey = (target: Element, key: string, composing = false) =>
      target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, isComposing: composing }))
    await vi.waitFor(() => expect(document.activeElement?.className).toBe('chat-q-prompt'))
    sendKey(document.activeElement!, '2')
    await vi.waitFor(() => expect(pending.textContent).toContain('Label?'))
    const text = pending.querySelector<HTMLInputElement>('.chat-q-other-input')!
    text.focus()
    text.value = '清单'
    text.dispatchEvent(new Event('input', { bubbles: true }))
    await vi.waitFor(() => expect(pending.querySelector('.chat-q-review')?.textContent).toContain('CSV'))
    sendKey(text, 'Enter', true)
    expect(document.activeElement).toBe(text)
    sendKey(text, 'Enter')
    expect(document.activeElement).toBe(pending.querySelector('.chat-q-submit'))
    sendKey(document.activeElement!, 'Escape')
    await vi.waitFor(() => expect(document.activeElement).toBe(input))
    expect(input.value).toBe('My draft')
    expect(stream).not.toHaveBeenCalled()
  })

  it('offers a standalone draft for a non-resumable question and never sends the selected answer on its own', async () => {
    const ctrl = new SidePanelChatController()
    const stream = vi.spyOn(chatApi, 'streamDaemonChat').mockResolvedValue()
    vi.spyOn(chatApi, 'fetchDetectedAgents').mockResolvedValue([])
    ctrl.init()
    ;(ctrl as unknown as { messages: ChatMessage[] }).messages.push({
      id: 'unavailable', role: 'assistant', text: 'Choose a format', thinking: '', permissions: [],
      questionContext: null, tools: [{ name: 'AskUserQuestion', status: 'ok', callId: 'a', input: {
        questions: [{ question: '选择导出格式', options: ['PDF', 'CSV'] }],
      } }],
    })
    ctrl.onStateChanged('zh', true)
    const pending = byId('chat-pending')
    pending.querySelector<HTMLButtonElement>('.chat-q-opt')!.click()
    const button = pending.querySelector<HTMLButtonElement>('.chat-q-submit')!
    await vi.waitFor(() => expect(button.disabled).toBe(false))
    expect(button.textContent).toContain('放入草稿')
    expect(pending.textContent).toContain('原会话')
    button.click()
    const input = byId<HTMLTextAreaElement>('chat-input')
    await vi.waitFor(() => expect(input.value).toMatch(/选择导出格式[\s\S]*PDF/))
    expect(pending.querySelector('.chat-q-resume')).toBeTruthy()
    expect(stream).not.toHaveBeenCalled()
  })

  it('keeps unsent drafts and partially answered questions with their own chat only in memory', async () => {
    vi.spyOn(chatApi, 'fetchDetectedAgents').mockResolvedValue([])
    const stream = vi.spyOn(chatApi, 'streamDaemonChat').mockResolvedValue()
    const ctrl = new SidePanelChatController()
    ctrl.init()
    await ctrl.restorePersistedConversations()
    const state = ctrl as unknown as { messages: ChatMessage[]; currentConvId: string }
    state.messages.push({
      id: 'ask-1', role: 'assistant', text: 'Prepare an export', thinking: '', permissions: [],
      tools: [{ name: 'AskUserQuestion', status: 'ok', callId: 'q_one', input: { questions: [
        { question: 'Which format?', options: ['PDF', 'CSV'] },
        { question: 'Which fields?', options: ['Title', 'Status'], multiSelect: true },
      ] } }],
    })
    ctrl.persistCurrentConversation()
    const first = state.currentConvId
    ctrl.onStateChanged('zh', true)
    const draft = byId<HTMLTextAreaElement>('chat-input')
    const pending = byId('chat-pending')
    const click = (selector: string) => pending.querySelector<HTMLButtonElement>(selector)!.click()
    draft.value = 'do not send this draft'
    click('.chat-q-opt')
    await vi.waitFor(() => expect(pending.textContent).toContain('Which fields?'))
    click('.chat-q-opt')
    click('.chat-q-other-toggle')
    await vi.waitFor(() => expect(pending.querySelector('.chat-q-other-input')).toBeTruthy())
    const custom = pending.querySelector<HTMLInputElement>('.chat-q-other-input')!
    custom.value = 'private unsent note'
    custom.dispatchEvent(new Event('input', { bubbles: true }))
    await vi.waitFor(() => expect(pending.querySelector('.chat-q-review')?.textContent).toContain(custom.value))
    ctrl.startNewConversation()
    expect(draft.value).toBe('')
    expect(pending.childElementCount).toBe(0)
    draft.value = 'fresh scratch text'
    ctrl.switchConversation(first)
    expect(draft.value).toBe('do not send this draft')
    expect(pending.textContent).toContain('Which fields?')
    expect(pending.querySelector('.chat-q-opt[aria-pressed=true]')?.textContent).toContain('Title')
    expect(pending.querySelector<HTMLInputElement>('.chat-q-other-input')?.value).toBe(custom.value)
    ctrl.startNewConversation()
    expect(draft.value).toBe('fresh scratch text')
    ctrl.switchConversation(first)
    ctrl.deleteConversation(first)
    expect(draft.value).toBe('fresh scratch text')
    expect(pending.childElementCount).toBe(0)
    expect(JSON.stringify(await readStoredConversations())).not.toMatch(/scratch text|private unsent|do not send/)
    expect(stream).not.toHaveBeenCalled()
  })

  it('supports multi-select toggling and inline custom reply submission inside QuestionCard', async () => {
    const ctrl = new SidePanelChatController()
    ctrl.init()
    vi.spyOn(chatApi, 'fetchDetectedAgents').mockResolvedValue([
      {
        id: 'antigravity-acp',
        name: 'Antigravity',
        protocol: 'acp',
        command: 'agy',
        available: true,
        builtin: true,
        supportsResume: true,
        supportsPermissions: true,
      },
    ])
    vi.spyOn(chatApi, 'getActiveTabContext').mockResolvedValue({ tabId: 10, url: 'https://example.com' })
    const stream = vi.spyOn(chatApi, 'streamDaemonChat').mockResolvedValue()

    const msg: ChatMessage = {
      id: 'a_q_multi',
      role: 'assistant',
      text: 'Pick options',
      thinking: '',
      tools: [
        {
          callId: 'ask_multi',
          name: 'Run ask_question',
          status: 'ok',
          input: {
            questions: [
              {
                question: '选择要执行的步骤',
                is_multi_select: true,
                options: ['截图保存', '导出控制台报错', '继续提交表单'],
              },
            ],
          },
        },
      ],
      permissions: [],
      streaming: false,
    }
    ;(ctrl as unknown as { messages: ChatMessage[] }).messages.push(msg)
    // Simulate connecting after restoring a conversation with an unanswered ask_question
    ctrl.onStateChanged('zh', true)

    const pending = byId('chat-pending')
    const card = pending.querySelector('.chat-question-card')!
    expect(card).toBeTruthy()
    const optBtns = Array.from(card.querySelectorAll<HTMLButtonElement>('.chat-q-opt'))
    const submitBtn = card.querySelector<HTMLButtonElement>('.chat-q-submit')!
    expect(submitBtn.disabled).toBe(true)

    // Toggle two options and add custom text
    optBtns[0].click()
    optBtns[2].click()
    await vi.waitFor(() => expect(optBtns[0].classList.contains('is-selected')).toBe(true))
    expect(optBtns[0].getAttribute('aria-pressed')).toBe('true')
    expect(optBtns[2].classList.contains('is-selected')).toBe(true)
    expect(submitBtn.disabled).toBe(false)

    card.querySelector<HTMLButtonElement>('.chat-q-other-toggle')!.click()
    const input = await vi.waitFor(() => {
      const el = card.querySelector<HTMLInputElement>('.chat-q-other-input')
      expect(el).toBeTruthy()
      return el!
    })
    input.value = '顺便检查网络面板'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await new Promise((r) => setTimeout(r, 0))

    submitBtn.click()
    await vi.waitFor(() => expect(stream).toHaveBeenCalledOnce())
    expect(stream.mock.calls[0][0].prompt).toBe('[1] 截图保存\n[3] 继续提交表单\nOther: 顺便检查网络面板')
    expect(document.querySelector('.chat-answer dd')?.textContent).toBe('截图保存、继续提交表单、顺便检查网络面板')
    expect(pending.querySelector('.chat-question-card')).toBeNull()
  })

  it('presents multi-question prompts one question at a time, auto-advances on single-select, supports Back navigation, and strips redundant fallback text while active', async () => {
    const ctrl = new SidePanelChatController()
    ctrl.init()
    vi.spyOn(chatApi, 'fetchDetectedAgents').mockResolvedValue([
      {
        id: 'antigravity-acp',
        name: 'Antigravity',
        protocol: 'acp',
        command: 'agy',
        available: true,
        builtin: true,
        supportsResume: true,
        supportsPermissions: true,
      },
    ])
    vi.spyOn(chatApi, 'getActiveTabContext').mockResolvedValue({ tabId: 12, url: 'https://linux.do/t/topic/3202326' })
    const stream = vi.spyOn(chatApi, 'streamDaemonChat').mockResolvedValue()

    const questions = [
      {
        question: '你想把网站放到 Chrome 收藏夹的哪个位置？',
        is_multi_select: false,
        options: ['(Recommended) 新建文件夹', '按现有目录合并'],
      },
      {
        question: '书签名称希望用哪种格式？',
        is_multi_select: false,
        options: ['(Recommended) 网站名 - 特点简述', '仅保留网站名'],
      },
    ]
    const fallbackText = [
      '已提取 27 个网站。',
      '',
      '你想把网站放到 Chrome 收藏夹的哪个位置？',
      '- [1] (Recommended) 新建文件夹',
      '- [2] 按现有目录合并',
      '',
      '书签名称希望用哪种格式？',
      '- [1] (Recommended) 网站名 - 特点简述',
      '- [2] 仅保留网站名',
    ].join('\n')

    const msg: ChatMessage = {
      id: 'a_q_stepper',
      role: 'assistant',
      text: fallbackText,
      thinking: '',
      tools: [
        {
          callId: 'ask_stepper',
          name: 'Run ask_question',
          status: 'ok',
          input: { questions },
        },
      ],
      permissions: [],
      streaming: false,
    }

    const prompt = extractAgentQuestions(msg)!
    expect(stripRedundantQuestionFallback(fallbackText, prompt)).toBe('已提取 27 个网站。')

    ;(ctrl as unknown as { messages: ChatMessage[] }).messages.push(msg)
    ctrl.onStateChanged('zh', true)

    const list = byId('chat-messages')
    const pending = byId('chat-pending')
    const card = pending.querySelector('.chat-question-card')!
    expect(card).toBeTruthy()
    // Redundant option bullets are hidden in the bubble while QuestionCard is active, while intro prose remains
    const bubbleText = list.querySelector('.chat-text')?.textContent ?? ''
    expect(bubbleText).toContain('已提取 27 个网站。')
    expect(bubbleText).not.toContain('仅保留网站名')

    // Only Question 1 is visible initially (NOT stacked with Question 2)
    expect(card.textContent).toContain('问题 1 / 2')
    expect(card.textContent).toContain('你想把网站放到 Chrome 收藏夹的哪个位置？')
    expect(card.textContent).not.toContain('书签名称希望用哪种格式？')
    expect(card.querySelectorAll('.chat-q-opt')).toHaveLength(2)
    expect(card.querySelectorAll('.chat-q-step-pill')).toHaveLength(2)

    // Jumping to the last step never allows a partial answer.
    card.querySelectorAll<HTMLButtonElement>('.chat-q-step-pill')[1].click()
    await vi.waitFor(() => expect(card.textContent).toContain('问题 2 / 2'))
    card.querySelectorAll<HTMLButtonElement>('.chat-q-opt')[1].click()
    await vi.waitFor(() => expect(card.textContent).toContain('返回第 1 题'))
    expect(stream).not.toHaveBeenCalled()
    card.querySelector<HTMLButtonElement>('.chat-q-submit')!.click()
    await vi.waitFor(() => expect(card.textContent).toContain('问题 1 / 2'))
    // Clicking option [2] on Q1 auto-advances immediately to Q2 (does not submit yet)
    card.querySelectorAll<HTMLButtonElement>('.chat-q-opt')[1].click()
    await vi.waitFor(() => expect(card.textContent).toContain('问题 2 / 2'))
    expect(stream).not.toHaveBeenCalled()
    expect(card.textContent).toContain('书签名称希望用哪种格式？')
    expect(card.querySelector('.chat-q-prompt')?.textContent).not.toContain('你想把网站放到 Chrome 收藏夹的哪个位置？')
    expect(card.querySelector<HTMLDetailsElement>('.chat-q-review')?.open).toBe(false)
    expect(card.querySelectorAll('.chat-q-step-pill')[0].textContent).toBe('✓')

    // Clicking Back returns to Q1 with option [2] preserved as selected
    card.querySelector<HTMLButtonElement>('.chat-q-nav')!.click()
    await vi.waitFor(() => expect(card.textContent).toContain('问题 1 / 2'))
    expect(card.querySelectorAll('.chat-q-opt')[1].classList.contains('is-selected')).toBe(true)

    // Review and change the final answer before sending the whole set.
    card.querySelector<HTMLButtonElement>('.chat-q-submit')!.click()
    await vi.waitFor(() => expect(card.textContent).toContain('问题 2 / 2'))
    card.querySelectorAll<HTMLButtonElement>('.chat-q-opt')[0].click()
    await vi.waitFor(() => expect(card.querySelector('.chat-q-review')?.textContent).toContain('按现有目录合并'))
    expect(stream).not.toHaveBeenCalled()
    card.querySelector<HTMLButtonElement>('.chat-q-submit')!.click()
    await vi.waitFor(() => expect(stream).toHaveBeenCalledOnce())
    expect(stream.mock.calls[0][0].prompt).toBe(
      '1. 你想把网站放到 Chrome 收藏夹的哪个位置？\n   → [2] 按现有目录合并\n2. 书签名称希望用哪种格式？\n   → [1] 网站名 - 特点简述',
    )
    const review = document.querySelector('.chat-answer')!
    expect([...review.querySelectorAll('dt')].map(n => n.textContent)).toEqual(['你想把网站放到 Chrome 收藏夹的哪个位置？', '书签名称希望用哪种格式？'])
    expect([...review.querySelectorAll('dd')].map(n => n.textContent)).toEqual(['按现有目录合并', '网站名 - 特点简述'])
    expect(review.textContent).not.toMatch(/→|\[1\]|\[2\]/)
    expect(pending.querySelector('.chat-question-card')).toBeNull()
  })
})
