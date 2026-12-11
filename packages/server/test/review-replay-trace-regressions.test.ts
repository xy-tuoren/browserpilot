import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DirectCDPTransport, SessionManager, type BrowserPilotTab } from '@browserpilot/core'
import { launchManagedBrowser, type LaunchedBrowserHandle } from '../src/cli/launch.js'
import { runSingleReplayStep } from '../src/cli/replay.js'
import { executeTool } from '../src/tools.js'

describe('Review regressions: sensitive input recording and locator replay', () => {
  let browser: LaunchedBrowserHandle
  let transport: DirectCDPTransport
  let manager: SessionManager
  let server: http.Server
  let baseUrl: string
  let tempHome: string
  const prevHome = process.env.BROWSERPILOT_HOME
  const prevApproval = process.env.BROWSERPILOT_APPROVAL_MODE

  beforeAll(async () => {
    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-review-replay-'))
    process.env.BROWSERPILOT_HOME = tempHome
    process.env.BROWSERPILOT_APPROVAL_MODE = 'off'
    server = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      if (req.url === '/child') {
        res.end('<!doctype html><label for="credential">Credential</label><input id="credential" type="password"><input id="value" value="frame value"><p id="greeting">Frame greeting</p>')
        return
      }
      res.end(`<!doctype html><label for="credential">Credential</label><input id="credential" type="password">
        <input id="plain"><div id="host"></div>
        <iframe id="same" src="/child"></iframe><iframe id="cross" src="${baseUrl.replace('127.0.0.1', 'localhost')}/child"></iframe>
        <script>document.querySelector('#host').attachShadow({mode:'open'}).innerHTML = '<input id="credential" type="password"><input id="value" value="shadow value"><span id="greeting">Shadow greeting</span>';</script>`)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    browser = await launchManagedBrowser({ headless: true, ephemeral: true })
    transport = await DirectCDPTransport.connect(browser.endpoint)
    manager = new SessionManager(transport)
  }, 30_000)

  afterAll(async () => {
    manager?.dispose()
    await transport?.close()
    await browser?.close()
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
    if (tempHome) await fs.rm(tempHome, { recursive: true, force: true })
    if (prevHome === undefined) delete process.env.BROWSERPILOT_HOME
    else process.env.BROWSERPILOT_HOME = prevHome
    if (prevApproval === undefined) delete process.env.BROWSERPILOT_APPROVAL_MODE
    else process.env.BROWSERPILOT_APPROVAL_MODE = prevApproval
  })

  async function openTab(): Promise<BrowserPilotTab> {
    const tab = await manager.openTab({ url: 'about:blank' })
    await tab.page.navigate(baseUrl, { waitUntil: 'load' })
    return tab
  }

  it('keeps web tools usable while rejecting local navigation and already-open local documents', async () => {
    const tab = await openTab()
    const scoped = { accessPolicy: 'browser-only' as const, getManager: () => manager, listClients: () => [] }
    const webSnapshot = await executeTool(scoped, 'browser_snapshot', { tabId: tab.tabId })
    expect(webSnapshot.isError).not.toBe(true)
    expect(JSON.stringify(webSnapshot)).toContain('Credential')
    const localPath = path.join(tempHome, 'synthetic-private.html')
    await fs.writeFile(localPath, '<!doctype html><p>LOCAL_SYNTHETIC_SECRET_123</p>')
    const localUrl = pathToFileURL(localPath).href
    expect((await executeTool(scoped, 'browser_navigate', { tabId: tab.tabId, url: localUrl })).isError).toBe(true)
    expect((await tab.page.getUrlAndTitle()).url).toBe(`${baseUrl}/`)
    await tab.page.navigate(localUrl, { waitUntil: 'load' })
    for (const name of ['browser_snapshot', 'browser_evaluate']) {
      const result = await executeTool(scoped, name, { tabId: tab.tabId, ...(name === 'browser_evaluate' ? { expression: 'document.body.innerText' } : {}) })
      expect(result.isError).toBe(true)
      expect(JSON.stringify(result)).not.toContain('LOCAL_SYNTHETIC_SECRET_123')
    }
    const full = await executeTool({ getManager: () => manager, listClients: () => [] }, 'browser_snapshot', { tabId: tab.tabId })
    expect(full.isError).not.toBe(true)
    expect(JSON.stringify(full)).toContain('LOCAL_SYNTHETIC_SECRET_123')
  })

  it.each(['#credential', '#host >> #credential', '#same >> #credential', '#cross >> #credential'])(
    'redacts actual password fields addressed by %s without changing the entered value',
    async (target) => {
      const tab = await openTab()
      const secret = 'REVIEW_SYNTHETIC_SECRET_9z'
      const gifLabels: string[] = []
      tab.page.setGifHook({ isRecording: () => true, captureFrame: async (label) => { gifLabels.push(label) } })
      await tab.trace.start({ screenshots: false, snapshots: false })
      await tab.page.fill(target, secret)
      const stopped = await tab.trace.stop()
      expect(await tab.locator(target).inputValue()).toBe(secret)
      expect(stopped.data.steps[0].value).toBe('<REDACTED>')
      expect(JSON.stringify(stopped.data)).not.toContain(secret)
      expect(stopped.html).not.toContain(secret)
      expect(gifLabels.join('\n')).not.toContain(secret)
    },
  )

  it('redacts snapshot refs and targeted/focused typing but preserves ordinary input traces', async () => {
    const tab = await openTab()
    const snapshot = await tab.snapshots.capture(tab.session)
    const ref = snapshot.text.match(/\[(e\d+)\][^\n]*Credential/)?.[1]
    expect(ref).toBeTruthy()
    await tab.trace.start({ screenshots: false, snapshots: false })
    await tab.page.fill(ref!, 'REF_SECRET_123')
    await tab.page.type('#credential', 'TYPED_SECRET_456')
    await tab.page.type(null, 'FOCUSED_SECRET_789')
    await tab.page.fill('#plain', 'public value')
    const stopped = await tab.trace.stop()
    expect(stopped.data.steps.slice(0, 3).map((s) => s.value)).toEqual(['<REDACTED>', '<REDACTED>', '<REDACTED>'])
    expect(stopped.data.steps[3].value).toBe('public value')
    expect(stopped.html).not.toMatch(/REF_SECRET_123|TYPED_SECRET_456|FOCUSED_SECRET_789/)
  })

  it('redacts failed input actions before target metadata is available', async () => {
    const tab = await openTab()
    await tab.trace.start({ screenshots: false, snapshots: false })
    await expect(tab.page.fill('#missing', 'FAILED_SECRET_123', { timeoutMs: 0 })).rejects.toThrow()
    const stopped = await tab.trace.stop()
    expect(stopped.html).not.toContain('FAILED_SECRET_123')
  })

  it('redacts focused typing into a closed shadow tree', async () => {
    const tab = await openTab()
    await tab.page.evaluate(`(() => {
      const host = document.createElement('div');
      document.body.prepend(host);
      const input = document.createElement('input');
      input.type = 'password';
      host.attachShadow({ mode: 'closed' }).append(input);
      input.focus();
    })()`)
    await tab.trace.start({ screenshots: false, snapshots: false })
    await tab.page.type(null, 'CLOSED_SHADOW_SECRET_123')
    const stopped = await tab.trace.stop()
    expect(stopped.data.steps[0].value).toBe('<REDACTED>')
    expect(stopped.html).not.toContain('CLOSED_SHADOW_SECRET_123')
  })

  it.each(['fill', 'type'] as const)('redacts %s when focus changes a text input into a password field', async (action) => {
    const tab = await openTab()
    await tab.page.evaluate(`document.querySelector('#plain').onfocus = function() { this.type = 'password' }`)
    await tab.trace.start({ screenshots: false, snapshots: false })
    await tab.page[action]('#plain', 'DYNAMIC_PASSWORD_SECRET_123')
    const stopped = await tab.trace.stop()
    expect(await tab.locator('#plain').inputValue()).toBe('DYNAMIC_PASSWORD_SECRET_123')
    expect(stopped.data.steps[0].value).toBe('<REDACTED>')
    expect(stopped.html).not.toContain('DYNAMIC_PASSWORD_SECRET_123')
  })

  it.each(['#host', '#same', '#cross'])('replays text and value assertions through %s', async (prefix) => {
    const tab = await openTab()
    const caller = {
      callTool: (name: string, args: Record<string, unknown>) => executeTool({ getManager: () => manager, listClients: () => [] }, name, args),
    }
    const kind = prefix === '#host' ? 'Shadow' : 'Frame'
    await runSingleReplayStep(caller, { action: 'assert_text', target: `${prefix} >> #greeting`, value: `${kind} greeting` }, { tabId: tab.tabId })
    await runSingleReplayStep(caller, { action: 'assert_value', target: `${prefix} >> #value`, value: `${kind.toLowerCase()} value` }, { tabId: tab.tabId })
    await expect(runSingleReplayStep(caller, { action: 'assert_text', target: `${prefix} >> #greeting`, value: 'missing text' }, { tabId: tab.tabId })).rejects.toThrow('Assertion failed')
    const thrown = await caller.callTool('browser_evaluate', { tabId: tab.tabId, target: `${prefix} >> #value`, expression: 'function() { throw new Error("element evaluation failed") }' })
    expect(thrown.isError).toBe(true)
    expect(thrown.content[0].text).toContain('element evaluation failed')
    const asyncValue = await caller.callTool('browser_evaluate', { tabId: tab.tabId, target: `${prefix} >> #value`, expression: 'async function() { return this.value }' })
    expect(asyncValue.isError).toBeUndefined()
    expect(asyncValue.content[0].text).toBe(`${kind.toLowerCase()} value`)
  })
})
