import { findTestChrome } from '../../../scripts/test-chrome.js'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DirectCDPTransport, SessionManager, type BrowserPilotTab } from '@browserpilot/core'
import { formatStepsAsCode } from '@browserpilot/protocol'
import { launchManagedBrowser, type LaunchedBrowserHandle } from '../src/cli/launch.js'
import { runSingleReplayStep } from '../src/cli/replay.js'
import { executeTool } from '../src/tools.js'
import { runCli } from './helpers/cli.js'

describe.skipIf(!findTestChrome())('Review regressions: sensitive input recording and locator replay', { timeout: 15_000 }, () => {
  let browser: LaunchedBrowserHandle
  let transport: DirectCDPTransport
  let manager: SessionManager
  let server: http.Server
  let baseUrl: string
  let tempHome: string
  let sku = 'expected'
  const prevHome = process.env.BROWSERPILOT_HOME
  const prevApproval = process.env.BROWSERPILOT_APPROVAL_MODE

  beforeAll(async () => {
    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-review-replay-'))
    process.env.BROWSERPILOT_HOME = tempHome
    process.env.BROWSERPILOT_APPROVAL_MODE = 'off'
    server = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      if (req.url === '/sku') {
        res.end(`<!doctype html><input id="sku" value="${sku}">`)
        return
      }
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

  it('never navigates a different tab when a standalone CLI replay names a missing tab', async () => {
    const flow = path.join(tempHome, 'target.json')
    await fs.writeFile(flow, JSON.stringify([{ action: 'navigate', url: baseUrl + '/wrong-target' }]))
    const before = (await manager.listTabs()).map((t) => t.url)
    const result = await runCli(tempHome, ['run', flow, '--cdp', browser.endpoint, '--tab', '999999'])
    expect((await manager.listTabs()).map((t) => t.url)).toEqual(before)
    expect(result).toMatchObject({ code: 1, stderr: expect.stringMatching(/tab.*999999/i) })
  }, 10_000)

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
    await expect(runSingleReplayStep(caller, { action: 'assert_text', target: `${prefix} >> #greeting`, value: 'missing text', timeoutMs: 150 }, { tabId: tab.tabId })).rejects.toThrow('Assertion failed')
    const thrown = await caller.callTool('browser_evaluate', { tabId: tab.tabId, target: `${prefix} >> #value`, expression: 'function() { throw new Error("element evaluation failed") }' })
    expect(thrown.isError).toBe(true)
    expect(thrown.content[0].text).toContain('element evaluation failed')
    const asyncValue = await caller.callTool('browser_evaluate', { tabId: tab.tabId, target: `${prefix} >> #value`, expression: 'async function() { return this.value }' })
    expect(asyncValue.isError).toBeUndefined()
    expect(asyncValue.content[0].text).toBe(`${kind.toLowerCase()} value`)
  })

  it('masks password assertions just like fills before exposing recorded or exported steps', async () => {
    const tab = await openTab()
    await tab.page.fill('#credential', 'LOCAL_FIXTURE_PASSWORD')
    await tab.actionRecorder.start()
    await tab.actionRecorder.setAssertMode(true)
    await tab.page.click('#credential')
    const result = await tab.actionRecorder.stop()
    expect(result.steps.find((s) => s.action === 'assert_value')?.value === '<REDACTED_PASSWORD>').toBe(true)
    expect(JSON.stringify(result).includes('LOCAL_FIXTURE_PASSWORD')).toBe(false)
  })

  it('runs recorded batch operations and checks the actual element instead of matching text anywhere', async () => {
    const tab = await openTab()
    await tab.page.evaluate(`document.body.innerHTML = '<input type="checkbox" checked id="agree"><input id="opt" type="checkbox"><button id="open">Open</button><p id="out">idle</p><p>opened</p>'
      document.querySelector('#open').ondblclick = () => { document.querySelector('#out').textContent = 'opened' }`)
    const batch = (steps: unknown[]) => executeTool(
      { getManager: () => manager, listClients: () => [] }, 'browser_batch',
      { steps, tabId: tab.tabId, returnSnapshot: false },
    )
    const steps = [
      { action: 'check', target: '#agree' },
      { action: 'uncheck', target: '#opt' },
      { action: 'dblclick', target: '#open' },
      { action: 'assert_visible', target: '#out' },
      { action: 'assert_text', target: '#out', value: 'opened' },
    ]
    const ok = await batch(steps)
    expect(ok.isError, ok.content[0].text).not.toBe(true)
    expect(await tab.locator('#agree').isChecked()).toBe(true)
    expect(await tab.locator('#opt').isChecked()).toBe(false)
    expect(await tab.locator('#out').innerText()).toBe('opened')
    await tab.page.evaluate("document.querySelector('#out').textContent = 'idle'")
    const mismatch = await batch([steps[3], { ...steps[4], timeoutMs: 150 }])
    expect(mismatch.isError).toBe(true)
    expect(mismatch.content[0].text).toMatch(/step 2\/2.*assert_text.*#out/i)
  })

  it('treats spaces as part of input values and does not log the actual contents on a mismatch', async () => {
    const tab = await openTab()
    const caller = {
      callTool: (name: string, args: Record<string, unknown>) => executeTool({ getManager: () => manager, listClients: () => [] }, name, args),
    }
    await tab.page.fill('#plain', ' 001 ')
    const check = (target: string, value: string) =>
      runSingleReplayStep(caller, { action: 'assert_value', target, value, timeoutMs: 300 }, { tabId: tab.tabId })
    await check('#plain', ' 001 ')
    await expect(check('#plain', '001')).rejects.toThrow('Assertion failed')
    await tab.page.fill('#credential', 'LOCAL_FIXTURE_PASSWORD')
    const error = await check('#credential', 'unmatched').then(() => '', (err) => String(err))
    expect(error).toContain('Assertion failed')
    expect(error).not.toContain('LOCAL_FIXTURE_PASSWORD')
  })

  it('scopes the generated JS assertion to its recorded element when unrelated text matches', async () => {
    const tab = await openTab()
    const code = formatStepsAsCode([
      { timestamp: 12, url: baseUrl, action: 'assert_text', target: '#status', value: 'Saved' },
    ], 'browserpilot')
    await tab.page.evaluate("document.body.innerHTML = '<p>Saved</p><p id=status>Failed</p>'")
    const result = await manager.exec('assertion', code, { tabId: tab.tabId })
    expect(result.error).toContain('Assertion failed')
  }, 10_000)

  it('waits for an asserted field to update asynchronously after the element appears', async () => {
    const tab = await openTab()
    await tab.page.evaluate("setTimeout(() => { document.querySelector('#plain').value = 'ready' }, 300)")
    const res = await executeTool({ getManager: () => manager, listClients: () => [] }, 'browser_batch', {
      tabId: tab.tabId,
      steps: [{ action: 'assert_value', target: '#plain', value: 'ready', timeoutMs: 2000 }],
    })
    expect(res.isError, res.content[0].text).not.toBe(true)
  })

  it('rejects contradictory browser selectors instead of writing through direct CDP', async () => {
    const flow = path.join(tempHome, 'wrong-client.json')
    await fs.writeFile(flow, JSON.stringify([{ action: 'navigate', url: baseUrl + '/wrong-client' }]))
    for (const extra of [['--profile', 'staging'], ['--headless']]) {
      const result = await runCli(tempHome, ['run', flow, '--cdp', browser.endpoint, ...extra])
      expect((await manager.listTabs()).map((t) => t.url)).not.toContain(baseUrl + '/wrong-client')
      expect(result.code).toBe(1)
    }
  }, 10_000)

  it('replays a real batch recording and preserves failed assertions as trace evidence', async () => {
    const tab = await manager.openTab({ url: 'about:blank' })
    await tab.page.navigate(baseUrl + '/sku', { waitUntil: 'load' })
    const record = (action: string) => executeTool({ getManager: () => manager, listClients: () => [] },
      'browser_action_recorder', { action, tabId: tab.tabId, format: 'batch' })
    await record('start')
    await record('assert_next')
    await tab.page.click('#sku')
    const batch = (await record('stop')).content[0].text!
    expect(JSON.parse(batch)[1]).toMatchObject({ action: 'assert_value', target: '#sku', value: 'expected' })
    const file = path.join(tempHome, 'recorded.json')
    const trace = path.join(tempHome, 'failed.html')
    await fs.writeFile(file, batch)
    const replay = ['run', file, '--headless']
    // Each CLI invocation launches its own Chrome (15s startup budget), then
    // verifies the recording and shuts the temporary browser down.
    const good = await runCli(tempHome, replay, 25_000)
    expect(good.code, good.stderr).toBe(0)
    expect(good.stdout).toMatch(/passed: 2\/2/i)
    sku = 'wrong'
    const bad = await runCli(tempHome, [...replay, '--trace', trace], 25_000)
    expect(bad.code, bad.stdout).toBe(1)
    expect(bad.stderr).toMatch(/step 2\/2.*assert_value.*#sku/i)
    expect(bad.stdout).not.toContain('Workflow passed')
    expect(await fs.readFile(trace, 'utf8')).toContain('assert_value')
  }, 60_000)

  it('refuses to guess between multiple tabs in a standalone CDP connection', async () => {
    await openTab()
    await openTab()
    const flow = path.join(tempHome, 'multi-tab.json')
    await fs.writeFile(flow, JSON.stringify([{ action: 'navigate', url: baseUrl + '/unintended' }]))
    for (const extra of [[], ['--tab', '1']]) {
      const result = await runCli(tempHome, ['run', flow, '--cdp', browser.endpoint, ...extra])
      expect((await manager.listTabs()).map((t) => t.url)).not.toContain(baseUrl + '/unintended')
      expect(result).toMatchObject({ code: 1, stderr: expect.stringMatching(/connect-cdp.*--client.*--tab/i) })
    }
  }, 10_000)

  it('records identical form edits in successive sessions and restores default masking', async () => {
    const tab = await openTab()
    for (const maskPasswords of [false, true]) {
      await tab.page.fill('#plain', '')
      await tab.page.fill('#credential', '')
      await tab.actionRecorder.start({ maskPasswords })
      await tab.page.fill('#plain', 'same')
      await tab.page.fill('#credential', 'test-only')
      const { steps } = await tab.actionRecorder.stop()
      expect(steps.filter((s) => s.action === 'fill').map((s) => s.value)).toEqual([
        'same', maskPasswords ? '<REDACTED_PASSWORD>' : 'test-only',
      ])
    }
  })

  it('does not arm assertions while no recording is active', async () => {
    const tab = await openTab()
    const response = await executeTool({ getManager: () => manager, listClients: () => [] },
      'browser_action_recorder', { action: 'assert_next', tabId: tab.tabId })
    expect(response.isError).toBe(true)
    expect(response.content[0].text).toMatch(/start|not running/i)
  })
})
