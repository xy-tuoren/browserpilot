import { findTestChrome } from '../../../scripts/test-chrome.js'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DirectCDPTransport, SessionManager, type BrowserPilotTab } from '@browserpilot/core'
import { launchManagedBrowser, type LaunchedBrowserHandle } from '../src/cli/launch.js'
import { executeTool } from '../src/tools.js'

describe.skipIf(!findTestChrome())('Review regressions: extension activity input redaction without Trace/GIF', () => {
  let browser: LaunchedBrowserHandle
  let transport: DirectCDPTransport
  let manager: SessionManager
  let server: http.Server
  let origin: string
  let tempHome: string
  const oldHome = process.env.BROWSERPILOT_HOME
  const oldApproval = process.env.BROWSERPILOT_APPROVAL_MODE
  const activity: Array<Record<string, unknown>> = []

  beforeAll(async () => {
    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-review-activity-'))
    process.env.BROWSERPILOT_HOME = tempHome
    process.env.BROWSERPILOT_APPROVAL_MODE = 'off'
    server = http.createServer((_req, res) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.end('<!doctype html><label for="credential">Credential</label><input id="credential" type="password"><input id="plain">')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    browser = await launchManagedBrowser({ headless: true, ephemeral: true })
    transport = await DirectCDPTransport.connect(browser.endpoint)
    // Exercise real CDP inputs while capturing the same bridge message consumed by the side panel.
    Object.assign(transport, {
      rpc: async (method: string, params?: Record<string, unknown>) => {
        if (method === 'extension.logActivity' && params) activity.push(params)
        return {}
      },
    })
    manager = new SessionManager(transport)
  }, 30_000)

  afterAll(async () => {
    manager?.dispose()
    await transport?.close()
    await browser?.close()
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
    if (tempHome) await fs.rm(tempHome, { recursive: true, force: true })
    if (oldHome === undefined) delete process.env.BROWSERPILOT_HOME
    else process.env.BROWSERPILOT_HOME = oldHome
    if (oldApproval === undefined) delete process.env.BROWSERPILOT_APPROVAL_MODE
    else process.env.BROWSERPILOT_APPROVAL_MODE = oldApproval
  })

  async function openTab(): Promise<BrowserPilotTab> {
    const tab = await manager.openTab({ url: origin })
    await tab.page.navigate(origin, { waitUntil: 'load' })
    return tab
  }

  async function call(tab: BrowserPilotTab, name: string, args: Record<string, unknown>) {
    const before = activity.length
    const result = await executeTool({ getManager: () => manager, listClients: () => [] }, name, { tabId: tab.tabId, ...args })
    expect(activity.length).toBe(before + 1)
    return { result, entry: activity[activity.length - 1] }
  }

  function expectRedacted(entry: Record<string, unknown>, secret: string) {
    expect(entry.detail).toContain('<REDACTED>')
    expect(entry.step).toBeUndefined()
    expect(JSON.stringify(entry)).not.toContain(secret)
  }

  it('redacts password fills addressed by snapshot refs and ordinary selectors', async () => {
    const tab = await openTab()
    const snapshot = await tab.snapshots.capture(tab.session)
    const ref = snapshot.text.match(/\[(e\d+)\][^\n]*Credential/)?.[1]
    expect(ref).toBeTruthy()
    for (const target of [ref!, '#credential']) {
      const secret = `SYNTHETIC_FILL_${target}`
      const { result, entry } = await call(tab, 'browser_fill', { target, value: secret })
      expect(result.isError).toBeUndefined()
      expect(await tab.locator('#credential').inputValue()).toBe(secret)
      expectRedacted(entry, secret)
    }
  })

  it('redacts targeted, focused, and closed-shadow password typing', async () => {
    const tab = await openTab()
    for (const target of ['#credential', undefined]) {
      const secret = `SYNTHETIC_TYPE_${target ?? 'focused'}`
      const { result, entry } = await call(tab, 'browser_type', { ...(target ? { target } : {}), text: secret })
      expect(result.isError).toBeUndefined()
      expectRedacted(entry, secret)
    }
    expect(await tab.locator('#credential').inputValue()).toContain('SYNTHETIC_TYPE_focused')
    await tab.page.evaluate(`(() => {
      const host = document.createElement('div'); document.body.prepend(host);
      const input = document.createElement('input'); input.type = 'password';
      host.attachShadow({ mode: 'closed' }).append(input); input.focus();
    })()`)
    const secret = 'SYNTHETIC_CLOSED_SECRET'
    const { result, entry } = await call(tab, 'browser_type', { text: secret })
    expect(result.isError).toBeUndefined()
    expectRedacted(entry, secret)
  })

  it.each(['browser_fill', 'browser_type'])('redacts %s when focus changes a plain input into a password', async (name) => {
    const tab = await openTab()
    await tab.page.evaluate(`document.querySelector('#plain').onfocus = function() { this.type = 'password' }`)
    const secret = `SYNTHETIC_DYNAMIC_${name}`
    const { result, entry } = await call(tab, name, {
      target: '#plain',
      ...(name === 'browser_fill' ? { value: secret } : { text: secret }),
    })
    expect(result.isError).toBeUndefined()
    expect(await tab.locator('#plain').inputValue()).toBe(secret)
    expectRedacted(entry, secret)
  })

  it('preserves ordinary fill and type workflow steps, including focused typing', async () => {
    const tab = await openTab()
    const filled = await call(tab, 'browser_fill', { target: '#plain', value: 'public value' })
    expect(filled.result.isError).toBeUndefined()
    expect(filled.entry.step).toEqual({ action: 'fill', target: '#plain', value: 'public value' })
    expect(filled.entry.detail).toContain('public value')
    const typed = await call(tab, 'browser_type', { target: '#plain', text: 'typed value' })
    expect(typed.result.isError).toBeUndefined()
    expect(typed.entry.step).toEqual({ action: 'type', target: '#plain', text: 'typed value' })
    const focused = await call(tab, 'browser_type', { text: 'focused value' })
    expect(focused.result.isError).toBeUndefined()
    expect(focused.entry.step).toEqual({ action: 'type', text: 'focused value' })
  })

  it('keeps failed input resolution redacted when no field was inspected', async () => {
    const tab = await openTab()
    const secret = 'SYNTHETIC_FAILED_SECRET'
    const { result, entry } = await call(tab, 'browser_fill', { target: '#missing', value: secret, timeoutMs: 0 })
    expect(result.isError).toBe(true)
    expectRedacted(entry, secret)
  })
})
