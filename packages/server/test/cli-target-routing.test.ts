import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DaemonClient } from '../src/client.js'
import { parseFlags, resolveCliTarget } from '../src/cli/args.js'
import { runDirectToolShortcutCommand } from '../src/cli/commands.js'

const shortcuts = [
  ['tabs'], ['tabs', 'read-all'], ['tabs', 'group'], ['tabs', 'ungroup'], ['tabs', 'organize'],
  ['find', 'submit'], ['gif', 'status'], ['shortcut', 'run', 'example'],
  ['shortcut', 'save', 'example', '--code', 'return 1'], ['schedule', 'run-now', 'example', '--headed'],
  ['memory', 'list'], ['frames'], ['open', 'https://example.invalid/'], ['close', '7'],
  ['navigate', 'https://example.invalid/'], ['goto', 'https://example.invalid/'], ['back'], ['forward'], ['reload'],
  ['snapshot'], ['markdown'], ['html'], ['click', '#go'], ['check', '#ok'], ['uncheck', '#ok'],
  ['select', '#option', 'one'], ['upload', '#file', '/unused/test.txt'], ['drag', '#a', '#b'],
  ['drag', '--points', '1,2;3,4'], ['tap', '#go'], ['swipe', '#a', '#b'], ['dialog', 'dismiss'],
  ['clipboard', 'read'], ['pdf'], ['init-script', 'list'], ['permissions', 'grant', 'clipboard-read'],
  ['locator', '#go'], ['fill-form', '[{"target":"#name","value":"Alice"}]'], ['handoff', 'Please check'],
  ['hover', '#go'], ['scroll', 'down'], ['wait', '--text', 'ready'], ['fill', '#name', 'Alice'],
  ['type', 'hello'], ['key', 'Enter'], ['screenshot'], ['labeled-screenshot'], ['console'],
  ['network'], ['styles', '#go'], ['react', '#go'], ['eval', 'document.title'], ['perf'],
  ['downloads', 'list'], ['record-actions', 'status'],
]

describe('CLI browser target routing', () => {
  afterEach(() => vi.restoreAllMocks())

  it.each(['client', 'browser', 'profile'])('forwards --%s through every direct shortcut', async (selector) => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const callTool = vi.fn(async (_name: string, _args?: Record<string, unknown>) => ({ content: [] }))
    const client = { callTool } as unknown as DaemonClient
    for (const command of shortcuts) {
      callTool.mockClear()
      const { positional, flags } = parseFlags([...command, `--${selector}`, 'browser-B', '--tab', '7', '-s', 'task-B'])
      await runDirectToolShortcutCommand(client, positional[0], positional, flags, resolveCliTarget(flags))
      expect(callTool, command.join(' ')).toHaveBeenCalledOnce()
      expect(callTool.mock.calls[0]?.[1], command.join(' ')).toMatchObject({
        clientId: 'browser-B', tabId: 7, sessionId: 'task-B',
      })
    }
  })

  it('preserves an explicit close tab operand instead of overwriting it with --tab', async () => {
    const callTool = vi.fn(async (_name: string, _args?: Record<string, unknown>) => ({ content: [] }))
    await runDirectToolShortcutCommand({ callTool } as unknown as DaemonClient, 'close', ['close', '42'], {}, {
      tabId: 7, clientId: 'browser-B', sessionId: 'task-B',
    })
    expect(callTool).toHaveBeenCalledWith('browser_close_tab', { tabId: 42, clientId: 'browser-B', sessionId: 'task-B' })
  })

  it('allows browserpilot close --tab <id> without a positional tabId and rejects non-numeric operands', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const callTool = vi.fn(async (_name: string, _args?: Record<string, unknown>) => ({ content: [] }))
    const parsed = parseFlags(['close', '--tab', '1652249536', '--client', 'browser-B', '-s', 'task-B'])
    await runDirectToolShortcutCommand(
      { callTool } as unknown as DaemonClient,
      'close',
      parsed.positional,
      parsed.flags,
      resolveCliTarget(parsed.flags),
    )
    expect(callTool).toHaveBeenCalledWith('browser_close_tab', {
      tabId: 1652249536,
      clientId: 'browser-B',
      sessionId: 'task-B',
    })

    callTool.mockClear()
    await expect(
      runDirectToolShortcutCommand({ callTool } as unknown as DaemonClient, 'close', ['close'], {}, {}),
    ).rejects.toThrow(/Usage: browserpilot close/)
    expect(callTool).not.toHaveBeenCalled()

    await expect(
      runDirectToolShortcutCommand({ callTool } as unknown as DaemonClient, 'close', ['close', 'not-a-tab'], {}, {
        tabId: 7,
      }),
    ).rejects.toThrow(/Invalid tabId/)
  })

  it('keeps status global and retains explicit selector precedence', async () => {
    const callTool = vi.fn(async (_name: string, _args?: Record<string, unknown>) => ({ content: [] }))
    await runDirectToolShortcutCommand({ callTool } as unknown as DaemonClient, 'status', ['status'], {}, { clientId: 'browser-B' })
    expect(callTool).toHaveBeenCalledWith('browser_status')
    expect(resolveCliTarget({ client: 'exact', browser: 'chrome', profile: 'work' }).clientId).toBe('exact')
    expect(resolveCliTarget({ browser: 'chrome', profile: 'work' }).clientId).toBe('chrome')
    expect(resolveCliTarget({})).toEqual({ tabId: undefined, sessionId: undefined, clientId: undefined })
    expect(resolveCliTarget({ 'tab-group': '调试8787看板' })).toEqual({
      tabId: undefined,
      sessionId: undefined,
      clientId: undefined,
      tabGroup: '调试8787看板',
    })
  })

  it('forwards --tab-group on direct commands without polluting tabs read-all filter when omitted', async () => {
    const callTool = vi.fn(async (_name: string, _args?: Record<string, unknown>) => ({ content: [] }))
    const client = { callTool } as unknown as DaemonClient
    const snapParsed = parseFlags(['snapshot', '--tab', '9', '--tab-group', '调试8787看板'])
    await runDirectToolShortcutCommand(client, 'snapshot', snapParsed.positional, snapParsed.flags, resolveCliTarget(snapParsed.flags))
    expect(callTool).toHaveBeenCalledWith('browser_snapshot', expect.objectContaining({
      tabId: 9,
      tabGroup: '调试8787看板',
    }))
  })
})
