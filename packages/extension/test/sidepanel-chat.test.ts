import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as chatApi from '../src/sidepanel/api.js'
import type { AgentStreamEvent } from '@browserpilot/protocol'
import {
  extractReplayStepsFromChatTools,
  renderMarkdownSafe,
  SidePanelChatController,
} from '../src/sidepanel/chat.js'

class FakeClassList {
  private set = new Set<string>()
  add(...tokens: string[]) {
    for (const t of tokens) if (t) this.set.add(t)
  }
  remove(...tokens: string[]) {
    for (const t of tokens) this.set.delete(t)
  }
  toggle(token: string, force?: boolean): boolean {
    if (force === true) {
      this.set.add(token)
      return true
    }
    if (force === false) {
      this.set.delete(token)
      return false
    }
    if (this.set.has(token)) {
      this.set.delete(token)
      return false
    }
    this.set.add(token)
    return true
  }
  contains(token: string): boolean {
    return this.set.has(token)
  }
  toString(): string {
    return Array.from(this.set).join(' ')
  }
  setFromString(raw: string): void {
    this.set = new Set(raw.split(/\s+/).filter(Boolean))
  }
}

class FakeNode {
  parentNode: FakeElement | null = null
  textContent = ''
  remove(): void {
    if (!this.parentNode) return
    const idx = this.parentNode.childNodes.indexOf(this)
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1)
    this.parentNode = null
  }
}

class FakeElement extends FakeNode {
  tagName: string
  id = ''
  value = ''
  placeholder = ''
  title = ''
  type = ''
  disabled = false
  selected = false
  open = false
  scrollTop = 0
  scrollHeight = 400
  clientHeight = 400
  style: Record<string, string> = {}
  dataset: Record<string, string> = {}
  classList = new FakeClassList()
  childNodes: FakeNode[] = []
  private _innerHTML = ''
  private listeners = new Map<string, Array<(ev: unknown) => void>>()

  constructor(tagName: string) {
    super()
    this.tagName = tagName.toUpperCase()
  }

  get className(): string {
    return this.classList.toString()
  }
  set className(val: string) {
    this.classList.setFromString(val)
  }

  get innerHTML(): string {
    return this._innerHTML
  }
  set innerHTML(val: string) {
    this._innerHTML = val
    this.childNodes = []
  }

  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) child.remove()
    child.parentNode = this
    this.childNodes.push(child)
    return child
  }

  append(...nodes: FakeNode[]): void {
    for (const n of nodes) this.appendChild(n)
  }

  insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
    if (child.parentNode) child.remove()
    child.parentNode = this
    if (!ref) {
      this.childNodes.push(child)
      return child
    }
    const idx = this.childNodes.indexOf(ref)
    if (idx < 0) this.childNodes.push(child)
    else this.childNodes.splice(idx, 0, child)
    return child
  }

  addEventListener(type: string, fn: (ev: unknown) => void): void {
    const arr = this.listeners.get(type) ?? []
    arr.push(fn)
    this.listeners.set(type, arr)
  }

  dispatchEvent(type: string, ev: unknown = {}): void {
    for (const fn of this.listeners.get(type) ?? []) fn(ev)
  }

  querySelectorAll(selector: string): FakeElement[] {
    const cls = selector.startsWith('.') ? selector.slice(1) : null
    const out: FakeElement[] = []
    const walk = (el: FakeElement) => {
      for (const child of el.childNodes) {
        if (child instanceof FakeElement) {
          if (cls ? child.classList.contains(cls) : child.tagName.toLowerCase() === selector.toLowerCase()) {
            out.push(child)
          }
          walk(child)
        }
      }
    }
    walk(this)
    return out
  }
}

describe('SidePanelChatController incremental DOM streaming', () => {
  const byId = new Map<string, FakeElement>()
  const prevGlobals: Record<string, unknown> = {}

  beforeEach(() => {
    byId.clear()
    const ids = [
      'chat-agent',
      'chat-refresh-agents',
      'chat-new',
      'chat-history-row',
      'chat-history',
      'chat-del-conv',
      'chat-ctx-toggle',
      'chat-err-toggle',
      'chat-perm-wrap',
      'chat-local-toggle',
      'chat-perm-icon',
      'chat-perm-menu',
      'chat-send',
      'chat-input',
      'chat-banner',
      'chat-slash-pop',
      'chat-attachments',
      'chat-messages',
      'chat-tab-badge',
    ]
    for (const id of ids) {
      const el = new FakeElement(
        id === 'chat-input'
          ? 'textarea'
          : id === 'chat-agent' || id === 'chat-history'
            ? 'select'
            : 'div',
      )
      el.id = id
      byId.set(id, el)
    }

    prevGlobals.document = (globalThis as Record<string, unknown>).document
    prevGlobals.window = (globalThis as Record<string, unknown>).window
    prevGlobals.localStorage = (globalThis as Record<string, unknown>).localStorage

    const storage = new Map<string, string>()
    ;(globalThis as Record<string, unknown>).localStorage = {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
    }
    ;(globalThis as Record<string, unknown>).window = {
      addEventListener: () => {},
    }
    ;(globalThis as Record<string, unknown>).document = {
      getElementById: (id: string) => byId.get(id) ?? null,
      createElement: (tag: string) => new FakeElement(tag),
      createTextNode: (text: string) => {
        const n = new FakeNode()
        n.textContent = text
        return n
      },
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
    ;(globalThis as Record<string, unknown>).document = prevGlobals.document
    ;(globalThis as Record<string, unknown>).window = prevGlobals.window
    ;(globalThis as Record<string, unknown>).localStorage = prevGlobals.localStorage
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
        id: 'saved-user', role: 'user' as const, text: 'Saved conversation', thinking: '', tools: [], permissions: [],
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
      await new Promise<void>((_resolve, reject) => { rejectStream = reject })
    })
    byId.get('chat-input')!.value = 'Old request'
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
    expect(byId.get('chat-messages')!.querySelectorAll('.chat-text')).toHaveLength(0)
  })

  it('escapes HTML safely in renderMarkdownSafe while formatting code blocks and bold text', () => {
    const html = renderMarkdownSafe('<script>alert(1)</script> **safe** `code`')
    expect(html).not.toContain('<script>')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).toContain('<strong>safe</strong>')
    expect(html).toContain('<code class="chat-inline-code">code</code>')
  })

  it('preserves open <details> nodes, DOM identity, thinking blocks, and user scroll position during delta streaming', () => {
    const ctrl = new SidePanelChatController()
    ctrl.init()

    const list = byId.get('chat-messages')!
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

    const toolDetailsBefore = list.querySelectorAll('.chat-tool')[0]
    const thinkingDetailsBefore = list.querySelectorAll('.chat-thinking')[0]
    expect(toolDetailsBefore).toBeDefined()
    expect(thinkingDetailsBefore).toBeDefined()

    // Simulate user expanding both <details> panels AND scrolling up to read earlier history
    toolDetailsBefore.open = true
    thinkingDetailsBefore.open = true
    list.scrollHeight = 1200
    list.clientHeight = 300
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
    const toolDetailsAfter = list.querySelectorAll('.chat-tool')[0]
    const thinkingDetailsAfter = list.querySelectorAll('.chat-thinking')[0]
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

    const list = byId.get('chat-messages')!
    const restoredTexts = list.querySelectorAll('.chat-text')
    expect(restoredTexts.length).toBe(1)
    expect(restoredTexts[0].innerHTML).toContain('Found 1 failed request.')
    expect((ctrl2 as unknown as { sessionId?: string }).sessionId).toBe('sess_persisted_42')

    const historyRow = byId.get('chat-history-row')!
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
    const errBtn = byId.get('chat-err-toggle')!
    expect(errBtn.style.display).toBe('')
    expect(errBtn.textContent).toContain('(2)')

    // Deleting the only conversation hides history bar and returns to welcome view
    ctrl2.deleteConversation(savedId)
    expect(historyRow.style.display).toBe('none')
    expect(list.querySelectorAll('.chat-welcome').length).toBe(1)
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
    const list = byId.get('chat-messages')!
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

    const toggle = byId.get('chat-local-toggle')!
    const menu = byId.get('chat-perm-menu')!
    expect(ctrl.getPermissionMode()).toBe('browser-only')
    expect(toggle.classList.contains('mode-browser')).toBe(true)
    expect(menu.style.display).toBe('none')

    // Click pill -> opens 3-mode dropdown menu
    toggle.dispatchEvent('click', {})
    expect(menu.style.display).toBe('flex')
    const opts = menu.querySelectorAll('.perm-opt')
    expect(opts).toHaveLength(3)
    expect(opts.map((o) => o.dataset.mode)).toEqual(['browser-only', 'ask', 'auto'])

    // Select 'ask' mode -> closes menu, updates chip state, and sends permissionMode: 'ask'
    opts[1].dispatchEvent('click', {})
    expect(menu.style.display).toBe('none')
    expect(ctrl.getPermissionMode()).toBe('ask')
    expect(toggle.classList.contains('mode-ask')).toBe(true)

    byId.get('chat-input')!.value = 'Check local config'
    await (ctrl as unknown as { sendFromInput: () => Promise<void> }).sendFromInput()
    expect(stream).toHaveBeenLastCalledWith(
      expect.objectContaining({
        permissionMode: 'ask',
        allowLocalTools: true,
        tabGroup: 'Check local config',
      }),
      expect.any(Function),
      expect.any(Object),
    )

    // Switch to 'auto' mode -> marks danger/auto class and forwards permissionMode: 'auto'
    toggle.dispatchEvent('click', {})
    menu.querySelectorAll('.perm-opt')[2].dispatchEvent('click', {})
    expect(ctrl.getPermissionMode()).toBe('auto')
    expect(toggle.classList.contains('mode-auto')).toBe(true)
    expect(toggle.classList.contains('danger')).toBe(true)

    byId.get('chat-input')!.value = 'Run automated fix'
    await (ctrl as unknown as { sendFromInput: () => Promise<void> }).sendFromInput()
    expect(stream).toHaveBeenLastCalledWith(
      expect.objectContaining({
        permissionMode: 'auto',
        allowLocalTools: true,
      }),
      expect.any(Function),
      expect.any(Object),
    )
  })
})
