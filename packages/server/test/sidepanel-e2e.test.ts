import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { findTestChrome, spawnTestChrome, stopTestChrome } from '../../../scripts/test-chrome.js'
import { monoContrast } from '../../../scripts/test-contrast.js'
import { BrowserCDP, poll } from '../../extension/test/helpers/browser-cdp.js'
import * as agentRegistry from '../src/agent/index.js'
import { BrowserPilotDaemon, listShortcuts, saveShortcut } from '../src/index.js'

const chrome = findTestChrome(true)

async function attach(browser: BrowserCDP, targetId: string) {
  const { sessionId } = await browser.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true })
  const evaluate = async (expression: string) => {
    const { result, exceptionDetails } = await browser.send<{ result: { value: unknown; description?: string }; exceptionDetails?: unknown }>(
      'Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId,
    )
    if (exceptionDetails) throw new Error(result.description || expression)
    return result.value
  }
  const wait = async (expression: string) =>
    poll(async () => await evaluate(expression) ? true : undefined, expression, 6_000)
  const click = (selector: string) => evaluate('document.querySelector(' + JSON.stringify(selector) + ').click()')
  return { sessionId, evaluate, wait, click }
}

/** Chrome requires a user gesture. Use a click in our own test popup to open the real side panel.
 * Loading sidepanel.html in an ordinary tab would (correctly) be denied daemon access. */
async function openPanel(browser: BrowserCDP, extensionId: string) {
  const root = 'chrome-extension://' + extensionId
  const { targetId } = await browser.send<{ targetId: string }>('Target.createTarget', { url: root + '/popup.html' })
  const popup = await attach(browser, targetId)
  await popup.wait('document.readyState === "complete" && !!chrome.sidePanel')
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

async function switchLanguage(panel: View, returnTo: '#tab-chat' | '#tab-workflows') {
  await panel.click('#tab-security')
  await panel.click('#sec-prefs-heading')
  await panel.wait('document.querySelector("#sp-lang").offsetWidth > 0')
  const previous = await panel.evaluate('document.documentElement.lang')
  await panel.click('#sp-lang')
  await panel.wait(`document.documentElement.lang !== ${JSON.stringify(previous)}`)
  await panel.click('#sec-prefs-heading')
  await panel.click(returnTo)
}

async function withPanel(check: (context: {
  browser: BrowserCDP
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
      <div id="gate" hidden>Ready</div><span id="total">4</span>`)
  })
  let proc: ReturnType<typeof spawnTestChrome> | undefined
  let cdp: BrowserCDP | undefined
  try {
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve))
    const url = 'http://127.0.0.1:' + (site.address() as { port: number }).port + '/orders?section=private-query'
    const { host, port, token } = await daemon.start({ port: 0, persistRuntime: false })
    const extension = path.join(root, 'unpacked')
    const profile = path.join(root, 'profile')
    execFileSync(process.execPath, [path.resolve(import.meta.dirname, '../../extension/build.mjs')], {
      env: {
        ...process.env, BROWSERPILOT_OUT_DIR: extension,
        BROWSERPILOT_DAEMON_URL: 'ws://' + host + ':' + port + '/extension', BROWSERPILOT_AUTH_TOKEN: token,
      },
    })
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
    const extensionId = await poll(async () =>
      daemon.createToolContext().listClients().find((client) => client.transport === 'extension-ws')?.extensionId, 'connected extension')
    const target = await poll(async () => (await browser.targets()).find((t) => t.url === url), 'orders page')
    const page = await attach(browser, target.targetId)
    const panel = await openPanel(browser, extensionId)
    await panel.wait('document.querySelector("#sp-status.on")')
    await check({
      browser, url, page, panel,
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

it.skipIf(!chrome)('keeps primary actions and checked switches legible in both monochrome themes', async () => {
  await withPanel(async ({ browser, panel }) => {
    const url = await panel.evaluate('chrome.runtime.getURL("popup.html")') as string
    const { targetId } = await browser.send<{ targetId: string }>('Target.createTarget', { url })
    const popup = await attach(browser, targetId)
    await popup.wait('document.querySelector("#status-dot.on")')
    await panel.click('#tab-security')
    await panel.click('#sec-prefs-heading')
    for (const view of [panel, popup]) {
      await browser.send('Emulation.setEmulatedMedia', {
        features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
      }, view.sessionId)
    }

    const initial = await panel.evaluate('document.documentElement.dataset.theme')
    for (const theme of [initial, initial === 'dark' ? 'light' : 'dark']) {
      if (theme !== initial) await panel.click('#sp-theme')
      for (const [view, selector] of [[panel, '.seg-btn.active-pill'], [popup, '#btn-sidepanel']] as const) {
        await view.wait(`document.documentElement.dataset.theme === "${theme}"`)
        const palette = await view.evaluate(`(() => {
          const primary = getComputedStyle(document.querySelector("${selector}"))
          const slider = document.querySelector(".switch-input:checked + .switch-slider")
          const body = getComputedStyle(document.body)
          return {
            text: [body.color, body.backgroundColor],
            action: [primary.color, primary.backgroundColor],
            toggle: [getComputedStyle(slider, "::before").backgroundColor, getComputedStyle(slider).backgroundColor],
          }
        })()`) as Record<'text' | 'action' | 'toggle', [string, string]>
        expect(monoContrast(...palette.text)).toBeGreaterThanOrEqual(4.5)
        expect(monoContrast(...palette.action)).toBeGreaterThanOrEqual(4.5)
        expect(monoContrast(...palette.toggle)).toBeGreaterThanOrEqual(3)
      }
    }
  })
}, 25_000)

it.skipIf(!chrome)('runs a real MV3 side panel flow through takeover, failed check, and confirmed replay', async () => {
  await withPanel(async ({ browser, url, page, panel }) => {
    await saveShortcut({ name: 'orders', steps: [
      { action: 'click', target: '#apply' },
      { action: 'wait', selector: '#gate', timeoutMs: 10_000 },
      { action: 'assert_text', target: '#total', value: '3', timeoutMs: 300 },
    ] })
    const pageText = async () => {
      const { nodes } = await browser.send<{ nodes: Array<{ name?: { value?: string } }> }>(
        'Accessibility.getFullAXTree', {}, page.sessionId,
      )
      return nodes.map((node) => node.name?.value).filter(Boolean).join(' ')
    }
    await panel.click('#tab-workflows')
    await panel.wait('document.querySelector(".wf-run-sc:enabled")')
    expect(await panel.evaluate('document.querySelector("#wf-shortcuts-list").innerText')).not.toContain('private-query')
    await panel.click('.wf-run-sc')
    await panel.wait('document.querySelector(".flow-meter")?.innerText.includes("1 / 3")')
    await expect.poll(pageText, { timeout: 1500 }).toMatch(/快捷流 2\/3|Flow 2\/3/)
    await panel.click('.flow-pause')
    await panel.wait('document.querySelector(".flow-task.is-pausing")')
    await page.evaluate('document.querySelector("#gate").hidden = false')
    await panel.wait('document.querySelector(".flow-task.is-paused")')
    const other = await browser.send<{ targetId: string }>('Target.createTarget', { url: url + '-other' })
    const second = await attach(browser, other.targetId)
    await panel.wait('document.querySelector(".flow-focus")')
    await panel.click('.flow-focus')
    await panel.wait('!document.querySelector(".flow-focus")')
    await panel.click('#tab-chat')
    await panel.click('#wf-run-strip button')
    await panel.click('.flow-resume')
    await panel.wait('document.querySelector(".flow-task.is-failed")')
    await expect.poll(pageText).toMatch(/已连接|Connected/)
    expect(await pageText()).not.toMatch(/正在点击|Clicking|快捷流 3\/3|Flow 3\/3/)
    expect(await panel.evaluate('document.querySelector(".flow-step.is-failed code").textContent')).toBe('#total')
    expect(await panel.evaluate('Array.from(document.querySelectorAll(".flow-comparison dd"), el => el.textContent)')).toEqual(['3', '4'])
    await page.evaluate('document.querySelector("#total").textContent = "3"')
    const clicks = 'document.querySelector("#apply").textContent'
    await panel.click('.flow-recheck')
    await panel.wait('document.querySelector(".flow-task.is-done")')
    expect(await page.evaluate(clicks)).toBe('1')
    expect(await panel.evaluate('document.querySelector(".flow-task").innerText')).toMatch(/仅复查第 3 步|Rechecked step 3/)
    await panel.click('#tab-activity')
    expect(await panel.evaluate('document.querySelector(".flow-history").open')).toBe(false)
    await panel.click('.flow-history summary')
    await panel.wait('document.querySelector(".flow-history-row.is-failed").offsetWidth > 0')
    await panel.click('.flow-history-row.is-failed')
    await panel.click('.flow-retry')
    expect(await page.evaluate(clicks)).toBe('1')
    await panel.click('.flow-confirm-run')
    await panel.wait('document.querySelector(".flow-task.is-done")')
    expect(await page.evaluate(clicks)).toBe('2')
    expect(await second.evaluate(clicks)).toBe('0')
    await panel.click('#tab-activity')
    expect(await panel.evaluate('document.querySelectorAll(".flow-history-row").length')).toBe(3)
    await panel.click('#sp-more')
    await panel.wait('document.querySelector("#sp-detach-all:enabled")?.offsetWidth')
    await panel.click('#sp-detach-all')
    await panel.wait('document.querySelector("#detach-dialog")?.open')
    await panel.click('#detach-cancel')
    await panel.wait('!document.querySelector("#detach-dialog").open')
    expect(await panel.evaluate('Number(document.querySelector("#sp-tabs-count").textContent)')).toBeGreaterThan(0)
    const feed = await panel.evaluate('document.querySelector("#sp-feed").innerText')
    expect(feed).not.toContain('extension.logActivity')
    expect(feed).toMatch(/核对文字|Check text/)
    expect(await panel.evaluate('document.querySelector("#sp-tabs").innerText')).not.toContain('private-query')
    await panel.click('#tab-workflows')
    await panel.click('.flow-back')
    await panel.wait('document.querySelector(".wf-run-sc:enabled")')
    await panel.click('.flow-entry summary')
    await panel.click('.flow-run-one')
    await panel.wait('document.querySelector(".flow-task.is-paused .flow-meter")?.innerText.includes("1 / 3")')
    expect(await page.evaluate(clicks)).toBe('3')
    await panel.click('.flow-next')
    await panel.wait('document.querySelector(".flow-task.is-paused .flow-meter")?.innerText.includes("2 / 3")')
    await panel.click('.flow-stop')
    await panel.wait('document.querySelector(".flow-task.is-stopped")')
    expect(await page.evaluate(clicks)).toBe('3')
  })
}, 35_000)

it.skipIf(!chrome)('runs and repairs the built-in example from a clean side panel without saving a shortcut', async () => {
  await withPanel(async ({ browser, page, panel }) => {
    await panel.wait('document.querySelector(".chat-open-demo:enabled")')
    if (!await panel.evaluate('document.querySelector(".chat-open-demo").textContent.includes("运行")')) {
      await switchLanguage(panel, '#tab-chat')
      await panel.wait('document.querySelector(".chat-open-demo").textContent.includes("运行")')
    }
    await panel.click('.chat-open-demo')
    await panel.wait('document.querySelector(".flow-task.is-done .flow-meter")?.innerText.includes("3 / 3")')
    const target = await poll(async () => (await browser.targets()).find((t) => t.url.includes('/orders/')), 'local orders demo')
    const demo = await attach(browser, target.targetId)
    expect(await demo.evaluate('document.querySelector("#list-count").textContent')).toBe('列表共 3 笔')
    expect(await demo.evaluate('document.querySelectorAll("tbody tr:not([hidden])").length')).toBe(3)
    expect(await panel.evaluate('document.querySelector(".flow-task").innerText')).toContain('模拟角标出错')
    expect(await panel.evaluate('document.body.innerText')).not.toContain(new URL(target.url).pathname)
    await demo.click('#simulate')
    await panel.click('.flow-retry')
    await panel.click('.flow-confirm-run')
    await panel.wait('document.querySelector(".flow-task.is-failed .flow-comparison")')
    expect(await panel.evaluate('Array.from(document.querySelectorAll(".flow-comparison mark"), m => m.textContent)')).toEqual(['3', '4'])
    expect(await panel.evaluate('document.querySelector(".flow-task").innerText')).toContain('修正角标')
    await switchLanguage(panel, '#tab-workflows')
    await panel.wait('document.querySelector(".flow-task .flow-practice")?.innerText.includes("Click")')
    expect(await panel.evaluate('document.querySelector(".flow-practice").innerText')).toContain('修正角标')
    await switchLanguage(panel, '#tab-workflows')
    await panel.wait('document.querySelector(".flow-recheck")?.innerText.includes("仅复查")')
    await demo.click('#simulate')
    await demo.click('#all')
    await panel.click('.flow-recheck')
    await panel.wait('document.querySelector(".flow-task.is-done .flow-meter")?.innerText.includes("1 / 1")')
    expect(await demo.evaluate('document.querySelector("#list-count").textContent')).toBe('列表共 5 笔')
    expect(await page.evaluate('document.querySelector("#apply").textContent')).toBe('0')
    expect(await listShortcuts()).toEqual([])
    await panel.click('#tab-activity')
    await panel.click('#tabs-heading')
    const activity = await panel.evaluate('document.getElementById("sp-main").innerText')
    const marker = target.url.split('/orders/')[1]
    expect(activity).not.toContain(marker)
    expect(activity).toContain('/orders/…')
    const details = await panel.evaluate('chrome.runtime.sendMessage({ type: "browserpilot:get-state" }).then(s => s.recentActivity.map(e => e.detail))')
    expect(JSON.stringify(details)).not.toContain(marker)
    expect(activity).not.toContain('待处理 4 笔')
    expect(activity).not.toMatch(/bridge\.ready|open_tab|tabs\.create|tab\.attach|AI 实时操作/)
    expect(activity).toContain('打开标签页')
    await panel.click('#tab-workflows')
    await panel.click('.flow-return')
    await page.wait('document.visibilityState === "visible"')
    await panel.wait('document.querySelector(".flow-focus") && !document.querySelector(".flow-return")')
    expect(await page.evaluate('document.querySelector("#apply").textContent')).toBe('0')
    await panel.click('#tab-chat')
    expect(await panel.evaluate('!!document.querySelector(".chat-open-demo")')).toBe(false)
    await panel.click('#tab-workflows')
    await panel.click('.flow-back')
    await panel.wait('document.querySelector(".wf-open-demo:enabled") && document.querySelector(".wf-go-record")')
    await panel.click('.wf-open-demo')
    await panel.wait('document.querySelector(".flow-task.is-done .flow-meter")?.innerText.includes("3 / 3")')
    expect((await browser.targets()).filter((t) => t.url.includes('/orders/'))).toHaveLength(1)
    await browser.send('Target.closeTarget', { targetId: target.targetId })
    await expect.poll(async () => {
      try { return (await fetch(target.url, { signal: AbortSignal.timeout(600) })).ok } catch { return false }
    }).toBe(false)
    await panel.click('.flow-back')
    await switchLanguage(panel, '#tab-workflows')
    await panel.wait('document.querySelector(".wf-open-demo:enabled")?.textContent.includes("Run local demo")')
    await panel.click('.wf-open-demo')
    await panel.wait('document.querySelector(".flow-task.is-done")?.innerText.includes("Verify pending orders")')
    expect(await listShortcuts()).toEqual([])
  })
}, 35_000)

it.skipIf(!chrome)('recovers a draft after a daemon restart and runs a demo without agents from a restricted starting tab', async () => {
  const agents = vi.spyOn(agentRegistry, 'listDetectedAgents').mockResolvedValue([])
  try {
    await withPanel(async ({ browser, panel, disconnect, reconnect }) => {
      await panel.wait('document.querySelector(".welcome-agents")')
      await panel.click('[data-for-select="chat-agent"]')
      await panel.wait('document.querySelector("[data-menu-for=chat-agent]")?.offsetWidth')
      expect(await panel.evaluate(`(() => {
        const menu = document.querySelector('[data-menu-for="chat-agent"]').getBoundingClientRect()
        const trigger = document.querySelector('[data-for-select="chat-agent"]').getBoundingClientRect()
        return menu.top >= 0 && menu.bottom <= trigger.top && menu.right <= innerWidth
      })()`)).toBe(true)
      await panel.click('[data-for-select="chat-agent"]')
      await panel.click('#sp-pause')
      await panel.wait('document.querySelector(".chat-open-demo:disabled")')
      await panel.click('#sp-pause')
      await panel.wait('document.querySelector(".chat-open-demo:enabled")')
      await panel.click('.welcome-agents')
      await panel.wait('document.querySelector("#sec-agents-drawer[open] #wf-agent-id")?.offsetWidth')
      await panel.wait('document.querySelector("#sec-host").textContent === "127.0.0.1"')
      expect(await panel.evaluate('document.querySelector("#sec-block-current").disabled')).toBe(false)
      await panel.click('#sec-blocked-heading')
      await panel.wait('document.querySelector("#sec-blocked-input").offsetWidth > 0')
      await panel.evaluate('document.getElementById("sec-blocked-input").value = "127.0.0.1"')
      await panel.click('#sec-blocked-add')
      await panel.wait('document.querySelector("#sec-blocked-chips [data-remove]")')
      expect(await panel.evaluate('document.querySelector("#sec-block-current").disabled')).toBe(true)
      await panel.click('#tab-chat')
      await panel.click('.chat-open-demo')
      await panel.wait('document.querySelector(".chat-welcome .welcome-error")?.innerText.includes("127.0.0.1")')
      expect((await browser.targets()).some((t) => t.url.includes('/orders/'))).toBe(false)
      await panel.click('#tab-security')
      await panel.click('#sec-blocked-chips [data-remove]')
      await panel.wait('!document.querySelector("#sec-blocked-chips [data-remove]")')
      await panel.wait('!document.querySelector("#sec-block-current").disabled')
      await panel.click('#tab-chat')
      await panel.click('.welcome-record')
      await panel.wait('document.getElementById("rec-toggle").offsetWidth')
      await panel.click('#tab-chat')
      await panel.evaluate('document.querySelector("#chat-input").value = "keep my draft"')
      await disconnect()
      await panel.wait('document.querySelector(".welcome-reconnect") && document.querySelector("#chat-send:disabled")')
      expect(await panel.evaluate('document.querySelector("#chat-input").offsetHeight')).toBe(0)
      expect(await panel.evaluate('document.querySelector("#start-daemon").textContent')).toBe('npm i -g browserpilot-cdp && browserpilot setup')
      await reconnect()
      if (await panel.evaluate('!!document.querySelector(".welcome-reconnect")')) await panel.click('.welcome-reconnect')
      await panel.wait('document.querySelector("#sp-status.on") && document.querySelector(".chat-open-demo:enabled")')
      await panel.wait('document.querySelector("#chat-input").offsetHeight > 0')
      expect(await panel.evaluate('document.querySelector("#chat-input").value')).toBe('keep my draft')
      const { targetId } = await browser.send<{ targetId: string }>('Target.createTarget', { url: 'chrome://version/' })
      const restricted = await attach(browser, targetId)
      await restricted.wait('document.readyState === "complete" && document.visibilityState === "visible"')
      await panel.wait('chrome.runtime.sendMessage({type:"browserpilot:get-active-tab-context"}).then(tab => !tab)')
      await panel.click('#tab-security')
      await panel.wait('document.querySelector("#sec-block-current").disabled && !document.querySelector("#sec-access").textContent')
      await panel.click('#tab-chat')
      await panel.click('.chat-open-demo')
      await panel.wait('document.querySelector(".flow-task.is-done")')
      expect(await panel.evaluate('!!document.querySelector(".flow-return")')).toBe(false)
      expect(await restricted.evaluate('location.href')).toBe('chrome://version/')
      await panel.click('#tab-chat')
      expect(await panel.evaluate('document.querySelector("#chat-input").value')).toBe('keep my draft')
      expect(await panel.evaluate('!!document.querySelector(".welcome-record")')).toBe(true)
    })
  } finally {
    agents.mockRestore()
  }
}, 35_000)
