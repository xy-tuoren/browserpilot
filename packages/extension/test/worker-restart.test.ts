import { randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { waitForText, type BrowserPilotTab } from '@browserpilot/core'
import type { ExtensionState } from '@browserpilot/protocol'
import { chromeAvailable, poll, WorkerRestartHarness } from './helpers/mv3-worker-harness.js'

// Missing Chrome is an explicit Vitest skip, never an early-returning passing test.
// CI / release verification can require execution with BROWSERPILOT_REQUIRE_EXTENSION_E2E=1.
const requireChrome = process.env.BROWSERPILOT_REQUIRE_EXTENSION_E2E === '1'

it.skipIf(!chromeAvailable && !requireChrome)('keeps live page numbers, task groups and manual removals across an MV3 worker restart', async () => {
  const harness = new WorkerRestartHarness()
  try {
    await harness.start()
    const first = harness.freshCore()
    const open = (sessionId: string) => first.manager.openTab({ url: 'about:blank', active: false, sessionId })
    const config = await open('config')
    const review = await open('review')
    const moved = await open('review')
    await first.transport.ungroupTabs([moved.tabId])
    const state = (core: typeof first) => core.transport.rpc<ExtensionState>('extension.getState')
    const before = (await state(first)).attachedTabs
    const groups = before.map(t => [t.tabId, t.pageMark, t.groupId, t.taskKey, t.taskLabel])
    expect(new Set(before.map(t => t.pageMark)).size).toBe(3)
    expect(new Set(before.map(t => t.taskKey)).size).toBe(2)
    expect(before.every(t => t.taskKey && t.taskLabel)).toBe(true)
    const originalGroup = before.find(t => t.tabId === review.tabId)!.groupId
    expect(originalGroup).toBeDefined()
    expect(before.find(t => t.tabId === config.tabId)?.groupId).not.toBe(originalGroup)
    await harness.restartWorker()
    const second = harness.freshCore()
    expect((await state(second)).attachedTabs.map(t => [t.tabId, t.pageMark, t.groupId, t.taskKey, t.taskLabel])).toEqual(groups)
    const check = await second.manager.openTab({ url: 'about:blank', active: false, sessionId: 'review' })
    await second.transport.detachTab(moved.tabId)
    await second.manager.getOrAttachTab(moved.tabId)
    await second.transport.send(moved.tabId, 'Page.reload')
    const after = await second.manager.listTabs()
    expect(after.find(t => t.tabId === moved.tabId)?.groupId).toBeUndefined()
    expect(after.find(t => t.tabId === check.tabId)?.groupId).toBe(originalGroup)
  } finally { await harness.close() }
}, 30_000)

const outerSelector = 'iframe[title="Partner transfer console"]'
const innerSelector = `${outerSelector} >> iframe[title="Transfer entry form"]`
const documentIdentity = `({ marker: document.documentElement.dataset.documentId,
  timeOrigin: performance.timeOrigin, draft: document.querySelector('#draft')?.value ?? null })`
const documentScript = '<script>document.documentElement.dataset.documentId = crypto.randomUUID()</script>'

describe.skipIf(!chromeAvailable && !requireChrome)('MV3 worker restart preserves existing nested-frame documents over WebSocket', () => {
  const harness = new WorkerRestartHarness()
  const evidence: Record<string, unknown> = { passed: false }
  const pageLoads: Record<string, number> = {}
  const submissions: Record<string, unknown>[] = []
  const receipt = `FRAMES-${randomBytes(4).toString('hex').toUpperCase()}`
  let server: http.Server | undefined
  let mainUrl = ''

  beforeAll(async () => {
    server = http.createServer((request, response) => {
      const pathname = new URL(request.url || '/', 'http://localhost').pathname
      response.setHeader('Cache-Control', 'no-store')
      if (pathname === '/submit' && request.method === 'POST') {
        let body = ''
        request.on('data', (chunk) => { body += String(chunk) })
        request.on('end', () => {
          const submission = JSON.parse(body) as Record<string, unknown>
          submissions.push(submission)
          const accepted = submission.code === 'RIVER-42' && submission.crates === '7'
            && submission.draft === 'unsaved-before-restart' && submission.trusted === true
          response.writeHead(accepted ? 200 : 422, { 'Content-Type': 'application/json' })
          response.end(JSON.stringify(accepted ? { receipt } : { error: 'Invalid transfer' }))
        })
        return
      }
      if (!['/main', '/outer', '/inner'].includes(pathname)) { response.writeHead(404); response.end(); return }
      pageLoads[pathname] = (pageLoads[pathname] || 0) + 1
      const port = (server!.address() as AddressInfo).port
      const body = pathname === '/main'
        ? `<h1>Warehouse transfer</h1><iframe title="Partner transfer console" src="http://localhost:${port}/outer" width="900" height="600"></iframe>`
        : pathname === '/outer'
          ? '<h2>Partner console</h2><iframe title="Transfer entry form" src="/inner" width="800" height="450"></iframe>'
          : `<h3>Transfer entry</h3>
            <label>Draft note <input id="draft"></label>
            <label>Transfer code <input id="code"></label>
            <label>Crate count <input id="crates"></label>
            <button id="confirm">Confirm transfer</button><p id="result"></p>
            <script>document.querySelector('#confirm').addEventListener('click', async event => {
              const response = await fetch('/submit', {method:'POST', headers:{'Content-Type':'application/json'},
                body: JSON.stringify({code:document.querySelector('#code').value, crates:document.querySelector('#crates').value,
                  draft:document.querySelector('#draft').value, trusted:event.isTrusted})});
              const result = await response.json();
              document.querySelector('#result').textContent = result.receipt ? 'Transfer confirmed. '+result.receipt : result.error;
            })</script>`
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      response.end(`<!doctype html><html><head><title>Worker restart ${pathname}</title></head><body>${body}${documentScript}</body></html>`)
    })
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    mainUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/main`
    await harness.start()
  }, 30_000)

  afterAll(async () => {
    await harness.close()
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()))
    evidence.lifecycle = harness.lifecycle
    evidence.pageLoads = pageLoads
    evidence.submissions = submissions
    evidence.cleanedUp = harness.cleanedUp
    const artifacts = process.env.BROWSERPILOT_WORKER_RESTART_ARTIFACT_DIR
    if (artifacts) {
      await fs.mkdir(artifacts, { recursive: true })
      await fs.writeFile(path.join(artifacts, 'worker-restart.json'), JSON.stringify(evidence, null, 2))
    }
  }, 15_000)

  async function identities(tab: BrowserPilotTab): Promise<unknown[]> {
    const results = []
    for (const frame of [undefined, outerSelector, innerSelector]) {
      results.push(await tab.page.evaluate(documentIdentity, { frame }))
    }
    return results
  }

  it('restores all three frames into a fresh core and submits the unchanged inner form without manual detach or reload', async () => {
    const first = harness.freshCore()
    const original = await first.manager.openTab({ url: mainUrl })
    const groupId = (await first.manager.listTabs()).find(t => t.tabId === original.tabId)?.groupId
    expect(groupId).toBeDefined()
    const framesBefore = await poll(async () => {
      const frames = await original.session.listFrames()
      return frames.length === 3 && frames.every((frame) => frame.url.startsWith('http:')) ? frames : undefined
    }, 'baseline three-document frame tree')
    expect(framesBefore[1].sessionId).toBeTruthy()
    expect(framesBefore[2].sessionId).toBe(framesBefore[1].sessionId)
    await original.page.fill(`${innerSelector} >> label=Draft note`, 'unsaved-before-restart')
    const before = await identities(original)
    evidence.framesBefore = framesBefore
    evidence.documentsBefore = before
    evidence.beforeSnapshot = (await original.snapshots.capture(original.session)).text

    await harness.restartWorker()
    const lifecycle = harness.lifecycle as {
      before: { targetId: string; timeOrigin: number }
      after: { targetId: string; timeOrigin: number }
      stopConfirmed: boolean
    }
    expect(lifecycle.stopConfirmed).toBe(true)
    expect(lifecycle.after.targetId).not.toBe(lifecycle.before.targetId)
    expect(lifecycle.after.timeOrigin).not.toBe(lifecycle.before.timeOrigin)
    first.manager.dispose()
    await first.transport.close()

    // A brand-new transport has no remembered child sessions or execution contexts.
    const second = harness.freshCore()
    const restored = await second.manager.getOrAttachTab(original.tabId)
    const framesAfter = await restored.session.listFrames()
    evidence.framesAfter = framesAfter
    // This assertion fails on the old implementation (only the main frame survived).
    expect(framesAfter.map((frame) => frame.frameId).sort()).toEqual(framesBefore.map((frame) => frame.frameId).sort())
    const after = await identities(restored)
    evidence.documentsAfter = after
    expect(after).toEqual(before)
    expect(pageLoads).toEqual({ '/main': 1, '/outer': 1, '/inner': 1 })
    const snapshot = await restored.snapshots.capture(restored.session)
    evidence.afterSnapshot = snapshot.text
    for (const label of ['Draft note', 'Transfer code', 'Crate count', 'Confirm transfer']) expect(snapshot.text).toContain(label)

    await restored.page.fill(`${innerSelector} >> label=Transfer code`, 'RIVER-42')
    await restored.page.fill(`${innerSelector} >> label=Crate count`, '7')
    await restored.page.click(`${innerSelector} >> role=button[name="Confirm transfer"]`)
    await waitForText(restored.session, `Transfer confirmed. ${receipt}`, { frame: innerSelector, timeoutMs: 5_000 })
    expect(submissions).toEqual([{ code: 'RIVER-42', crates: '7', draft: 'unsaved-before-restart', trusted: true }])
    evidence.finalSnapshot = (await restored.snapshots.capture(restored.session, { frame: innerSelector })).text
    expect(evidence.finalSnapshot).toContain(receipt)
    expect(await identities(restored)).toEqual(before)
    expect(pageLoads).toEqual({ '/main': 1, '/outer': 1, '/inner': 1 })
    expect(harness.requests.some((request) => request.method === 'tabs.detach')).toBe(false)
    // Session storage retains ownership of the original group across MV3 restarts.
    const sibling = await second.manager.openTab({ url: 'about:blank', active: false })
    const tabs = await second.manager.listTabs()
    expect(tabs.find(t => t.tabId === restored.tabId)?.groupId).toBe(groupId)
    expect(tabs.find(t => t.tabId === sibling.tabId)?.groupId).toBe(groupId)
    evidence.receipt = receipt
    evidence.passed = true
  }, 40_000)
})
