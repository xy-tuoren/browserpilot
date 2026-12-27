import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { clickTestControl, findTestChrome } from '../../../scripts/test-chrome.js'
import { launchManagedBrowser, type LaunchedBrowserHandle } from '../src/cli/launch.js'
import { BrowserPilotDaemon } from '../src/daemon.js'
import { DaemonClient } from '../src/client.js'
import { runCli } from './helpers/cli.js'

describe.skipIf(!findTestChrome())('agent control over MCP and CLI', () => {
  const daemon = new BrowserPilotDaemon()
  const mcp = new Client({ name: 'agent-control', version: '1' })
  const site = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.end(`<title>Booking</title>
      <input id="city" aria-label="City">
      <button id="send" onclick="submits.textContent++;setTimeout(()=>receipt.textContent='Confirmed',120)">Book</button>
      <output id="submits">0</output><div id="receipt" role="status">Pending</div>`)
  })
  let browser: LaunchedBrowserHandle
  let home: string
  let client: DaemonClient
  let target: { clientId: string; tabId: number }
  let url: string
  let tabId: number

  beforeAll(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-control-'))
    vi.stubEnv('BROWSERPILOT_HOME', home)
    vi.stubEnv('BROWSERPILOT_APPROVAL_MODE', 'off')
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve))
    url = 'http://127.0.0.1:' + (site.address() as { port: number }).port
    browser = await launchManagedBrowser({ headless: true, ephemeral: true })
    client = new DaemonClient(await daemon.start({ port: 0 }))
    const { clientId } = await client.connectDirectCDP(browser.endpoint)
    const tab = await daemon.getManager(clientId).resolveActiveTab()
    target = { clientId, tabId: tab.tabId }
    await mcp.connect(new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve(import.meta.dirname, '../dist/cli.js'), 'mcp', '--cdp', browser.endpoint],
      env: { BROWSERPILOT_HOME: home, BROWSERPILOT_ACCESS_POLICY: 'browser-only' },
    }))
  }, 20_000)

  afterAll(async () => {
    await mcp.close()
    await daemon.stop()
    await browser?.close()
    site.closeAllConnections()
    await new Promise<void>((resolve) => site.close(() => resolve()))
    vi.unstubAllEnvs()
    if (home) await fs.rm(home, { recursive: true, force: true })
  })

  const call = (name: string, args: Record<string, unknown>) =>
    mcp.callTool({ name, arguments: { tabId, ...args } })
  const batch = (steps: Record<string, unknown>[]) => call('browser_batch', { steps, returnSnapshot: false })
  const submits = async () => (await daemon.getManager(target.clientId).getOrAttachTab(target.tabId))
    .locator('#submits').innerText()

  beforeEach(async () => {
    const nav = await call('browser_navigate', { url, waitUntil: 'load' })
    expect(nav.isError, JSON.stringify(nav.content)).toBeFalsy()
    tabId = target.tabId
  })

  it('keeps a held key out of manual handoff and still allows its separately approved release', async () => {
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(tabId)
    let released = false
    const held = { ...target, key: 'Shift', action: 'down' }
    await tab.page.evaluate(`window.keys = []
      document.onkeydown = e => keys.push(e.type)
      document.onkeyup = e => keys.push(e.type)`)
    expect((await client.callTool('browser_press_key', held)).isError).toBeFalsy()
    try {
      const handoff = await client.callTool('browser_handoff', { ...target, message: 'Choose a format', choices: ['PDF', 'CSV'], timeoutMs: 500 })
      expect(handoff.structuredContent).toMatchObject({ status: 'rejected', reason: 'tab_busy', next: 'observe' })
      expect(await tab.page.evaluate('!!document.getElementById("__browserpilot_handoff_host")')).toBe(false)
      vi.stubEnv('BROWSERPILOT_APPROVAL_MODE', 'strict')
      const ac = new AbortController()
      const release = client.callTool('browser_press_key', { ...held, action: 'up' }, undefined, {
        signal: ac.signal,
      })
      try {
        await vi.waitFor(async () => expect(await tab.page.evaluate('!!document.getElementById("__browserpilot_approval_host")')).toBe(true))
        expect(await tab.page.evaluate('window.keys')).toEqual(['keydown'])
        await clickTestControl(tab.session, '允许本次')
        expect((await release).isError).toBeFalsy()
        released = true
        expect(await tab.page.evaluate('window.keys')).toEqual(['keydown', 'keyup'])
      } finally {
        ac.abort()
        await release.catch(() => {})
      }
    } finally {
      vi.stubEnv('BROWSERPILOT_APPROVAL_MODE', 'off')
      if (!released) await tab.page.pressKey('Shift', { action: 'up' })
    }
  })

  it('waits for an explicit choice over MCP without accepting answers from page scripts or echoing them', async () => {
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(tabId)
    const input = { tabId, message: 'Which receipt format?', choices: ['Editable spreadsheet', 'Printable copy'], timeoutMs: 9000 }
    const ac = new AbortController()
    const progress: string[] = []
    const pending = mcp.callTool({ name: 'browser_handoff', arguments: input }, undefined, {
      signal: ac.signal, onprogress: notice => progress.push(notice.message ?? ''),
    })
    try {
      await vi.waitFor(() => expect(progress.join(' ')).toContain('Choose'))
      expect(await tab.page.evaluate('typeof globalThis.__browserpilotUserDecision')).toBe('undefined')
      await clickTestControl(tab.session, 'Editable spreadsheet')
      expect((await call('browser_click', { target: '#send' })).structuredContent).toMatchObject({ reason: 'user_input_pending' })
      await clickTestControl(tab.session, 'Printable copy')
      await clickTestControl(tab.session, '发送选择')
      const result = await pending
      expect(result.structuredContent).toMatchObject({ status: 'completed', next: 'observe', choiceIndex: 1, tabId })
      expect(JSON.stringify(result.content)).toContain('choiceIndex=1')
      expect(JSON.stringify([result, progress])).not.toMatch(/spreadsheet|Printable|receipt format/)
      expect(await submits()).toBe('0')
    } finally { ac.abort(); await pending.catch(() => {}) }
  })

  it('invalidates a question or approval on a document change without re-prompting', async () => {
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(tabId)
    for (const manual of [true, false]) {
      await tab.page.evaluate("document.querySelector('#send').textContent='Pay now'")
      const waiting = manual
        ? call('browser_handoff', { message: 'Choose one', choices: ['One', 'Two'], timeoutMs: 4000 })
        : call('browser_click', { target: '#send' })
      const selector = manual ? '__browserpilot_handoff_host' : '__browserpilot_approval_host'
      const visible = () => tab.page.evaluate('!!document.getElementById("' + selector + '")')
      await vi.waitFor(async () => expect(await visible()).toBe(true))
      await tab.session.transport.send(tabId, 'Page.reload', {})
      expect((await waiting).structuredContent).toMatchObject({
        status: 'rejected', reason: manual ? 'handoff_changed' : 'approval_changed',
      })
      await vi.waitFor(async () => expect(await tab.page.evaluate('document.readyState')).toBe('complete'))
      expect(await visible()).toBe(false)
      expect(await submits()).toBe('0')
    }
  })

  it('rejects invalid or ambiguous questions before any waiting notice', async () => {
    const notices: unknown[] = []
    for (const choices of [null, 'one', [], ['A'], ['A', 'A '], ['a', 2], ['A', '\n'], ['A', 'x'.repeat(81)],
      ['A', 'B', 'C', 'D', 'E', 'F', 'G'], ['x', 'y\u202Ebad']]) {
      const result = await client.callTool('browser_handoff', { ...target, message: 'Choose', choices, timeoutMs: 150 },
        undefined, { onApproval: info => notices.push(info) })
      expect(result.structuredContent).toMatchObject({ status: 'rejected', reason: 'invalid_choices', next: 'fix_request' })
    }
    expect(notices).toEqual([])
  })

  it('reports an expired manual handoff as a failed CLI operation and removes the card', async () => {
    const cli = await runCli(home, ['handoff', 'Check the sample page', '--tab', String(tabId), '--client',
      target.clientId, '--timeout', '350', '--json'])
    expect(cli.code).toBe(1)
    expect(JSON.parse(cli.stdout)).toMatchObject({
      status: 'failed', reason: 'handoff_expired', next: 'inspect', tabId, clientId: target.clientId,
    })
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(tabId)
    expect(await tab.page.evaluate('!!document.getElementById("__browserpilot_handoff_host")')).toBe(false)
  })

  it('reports an MCP page prompt and cancels the pending click when its caller cancels', async () => {
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(tabId)
    await tab.page.evaluate("document.querySelector('#send').textContent='Pay now'")
    const ac = new AbortController()
    const progress: string[] = []
    const pending = mcp.callTool({ name: 'browser_click', arguments: { tabId, target: '#send' } }, undefined, {
      signal: ac.signal, onprogress: notice => progress.push(notice.message ?? ''),
    }).catch(() => null)
    const visible = () => tab.page.evaluate('!!document.getElementById("__browserpilot_approval_host")')
    try {
      await vi.waitFor(async () => expect(await visible()).toBe(true))
      await vi.waitFor(() => expect(progress.join(' ')).toContain('Waiting for page approval'))
      ac.abort()
      await vi.waitFor(async () => expect(await visible()).toBe(false))
      expect(await submits()).toBe('0')
    } finally {
      ac.abort()
      await tab.page.navigate(url)
      await pending
    }
  })

  it('expires page approval before the request deadline, withdraws the card and never submits', async () => {
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(tabId)
    await tab.page.evaluate("document.querySelector('#send').textContent='Pay now'")
    const deadline = Date.now() + 4_100
    const notices: unknown[] = []
    const result = await client.callTool('browser_click', { ...target, target: '#send' }, undefined, {
      deadline, onApproval: notice => notices.push(notice),
    })
    expect(notices).toEqual([{ status: 'waiting_for_approval', action: 'click', tabId, expiresAt: deadline - 3000 }])
    expect(result.structuredContent).toMatchObject({ status: 'rejected', reason: 'approval_expired' })
    expect(await tab.page.evaluate('!!document.getElementById("__browserpilot_approval_host")')).toBe(false)
    expect(await submits()).toBe('0')
  })

  it('notifies the caller about a page approval and removes it on disconnect without committing', async () => {
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(tabId)
    await tab.page.evaluate("document.querySelector('#send').textContent='Pay now'")
    const abort = new AbortController()
    const notices: unknown[] = []
    const pending = client.callTool('browser_click', { ...target, target: '#send' }, undefined, {
      signal: abort.signal, onApproval: notice => notices.push(notice),
    }).catch(error => error)
    const card = () => tab.page.evaluate('!!document.getElementById("__browserpilot_approval_host")')
    try {
      await vi.waitFor(async () => expect(await card()).toBe(true))
      await vi.waitFor(() => expect(notices).toEqual([expect.objectContaining({ tabId, action: 'click' })]))
      expect(JSON.stringify(notices)).not.toMatch(/#send|Pay now/)
      abort.abort()
      await vi.waitFor(async () => expect(await card()).toBe(false))
      expect(await pending).toBeInstanceOf(Error)
      expect(await submits()).toBe('0')
    } finally {
      abort.abort()
      await tab.page.navigate(url)
      await pending
    }
  })

  it('lets scripts select a browser and tab, then distinguish JSON actions from verification', async () => {
    const json = async (...args: string[]) => {
      const result = await runCli(home, [...args, '--json'])
      expect(result.code, result.stderr || result.stdout).toBe(0)
      return JSON.parse(result.stdout)
    }
    const clients = await json('clients')
    expect(clients.clients).toContainEqual(expect.objectContaining({ clientId: target.clientId }))
    const tabs = await json('tabs', '--client', target.clientId)
    expect(tabs.tabs).toContainEqual(expect.objectContaining({ tabId, title: 'Booking' }))
    const route = ['--client', target.clientId, '--tab', String(tabId)]
    const fill = await json('fill', '#city', 'unlisted-field-value', ...route)
    expect(fill).toMatchObject({ ...target, status: 'completed', next: 'verify' })
    expect(JSON.stringify(fill)).not.toContain('unlisted-field-value')
    const click = await json('click', '#send', '--diff', ...route)
    expect(click).toMatchObject({ ...target, status: 'completed', output: expect.stringContaining('Page Diff') })
    expect(await json('wait', '--selector', '#receipt', '--expected-text', 'Confirmed', ...route))
      .toMatchObject({ ...target, status: 'verified' })
    expect(await submits()).toBe('1')
  }, 15_000)

  it('saves date templates in CLI and resolves them for MCP and CLI runs without replaying unbound steps', async () => {
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(tabId)
    await tab.page.evaluate("document.querySelector('#city').type = 'date'")
    const field = { target: '#city', inputName: 'start', datePreset: 'month-start' }
    const steps = [{ action: 'click', target: '#send' }, { action: 'fill', ...field },
      { action: 'assert_value', ...field }, { action: 'fill', target: '#city', inputName: 'day', datePreset: 'yesterday' }]
    const file = path.join(home, 'calendar.json')
    await fs.writeFile(file, JSON.stringify({ version: 1, steps }))
    const saved = await runCli(home, ['shortcut', 'save', 'calendar', file, '--json'])
    expect(saved.code, saved.stdout + saved.stderr).toBe(0)
    expect(JSON.parse(saved.stdout).shortcut.steps).toEqual(steps)
    const restricted = await call('browser_shortcuts', { action: 'run', name: 'calendar' })
    expect(restricted.isError).toBe(true)
    expect(JSON.stringify(restricted.content)).toContain('requires Allow Local Tools')
    expect((await batch(steps)).isError).toBe(true)
    expect(await submits()).toBe('0')
    const expected = new Date()
    expected.setDate(expected.getDate() - 1)
    const day = [expected.getFullYear(), expected.getMonth() + 1, expected.getDate()].map(v => String(v).padStart(2, '0')).join('-')
    const local = new Client({ name: 'calendar-test', version: '1' })
    await local.connect(new StdioClientTransport({
      command: process.execPath, args: [path.resolve(import.meta.dirname, '../dist/cli.js'), 'mcp'],
      env: { BROWSERPILOT_HOME: home },
    }))
    try {
      const run = (inputs?: Record<string, string>) => local.callTool({ name: 'browser_shortcuts',
        arguments: { ...target, action: 'run', name: 'calendar', inputs } })
      const override = await run({ day: '2024-02-29' })
      expect(override.isError).toBe(true)
      expect(JSON.stringify(override.content)).toContain('Invalid shortcut date')
      expect(await submits()).toBe('0')
      const result = await run()
      expect(result.isError, JSON.stringify(result.content)).toBeFalsy()
    } finally {
      await local.close()
    }
    expect(await tab.locator('#city').inputValue()).toBe(day)
    const replay = await runCli(home, ['shortcut', 'run', 'calendar', '--tab', String(tabId), '--client', target.clientId, '--json'])
    expect(replay.code, replay.stdout + replay.stderr).toBe(0)
    expect(await tab.locator('#city').inputValue()).toBe(day)
    expect(await submits()).toBe('2')
  }, 18_000)

  it('distinguishes exact labels and counts from substrings over MCP and the CLI without printing the expected data', async () => {
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(tabId)
    await tab.page.evaluate('receipt.textContent="  Not    Confirmed  "; submits.textContent="10"')
    const check = (args: Record<string, unknown>) => call('browser_wait', { selector: '#receipt', timeoutMs: 350, ...args })
    expect((await check({ expectedText: 'Confirmed' })).structuredContent).toMatchObject({ status: 'verified' })
    const mismatch = await check({ expectedExactText: 'Confirmed' })
    expect(mismatch.isError).toBe(true)
    expect(mismatch.structuredContent).toMatchObject({ status: 'failed', reason: 'mismatch' })
    expect(JSON.stringify(mismatch)).not.toContain('Confirmed')
    expect((await check({ expectedExactText: 'Not Confirmed' })).structuredContent).toMatchObject({ status: 'verified' })
    expect((await check({ expectedExactText: 'not confirmed' })).isError).toBe(true)
    expect((await check({ expectedText: 'Confirmed', expectedExactText: 'Not Confirmed' })).isError).toBe(true)
    expect((await check({ expectedValue: 'no', expectedExactText: 'Not Confirmed' })).isError).toBe(true)
    const route = ['--client', target.clientId, '--tab', String(tabId), '--timeout', '300', '--json']
    const cli = (...args: string[]) => runCli(home, ['wait', '--selector', '#submits', ...args, ...route])
    const hidden = await cli('--exact-text', 'private-expectation')
    expect(hidden.code).toBe(1)
    expect(hidden.stdout + hidden.stderr).not.toContain('private-expectation')
    const ten = await cli('--exact-text', '10')
    expect(ten.code).toBe(0)
    expect(JSON.parse(ten.stdout)).toMatchObject({ status: 'verified' })
    expect((await cli('--exact-text', '1')).code).toBe(1)
    expect((await cli('--expected-text', '1')).code).toBe(0)
    expect((await cli('--exact-text', '10', '--expected-text', '1')).code).toBe(1)
  }, 15_000)

  it('stops at an exact count mismatch and rejects a weaker assertion on resume', async () => {
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(tabId)
    await tab.page.evaluate('submits.textContent="9"')
    const snapshot = await call('browser_snapshot', { interactiveOnly: true })
    const { operationId } = snapshot.structuredContent as { operationId: string }
    const steps = [{ action: 'click', target: '#send' },
      { action: 'assert_text_exact', target: '#submits', value: '1', timeoutMs: 400 }]
    const first = await call('browser_batch', { steps, operationId })
    expect(first.structuredContent).toMatchObject({ status: 'failed', failedStep: 2, resumeFrom: 2, completed: 1 })
    expect(await submits()).toBe('10')
    const weaker = await call('browser_batch', {
      operationId, resumeFrom: 2, steps: [{ ...steps[1], action: 'assert_text' }],
    })
    expect(weaker.isError).toBe(true)
    await tab.page.evaluate('submits.textContent="1"')
    const finished = await call('browser_batch', { operationId, resumeFrom: 2, steps })
    expect(finished.structuredContent).toMatchObject({ status: 'verified', completed: 2, checksPassed: 1 })
    expect(await submits()).toBe('1')
  })

  it('distinguishes a final check from execution alone and does not include field values in receipts', async () => {
    const snapshot = await call('browser_snapshot', { interactiveOnly: true })
    const text = JSON.stringify(snapshot.content)
    const city = text.match(/\[(e\d+)\][^\]]*?City/)?.[1]
    const send = text.match(/\[(e\d+)\][^\]]*?Book/)?.[1]
    expect(city, text).toBeTruthy()
    expect(send, text).toBeTruthy()
    const value = 'sample-private-input'
    const res = await batch([
      { action: 'fill', target: city, value },
      { action: 'assert_value', target: city, value },
      { action: 'click', target: send },
      { action: 'assert_text', target: '#receipt', value: 'Confirmed' },
    ])
    expect(res.isError, JSON.stringify(res.content)).toBeFalsy()
    expect(await submits()).toBe('1')
    expect(res.structuredContent).toMatchObject({
      status: 'verified', tabId, clientId: 'direct-cdp', completed: 4, total: 4, checksPassed: 2,
    })
    expect(JSON.stringify(res)).not.toContain(value)
    const unchecked = await batch([
      { action: 'assert_visible', target: city },
      { action: 'fill', target: city, value: 'second' },
    ])
    expect(unchecked.structuredContent).toMatchObject({ status: 'completed', completed: 2, checksPassed: 1, next: 'verify' })
  })

  it('rechecks a failed receipt without replaying a completed submission or running later actions', async () => {
    const res = await batch([
      { action: 'click', target: '#send' },
      { action: 'assert_text', target: '#receipt', value: 'private-wrong-expectation', timeoutMs: 400 },
      { action: 'click', target: '#send' },
    ])
    expect(res.isError).toBe(true)
    expect(await submits()).toBe('1')
    expect(res.structuredContent).toMatchObject({
      status: 'failed', tabId, completed: 1, total: 3, checksPassed: 0, failedStep: 2,
      failedAction: 'assert_text', reason: 'mismatch', next: 'recheck',
    })
    expect(JSON.stringify(res)).not.toContain('private-wrong-expectation')
    expect(JSON.stringify(res.content)).toMatch(/step 2\/3.*assert_text/i)
    expect(JSON.stringify(res.content)).toMatch(/do not repeat/i)
    const check = await call('browser_wait', { selector: '#receipt', expectedText: 'Confirmed' })
    expect(check.structuredContent).toMatchObject({ status: 'verified', tabId })
    expect(await submits()).toBe('1')
  })

  it('can refuse ambiguous actions before clicking the first match and can recover from a stale ref', async () => {
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(target.tabId)
    await tab.page.evaluate("document.body.appendChild(document.querySelector('button').cloneNode(true))")
    const ambiguous = await batch([{ action: 'click', target: 'button', strict: true }])
    expect(await submits()).toBe('0')
    expect(ambiguous.structuredContent).toMatchObject({
      status: 'failed', completed: 0, failedStep: 1, reason: 'ambiguous', next: 'observe',
    })
    const snap = await call('browser_snapshot', { interactiveOnly: true })
    const old = JSON.stringify(snap.content).match(/\[(e\d+)\][^\]]*?Book/)?.[1]
    expect(old).toBeTruthy()
    await tab.page.evaluate("const b = document.querySelector('button'); b.replaceWith(b.cloneNode(true))")
    const failed = await batch([{ action: 'click', target: old }, { action: 'click', target: 'button' }])
    expect(failed.structuredContent).toMatchObject({ status: 'failed', completed: 0, reason: 'stale_ref', next: 'observe' })
    expect(await submits()).toBe('0')
  })

  it('returns a single JSON receipt from CLI stdin, then verifies a field without rewriting it', async () => {
    const opts = ['--json', '--client', target.clientId, '--tab', String(target.tabId)]
    const steps = [
      { action: 'fill', target: '#city', value: 'private-town', strict: true },
      { action: 'click', target: '#send', strict: true },
      { action: 'assert_text', target: '#receipt', value: 'Confirmed' },
    ]
    const res = await runCli(home, ['batch', '-', ...opts], 8_000, undefined, JSON.stringify({ version: 1, steps }))
    expect(res.code, res.stderr).toBe(0)
    expect(JSON.parse(res.stdout)).toMatchObject({ ...target, status: 'verified', completed: 3, checksPassed: 1 })
    expect(res.stdout + res.stderr).not.toContain('private-town')
    const failed = await runCli(home, ['batch', JSON.stringify([
      { action: 'assert_value', target: '#city', value: 'wrong', timeoutMs: 200 },
      { action: 'click', target: '#send' },
    ]), ...opts])
    expect(failed.code).toBe(1)
    expect(JSON.parse(failed.stdout)).toMatchObject({ status: 'failed', reason: 'mismatch', failedStep: 1, next: 'recheck' })
    const check = await runCli(home, ['wait', '--selector', '#city', '--expected-value', 'private-town', ...opts])
    expect(check.code, check.stderr).toBe(0)
    expect(JSON.parse(check.stdout)).toMatchObject({ ...target, status: 'verified' })
    expect(check.stdout + check.stderr).not.toContain('private-town')
    expect(await submits()).toBe('1')
  }, 15_000)

  it('finds one document over MCP and CLI, rejects ambiguous scopes, and uses the chosen live ref', async () => {
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(tabId)
    await tab.page.evaluate(`(() => {
      for (const name of ['west', 'east']) {
        const el = document.createElement('iframe')
        el.id = el.name = name
        el.srcdoc = '<button onclick="this.textContent=window.name">Export ' + name + '</button>'
        document.body.append(el)
      }
    })()`)
    await tab.page.waitForLocator('#east >> button')
    const found = await call('browser_find', { frame: '#east', query: 'Export', viewportOnly: true })
    expect(found.structuredContent).toMatchObject({ matches: 1, status: 'observed' })
    const text = JSON.stringify(found.content)
    expect(text).toContain('Export east')
    expect(text).not.toContain('Export west')
    const ref = text.match(/\[(e\d+)\]/)?.[1]
    expect(ref).toBeTruthy()
    const clicked = await call('browser_click', { target: ref })
    expect(clicked.isError).toBeFalsy()
    expect(await tab.page.evaluate('document.querySelector("button").innerText', { frame: '#east' })).toBe('east')
    expect(await tab.page.evaluate('document.querySelector("button").innerText', { frame: '#west' })).toBe('Export west')
    const cli = (...args: string[]) => runCli(home, ['find', 'Export', '--tab', String(tabId), '--client', target.clientId, '--json', ...args])
    const main = await cli('--main-only')
    expect(JSON.parse(main.stdout)).toMatchObject({ status: 'observed', matches: 0 })
    const sibling = await cli('--frame', 'west')
    expect(JSON.parse(sibling.stdout)).toMatchObject({ status: 'observed', matches: 1 })
    expect(sibling.stdout).toContain('Export west')
    const missing = await cli('--frame', '#not-there')
    expect(missing.code).toBe(1)
    expect(missing.stdout).not.toContain('Export west')
    const ambiguous = await cli('--frame', 'about:srcdoc')
    expect(ambiguous.code).toBe(1)
    expect(JSON.parse(ambiguous.stdout).error).toMatch(/ambiguous/i)
  }, 15_000)

  it('exposes the browser route and observation scope in MCP without copying the page into metadata', async () => {
    const tools = (await mcp.listTools()).tools
    expect(tools.find((item) => item.name === 'browser_batch')?.inputSchema.properties).toHaveProperty('clientId')
    const snap = await call('browser_snapshot', { interactiveOnly: true, showDiffSinceLastCall: false })
    expect(snap.structuredContent).toMatchObject({
      clientId: 'direct-cdp', tabId, status: 'observed', isDiff: false, truncated: false,
    })
    expect(JSON.stringify(snap.structuredContent)).not.toContain('Book')
    const found = await call('browser_find', { query: 'Book' })
    expect(found.structuredContent).toMatchObject({ clientId: 'direct-cdp', tabId, status: 'observed', matches: 1 })
    const wrong = await batch([{ action: 'click', target: '#send' }, { action: 'assert_value', target: '#city' }])
    expect(wrong.structuredContent).toMatchObject({ status: 'rejected', completed: 0, next: 'fix_request' })
    const forbidden = await batch([{ action: 'click', target: '#send' }, { action: 'navigate', url: 'file:///blocked' }])
    expect(forbidden.structuredContent).toMatchObject({ status: 'rejected', completed: 0 })
    const other = await call('browser_click', { clientId: 'wrong-cdp', target: '#send' })
    expect(other.isError).toBe(true)
    expect(await submits()).toBe('0')
  })

  it('reports why a search stopped and explains exact text without relaxing the locator', async () => {
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(target.tabId)
    await tab.page.evaluate(`document.body.innerHTML = '<div style="height:2000px"><span>Juniper Archive <small>· #347</small></span></div>'`)
    const miss = await call('browser_scroll', { untilTarget: 'text="Juniper Archive"', maxScrolls: 1 })
    expect(miss.isError).toBe(true)
    expect(miss.structuredContent).toMatchObject({ reason: 'not_found', next: 'observe', stoppedBy: 'limit', attempts: 1 })
    expect(JSON.stringify(miss.content)).toContain('child text')
    const edge = await call('browser_scroll', { untilTarget: '#missing', direction: 'up', maxScrolls: 3 })
    expect(edge.structuredContent).toMatchObject({ stoppedBy: 'edge', found: false })
    expect(JSON.stringify(edge.content)).not.toContain('child text')
    const found = await call('browser_scroll', { untilTarget: 'text=Juniper Archive', maxScrolls: 1 })
    expect(found.structuredContent).toMatchObject({ status: 'completed', found: true, attempts: 0 })
  })

  it('stops when scroll cannot find the requested item and does not click a fallback row', async () => {
    const res = await batch([
      { action: 'scroll', untilTarget: 'role=button[name="Not here"]', maxScrolls: 1 },
      { action: 'click', target: 'button' },
    ])
    expect(await submits()).toBe('0')
    expect(res.isError).toBe(true)
    expect(res.structuredContent).toMatchObject({ failedStep: 1, completed: 0, reason: 'not_found', next: 'observe' })
  })
  it('can open or navigate and observe in a single round trip with actionable refs', async () => {
    const opened = await mcp.callTool({ name: 'browser_open_tab', arguments: { url, returnSnapshot: true } })
    const openedTab = (opened.structuredContent as { tabId?: number } | undefined)?.tabId
    expect(openedTab).toBeTypeOf('number')
    try {
      expect(opened.structuredContent).toMatchObject({ clientId: 'direct-cdp', isDiff: false, truncated: false })
      const ref = JSON.stringify(opened.content).match(/\[(e\d+)\][^\]]*?City/)?.[1]
      expect(ref).toBeTruthy()
      const done = await call('browser_batch', { tabId: openedTab, returnSnapshot: false, steps: [
        { action: 'fill', target: ref, value: 'Oslo' },
        { action: 'assert_value', target: ref, value: 'Oslo' },
      ] })
      expect(done.structuredContent).toMatchObject({ tabId: openedTab, status: 'verified' })
      const nav = await call('browser_navigate', { tabId: openedTab, url, waitUntil: 'load', returnSnapshot: true })
      expect(nav.structuredContent).toMatchObject({ tabId: openedTab, isDiff: false })
      expect(JSON.stringify(nav.content)).toContain('Book')
      const stale = await call('browser_fill', { tabId: openedTab, target: ref, value: 'never' })
      expect(stale.structuredContent).toMatchObject({ reason: 'stale_ref', next: 'observe' })
    } finally {
      await call('browser_close_tab', { tabId: openedTab })
    }
  })

  it('returns a concrete browser identity for an alias and gives no credit to a detached field', async () => {
    const snap = await client.callTool('browser_snapshot', { clientId: 'cdp', tabId: target.tabId, interactiveOnly: true })
    expect(snap.structuredContent).toMatchObject(target)
    const input = snap.content[0].text?.match(/\[(e\d+)\][^\]]*?City/)?.[1]
    expect(input).toBeTruthy()
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(target.tabId)
    await tab.page.evaluate("const old = document.querySelector('input'); old.replaceWith(old.cloneNode(true))")
    const result = await client.callTool('browser_wait', { ...target, selector: input, expectedValue: '', timeoutMs: 300 })
    expect(result.isError).toBe(true)
    expect(result.structuredContent).toMatchObject({ ...target, status: 'failed', reason: 'stale_ref', next: 'observe' })
  })

  it('does not treat a normal button as a checkbox, even when check is nested inside a batch', async () => {
    const res = await batch([{ action: 'check', target: '#send', timeoutMs: 300 }])
    expect(await submits()).toBe('0')
    expect(res.isError).toBe(true)
    expect(res.structuredContent).toMatchObject({ status: 'failed', failedStep: 1, reason: 'not_checkable' })
  })

  it('confirms check state without clicking twice or publishing an unconfirmed change as success', async () => {
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(target.tabId)
    await tab.page.evaluate(`document.body.insertAdjacentHTML('beforeend',
      '<button role="switch" id="switch" aria-checked="false" onclick="submits.textContent++">Enable</button>')`)
    const snapshot = await call('browser_snapshot', { interactiveOnly: true })
    const { operationId } = snapshot.structuredContent as { operationId: string }
    const args = { operationId, steps: [{ action: 'check', target: '#switch', strict: true, timeoutMs: 280 }] }
    const res = await call('browser_batch', args)
    expect(await submits()).toBe('1')
    expect(res.isError).toBe(true)
    expect(res.structuredContent).toMatchObject({ status: 'unknown', failedStep: 1, next: 'inspect' })
    expect(res.structuredContent).not.toHaveProperty('resumeFrom')
    expect((await call('browser_batch', args)).structuredContent).toMatchObject({ status: 'unknown', cached: true })
    expect((await call('browser_batch', { ...args, resumeFrom: 1 })).structuredContent).toMatchObject({ reason: 'invalid_resume' })
    expect(await submits()).toBe('1')
    await tab.page.evaluate(`document.querySelector('#switch').onclick = function () {
      setTimeout(() => this.setAttribute('aria-checked', 'true'), 70)
      submits.textContent++
    }`)
    const ok = await batch([{ action: 'check', target: '#switch' }, { action: 'check', target: '#switch' }])
    expect(ok.structuredContent).toMatchObject({ status: 'completed', completed: 2 })
    expect(await submits()).toBe('2')
  })

  it('preserves a verified result when the optional post-action snapshot fails', async () => {
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(target.tabId)
    const capture = vi.spyOn(tab.snapshots, 'capture').mockRejectedValueOnce(new Error('lost observation'))
    try {
      const res = await client.callTool('browser_batch', { ...target, returnSnapshot: true, steps: [
        { action: 'click', target: '#send' },
        { action: 'assert_text', target: '#receipt', value: 'Confirmed' },
      ] })
      expect(res.isError).toBeFalsy()
      expect(res.structuredContent).toMatchObject({
        ...target, status: 'verified', completed: 2, checksPassed: 1, snapshotUnavailable: true, next: 'observe',
      })
      expect(await submits()).toBe('1')
    } finally {
      capture.mockRestore()
    }
  })

  it('coalesces duplicate submissions and answers a lost response with a receipt, never a cached page', async () => {
    const observation = await call('browser_snapshot', { interactiveOnly: true })
    const operationId = (observation.structuredContent as { operationId?: string })?.operationId
    const steps = [
      { action: 'fill', target: '#city', value: 'private-city' },
      { action: 'click', target: '#send' },
      { action: 'assert_text', target: '#receipt', value: 'Confirmed' },
    ]
    const first = await call('browser_batch', { operationId, steps, returnSnapshot: true })
    expect(first.isError).toBeFalsy()
    const duplicate = await call('browser_batch', { operationId, steps, returnSnapshot: true })
    expect(await submits()).toBe('1')
    expect(operationId).toBeTypeOf('string')
    expect(duplicate.structuredContent).toMatchObject({
      operationId, status: 'verified', tabId, completed: 3, checksPassed: 1, cached: true,
    })
    expect(JSON.stringify(duplicate)).not.toContain('private-city')
    const read = await call('browser_batch', { operationId })
    expect(read.isError).toBeFalsy()
    expect(read.structuredContent).toMatchObject({ operationId, status: 'verified', completed: 3 })
    expect(JSON.stringify(read)).not.toContain('private-city')
    const conflict = await call('browser_batch', { operationId, steps: [{ action: 'click', target: '#send' }] })
    expect(conflict.isError).toBe(true)
    expect(conflict.structuredContent).toMatchObject({ status: 'rejected', reason: 'operation_conflict' })
    expect(await submits()).toBe('1')
  })

  it('reports in-flight progress while preventing a second caller from dispatching the same click', async () => {
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(target.tabId)
    const observed = await call('browser_find', { query: 'Book' })
    const operationId = (observed.structuredContent as { operationId?: string }).operationId
    expect(operationId).toBeTypeOf('string')
    const args = { operationId, steps: [
      { action: 'assert_visible', target: '#send' },
      { action: 'click', target: '#send' },
      { action: 'assert_text', target: '#receipt', value: 'Released', timeoutMs: 3_000 },
    ] }
    const active = call('browser_batch', args)
    try {
      await expect.poll(async () => (await call('browser_batch', { operationId })).structuredContent).toMatchObject({
        status: 'running', completed: 2, checksPassed: 1, currentStep: 3, total: 3, next: 'poll',
      })
      const other = await call('browser_batch', args)
      expect(other.structuredContent).toMatchObject({ status: 'running', cached: true })
      expect(await submits()).toBe('1')
    } finally {
      await tab.page.assertLocator('#receipt', 'text', 'Confirmed', 1_500)
      await tab.page.evaluate("document.querySelector('#receipt').textContent = 'Released'")
    }
    expect((await active).structuredContent).toMatchObject({ status: 'verified', checksPassed: 2 })
    expect((await call('browser_batch', { operationId })).structuredContent).toMatchObject({ status: 'verified' })
    expect(await submits()).toBe('1')
  })

  it('recovers the result across an actual client disconnect after a delivered write', async () => {
    const snapshot = await client.callTool('browser_snapshot', target)
    const operationId = snapshot.structuredContent?.operationId
    expect(operationId).toBeTypeOf('string')
    const { host, port, token } = client.config
    const controller = new AbortController()
    const args = { ...target, operationId, returnSnapshot: false, steps: [
      { action: 'click', target: '#send' },
      { action: 'assert_visible', target: '#ack', timeoutMs: 3500 },
    ] }
    const posted = fetch(`http://${host}:${port}/api/tool`, {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'browser_batch', args }), signal: controller.signal,
    }).then(() => 'delivered', () => 'disconnected')
    await expect.poll(submits).toBe('1')
    controller.abort()
    expect(await posted).toBe('disconnected')
    const reconnected = new DaemonClient(client.config)
    const status = async () => (await reconnected.callTool('browser_batch', { ...target, operationId })).structuredContent
    await expect.poll(status).toMatchObject({ status: 'running', completed: 1, currentStep: 2 })
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(target.tabId)
    await tab.page.evaluate(`document.body.insertAdjacentHTML('beforeend','<p id="ack">Acknowledged</p>')`)
    await expect.poll(status).toMatchObject({ ...target, status: 'verified', completed: 2 })
    expect((await reconnected.callTool('browser_batch', args)).structuredContent).toMatchObject({ cached: true })
    expect(await submits()).toBe('1')
  })

  it('resumes only at the failed check, preserving writes, positions and the original plan', async () => {
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(target.tabId)
    const before = await client.callTool('browser_snapshot', target)
    const operationId = before.structuredContent?.operationId
    const steps = [
      { action: 'assert_visible', target: '#send' },
      { action: 'click', target: '#send' },
      { action: 'assert_text', target: '#receipt', value: 'Approved', timeoutMs: 250 },
      { action: 'fill', target: '#city', value: 'Cedar' },
      { action: 'assert_value', target: '#city', value: 'Cedar' },
    ]
    const run = (extra = {}) => client.callTool('browser_batch', { ...target, operationId, steps, returnSnapshot: false, ...extra })
    const failed = await run()
    expect(failed.structuredContent).toMatchObject({ status: 'failed', completed: 2, checksPassed: 1, failedStep: 3, resumeFrom: 3 })
    expect(await submits()).toBe('1')
    expect((await run({ resumeFrom: 4 })).structuredContent).toMatchObject({ status: 'rejected', reason: 'invalid_resume' })
    expect((await run({ operationId: undefined, resumeFrom: 3 })).isError).toBe(true)
    expect((await run({ resumeFrom: 3, steps: [{ action: 'click', target: '#send' }] })).isError).toBe(true)
    expect(await tab.locator('#city').inputValue()).toBe('')
    await tab.page.evaluate("document.querySelector('#receipt').textContent = 'Approved'")
    expect((await run()).structuredContent).toMatchObject({ cached: true, completed: 2 })
    const longer = steps.map((step, index) => index === 2 ? { ...step, timeoutMs: 1_000 } : step)
    const ok = await run({ resumeFrom: 3, steps: longer })
    expect(ok.structuredContent).toMatchObject({ status: 'verified', completed: 5, checksPassed: 3, operationId })
    expect(await tab.locator('#city').inputValue()).toBe('Cedar')
    await tab.page.fill('#city', 'Already changed')
    expect((await run({ resumeFrom: 3 })).structuredContent).toMatchObject({ cached: true, status: 'verified' })
    expect(await tab.locator('#city').inputValue()).toBe('Already changed')
    expect(await submits()).toBe('1')
  })

  it('lets separate CLI invocations inspect and resume a failed check without resubmitting the form', async () => {
    const route = ['--json', '--client', target.clientId, '--tab', String(target.tabId)]
    const snap = await runCli(home, ['snapshot', '--interactive', ...route])
    const { operationId, output } = JSON.parse(snap.stdout)
    expect(operationId).toBeTypeOf('string')
    expect(output).toContain('Book')
    const plan = JSON.stringify([
      { action: 'click', target: '#send' },
      { action: 'assert_text', target: '#receipt', value: 'Released', timeoutMs: 240 },
    ])
    const args = ['batch', plan, '--operation-id', operationId, ...route]
    const failed = await runCli(home, args)
    expect(failed.code).toBe(1)
    expect(JSON.parse(failed.stdout)).toMatchObject({ status: 'failed', resumeFrom: 2, completed: 1 })
    const read = await runCli(home, ['batch', '--status', operationId, ...route])
    expect(JSON.parse(read.stdout)).toMatchObject({ ...target, operationId, resumeFrom: 2, completed: 1 })
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(target.tabId)
    await tab.page.evaluate("document.querySelector('#receipt').textContent = 'Released'")
    const ok = await runCli(home, ['batch', '-', '--operation-id', operationId, '--resume-from', '2', ...route],
      8000, undefined, JSON.stringify(JSON.parse(plan).slice(1)))
    expect(ok.code, ok.stderr).toBe(0)
    expect(JSON.parse(ok.stdout)).toMatchObject({ status: 'verified', resumedFrom: 2, completed: 2 })
    const duplicate = await runCli(home, [...args, '--resume-from', '2'])
    expect(JSON.parse(duplicate.stdout)).toMatchObject({ status: 'verified', cached: true })
    for (const flags of [['--status', operationId], ['--resume-from', '2'], ['--operation-id', 'missing']]) {
      expect((await runCli(home, ['batch', plan, ...flags, ...route])).code).toBe(1)
    }
    expect(await submits()).toBe('1')
  }, 20_000)

  it('does not transfer an operation to another session, tab, page revision or daemon', async () => {
    const observe = async () => (await client.callTool('browser_snapshot', { ...target, sessionId: 'user-a' }))
      .structuredContent!.operationId!
    const operationId = await observe()
    const args = { ...target, operationId, sessionId: 'user-a', steps: [{ action: 'click', target: '#send' }] }
    const rejected = (overrides: Record<string, unknown>) => client.callTool('browser_batch', { ...args, ...overrides })
    expect((await rejected({ sessionId: 'user-b' })).structuredContent).toMatchObject({ reason: 'operation_missing' })
    expect((await rejected({ tabId: tabId + 97 })).structuredContent).toMatchObject({ reason: 'operation_target' })
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(target.tabId)
    await tab.page.evaluate("history.pushState({},'', '/other')")
    expect((await rejected({})).structuredContent).toMatchObject({ status: 'rejected', reason: 'page_changed' })
    const afterRoute = await observe()
    await tab.page.reload()
    expect((await rejected({ operationId: afterRoute })).structuredContent).toMatchObject({ reason: 'page_changed' })
    const newId = await observe()
    const separate = new BrowserPilotDaemon()
    try {
      const other = new DaemonClient(await separate.start({ port: 0, persistRuntime: false }))
      const { clientId } = await other.connectDirectCDP(browser.endpoint)
      const missing = await other.callTool('browser_batch', { ...args, operationId: newId, clientId })
      expect(missing.structuredContent).toMatchObject({ status: 'unknown', reason: 'operation_missing' })
    } finally {
      await separate.stop()
    }
    expect(await submits()).toBe('0')
    expect((await rejected({ operationId: newId, steps: undefined })).structuredContent).toMatchObject({ status: 'ready' })
  }, 15_000)

  it('does not deliver the rest of a resumed workflow if the tab changes while rechecking', async () => {
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(target.tabId)
    const { operationId } = (await client.callTool('browser_snapshot', target)).structuredContent!
    const steps = [
      { action: 'assert_text', target: '#receipt', value: 'Ready', timeoutMs: 160 },
      { action: 'click', target: '#send' },
    ]
    const failed = await client.callTool('browser_batch', { ...target, operationId, steps })
    expect(failed.structuredContent?.resumeFrom).toBe(1)
    const attempt = client.callTool('browser_batch', {
      ...target, operationId, resumeFrom: 1, steps: [{ ...steps[0], timeoutMs: 2_500 }, steps[1]],
    })
    await expect.poll(async () => (await client.callTool('browser_batch', { ...target, operationId })).structuredContent)
      .toMatchObject({ status: 'running' })
    await tab.page.evaluate("history.pushState({}, '', '/other'); document.querySelector('#receipt').textContent = 'Ready'")
    const result = await attempt
    expect(await submits()).toBe('0')
    expect(result.isError).toBe(true)
    expect(result.structuredContent).toMatchObject({ reason: 'page_changed', completed: 0, next: 'observe' })
    expect(result.structuredContent?.resumeFrom).toBeUndefined()
  })

  it('follows unambiguous remounted fields inside one opt-in plan without retargeting old public refs', async () => {
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(target.tabId)
    await tab.page.evaluate(`
      document.body.innerHTML = '<button id="load">Refresh</button><form id="area">' +
        '<label for="city">City</label><input id="city">' +
        '<label for="tier">Tier</label><select id="tier"><option>East</option><option>West</option></select>' +
        '</form><div role="status">Idle</div>';
      document.querySelector('#load').onclick = () => {
        const form = document.querySelector('#area');
        form.innerHTML = form.innerHTML;
        document.querySelector('[role=status]').textContent = 'Ready'
      }
    `)
    const snap = await call('browser_snapshot', { interactiveOnly: true, showDiffSinceLastCall: false })
    const text = JSON.stringify(snap.content)
    const city = text.match(/\[(e\d+)\][^\]]*?City/)?.[1]
    const tier = text.match(/\[(e\d+)\][^\]]*?Tier/)?.[1]
    expect(city && tier, text).toBeTruthy()
    const { operationId } = snap.structuredContent as { operationId: string }
    const steps = [
      { action: 'click', target: '#load' },
      { action: 'assert_text', target: '[role=status]', value: 'Ready' },
      { action: 'fill', target: city, value: 'Oslo' },
      { action: 'select_option', target: tier, value: 'West' },
      { action: 'assert_value', target: city, value: 'Oslo' },
      { action: 'assert_value', target: tier, value: 'West' },
    ]
    const res = await call('browser_batch', { operationId, steps, recoverFields: true, returnSnapshot: false })
    expect(res.structuredContent, JSON.stringify(res.content)).toMatchObject({
      status: 'verified', checksPassed: 3, completed: 6, recoveredFields: 2,
    })
    expect(JSON.stringify(res)).not.toContain('Oslo')
    const changed = await call('browser_batch', { operationId, steps, recoverFields: false })
    expect(changed.structuredContent).toMatchObject({ status: 'rejected', reason: 'operation_conflict' })
    const stale = await call('browser_fill', { target: city, value: 'wrong' })
    expect(stale.structuredContent).toMatchObject({ reason: 'stale_ref' })
    expect(await tab.page.evaluate("document.querySelector('#city').value")).toBe('Oslo')
  })

  it.each([
    ['no opt-in', '', ''],
    ['duplicate ID', '', 'replacement.after(replacement.cloneNode(true))'],
    ['accessible name changed', '', "document.querySelector('label').textContent = 'Postal code'"],
    ['name changed', '', "replacement.name = 'postal'"],
    ['form replaced', '', 'form.replaceWith(form.cloneNode(true))'],
    ['same-page navigation', '', "history.pushState({}, '', '/next')"],
    ['password', 'type="password"', ''],
    ['one-time code', 'autocomplete="one-time-code"', ''],
    ['sensitive input name', 'name="access_token"', ''],
    ['new password field', '', "replacement.type = 'password'"],
    ['button', '', ''],
  ])('does not guess a replacement for %s', async (scenario, attributes, change) => {
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(target.tabId)
    await tab.page.evaluate(`
      document.body.innerHTML = '<button id="load">Reload</button><form><label for="city">City</label>' +
        '<input id="city" ${attributes}><button id="submit" type="button" onclick="submits.textContent++">Book</button>' +
        '</form><output id="submits">0</output>';
      document.querySelector('#load').onclick = () => {
        const form = document.querySelector('form');
        form.innerHTML = form.innerHTML;
        const replacement = document.querySelector('input');
        ${change}
      };
    `)
    const snap = await call('browser_snapshot', { interactiveOnly: true, showDiffSinceLastCall: false })
    const text = JSON.stringify(snap.content)
    const city = text.match(/\[(e\d+)\][^\]]*?City/)?.[1]
    const book = text.match(/\[(e\d+)\][^\]]*?Book/)?.[1]
    expect(city && book, text).toBeTruthy()
    const steps = [
      { action: 'click', target: '#load' },
      scenario === 'button' ? { action: 'click', target: book } : { action: 'fill', target: city, value: 'wrong' },
      { action: 'click', target: '#submit' },
    ]
    const res = await call('browser_batch', {
      steps, ...(scenario !== 'no opt-in' && { recoverFields: true }), returnSnapshot: false,
    })
    expect(res.structuredContent, JSON.stringify(res.content)).toMatchObject({
      status: 'failed', reason: 'stale_ref', completed: 1, failedStep: 2, next: 'observe',
    })
    expect(await tab.page.evaluate("Array.from(document.querySelectorAll('input')).some(el => el.value)")).toBe(false)
    expect(await submits()).toBe('0')
  })

  it('withholds an operation ID if the observed page changes before the observation is returned', async () => {
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(target.tabId)
    const capture = tab.snapshots.capture.bind(tab.snapshots)
    const spy = vi.spyOn(tab.snapshots, 'capture').mockImplementationOnce(async (...args) => {
      const result = await capture(...args)
      await tab.page.evaluate("history.pushState({}, '', '/other')")
      return result
    })
    try {
      const snapshot = await client.callTool('browser_snapshot', target)
      expect(snapshot.structuredContent?.operationId).toBeUndefined()
      expect(snapshot.structuredContent).toMatchObject({ reason: 'page_changed', next: 'observe' })
      const fresh = await client.callTool('browser_snapshot', target)
      expect(fresh.structuredContent?.operationId).toBeTypeOf('string')
    } finally {
      spy.mockRestore()
    }
  })

  it('supports text-only MCP hosts with compact, unambiguous operation receipts', async () => {
    const snap = await call('browser_snapshot', { interactiveOnly: true, wrapUntrusted: true })
    const messages = snap.content as { text: string }[]
    const operationId = (snap.structuredContent as { operationId: string }).operationId
    expect(messages[0].text).toContain('</untrusted_page_content>')
    expect(JSON.parse(messages.at(-1)!.text)).toMatchObject({ operationId, tabId })
    const check = await call('browser_batch', { operationId, returnSnapshot: false, steps: [
      { action: 'fill', target: '#city', value: 'private-town' },
      { action: 'assert_text', target: '#receipt', value: 'Ready', timeoutMs: 150 },
    ] })
    const text = check.content as { text: string }[]
    expect(JSON.parse(text.at(-1)!.text)).toMatchObject({ operationId, status: 'failed', resumeFrom: 2, completed: 1 })
    expect(JSON.stringify(check)).not.toContain('private-town')
  })

  it('can opt in to field recovery from a new CLI process', async () => {
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(target.tabId)
    await tab.page.evaluate(`
      document.querySelector('#send').addEventListener('click', () => {
        const input = document.querySelector('#city');
        input.replaceWith(input.cloneNode(true))
      })
    `)
    const opts = ['--json', '--client', target.clientId, '--tab', String(target.tabId)]
    const snapshot = await runCli(home, ['snapshot', '--interactive', ...opts])
    const { output, operationId } = JSON.parse(snapshot.stdout)
    const city = output.match(/\[(e\d+)\][^\]]*?City/)?.[1]
    expect(city, output).toBeTruthy()
    const plan = JSON.stringify([
      { action: 'click', target: '#send' },
      { action: 'fill', target: city, value: 'Dover' },
      { action: 'assert_value', target: city, value: 'Dover' },
    ])
    const res = await runCli(home, ['batch', '--recover-fields', '-', '--operation-id', operationId, ...opts], 8_000, undefined, plan)
    expect(res.code, res.stdout + res.stderr).toBe(0)
    expect(JSON.parse(res.stdout)).toMatchObject({ status: 'verified', operationId, recoveredFields: 1 })
    expect(await submits()).toBe('1')
  })

  it('automatically recovers a real daemon response lost after a confirmed click with only a status request', async () => {
    const { operationId } = (await client.callTool('browser_snapshot', target)).structuredContent!
    const { host, port, token } = client.config
    const deliveries: { path?: string; args: Record<string, unknown> }[] = []
    const proxy = http.createServer(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      deliveries.push({ path: req.url, args: JSON.parse(body).args })
      const result = await fetch(`http://${host}:${port}${req.url}`, {
        method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body,
      })
      const response = await result.text()
      if (deliveries.length === 1) res.destroy()
      else res.writeHead(result.status, { 'Content-Type': 'application/json' }).end(response)
    })
    await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve))
    try {
      const connected = new DaemonClient({ ...client.config, port: (proxy.address() as { port: number }).port })
      const response = await connected.callTool('browser_batch', { ...target, operationId, returnSnapshot: false, steps: [
        { action: 'click', target: '#send' },
        { action: 'assert_text', target: '#receipt', value: 'Confirmed' },
      ] })
      expect(response.structuredContent).toMatchObject({ status: 'verified', operationId, completed: 2, cached: true })
      expect(deliveries).toHaveLength(2)
      expect(deliveries[0].path).toBe('/api/tool/batch')
      expect(deliveries[1]).toEqual({ path: '/api/tool/batch', args: { ...target, operationId } })
      expect(await submits()).toBe('1')
    } finally {
      proxy.closeAllConnections()
      await new Promise<void>(resolve => proxy.close(() => resolve()))
    }
  })

  it('prevents different tracked plans interleaving on one tab and keeps other tabs available', async () => {
    const observe = async () => (await client.callTool('browser_snapshot', target)).structuredContent!.operationId!
    const first = await observe()
    const second = await observe()
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(target.tabId)
    const another = await client.callTool('browser_open_tab', { clientId: target.clientId, url, returnSnapshot: true, background: true })
    const other = another.structuredContent!
    const active = client.callTool('browser_batch', { ...target, operationId: first, steps: [
      { action: 'fill', target: '#city', value: 'First' },
      { action: 'assert_text', target: '#receipt', value: 'Released', timeoutMs: 5_000 },
      { action: 'assert_value', target: '#city', value: 'First' },
    ] })
    try {
      await expect.poll(async () => (await client.callTool('browser_batch', { ...target, operationId: first })).structuredContent)
        .toMatchObject({ status: 'running', completed: 1 })
      const competing = await client.callTool('browser_batch', { ...target, operationId: second, steps: [
        { action: 'fill', target: '#city', value: 'Other' },
      ] })
      expect(competing.structuredContent).toMatchObject({ status: 'rejected', reason: 'tab_busy', next: 'observe' })
      expect(JSON.stringify(competing)).not.toContain(first)
      const independent = await client.callTool('browser_batch', {
        clientId: target.clientId, tabId: other.tabId, operationId: other.operationId,
        steps: [{ action: 'assert_visible', target: '#send' }],
      })
      expect(independent.structuredContent).toMatchObject({ status: 'verified', tabId: other.tabId })
    } finally {
      await tab.page.evaluate("document.querySelector('#receipt').textContent = 'Released'")
      await active
      await client.callTool('browser_close_tab', { clientId: target.clientId, tabId: other.tabId })
    }
    expect((await active).structuredContent).toMatchObject({ status: 'verified', completed: 3 })
    const fresh = await client.callTool('browser_batch', { ...target, operationId: await observe(), steps: [
      { action: 'assert_value', target: '#city', value: 'First' },
    ] })
    expect(fresh.structuredContent).toMatchObject({ status: 'verified' })
  }, 16_000)

  it('refuses to use a successful check on another page after an earlier write', async () => {
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(target.tabId)
    const { operationId } = (await client.callTool('browser_snapshot', target)).structuredContent!
    const attempt = client.callTool('browser_batch', {
      ...target, operationId, returnSnapshot: false, steps: [
        { action: 'fill', target: '#city', value: 'Cedar' },
        { action: 'assert_text', target: '#receipt', value: 'Ready', timeoutMs: 3000 },
        { action: 'click', target: '#send' },
      ],
    })
    await expect.poll(async () => (await client.callTool('browser_batch', { ...target, operationId })).structuredContent)
      .toMatchObject({ status: 'running', completed: 1, currentStep: 2 })
    await tab.page.evaluate("history.pushState({}, '', '/other'); document.querySelector('#receipt').textContent = 'Ready'")
    const result = await attempt
    expect(await submits()).toBe('0')
    expect(result.structuredContent).toMatchObject({ reason: 'page_changed', completed: 1, next: 'observe' })
    expect(result.structuredContent?.resumeFrom).toBeUndefined()
  })

  it('allows a planned navigation and resumes the failed check on the destination', async () => {
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(target.tabId)
    const { operationId } = (await client.callTool('browser_snapshot', target)).structuredContent!
    const steps = [
      { action: 'navigate', url: url + '/destination' },
      { action: 'assert_text', target: '#receipt', value: 'Ready', timeoutMs: 220 },
      { action: 'click', target: '#send' },
      { action: 'assert_text', target: '#receipt', value: 'Confirmed' },
    ]
    const args = { ...target, operationId, steps, returnSnapshot: false }
    const stopped = await client.callTool('browser_batch', args)
    expect(stopped.structuredContent).toMatchObject({ status: 'failed', completed: 1, resumeFrom: 2 })
    await tab.page.evaluate("document.querySelector('#receipt').textContent = 'Ready'")
    const resumed = await client.callTool('browser_batch', { ...args, resumeFrom: 2 })
    expect(resumed.structuredContent).toMatchObject({ status: 'verified', completed: 4 })
    expect(await submits()).toBe('1')
  })

  it.each(['unchanged', 'renamed', 'replaced'])('revalidates a recovered field after a pause when it is %s', async change => {
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(target.tabId)
    await tab.page.evaluate(`
      document.querySelector('#send').addEventListener('click', () => {
        const field = document.querySelector('#city');
        field.replaceWith(field.cloneNode(true))
      })
    `)
    const snap = await call('browser_snapshot', { interactiveOnly: true, showDiffSinceLastCall: false })
    const { operationId } = snap.structuredContent as { operationId: string }
    const city = JSON.stringify(snap.content).match(/\[(e\d+)\][^\]]*?City/)?.[1]
    expect(city).toBeTruthy()
    const args = { operationId, recoverFields: true, returnSnapshot: false, steps: [
      { action: 'click', target: '#send' },
      { action: 'fill', target: city, value: 'First' },
      { action: 'assert_text', target: '#receipt', value: 'Approved', timeoutMs: 300 },
      { action: 'assert_value', target: city, value: 'First' },
      { action: 'fill', target: city, value: 'Second' },
      { action: 'assert_value', target: city, value: 'Second' },
    ] }
    const failed = await call('browser_batch', args)
    expect(failed.structuredContent).toMatchObject({ status: 'failed', completed: 2, recoveredFields: 1, resumeFrom: 3 })
    await tab.page.assertLocator('#receipt', 'text', 'Confirmed', 1_500)
    if (change === 'renamed') await tab.page.evaluate("document.querySelector('#city').setAttribute('aria-label', 'Billing')")
    if (change === 'replaced') await tab.page.evaluate("const el = document.querySelector('#city'); el.replaceWith(el.cloneNode(true))")
    await tab.page.evaluate("document.querySelector('#receipt').textContent = 'Approved'")
    const resumed = await call('browser_batch', { ...args, resumeFrom: 3 })
    expect(resumed.structuredContent).toMatchObject(change === 'unchanged'
      ? { status: 'verified', completed: 6, checksPassed: 3, recoveredFields: 1 }
      : { status: 'failed', reason: 'stale_ref', completed: 3, next: 'observe' })
    expect(await tab.page.evaluate("document.querySelector('#city').value")).toBe(change === 'unchanged' ? 'Second' : 'First')
    expect(await submits()).toBe('1')
  })

  it('stops pending work on an explicit cancellation without undoing the completed submission', async () => {
    const snap = await call('browser_snapshot', { interactiveOnly: true })
    const { operationId } = snap.structuredContent as { operationId: string }
    const args = { operationId, returnSnapshot: false, steps: [
      { action: 'click', target: '#send' },
      { action: 'wait', ms: 2200 },
      { action: 'click', target: '#send' },
    ] }
    const original = call('browser_batch', args)
    await expect.poll(async () => (await call('browser_batch', { operationId })).structuredContent)
      .toMatchObject({ status: 'running', currentStep: 2, completed: 1 })
    const ack = await call('browser_batch', { operationId, cancel: true })
    const stopped = await original
    expect(await submits()).toBe('1')
    expect(ack.structuredContent).toMatchObject({ status: 'running', cancelRequested: true, next: 'poll' })
    expect(stopped.isError).toBe(true)
    expect(stopped.structuredContent).toMatchObject({ status: 'cancelled', operationId, completed: 1, total: 3, next: 'inspect' })
    expect((await call('browser_batch', args)).structuredContent).toMatchObject({ status: 'cancelled', cached: true })
    expect(await submits()).toBe('1')
  }, 10_000)

  it('interrupts a pending assertion from another CLI process and never sends the following write', async () => {
    const { operationId } = (await client.callTool('browser_snapshot', target)).structuredContent!
    const args = { ...target, operationId, returnSnapshot: false, steps: [
      { action: 'assert_text', target: '#receipt', value: 'Never', timeoutMs: 8_000 },
      { action: 'click', target: '#send' },
    ] }
    const active = client.callTool('browser_batch', args)
    const read = async () => (await client.callTool('browser_batch', { ...target, operationId })).structuredContent
    await expect.poll(read).toMatchObject({ status: 'running', currentStep: 1 })
    const opts = ['--json', '--client', target.clientId, '--tab', String(tabId)]
    try {
      const requested = await runCli(home, ['batch', '--cancel', operationId!, ...opts])
      expect(requested.code, requested.stdout + requested.stderr).toBe(0)
      expect(JSON.parse(requested.stdout)).toMatchObject({ cancelRequested: true, status: 'running' })
      await expect.poll(read, { timeout: 2_000 }).toMatchObject({ status: 'cancelled', completed: 0 })
    } finally {
      await active
    }
    const stopped = await active
    expect(stopped.structuredContent?.resumeFrom).toBeUndefined()
    expect(stopped.structuredContent?.status).toBe('cancelled')
    expect(await submits()).toBe('0')
  }, 15_000)

  it('keeps a lost in-flight click unknown even if a cancellation was requested', async () => {
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(target.tabId)
    const { operationId } = (await client.callTool('browser_snapshot', target)).structuredContent!
    const click = tab.page.click.bind(tab.page)
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    const intercepted = vi.spyOn(tab.page, 'click').mockImplementationOnce(async (...args) => {
      await click(...args)
      await pending
      throw new Error('lost reply after dispatch')
    })
    const args = { ...target, operationId, steps: [
      { action: 'click', target: '#send' }, { action: 'click', target: '#send' },
    ] }
    const active = client.callTool('browser_batch', args)
    try {
      await expect.poll(submits).toBe('1')
      const ack = await client.callTool('browser_batch', { ...target, operationId, cancel: true })
      expect(ack.structuredContent).toMatchObject({ status: 'running', cancelRequested: true, completed: 0 })
    } finally {
      release()
      intercepted.mockRestore()
    }
    expect((await active).structuredContent).toMatchObject({ status: 'unknown', failedStep: 1, next: 'inspect' })
    expect((await client.callTool('browser_batch', args)).structuredContent).toMatchObject({ status: 'unknown', cached: true })
    expect(await submits()).toBe('1')
  })

  it('allows a caller to abandon a failed assertion and prevents a delayed resume from executing', async () => {
    const snap = await call('browser_snapshot', { interactiveOnly: true })
    const { operationId } = snap.structuredContent as { operationId: string }
    const steps = [
      { action: 'assert_text', target: '#receipt', value: 'Ready', timeoutMs: 120 },
      { action: 'click', target: '#send' },
    ]
    const stopped = await call('browser_batch', { operationId, steps })
    expect(stopped.structuredContent).toMatchObject({ resumeFrom: 1 })
    const cancel = await call('browser_batch', { operationId, cancel: true })
    expect(cancel.structuredContent).toMatchObject({ status: 'cancelled', completed: 0 })
    expect(cancel.structuredContent).not.toHaveProperty('resumeFrom')
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(target.tabId)
    await tab.page.evaluate("document.querySelector('#receipt').textContent = 'Ready'")
    const late = await call('browser_batch', { operationId, steps, resumeFrom: 1 })
    expect(late.structuredContent).toMatchObject({ status: 'cancelled', cached: true })
    expect(await submits()).toBe('0')
  })

  it('does not silently run an untracked write if an agent misplaces an operation control', async () => {
    const snap = await call('browser_snapshot', { interactiveOnly: true })
    const { operationId } = snap.structuredContent as { operationId: string }
    const click = { action: 'click', target: '#send' }
    const rejected = await Promise.all([
      call('browser_batch', { steps: [click], operation_id: operationId }),
      call('browser_batch', { steps: [{ ...click, operationId }] }),
      call('browser_batch', { steps: [click], resume_from: 2 }),
    ])
    const opts = ['--json', '--client', target.clientId, '--tab', String(tabId)]
    const steps = [click]
    const wrongCase = await runCli(home, ['batch', JSON.stringify(steps), '--operationId', operationId, ...opts])
    const embedded = await runCli(home, ['batch', JSON.stringify({ steps, cancel: true, operationId }), ...opts])
    expect(await submits()).toBe('0')
    for (const result of rejected) {
      expect(result.structuredContent).toMatchObject({ status: 'rejected', reason: 'batch_controls', next: 'fix_request' })
    }
    for (const result of [wrongCase, embedded]) {
      expect(result.code).toBe(1)
      expect(JSON.parse(result.stdout)).toMatchObject({ status: 'rejected', reason: 'batch_controls' })
    }
  }, 15_000)

  it('invalidates a pending plan when the attachment is reset in place or the named session is reused', async () => {
    const manager = daemon.getManager(target.clientId)
    const tab = await manager.getOrAttachTab(tabId)
    const sessionId = 'recycled'
    manager.createSession({ id: sessionId })
    const observe = async () => (await client.callTool('browser_snapshot', {
      ...target, sessionId, interactiveOnly: true, showDiffSinceLastCall: false,
    })).structuredContent!.operationId!
    const use = (operationId: string) => client.callTool('browser_batch', {
      ...target, operationId, sessionId, steps: [{ action: 'click', target: '#send' }],
    })
    const first = await observe()
    manager.resetSession(sessionId)
    const afterReset = await use(first)
    const second = await observe()
    manager.deleteSession(sessionId)
    manager.createSession({ id: sessionId })
    const afterRecreate = await use(second)
    const third = await observe()
    tab.resetAfterDetach()
    const afterDetach = await use(third)
    expect(await submits()).toBe('0')
    expect(afterReset.structuredContent?.reason).toBe('operation_missing')
    expect(afterRecreate.structuredContent?.reason).toBe('operation_missing')
    expect(afterDetach.structuredContent?.reason).toBe('page_changed')
  })

  it('returns the requested failure snapshot once and accepts just the verified remaining steps', async () => {
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(tabId)
    await tab.page.evaluate(`
      document.querySelector('#send').onclick = () => {
        submits.textContent++;
        receipt.textContent = 'In queue';
        receipt.insertAdjacentHTML('afterend','<button id="refresh">Refresh status</button>');
        document.querySelector('#refresh').onclick = () => receipt.textContent = 'Confirmed'
      }
    `)
    const snap = await call('browser_snapshot', { interactiveOnly: true })
    const { operationId } = snap.structuredContent as { operationId: string }
    const steps = [
      { action: 'fill', target: '#city', value: 'Cedar' },
      { action: 'click', target: '#send' },
      { action: 'assert_text', target: '#receipt', value: 'Confirmed', timeoutMs: 180 },
    ]
    const failed = await call('browser_batch', { operationId, steps, returnSnapshot: true })
    expect(failed.structuredContent).toMatchObject({ status: 'failed', resumeFrom: 3, completed: 2 })
    const text = JSON.stringify(failed.content)
    expect(text).toContain('In queue')
    expect(text).toContain('<untrusted_page_content')
    const refresh = text.match(/\[(e\d+)\][^\]]*?Refresh status/)?.[1]
    expect(refresh).toBeTruthy()
    const cached = await call('browser_batch', { operationId, steps, returnSnapshot: true })
    expect(JSON.stringify(cached)).not.toContain('In queue')
    expect(JSON.stringify(cached)).not.toContain('Cedar')
    expect((await call('browser_click', { target: refresh })).isError).toBeFalsy()
    const rest = { operationId, steps: steps.slice(2), resumeFrom: 3, returnSnapshot: false }
    const resumed = await call('browser_batch', rest)
    expect(resumed.structuredContent).toMatchObject({
      status: 'verified', resumedFrom: 3, total: 3, completed: 3, checksPassed: 1,
    })
    expect(JSON.stringify(resumed)).not.toContain('Cedar')
    expect((await call('browser_batch', rest)).structuredContent).toMatchObject({ status: 'verified', cached: true })
    expect((await call('browser_batch', { operationId, steps })).structuredContent).toMatchObject({ cached: true })
    expect(await submits()).toBe('1')
  })

  it('checks the whole remaining plan, preserves absolute positions at successive stops and never repeats earlier writes', async () => {
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(tabId)
    const { operationId } = (await client.callTool('browser_snapshot', target)).structuredContent!
    const steps = [
      { action: 'assert_visible', target: '#send' },
      { action: 'click', target: '#send' },
      { action: 'assert_text', target: '#receipt', value: 'Reviewed', timeoutMs: 230 },
      { action: 'fill', target: '#city', value: 'Town' },
      { action: 'assert_text', target: '#receipt', value: 'Approved', timeoutMs: 230 },
      { action: 'assert_value', target: '#city', value: 'Town' },
    ]
    const run = (part: typeof steps, resumeFrom?: number) => client.callTool('browser_batch', {
      ...target, operationId, steps: part, resumeFrom, returnSnapshot: false,
    })
    const first = await run(steps)
    expect(first.structuredContent).toMatchObject({ status: 'failed', resumeFrom: 3, completed: 2 })
    expect(JSON.stringify(first.content)).not.toContain('<untrusted_page_content')
    await tab.page.assertLocator('#receipt', 'text', 'Confirmed', 1_500)
    await tab.page.evaluate("document.querySelector('#receipt').textContent = 'Reviewed'")
    for (const part of [steps.slice(2, 4), steps.slice(3), [...steps.slice(2), steps[1]],
        steps.slice(2).map(s => s.action === 'fill' ? { ...s, value: 'Other' } : s)]) {
      expect((await run(part, 3)).structuredContent).toMatchObject({ status: 'rejected', reason: 'operation_conflict' })
    }
    expect(await tab.page.evaluate("document.querySelector('#city').value")).toBe('')
    const second = await run(steps.slice(2), 3)
    expect(second.structuredContent).toMatchObject({
      status: 'failed', failedStep: 5, resumedFrom: 3, resumeFrom: 5, total: 6, completed: 4, checksPassed: 2,
    })
    expect(second.content[0].text).toContain('Step 5/6')
    await tab.page.evaluate("document.querySelector('#receipt').textContent = 'Approved'")
    const last = await run(steps.slice(4), 5)
    expect(last.structuredContent).toMatchObject({ status: 'verified', resumedFrom: 5, completed: 6, total: 6, checksPassed: 4 })
    expect(await submits()).toBe('1')
  })

  it('keeps the original failure and resume point if the requested failure snapshot cannot be read', async () => {
    const { operationId } = (await client.callTool('browser_snapshot', target)).structuredContent!
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(tabId)
    const capture = vi.spyOn(tab.snapshots, 'capture').mockRejectedValueOnce(new Error('no snapshot'))
    const steps = [
      { action: 'click', target: '#send' },
      { action: 'assert_text', target: '#receipt', value: 'Approved', timeoutMs: 200 },
    ]
    try {
      const result = await client.callTool('browser_batch', { ...target, operationId, steps, returnSnapshot: true })
      expect(result.structuredContent).toMatchObject({
        status: 'failed', completed: 1, failedStep: 2, resumeFrom: 2, snapshotUnavailable: true, reason: 'mismatch',
      })
    } finally {
      capture.mockRestore()
    }
    await tab.page.assertLocator('#receipt', 'text', 'Confirmed', 1_500)
    await tab.page.evaluate("document.querySelector('#receipt').textContent = 'Approved'")
    const ok = await client.callTool('browser_batch', { ...target, operationId, steps: steps.slice(1), resumeFrom: 2 })
    expect(ok.structuredContent).toMatchObject({ status: 'verified', resumedFrom: 2, completed: 2 })
    expect(await submits()).toBe('1')
  })
})
