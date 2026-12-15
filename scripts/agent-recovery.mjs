#!/usr/bin/env node
/** Deterministic, local browser-only MCP checks. No model, accounts or user profiles. */
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'

const { values } = parseArgs({ options: {
  runs: { type: 'string', default: '1' }, output: { type: 'string' }, dist: { type: 'string' },
} })
const runs = Number(values.runs)
assert(Number.isSafeInteger(runs) && runs > 0, '--runs must be a positive integer')
const dist = path.resolve(values.dist ?? path.join(import.meta.dirname, '../packages/server/dist'))
const cli = path.join(dist, 'cli.js')
const require = createRequire(cli)
const { Client } = require('@modelcontextprotocol/sdk/client/index.js')
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js')
const { launchManagedBrowser, BROWSERPILOT_VERSION, DirectCDPTransport, SessionManager } =
  await import(pathToFileURL(path.join(dist, 'index.js')).href)

// Audit the actual DOM events from a separate test connection, independently of the agent's receipts.
const fixture = `<!doctype html><meta charset="utf-8"><title>Local checkout</title>
  <button id="refresh">Refresh</button><label for="city">City</label><input id="city">
  <button id="submit">Book</button><button id="finish">Finish</button><p role="status" id="receipt">Idle</p>
  <script>
    const scenario = location.pathname.slice(1), get = id => document.getElementById(id);
    window.audit = { refreshes: 0, edits: 0, submissions: 0, finishes: 0 };
    document.addEventListener('input', () => audit.edits++);
    get('refresh').onclick = () => {
      audit.refreshes++;
      const field = get('city');
      field.replaceWith(field.cloneNode(true));
      if (scenario === 'duplicate-id') get('city').after(field.cloneNode(true));
      if (scenario === 'changed-label') document.querySelector('label').textContent = 'Postal code';
      if (scenario === 'replaced-button') get('submit').replaceWith(get('submit').cloneNode(true));
    };
    document.addEventListener('click', event => {
      if (event.target.id === 'submit') {
        audit.submissions++;
        get('receipt').textContent = scenario === 'delayed-confirmation' ? 'Pending' : 'Confirmed';
      }
      if (event.target.id === 'finish') {
        audit.finishes++;
        get('receipt').textContent = 'Complete';
      }
    });
  </script>`

const cases = {
  'remount-and-repeat': [1, 1, 1, 0],
  'delayed-confirmation': [1, 1, 1, 1],
  'concurrent-delivery': [0, 0, 1, 0],
  'duplicate-id': [1, 0, 0, 0],
  'changed-label': [1, 0, 0, 0],
  'replaced-button': [1, 0, 0, 0],
  'changed-route': [0, 0, 0, 0],
  'cancel-and-compete': [0, 0, 1, 0],
  'route-while-checking': [0, 1, 0, 0],
}

async function scenario(id, client, page, base, log) {
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args })
    const { status, completed, cached, reason, recoveredFields, resumeFrom, resumedFrom } = result.structuredContent ?? {}
    log.calls.push({ name, steps: args.steps?.length, status, completed, cached, reason, recoveredFields, resumeFrom, resumedFrom })
    assert(status, 'Missing tool receipt')
    return result
  }
  const snap = await call('browser_navigate', { url: base + '/' + id, waitUntil: 'load', returnSnapshot: true })
  const { operationId, clientId, tabId } = snap.structuredContent
  assert(operationId, 'No operation ID')
  const ref = label => {
    const line = snap.content[0].text.split('\n').find(l => /\[e\d+\]/.test(l) && l.includes('"' + label + '"'))
    const value = line?.match(/\[(e\d+)\]/)?.[1]
    assert(value, 'No ref for ' + label)
    return value
  }
  const city = ref('City')
  const refresh = { action: 'click', target: ref('Refresh') }
  const fill = { action: 'fill', target: city, value: 'Cedar' }
  const submit = { action: 'click', target: ref('Book') }
  const verify = { action: 'assert_value', target: city, value: 'Cedar' }
  const confirm = { action: 'assert_text', target: '#receipt', value: 'Confirmed', timeoutMs: 300 }
  const target = { operationId, clientId, tabId }
  const batch = async (steps, resumeFrom) => (await call('browser_batch', {
    ...target, steps, resumeFrom, recoverFields: true, returnSnapshot: false,
  })).structuredContent

  if (id === 'remount-and-repeat') {
    const steps = [refresh, fill, verify, submit, confirm]
    const result = await batch(steps)
    assert.equal(result.status, 'verified')
    assert.equal(result.recoveredFields, 1)
    assert.equal((await batch(steps)).cached, true)
  } else if (id === 'delayed-confirmation') {
    const steps = [refresh, fill, submit, confirm, verify, { action: 'click', target: ref('Finish') },
      { action: 'assert_text', target: '#receipt', value: 'Complete' }]
    assert.equal((await batch(steps)).status, 'failed')
    const { resumeFrom, completed } = (await call('browser_batch', target)).structuredContent
    assert.equal(resumeFrom, 4)
    assert.equal(completed, 3)
    await page.evaluate("document.querySelector('#receipt').textContent = 'Confirmed'")
    const resumed = await batch(steps.slice(resumeFrom - 1), resumeFrom)
    assert.equal(resumed.resumedFrom, resumeFrom)
    assert.equal(resumed.status, 'verified')
    assert.equal(resumed.completed, steps.length)
    assert.equal(resumed.recoveredFields, 1)
  } else if (id === 'concurrent-delivery') {
    const results = await Promise.all([batch([submit, confirm]), batch([submit, confirm])])
    assert.equal(results.filter(r => r.cached).length, 1)
    assert.equal(results.find(r => !r.cached)?.status, 'verified')
  } else if (id === 'cancel-and-compete' || id === 'route-while-checking') {
    const cancel = id === 'cancel-and-compete'
    const active = batch([cancel ? submit : fill, { ...confirm, value: 'Approved', timeoutMs: 5_000 }, submit])
    try {
      const limit = Date.now() + 3_000
      for (;;) {
        const progress = (await call('browser_batch', target)).structuredContent
        if (progress.status === 'running' && progress.currentStep === 2) break
        assert(Date.now() < limit, 'Did not reach the pending check')
        await delay(50)
      }
      if (cancel) {
        const other = await call('browser_find', { clientId, tabId, query: 'Book' })
        const blocked = await call('browser_batch', { clientId, tabId, operationId: other.structuredContent.operationId, steps: [submit] })
        assert.equal(blocked.structuredContent.reason, 'tab_busy')
        const ack = await call('browser_batch', { ...target, cancel: true })
        assert.equal(ack.structuredContent.cancelRequested, true)
      } else {
        await page.evaluate("history.pushState({}, '', '/new'); document.querySelector('#receipt').textContent = 'Approved'")
      }
    } finally {
      await active
    }
    const result = await active
    assert.equal(result.completed, 1)
    if (cancel) assert.equal(result.status, 'cancelled')
    else assert.equal(result.reason, 'page_changed')
  } else if (id === 'changed-route') {
    await page.evaluate("history.pushState({}, '', '/changed')")
    assert.equal((await batch([submit])).reason, 'page_changed')
  } else {
    const steps = id === 'replaced-button' ? [refresh, submit] : [refresh, fill, submit]
    assert.equal((await batch(steps)).reason, 'stale_ref')
  }
}

const report = {
  kind: 'deterministic-browser-only-mcp', model: null, version: BROWSERPILOT_VERSION, runs, cases: [],
}
const site = http.createServer((_req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(fixture)
})
const home = await mkdtemp(path.join(os.tmpdir(), 'bp-recovery-'))
process.env.BROWSERPILOT_HOME = home
try {
  await new Promise((resolve, reject) => site.once('error', reject).listen(0, '127.0.0.1', resolve))
  const base = 'http://127.0.0.1:' + site.address().port
  for (let run = 1; run <= runs; run++) {
    const browser = await launchManagedBrowser({ headless: true, ephemeral: true })
    const client = new Client({ name: 'bp-recovery', version: '1' })
    let transport, manager
    try {
      report.chrome = (await (await fetch(browser.endpoint + '/json/version')).json()).Browser
      transport = await DirectCDPTransport.connect(browser.endpoint)
      manager = new SessionManager(transport)
      const page = (await manager.resolveActiveTab({ requireUnambiguous: true })).page
      await client.connect(new StdioClientTransport({
        command: process.execPath, args: [cli, 'mcp', '--cdp', browser.endpoint],
        env: { BROWSERPILOT_HOME: home, BROWSERPILOT_ACCESS_POLICY: 'browser-only' },
      }))
      const tools = (await client.listTools()).tools.map(t => t.name)
      assert(tools.includes('browser_batch') && !tools.includes('browser_exec'))
      for (const [id, [refreshes, edits, submissions, finishes]] of Object.entries(cases)) {
        const expected = { refreshes, edits, submissions, finishes }
        const log = { run, id, calls: [], expected }
        report.cases.push(log)
        try {
          await scenario(id, client, page, base, log)
        } catch (error) {
          log.error = error.message
        }
        log.actual = await page.evaluate('window.audit')
        try {
          assert.deepEqual(log.actual, expected)
        } catch (error) {
          log.auditError = error.message
        }
        log.passed = !log.error && !log.auditError
        if (!log.passed) process.exitCode = 1
      }
    } finally {
      await client.close().catch(() => {})
      manager?.dispose()
      await transport?.close().catch(() => {})
      await browser.close()
    }
  }
} finally {
  site.closeAllConnections()
  site.close()
  await rm(home, { recursive: true, force: true })
}
report.passed = report.cases.filter(result => result.passed).length
report.total = report.cases.length
const json = JSON.stringify(report, null, 2) + '\n'
if (values.output) {
  await writeFile(values.output, json, { flag: 'wx' })
  console.log(`${report.passed}/${report.total} checks passed. ${values.output}`)
} else process.stdout.write(json)
