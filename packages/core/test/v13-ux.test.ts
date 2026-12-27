import { clickTestControl, findTestChrome, spawnTestChrome, stopTestChrome } from '../../../scripts/test-chrome.js'
import { type ChildProcess } from 'node:child_process'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { PageInputDriver } from '../src/page/input.js'
import { DirectCDPTransport, SessionManager } from '../src/index.js'

const chromeBin = findTestChrome()

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = http.createServer()
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      if (addr && typeof addr === 'object') {
        const port = addr.port
        srv.close(() => resolve(port))
      } else reject(new Error('port error'))
    })
  })
}

const UX_TEST_HTML = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>BrowserPilot v1.3 UX Test</title>
  <style>
    html, body { margin: 0; padding: 0; height: 100vh; overflow: hidden; font-family: sans-serif; }
    #scroll-pane { height: 100vh; overflow-y: auto; padding: 24px; box-sizing: border-box; }
    #cookie-overlay {
      position: fixed; left: 20px; top: 20px; width: 240px; height: 120px;
      background: rgba(15, 23, 42, 0.92); color: white; z-index: 50; padding: 12px;
    }
    #covered-btn { position: fixed; left: 40px; top: 40px; width: 140px; height: 40px; z-index: 10; }
    #covered-input { position: fixed; left: 40px; top: 90px; width: 140px; height: 28px; z-index: 10; }
    #disabled-btn { margin-top: 160px; }
    #sub-list { width: 260px; height: 140px; overflow-y: auto; border: 1px solid #94a3b8; margin-top: 12px; padding: 6px; }
    .sub-row { height: 34px; display: flex; align-items: center; border-bottom: 1px solid #e2e8f0; }
    .spacer { height: 1200px; background: linear-gradient(#f8fafc, #e2e8f0); margin-top: 16px; }
  </style>
</head>
<body>
  <div id="cookie-overlay" class="cookie-banner">Accept cookies</div>
  <button id="covered-btn">Covered Action</button>
  <input id="covered-input" placeholder="Covered input" />
  <main id="scroll-pane">
    <button id="disabled-btn" disabled>Disabled Action</button>
    <div style="margin-top: 20px">
      <input id="f-name" placeholder="Full name" />
      <input id="phone-input" placeholder="Phone" />
      <select id="f-role">
        <option value="dev">Developer</option>
        <option value="lead">Tech Lead</option>
      </select>
      <label><input id="f-agree" type="checkbox" /> Agree terms</label>
    </div>
    <textarea id="editor" style="margin-top: 16px; width: 300px; height: 60px;">Initial draft content</textarea>
    <div id="click-log">none</div>
    <div id="sub-list"></div>
    <div class="spacer">Scrollable Inner Content</div>
  </main>
  <script>
    document.getElementById('covered-btn').addEventListener('click', () => {
      document.getElementById('click-log').textContent = 'covered-clicked';
    });
    document.getElementById('phone-input').addEventListener('input', (e) => {
      const digits = e.target.value.replace(/\\D/g, '').slice(0, 11);
      e.target.value = digits.replace(/^(\\d{3})(\\d{0,4})(\\d{0,4})$/, (_, a, b, c) => [a, b, c].filter(Boolean).join(' '));
    });
    const subList = document.getElementById('sub-list');
    let subLoaded = 0;
    function loadSubRows() {
      const next = Math.min(32, subLoaded + 10);
      for (let i = subLoaded + 1; i <= next; i++) {
        const row = document.createElement('div');
        row.className = 'sub-row';
        row.textContent = 'Sub Item #' + i;
        subList.appendChild(row);
      }
      subLoaded = next;
    }
    loadSubRows();
    subList.addEventListener('scroll', () => {
      if (subList.scrollTop + subList.clientHeight >= subList.scrollHeight - 100) loadSubRows();
    });
  </script>
</body>
</html>`

describe.skipIf(!chromeBin)('@browserpilot/core v1.3.0 UX & interaction capabilities (real Chromium)', () => {
  let server: http.Server
  let baseUrl = ''
  let chromeProc: ChildProcess | null = null
  let userDataDir = ''
  let transport: DirectCDPTransport | null = null
  let manager: SessionManager | null = null

  beforeAll(async () => {

    const httpPort = await getFreePort()
    server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(UX_TEST_HTML)
    })
    await new Promise<void>((r) => server.listen(httpPort, '127.0.0.1', r))
    baseUrl = `http://127.0.0.1:${httpPort}`

    const cdpPort = await getFreePort()
    userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'browserpilot-v13-'))
    chromeProc = spawnTestChrome(
      chromeBin,
      [
        '--disable-gpu',
        '--window-size=1280,800',
        ...(process.env.CI ? ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] : []),
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDataDir}`,
        'about:blank',
      ],
      { stdio: 'ignore' },
    )

    const endpoint = `http://127.0.0.1:${cdpPort}`
    for (let i = 0; i < 80; i++) {
      try {
        if ((await fetch(`${endpoint}/json/version`)).ok) break
      } catch {}
      await new Promise((r) => setTimeout(r, 150))
    }

    transport = await DirectCDPTransport.connect(endpoint)
    manager = new SessionManager(transport)
  }, 30_000)

  afterAll(async () => {
    manager?.dispose()
    await transport?.close()
    await stopTestChrome(chromeProc)
    if (server) await new Promise<void>((r) => server.close(() => r()))
    if (userDataDir) await fs.rm(userDataDir, { recursive: true, force: true }).catch(() => {})
  })

  it('verifies pre-click occlusion & disabled checks, editor commands, smart inner scroll, zoom+grid shot, fillForm & handoff', async () => {
    if (!manager) throw new Error('Browser fixture failed to initialize')
    const tab = await manager.openTab({ url: baseUrl })
    await tab.page.navigate(baseUrl, { waitUntil: 'load' })

    // 1. Pre-click & pre-fill occlusion & disabled checks
    await expect(tab.page.click('#disabled-btn')).rejects.toThrow(/disabled/i)
    await expect(tab.page.click('#covered-btn')).rejects.toThrow(/occluded.*cookie-overlay/i)
    await expect(tab.page.fill('#covered-input', 'blocked', { timeoutMs: 400 })).rejects.toThrow(/occluded.*cookie-overlay/i)

    // force: true bypasses occlusion check without error
    await tab.page.click('#covered-btn', { force: true })

    // Dismiss overlay so normal clicks & fills work
    await tab.page.evaluate('document.getElementById("cookie-overlay").remove(); true')
    await tab.page.click('#covered-btn')
    expect(await tab.page.evaluate('document.getElementById("click-log").textContent')).toBe('covered-clicked')
    await tab.page.fill('#covered-input', 'unblocked')
    expect(await tab.page.evaluate('document.getElementById("covered-input").value')).toBe('unblocked')

    // 1b. fill({ clear: false }) appends deterministically and controlled input formatting is preserved
    await tab.page.fill('#f-name', 'Ada')
    await tab.page.fill('#f-name', ' Lovelace', { clear: false })
    expect(await tab.page.evaluate('document.getElementById("f-name").value')).toBe('Ada Lovelace')
    await tab.page.fill('#phone-input', '13800138000')
    expect(await tab.page.evaluate('document.getElementById("phone-input").value')).toBe('138 0013 8000')

    // 2. Native CDP editing commands on Meta+a / Control+a + Backspace
    await tab.page.click('#editor')
    await tab.page.pressKey(process.platform === 'darwin' ? 'Cmd+a' : 'Ctrl+a')
    await tab.page.pressKey('Backspace')
    await tab.page.type(null, 'Replaced via CDP commands')
    expect(await tab.page.evaluate('document.getElementById("editor").value')).toBe('Replaced via CDP commands')

    // 3. Batch form filler (text + select + checkbox)
    const formRes = await tab.page.fillForm([
      { target: '#f-name', value: 'Ada Lovelace' },
      { target: '#f-role', value: 'lead' },
      { target: '#f-agree', value: true },
    ])
    expect(formRes.filled).toHaveLength(3)
    expect(await tab.page.evaluate('({ n: document.getElementById("f-name").value, r: document.getElementById("f-role").value, a: document.getElementById("f-agree").checked })')).toEqual({
      n: 'Ada Lovelace',
      r: 'lead',
      a: true,
    })

    // 4. Smart inner-container scroll + explicit target container scroll & scrollUntil
    const subScroll = await tab.page.scroll({ target: '#sub-list', direction: 'down', amount: 200 })
    expect(subScroll.scrolled).toBe(true)
    expect(subScroll.container).toBe('div#sub-list')
    expect(subScroll.scrollY).toBeGreaterThan(50)

    const untilSub = await tab.page.scrollUntil('text="Sub Item #28"', {
      container: '#sub-list',
      direction: 'down',
      amount: 260,
      maxScrolls: 12,
    })
    expect(untilSub.found).toBe(true)
    expect(untilSub.lastScroll?.container).toBe('div#sub-list')

    const scrollRes = await tab.page.scroll({ direction: 'down', amount: 450 })
    expect(scrollRes.scrolled).toBe(true)
    expect(scrollRes.container).toBe('main#scroll-pane')
    expect(scrollRes.scrollY).toBeGreaterThan(100)
    expect(scrollRes.atTop).toBe(false)

    // 5. Zoom-in crop + coordinate grid screenshot (cleans up grid overlay automatically)
    const zoomShot = await tab.page.screenshot({
      zoom: { x: 10, y: 10, width: 220, height: 140, scale: 2 },
      grid: true,
      gridStep: 50,
    })
    expect(zoomShot.base64.length).toBeGreaterThan(500)
    expect(zoomShot.region).toEqual({ x: 10, y: 10, width: 220, height: 140, scale: 2 })
    expect(await tab.page.evaluate('Boolean(document.getElementById("__browserpilot_grid_overlay"))')).toBe(false)

    // 6. Interactive Human Handoff card & resume flow
    const handoffPromise = tab.page.requestHumanHandoff('Please confirm details and click resume', { timeoutMs: 8000 })
    await clickTestControl(tab.session, '我已完成，继续执行')
    const handoffRes = await handoffPromise
    expect(handoffRes.resumed).toBe(true)
    expect(handoffRes.cancelled).toBe(false)
    expect(await tab.page.evaluate('Boolean(document.getElementById("__browserpilot_handoff_host"))')).toBe(false)
  }, 30_000)

  it('cancels interrupted input without clicking the source or blocking the next human handoff', async () => {
    if (!manager || !transport) throw new Error('Browser fixture failed to initialize')
    const tab = await manager.openTab({ url: baseUrl })
    await tab.page.navigate(baseUrl, { waitUntil: 'load' })
    await tab.page.evaluate(`(() => {
      document.querySelector('#cookie-overlay').remove()
      window.events = []
      for (const type of ['mousedown', 'click', 'touchstart', 'touchend', 'touchcancel']) {
        document.querySelector('#covered-btn').addEventListener(type, () => window.events.push(type))
      }
    })()`)
    const input = new PageInputDriver(tab.session)
    const send = transport.send.bind(transport)
    const spy = vi.spyOn(transport, 'send').mockImplementation(async (...args) => {
      const params = args[2]
      if ((params?.type === 'mouseMoved' && params.buttons) || params?.type === 'touchMove') {
        throw new Error('Move interrupted')
      }
      return send(...args)
    })
    const from = { x: 60, y: 60 }
    const to = { x: 180, y: 180 }
    try {
      await expect(input.mouseStroke([from, to])).rejects.toThrow('Move interrupted')
      await expect(input.touchSwipe(from, to)).rejects.toThrow('Move interrupted')
    } finally {
      spy.mockRestore()
    }
    expect(await tab.page.evaluate('window.events')).toEqual(['mousedown', 'touchstart', 'touchcancel'])
    const pending = tab.page.requestHumanHandoff('Continue?', { timeoutMs: 8000 })
    await clickTestControl(tab.session, '我已完成，继续执行')
    expect((await pending).resumed).toBe(true)
  }, 15_000)
})
