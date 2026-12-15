import { Window } from 'happy-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as chatApi from '../src/sidepanel/api.js'
import type { AgentStreamEvent } from '@browserpilot/protocol'
import {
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
      <select id="chat-agent"></select>
      <button id="chat-refresh-agents" type="button"></button>
      <button id="chat-new" type="button"></button>
      <div id="chat-history-row" style="display:none">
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
      <div id="chat-page-bar"><span id="chat-tab-badge"></span></div>
    `
    setScrollMetrics(byId('chat-messages'), 400, 400)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await happyWin.happyDOM.close()
    for (const [k, v] of Object.entries(prevGlobals)) {
      ;(globalThis as Record<string, unknown>)[k] = v
    }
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
    vi.spyOn(chatApi, 'cancelAgentRun').mockResolvedValue()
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
    const thinkingDetailsBefore = list.querySelectorAll<HTMLDetailsElement>('.chat-thinking')[0]
    expect(toolDetailsBefore).toBeDefined()
    expect(thinkingDetailsBefore).toBeDefined()

    // Simulate user expanding both <details> panels AND scrolling up to read earlier history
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
    expect(toolDetailsAfter.open).toBe(true)
    expect(thinkingDetailsAfter).toBe(thinkingDetailsBefore)
    expect(thinkingDetailsAfter.open).toBe(true)

    // 4. Verify content updates landed cleanly
    const thinkingBody = list.querySelectorAll('.chat-thinking-body')[0]
    expect(thinkingBody.textContent).toBe('Planning step 1... done.')
    const toolDetailPre = list.querySelectorAll('.tool-detail')[0]
    expect(toolDetailPre.textContent).toContain('Captured [e1] Submit')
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
    expect(historyRow.style.display).toBe('flex')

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
    expect(historyRow.style.display).toBe('none')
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
        tabGroup: 'Check local config',
      }),
      expect.any(Function),
      expect.any(Object),
      'zh',
    )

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
})
