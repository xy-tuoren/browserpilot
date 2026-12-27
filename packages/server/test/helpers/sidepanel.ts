import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, vi } from 'vitest'
import { findTestChrome, spawnTestChrome, stopTestChrome } from '../../../../scripts/test-chrome.js'
import { BrowserCDP, poll } from '../../../extension/test/helpers/browser-cdp.js'
import { BROWSERPILOT_VERSION, BrowserPilotDaemon, computeChromeExtensionId } from '../../src/index.js'

export const chrome = findTestChrome(true)

// Compile once per file. Each case gets a fresh Chrome profile, service and
// pairing. Credentials are written to that profile only, never to the bundle.
let extension: string | undefined
beforeAll(async () => {
  if (!chrome) return
  extension = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'bp-panel-build-')))
  execFileSync(process.execPath, [path.resolve(import.meta.dirname, '../../../extension/build.mjs')], {
    env: { ...process.env, BROWSERPILOT_OUT_DIR: extension, BROWSERPILOT_DAEMON_URL: '', BROWSERPILOT_AUTH_TOKEN: '' },
  })
}, 30_000)
afterAll(async () => {
  if (extension) await fs.rm(extension, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

export async function attach(browser: BrowserCDP, targetId: string) {
  const { sessionId } = await browser.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true })
  const evaluate = async (expression: string) => {
    const { result, exceptionDetails } = await browser.send<{ result: { value: unknown; description?: string }; exceptionDetails?: unknown }>(
      'Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId,
    )
    if (exceptionDetails) throw new Error(result.description || expression)
    return result.value
  }
  const wait = async (expression: string, timeoutMs = 6_000) =>
    poll(async () => {
      try {
        return await evaluate(expression) ? true : undefined
      } catch (error) {
        // A just-opened or reloaded view may exist before its JS context.
        // Retry only the readiness check, never a click or other action.
        if (!/Cannot find default execution context|Execution context was destroyed/.test(String(error))) throw error
      }
    }, expression, timeoutMs)
  const click = (selector: string) => evaluate('document.querySelector(' + JSON.stringify(selector) + ').click()')
  const fill = (selector: string, value: string) => evaluate(`(() => {
    const field = document.querySelector(${JSON.stringify(selector)})
    field.value = ${JSON.stringify(value)}
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  return { sessionId, evaluate, wait, click, fill }
}

/** Chrome requires a user gesture. Use a click in our own test popup to open the real side panel.
 * Loading sidepanel.html in an ordinary tab would (correctly) be denied daemon access. */
async function openPanel(browser: BrowserCDP, extensionId: string, pairing: { daemonUrl: string; authToken: string }) {
  const root = 'chrome-extension://' + extensionId
  const { targetId } = await browser.send<{ targetId: string }>('Target.createTarget', { url: root + '/popup.html' })
  const popup = await attach(browser, targetId)
  // An idle MV3 worker need not appear in Target.getTargets. The popup's read
  // wakes it and verifies the running build before sending pairing credentials.
  await popup.wait(`location.href === "${root}/popup.html" && document.readyState === "complete" &&
    chrome.runtime?.id === "${extensionId}" && !!chrome.sidePanel &&
    chrome.runtime.sendMessage({ type: 'browserpilot:get-state' }).then(
      state => state?.extensionId === "${extensionId}" && state.version === "${BROWSERPILOT_VERSION}",
      () => false
    )`, 15_000)
  const paired = await popup.evaluate(`chrome.runtime.sendMessage({
    type: 'browserpilot:update-config', patch: ${JSON.stringify(pairing)}
  }).then(r => r.ok)`)
  if (!paired) throw new Error('Unable to pair the isolated test extension')
  const windowId = await popup.evaluate('chrome.windows.getCurrent().then(w => w.id)')
  await popup.evaluate(`document.addEventListener('click', (event) => {
    event.preventDefault()
    event.stopImmediatePropagation()
    chrome.sidePanel.open({ windowId: ${windowId} }).then(() => window.panelOpened = true)
  }, { capture: true, once: true })`)
  for (const type of ['mousePressed', 'mouseReleased']) {
    await browser.send('Input.dispatchMouseEvent', { type, x: 11, y: 11, button: 'left', clickCount: 1 }, popup.sessionId)
  }
  await popup.wait('window.panelOpened')
  await browser.send('Target.closeTarget', { targetId })
  const panel = await poll(async () => (await browser.targets()).find((t) => t.url === root + '/sidepanel.html'), 'side panel')
  return attach(browser, panel.targetId)
}

type View = Awaited<ReturnType<typeof attach>>

/** Set both the page controls and the side panel locale before testing localized text. */
export async function setPanelLanguage(panel: View, language: 'zh' | 'en') {
  const saved = await panel.evaluate(`chrome.runtime.sendMessage({
    type: "browserpilot:update-config", patch: { language: ${JSON.stringify(language)} }
  }).then(r => r.ok)`)
  if (!saved) throw new Error('Test profile did not accept the language change')
  await panel.wait(`document.documentElement.lang === "${language === 'zh' ? 'zh-CN' : 'en'}"`)
}

// Exercise the visible buttons inside the closed shadow root with real mouse input.
export async function clickCardButton(browser: BrowserCDP, page: View, name: string) {
  const id = await poll(async () => {
    const { nodes } = await browser.send<{ nodes: Array<{ name?: { value?: string }; role?: { value?: string }; backendDOMNodeId?: number }> }>(
      'Accessibility.getFullAXTree', {}, page.sessionId,
    )
    const matching = nodes.filter(node => node.name?.value === name && node.backendDOMNodeId)
    return (matching.find(node => /button|radio|DisclosureTriangle/i.test(node.role?.value ?? '')) ?? matching[0])?.backendDOMNodeId
  }, name, 5000)
  const { model: { border } } = await browser.send<{ model: { border: number[] } }>(
    'DOM.getBoxModel', { backendNodeId: id }, page.sessionId,
  )
  const x = (border[0] + border[4]) / 2
  const y = (border[1] + border[5]) / 2
  for (const event of ['mousePressed', 'mouseReleased']) {
    await browser.send('Input.dispatchMouseEvent', { type: event, x, y, button: 'left', clickCount: 1 }, page.sessionId)
  }
}

export async function switchLanguage(panel: View, returnTo: '#tab-chat' | '#tab-workflows' | '#tab-activity') {
  await panel.click('#tab-security')
  const previous = await panel.evaluate('document.documentElement.lang')
  await panel.click('#sp-lang')
  await panel.wait('document.querySelector("#lang-en").offsetWidth > 0')
  await panel.click(previous === 'en' ? '#lang-zh' : '#lang-en')
  await panel.wait(`document.documentElement.lang !== ${JSON.stringify(previous)}`)
  await panel.click('#sp-lang')
  await panel.click(returnTo)
}

export async function withPanel(check: (context: {
  browser: BrowserCDP
  daemon: BrowserPilotDaemon
  url: string
  page: View
  panel: View
  disconnect: () => Promise<void>
  reconnect: () => Promise<unknown>
}) => Promise<void>) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'bp-panel-')))
  vi.stubEnv('BROWSERPILOT_HOME', path.join(root, 'config'))
  vi.stubEnv('BROWSERPILOT_APPROVAL_MODE', 'off')
  const daemon = new BrowserPilotDaemon()
  const site = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.end(`<title>Orders</title><button id="apply" onclick="this.textContent=Number(this.textContent)+1">0</button>
      <div id="gate" hidden>Ready</div><span id="total">4</span><input id="notes" aria-label="Notes">`)
  })
  let proc: ReturnType<typeof spawnTestChrome> | undefined
  let cdp: BrowserCDP | undefined
  try {
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve))
    const url = 'http://127.0.0.1:' + (site.address() as { port: number }).port + '/orders?section=private-query'
    const { host, port, token } = await daemon.start({ port: 0, persistRuntime: false })
    if (!extension) throw new Error('Missing test extension')
    const profile = path.join(root, 'profile')
    proc = spawnTestChrome(chrome, [
      '--disable-gpu', '--remote-debugging-port=0', '--window-size=1280,870',
      ...(process.env.CI ? ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] : []),
      '--disable-extensions-except=' + extension, '--load-extension=' + extension, '--user-data-dir=' + profile, url,
    ], { stdio: 'ignore' })
    const debugPort = await poll(async () => {
      const text = await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')
      return Number(text.split('\n')[0]) || undefined
    }, 'Chrome test profile')
    const browser = cdp = await BrowserCDP.connect(debugPort)
    const extensionId = computeChromeExtensionId(extension)
    const target = await poll(async () => (await browser.targets()).find((t) => t.url === url), 'orders page')
    const page = await attach(browser, target.targetId)
    const panel = await openPanel(browser, extensionId, { daemonUrl: `ws://${host}:${port}/extension`, authToken: token })
    await poll(async () => daemon.createToolContext().listClients()
      .find(c => c.transport === 'extension-ws' && c.extensionId === extensionId), 'connected extension')
    await panel.wait('document.querySelector("#sp-status.on")')
    await check({
      browser, daemon, url, page, panel,
      disconnect: () => daemon.stop(),
      reconnect: () => daemon.start({ host, port, token, persistRuntime: false }),
    })
  } finally {
    cdp?.close()
    await stopTestChrome(proc)
    await daemon.stop()
    site.closeAllConnections()
    await new Promise<void>((resolve) => site.close(() => resolve()))
    vi.unstubAllEnvs()
    await fs.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 })
  }
}
