import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { findTestChrome, spawnTestChrome, stopTestChrome } from '../../../scripts/test-chrome.js'
import { poll } from '../../extension/test/helpers/browser-cdp.js'
import { saveCustomAgentAdapter } from '../src/agent/index.js'
import { BrowserPilotDaemon } from '../src/daemon.js'
import { runCli } from './helpers/cli.js'

const chrome = findTestChrome(true)

// A deterministic local adapter exercises the real "ask" credentials and mounted HTTP MCP server.
// Its only control surface is the advertised browser-only tool set.
const adapter = `
  import assert from 'node:assert/strict'
  import { createRequire } from 'node:module'
  const require = createRequire(${JSON.stringify(path.resolve(import.meta.dirname, '../dist/cli.js'))})
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js')
  const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js')
  const client = new Client({ name: 'extension-acceptance', version: '1' })
  const endpoint = new URL(process.env.BROWSERPILOT_MCP_URL)
  await client.connect(new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { Authorization: 'Bearer ' + process.env.BROWSERPILOT_DAEMON_TOKEN } },
  }))
  try {
    const names = (await client.listTools()).tools.map(t => t.name)
    assert(names.includes('browser_batch') && !names.includes('browser_exec'))
    const call = (name, args) => client.callTool({ name, arguments: args })
    const snap = await call('browser_snapshot', { interactiveOnly: true })
    const city = /\\[(e\\d+)\\] textbox "City"/.exec(snap.content[0].text)?.[1]
    const { operationId, clientId, tabId } = snap.structuredContent
    assert(city && operationId && clientId === endpoint.searchParams.get('clientId'))
    assert.equal(tabId, Number(endpoint.searchParams.get('tabId')))
    const plan = { operationId, returnSnapshot: false, recoverFields: true, steps: [
      { action: 'click', target: '#refresh' },
      { action: 'fill', target: city, value: 'Cedar' },
      { action: 'click', target: '#send' },
      { action: 'assert_text', target: '#result', value: 'Confirmed', timeoutMs: 200 },
      { action: 'assert_value', target: city, value: 'Cedar' },
    ] }
    const failed = await call('browser_batch', plan)
    assert.equal(failed.structuredContent.resumeFrom, 4)
    const status = (await call('browser_batch', { operationId })).structuredContent
    assert.equal(status.completed, 3)
    await call('browser_click', { target: '#check' })
    const resumed = await call('browser_batch', { ...plan, resumeFrom: status.resumeFrom })
    assert.equal(resumed.structuredContent.status, 'verified')
    assert.equal(resumed.structuredContent.recoveredFields, 1)
    const duplicate = await call('browser_batch', plan)
    assert.equal(duplicate.structuredContent.cached, true)
    assert.equal(duplicate.structuredContent.completed, 5)
    console.log('verified once')
  } finally {
    await client.close()
  }
`

it.skipIf(!chrome)('recovers a browser-only ask task on a real extension without direct CDP or a second submission', async () => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'bp-agent-extension-')))
  vi.stubEnv('BROWSERPILOT_HOME', home)
  vi.stubEnv('BROWSERPILOT_APPROVAL_MODE', 'off')
  let pageRequested = false
  const site = http.createServer((req, res) => {
    if (req.url === '/booking') pageRequested = true
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.end(`<title>Booking</title><button id="refresh" onclick="city.replaceWith(city.cloneNode(true))">Refresh</button>
      <input id="city" aria-label="City" oninput="edits.textContent++">
      <button id="send" onclick="submits.textContent++">Book</button>
      <button id="check" onclick="result.textContent='Confirmed'">Refresh status</button>
      <output id="submits">0</output><output id="edits">0</output><div id="result">Pending</div>`)
  })
  const daemon = new BrowserPilotDaemon()
  let proc: ReturnType<typeof spawnTestChrome> | undefined
  try {
    await new Promise<void>(resolve => site.listen(0, '127.0.0.1', resolve))
    const url = 'http://127.0.0.1:' + (site.address() as { port: number }).port + '/booking'
    const { host, port, token } = await daemon.start({ port: 0 })
    const extension = path.join(home, 'unpacked')
    execFileSync(process.execPath, [path.resolve(import.meta.dirname, '../../extension/build.mjs')], {
      env: { ...process.env, BROWSERPILOT_OUT_DIR: extension,
        BROWSERPILOT_DAEMON_URL: 'ws://' + host + ':' + port + '/extension', BROWSERPILOT_AUTH_TOKEN: token },
    })
    proc = spawnTestChrome(chrome, [
      '--disable-gpu', '--user-data-dir=' + path.join(home, 'profile'),
      ...(process.env.CI ? ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] : []),
      '--disable-extensions-except=' + extension, '--load-extension=' + extension, url,
    ], { stdio: 'ignore' })
    // Budget for Chrome startup, the native handshake deadline and a socket retry.
    // Keep CDP disabled and surface a browser exit separately from pairing failure.
    const connection = await poll(async () => {
      if (proc?.exitCode != null || proc?.signalCode != null) {
        throw new Error('Chrome exited before extension pairing: ' + (proc.exitCode ?? proc.signalCode))
      }
      return daemon.listClients().find(c => c.transport === 'extension-ws')
    }, 'extension client', 30_000).catch(error => {
      throw new Error(`${error.message} (booking page requested: ${pageRequested})`, { cause: error })
    })
    const manager = daemon.getManager(connection.clientId)
    const tab = await poll(async () => (await manager.listTabs()).find(t => t.url === url), 'booking tab')
    const script = path.join(home, 'control.mjs')
    await fs.writeFile(script, adapter)
    await saveCustomAgentAdapter({
      id: 'extension-agent', name: 'Extension fixture', protocol: 'stdio', command: process.execPath,
      args: [script], mcpInjection: 'env-only',
    })
    const result = await runCli(home, ['ask', 'Complete test booking', '--agent', 'extension-agent',
      '--client', connection.clientId, '--tab', String(tab.tabId)], 15_000)
    expect(result.code, result.stderr + result.stdout).toBe(0)
    expect(result.stdout).toContain('verified once')
    const page = (await manager.getOrAttachTab(tab.tabId)).page
    expect(await page.evaluate('[edits.textContent, submits.textContent, city.value, result.textContent]'))
      .toEqual(['1', '1', 'Cedar', 'Confirmed'])
  } finally {
    await stopTestChrome(proc)
    await daemon.stop()
    site.closeAllConnections()
    await new Promise<void>(resolve => site.close(() => resolve()))
    vi.unstubAllEnvs()
    await fs.rm(home, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
  }
}, 65_000)
