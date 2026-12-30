import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DaemonClient } from '../src/client.js'
import { getBrowserPilotHomeDir } from '../src/config.js'
import { parseFlags, resolveCliTarget } from '../src/cli/args.js'
import { runDirectToolShortcutCommand } from '../src/cli/commands.js'
import { runExecCommand } from '../src/cli/daemon-browser.js'
import { executeContextTool, formatExecBrowserErrors } from '../src/tools/context.js'
import type { ToolDispatchContext } from '../src/tools/types.js'

const shortcuts = [
  ['tabs'], ['tabs', 'read-all'], ['tabs', 'group'], ['tabs', 'ungroup'], ['tabs', 'organize'],
  ['find', 'submit'], ['gif', 'status'], ['shortcut', 'run', 'example'],
  ['shortcut', 'save', 'example', '--code', 'return 1'], ['schedule', 'run-now', 'example', '--headed'],
  ['memory', 'list'], ['frames'], ['open', 'https://example.invalid/'], ['activate', '7'], ['close', '7'],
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

  it('allows browserpilot close --tab <id> without a positional tabId and rejects non-integer/invalid tabIds', async () => {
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

    const badFlag = parseFlags(['close', '--tab', 'abc'])
    expect(() => resolveCliTarget(badFlag.flags)).toThrow(/Invalid tabId/)

    await expect(
      runDirectToolShortcutCommand({ callTool } as unknown as DaemonClient, 'close', ['close', '1.5'], {}, {}),
    ).rejects.toThrow(/Invalid tabId/)
    expect(callTool).not.toHaveBeenCalled()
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

    callTool.mockClear()
    const noGroupParsed = parseFlags(['snapshot', '--tab', '9', '--no-group', '--tab-group', 'ignored'])
    await runDirectToolShortcutCommand(client, 'snapshot', noGroupParsed.positional, noGroupParsed.flags, resolveCliTarget(noGroupParsed.flags))
    expect(callTool).toHaveBeenCalledWith('browser_snapshot', expect.objectContaining({
      tabId: 9,
      noGroup: true,
    }))
    expect(callTool.mock.calls[0]?.[1]?.tabGroup).toBeUndefined()

    callTool.mockClear()
    const actGroupParsed = parseFlags(['activate', '--tab', '9', '--tab-group', '海外赞助配置'])
    await runDirectToolShortcutCommand(client, 'activate', actGroupParsed.positional, actGroupParsed.flags, resolveCliTarget(actGroupParsed.flags))
    expect(callTool).toHaveBeenCalledWith('browser_select_tab', expect.objectContaining({
      tabId: 9,
      tabGroup: '海外赞助配置',
    }))
  })

  it('routes default screenshot, labeled-screenshot, and pdf outputs into ~/.browserpilot/shots instead of cwd', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const callTool = vi.fn(async (_name: string, _args?: Record<string, unknown>) => ({ content: [] }))
    const client = { callTool } as unknown as DaemonClient
    const shotsDir = path.join(getBrowserPilotHomeDir(), 'shots')

    for (const [cmd, toolName, ext] of [
      ['screenshot', 'browser_screenshot', '.png'],
      ['labeled-screenshot', 'browser_labeled_screenshot', '.png'],
      ['pdf', 'browser_pdf', '.pdf'],
    ] as const) {
      callTool.mockClear()
      await runDirectToolShortcutCommand(client, cmd, [cmd], {}, {})
      const passedPath = String(callTool.mock.calls[0]?.[1]?.path ?? '')
      expect(callTool.mock.calls[0]?.[0]).toBe(toolName)
      expect(path.dirname(passedPath)).toBe(shotsDir)
      expect(passedPath.endsWith(ext)).toBe(true)
    }

    callTool.mockClear()
    await runDirectToolShortcutCommand(client, 'screenshot', ['screenshot', './custom.png'], {}, {})
    expect(callTool.mock.calls[0]?.[1]?.path).toBe('./custom.png')
  })

  it('forces a separate tab only with open --new, including when the flag precedes the URL', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const callTool = vi.fn(async (_name: string, _args?: Record<string, unknown>) => ({ content: [] }))
    const client = { callTool } as unknown as DaemonClient
    const url = 'https://example.test/orders?view=review'
    const { flags, positional } = parseFlags(['open', '--new', url])
    await runDirectToolShortcutCommand(client, 'open', positional, flags, resolveCliTarget(flags))
    expect(callTool).toHaveBeenCalledWith('browser_open_tab', expect.objectContaining({ url, reuse: false }))
  })

  it('supports open --json (pure JSON), open --background --no-group, and activate/focus commands', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const callTool = vi.fn(async (name: string, _args?: Record<string, unknown>) => {
      if (name === 'browser_open_tab') {
        return {
          content: [{ type: 'text', text: 'Opened and attached tab [123]: https://x.com/ ("X")' }],
          meta: { tabId: 123, url: 'https://x.com/', title: 'X' },
        }
      }
      return {
        content: [{ type: 'text', text: 'Selected and attached tab [42]: GitHub (https://github.com/)' }],
        meta: { tabId: 42, url: 'https://github.com/', title: 'GitHub' },
      }
    })
    const client = { callTool } as unknown as DaemonClient

    const openParsed = parseFlags(['open', 'https://x.com/', '--json', '--background', '--no-group', '--tab-group', 'ignored'])
    await runDirectToolShortcutCommand(
      client,
      'open',
      openParsed.positional,
      openParsed.flags,
      resolveCliTarget(openParsed.flags),
    )
    expect(callTool).toHaveBeenCalledWith(
      'browser_open_tab',
      expect.objectContaining({
        url: 'https://x.com/',
        active: false,
        background: true,
        noGroup: true,
        tabGroup: undefined,
      }),
    )
    expect(logSpy).toHaveBeenCalledOnce()
    expect(JSON.parse(String(logSpy.mock.calls[0]?.[0]))).toEqual({
      tabId: 123,
      url: 'https://x.com/',
      title: 'X',
    })

    logSpy.mockClear()
    callTool.mockClear()
    const actParsed = parseFlags(['activate', '--tab', '42', '--json'])
    await runDirectToolShortcutCommand(
      client,
      'activate',
      actParsed.positional,
      actParsed.flags,
      resolveCliTarget(actParsed.flags),
    )
    expect(callTool).toHaveBeenCalledWith('browser_select_tab', expect.objectContaining({ tabId: 42 }))
    expect(JSON.parse(String(logSpy.mock.calls[0]?.[0]))).toEqual({
      tabId: 42,
      url: 'https://github.com/',
      title: 'GitHub',
    })

    callTool.mockClear()
    const actUrlParsed = parseFlags(['focus', '--url', 'github.com'])
    await runDirectToolShortcutCommand(
      client,
      'focus',
      actUrlParsed.positional,
      actUrlParsed.flags,
      resolveCliTarget(actUrlParsed.flags),
    )
    expect(callTool).toHaveBeenCalledWith('browser_select_tab', expect.objectContaining({ urlContains: 'github.com' }))

    await expect(runDirectToolShortcutCommand(client, 'activate', ['activate'], {}, {})).rejects.toThrow(
      /Usage: browserpilot activate/,
    )
  })

  it('reads browserpilot exec code from -f -, standalone -, or piped non-TTY stdin and forwards --verbose-errors/--console', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    const callTool = vi.fn(async (_name: string, _args?: Record<string, unknown>) => ({
      content: [{ type: 'text', text: '(ok)' }],
    }))
    const client = { callTool } as unknown as DaemonClient

    // 1) Standalone `-` with `--tab`
    const dashParsed = parseFlags(['exec', '--tab', '55', '-'])
    expect(dashParsed.positional).toEqual(['exec', '-'])
    await runExecCommand(client, dashParsed.flags, resolveCliTarget(dashParsed.flags), dashParsed.positional, {
      isStdinTTY: true,
      readStdin: async () => 'console.log("from-dash")',
    })
    expect(callTool).toHaveBeenLastCalledWith(
      'browser_exec',
      expect.objectContaining({ code: 'console.log("from-dash")', tabId: 55 }),
    )

    // 2) `-f -` with `--verbose-errors`
    const fDashParsed = parseFlags(['exec', '-f', '-', '--verbose-errors'])
    expect(fDashParsed.flags.f).toBe('-')
    await runExecCommand(client, fDashParsed.flags, resolveCliTarget(fDashParsed.flags), fDashParsed.positional, {
      isStdinTTY: true,
      readStdin: async () => 'return 7',
    })
    expect(callTool).toHaveBeenLastCalledWith(
      'browser_exec',
      expect.objectContaining({ code: 'return 7', verboseErrors: true }),
    )

    // 3) Automatic non-TTY piped stdin with `--console`
    const pipeParsed = parseFlags(['exec', '--console'])
    await runExecCommand(client, pipeParsed.flags, resolveCliTarget(pipeParsed.flags), pipeParsed.positional, {
      isStdinTTY: false,
      readStdin: async () => 'return 9',
    })
    expect(callTool).toHaveBeenLastCalledWith(
      'browser_exec',
      expect.objectContaining({ code: 'return 9', verboseErrors: true }),
    )

    // 4) TTY with no code throws clear usage
    await expect(
      runExecCommand(client, {}, {}, ['exec'], { isStdinTTY: true, readStdin: async () => '' }),
    ).rejects.toThrow(/Provide code with -e/)
  })

  it('preserves the caller task for exec without overriding explicit or standalone sessions', async () => {
    const callTool = vi.fn(async () => ({ content: [{ type: 'text', text: '(ok)' }] }))
    const client = { callTool, toolOptions: { groupTask: 'thread:fixture' } } as unknown as DaemonClient
    const run = (sessionId?: string) => runExecCommand(client, { e: 'return 1' }, { sessionId })
    await run()
    expect(callTool).toHaveBeenLastCalledWith('browser_exec', expect.objectContaining({ sessionId: undefined }))
    await run('review')
    expect(callTool).toHaveBeenLastCalledWith('browser_exec', expect.objectContaining({ sessionId: 'review' }))
    client.toolOptions = undefined
    await run()
    expect(callTool).toHaveBeenLastCalledWith('browser_exec', expect.objectContaining({ sessionId: '1' }))
  })

  it('deduplicates, truncates, and suppresses noisy CSP browser errors by default on successful exec', async () => {
    const hugeCsp = `Executing inline event handler violates the following Content Security Policy directive: "${'x'.repeat(400)}"`
    const errors = [...Array.from({ length: 12 }, () => hugeCsp), 'TypeError: boom', 'TypeError: boom']

    const quiet = formatExecBrowserErrors(errors, { verbose: false })
    expect(quiet.total).toBe(14)
    expect(quiet.unique).toBe(2)
    expect(quiet.text).toBe('[Page console errors suppressed: 14 total, 2 unique — pass --verbose-errors to inspect]')

    const verbose = formatExecBrowserErrors(errors, { verbose: true })
    expect(verbose.text).toContain('Page console errors (14 total, 2 unique):')
    expect(verbose.text).toContain('(×12)')
    expect(verbose.text).toContain('- TypeError: boom (×2)')
    const firstBullet = verbose.text.split('\n')[1]
    // `- ` + <=240 chars + ` (×12)`
    expect(firstBullet.length).toBeLessThanOrEqual(252)

    const fakeCtx = {
      manager: {
        exec: vi.fn(async () => ({
          stdout: 'script-ok',
          durationMs: 12,
          uncaughtBrowserErrors: errors,
        })),
      },
      resolveTab: vi.fn(),
    } as unknown as ToolDispatchContext

    const defaultRes = await executeContextTool(fakeCtx, 'browser_exec', { code: 'console.log("script-ok")' })
    const defaultText = defaultRes?.content[0]?.text ?? ''
    expect(defaultText).toContain('script-ok')
    expect(defaultText).toContain('Page console errors suppressed: 14 total, 2 unique')
    expect(defaultText).not.toContain('Content Security Policy')

    const verboseRes = await executeContextTool(fakeCtx, 'browser_exec', {
      code: 'console.log("script-ok")',
      verboseErrors: true,
    })
    const verboseText = verboseRes?.content[0]?.text ?? ''
    expect(verboseText).toContain('Page console errors (14 total, 2 unique):')
    expect(verboseText).toContain('(×12)')
  })
})
