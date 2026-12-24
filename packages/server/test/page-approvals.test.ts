import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApprovalMode } from '@browserpilot/protocol'
import { executeInteractionTool } from '../src/tools/interaction.js'
import type { ToolDispatchContext } from '../src/tools/types.js'

function fixture(mode: ApprovalMode, trusted = false, label = 'Notes') {
  const ask = vi.fn(async (_input: unknown) => ({ approved: false }))
  const act = vi.fn()
  const tab = {
    tabId: 3,
    session: { transport: { getExtensionConfig: async () => ({
      approvalMode: mode, domainRules: { trustedDomains: trusted ? ['docs.example.com'] : [] },
    }) } },
    snapshots: { getRef: () => ({ name: label }) },
    page: {
      evaluate: async () => label,
      getUrlAndTitle: async () => ({ url: 'https://docs.example.com/example' }),
      requestActionApproval: ask, check: act, uncheck: act, fill: act, fillForm: act,
      click: async (_: string, options: { beforeActivate: () => Promise<void> }) => { await options.beforeActivate(); act() },
      tap: async (_: string, _timeout: number, beforeActivate: () => Promise<void>) => { await beforeActivate(); act() },
      type: act, pressKey: act, drag: act, mouseStroke: act, swipe: act, selectOption: act, uploadFiles: act,
    },
    runWithFeedback: async (run: () => Promise<unknown>) => ({
      result: await run(), feedback: { url: '', newConsoleErrors: [], newFailedRequests: [] },
    }),
  }
  const ctx = { resolveTab: async () => tab } as unknown as ToolDispatchContext
  return { ask, act, run: (name: string, args: Record<string, unknown>) => executeInteractionTool(ctx, name, args) }
}

describe('page confirmation settings', () => {
  beforeEach(() => { vi.stubEnv('BROWSERPILOT_APPROVAL_MODE', '') })
  afterEach(() => vi.unstubAllEnvs())

  const writes: [string, Record<string, unknown>][] = [
    ['browser_click', { target: 'e1' }],
    ['browser_fill', { target: 'e1', value: 'private-input' }],
    ['browser_fill_form', { fields: [{ target: 'e1', value: 'private-input' }] }],
    ['browser_type', { text: 'private-input' }],
    ['browser_press_key', { key: 'Enter' }],
    ['browser_check', { target: 'e1', checked: false }],
    ['browser_select_option', { target: 'e1', value: 'private-input' }],
    ['browser_drag', { fromTarget: 'e1', toTarget: 'e2' }],
    ['browser_drag', { points: [{ x: 1, y: 2 }, { x: 5, y: 6 }] }],
    ['browser_touch', { action: 'tap', target: 'e1' }],
    ['browser_touch', { action: 'swipe', fromTarget: 'e1', toTarget: 'e2' }],
    ['browser_upload_file', { target: 'e1', files: ['/private-input'] }],
  ]
  it.each(writes)('asks once before %s and stops on denial (%#)', async (name, args) => {
    const { ask, act, run } = fixture('strict')
    await expect(run(name, args)).rejects.toThrow(/denied/)
    expect(ask).toHaveBeenCalledOnce()
    expect(JSON.stringify(ask.mock.calls)).not.toContain('private-input')
    expect(act).not.toHaveBeenCalled()
  })

  it('executes an approved write once', async () => {
    const { ask, act, run } = fixture('strict')
    ask.mockResolvedValue({ approved: true })
    await run('browser_fill', { target: 'e1', value: 'private-input' })
    expect(ask).toHaveBeenCalledOnce()
    expect(act).toHaveBeenCalledOnce()
  })

  it.each(['off', 'high-risk', 'strict'] as const)('keeps individual payment and deletion checks on trusted sites in %s', async mode => {
    for (const label of ['立即支付', 'Delete account']) {
      const { ask, act, run } = fixture(mode, true, label)
      ask.mockResolvedValueOnce({ approved: true })
      await run('browser_click', { target: 'e1' })
      await expect(run('browser_click', { target: 'e1' })).rejects.toThrow(/denied/)
      expect(ask).toHaveBeenCalledTimes(2)
      expect(ask).toHaveBeenCalledWith(expect.objectContaining({ allowSiteTrust: false }))
      expect(act).toHaveBeenCalledOnce()
    }
  })

  it('keeps a trusted site exemption for regular risk prompts', async () => {
    const { ask, act, run } = fixture('high-risk', true, 'Publish now')
    await run('browser_click', { target: 'e1' })
    expect(ask).not.toHaveBeenCalled()
    expect(act).toHaveBeenCalledOnce()
  })

  it.each([['off', false], ['high-risk', false], ['strict', true]] as const)(
    'keeps normal form entry automatic in %s with trusted=%s', async (mode, trusted) => {
      const { ask, act, run } = fixture(mode, trusted)
      await run('browser_fill', { target: 'e1', value: 'ordinary value' })
      expect(ask).not.toHaveBeenCalled()
      expect(act).toHaveBeenCalledOnce()
    },
  )
})
