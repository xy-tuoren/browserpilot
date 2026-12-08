import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { TabCDPSession } from '../src/cdp-client.js'
import { resolveElement } from '../src/page/actionability.js'
import { serializeEvaluateExpression } from '../src/page/context.js'
import { SessionManager } from '../src/session-manager.js'
import { buildScopeSelectors, SnapshotEngine } from '../src/snapshot.js'
import { DirectCDPTransport } from '../src/transport.js'

const chromeCandidates = [
  process.env.BROWSERPILOT_CHROME_BIN,
  path.join(
    os.homedir(),
    'Library/Caches/ms-playwright/chromium-1248/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
  ),
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
].filter(Boolean) as string[]

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

describe('agent ergonomics unit checks', () => {
  it('serializeEvaluateExpression supports strings, functions, and JSON arguments', () => {
    expect(serializeEvaluateExpression('document.title')).toBe('document.title')
    expect(serializeEvaluateExpression(() => 42)).toMatch(/^\(\(\) => 42\)\(\)$/)
    expect(serializeEvaluateExpression((a: number, b: { k: string }) => a + b.k.length, [10, { k: 'hi' }])).toContain(
      '(10, {"k":"hi"})',
    )
    expect(serializeEvaluateExpression((a?: number) => a, [undefined])).toMatch(/\(undefined\)$/)
    expect(() => serializeEvaluateExpression(123 as unknown as string)).toThrow(TypeError)
    expect(() => serializeEvaluateExpression((x: unknown) => x, [() => {}])).toThrow(TypeError)
  })

  it('buildScopeSelectors expands bare HTML landmark tags to ARIA role fallbacks and vice versa', () => {
    expect(buildScopeSelectors('main')).toEqual(['main', '[role="main"]'])
    expect(buildScopeSelectors('nav')).toEqual(['nav', '[role="navigation"]'])
    expect(buildScopeSelectors('dialog')).toEqual(['dialog', '[role="dialog"], [role="alertdialog"]'])
    expect(buildScopeSelectors('role=navigation')).toEqual(['[role="navigation"], nav'])
    expect(buildScopeSelectors('role=main')).toEqual(['[role="main"], main'])
    expect(buildScopeSelectors('#content .card')).toEqual(['#content .card'])
  })

  it('resolveElement fails immediately on unknown/expired snapshot refs instead of waiting 8s', async () => {
    const send = vi.fn()
    const fakeSession = { tabId: 42, send } as unknown as TabCDPSession
    const engine = new SnapshotEngine()
    const started = Date.now()
    for (const ref of ['e20', '@e20', 'aria-ref=e20']) {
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

describe('agent ergonomics headless Chrome integration', () => {
  let chrome: ChildProcess | undefined
  let profile: string | undefined
  let server: http.Server | undefined
  let transport: DirectCDPTransport | undefined
  let manager: SessionManager | undefined
  let origin = ''

  beforeAll(async () => {
    let executable: string | undefined
    for (const candidate of chromeCandidates) {
      if (await fs.access(candidate).then(() => true, () => false)) {
        executable = candidate
        break
      }
    }
    if (!executable) return

    server = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      if (req.url === '/aria-landmarks') {
        res.end(`<!doctype html><html><head><title>ARIA Landmarks</title></head><body>
          <div role="navigation"><a href="#nav-link">Sidebar Link</a></div>
          <div role="main"><button id="primary-btn">Primary Action</button></div>
          <div role="dialog" aria-label="Confirm"><button id="dialog-btn">Confirm Action</button></div>
        </body></html>`)
        return
      }
      res.end('<!doctype html><html><head><title>Eval Page</title></head><body><button id="ok">OK</button></body></html>')
    })
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    origin = `http://127.0.0.1:${port}`

    profile = await fs.mkdtemp(path.join(os.tmpdir(), 'browserpilot-ergonomics-'))
    chrome = spawn(
      executable,
      [
        '--headless=new',
        '--no-sandbox',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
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

  beforeEach((context) => {
    if (!manager) context.skip()
  })

  afterAll(async () => {
    manager?.dispose()
    await transport?.close()
    if (chrome && chrome.exitCode === null) {
      const exited = new Promise<void>((resolve) => chrome!.once('exit', () => resolve()))
      chrome.kill('SIGTERM')
      await Promise.race([exited, delay(2_000)])
    }
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()))
    if (profile) await fs.rm(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  })

  it('snapshots --scope "main" / "nav" / "dialog" on ARIA-role SPAs without native semantic tags', async () => {
    const sess = manager!.createSession()
    const tab = await manager!.openTab({ url: `${origin}/aria-landmarks`, sessionId: sess.id })
    const mainSnap = await tab.snapshots.capture(tab.session, { scope: 'main', showDiffSinceLastCall: false })
    expect(mainSnap.text).toContain('Primary Action')
    expect(mainSnap.text).not.toContain('Sidebar Link')

    const navSnap = await tab.snapshots.capture(tab.session, { scope: 'nav', showDiffSinceLastCall: false })
    expect(navSnap.text).toContain('Sidebar Link')
    expect(navSnap.text).not.toContain('Primary Action')

    const dialogSnap = await tab.snapshots.capture(tab.session, { scope: 'dialog', showDiffSinceLastCall: false })
    expect(dialogSnap.text).toContain('Confirm Action')
    expect(dialogSnap.text).not.toContain('Primary Action')

    await expect(tab.snapshots.capture(tab.session, { scope: 'e999', showDiffSinceLastCall: false })).rejects.toThrow(
      /Unknown or expired snapshot scope ref/,
    )
  })

  it('supports function callbacks and arguments in exec sandbox evaluate() and fast-fails on expired refs', async () => {
    const sess = manager!.createSession()
    const tab1 = await manager!.openTab({ url: `${origin}/eval`, sessionId: sess.id })
    const tab2 = await manager!.openTab({ url: `${origin}/aria-landmarks`, sessionId: sess.id })
    const res = await manager!.exec(
      sess.id,
      `
        const titleActive = await evaluate(() => document.title);
        const titleOtherById = await evaluate(() => document.title, { tab: ${tab2.tabId} });
        const titleOtherStr = await evaluate("document.title", { tab: ${tab2.tabId} });
        const computed = await evaluate((p) => p.prefix + ":" + document.title + ":" + p.tab, { prefix: "ok", tab: 99 }, { tab: ${tab2.tabId} });
        const dataWithTabKey = await evaluate((x) => x.tab, { tab: 99 });
        const argOnly = await evaluate((x) => x * 2, 21);
        console.log(JSON.stringify({ titleActive, titleOtherById, titleOtherStr, computed, dataWithTabKey, argOnly }));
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
      dataWithTabKey: 99,
      argOnly: 42,
    })

    const started = Date.now()
    await expect(tab1.page.click('e999', { timeoutMs: 8_000 })).rejects.toThrow(/Unknown or expired snapshot ref/)
    expect(Date.now() - started).toBeLessThan(1_000)
  })
})
