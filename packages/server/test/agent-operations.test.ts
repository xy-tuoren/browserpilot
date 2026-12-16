import type { SessionManager } from '@browserpilot/core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { executeTool, type ToolRuntimeContext } from '../src/tools.js'

// A browser-free fixture lets us age receipts and issue hundreds of observations deterministically.
function connection() {
  const assertLocator = vi.fn(async () => {})
  const tab = {
    tabId: 1,
    session: { takeoverSignal: new AbortController().signal, showActivity: vi.fn() },
    page: { navigationToken: Symbol(), assertLocator },
    snapshots: { capture: async () => ({ text: 'private page', totalRefs: 0, isDiff: false }) },
    runWithFeedback: async (fn: () => Promise<void>) => {
      await fn()
      return { feedback: { url: 'https://example.test/', dialogs: [], openedTabs: [], newConsoleErrors: [], newFailedRequests: [] } }
    },
  }
  const resolveActiveTab = vi.fn(async () => tab)
  const manager = { resolveActiveTab, getTransport: () => ({}) } as unknown as SessionManager
  const ctx: ToolRuntimeContext = { getManager: () => manager, listClients: () => [] }
  const observe = async () => (await executeTool(ctx, 'browser_snapshot')).structuredContent!.operationId!
  const steps = [{ action: 'assert_text', target: '#private', value: 'private text' }]
  const run = (operationId: string) => executeTool(ctx, 'browser_batch', { operationId, steps, returnSnapshot: false })
  const read = (operationId: string) => executeTool(ctx, 'browser_batch', { operationId })
  return { observe, run, read, assertLocator, resolveActiveTab, ctx, tab }
}

describe('agent operation lifecycle', () => {
  afterEach(() => { vi.restoreAllMocks() })

  it('rejects expired observations and expired results without reopening the tab or resending the steps', async () => {
    const { observe, run, read, assertLocator, resolveActiveTab } = connection()
    const ready = await observe()
    const done = await observe()
    expect((await run(done)).structuredContent?.status).toBe('verified')
    resolveActiveTab.mockClear()
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 30 * 60_000)
    for (const operationId of [ready, done]) {
      expect((await read(operationId)).structuredContent).toMatchObject({ status: 'unknown', next: 'inspect' })
      expect((await run(operationId)).structuredContent?.reason).toBe('operation_missing')
    }
    expect(resolveActiveTab).not.toHaveBeenCalled()
    expect(assertLocator).toHaveBeenCalledTimes(1)
  })

  it('discards unused IDs first and keeps replays and status lookups free of page or plan data', async () => {
    const { observe, run, read, resolveActiveTab } = connection()
    const done = await observe()
    await run(done)
    const unused = await observe()
    let current = unused
    for (let i = 0; i < 511; i++) current = await observe()
    resolveActiveTab.mockClear()
    expect((await run(unused)).structuredContent?.reason).toBe('operation_missing')
    expect((await read(current)).structuredContent?.status).toBe('ready')
    for (const result of [await run(done), await read(done)]) {
      expect(result.structuredContent).toMatchObject({ status: 'verified', completed: 1, cached: true })
      expect(JSON.stringify(result)).not.toContain('private')
    }
    expect(resolveActiveTab).not.toHaveBeenCalled()
  })

  it('keeps a live claim across expiry and isolates policy scopes on the same connection', async () => {
    const { observe, run, read, assertLocator, ctx } = connection()
    const operationId = await observe()
    const other = await executeTool({ ...ctx, accessPolicy: 'browser-only' }, 'browser_batch', { operationId })
    expect(other.structuredContent?.reason).toBe('operation_missing')
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    assertLocator.mockImplementationOnce(() => blocked)
    const active = run(operationId)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31 * 60_000)
    try {
      expect((await read(operationId)).structuredContent).toMatchObject({ status: 'running', currentStep: 1 })
      expect((await run(operationId)).structuredContent).toMatchObject({ status: 'running', cached: true })
    } finally {
      release()
    }
    expect((await active).structuredContent?.status).toBe('verified')
    expect((await read(operationId)).structuredContent?.status).toBe('verified')
    expect(assertLocator).toHaveBeenCalledTimes(1)
  })

  it('checks the entire plan before starting and permits a corrected request on the unused ID', async () => {
    const { observe, run, read, ctx, resolveActiveTab } = connection()
    const operationId = await observe()
    resolveActiveTab.mockClear()
    const rejected = await executeTool(ctx, 'browser_batch', { operationId, steps: [
      { action: 'click', target: 'button' }, { action: 'assert_value', target: '#missing' },
    ] })
    expect(rejected.structuredContent).toMatchObject({ status: 'rejected', completed: 0 })
    expect((await read(operationId)).structuredContent?.status).toBe('ready')
    expect(resolveActiveTab).not.toHaveBeenCalled()
    expect((await run(operationId)).structuredContent?.status).toBe('verified')
  })

  it('lets a cancellation arrive before delivery and preserves an already verified result', async () => {
    const { observe, run, read, ctx, assertLocator, resolveActiveTab } = connection()
    const id = await observe()
    const cancel = (operationId: string) => executeTool(ctx, 'browser_batch', { operationId, cancel: true })
    resolveActiveTab.mockClear()
    expect((await cancel(id)).structuredContent).toMatchObject({ status: 'cancelled', completed: 0 })
    const late = await run(id)
    expect(late.isError).toBe(true)
    expect(late.structuredContent?.status).toBe('cancelled')
    expect((await read(id)).structuredContent?.status).toBe('cancelled')
    expect(resolveActiveTab).not.toHaveBeenCalled()
    const done = await observe()
    await run(done)
    expect((await cancel(done)).structuredContent).toMatchObject({ status: 'verified', completed: 1 })
    expect(assertLocator).toHaveBeenCalledTimes(1)
  })

  it('rejects mixed cancellation and execution without consuming the ID', async () => {
    const { observe, run, read, ctx, assertLocator } = connection()
    const operationId = await observe()
    const steps = [{ action: 'assert_text', target: '#status', value: 'Ready' }]
    for (const args of [{ cancel: true, steps }, { operationId, cancel: true, steps }, { operationId, cancel: true, resumeFrom: 1 }]) {
      const res = await executeTool(ctx, 'browser_batch', args)
      expect(res.structuredContent?.status).toBe('rejected')
    }
    expect((await read(operationId)).structuredContent?.status).toBe('ready')
    expect(assertLocator).not.toHaveBeenCalled()
    expect((await run(operationId)).structuredContent?.status).toBe('verified')
  })

  it('checks the live tab attachment again before dispatching a nested step', async () => {
    const { observe, run, tab, assertLocator, resolveActiveTab } = connection()
    const operationId = await observe()
    const other = { ...tab, page: { ...tab.page, navigationToken: Symbol() } }
    resolveActiveTab.mockResolvedValueOnce(tab).mockResolvedValueOnce(other)
    const result = await run(operationId)
    expect(assertLocator).not.toHaveBeenCalled()
    expect(result.structuredContent).toMatchObject({ completed: 0, reason: 'page_changed', next: 'observe' })
  })

  it('does not report zero progress for an old operation when its original browser is unavailable', async () => {
    const { observe, run, ctx } = connection()
    const operationId = await observe()
    expect((await run(operationId)).structuredContent?.completed).toBe(1)
    const disconnected = { ...ctx, getManager: () => { throw new Error('No browsers connected') } }
    const result = await executeTool(disconnected, 'browser_batch', { operationId })
    expect(result.structuredContent).toMatchObject({ status: 'unknown', reason: 'operation_missing', next: 'inspect' })
    expect(result.structuredContent).not.toHaveProperty('completed')
  })
})
