import fs from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DaemonClient } from '../src/client.js'
import { startMcpHttpServer, type RunningMcpHttpServer } from '../src/mcp.js'

type RequestBody = { name: string; args: Record<string, unknown>; batchAttempt?: string }

describe('MCP daemon retries through tools/call', () => {
  let home = ''
  let daemon: http.Server
  let mcp: RunningMcpHttpServer
  let calls: RequestBody[]
  let respond: (body: RequestBody, response: http.ServerResponse) => void
  let daemonPort: number
  const ok = (response: http.ServerResponse) => {
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ content: [{ type: 'text', text: 'completed' }] }))
  }

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'browserpilot-mcp-retry-'))
    vi.stubEnv('BROWSERPILOT_HOME', home)
    vi.stubEnv('BROWSERPILOT_DAEMON_URL', '')
    vi.stubEnv('BROWSERPILOT_DAEMON_TOKEN', '')
    calls = []
    respond = (_body, response) => ok(response)
    // A private HTTP fixture speaks the real daemon protocol; no Chrome or daemon process is used.
    daemon = http.createServer((request, response) => {
      if (request.url === '/api/health') {
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ ok: true, clients: [] }))
        return
      }
      let body = ''
      request.on('data', (chunk) => { body += String(chunk) })
      request.on('end', () => {
        const parsed = JSON.parse(body) as RequestBody
        calls.push(parsed)
        respond(parsed, response)
      })
    })
    await new Promise<void>((resolve) => daemon.listen(0, '127.0.0.1', resolve))
    daemonPort = (daemon.address() as AddressInfo).port
    mcp = await startMcpHttpServer({
      httpHost: '127.0.0.1', httpPort: 0, httpToken: 'mcp-test-token',
      daemonHost: '127.0.0.1', daemonPort, daemonToken: 'daemon-test-token', full: true,
    })
  })

  afterEach(async () => {
    await mcp?.close()
    if (daemon) await new Promise<void>((resolve) => daemon.close(() => resolve()))
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    if (home) await fs.rm(home, { recursive: true, force: true })
  })

  async function callTool(name: string, args: Record<string, unknown> = {}) {
    const response = await fetch(mcp.url, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer mcp-test-token', 'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })
    expect(response.status).toBe(200)
    const raw = await response.text()
    const data = raw.split('\n').find((line) => line.startsWith('data:'))?.slice(5).trim() ?? raw
    const packet = JSON.parse(data) as { error?: unknown; result: { isError?: boolean; structuredContent?: Record<string, unknown>; content: Array<{ text: string }> } }
    expect(packet.error).toBeUndefined()
    return packet.result
  }

  it.each([
    ['browser_wait', { selector: '#count', expectedExactText: '1' }],
    ['browser_find', { query: 'Orders', frame: 'iframe#east' }],
    ['browser_find', { query: 'Orders', includeIframes: false }],
    ['browser_handoff', { message: 'Choose the view', choices: ['A', 'B'] }],
    ['browser_shortcuts', { action: 'save', name: 'day', steps: [{ action: 'fill', target: '#day', inputName: 'day', datePreset: 'today' }] }],
    ['browser_batch', { steps: [{ action: 'click', target: '#submit' }, { action: 'assert_text_exact', target: '#count', value: '1' }] }],
  ] as const)('stops %s on an older daemon before it can ignore a required option', async (name, args) => {
    const executed: string[] = []
    respond = (body, res) => {
      if (res.req.url === '/api/tool' || res.req.url === '/api/tool/batch') {
        executed.push(body.name)
        return ok(res)
      }
      res.writeHead(404, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Not found' }))
    }
    const result = await callTool(name, args)
    expect(executed).toEqual([])
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toContain('browserpilot daemon restart')
    expect(calls).toHaveLength(1)
  })

  it.each([
    ['browser_click', { target: '#confirm' }],
    ['browser_batch', { steps: [{ action: 'click', target: '#confirm' }] }],
    ['browser_exec', { code: 'await click("#confirm")' }],
    ['browser_evaluate', { expression: 'document.querySelector("#confirm").click()' }],
    ['browser_cdp', { method: 'Page.navigate', params: { url: 'https://example.invalid/' } }],
    ['browser_console', { clear: true }],
    ['browser_network', { sinceLastCall: true }],
    ['browser_tabs_context', { action: 'organize' }],
  ])('does not replay %s after the daemon accepts the request but drops its response', async (name, args) => {
    let effects = 0
    respond = (_body, response) => { effects++; if (effects === 1) response.destroy(); else ok(response) }
    const result = await callTool(name as string, args as Record<string, unknown>)
    expect(effects).toBe(1)
    expect(calls).toHaveLength(1)
    expect(result.isError).toBe(true)
    expect(result.content[0].text).toMatch(/outcome unknown/i)
    expect(result.structuredContent).toMatchObject({ status: 'unknown', next: 'inspect' })
    expect(result.structuredContent).not.toHaveProperty('completed')
    expect(result.content[0].text).toMatch(/not retried|did not retry/i)
    expect(result.content[0].text).toMatch(/check.*page|inspect.*page/i)
  })

  it('recovers a tracked batch by reading only its receipt when delivery is uncertain', async () => {
    const route = { operationId: 'op_' + 'a'.repeat(24), clientId: 'cdp_12345678', tabId: 7, sessionId: 'flow' }
    respond = (body, response) => {
      if (body.args.steps !== undefined) { response.destroy(); return }
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({
        content: [{ type: 'text', text: 'Existing receipt' }],
        meta: { batchAttempt: calls[0].batchAttempt },
        structuredContent: { ...route, status: 'verified', completed: 2, total: 2, cached: true },
      }))
    }
    const result = await callTool('browser_batch', { ...route, steps: [
      { action: 'click', target: '#confirm' }, { action: 'assert_text', target: '#status', value: 'private result' },
    ] })
    expect(result.structuredContent).toMatchObject({ status: 'verified', completed: 2, cached: true })
    expect(calls).toHaveLength(2)
    expect(calls[0].batchAttempt).toBeTypeOf('string')
    expect(calls[1]).toEqual({ name: 'browser_batch', args: route })
    expect(calls.filter(({ args }) => args.steps !== undefined)).toHaveLength(1)
    expect(JSON.stringify(result)).not.toContain('private result')
  })

  it('does not credit a different delivery when the current attempt loses its reply', async () => {
    const operationId = 'op_' + 'b'.repeat(24)
    respond = (body, response) => {
      if (body.args.steps !== undefined) { response.destroy(); return }
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({
        content: [{ type: 'text', text: 'Other receipt' }], meta: { batchAttempt: 'someone-else' },
        structuredContent: { operationId, status: 'verified', completed: 1, total: 1, cached: true },
      }))
    }
    const result = await callTool('browser_batch', { operationId, steps: [{ action: 'click', target: '#confirm' }] })
    expect(result.isError).toBe(true)
    expect(result.structuredContent).toMatchObject({ status: 'unknown', reason: 'lost_response', operationId, next: 'poll' })
    expect(calls).toHaveLength(2)
    expect(calls[1].args).toEqual({ operationId })
  })

  it.each(['{"content":', '{}', 'null'])('reports an unknown outcome for an invalid action response %s', async (body) => {
    respond = (_body, response) => {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(body)
    }
    const result = await callTool('browser_click', { target: '#confirm' })
    expect(calls).toHaveLength(1)
    expect(result.isError).toBe(true)
    expect(result.content[0].text).toMatch(/outcome unknown/i)
  })

  it('does not follow a redirect after an action or mistake its failed connection for an unsent action', async () => {
    respond = (_body, response) => {
      response.writeHead(307, { Location: 'http://127.0.0.1:1/never-follow' })
      response.end()
    }
    const result = await callTool('browser_click', { target: '#confirm' })
    expect(calls).toHaveLength(1)
    expect(result.isError).toBe(true)
    expect(result.content[0].text).toMatch(/outcome unknown/i)
  })

  it('can retry a dropped receipt read without submitting any steps', async () => {
    const operationId = 'op_' + 'c'.repeat(24)
    respond = (_body, response) => { if (calls.length === 1) response.destroy(); else ok(response) }
    const result = await callTool('browser_batch', { operationId })
    expect(result.isError).not.toBe(true)
    expect(calls.map(body => body.args)).toEqual([{ operationId }, { operationId }])
  })

  it('preserves an unknown outcome if a receipt request cannot reach the original daemon', async () => {
    vi.spyOn(DaemonClient, 'connectOrStart').mockRejectedValue(new Error('Connection lost'))
    const result = await callTool('browser_batch', { operationId: 'op_' + 'd'.repeat(24) })
    expect(result.isError).toBe(true)
    expect(result.structuredContent).toMatchObject({ status: 'unknown', reason: 'operation_missing', next: 'inspect' })
    expect(result.structuredContent).not.toHaveProperty('completed')
    expect(calls).toHaveLength(0)
  })

  it('retries an explicitly safe snapshot once after a lost response', async () => {
    respond = (_body, response) => { if (calls.length === 1) response.destroy(); else ok(response) }
    const result = await callTool('browser_snapshot', { tabId: 7 })
    expect(calls).toHaveLength(2)
    expect(calls[1].args).toMatchObject({ tabId: 7, showDiffSinceLastCall: false })
    expect(result.isError).not.toBe(true)
    expect(result.content[0].text).toBe('completed')
  })

  it('bounds read retries and returns a tool error rather than a protocol error', async () => {
    respond = (_body, response) => response.destroy()
    const result = await callTool('browser_snapshot')
    expect(calls).toHaveLength(2)
    expect(result.isError).toBe(true)
    expect(result.content[0].text).not.toMatch(/outcome unknown/i)
  })

  it('retries connection setup before sending a mutating tool only once', async () => {
    const original = DaemonClient.connectOrStart.bind(DaemonClient)
    const connect = vi.spyOn(DaemonClient, 'connectOrStart')
      .mockRejectedValueOnce(new Error('ECONNRESET during health check'))
      .mockImplementation(original)
    const result = await callTool('browser_click', { target: '#confirm' })
    expect(connect).toHaveBeenCalledTimes(2)
    expect(calls).toHaveLength(1)
    expect(result.isError).not.toBe(true)
  })

  it('can retry an action when TCP refusal proves the request was never sent', async () => {
    const unused = http.createServer()
    await new Promise<void>((resolve) => unused.listen(0, '127.0.0.1', resolve))
    const closedPort = (unused.address() as AddressInfo).port
    await new Promise<void>((resolve) => unused.close(() => resolve()))
    vi.spyOn(DaemonClient, 'connectOrStart')
      .mockResolvedValueOnce(new DaemonClient({ host: '127.0.0.1', port: closedPort, token: 'test' }))
      .mockResolvedValue(new DaemonClient({ host: '127.0.0.1', port: daemonPort, token: 'daemon-test-token' }))
    const result = await callTool('browser_click', { target: '#confirm' })
    expect(calls).toHaveLength(1)
    expect(result.isError).not.toBe(true)
  })

  it('does not retry a completed tool error or claim its result is unknown', async () => {
    respond = (_body, response) => {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ isError: true, content: [{ type: 'text', text: 'Element not found' }] }))
    }
    const result = await callTool('browser_click', { target: '#missing' })
    expect(calls).toHaveLength(1)
    expect(result).toMatchObject({ isError: true, content: [{ text: 'Element not found' }] })
  })

  it('refreshes an unauthorized connection without replaying an accepted action', async () => {
    let effects = 0
    respond = (_body, response) => {
      if (calls.length === 1) {
        response.writeHead(401, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ error: 'Unauthorized' }))
      } else { effects++; ok(response) }
    }
    const result = await callTool('browser_click', { target: '#confirm' })
    expect(calls).toHaveLength(2)
    expect(effects).toBe(1)
    expect(result.isError).not.toBe(true)
  })

  it('reports a definitive request rejection without retrying it or claiming an unknown outcome', async () => {
    respond = (_body, response) => {
      response.writeHead(413, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ error: 'Request body too large' }))
    }
    const result = await callTool('browser_exec', { code: 'return 1' })
    expect(calls).toHaveLength(1)
    expect(result.isError).toBe(true)
    expect(result.content[0].text).toContain('Request body too large')
    expect(result.content[0].text).not.toMatch(/outcome unknown/i)
  })
})
