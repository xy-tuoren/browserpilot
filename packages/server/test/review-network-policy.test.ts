import { describe, expect, it, vi } from 'vitest'
import type { BrowserPilotTab } from '@browserpilot/core'
import { executeDevToolsTool } from '../src/tools/devtools.js'
import type { ToolDispatchContext } from '../src/tools/types.js'

describe('review: browser-only response body access', () => {
  function fixture(url?: string, accessPolicy: ToolDispatchContext['accessPolicy'] = 'browser-only') {
    const getResponseBody = vi.fn(async () => ({ body: 'response-content', base64Encoded: false }))
    const tab = { network: {
      getRequests: () => url ? [{ requestId: 'request-1', url, method: 'GET', status: 200 }] : [],
      getResponseBody,
    } } as unknown as BrowserPilotTab
    const ctx = { accessPolicy, resolveTab: async () => tab } as ToolDispatchContext
    return { ctx, getResponseBody }
  }

  it.each([undefined, 'file:///private/daemon.json'])('rejects uncaptured or local response bodies: %s', async (url) => {
    const f = fixture(url)
    await expect(executeDevToolsTool(f.ctx, 'browser_network', { requestId: 'request-1' })).rejects.toThrow('unavailable')
    expect(f.getResponseBody).not.toHaveBeenCalled()
  })

  it('keeps web response bodies available in the scoped session', async () => {
    const f = fixture('https://example.com/data')
    const result = await executeDevToolsTool(f.ctx, 'browser_network', { requestId: 'request-1' })
    expect(JSON.stringify(result)).toContain('response-content')
    expect(f.getResponseBody).toHaveBeenCalledWith('request-1')
  })

  it('preserves full-access response lookup without a buffered entry', async () => {
    const f = fixture(undefined, 'full')
    expect(JSON.stringify(await executeDevToolsTool(f.ctx, 'browser_network', { requestId: 'request-1' }))).toContain('response-content')
  })
})
