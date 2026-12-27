import { findTestChrome, spawnTestChrome, stopTestChrome } from '../../../scripts/test-chrome.js'
import { type ChildProcess } from 'node:child_process'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { TabCDPSession } from '../src/cdp-client.js'
import { countLocatorMatches } from '../src/locator.js'
import { NetworkFetchRouter } from '../src/network/router.js'
import { PageController } from '../src/page-controller.js'
import { waitForText } from '../src/wait.js'
import { SnapshotEngine } from '../src/snapshot.js'
import { DirectCDPTransport } from '../src/transport.js'

const chromeBin = findTestChrome()

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

// These tests assert page effects and real network traffic rather than CDP command sequences.
describe.skipIf(!chromeBin)('project review core regressions', () => {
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
    chrome = spawnTestChrome(chromeBin, [
      '--no-sandbox', '--no-default-browser-check',
      '--site-per-process', '--window-size=1200,800',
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

  afterAll(async () => {
    session?.dispose()
    await transport?.close()
    await stopTestChrome(chrome)
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()))
    if (profile) await fs.rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {})
  })

  it('never reassigns a previous document reference to a new button on the same tab', async () => {
    await page.navigate(origin + '/first', { waitUntil: 'load' })
    await page.evaluate(`document.body.innerHTML = '<button>Preview</button>'`)
    const snapshots = page.snapshotEngine
    const before = await snapshots.capture(session, { interactiveOnly: true })
    const [preview] = Object.keys(before.refs)
    expect(preview).toMatch(/^e\d+$/)
    await page.navigate(origin + '/second', { waitUntil: 'load' })
    await page.evaluate(`document.body.innerHTML = '<button onclick="this.textContent=1">Send</button>'`)
    const after = await snapshots.capture(session, { interactiveOnly: true, showDiffSinceLastCall: false })
    const [send] = Object.keys(after.refs)
    await expect(page.click(preview, { timeoutMs: 300 })).rejects.toThrow(/stale|expired/i)
    expect(await page.evaluate('document.querySelector("button").textContent')).toBe('Send')
    expect(send).toMatch(/^e\d+$/)
    expect(send).not.toBe(preview)
    await page.click(send)
    expect(await page.evaluate('document.querySelector("button").textContent')).toBe('1')
  }, 15_000)

  it('expires old refs on same-URL reload before find or a scoped snapshot can reissue them', async () => {
    await page.navigate(origin + '/regex', { waitUntil: 'load' })
    const snapshots = page.snapshotEngine
    const before = await snapshots.capture(session, { interactiveOnly: true })
    const old = Object.keys(before.refs)[0]
    expect(old).toBeTruthy()
    await page.evaluate('history.pushState({}, "", "#details")')
    expect(snapshots.getRef(session.tabId, old)).toBeDefined()
    await page.reload()
    expect(snapshots.getRef(session.tabId, old)).toBeUndefined()
    const matches = await page.find('Alpha')
    expect(matches.length).toBeGreaterThan(0)
    expect(matches.some((entry) => entry.ref in before.refs)).toBe(false)
    const after = await snapshots.capture(session, { interactiveOnly: true, scope: 'body' })
    expect(Object.keys(after.refs)).toContain(matches[0].ref)
    expect(after.refs[old]).toBeUndefined()
  }, 15_000)

  it('preserves an image link across reordered content and refuses ambiguous snapshot targets', async () => {
    await page.navigate(origin + '/gallery', { waitUntil: 'load' })
    await page.evaluate(`document.body.innerHTML =
      '<a href="/home"><img src="/logo.png" alt="Logo"></a>' +
      '<a href="/home" onclick="event.preventDefault();document.title=123"><img src="/bento-en.png" alt="Product"></a>' +
      '<button>Same</button><button>Same</button>'`)
    const { refs } = await page.snapshotEngine.capture(session, { interactiveOnly: true })
    const link = Object.keys(refs).find(id => refs[id].name === 'Product')!
    const ambiguous = Object.keys(refs).find(id => refs[id].name === 'Same')!
    const locator = await page.getReplayLocator(link)
    expect(locator).toContain('img[alt="Product"]')
    expect(await page.getReplayLocator(ambiguous)).toBeUndefined()
    await page.evaluate(`document.body.insertAdjacentHTML('afterbegin','<a href="/other"><img alt="Product"></a>')`)
    await page.click(locator!, { strict: true, timeoutMs: 1200 })
    expect(await page.evaluate('document.title')).toBe('123')
  })

  it('uses actual snapshot references for scoped checks instead of treating eN as a tag or attribute', async () => {
    await page.navigate(origin + '/form', { waitUntil: 'load' })
    await page.evaluate(`document.body.innerHTML = '<input aria-label="City"><button>Confirm</button>'`)
    const { refs } = await page.snapshotEngine.capture(session, { interactiveOnly: true })
    const input = Object.keys(refs).find((id) => refs[id].name === 'City')!
    const button = Object.keys(refs).find((id) => refs[id].name === 'Confirm')!
    expect(input).toBeTruthy()
    expect(button).toBeTruthy()
    await page.evaluate(`document.body.insertAdjacentHTML('beforeend','<button ' + '${button}' + '>Decoy</button>')`)
    await page.fill(input, 'Oslo')
    await page.assertLocator(input, 'value', 'Oslo', 450)
    await page.assertLocator('[' + button + ']', 'text', 'Confirm', 450)
    await page.waitForLocator(button, { state: 'visible', timeoutMs: 350 })
    expect(await page.locator(button).count()).toBe(1)
    await page.evaluate('document.querySelector("button").hidden = true')
    expect(await page.locator(button).isVisible()).toBe(false)
    await page.waitForLocator(button, { state: 'attached', timeoutMs: 350 })
    await page.waitForLocator(button, { state: 'hidden', timeoutMs: 350 })
    await page.evaluate('document.querySelector("button").remove()')
    await page.waitForLocator(button, { state: 'detached', timeoutMs: 350 })
    await expect(page.waitForLocator('e9999999', { timeoutMs: 200 })).rejects.toThrow(/expired|stale/)
  }, 15_000)

  it('reads the same visible status or field it checked, including a closed Shadow DOM dialog before a receipt', async () => {
    await page.navigate(origin + '/blank', { waitUntil: 'load' })
    await page.evaluate(`const root = document.body.attachShadow({mode:'open'})
      root.innerHTML = '<dialog><input value="stale"><div role="status">Old receipt</div></dialog>' +
        '<input value="live"><div role="status">Confirmed receipt</div>'`)
    await page.assertLocator('role=status', 'text', 'Confirmed receipt', 360)
    await page.assertLocator('input', 'value', 'live', 360)
    await expect(page.assertLocator('role=status', 'text', 'Old receipt', 170)).rejects.toThrow(/Assertion failed/)
    await expect(page.assertLocator('input', 'value', 'stale', 170)).rejects.toThrow(/Assertion failed/)
  })

  it('observes visible text inside nested open shadow roots for appearance and disappearance', async () => {
    await page.navigate(origin + '/blank', { waitUntil: 'load' })
    await page.evaluate(`document.body.innerHTML='<div id="outer"></div>'
      const outer = document.querySelector('#outer').attachShadow({mode:'open'})
      outer.innerHTML = '<dialog>Old result</dialog><div></div>'
      const inner = outer.querySelector('div').attachShadow({mode:'open'})
      inner.innerHTML = '<span role="status">Delivery <strong>confirmed</strong></span>'`)
    await waitForText(session, /delivery confirmed/i, { timeoutMs: 350 })
    await expect(waitForText(session, 'Old result', { timeoutMs: 175 })).rejects.toThrow(/Timed out/)
    await expect(waitForText(session, 'confirmed', { gone: true, timeoutMs: 175 })).rejects.toThrow(/Timed out/)
    await page.evaluate('document.querySelector("#outer").hidden = true')
    await waitForText(session, 'confirmed', { gone: true, timeoutMs: 250 })
  })

  it('returns usable refs immediately after revealing a virtual row that remounts on scroll', async () => {
    await page.navigate(origin + '/blank', { waitUntil: 'load' })
    await page.evaluate(`document.body.innerHTML = '<div id="list" style="height:160px;overflow:auto">' +
        '<div style="height:500px"></div><button onclick="this.textContent=String(1)">Pin</button></div>'
      const list = document.getElementById('list')
      list.addEventListener('scroll', () => setTimeout(() => {
        const button = list.querySelector('button')
        button.replaceWith(button.cloneNode(true))
        document.body.dataset.ready = 'yes'
      }, 25), { once: true })`)
    const result = await page.scrollUntil('role=button[name="Pin"]', { container: '#list', maxScrolls: 3 })
    expect(result.found).toBe(true)
    const { refs } = await page.snapshotEngine.capture(session, { interactiveOnly: true })
    const ref = Object.keys(refs).find((key) => refs[key].name === 'Pin')!
    expect(ref).toBeTruthy()
    await page.waitForLocator('body[data-ready]', { timeoutMs: 600 })
    await page.click(ref)
    expect(await page.locator('button').innerText()).toBe('1')
  })

  it('waits for the rendered row after a scroll handler queues work across paint frames', async () => {
    await page.navigate(origin + '/blank', { waitUntil: 'load' })
    await page.evaluate(`document.body.innerHTML = '<div id="list" style="height:120px;overflow:auto">' +
      '<div style="height:480px"></div><button>Pin row</button></div>'
      const list = document.getElementById('list')
      list.addEventListener('scroll', () => requestAnimationFrame(() => requestAnimationFrame(() => {
        const row = list.querySelector('button')
        row.replaceWith(row.cloneNode(true))
        setTimeout(() => {
          const next = list.querySelector('button').cloneNode(true)
          next.onclick = () => { document.body.dataset.saved = 'once' }
          list.querySelector('button').replaceWith(next)
          document.body.dataset.ready = 'yes'
        }, 25)
      })), { once: true })`)
    const result = await page.scrollUntil('role=button[name="Pin row"]', { container: '#list', maxScrolls: 1, delayMs: 20 })
    expect(result).toMatchObject({ found: true, attempts: 0 })
    expect(await page.evaluate('document.body.dataset.ready')).toBe('yes')
    const { refs } = await page.snapshotEngine.capture(session, { interactiveOnly: true })
    const ref = Object.keys(refs).find(key => refs[key].name === 'Pin row')
    expect(ref).toBeTruthy()
    await page.click(ref!)
    expect(await page.evaluate('document.body.dataset.saved')).toBe('once')
  })

  it('does not redirect an explicit scroll reference to a new row with the same name', async () => {
    await page.navigate(origin + '/blank', { waitUntil: 'load' })
    await page.evaluate(`document.body.innerHTML = '<div style="height:2000px"></div><button>Pin</button>'
      window.addEventListener('scroll', () => {
        const row = document.querySelector('button')
        row.replaceWith(row.cloneNode(true))
      }, { once: true })`)
    const { refs } = await page.snapshotEngine.capture(session, { interactiveOnly: true })
    const ref = Object.keys(refs).find(key => refs[key].name === 'Pin')
    expect(ref).toBeTruthy()
    await expect(page.scrollUntil(ref!, { maxScrolls: 1 })).rejects.toThrow(/stale|expired/i)
  })

  it('gives receipts their own refs inside nested cross-origin frames without inflating interactive snapshots', async () => {
    await page.navigate(origin + '/nested-main', { waitUntil: 'load' })
    await page.waitForLocator('#outer >> #inner >> #target', { timeoutMs: 2900 })
    await page.readElementProperty('#outer >> #inner >> #target', `function() {
      this.insertAdjacentHTML('afterend', '<div role="status">Transfer saved</div><div role="alert">Review</div>')
    }`)
    const snapshot = await page.snapshotEngine.capture(session, { includeIframes: true, showDiffSinceLastCall: false })
    const ref = snapshot.text.match(/\[(e\d+)\] status/)?.[1]
    expect(ref, snapshot.text).toBeTruthy()
    expect(snapshot.text).toMatch(/\[e\d+\] alert/)
    await page.assertLocator(ref!, 'text', 'Transfer saved', 480)
    const compact = await page.snapshotEngine.capture(session, { includeIframes: true, interactiveOnly: true })
    expect(compact.text).not.toMatch(/\[e\d+\] (?:status|alert)\b/)
    expect(compact.text).toContain('Leaf action')
    const leaf = Object.keys(compact.refs).find(id => compact.refs[id].name === 'Leaf action')!
    const target = await page.getReplayLocator(leaf)
    expect(target).toBe('iframe#outer >> iframe#inner >> #target')
    await page.navigate(origin + '/nested-main', { waitUntil: 'load' })
    await page.click(target!, { strict: true, timeoutMs: 2500 })
    expect(await page.evaluate('window.clicks', { frame: '#outer >> #inner' })).toBe(1)
  }, 15_000)

  it('keeps earlier selections intact when the next select request is invalid or disabled', async () => {
    await page.navigate(origin + '/blank', { waitUntil: 'load' })
    await page.evaluate(`document.body.innerHTML =
      '<select multiple><option selected>Oslo</option><option>Tokyo</option><option disabled>Closed</option></select>'`)
    await expect(page.selectOption('select', ['Tokyo', 'Missing'])).rejects.toThrow(/Option not found/)
    expect(await page.locator('select').inputValue()).toBe('Oslo')
    await expect(page.selectOption('select', 'Closed')).rejects.toThrow(/disabled/i)
    expect(await page.locator('select').inputValue()).toBe('Oslo')
  })

  it('reacquires the same virtual row when bringing it into view synchronously replaces the node', async () => {
    await page.navigate(origin + '/blank', { waitUntil: 'load' })
    await page.evaluate(`document.body.innerHTML = '<div id="list" style="height:160px;overflow:auto">' +
        '<div style="height:520px"></div><button>Pin this row</button><div style="height:520px"></div></div>'
      const button = document.querySelector('button')
      button.scrollIntoView = function (opts) {
        Element.prototype.scrollIntoView.call(this, opts)
        this.replaceWith(this.cloneNode(true))
      }
      document.getElementById('list').addEventListener('wheel', () => document.querySelector('button')?.remove())`)
    const result = await page.scrollUntil('role=button[name="Pin this row"]', {
      container: '#list', maxScrolls: 1, delayMs: 40,
    })
    expect(result).toMatchObject({ found: true, attempts: 0 })
    expect(await page.locator('button').isVisible()).toBe(true)
  })

  it.each(['down', 'left'] as const)('pages %s without skipping rows mounted only inside a small viewport', async (direction) => {
    const horizontal = direction === 'left'
    await page.navigate(origin + '/blank', { waitUntil: 'load' })
    await page.evaluate(`
      const horizontal = ${horizontal}
      document.body.innerHTML = '<div id="list" style="width:160px;height:160px;overflow:auto">' +
        '<div style="position:relative;' + (horizontal ? 'width:1800px;height:72px' : 'height:1800px') + '"></div></div>'
      const list = document.querySelector('#list')
      const space = list.firstChild
      if (horizontal) list.scrollLeft = 1640
      list.onscroll = () => {
        const offset = horizontal ? 1640 - list.scrollLeft : list.scrollTop
        const position = horizontal ? 'right:260px' : 'top:260px'
        space.innerHTML = offset >= 130 && offset <= 260
          ? '<div style="position:absolute;' + position + '"><span>Juniper Archive <small>· #347</small></span>' +
            '<button aria-label="Pin Juniper Archive">Pin</button></div>' : ''
      }
    `)
    const options = { direction, container: horizontal ? '#list' : undefined, maxScrolls: 2, delayMs: 75 }
    const result = await page.scrollUntil('role=button[name="Pin Juniper Archive"]', options)
    expect(result).toMatchObject({ found: true, attempts: 1 })
    expect(await page.locator('text="Juniper Archive"').isVisible()).toBe(false)
    expect(await page.locator('text=Juniper Archive').isVisible()).toBe(true)
    const explicit = await page.scrollUntil('#absent', { ...options, amount: 480, maxScrolls: 1 })
    const delta = horizontal ? 'scrollX' : 'scrollY'
    expect(Math.abs(explicit.lastScroll![delta] - result.lastScroll![delta])).toBeGreaterThanOrEqual(460)
  })

  it('keeps the last concrete input failure if the next lookup times out', async () => {
    await page.navigate(origin + '/blank', { waitUntil: 'load' })
    await page.evaluate(`document.body.innerHTML = '<input id="gone" readonly>'
      Object.defineProperty(document.querySelector('#gone'), 'readOnly', {
        get() { queueMicrotask(() => this.remove()); return true }
      })`)
    await expect(page.fill('#gone', 'private draft', { timeoutMs: 400 })).rejects.toThrow(/read-only/i)
    expect(await page.evaluate('document.querySelector("#gone") === null')).toBe(true)
    await expect(page.fill('#missing', 'private draft', { timeoutMs: 150 })).rejects.toThrow(/waiting for element "#missing"/)
  })

  it('updates a native date once without clearing other parts first and rejects invalid calendar dates', async () => {
    await page.navigate(origin + '/blank', { waitUntil: 'load' })
    await page.evaluate(`
      document.body.innerHTML = '<input id="day" type="date" value="2024-01-31">'
      window.changes = []
      for (const type of ['input', 'change']) {
        document.addEventListener(type, event => window.changes.push(type + ':' + event.target.value))
      }
    `)
    await page.fill('#day', '2024-02-29', { timeoutMs: 900 })
    expect(await page.locator('#day').inputValue()).toBe('2024-02-29')
    expect(await page.evaluate('window.changes')).toEqual(['input:2024-02-29', 'change:2024-02-29'])
    await expect(page.fill('#day', '2025-02-29', { timeoutMs: 600 })).rejects.toThrow(/date/i)
    await page.evaluate("document.querySelector('#day').max = '2024-03-01'")
    await expect(page.fill('#day', '2024-03-02')).rejects.toThrow(/allowed range/)
    await expect(page.fill('#day', '123', { clear: false })).rejects.toThrow(/valid date/)
    expect(await page.locator('#day').inputValue()).toBe('2024-02-29')
    expect(await page.evaluate('window.changes.length')).toBe(2)
    await page.fill('#day', '')
    expect(await page.locator('#day').inputValue()).toBe('')
    expect(await page.evaluate('window.changes.slice(-2)')).toEqual(['input:', 'change:'])
  })

  it('rechecks a field after it becomes editable without duplicating the edit', async () => {
    await page.navigate(origin + '/blank', { waitUntil: 'load' })
    await page.evaluate(`document.body.innerHTML = '<input id="saving" readonly>'
      window.edits = 0
      const node = document.querySelector('#saving')
      node.oninput = () => window.edits++
      Object.defineProperty(node, 'readOnly', {
        configurable: true,
        get() {
          setTimeout(() => { delete this.readOnly; this.removeAttribute('readonly') }, 20)
          return true
        }
      })`)
    await page.fill('#saving', 'updated', { timeoutMs: 1600 })
    expect(await page.evaluate('[document.querySelector("#saving").value, window.edits]')).toEqual(['updated', 1])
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
  }, 15_000)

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
