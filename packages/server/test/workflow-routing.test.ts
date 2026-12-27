import { createHash } from 'node:crypto'
import { findTestChrome } from '../../../scripts/test-chrome.js'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { DemoSession } from '@browserpilot/protocol'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { launchManagedBrowser, type LaunchedBrowserHandle } from '../src/cli/launch.js'
import { AgentRunner, saveCustomAgentAdapter } from '../src/agent/index.js'
import { ShortcutCapture } from '../src/agent/shortcut-capture.js'
import { BrowserPilotDaemon } from '../src/daemon.js'
import { DaemonClient } from '../src/client.js'
import { getShortcut, saveShortcut } from '../src/shortcuts-memory.js'
import { shortcutRevision } from '../src/shortcut-run.js'
import { addSchedule, executeScheduledTask } from '../src/scheduler.js'
import { runCli } from './helpers/cli.js'

describe.skipIf(!findTestChrome())('workflows on browsers with overlapping tab IDs', () => {
  // A third Chrome can take up to 15s to start, before the workflow and profile cleanup.
  const extraBrowserTimeoutMs = 35_000
  const daemon = new BrowserPilotDaemon()
  const site = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.end(`<title>${req.url === '/A' ? 'A' : 'B'}</title><input id="name">`)
  })
  const browsers: LaunchedBrowserHandle[] = []
  const targets: Array<{ clientId: string; tabId: number }> = []
  let home: string
  let client: DaemonClient

  beforeAll(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-workflows-'))
    vi.stubEnv('BROWSERPILOT_HOME', home)
    vi.stubEnv('BROWSERPILOT_APPROVAL_MODE', 'off')
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve))
    const port = (site.address() as { port: number }).port
    client = new DaemonClient(await daemon.start({ port: 0 }))
    for (const title of ['A', 'B']) {
      const browser = await launchManagedBrowser({ headless: true, ephemeral: true })
      browsers.push(browser)
      const { clientId } = await client.connectDirectCDP(browser.endpoint)
      const manager = daemon.getManager(clientId)
      const tab = await manager.resolveActiveTab()
      await tab.page.navigate(`http://127.0.0.1:${port}/${title}`, { waitUntil: 'load' })
      targets.push({ clientId, tabId: tab.tabId })
    }
    expect(targets[0].tabId).toBe(targets[1].tabId)
    await saveShortcut({ name: 'draft', steps: [{ action: 'fill', target: '#name', value: 'edited' }] })
  }, 30_000)

  afterAll(async () => {
    await daemon.stop()
    await Promise.all(browsers.map((browser) => browser.close()))
    site.closeAllConnections()
    await new Promise<void>((resolve) => site.close(() => resolve()))
    vi.unstubAllEnvs()
    if (home) await fs.rm(home, { recursive: true, force: true })
  })

  async function inputValues() {
    return await Promise.all(targets.map(async ({ clientId, tabId }) => {
      const tab = await daemon.getManager(clientId).getOrAttachTab(tabId)
      return await tab.locator('#name').inputValue()
    }))
  }

  beforeEach(async () => {
    await client.selectClient(targets[1].clientId)
    for (const target of targets) {
      const tab = await daemon.getManager(target.clientId).getOrAttachTab(target.tabId)
      await tab.page.fill('#name', '')
    }
  })

  async function runPanelShortcut(target: Record<string, unknown>) {
    const { host, port, token } = client.config
    const response = await fetch(`http://${host}:${port}/api/shortcuts/run`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'draft', ...target }),
    })
    return await response.json() as { ok: boolean }
  }

  it('validates a replacement on the selected page without replaying or overwriting the saved flow', async () => {
    const { host, port, token } = client.config
    const { clientId, tabId } = targets[0]
    const tab = await daemon.getManager(clientId).getOrAttachTab(tabId)
    const { url } = await tab.page.getUrlAndTitle()
    const pageDigest = createHash('sha256').update(url).digest('hex')
    const original = await saveShortcut({ name: 'original', steps: [
      { action: 'navigate', url }, { action: 'fill', target: '#name', value: 'private' },
      { action: 'assert_visible', target: '#removed' },
    ] })
    const copy = (patch = {}) => fetch(`http://${host}:${port}/api/shortcuts/copy`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'original', revision: shortcutRevision(original), newName: 'updated',
        description: 'Updated', askForValues: true, fromCurrentPage: true,
        repair: { index: 2, selector: '#name', clientId, tabId, pageDigest, ...patch } }),
    })
    expect((await copy({ clientId: targets[1].clientId })).ok).toBe(false)
    expect((await copy({ selector: '#missing' })).ok).toBe(false)
    expect((await copy({ selector: 'e1' })).ok).toBe(false)
    expect(await getShortcut('updated')).toBeNull()
    const result = await copy()
    expect(result.status).toBe(200)
    expect(await result.text()).not.toContain('private')
    expect((await copy()).status).toBe(409)
    expect((await getShortcut('updated'))?.steps).toEqual([
      { action: 'fill', target: '#name', inputName: 'name', expectedOrigin: new URL(url).origin },
      { action: 'assert_visible', target: '#name', expectedOrigin: new URL(url).origin },
    ])
    expect(await getShortcut('original')).toEqual(original)
    expect(await inputValues()).toEqual(['', ''])
  })

  it('requires every input before executing a shortcut and binds CLI inputs only on the requested tab', async () => {
    await saveShortcut({ name: 'ask', steps: [
      { action: 'fill', target: '#name', value: 'never run on missing input' },
      { action: 'fill', target: '#name', inputName: 'value' },
      { action: 'assert_value', target: '#name', inputName: 'value' },
    ] })
    expect(await runPanelShortcut({ name: 'ask', ...targets[0] })).toMatchObject({ ok: false })
    expect(await inputValues()).toEqual(['', ''])
    const result = await runCli(home, ['shortcut', 'run', 'ask', '--client', targets[0].clientId,
      '--tab', String(targets[0].tabId), '--inputs', JSON.stringify({ value: 'changed once' })])
    expect(result.code, result.stderr).toBe(0)
    expect(await inputValues()).toEqual(['changed once', ''])
    expect(await fs.readFile(path.join(home, 'shortcuts/ask.json'), 'utf8')).not.toContain('changed once')
  })

  it('edits only the originating browser and leaves the pinned default alone', async () => {
    expect(await runPanelShortcut(targets[0])).toMatchObject({ ok: true })
    expect(await inputValues()).toEqual(['edited', ''])
    expect((await client.health()).primaryClientId).toBe(targets[1].clientId)
  })

  it.each([undefined, '', 'cdp_retired', 'cdp'])('never substitutes another connection for panel client %s', async (clientId) => {
    const result = await runPanelShortcut({ clientId, tabId: targets[0].tabId })
    expect(await inputValues()).toEqual(['', ''])
    expect(result.ok).toBe(false)
  })

  it('rejects an invalid final step before executing the first mutation', async () => {
    const steps = [{ action: 'fill', target: '#name', value: 'changed' }, { action: 'assert_value', target: '#name' }]
    const file = path.join(home, 'invalid-flow.json')
    await fs.writeFile(file, JSON.stringify({ version: 1, steps }))
    const run = await runCli(home, ['run', file, '--client', targets[0].clientId])
    expect(await inputValues()).toEqual(['', ''])
    expect(run).toMatchObject({ code: 1, stderr: expect.stringMatching(/step 2\/2.*value/i) })
    const batch = await client.callTool('browser_batch', { ...targets[1], steps })
    expect(batch.isError).toBe(true)
    expect(await inputValues()).toEqual(['', ''])
    await expect(saveShortcut({ name: 'invalid', steps })).rejects.toThrow(/step 2\/2.*value/i)
  })

  it('keeps the original browser for every CLI step if the pinned default changes mid-run', async () => {
    const file = path.join(home, 'locked.json')
    await fs.writeFile(file, JSON.stringify([
      { action: 'fill', target: '#name', value: 'ready' },
      { action: 'wait', ms: 850 },
      { action: 'fill', target: '#name', value: 'finished' },
    ]))
    const pending = runCli(home, ['run', file])
    await expect.poll(inputValues, { timeout: 4000 }).toEqual(['', 'ready'])
    await client.selectClient(targets[0].clientId)
    const result = await pending
    expect(result.code, result.stderr).toBe(0)
    expect(await inputValues()).toEqual(['', 'finished'])
  }, 10_000)

  it('stops the original recording even after another browser becomes the default', async () => {
    const pending = runCli(home, ['codegen', '--duration', '2', '--format', 'batch'])
    const recording = async () => (await client.callTool('browser_action_recorder', {
      ...targets[1], action: 'status',
    })).meta?.recording
    await expect.poll(recording, { timeout: 3500 }).toBe(true)
    await client.selectClient(targets[0].clientId)
    const result = await pending
    expect(result.code, result.stderr).toBe(0)
    expect(await recording()).toBe(false)
    expect(JSON.parse(result.stdout)[0].url).toContain('B')
  }, 10_000)

  it.each([['--tab'], ['--tab', 'abc'], ['--tab', '0.5'], ['--client='], ['--profile'], ['--browser', 'cdp']])(
    'refuses missing, malformed or ambiguous CLI targets (%s %s) without changing either page',
    async (...args) => {
      const file = path.join(home, 'fill.json')
      await fs.writeFile(file, JSON.stringify([{ action: 'fill', target: '#name', value: 'unwanted' }]))
      const run = await runCli(home, ['run', file, ...args])
      expect(await inputValues()).toEqual(['', ''])
      expect(run.code).toBe(1)
    },
  )

  it('holds the same manager and tab throughout a scheduled run when the default changes', async () => {
    await saveShortcut({ name: 'scheduled-draft', steps: [
      { action: 'fill', target: '#name', value: 'ready' },
      { action: 'wait', ms: 850 },
      { action: 'fill', target: '#name', value: 'finished' },
    ] })
    const task = await addSchedule({ name: 'daily', every: '1h', shortcut: 'scheduled-draft', headless: false })
    const run = executeScheduledTask(task, () => ({
      getManager: (id) => daemon.getManager(id), listClients: () => daemon.listClients(),
    }))
    await expect.poll(inputValues, { timeout: 4000 }).toEqual(['', 'ready'])
    await client.selectClient(targets[0].clientId)
    expect(await run).toMatchObject({ ok: true })
    expect(await inputValues()).toEqual(['', 'finished'])
  }, 10_000)

  it('honors explicit tabs when manually triggering a scheduled flow on an active browser', async () => {
    const task = await addSchedule({ name: 'on-demand', every: '1h', shortcut: 'draft', headless: false })
    const report = await client.callTool('browser_schedule', {
      action: 'run_now', id: task.id, clientId: targets[1].clientId, tabId: 999999,
    })
    expect(await inputValues()).toEqual(['', ''])
    expect(report.isError).toBe(true)
    expect(report.content[0].text).toContain('999999')
  })

  it.each([undefined, null, '1', -1, 1.2])('rejects an incomplete panel target with tab %s', async (tabId) => {
    const result = await runPanelShortcut({ clientId: targets[0].clientId, tabId })
    expect(await inputValues()).toEqual(['', ''])
    expect(result.ok).toBe(false)
  })

  it('binds an agent MCP call without tool arguments to the browser requested in ask', async () => {
    const script = path.join(home, 'agent.mjs')
    await fs.writeFile(script, `
      const send = async (method, params) => {
        const response = await fetch(process.env.BROWSERPILOT_MCP_URL, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer ' + process.env.BROWSERPILOT_DAEMON_TOKEN,
            'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        })
        const line = (await response.text()).split('\\n').find((s) => s.startsWith('data: '))
        const output = JSON.parse(line.slice(6))
        if (!output.result || output.result.isError) throw new Error(JSON.stringify(output))
        return output.result
      }
      const tools = (await send('tools/list', {})).tools.map(tool => tool.name)
      if (!tools.includes('browser_batch') || tools.includes('browser_exec')) throw new Error('Expected browser-only tools')
      const call = (name, args) => send('tools/call', { name, arguments: args })
      const snap = await call('browser_snapshot', { interactiveOnly: true })
      const ref = /\\[(e\\d+)\\] textbox/.exec(snap.content[0].text)?.[1]
      if (!ref) throw new Error('Missing textbox')
      const { operationId } = snap.structuredContent
      if (!operationId) throw new Error('No operation ID on browser-only observation')
      const { structuredContent } = await call('browser_batch', {
        operationId, steps: [
          { action: 'fill', target: ref, value: 'from-agent' },
          { action: 'assert_value', target: ref, value: 'from-agent' },
        ], returnSnapshot: false,
      })
      const lookup = (await call('browser_batch', { operationId })).structuredContent
      if (!lookup.cached || lookup.status !== 'verified' || lookup.completed !== 2) throw new Error('Missing cached receipt')
      const target = new URL(process.env.BROWSERPILOT_MCP_URL).searchParams
      if (structuredContent.status !== 'verified' || structuredContent.clientId !== target.get('clientId') ||
          structuredContent.tabId !== Number(target.get('tabId'))) throw new Error('Missing bound receipt')
      console.log('done')
    `)
    const id = 'workflow-agent'
    await saveCustomAgentAdapter({
      id, name: 'Local workflow fixture', protocol: 'stdio',
      command: process.execPath, args: [script], mcpInjection: 'env-only',
    })
    const ask = (clientId: string, tabId: number) =>
      runCli(home, ['ask', 'Fill the test form', '--agent', id, '--client', clientId, '--tab', String(tabId)])
    const { clientId, tabId } = targets[0]
    const valid = await ask(clientId, tabId)
    expect(valid.code, valid.stderr).toBe(0)
    expect(await inputValues()).toEqual(['from-agent', ''])
    expect((await ask('ext_00000000', tabId)).code).toBe(1)
    expect((await ask(clientId, 999999)).code).toBe(1)
    expect(await inputValues()).toEqual(['from-agent', ''])
  }, 15_000)

  it('checks a temporary demo page in the requested browser without touching open forms', async () => {
    const before = await Promise.all(targets.map(({ clientId }) => daemon.getManager(clientId).listTabs()))
    const result = await runCli(home, ['doctor', '--smoke', '--json', '--client', targets[0].clientId], 16_000)
    expect(result.code, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({
      ready: true, stage: 'verified', connectedBrowsers: 2, selectedClientId: targets[0].clientId,
      pageRead: { status: 'passed', title: 'BrowserPilot Demo' },
    })
    const unknown = await runCli(home, ['doctor', '--smoke', '--json', '--client', 'ext_00000000'])
    expect(unknown.code).toBe(1)
    expect(JSON.parse(unknown.stdout)).toMatchObject({ ready: false, stage: 'select-browser' })
    for (const [i, { clientId }] of targets.entries()) {
      const tabs = await daemon.getManager(clientId).listTabs()
      expect(tabs.map((t) => t.tabId)).toEqual(before[i].map((t) => t.tabId))
    }
    expect(await inputValues()).toEqual(['', ''])
  }, 25_000)

  it('stops before mutation if the flow contains a redacted credential placeholder', async () => {
    const file = path.join(home, 'redacted.json')
    const steps = [
      { action: 'fill', target: '#name', value: 'changed' },
      { action: 'fill', target: '#name', value: '<REDACTED_PASSWORD>' },
    ]
    await fs.writeFile(file, JSON.stringify(steps))
    const result = await runCli(home, ['run', file, '--client', targets[0].clientId])
    expect(await inputValues()).toEqual(['', ''])
    expect(result).toMatchObject({ code: 1, stderr: expect.stringMatching(/step 2\/2.*redacted/i) })
    const batch = await client.callTool('browser_batch', { ...targets[1], steps })
    expect(batch.isError).toBe(true)
    expect(await inputValues()).toEqual(['', ''])
  })

  it('does not continue a running workflow on the remaining tab when its target closes', async () => {
    const { clientId, tabId } = targets[0]
    const manager = daemon.getManager(clientId)
    const source = await manager.getOrAttachTab(tabId)
    const page = await manager.openTab({ url: 'about:blank' })
    await page.page.navigate((await source.page.getUrlAndTitle()).url, { waitUntil: 'load' })
    const file = path.join(home, 'closed.json')
    await fs.writeFile(file, JSON.stringify([
      { action: 'fill', target: '#name', value: 'ready' },
      { action: 'wait', ms: 850 },
      { action: 'fill', target: '#name', value: 'should never run' },
    ]))
    // DOM input can change before CDP acknowledges the write. Wait for the CLI
    // to confirm step 1 so the close exercises routing of the subsequent steps.
    let progress = ''
    const pending = runCli(home, ['run', file, '--client', clientId, '--tab', String(page.tabId)], 8000,
      (chunk) => { progress += chunk })
    await expect.poll(() => progress, { timeout: 4000 }).toContain('[1/3] fill')
    expect(await page.locator('#name').inputValue()).toBe('ready')
    await manager.closeTab(page.tabId)
    const run = await pending
    expect(run.code).toBe(1)
    expect(run.stderr).toMatch(/Step [23]\/3/)
    expect(await inputValues()).toEqual(['', ''])
  }, 10_000)

  it('stops polling and exits when the original recorder is no longer active', async () => {
    const target = targets[0]
    const pending = runCli(home, ['codegen', '--client', target.clientId, '--tab', String(target.tabId), '--format', 'batch'], 5_000)
    await expect.poll(async () => (await client.callTool('browser_action_recorder', { ...target, action: 'status' })).meta?.recording,
      { timeout: 2500 }).toBe(true)
    await client.callTool('browser_action_recorder', { ...target, action: 'stop' })
    const result = await pending
    expect(result.code).toBe(1)
    expect(result.stderr).toMatch(/recording.*stopped|recorder.*inactive/i)
    expect(result.stdout).toBe('')
    expect(await inputValues()).toEqual(['', ''])
  }, 10_000)

  it('cannot stop or export a replacement recording started on the same tab', async () => {
    const target = targets[0]
    const record = (action: string) => client.callTool('browser_action_recorder', { ...target, action })
    const pending = runCli(home, ['codegen', '--client', target.clientId, '--duration', '1.5', '--format', 'batch'])
    await expect.poll(async () => (await record('status')).meta?.recording, { timeout: 2500 }).toBe(true)
    await record('stop')
    await record('start')
    try {
      const result = await pending
      expect(result.code).toBe(1)
      expect(result.stdout).toBe('')
      expect((await record('status')).meta?.recording).toBe(true)
    } finally {
      await record('stop')
    }
  }, 10_000)

  it('retires a disconnected browser and never reuses its tab number during a workflow', async () => {
    const third = await launchManagedBrowser({ headless: true, ephemeral: true })
    try {
      const { clientId } = await client.connectDirectCDP(third.endpoint)
      const page = await daemon.getManager(clientId).resolveActiveTab()
      const original = await daemon.getManager(targets[0].clientId).getOrAttachTab(targets[0].tabId)
      await page.page.navigate((await original.page.getUrlAndTitle()).url, { waitUntil: 'load' })
      const file = path.join(home, 'disconnect.json')
      await fs.writeFile(file, JSON.stringify([
        { action: 'fill', target: '#name', value: 'ready' },
        { action: 'wait', ms: 1000 },
        { action: 'fill', target: '#name', value: 'must stay isolated' },
      ]))
      const pending = runCli(home, ['run', file, '--client', clientId, '--tab', String(page.tabId)])
      await expect.poll(() => page.locator('#name').inputValue(), { timeout: 4000 }).toBe('ready')
      await third.close()
      expect((await pending).code).toBe(1)
      expect(await inputValues()).toEqual(['', ''])
      const health = await client.health()
      expect(health.clients.map((c) => c.clientId)).not.toContain(clientId)
      expect(health.primaryClientId).toBe(targets[1].clientId)
      expect((await runPanelShortcut({ clientId, tabId: page.tabId })).ok).toBe(false)
      expect(await inputValues()).toEqual(['', ''])
    } finally {
      await third.close()
    }
  }, extraBrowserTimeoutMs)

  it('demands a choice for unpinned multi-browser workflows before applying any change', async () => {
    const unpinned = new BrowserPilotDaemon()
    const other = new DaemonClient(await unpinned.start({ port: 0, persistRuntime: false }))
    try {
      const a = await other.connectDirectCDP(browsers[0].endpoint)
      await other.connectDirectCDP(browsers[1].endpoint)
      expect((await other.health()).primaryClientId).toBeNull()
      expect((await other.callTool('browser_status')).isError).not.toBe(true)
      await expect(other.resolveTarget({})).rejects.toThrow(/multiple browsers/i)
      const steps = [{ action: 'fill', target: '#name', value: 'unwanted' }]
      const batch = await other.callTool('browser_batch', { steps })
      const shortcut = await other.callTool('browser_shortcuts', { action: 'run', name: 'draft' })
      expect(await inputValues()).toEqual(['', ''])
      for (const outcome of [batch, shortcut]) {
        expect(outcome.isError).toBe(true)
        expect(outcome.content[0].text).toMatch(/multiple browsers/i)
      }
      await other.selectClient(a.clientId)
      const ok = await other.callTool('browser_shortcuts', { action: 'run', name: 'draft' })
      expect(ok.isError).not.toBe(true)
      expect(await inputValues()).toEqual(['edited', ''])
    } finally {
      await unpinned.stop()
    }
  }, 15_000)

  it.each(['http', 'stdio'])('keeps the agent tab across %s MCP calls and rejects conflicting clients', async (mode) => {
    const { clientId, tabId } = targets[0]
    const manager = daemon.getManager(clientId)
    const active = await manager.openTab({ url: 'about:blank', active: true })
    const mcp = new Client({ name: 'workflow-test', version: '1' })
    const { host, port, token } = client.config
    const daemonUrl = `http://${host}:${port}`
    const url = new URL(`${daemonUrl}/mcp?clientId=${clientId}&tabId=${tabId}`)
    const capture = new ShortcutCapture(clientId)
    const lookup = vi.spyOn(AgentRunner.prototype, 'getShortcutCapture')
      .mockImplementation(key => key === 'this-turn' ? capture : undefined)
    url.searchParams.set('capture', 'this-turn')
    try {
      await active.page.navigate((await (await manager.getOrAttachTab(tabId)).page.getUrlAndTitle()).url, { waitUntil: 'load' })
      const transport = mode === 'http'
        ? new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: 'Bearer ' + token } } })
        : new StdioClientTransport({
          command: process.execPath, args: [path.resolve(import.meta.dirname, '../dist/cli.js'), 'mcp'],
          env: { BROWSERPILOT_HOME: home, BROWSERPILOT_DAEMON_URL: daemonUrl, BROWSERPILOT_DAEMON_TOKEN: token, BROWSERPILOT_MCP_URL: url.toString() },
        })
      await mcp.connect(transport)
      const args = { target: '#name', value: 'bound' }
      const result = await mcp.callTool({ name: 'browser_fill', arguments: args })
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true)
      // A concurrent caller on the same tab must not contribute to the draft.
      await client.callTool('browser_wait', { clientId, tabId, selector: '#name', expectedValue: 'bound' })
      const draft = capture.finish()
      expect(draft).toMatchObject({ steps: [{ action: 'fill', target: '#name', inputName: 'name' }], checked: false })
      expect(JSON.stringify(draft)).not.toContain('bound')
      const conflict = mcp.callTool({ name: 'browser_fill', arguments: { ...args, clientId: targets[1].clientId } })
      await expect(conflict).rejects.toThrow(/another browser/)
      expect(await inputValues()).toEqual(['bound', ''])
      expect(await active.locator('#name').inputValue()).toBe('')
    } finally {
      lookup.mockRestore()
      await mcp.close()
      await manager.closeTab(active.tabId)
    }
  }, 15_000)

  it('requires a tab ID when an attached direct browser contains multiple pages', async () => {
    const { clientId, tabId } = targets[0]
    const manager = daemon.getManager(clientId)
    const source = await manager.getOrAttachTab(tabId)
    const additional = await manager.openTab({ url: 'about:blank', active: false })
    try {
      await additional.page.navigate((await source.page.getUrlAndTitle()).url, { waitUntil: 'load' })
      const file = path.join(home, 'multiple-pages.json')
      const steps = [{ action: 'fill', target: '#name', value: 'selected' }]
      await fs.writeFile(file, JSON.stringify(steps))
      const ambiguous = await runCli(home, ['run', file, '--client', clientId])
      expect(await inputValues()).toEqual(['', ''])
      expect(await additional.locator('#name').inputValue()).toBe('')
      expect(ambiguous).toMatchObject({ code: 1, stderr: expect.stringContaining('--tab') })
      const batch = await client.callTool('browser_batch', { clientId, steps })
      expect(batch.isError).toBe(true)
      const confirmed = await runCli(home, ['run', file, '--client', clientId, '--tab', String(additional.tabId)])
      expect(confirmed.code, confirmed.stderr).toBe(0)
      expect(await additional.locator('#name').inputValue()).toBe('selected')
      expect(await inputValues()).toEqual(['', ''])
    } finally {
      await manager.closeTab(additional.tabId)
    }
  }, 12_000)

  async function openPanelRun(name: string, target = targets[0], options: Record<string, unknown> = {}, route = 'run', family = 'shortcuts') {
    const { host, port, token } = client.config
    const response = await fetch('http://' + host + ':' + port + '/api/' + family + '/' + route, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ name, ...target, ...options }),
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('text/event-stream')
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
    let buffer = ''
    async function next() {
      while (!buffer.includes('\n\n')) {
        const { value, done } = await reader.read()
        if (done) throw new Error('Unexpected end of shortcut stream')
        buffer += value
      }
      const end = buffer.indexOf('\n\n')
      const frame = buffer.slice(0, end)
      buffer = buffer.slice(end + 2)
      return JSON.parse(frame.slice('data: '.length))
    }
    return { next, cancel: () => reader.cancel() }
  }

  it('streams the verified prefix and failed assertion without exposing form values', async () => {
    await saveShortcut({ name: 'check-draft', steps: [
      { action: 'fill', target: '#name', value: 'private-input' },
      { action: 'assert_value', target: '#name', value: 'private-expectation', timeoutMs: 120 },
      { action: 'fill', target: '#name', value: 'should-not-run' },
    ] })
    const run = await openPanelRun('check-draft')
    const start = await run.next()
    expect(start).toMatchObject({ type: 'start', runId: expect.any(String), actions: ['fill', 'assert_value', 'fill'] })
    const progress = await run.next()
    expect(progress).toEqual({ type: 'progress', runId: start.runId, status: 'running', completed: 1 })
    const end = await run.next()
    expect(end).toMatchObject({ type: 'finish', runId: start.runId, status: 'failed', completed: 1, reason: 'assertion' })
    expect(JSON.stringify([start, progress, end])).not.toMatch(/private-|should-not-run/)
    expect(await inputValues()).toEqual(['private-input', ''])
  })

  async function control(runId: string, action: string, target = targets[0], pageDigest?: string) {
    const { host, port, token } = client.config
    const res = await fetch('http://' + host + ':' + port + '/api/shortcuts/control', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...target, runId, action, pageDigest }),
    })
    return res.status
  }

  it('hands the page to the user between steps and resumes without repeating a write', async () => {
    await saveShortcut({ name: 'handoff', steps: [
      { action: 'fill', target: '#name', value: 'draft' },
      { action: 'wait', ms: 700 },
      { action: 'assert_value', target: '#name', value: 'reviewed', timeoutMs: 200 },
    ] })
    const run = await openPanelRun('handoff')
    const { runId } = await run.next()
    expect(await run.next()).toMatchObject({ status: 'running', completed: 1 })
    expect(await control(runId, 'pause', targets[1])).toBe(404)
    expect(await control(runId, 'pause')).toBe(200)
    expect(await run.next()).toMatchObject({ status: 'pausing', completed: 1 })
    expect(await run.next()).toMatchObject({ status: 'paused', completed: 2 })
    expect(await inputValues()).toEqual(['draft', ''])
    const { clientId, tabId } = targets[0]
    await (await daemon.getManager(clientId).getOrAttachTab(tabId)).page.fill('#name', 'reviewed')
    expect(await control(runId, 'resume')).toBe(200)
    expect(await run.next()).toMatchObject({ status: 'running', completed: 2 })
    expect(await run.next()).toMatchObject({ type: 'finish', status: 'done', completed: 3 })
    expect(await inputValues()).toEqual(['reviewed', ''])
    expect(await control(runId, 'resume')).toBe(404)
  })

  it('protects a paused tab from a second panel start and releases it after stop', async () => {
    await saveShortcut({ name: 'pause-edit', steps: [
      { action: 'wait', ms: 550 },
      { action: 'fill', target: '#name', value: 'unwanted' },
    ] })
    const run = await openPanelRun('pause-edit')
    const { runId } = await run.next()
    try {
      expect(await control(runId, 'pause')).toBe(200)
      expect(await run.next()).toMatchObject({ status: 'pausing' })
      expect(await run.next()).toMatchObject({ status: 'paused', completed: 1 })
      expect(await runPanelShortcut(targets[0])).toMatchObject({ ok: false })
      expect(await runPanelShortcut(targets[1])).toMatchObject({ ok: true })
      expect(await control(runId, 'stop')).toBe(200)
      expect(await run.next()).toMatchObject({ status: 'stopping' })
      expect(await run.next()).toMatchObject({ status: 'stopped', completed: 1 })
      expect(await inputValues()).toEqual(['', 'edited'])
      expect(await runPanelShortcut(targets[0])).toMatchObject({ ok: true })
    } finally {
      await run.cancel()
    }
  })

  async function getRevision(name: string) {
    const { host, port, token } = client.config
    const response = await fetch('http://' + host + ':' + port + '/api/shortcuts', {
      headers: { Authorization: 'Bearer ' + token },
    })
    const { shortcuts } = await response.json() as { shortcuts: { name: string; revision: string }[] }
    return shortcuts.find((s) => s.name === name)!.revision
  }

  it('refuses an edited definition before replaying a previously reviewed shortcut', async () => {
    await saveShortcut({ name: 'revision', steps: [{ action: 'fill', target: '#name', value: 'reviewed' }] })
    const revision = await getRevision('revision')
    expect(revision).toEqual(expect.any(String))
    await saveShortcut({ name: 'revision', steps: [{ action: 'fill', target: '#name', value: 'unreviewed' }] })
    const run = await openPanelRun('revision', targets[0], { revision })
    expect(await run.next()).toMatchObject({ type: 'finish', status: 'failed', reason: 'changed', completed: 0 })
    expect(await inputValues()).toEqual(['', ''])
  })

  it('does not start a write when the reviewed page changed within the same tab', async () => {
    const run = await openPanelRun('draft', targets[0], { pageDigest: '0'.repeat(64) })
    expect(await run.next()).toMatchObject({ type: 'finish', status: 'failed', reason: 'target', completed: 0 })
    expect(await inputValues()).toEqual(['', ''])
  })

  it.each(['stop', 'disconnect'])('skips later writes on %s during a step', async (action) => {
    await saveShortcut({ name: 'interrupted', steps: [
      { action: 'wait', ms: 600 },
      { action: 'fill', target: '#name', value: 'never' },
    ] })
    const run = await openPanelRun('interrupted')
    const { runId } = await run.next()
    if (action === 'stop') {
      expect(await control(runId, 'stop')).toBe(200)
      expect(await run.next()).toMatchObject({ status: 'stopping', completed: 0 })
      expect(await run.next()).toMatchObject({ type: 'finish', status: 'stopped', completed: 1 })
    } else {
      await run.cancel()
      await expect.poll(() => control(runId, 'resume'), { timeout: 3000 }).toBe(404)
    }
    expect(await inputValues()).toEqual(['', ''])
  })

  it('rechecks exactly one assertion without replaying preceding or subsequent actions', async () => {
    const target = targets[0]
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(target.tabId)
    await tab.page.fill('#name', 'manually fixed')
    await saveShortcut({ name: 'check-only', steps: [
      { action: 'fill', target: '#name', value: 'before' },
      { action: 'assert_value', target: '#name', value: 'manually fixed', timeoutMs: 150 },
      { action: 'fill', target: '#name', value: 'after' },
    ] })
    const revision = await getRevision('check-only')
    const pageDigest = createHash('sha256').update((await tab.page.getUrlAndTitle()).url).digest('hex')
    const options = { revision, pageDigest }
    const check = await openPanelRun('check-only', target, { ...options, index: 1 }, 'recheck')
    expect(await check.next()).toMatchObject({ type: 'start', actions: ['assert_value'] })
    expect(await check.next()).toMatchObject({ type: 'finish', completed: 1, status: 'done' })
    for (const index of [0, 2, 3]) {
      const refused = await openPanelRun('check-only', target, { ...options, index }, 'recheck')
      expect(await refused.next()).toMatchObject({ type: 'finish', completed: 0, status: 'failed' })
    }
    expect(await inputValues()).toEqual(['manually fixed', ''])
  })

  it('releases a paused run if its browser disappears and never continues on the default', async () => {
    const browser = await launchManagedBrowser({ headless: true, ephemeral: true })
    browsers.push(browser)
    const { clientId } = await client.connectDirectCDP(browser.endpoint)
    const tab = await daemon.getManager(clientId).resolveActiveTab()
    const { port } = site.address() as { port: number }
    await tab.page.navigate('http://127.0.0.1:' + port + '/handoff', { waitUntil: 'load' })
    const target = { clientId, tabId: tab.tabId }
    await saveShortcut({ name: 'lost-browser', steps: [
      { action: 'wait', ms: 700 },
      { action: 'fill', target: '#name', value: 'unwanted' },
    ] })
    const run = await openPanelRun('lost-browser', target)
    try {
      const { runId } = await run.next()
      expect(await control(runId, 'pause', target)).toBe(200)
      expect(await run.next()).toMatchObject({ status: 'pausing' })
      expect(await run.next()).toMatchObject({ status: 'paused', completed: 1 })
      await browser.close()
      await expect.poll(() => control(runId, 'pause', target), { timeout: 2500 }).toBe(404)
      expect(await run.next()).toMatchObject({ type: 'finish', status: 'failed', reason: 'target', completed: 1 })
      expect(await inputValues()).toEqual(['', ''])
    } finally {
      await run.cancel()
    }
  }, extraBrowserTimeoutMs)

  it('can advance a quick flow one action at a time without racing the next click', async () => {
    const target = targets[0]
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(target.tabId)
    await saveShortcut({ name: 'by-step', steps: [
      { action: 'fill', target: '#name', value: 'first' },
      { action: 'fill', target: '#name', value: 'second' },
      { action: 'fill', target: '#name', value: 'third' },
    ] })
    const revision = await getRevision('by-step')
    const pageDigest = createHash('sha256').update((await tab.page.getUrlAndTitle()).url).digest('hex')
    const run = await openPanelRun('by-step', target, { revision, pageDigest }, 'step')
    try {
      const { runId } = await run.next()
      expect(await run.next()).toMatchObject({ status: 'paused', completed: 1 })
      expect(await inputValues()).toEqual(['first', ''])
      expect(await control(runId, 'next')).toBe(200)
      expect(await run.next()).toMatchObject({ status: 'running', completed: 1 })
      expect(await run.next()).toMatchObject({ status: 'paused', completed: 2 })
      expect(await inputValues()).toEqual(['second', ''])
      expect(await control(runId, 'stop')).toBe(200)
      expect(await run.next()).toMatchObject({ status: 'stopping' })
      expect(await run.next()).toMatchObject({ status: 'stopped', completed: 2 })
      expect(await inputValues()).toEqual(['second', ''])
    } finally {
      await run.cancel()
    }
  })

  it('compares the reviewed handoff page again at resume, before the next write', async () => {
    const target = targets[0]
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(target.tabId)
    const { url } = await tab.page.getUrlAndTitle()
    await saveShortcut({ name: 'same-tab', steps: [
      { action: 'fill', target: '#name', value: 'first' },
      { action: 'fill', target: '#name', value: 'wrong page' },
    ] })
    const revision = await getRevision('same-tab')
    const pageDigest = createHash('sha256').update(url).digest('hex')
    const run = await openPanelRun('same-tab', target, { revision, pageDigest }, 'step')
    try {
      const { runId } = await run.next()
      expect(await run.next()).toMatchObject({ status: 'paused', completed: 1 })
      await tab.page.navigate(url + '?other', { waitUntil: 'load' })
      expect(await control(runId, 'resume', target, pageDigest)).toBe(200)
      expect(await run.next()).toMatchObject({ type: 'finish', status: 'failed', reason: 'target', completed: 1 })
      expect(await inputValues()).toEqual(['', ''])
    } finally {
      await run.cancel()
      await tab.page.navigate(url, { waitUntil: 'load' })
    }
  })

  it('reports an unknown outcome when transport is lost during an already delivered action', async () => {
    const browser = await launchManagedBrowser({ headless: true, ephemeral: true })
    browsers.push(browser)
    const { clientId } = await client.connectDirectCDP(browser.endpoint)
    const { tabId } = await daemon.getManager(clientId).resolveActiveTab()
    let deliveries = 0
    const slow = http.createServer(() => { deliveries++ })
    try {
      await new Promise<void>((resolve) => slow.listen(0, '127.0.0.1', resolve))
      const { port } = slow.address() as { port: number }
      await saveShortcut({ name: 'lost-response', steps: [
        { action: 'navigate', url: 'http://127.0.0.1:' + port + '/pending?token=private' },
        { action: 'fill', target: '#name', value: 'unwanted' },
      ] })
      const run = await openPanelRun('lost-response', { clientId, tabId })
      expect(await run.next()).toMatchObject({ type: 'start' })
      await expect.poll(() => deliveries, { timeout: 8_000 }).toBe(1)
      await browser.close()
      const end = await run.next()
      expect(end).toMatchObject({ type: 'finish', status: 'unknown', completed: 0 })
      expect(JSON.stringify(end)).not.toContain('private')
      expect(deliveries).toBe(1)
      expect(await inputValues()).toEqual(['', ''])
    } finally {
      slow.closeAllConnections()
      await new Promise<void>((resolve) => slow.close(() => resolve()))
    }
  }, extraBrowserTimeoutMs)

  it('does not leave an abandoned panel timer blocking the tab after a disconnect', async () => {
    await saveShortcut({ name: 'orphan', steps: [
      { action: 'wait', ms: 4000 },
      { action: 'fill', target: '#name', value: 'unwanted' },
    ] })
    const run = await openPanelRun('orphan')
    const { runId } = await run.next()
    await run.cancel()
    await expect.poll(() => control(runId, 'resume'), { timeout: 1200 }).toBe(404)
    expect(await inputValues()).toEqual(['', ''])
  })

  it('keeps script output for chat but never executes a script as a step or a recheck', async () => {
    const target = targets[0]
    const tab = await daemon.getManager(target.clientId).getOrAttachTab(target.tabId)
    await saveShortcut({ name: 'script-check', code: 'await fill("#name", "example"); console.log("saved")' })
    const revision = await getRevision('script-check')
    const pageDigest = createHash('sha256').update((await tab.page.getUrlAndTitle()).url).digest('hex')
    for (const route of ['step', 'recheck']) {
      const refused = await openPanelRun('script-check', target, { revision, pageDigest, index: 0 }, route)
      expect(await refused.next()).toMatchObject({ type: 'finish', status: 'failed', completed: 0 })
      expect(await inputValues()).toEqual(['', ''])
    }
    const script = await openPanelRun('script-check', target, { revision, pageDigest })
    const start = await script.next()
    expect(start).toMatchObject({ type: 'start', actions: ['script'] })
    expect(JSON.stringify(start)).not.toContain('example')
    expect(await script.next()).toMatchObject({ status: 'done', completed: 1, output: expect.stringContaining('saved') })
    expect(await inputValues()).toEqual(['example', ''])
  })

  it('reports the compared text on a failed flow check, with a normalized last observation', async () => {
    const { clientId, tabId } = targets[0]
    const tab = await daemon.getManager(clientId).getOrAttachTab(tabId)
    await tab.page.evaluate(`document.querySelector('#result')?.remove();
      const node = document.createElement('span')
      node.id = 'result'
      node.textContent = '  待处理    4 笔  '
      document.body.append(node)`)
    // Both diagnostic tests need at least one completed browser observation
    // before the intentionally failing assertion reaches its deadline.
    await saveShortcut({ name: 'diff', steps: [
      { action: 'assert_text', target: '#result', value: '待处理 3 笔', timeoutMs: 600 },
    ] })
    const run = await openPanelRun('diff')
    expect(await run.next()).toMatchObject({ type: 'start', actions: ['assert_text'] })
    expect(await run.next()).toMatchObject({
      status: 'failed', reason: 'assertion', completed: 0,
      diagnostic: { kind: 'text', problem: 'mismatch', expected: '待处理 3 笔', actual: '待处理 4 笔' },
    })
  })

  it('omits both sides when the checked text is sensitive, editable, or too long', async () => {
    const { clientId, tabId } = targets[0]
    const tab = await daemon.getManager(clientId).getOrAttachTab(tabId)
    const samples = [
      '<div id="public" contenteditable="true">customer draft</div>',
      '<section aria-label="Verification code"><span id="public">473295</span></section>',
      '<div id="public" data-token="private"><span>private summary</span></div>',
      '<div id="public"><span class="credential">sensitive text</span></div>',
      '<div id="public"><span aria-label="verification code">abdc</span></div>',
      '<section data-private><span id="public">sensitive text</span></section>',
      '<span id="public" data-testid="user-pin">abc</span>',
      '<div id="public">tester@example.test</div>',
      '<div id="public">https://example.test/a?key=private</div>',
      '<span id="public">' + 'long text '.repeat(24) + '</span>',
      '<div id="public"><input type="password" value="hidden">account panel</div>',
    ]
    await saveShortcut({ name: 'private-diff', steps: [
      { action: 'assert_text', target: '#public', value: 'expected text', timeoutMs: 500 },
    ] })
    for (const html of samples) {
      await tab.page.evaluate(`document.querySelector('#example')?.remove(); {
        const box = document.createElement('div'); box.id = 'example';
        box.innerHTML = ${JSON.stringify(html)}; document.body.append(box) }`)
      const run = await openPanelRun('private-diff')
      await run.next()
      const end = await run.next()
      expect(end.status).toBe('failed')
      expect(end.diagnostic, html.slice(0, 60)).toEqual({ kind: 'text', problem: 'mismatch' })
    }
  }, 15_000)

  async function requestDemo(body: Record<string, unknown>) {
    const { host, port, token } = client.config
    const response = await fetch('http://' + host + ':' + port + '/api/demo/open', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    return { status: response.status, data: await response.json() as DemoSession }
  }

  it('opens a fresh local order demo on the requesting browser and reuses only its own tab', async () => {
    const { clientId, tabId } = targets[0]
    const manager = daemon.getManager(clientId)
    const before = await manager.listTabs()
    const others = await daemon.getManager(targets[1].clientId).listTabs()
    const { status, data } = await requestDemo({ clientId, language: 'zh' })
    expect(status).toBe(200)
    expect(data).toMatchObject({
      clientId, tabId: expect.any(Number), title: 'BrowserPilot · 订单核对示例',
      pageDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
      flow: { name: 'demo-orders', revision: expect.any(String), steps: [
        { action: 'click', target: '#pending' },
        { action: 'assert_text', target: '#list-count' },
        { action: 'assert_text', target: '#pending-count' },
      ] },
    })
    expect(data.tabId).not.toBe(tabId)
    try {
      const page = await manager.getOrAttachTab(data.tabId)
      const meta = await page.page.getUrlAndTitle()
      expect(meta.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//)
      expect(data.pageDigest).toBe(createHash('sha256').update(meta.url).digest('hex'))
      expect((await requestDemo({ clientId, language: 'zh' })).data.tabId).toBe(data.tabId)
      expect(await manager.listTabs()).toHaveLength(before.length + 1)
      expect(await daemon.getManager(targets[1].clientId).listTabs()).toHaveLength(others.length)
      expect(await inputValues()).toEqual(['', ''])
      expect((await client.health()).primaryClientId).toBe(targets[1].clientId)
    } finally {
      await manager.closeTab(data.tabId)
    }
  })

  it('checks the local demo, isolates a same-named shortcut, and rechecks the corrected badge alone', async () => {
    const { clientId } = targets[0]
    const manager = daemon.getManager(clientId)
    await saveShortcut({ name: 'demo-orders', steps: [{ action: 'fill', target: '#name', value: 'user data' }] })
    const revision = await getRevision('demo-orders')
    const { data } = await requestDemo({ clientId, language: 'zh' })
    const target = { clientId, tabId: data.tabId }
    const start = async (index?: number) => {
      const run = await openPanelRun('demo-orders', target, {
        revision: data.flow.revision, pageDigest: data.pageDigest, index,
      }, index === undefined ? 'run' : 'recheck', 'demo')
      const first = await run.next()
      expect(first.actions).toEqual(index === undefined ? ['click', 'assert_text', 'assert_text'] : ['assert_text'])
      if (index === undefined) {
        expect(await run.next()).toMatchObject({ completed: 1 })
        expect(await run.next()).toMatchObject({ completed: 2 })
      }
      return run.next()
    }
    try {
      const page = await manager.getOrAttachTab(data.tabId)
      expect(await page.locator('#list-count').innerText()).toBe('列表共 5 笔')
      expect(await start()).toMatchObject({ status: 'done', completed: 3 })
      expect(await page.locator('#list-count').innerText()).toBe('列表共 3 笔')
      await page.page.click('#simulate')
      expect(await start()).toMatchObject({
        status: 'failed', reason: 'assertion', completed: 2,
        diagnostic: { expected: '待处理 3 笔', actual: '待处理 4 笔' },
      })
      await page.page.click('#simulate')
      await page.page.click('#all')
      expect(await start(2)).toMatchObject({ status: 'done', completed: 1 })
      expect(await page.locator('#list-count').innerText()).toBe('列表共 5 笔')
      expect(await getRevision('demo-orders')).toBe(revision)
      expect(await inputValues()).toEqual(['', ''])
    } finally {
      await manager.closeTab(data.tabId)
    }
  }, 15_000)

  it('rejects a missing browser, an unrelated tab and a demo tab that has navigated away', async () => {
    const { clientId, tabId } = targets[0]
    const manager = daemon.getManager(clientId)
    const count = (await manager.listTabs()).length
    expect((await requestDemo({ language: 'zh' })).status).toBe(400)
    expect((await requestDemo({ language: 'en', clientId: 'cdp' })).status).toBe(409)
    expect(await manager.listTabs()).toHaveLength(count)
    const { data } = await requestDemo({ clientId, language: 'en' })
    const { host, port, token } = client.config
    const options = { name: data.flow.name, revision: data.flow.revision, pageDigest: data.pageDigest }
    const page = await manager.getOrAttachTab(data.tabId)
    try {
      const bad = await fetch('http://' + host + ':' + port + '/api/demo/run', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify({ clientId, tabId, ...options }),
      })
      expect(bad.status).toBe(409)
      const destination = (await (await manager.getOrAttachTab(tabId)).page.getUrlAndTitle()).url
      await page.page.navigate(destination, { waitUntil: 'load' })
      await page.page.evaluate(`document.body.innerHTML = '<button id="pending" onclick="this.textContent=1">0</button>'`)
      const run = await openPanelRun(data.flow.name, { clientId, tabId: data.tabId }, options, 'run', 'demo')
      expect(await run.next()).toMatchObject({ status: 'failed', reason: 'target', completed: 0 })
      expect(await page.locator('#pending').innerText()).toBe('0')
      expect(await inputValues()).toEqual(['', ''])
    } finally {
      await manager.closeTab(data.tabId)
    }
  })

  it('distinguishes missing targets from field mismatches without disclosing input data', async () => {
    const { clientId, tabId } = targets[0]
    const tab = await daemon.getManager(clientId).getOrAttachTab(tabId)
    await tab.page.evaluate(`document.querySelector('#name').value = 'customer input'`)
    for (const [action, target, kind, problem] of [
      ['assert_visible', '#absent', 'visible', 'not-visible'],
      ['assert_text', '#absent', 'text', 'not-visible'],
      ['assert_value', '#absent', 'value', 'not-visible'],
      ['assert_value', '#name', 'value', 'mismatch'],
    ] as const) {
      await saveShortcut({ name: 'missing-target', steps: [
        { action, target, timeoutMs: 200, ...(action === 'assert_visible' ? {} : { value: 'customer expectation' }) },
      ] })
      const run = await openPanelRun('missing-target')
      await run.next()
      const end = await run.next()
      expect(end).toMatchObject({ type: 'finish', status: 'failed', reason: 'assertion', completed: 0 })
      expect(end.diagnostic, action).toEqual({ kind, problem })
      expect(JSON.stringify(end)).not.toContain('customer')
    }
  })

  it('provides a display-only list with the original revision and no workflow values, scripts or URL paths', async () => {
    const { host, port, token } = client.config
    await saveShortcut({ name: 'display-only', description: 'Order report', steps: [
      { action: 'goto', url: 'https://user:private-password@example.test:8443/private-path?key=private-token#private-anchor' },
      { action: 'fill', target: '#name', value: 'private-input' },
      { action: 'wait', ms: 300 },
      { action: 'assert_text', target: '[data-name="private-selector"]', value: 'private-expected' },
    ] })
    await saveShortcut({ name: 'display-script', code: 'return "private-source"' })
    const revision = await getRevision('display-only')
    const response = await fetch('http://' + host + ':' + port + '/api/shortcuts?view=preview', {
      headers: { Authorization: 'Bearer ' + token },
    })
    expect(response.status).toBe(200)
    const data = await response.json() as { shortcuts: Array<{ name: string }> }
    const flow = data.shortcuts.find((item) => item.name === 'display-only')
    const script = data.shortcuts.find((item) => item.name === 'display-script')
    expect(JSON.stringify([flow, script])).not.toContain('private-')
    expect(flow).toEqual({
      name: 'display-only', description: 'Order report', revision,
      steps: [
        { action: 'goto', url: 'https://example.test:8443' },
        { action: 'fill', target: '#name' },
        { action: 'wait', ms: 300 },
        { action: 'assert_text' },
      ],
    })
    expect(script).toEqual({ name: 'display-script', revision: expect.any(String) })
  })

  it('reports why an action could not proceed without sending the input or covering element text', async () => {
    const { clientId, tabId } = targets[0]
    const page = (await daemon.getManager(clientId).getOrAttachTab(tabId)).page
    await page.evaluate(`document.body.insertAdjacentHTML('beforeend', '<div id="blocked-actions">' +
      '<input id="locked" readonly><button disabled id="pending">Disabled</button>' +
      '<div style="position:relative;width:130px;height:40px">' +
      '<button id="obscured">Save</button><div style="position:absolute;inset:0;z-index:10">private overlay</div>' +
      '</div></div>')`)
    try {
      for (const [action, target, reason] of [
        ['fill', '#locked', 'readonly'], ['click', '#pending', 'disabled'], ['click', '#obscured', 'occluded'],
      ] as const) {
        await saveShortcut({ name: 'action-diff', steps: [
          { action, target, timeoutMs: 400, ...(action === 'fill' ? { value: 'private input' } : {}) },
        ] })
        const run = await openPanelRun('action-diff')
        await run.next()
        const end = await run.next()
        expect(end).toMatchObject({ status: 'failed', completed: 0, reason })
        expect(JSON.stringify(end)).not.toContain('private')
      }
      expect(await page.evaluate('document.getElementById("locked").value')).toBe('')
    } finally {
      await page.evaluate('document.getElementById("blocked-actions")?.remove()')
    }
  })
})
