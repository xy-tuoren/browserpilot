import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, it } from 'vitest'
import type { ExtensionState } from '@browserpilot/protocol'
import { type BrowserCDP, chromeAvailable, poll, WorkerRestartHarness } from './helpers/mv3-worker-harness.js'

/** The controls live inside a closed shadow root. Use real hit testing, not element.click(). */
async function watchPage(browser: BrowserCDP, url: string) {
  const target = await poll(async () => (await browser.targets()).find(t => t.url === url), 'test page')
  const { sessionId } = await browser.send<{ sessionId: string }>('Target.attachToTarget', { targetId: target.targetId, flatten: true })
  const send = <T = unknown>(method: string, params = {}) => browser.send<T>(method, params, sessionId)
  const tree = async () => {
    const { nodes } = await send<{ nodes: Array<{
      name?: { value?: string }; role?: { value?: string }; backendDOMNodeId?: number
    }> }>('Accessibility.getFullAXTree')
    return nodes
  }
  const text = async () => (await tree()).map(n => n.name?.value).filter(Boolean)
  const click = async (name: string, clickCount = 1) => {
    const id = await poll(async () => (await tree()).find(n =>
      n.role?.value === 'button' && n.name?.value === name)?.backendDOMNodeId, name, 3500)
    const { model: { border: b } } = await send<{ model: { border: number[] } }>('DOM.getBoxModel', { backendNodeId: id })
    const x = (b[0] + b[4]) / 2
    const y = (b[1] + b[5]) / 2
    for (const type of ['mousePressed', 'mouseReleased']) {
      await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount })
    }
    return { x, y }
  }
  async function activity() {
    const node = (await tree()).find(n => n.role?.value === 'group' && n.name?.value?.startsWith('BrowserPilot ·'))
    if (!node) return null
    const { object } = await send<{ object: { objectId: string } }>('DOM.resolveNode', { backendNodeId: node.backendDOMNodeId })
    try {
      const { result } = await send<{ result: { value: {
        caption: string; cursor: boolean; top: number; working: boolean; passthrough: boolean; motion: string; drifting: boolean
        glow: boolean; highlight: boolean; theme: string
      } } }>('Runtime.callFunctionOn', {
        objectId: object.objectId, returnByValue: true,
        functionDeclaration: `function() {
          const root = this.getRootNode()
          const caption = root.querySelector('.bp-caption')
          const border = root.querySelector('.bp-border')
          const glow = getComputedStyle(border.querySelector('.top'), '::before')
          return {
            caption: caption.classList.contains('visible') ? caption.textContent : '',
            cursor: !!root.querySelector('.dp-cursor.visible'),
            glow: getComputedStyle(border).display !== 'none',
            highlight: !!root.querySelector('.dp-highlight.visible'),
            theme: root.host.dataset.theme,
            top: this.getBoundingClientRect().top,
            working: border.hasAttribute('data-working'),
            passthrough: getComputedStyle(caption).pointerEvents === 'none' && getComputedStyle(border).pointerEvents === 'none',
            motion: glow.transitionDuration,
            drifting: glow.animationName !== 'none' && glow.animationPlayState === 'running'
          }
        }`,
      })
      return result.value
    } finally {
      await send('Runtime.releaseObject', { objectId: object.objectId })
    }
  }
  return { text, click, send, activity }
}

it.skipIf(!chromeAvailable)('keeps the overlay in the viewport without changing page scroll ranges or edge clicks', async () => {
  const harness = new WorkerRestartHarness()
  const server = http.createServer((_, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html><style>
      html { height: 100%; transform: translateZ(0); background: linear-gradient(90deg, white 33%, gray 33% 66%, #151515 66%) }
      body { margin: 0 }
      button { position: fixed; bottom: 0; right: 0; width: 16px; height: 16px; padding: 0 }
    </style><button aria-label="Edge" onclick="document.title='Clicked'"></button>`)
  })
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/'
    await harness.start()
    const { manager, transport } = harness.freshCore()
    await transport.rpc('extension.setConfig', { language: 'en', showGhostCursor: true })
    const tab = await manager.openTab({ url })
    const view = await watchPage(harness.browser, url)
    await view.send('Emulation.setDeviceMetricsOverride', { width: 739, height: 463, deviceScaleFactor: 1, mobile: false })
    await view.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
    await expect.poll(view.text, { timeout: 5000 }).toContain('AI in control')

    // Read the composited edge as the user sees it, including transparency on each background.
    const capture = () => view.send<{ data: string }>('Page.captureScreenshot', { format: 'png' })
    const sampleEdge = async (frame?: { data: string }) => {
      return tab.page.evaluate<number[][][]>(async (png: string) => {
        const image = new Image()
        image.src = 'data:image/png;base64,' + png
        await image.decode()
        const context = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!
        return [1, 3, 5].map(n => {
          context.drawImage(image, Math.floor(image.width * n / 6), 0, 1, 64, 0, 0, 1, 64)
          return [0, 8, 18, 63].map(y => Array.from(context.getImageData(0, y, 1, 1).data.slice(0, 3)))
        })
      }, (frame ?? await capture()).data)
    }
    // A blue wash should fade towards the page without a dark rim or a tinted centre.
    const blue = ([r, , b]: number[]) => b - r
    const idle = await sampleEdge()
    expect((await view.activity())?.drifting).toBe(false)
    expect(idle.map(column => column[3])).toEqual([[255, 255, 255], [128, 128, 128], [21, 21, 21]])
    for (const [edge, near, far] of idle) {
      expect(blue(edge)).toBeGreaterThan(45)
      expect(blue(edge)).toBeGreaterThan(blue(near))
      expect(blue(near)).toBeGreaterThan(blue(far))
      expect(blue(far)).toBeGreaterThan(0)
    }
    await transport.showActivity(tab.tabId, { action: 'wait', waitId: 'glow' })
    await expect.poll(async () => {
      const working = await sampleEdge()
      expect(working.map(column => column[3])).toEqual(idle.map(column => column[3]))
      return working.some((column, i) => blue(column[1]) > blue(idle[i][1]) + 15)
    }, { timeout: 5000 }).toBe(true)
    expect((await view.activity())?.drifting).toBe(true)
    await transport.showActivity(tab.tabId, { action: 'wait', waitId: 'glow', finished: true })
    await expect.poll(view.activity).toMatchObject({ drifting: false })

    // A final measurement alone misses scrollbars which disappear with the click ripple.
    await tab.page.evaluate(`window.sizes = new Set()
      window.sample = () => {
        const root = document.documentElement
        sizes.add([root.clientWidth, root.clientHeight, root.scrollWidth, root.scrollHeight].join(','))
        window.frame = requestAnimationFrame(window.sample)
      }
      window.sample()`)
    await tab.page.click({ x: 736, y: 460 })
    expect(await tab.page.evaluate(`new Promise(resolve => setTimeout(() => {
      cancelAnimationFrame(window.frame)
      resolve([...window.sizes])
    }, 550))`)).toEqual(['739,463,739,463'])
    expect(await tab.page.evaluate('document.title')).toBe('Clicked')

    // Page-wide layout rules must not give the extension's host a scrollable box.
    await tab.page.evaluate(`document.styleSheets[0].insertRule(
      'div { min-height: 100vh !important; min-width: 100vw !important; padding: 4px !important; overflow: auto !important }'
    )`)
    expect(await tab.page.evaluate('[document.documentElement.scrollWidth, document.documentElement.scrollHeight]')).toEqual([739, 463])

    // A transform on the root also makes ordinary fixed descendants scroll with the page.
    await tab.page.evaluate(`document.documentElement.style.height = 'auto'
      document.body.style.height = '1750px'
      window.scrollTo(0, 512)`)
    expect(await tab.page.evaluate('[scrollY, document.documentElement.scrollHeight]')).toEqual([512, 1750])
    const top = (await view.activity())?.top
    expect(top).toBeGreaterThan(350)
    expect(top).toBeLessThan(430)
    await view.click('Pause all')
    await expect.poll(view.text, { timeout: 5000 }).toContain('All paused')
    // BrowserPilot cannot evaluate while paused. Decode both captures after resuming.
    const paused = await capture()
    await view.click('Resume all')
    await expect.poll(view.text, { timeout: 5000 }).toContain('Resumed')
    expect(blue((await sampleEdge(paused))[0][0])).toBeLessThan(-20)
    expect(blue((await sampleEdge())[0][0])).toBeGreaterThan(45)
    expect(await tab.page.evaluate('scrollY')).toBe(512)
  } finally {
    await harness.close()
    server.closeAllConnections()
    server.close()
  }
}, 30_000)

it.skipIf(!chromeAvailable)('confirms global pause and resume, then removes controls only on the tab taken over', async () => {
  const harness = new WorkerRestartHarness()
  const server = http.createServer((_, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end('<!doctype html><title>Control bar test</title><button id="page">Page button</button>')
  })
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
    await harness.start()
    const { manager, transport } = harness.freshCore()
    await transport.rpc('extension.setConfig', { language: 'zh', theme: 'light' })
    const other = await manager.openTab({ url: base + '/other' })
    const tab = await manager.openTab({ url: base + '/control', sessionId: 'takeover' })
    const peer = await watchPage(harness.browser, base + '/other')
    const page = await watchPage(harness.browser, base + '/control')
    const state = () => transport.rpc<ExtensionState>('extension.getState')
    await expect.poll(page.text).toContain('AI 控制中')

    await page.click('全部暂停')
    await expect.poll(page.text).toContain('已全部暂停')
    await expect.poll(peer.text).toContain('全部恢复')
    await page.click('全部恢复', 2) // Second half of a double click must not undo the pause.
    expect((await state()).config.paused).toBe(true)
    await expect(transport.send(other.tabId, 'Runtime.evaluate', { expression: '1' })).rejects.toThrow(/paused/i)
    await page.click('全部恢复')
    await expect.poll(page.text).toContain('已恢复控制')
    await expect.poll(peer.text).toContain('全部暂停')
    expect((await state()).config.paused).toBe(false)

    // A CSS display rule once kept hidden bars interactive after detach and handoff.
    await transport.setControlBanner(tab.tabId, { active: true, mode: 'handoff' })
    await expect.poll(page.text).not.toContain('接管此页')
    await transport.setControlBanner(tab.tabId, { active: true, mode: 'working' })
    const { x, y } = await page.click('接管此页')
    await expect.poll(page.text).toContain('你已接管此页')
    expect((await state()).attachedTabs.map(t => t.tabId)).toEqual([other.tabId])
    await expect.poll(() => tab.session.takeoverSignal.aborted).toBe(true)
    await expect(transport.send(tab.tabId, 'Runtime.evaluate', { expression: '1' })).rejects.toThrow(/user took over/i)
    await transport.setControlBanner(tab.tabId, { active: true, status: 'Clicking #late' })
    await expect.poll(page.text, { timeout: 5000 }).not.toContain('你已接管此页')
    expect(await page.text()).not.toContain('接管此页')
    expect(await page.text()).toContain('Page button')
    const hit = await page.send<{ result: { value: string } }>('Runtime.evaluate', {
      expression: 'document.elementFromPoint(' + x + ',' + y + ')?.id', returnByValue: true,
    })
    expect(hit.result.value).not.toBe('__browserpilot_ui_host')
    expect(await peer.text()).toContain('接管此页')
    expect(await other.page.evaluate('document.title')).toBe('Control bar test')

    // Cleanup may close agent-created tabs, but never a page now owned by the user.
    const cleanup = await manager.endTurn({ sessionId: 'takeover', closeOpenedTabs: true })
    expect(cleanup.closedTabIds).toEqual([])
    const next = await manager.getOrAttachTab(tab.tabId)
    expect(next).not.toBe(tab)
    await expect(tab.session.send('Runtime.evaluate', { expression: '1' })).rejects.toThrow(/user took over/i)
    expect(await next.page.evaluate('document.title')).toBe('Control bar test')
    await expect.poll(page.text).toContain('接管此页')
  } finally {
    await harness.close()
    server.closeAllConnections()
    server.close()
  }
}, 30_000)

it.skipIf(!chromeAvailable)('shows live cues without intercepting the target, leaking field values or adding controls to the agent snapshot', async () => {
  const harness = new WorkerRestartHarness()
  const server = http.createServer((_, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(`<!doctype html><title>Activity</title>
      <button id="next" style="position:fixed;bottom:17px;left:45%;height:36px"
        onclick="document.title='Clicked'">下一页</button><input id="secret" type="password">`)
  })
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/'
    await harness.start()
    const { manager, transport } = harness.freshCore()
    await transport.rpc('extension.setConfig', { language: 'zh', theme: 'light' })
    const tab = await manager.openTab({ url })
    const view = await watchPage(harness.browser, url)
    await view.send('Emulation.setDeviceMetricsOverride', { width: 345, height: 458, deviceScaleFactor: 1, mobile: false })
    await view.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    await expect.poll(view.text).toContain('AI 控制中')
    await tab.page.click('#next')
    expect(await tab.page.evaluate('document.title')).toBe('Clicked')
    await expect.poll(view.activity).toMatchObject({
      caption: '点击「下一页」', top: 16, working: true, passthrough: true, cursor: true, motion: '0s', drifting: false,
    })
    expect(await view.text()).toEqual(expect.arrayContaining(['AI 控制中', '正在点击']))
    const snapshot = await tab.snapshots.capture(tab.session, { showDiffSinceLastCall: false })
    expect(snapshot.text).toContain('下一页')
    expect(snapshot.text).not.toMatch(/正在点击|全部暂停|接管此页/)
    await expect.poll(view.activity, { timeout: 4000 }).toMatchObject({ working: false, caption: '' })
    expect((await view.activity())?.top).toBeGreaterThan(350)

    await transport.rpc('extension.setConfig', { language: 'en', theme: 'dark', showGhostCursor: false })
    await tab.page.fill('#secret', 'fake-password-123')
    await expect.poll(view.activity).toMatchObject({ caption: 'Filling a field', cursor: false, working: true })
    expect(await view.text()).toEqual(expect.arrayContaining(['AI in control', 'Filling a field']))
    const cues = harness.requests.filter(r => r.method === 'extension.highlight')
    expect(cues.length).toBeGreaterThan(0)
    expect(JSON.stringify(cues)).not.toMatch(/fake-password|#secret|#next/)
    await view.click('Pause all')
    await expect.poll(view.activity).toMatchObject({ caption: '', cursor: false, working: false })
    expect(await view.text()).not.toContain('AI in control')
    await view.click('Resume all')
    await view.send('Emulation.setEmulatedMedia', { features: [
      { name: 'prefers-reduced-motion', value: 'no-preference' },
      { name: 'prefers-color-scheme', value: 'light' },
    ] })
    await transport.rpc('extension.setConfig', { theme: 'system', showHighlights: false, showAnimations: false })
    await tab.page.hover('#secret')
    await expect.poll(view.activity).toMatchObject({
      glow: true, highlight: false, caption: 'Hovering', cursor: false, motion: '0s', drifting: false, theme: 'light',
    })
    await view.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] })
    await expect.poll(view.activity).toMatchObject({ theme: 'dark' })
    await transport.rpc('extension.setConfig', {
      showHighlights: true, showEdgeGlow: false, showActionCaptions: false, showGhostCursor: true,
    })
    await tab.page.hover('#secret')
    await expect.poll(view.activity).toMatchObject({ glow: false, highlight: true, caption: '', cursor: true })
    await transport.rpc('extension.setConfig', { showHighlights: false, showGhostCursor: false })
    await tab.page.hover('#secret')
    await expect.poll(view.activity).toMatchObject({ glow: false, highlight: false, caption: '', cursor: false })
    expect(await view.text()).not.toContain('Hovering')
    await view.click('Pause all')
    await expect.poll(view.text).toContain('All paused')
    await view.click('Resume all')
    await expect.poll(view.text).toContain('Resumed')
    await view.click('Take over tab')
    await expect.poll(view.activity).toBeNull()
  } finally {
    await harness.close()
    server.closeAllConnections()
    server.close()
  }
}, 30_000)
