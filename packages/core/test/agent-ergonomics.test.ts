import { findTestChrome, spawnTestChrome, stopTestChrome } from '../../../scripts/test-chrome.js'
import { type ChildProcess } from 'node:child_process'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { TabCDPSession } from '../src/cdp-client.js'
import { resolveElement } from '../src/page/actionability.js'
import { serializeEvaluateExpression } from '../src/page/context.js'
import { SessionManager } from '../src/session-manager.js'
import { buildScopeSelectors, SnapshotEngine } from '../src/snapshot.js'
import { waitForSelector } from '../src/wait.js'
import { DirectCDPTransport } from '../src/transport.js'

const chromeBin = findTestChrome()

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

describe('agent ergonomics unit checks', () => {
  it('serializeEvaluateExpression supports strings, arrow/regular/async/method functions, and JSON arguments', () => {
    expect(serializeEvaluateExpression('document.title')).toBe('document.title')
    expect(serializeEvaluateExpression(() => 42)).toMatch(/^\(\(\) => 42\)\(\)$/)
    expect(serializeEvaluateExpression((a: number, b: { k: string }) => a + b.k.length, [10, { k: 'hi' }])).toContain(
      '(10, {"k":"hi"})',
    )
    expect(serializeEvaluateExpression((a?: number) => a, [undefined])).toMatch(/\(undefined\)$/)
    const holder = {
      compute(x: number) {
        return x + 1
      },
      async fetchVal(x: number) {
        return x * 2
      },
    }
    expect(serializeEvaluateExpression(holder.compute, [5])).toMatch(/^\(function compute\(x\)/)
    expect(serializeEvaluateExpression(holder.fetchVal, [5])).toMatch(/^\(async function fetchVal\(x\)/)
    expect(() => serializeEvaluateExpression(Math.abs)).toThrow(TypeError)
    expect(() => serializeEvaluateExpression(123 as unknown as string)).toThrow(TypeError)
    expect(() => serializeEvaluateExpression((x: unknown) => x, [() => {}])).toThrow(TypeError)
  })

  it('buildScopeSelectors expands bare HTML landmark tags to ARIA role fallbacks and vice versa', () => {
    expect(buildScopeSelectors('main')).toEqual(['main', '[role="main"]'])
    expect(buildScopeSelectors('nav')).toEqual(['nav', '[role="navigation"]'])
    expect(buildScopeSelectors('dialog')).toEqual(['dialog[open]', '[role="dialog"], [role="alertdialog"]', 'dialog'])
    expect(buildScopeSelectors('role=navigation')).toEqual(['[role="navigation"], nav'])
    expect(buildScopeSelectors('role=main')).toEqual(['[role="main"], main'])
    expect(buildScopeSelectors('#content .card')).toEqual(['#content .card'])
  })

  it.each(['hidden', 'detached'] as const)('requires a successful observation to confirm %s', async (state) => {
    const send = vi.fn().mockRejectedValueOnce(new Error('Execution context was destroyed'))
      .mockResolvedValueOnce({ exceptionDetails: { text: 'Document changed' } })
      .mockResolvedValue({ result: { value: 0 } })
    const session = { tabId: 3, send } as unknown as TabCDPSession
    await expect(waitForSelector(session, '#busy', { state, timeoutMs: 0 })).rejects.toThrow(/timed out/i)
    await expect(waitForSelector(session, '#busy', { state, timeoutMs: 0 })).rejects.toThrow(/timed out/i)
    await expect(waitForSelector(session, '#busy', { state, timeoutMs: 0 })).resolves.toBe(true)
  })

  it('trims snapshot refs in getRef so whitespace-padded valid refs still resolve', () => {
    const engine = new SnapshotEngine()
    const ref = engine.registerRef(42, { backendDOMNodeId: 101, role: 'button', name: 'Save' })
    expect(engine.getRef(42, ref)?.backendDOMNodeId).toBe(101)
    expect(engine.getRef(42, ` ${ref} `)?.backendDOMNodeId).toBe(101)
    expect(engine.getRef(42, ` @${ref} `)?.backendDOMNodeId).toBe(101)
    expect(engine.getRef(42, ` aria-ref=${ref} `)?.backendDOMNodeId).toBe(101)
    expect(engine.getRef(42, `[${ref}]`)?.backendDOMNodeId).toBe(101)
    expect(engine.getRef(42, 'constructor')).toBeUndefined()
  })

  it('resolveElement fails immediately on unknown/expired snapshot refs instead of waiting 8s', async () => {
    const send = vi.fn()
    const fakeSession = { tabId: 42, send } as unknown as TabCDPSession
    const engine = new SnapshotEngine()
    const started = Date.now()
    for (const ref of ['e20', '@e20', 'aria-ref=e20', ' e20 ']) {
      await expect(
        resolveElement(
          { session: fakeSession, snapshotEngine: engine, evaluate: vi.fn() },
          ref,
          8_000,
        ),
      ).rejects.toThrow(/Unknown or expired snapshot ref/)
    }
    expect(Date.now() - started).toBeLessThan(500)
    expect(send).not.toHaveBeenCalled()
  })
})

// Each scenario creates fresh renderers and exercises multiple navigations.
// Keep the explicit fast-failure assertions independent of the suite deadline.
describe.skipIf(!chromeBin)('agent ergonomics headless Chrome integration', { timeout: 15_000 }, () => {
  let chrome: ChildProcess | undefined
  let profile: string | undefined
  let server: http.Server | undefined
  let transport: DirectCDPTransport | undefined
  let manager: SessionManager | undefined
  let origin = ''

  beforeAll(async () => {

    server = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      if (req.url === '/aria-landmarks') {
        res.end(`<!doctype html><html><head><title>ARIA Landmarks</title></head><body>
          <dialog id="closed-dlg"><button>Hidden Dialog Button</button></dialog>
          <div role="navigation"><a href="#nav-link">Sidebar Link</a></div>
          <div role="main"><button id="primary-btn">Primary Action</button></div>
          <div role="dialog" aria-label="Confirm"><button id="dialog-btn">Confirm Action</button></div>
        </body></html>`)
        return
      }
      if (req.url === '/portal-dialog') {
        res.end(`<!doctype html><html><head><title>Portal Modal Page</title></head><body>
          <main aria-hidden="true"><button>Background Hidden Button</button></main>
          <div id="portal-root">
            <div role="dialog" aria-modal="true" aria-label="Settings" style="position:fixed;inset:40px;width:400px;height:260px;background:#fff;">
              <button id="save-settings">Save Settings</button>
            </div>
          </div>
        </body></html>`)
        return
      }
      if (req.url === '/page-b') {
        res.end('<!doctype html><html><head><title>Page B</title></head><body><h1>Navigated Page B</h1></body></html>')
        return
      }
      res.end('<!doctype html><html><head><title>Eval Page</title></head><body><button id="ok">OK</button></body></html>')
    })
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    origin = `http://127.0.0.1:${port}`

    profile = await fs.mkdtemp(path.join(os.tmpdir(), 'browserpilot-ergonomics-'))
    chrome = spawnTestChrome(
      chromeBin,
      [
        '--no-sandbox',
        '--window-size=1200,800',
        '--remote-debugging-port=0',
        `--user-data-dir=${profile}`,
        'about:blank',
      ],
      { stdio: 'ignore' },
    )
    let debugPort: string | undefined
    for (let i = 0; i < 100; i++) {
      debugPort = await fs
        .readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')
        .then((text) => text.split('\n')[0], () => undefined)
      if (debugPort) break
      await delay(100)
    }
    if (!debugPort) throw new Error('Chrome did not expose a debugging port')
    transport = await DirectCDPTransport.connect(`http://127.0.0.1:${debugPort}`)
    manager = new SessionManager(transport)
  }, 20_000)

  afterAll(async () => {
    manager?.dispose()
    await transport?.close()
    await stopTestChrome(chrome)
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()))
    if (profile) await fs.rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {})
  })

  it('snapshots --scope "main" / "nav" / "dialog" on ARIA-role SPAs (preferring visible ARIA dialog over closed <dialog>)', async () => {
    const sess = manager!.createSession()
    const tab = await manager!.openTab({ url: 'about:blank', sessionId: sess.id })
    await tab.page.navigate(`${origin}/aria-landmarks`, { waitUntil: 'load' })

    const mainSnap = await tab.snapshots.capture(tab.session, { scope: 'main', showDiffSinceLastCall: false })
    expect(mainSnap.text).toContain('Primary Action')
    expect(mainSnap.text).not.toContain('Sidebar Link')

    const navSnap = await tab.snapshots.capture(tab.session, { scope: 'nav', showDiffSinceLastCall: false })
    expect(navSnap.text).toContain('Sidebar Link')
    expect(navSnap.text).not.toContain('Primary Action')

    const dialogSnap = await tab.snapshots.capture(tab.session, { scope: 'dialog', showDiffSinceLastCall: false })
    expect(dialogSnap.text).toContain('Confirm Action')
    expect(dialogSnap.text).not.toContain('Hidden Dialog Button')
    expect(dialogSnap.text).not.toContain('Primary Action')

    // Whitespace-padded valid ref still resolves cleanly as a scope ref
    const validRef = Object.keys(mainSnap.refs)[0]
    expect(validRef).toBeDefined()
    const refSnap = await tab.snapshots.capture(tab.session, { scope: ` ${validRef} `, showDiffSinceLastCall: false })
    expect(refSnap.text).toContain('Primary Action')

    await expect(tab.snapshots.capture(tab.session, { scope: 'e999', showDiffSinceLastCall: false })).rejects.toThrow(
      /Unknown or expired snapshot scope ref/,
    )

    // Portal modal overlay outside aria-hidden <main> yields an actionable hint on empty scoped tree
    await tab.page.navigate(`${origin}/portal-dialog`, { waitUntil: 'load' })
    const emptyScoped = await tab.snapshots.capture(tab.session, { scope: 'main', showDiffSinceLastCall: false })
    expect(emptyScoped.text).toContain('Hint: A visible dialog/modal overlay ("Settings") is open outside scope "main"')
    expect(emptyScoped.text).toContain('--scope "[role=dialog]"')
  })

  it('supports variadic function callbacks, navigate(), tabs.activate(), tabs.close(tabObj), background open, and fast-fails on expired refs', async () => {
    const sess = manager!.createSession()
    const tab1 = await manager!.openTab({ url: 'about:blank', sessionId: sess.id })
    await tab1.page.navigate(`${origin}/eval`, { waitUntil: 'load' })
    const tab2 = await manager!.openTab({ url: 'about:blank', sessionId: sess.id })
    await tab2.page.navigate(`${origin}/aria-landmarks`, { waitUntil: 'load' })

    // Direct tab.page.evaluate(fn, ...args) parity with sandbox evaluate(fn, ...args)
    expect(await tab1.page.evaluate<number>((x: number) => x * 2, 21)).toBe(42)
    expect(await tab1.page.evaluate<number>((a: number, b: number) => a + b, 10, 32)).toBe(42)

    const res = await manager!.exec(
      sess.id,
      `
        const titleActive = await evaluate(() => document.title);
        const titleOtherById = await evaluate(() => document.title, { tab: ${tab2.tabId} });
        const titleOtherStr = await evaluate("document.title", { tab: ${tab2.tabId} });
        const computed = await evaluate((p) => p.prefix + ":" + document.title + ":" + p.tab, { prefix: "ok", tab: 99 }, { tab: ${tab2.tabId} });
        const variadicSum = await evaluate((a, b, c) => a + b + c, 10, 20, 12);
        const variadicWithTab = await evaluate((a, b) => a + ":" + b + ":" + document.title, "x", 7, { tab: ${tab2.tabId} });
        const dataWithTabKey = await evaluate((x) => x.tab, { tab: 99 });
        const argOnly = await evaluate((x) => x * 2, 21);
        const tabPageEval = await (await tabs.current()).page.evaluate((a, b) => a + b, 40, 2);

        // Top-level navigate(), background tabs.open(), tabs.activate(tabObj), and tabs.close(tabObj)
        const bgTab = await tabs.open("about:blank", { background: true, noGroup: true });
        await navigate(${JSON.stringify(`${origin}/page-b`)}, { tab: bgTab, waitUntil: "load" });
        const bgTitle = await evaluate(() => document.title, { tab: bgTab });
        await tabs.activate(bgTab);
        const bgId = bgTab.tabId;
        await tabs.close(bgTab);
        const remainingIds = (await tabs.list()).map((t) => t.tabId);
        const closedCleanly = !remainingIds.includes(bgId);

        console.log(JSON.stringify({
          titleActive, titleOtherById, titleOtherStr, computed, variadicSum, variadicWithTab,
          dataWithTabKey, argOnly, tabPageEval, bgTitle, closedCleanly,
        }));
      `,
      { tabId: tab1.tabId },
    )
    expect(res.error).toBeUndefined()
    const parsed = JSON.parse(res.stdout.trim())
    expect(parsed).toEqual({
      titleActive: 'Eval Page',
      titleOtherById: 'ARIA Landmarks',
      titleOtherStr: 'ARIA Landmarks',
      computed: 'ok:ARIA Landmarks:99',
      variadicSum: 42,
      variadicWithTab: 'x:7:ARIA Landmarks',
      dataWithTabKey: 99,
      argOnly: 42,
      tabPageEval: 42,
      bgTitle: 'Page B',
      closedCleanly: true,
    })

    const started = Date.now()
    await expect(tab1.page.click('e999', { timeoutMs: 8_000 })).rejects.toThrow(/Unknown or expired snapshot ref/)
    expect(Date.now() - started).toBeLessThan(1_000)
  })
})
