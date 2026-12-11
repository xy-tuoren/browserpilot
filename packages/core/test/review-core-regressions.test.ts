import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { TabCDPSession } from '../src/cdp-client.js'
import { countLocatorMatches } from '../src/locator.js'
import { NetworkFetchRouter } from '../src/network/router.js'
import { PageController } from '../src/page-controller.js'
import { SnapshotEngine } from '../src/snapshot.js'
import { DirectCDPTransport } from '../src/transport.js'

const chromeCandidates = [
  process.env.BROWSERPILOT_CHROME_BIN,
  path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium-1248/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
].filter(Boolean) as string[]

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

// These tests assert page effects and real network traffic rather than CDP command sequences.
describe('project review core regressions', () => {
  let chrome: ChildProcess | undefined
  let profile: string | undefined
  let server: http.Server | undefined
  let transport: DirectCDPTransport | undefined
  let session: TabCDPSession
  let page: PageController
  let origin: string
  let crossOrigin: string
  let apiRequests = 0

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
      const route = req.url?.split('?')[0]
      if (route === '/api') {
        apiRequests++
        res.end('real response')
      } else if (route === '/leaf') {
        res.end('<button id="target" onclick="window.clicks=(window.clicks||0)+1">Leaf action</button>')
      } else if (route === '/frame') {
        res.end('<button id="target" onclick="window.clicks=(window.clicks||0)+1">Frame action</button><iframe src="/leaf"></iframe>')
      } else if (route === '/offscreen') {
        res.end('<button>Visible action</button><div style="height:1800px"></div><iframe id="frame" src="/frame" style="width:400px;height:180px"></iframe>')
      } else if (route === '/clipped') {
        res.end('<div id="panel" style="height:200px;width:500px;overflow:auto"><div style="height:1000px"></div><iframe id="frame" src="/frame" style="width:400px;height:180px"></iframe></div>')
      } else if (route === '/nested-main') {
        res.end(`<iframe id="outer" src="${crossOrigin}/outer" style="margin:20px;width:500px;height:300px"></iframe>`)
      } else if (route === '/outer') {
        res.end('<div style="height:100px"></div><iframe id="inner" src="/leaf" style="margin-left:50px;width:300px;height:100px"></iframe>')
      } else if (route === '/regex') {
        res.end('<button aria-label="Alpha">Alpha</button><button aria-label="Alpha">Alpha</button><label>Alpha<input></label><label>Alpha<input></label>')
      } else {
        res.end('<p>Network test page</p>')
      }
    })
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    origin = `http://127.0.0.1:${port}`
    crossOrigin = `http://localhost:${port}`

    profile = await fs.mkdtemp(path.join(os.tmpdir(), 'browserpilot-review-core-'))
    chrome = spawn(executable, [
      '--headless=new', '--no-sandbox', '--no-first-run', '--no-default-browser-check',
      '--disable-background-networking', '--site-per-process', '--window-size=1200,800',
      '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
    ], { stdio: 'ignore' })
    let debugPort: string | undefined
    for (let i = 0; i < 100; i++) {
      debugPort = await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')
        .then((text) => text.split('\n')[0], () => undefined)
      if (debugPort) break
      await delay(100)
    }
    if (!debugPort) throw new Error('Chrome did not expose a debugging port')
    transport = await DirectCDPTransport.connect(`http://127.0.0.1:${debugPort}`)
    const tab = await transport.createTab({ url: 'about:blank' })
    await transport.attachTab(tab.tabId)
    session = new TabCDPSession(transport, tab.tabId)
    await session.ensureBaseDomains()
    page = new PageController(session, new SnapshotEngine())
  }, 20_000)

  beforeEach((context) => {
    if (!transport) context.skip()
  })

  afterAll(async () => {
    session?.dispose()
    await transport?.close()
    if (chrome && chrome.exitCode === null) {
      const exited = new Promise<void>((resolve) => chrome!.once('exit', () => resolve()))
      chrome.kill('SIGTERM')
      await Promise.race([exited, delay(2_000)])
    }
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()))
    if (profile) await fs.rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {})
  })

  it('scrolls an offscreen same-origin iframe before clicking its child', async () => {
    await page.navigate(`${origin}/offscreen`, { waitUntil: 'load' })
    await page.click('#frame >> #target')
    expect(await page.evaluate('document.querySelector("#frame").contentWindow.clicks')).toBe(1)
    expect(await page.evaluate<number>('scrollY')).toBeGreaterThan(0)
  })

  it('scrolls the clipping ancestor of a same-origin iframe', async () => {
    await page.navigate(`${origin}/clipped`, { waitUntil: 'load' })
    await page.click('#frame >> #target')
    expect(await page.evaluate('document.querySelector("#frame").contentWindow.clicks')).toBe(1)
    expect(await page.evaluate<number>('document.querySelector("#panel").scrollTop')).toBeGreaterThan(0)
  })

  it('adds same-origin inner-frame offsets to the OOPIF session offset', async () => {
    await page.navigate(`${origin}/nested-main`, { waitUntil: 'load' })
    await page.click('#outer >> #inner >> #target')
    expect(await page.evaluate('document.querySelector("#inner").contentWindow.clicks', { frame: `${crossOrigin}/outer` })).toBe(1)
  })

  it('excludes offscreen same-origin frames and their descendants from viewport snapshots', async () => {
    await page.navigate(`${origin}/offscreen`, { waitUntil: 'load' })
    const snapshot = await page.snapshotEngine.capture(session, { viewportOnly: true, interactiveOnly: true })
    expect(snapshot.text).toContain('Visible action')
    expect(snapshot.text).not.toContain('Frame action')
    expect(snapshot.text).not.toContain('Leaf action')
  })

  it('fulfills the last allowed route before disabling interception', async () => {
    await page.navigate(`${origin}/blank`, { waitUntil: 'load' })
    const router = new NetworkFetchRouter(session)
    const before = apiRequests
    try {
      await router.route('**/api', async (route) => {
        await delay(30)
        await route.fulfill({ body: 'mocked response' })
      }, { times: 1 })
      expect(await page.evaluate('fetch("/api").then(r => r.text())')).toBe('mocked response')
      expect(apiRequests).toBe(before)
      expect(await page.evaluate('fetch("/api").then(r => r.text())')).toBe('real response')
      expect(apiRequests).toBe(before + 1)
    } finally {
      await router.clearRoutes()
      router.dispose()
    }
  })

  it('keeps interception enabled until every concurrent limited handler finishes', async () => {
    await page.navigate(`${origin}/blank`, { waitUntil: 'load' })
    const router = new NetworkFetchRouter(session)
    const before = apiRequests
    let arrivals = 0
    let release: () => void = () => {}
    const bothArrived = new Promise<void>((resolve) => { release = resolve })
    try {
      await router.route('**/api*', async (route) => {
        const index = ++arrivals
        if (arrivals === 2) release()
        await Promise.race([bothArrived, delay(2_000)])
        if (index === 1) await delay(60)
        await route.fulfill({ body: `mocked ${index}` })
      }, { times: 2 })
      const responses = await page.evaluate<string[]>('Promise.all([fetch("/api?a"), fetch("/api?b")].map(async r => (await r).text()))')
      expect(responses.sort()).toEqual(['mocked 1', 'mocked 2'])
      expect(apiRequests).toBe(before)
    } finally {
      await router.clearRoutes()
      router.dispose()
    }
  })

  it.each(['g', 'y'])('matches text, role and label regexes independently with the %s flag', async (flag) => {
    await page.navigate(`${origin}/regex`, { waitUntil: 'load' })
    expect(await countLocatorMatches(session, `role=button[name=/Alpha/${flag}]`)).toBe(2)
    expect(await countLocatorMatches(session, `label=/Alpha/${flag}`)).toBe(4)
    expect(await countLocatorMatches(session, `text=/Alpha/${flag}`)).toBe(4)
  })
})
