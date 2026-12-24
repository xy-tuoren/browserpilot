import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { findTestChrome, spawnTestChrome, stopTestChrome } from '../../../scripts/test-chrome.js'
import { monoContrast } from '../../../scripts/test-contrast.js'
import { BrowserCDP, poll } from '../../extension/test/helpers/browser-cdp.js'
import * as agentRegistry from '../src/agent/index.js'
import { writeDaemonRuntimeInfo } from '../src/config.js'
import { BrowserPilotDaemon, DaemonClient, executeTool, listShortcuts, saveShortcut } from '../src/index.js'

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

// Exercise the visible buttons inside the closed shadow root with real mouse input.
async function clickCardButton(browser: BrowserCDP, page: View, name: string) {
  const id = await poll(async () => {
    const { nodes } = await browser.send<{ nodes: Array<{ name?: { value?: string }; backendDOMNodeId?: number }> }>(
      'Accessibility.getFullAXTree', {}, page.sessionId,
    )
    return nodes.find(node => node.name?.value === name)?.backendDOMNodeId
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

async function switchLanguage(panel: View, returnTo: '#tab-chat' | '#tab-workflows' | '#tab-activity') {
  await panel.click('#tab-security')
  const previous = await panel.evaluate('document.documentElement.lang')
  await panel.click('#sp-lang')
  await panel.wait('document.querySelector("#lang-en").offsetWidth > 0')
  await panel.click(previous === 'en' ? '#lang-zh' : '#lang-en')
  await panel.wait(`document.documentElement.lang !== ${JSON.stringify(previous)}`)
  await panel.click('#sp-lang')
  await panel.click(returnTo)
}

async function withPanel(check: (context: {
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

it.skipIf(!chrome)('uses the settings approval mode for real page input, including trust and revocation', async () => {
  await withPanel(async ({ browser, daemon, page, panel }) => {
    vi.stubEnv('BROWSERPILOT_APPROVAL_MODE', '')
    await panel.click('#tab-security')
    await panel.wait('document.querySelector("#sec-site-enabled:checked")')
    if (await panel.evaluate('document.documentElement.lang !== "en"')) {
      await panel.click('#sp-lang')
      await panel.click('#lang-en')
      await panel.wait('document.documentElement.lang === "en"')
    }
    await panel.click('#sec-approval-heading')
    await panel.click('#appr-strict')
    await panel.wait('document.querySelector("#sec-policy").innerText.includes("Strict")')
    const tabId = await panel.evaluate('chrome.tabs.query({active:true, lastFocusedWindow:true}).then(([tab]) => tab.id)')
    const ctx = daemon.createToolContext()
    const type = (text: string) => executeTool(ctx, 'browser_type', { target: '#notes', text, tabId })
    const value = () => page.evaluate('document.getElementById("notes").value')
    const clickCard = (name: string) => clickCardButton(browser, page, name)
    const denied = type('secret')
    await page.wait('document.getElementById("__browserpilot_approval_host")')
    expect(await value()).toBe('')
    await clickCard('Deny')
    expect((await denied).isError).toBe(true)
    expect(await value()).toBe('')

    const trusted = type('A')
    await clickCard('Long-term access')
    await clickCard('Trust This Site and Allow')
    expect((await trusted).isError).toBeFalsy()
    await panel.wait('document.querySelector("#sec-policy").innerText.includes("Trusted site")')
    expect((await type('B')).isError).toBeFalsy()
    expect(await value()).toBe('AB')
    await panel.click('#sec-policy-edit')
    await panel.wait('document.querySelector("#sec-rules[open] #sec-trusted-chips button")?.offsetWidth')
    await panel.click('#sec-trusted-chips button')
    await panel.wait('document.querySelector("#sec-policy").innerText.includes("Strict")')
    const once = type('C')
    await clickCard('Allow Once')
    expect((await once).isError).toBeFalsy()
    expect(await value()).toBe('ABC')

    // The approval card must preserve the field and caret when no target is supplied.
    await page.evaluate('document.getElementById("notes").setSelectionRange(1, 2)')
    const replace = executeTool(ctx, 'browser_type', { text: 'X', tabId })
    await clickCard('Allow Once')
    expect((await replace).isError).toBeFalsy()
    expect(await value()).toBe('AXC')
    await page.evaluate('document.addEventListener("keydown", e => window.keyTarget = e.target.id, { once: true })')
    const backspace = executeTool(ctx, 'browser_press_key', { key: 'Backspace', tabId })
    await clickCard('Allow Once')
    expect((await backspace).isError).toBeFalsy()
    expect(await page.evaluate('window.keyTarget')).toBe('notes')
    expect(await value()).toBe('AC')
  })
}, 30_000)

it.skipIf(!chrome)('changes access for the active site only and explains conflicting rules', async () => {
  await withPanel(async ({ browser, panel }) => {
    await panel.click('#tab-security')
    await panel.wait('document.querySelector("#sec-site-enabled:enabled:checked")')
    const rules = () => panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:get-state"}).then(s=>s.config.domainRules)')
    const toggle = () => panel.click('#sec-site-enabled')
    const add = async (list: 'blocked' | 'allowed', domain: string) => {
      await panel.click('#sec-' + list + '-heading')
      await panel.wait('document.querySelector("#sec-' + list + '-input").offsetWidth')
      await panel.evaluate('document.querySelector("#sec-' + list + '-input").value=' + JSON.stringify(domain))
      await panel.click('#sec-' + list + '-add')
      await panel.wait('document.querySelector("#sec-' + list + '-chips button")')
    }
    await toggle()
    await panel.wait('document.querySelector("#sec-site-enabled:enabled:not(:checked)")')
    expect(await rules()).toMatchObject({ blockedDomains: ['127.0.0.1'], allowedDomains: [] })
    await toggle()
    await panel.wait('document.querySelector("#sec-site-enabled:enabled:checked")')
    expect(await rules()).toMatchObject({ blockedDomains: [], allowedDomains: [] })
    await panel.click('#sec-site-access-heading')
    await add('allowed', 'https://Docs.example.com/page?private-query')
    await panel.wait('document.querySelector("#sec-site-enabled:enabled:not(:checked)")')
    expect(await rules()).toMatchObject({ allowedDomains: ['docs.example.com'] })
    await toggle()
    await panel.wait('document.querySelector("#sec-site-enabled:enabled:checked")')
    expect(await rules()).toMatchObject({ allowedDomains: ['docs.example.com', '127.0.0.1'] })
    expect(await panel.evaluate('document.querySelector("#sec-rules-count").innerText')).toContain('2')
    await add('blocked', '*.127.0.0.1')
    await panel.wait('document.querySelector("#sec-site-enabled:disabled:not(:checked)")')
    expect(await panel.evaluate('document.querySelector("#sec-policy").innerText')).toContain('*.127.0.0.1')
    await panel.click('#sec-rules summary')
    await panel.click('#sec-policy-edit')
    await panel.wait('document.querySelector("#sec-rules[open]")')
    expect(await panel.evaluate('document.activeElement.id')).toBe('sec-blocked-heading')
    for (const type of ['keyDown', 'keyUp']) {
      await browser.send('Input.dispatchKeyEvent', { type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 }, panel.sessionId)
    }
    expect(await panel.evaluate('document.activeElement?.id')).toBe('sec-blocked-input')
    await panel.click('#sec-blocked-chips button')
    await panel.wait('document.querySelector("#sec-site-enabled:enabled:checked")')
    const stale = await panel.evaluate(`chrome.runtime.sendMessage({
      type:'browserpilot:set-site-access', hostname:'wrong.example', tabId:-1, enabled:false
    })`)
    expect(stale).toMatchObject({ ok: false, changed: true })
    expect(await rules()).toMatchObject({ blockedDomains: [], allowedDomains: ['docs.example.com', '127.0.0.1'] })
  })
}, 25_000)

it.skipIf(!chrome)('keeps independent cues, system appearance and permission settings across panel reloads', async () => {
  await withPanel(async ({ browser, panel }) => {
    const media = (value: string) => browser.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-color-scheme', value }],
    }, panel.sessionId)
    const stored = (key: string, value: unknown) => panel.wait(
      'chrome.storage.local.get("browserpilot_config_v1").then(s => s.browserpilot_config_v1?.' +
      key + ' === ' + JSON.stringify(value) + ')',
    )
    await panel.click('#tab-security')
    await panel.wait('document.querySelector("#sec-site-enabled:enabled:checked")')
    expect(await panel.evaluate('Array.from(document.querySelectorAll("#security-section > .setting"), s => s.id)')).toEqual([
      'sec-approval', 'sec-rules', 'sec-theme', 'sec-cues', 'sec-language', 'sec-agents-drawer', 'sec-advanced',
    ])
    expect(await panel.evaluate('document.querySelector("#appr-high").ariaPressed')).toBe('true')
    await panel.click('#sec-theme summary')
    await panel.click('#theme-system')
    await stored('theme', 'system')
    for (const theme of ['light', 'dark']) {
      await media(theme)
      await panel.wait('document.documentElement.dataset.theme === "' + theme + '"')
    }
    await panel.click('#sec-cues summary')
    for (const [id, key] of [
      ['glow', 'showEdgeGlow'], ['cursor', 'showGhostCursor'], ['highlights', 'showHighlights'],
      ['captions', 'showActionCaptions'], ['animations', 'showAnimations'],
    ]) {
      await panel.click('#sp-row-' + id)
      await stored(key, false)
    }
    await panel.click('#sec-advanced > summary')
    await panel.wait('document.querySelector("#sp-row-auto-attach").offsetWidth && document.querySelector("#sp-row-auto-release").offsetWidth && document.querySelector("#sp-row-groups").offsetWidth')
    await panel.click('#sp-row-auto-attach')
    await stored('autoAttach', false)
    await panel.click('#sp-row-auto-release')
    await stored('autoRelease', false)
    await panel.click('#sp-row-groups')
    await stored('groupTabs', false)
    await panel.click('#sec-approval summary')
    await panel.click('#appr-off')
    await stored('approvalMode', 'off')
    await browser.send('Page.reload', {}, panel.sessionId)
    await panel.wait('document.querySelector("#sp-status.on") && !document.querySelector("#tab-security.active")')
    await panel.click('#tab-security')
    await panel.wait('document.querySelector("#sec-site-enabled:enabled:checked")')
    expect(await panel.evaluate('document.querySelectorAll("#security-section .switch-input:checked").length')).toBe(1)
    expect(await panel.evaluate('document.querySelector("#appr-off").ariaPressed')).toBe('true')
    expect(await panel.evaluate('document.querySelector("#theme-system").ariaPressed')).toBe('true')
    for (const width of [300, 360]) {
      await browser.send('Emulation.setDeviceMetricsOverride', {
        width, height: 846, deviceScaleFactor: 1, mobile: false,
      }, panel.sessionId)
      for (const selector of ['#sec-rules', '#sec-theme', '#sec-cues', '#sec-advanced', '#sec-connection']) {
        await panel.click(selector + ' summary')
        await panel.wait('document.querySelector("' + selector + '").open')
        expect(await panel.evaluate('document.querySelector("main").scrollWidth <= document.querySelector("main").clientWidth')).toBe(true)
      }
      await panel.click('#sec-connection summary')
    }
  })
}, 25_000)

it.skipIf(!chrome)('requires fresh one-time approval for detected payment and delete controls in automatic mode', async () => {
  await withPanel(async ({ browser, daemon, page, panel }) => {
    vi.stubEnv('BROWSERPILOT_APPROVAL_MODE', '')
    await panel.evaluate(`chrome.runtime.sendMessage({
      type: 'browserpilot:update-config',
      patch: { language: 'en', domainRules: { trustedDomains: ['127.0.0.1'] } }
    })`)
    await panel.click('#tab-security')
    await panel.wait('document.getElementById("sec-policy").innerText.includes("Trusted site")')
    await panel.click('#sec-approval-heading')
    await panel.click('#appr-off')
    await panel.wait('document.getElementById("appr-off").ariaPressed === "true"')
    await page.evaluate(`(() => {
      window.commits = 0
      const fixture = document.createElement('div')
      fixture.innerHTML = '<button id="primary">Pay now</button><button aria-label="删除文件" id="secondary"><span>×</span></button>'
      fixture.addEventListener('click', () => window.commits++)
      document.body.append(fixture)
    })()`)
    const tabId = await panel.evaluate('chrome.tabs.query({active:true, lastFocusedWindow:true}).then(([tab]) => tab.id)')
    const ctx = daemon.createToolContext()
    const run = (name: string, args: Record<string, unknown>) => executeTool(ctx, name, { tabId, ...args })
    const decide = async (button: 'Deny' | 'Allow Once') => {
      await page.wait('document.getElementById("__browserpilot_approval_host")')
      const { nodes } = await browser.send<{ nodes: Array<{name?: { value?: string }}> }>('Accessibility.getFullAXTree', {}, page.sessionId)
      const copy = nodes.map(n => n.name?.value).join(' ')
      expect(copy).toContain('every time')
      expect(copy).not.toMatch(/Long-term access|Trust This Site/)
      await clickCardButton(browser, page, button)
    }
    const first = run('browser_click', { target: '#primary' })
    await page.wait('document.getElementById("__browserpilot_approval_host")')
    const overlapping = await run('browser_click', { target: '#secondary' })
    expect(overlapping.isError).toBe(true)
    expect(await page.evaluate('window.commits')).toBe(0)
    await decide('Allow Once')
    expect((await first).isError).toBeFalsy()
    expect(await page.evaluate('window.commits')).toBe(1)
    const repeat = run('browser_click', { target: '#primary' })
    await decide('Deny')
    expect((await repeat).isError).toBe(true)
    const touch = run('browser_touch', { action: 'tap', target: '#secondary span' })
    await decide('Deny')
    expect((await touch).isError).toBe(true)
    const point = await page.evaluate(`(() => {
      const r = document.querySelector('#secondary').getBoundingClientRect()
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
    })()`) as Record<string, number>
    const byPoint = run('browser_click', point)
    await decide('Deny')
    expect((await byPoint).isError).toBe(true)
    await page.evaluate('document.querySelector("#primary").focus()')
    const keyboard = run('browser_press_key', { key: 'Enter' })
    await decide('Deny')
    expect((await keyboard).isError).toBe(true)
    // The button appears after the command has started waiting for its target.
    await page.evaluate(`setTimeout(() => {
      const button = document.createElement('button')
      button.id = 'late'
      button.innerText = '确认转账'
      button.onclick = () => window.commits++
      document.body.append(button)
    }, 680)`)
    const delayed = run('browser_click', { target: '#late', timeoutMs: 3000 })
    await page.wait('document.getElementById("__browserpilot_approval_host") || window.commits > 1')
    expect(await page.evaluate('window.commits')).toBe(1)
    await decide('Deny')
    expect((await delayed).isError).toBe(true)
    expect(await page.evaluate('window.commits')).toBe(1)

    // A new node at the same location must not inherit the old button's decision.
    const replaced = run('browser_click', { target: '#primary' })
    await page.wait('document.getElementById("__browserpilot_approval_host")')
    await page.evaluate('document.getElementById("primary").outerHTML = \'<button id="primary">Pay now</button>\'')
    await decide('Allow Once')
    expect((await replaced).isError).toBe(true)
    expect(await page.evaluate('window.commits')).toBe(1)
    expect((await run('browser_click', { target: '#apply' })).isError).toBeFalsy()
    expect(await page.evaluate('document.getElementById("apply").innerText')).toBe('1')

    const navigated = run('browser_click', { target: '#primary' })
    await page.wait('document.getElementById("__browserpilot_approval_host")')
    await browser.send('Page.reload', {}, page.sessionId)
    expect((await navigated).isError).toBe(true)
  })
}, 25_000)

it.skipIf(!chrome)('remembers execution permissions per agent across messages, new chats and panel reloads', async () => {
  const list = vi.spyOn(agentRegistry, 'listDetectedAgents').mockResolvedValue(['alpha', 'beta'].map(id => ({
    id, name: id, protocol: 'acp' as const, command: id, available: true, builtin: false,
    supportsResume: true, supportsPermissions: true,
  })))
  // Keep the real panel, extension and HTTP route. No CLI or local command should run.
  const run = vi.spyOn(agentRegistry.AgentRunner.prototype, 'runChat').mockImplementation(async (req, emit) => {
    const runId = req.runId!
    emit({ type: 'done', text: 'Done', runId })
    return { runId, text: 'Done', ok: true }
  })
  try {
    await withPanel(async ({ browser, panel }) => {
      const selected = (id: string) => panel.wait('document.getElementById("chat-agent").value === "' + id + '"')
      const choose = async (mode: string) => {
        await panel.click('#chat-local-toggle')
        await panel.click('#chat-perm-menu [data-mode="' + mode + '"]')
      }
      const expectMode = async (mode: string) => {
        await panel.click('#chat-local-toggle')
        expect(await panel.evaluate('document.querySelector("#chat-perm-menu [aria-selected=true]")?.dataset.mode')).toBe(mode)
        await panel.click('#chat-local-toggle')
      }
      const select = async (selector: string, value: string) => {
        await panel.evaluate(`(() => {
          const el = document.getElementById(${JSON.stringify(selector)})
          el.value = ${JSON.stringify(value)}
          el.dispatchEvent(new Event('change', { bubbles: true }))
        })()`)
      }
      const send = async (id: string, mode: string) => {
        const n = run.mock.calls.length + 1
        await panel.evaluate('document.getElementById("chat-input").value = "Message ' + n + '"')
        await panel.click('#chat-send')
        await expect.poll(() => run.mock.calls.length).toBe(n)
        expect(run.mock.calls[n - 1][0]).toMatchObject({ agentId: id, permissionMode: mode, allowLocalTools: mode !== 'browser-only' })
        await panel.wait('document.querySelector("#chat-send.primary")')
      }
      const reload = async (id: string) => {
        await panel.evaluate('window.beforeReload = true')
        await browser.send('Page.reload', {}, panel.sessionId)
        await panel.wait('!window.beforeReload && document.querySelector("#sp-status.on")')
        await selected(id)
      }

      await selected('alpha')
      await expectMode('browser-only')
      await choose('auto')
      await send('alpha', 'auto')
      await send('alpha', 'auto')
      const first = await panel.evaluate('document.getElementById("chat-history").value') as string
      await reload('alpha')
      await expectMode('auto')
      await panel.click('#chat-new')
      await send('alpha', 'auto')
      await panel.click('#chat-new')
      await select('chat-agent', 'beta')
      await expectMode('browser-only')
      await choose('ask')
      await send('beta', 'ask')
      await reload('beta')
      await expectMode('ask')
      await select('chat-history', first)
      await selected('alpha')
      await expectMode('auto')
      await choose('browser-only')
      await reload('alpha')
      await expectMode('browser-only')
      await send('alpha', 'browser-only')
      await select('chat-agent', 'beta')
      await expectMode('ask')
    })
  } finally {
    list.mockRestore()
    run.mockRestore()
  }
}, 30_000)

it.skipIf(!chrome)('promotes a scoped MCP batch with snapshot refs and replays it with fresh inputs on a new tab', async () => {
  const list = vi.spyOn(agentRegistry, 'listDetectedAgents').mockResolvedValue([{
    id: 'example', name: '示例 Agent', protocol: 'jsonl', command: process.execPath, available: true,
    builtin: false, supportsResume: false, supportsPermissions: false,
  }])
  const runner = vi.spyOn(agentRegistry.AgentRunner.prototype, 'runChat')
  try {
    await withPanel(async ({ browser, page, panel, url }) => {
      await agentRegistry.saveCustomAgentAdapter({
        id: 'example', name: 'Example', protocol: 'jsonl', command: process.execPath,
        args: [path.join(import.meta.dirname, 'fixtures/panel-flow-agent.mjs'), url.split('?')[0], '{{prompt}}'],
      })
      const write = (selector: string, text: string) => panel.evaluate('(() => {const el = document.querySelector(' +
        JSON.stringify(selector) + '); el.value=' + JSON.stringify(text) + '; el.dispatchEvent(new Event("input",{bubbles:true}))})()')
      await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:update-config",patch:{theme:"light",language:"zh"}})')
      await panel.wait('document.querySelector("#chat-agent").value==="example" && document.documentElement.lang==="zh-CN"')
      await browser.send('Emulation.setDeviceMetricsOverride', { width: 370, height: 655, deviceScaleFactor: 1, mobile: false }, panel.sessionId)
      await panel.click('#tab-workflows')
      await panel.click('#wf-new')
      await panel.wait('!!document.querySelector("#wf-create-ai:enabled").checkVisibility()')
      await panel.click('#wf-create-ai')
      await panel.wait('!!document.querySelector("#chat-flow-intent").checkVisibility()')
      await panel.click('.flow-welcome .quick-chip')
      expect(await panel.evaluate('document.querySelector("#chat-input").value')).toContain('待处理订单')
      expect(runner).not.toHaveBeenCalled()
      await write('#chat-input', '打开示例页，填写备注，点击计数器，确认结果是 1。')
      await panel.click('#chat-send')
      await panel.wait('!!document.querySelector(".chat-save-shortcut-btn")?.checkVisibility()')
      expect(await panel.evaluate('document.querySelector(".chat-steps").open')).toBe(false)
      expect(await page.evaluate('document.querySelector("#apply").innerText')).toBe('1')
      await panel.click('.chat-save-shortcut-btn')
      await panel.wait('!!document.querySelector("dialog.save-flow[open]")')
      expect(await panel.evaluate('document.querySelector(".flow-proof").innerText')).toContain('已核对')
      expect(await panel.evaluate('document.querySelectorAll(".flow-draft li").length')).toBe(5)
      expect(await panel.evaluate('document.querySelector(".save-flow").innerText')).not.toContain('sample note')
      await write('.flow-name', '订单备注与核对')
      await write('.flow-command input', 'orders')
      await saveShortcut({ name: 'orders', steps: [{ action: 'click', target: '#original' }] })
      await panel.click('.save-flow button[type=submit]')
      await panel.wait('!!document.querySelector(".flow-save-error")?.innerText.includes("已存在")')
      expect((await listShortcuts())[0].steps?.[0].target).toBe('#original')
      await write('.flow-command input', 'check-orders')
      await panel.click('.save-flow button[type=submit]')
      await panel.wait('!!document.querySelector(".chat-flow-saved")?.innerText.includes("/check-orders")')
      const saved = (await listShortcuts()).find(sc => sc.name === 'check-orders')
      expect(saved?.description).toBe('订单备注与核对')
      expect(saved?.steps?.map(s => s.action)).toEqual(['navigate', 'fill', 'assert_value', 'click', 'assert_text'])
      expect(saved?.steps?.[1].inputName).toBeTruthy()
      expect(saved?.steps?.[2].inputName).toBe(saved?.steps?.[1].inputName)
      expect(saved?.steps?.[3].target).toContain('#apply')
      expect(JSON.stringify(saved)).not.toMatch(/sample note|"e\d+"|private-query/)
      expect(await page.evaluate('document.querySelector("#apply").innerText')).toBe('1')
      const { targetId } = await browser.send<{ targetId: string }>('Target.createTarget', { url: url + '-fresh' })
      const fresh = await attach(browser, targetId)
      await fresh.wait('document.querySelector("#apply")?.textContent==="0"')
      await panel.click('.chat-flow-saved')
      await panel.wait('!!document.querySelector(".wf-run-sc:enabled")')
      await panel.click('.wf-run-sc')
      await panel.wait('!!document.querySelector(".flow-inputs[open]")')
      await panel.click('.flow-inputs .flow-cancel')
      await panel.wait('!!document.querySelector(".wf-run-sc:enabled")')
      expect(await fresh.evaluate('document.querySelector("#apply").innerText')).toBe('0')
      await panel.click('#tab-chat')
      await write('#chat-input', '/check-orders')
      await panel.click('#chat-send')
      await panel.wait('!!document.querySelector(".flow-inputs[open]")')
      await write('.flow-inputs input', 'new note')
      await panel.click('.flow-inputs button[type=submit]')
      await fresh.wait('document.querySelector("#apply")?.textContent==="1"')
      await panel.wait('!!document.querySelector(".flow-strip.is-done")')
      expect(await fresh.evaluate('document.querySelector("#notes").value')).toBe('new note')
      expect(await panel.evaluate('document.querySelector("#chat-messages").innerText')).not.toContain('new note')
      expect(runner).toHaveBeenCalledTimes(1)
    })
  } finally {
    list.mockRestore()
    runner.mockRestore()
  }
}, 30_000)

it.skipIf(!chrome)('keeps a normal chat action after its button disappears and refuses private fields or another site', async () => {
  const list = vi.spyOn(agentRegistry, 'listDetectedAgents').mockResolvedValue([{
    id: 'example', name: 'Example', protocol: 'jsonl', command: process.execPath, available: true,
    builtin: false, supportsResume: false, supportsPermissions: false,
  }])
  try {
    await withPanel(async ({ browser, daemon, page, panel, url }) => {
      await agentRegistry.saveCustomAgentAdapter({
        id: 'example', name: 'Example', protocol: 'jsonl', command: process.execPath,
        args: [path.join(import.meta.dirname, 'fixtures/panel-flow-agent.mjs'), url, '{{prompt}}'],
      })
      const send = async (text: string) => {
        await panel.evaluate('document.querySelector("#chat-input").value=' + JSON.stringify(text))
        await panel.click('#chat-send')
      }
      await panel.wait('document.querySelector("#chat-agent").value==="example"')
      await page.evaluate('document.querySelector("#notes").autocomplete="one-time-code"')
      await send('Fill the sensitive field')
      await panel.wait('!!document.querySelector(".chat-flow-hint")')
      expect(await panel.evaluate('document.querySelector(".chat-flow-hint").innerText')).toMatch(/敏感|sensitive/i)
      expect(await panel.evaluate('!!document.querySelector(".chat-save-shortcut-btn")')).toBe(false)
      expect(await page.evaluate('document.querySelector("#notes").value')).toBe('fake-test-only')
      await panel.wait('!document.querySelector("#chat-send").classList.contains("danger")')
      await panel.wait('chrome.storage.local.get("bp_sidepanel_chats_v1").then(s => JSON.stringify(s).includes("sensitive field"))')
      expect(await panel.evaluate('chrome.storage.local.get("bp_sidepanel_chats_v1").then(s => JSON.stringify(s))')).not.toContain('fake-test-only')
      await panel.click('#chat-new')
      const prepare = async () => {
        await page.evaluate('document.querySelector("#apply").onclick=function(){ this.remove(); document.querySelector("#total").textContent="Done" }')
      }
      await prepare()
      await send('Click and verify')
      await panel.wait('!!document.querySelector(".chat-save-shortcut-btn")?.checkVisibility()')
      expect(await page.evaluate('!!document.getElementById("apply")')).toBe(false)
      await panel.wait('chrome.storage.local.get("bp_sidepanel_chats_v1").then(s => JSON.stringify(s).includes("expectedOrigin"))')
      await panel.evaluate('window.beforeReload = true')
      await browser.send('Page.reload', {}, panel.sessionId)
      await panel.wait('!window.beforeReload && !!document.querySelector(".chat-save-shortcut-btn")?.checkVisibility()')
      await panel.click('.chat-save-shortcut-btn')
      await panel.wait('!!document.querySelector(".save-flow[open]")')
      await panel.click('.save-flow button[type=submit]')
      await panel.wait('!!document.querySelector(".chat-flow-saved")')
      const [flow] = await listShortcuts()
      expect(flow.steps).toHaveLength(2)
      expect(flow.steps?.[0]).toMatchObject({ action: 'click', expectedOrigin: new URL(url).origin, strict: true })
      expect(flow.steps?.[0].target).toContain('#apply')
      const tabId = await panel.evaluate('chrome.tabs.query({active:true,lastFocusedWindow:true}).then(([tab])=>tab.id)')
      const play = () => executeTool(daemon.createToolContext(), 'browser_shortcuts', { action: 'run', name: flow.name, tabId })
      const other = url.replace('127.0.0.1', 'localhost')
      await browser.send('Page.navigate', { url: other }, page.sessionId)
      await page.wait('location.hostname==="localhost" && document.querySelector("#apply")?.textContent==="0"')
      expect((await play()).isError).toBe(true)
      expect(await page.evaluate('document.querySelector("#apply").innerText')).toBe('0')
      await browser.send('Page.navigate', { url }, page.sessionId)
      await page.wait('location.hostname==="127.0.0.1" && document.querySelector("#apply")?.textContent==="0"')
      await prepare()
      expect((await play()).isError).toBeFalsy()
      expect(await page.evaluate('document.querySelector("#total").textContent')).toBe('Done')
    })
  } finally {
    list.mockRestore()
  }
}, 30_000)

it.skipIf(!chrome)('allows sidepanel AI in browser-only mode to directly save captured shortcuts in the same turn and a follow-up turn', async () => {
  const list = vi.spyOn(agentRegistry, 'listDetectedAgents').mockResolvedValue([{
    id: 'example', name: 'Example', protocol: 'jsonl', command: process.execPath, available: true,
    builtin: false, supportsResume: false, supportsPermissions: false,
  }])
  try {
    await withPanel(async ({ page, panel, url }) => {
      await agentRegistry.saveCustomAgentAdapter({
        id: 'example', name: 'Example', protocol: 'jsonl', command: process.execPath,
        args: [path.join(import.meta.dirname, 'fixtures/panel-flow-agent.mjs'), url, '{{prompt}}'],
      })
      const send = async (text: string) => {
        await panel.evaluate('document.querySelector("#chat-input").value=' + JSON.stringify(text))
        await panel.click('#chat-send')
      }
      await panel.wait('document.querySelector("#chat-agent").value==="example"')

      // 1. Same-turn direct save via browser_shortcuts(action: "save") without explicit steps
      await send('direct save flow')
      await panel.wait('!!document.querySelector(".chat-flow-saved")?.innerText.includes("/direct-save")')
      // Auto-release detaches the finished turn's tab cleanly once done (default autoRelease: true)
      await panel.wait('chrome.runtime.sendMessage({type:"browserpilot:get-state"}).then(s => s.attachedTabs.length === 0)')
      const direct = (await listShortcuts()).find(sc => sc.name === 'direct-save')
      expect(direct?.description).toBe('直存快捷流')
      expect(direct?.steps?.map(s => s.action)).toEqual(['click', 'assert_text'])
      expect(direct?.steps?.[0].target).toContain('#apply')

      // 2. Follow-up turn direct save inherits previous turn's captured steps automatically
      await panel.click('#chat-new')
      await page.evaluate('document.querySelector("#apply").textContent="0"; document.querySelector("#total").textContent="Ready"; document.querySelector("#apply").onclick=function(){ this.textContent=String(Number(this.textContent)+1); document.querySelector("#total").textContent="Done" }')
      await send('Click and verify')
      await panel.wait('!!document.querySelector(".chat-save-shortcut-btn")?.checkVisibility() && !document.querySelector("#chat-send").classList.contains("danger")')
      await send('save previous as shortcut')
      await panel.wait('!!document.querySelector(".chat-flow-saved")?.innerText.includes("/follow-up-flow")')
      const followUp = (await listShortcuts()).find(sc => sc.name === 'follow-up-flow')
      expect(followUp?.description).toBe('追问保存快捷流')
      expect(followUp?.steps?.map(s => s.action)).toEqual(['click', 'assert_text'])
      expect(followUp?.steps?.[0].target).toContain('#apply')

      // 3. Clicking the saved badge opens the Flows tab with both AI-saved shortcuts immediately visible
      await panel.click('.chat-flow-saved')
      await panel.wait('document.querySelector("#workflows-section")?.innerText.includes("追问保存快捷流") && document.querySelector("#workflows-section")?.innerText.includes("直存快捷流")')
    })
  } finally {
    list.mockRestore()
  }
}, 30_000)

it.skipIf(!chrome)('groups the first new AI tab by default and resumes grouping without moving earlier tabs', async () => {
  await withPanel(async ({ daemon, panel, url }) => {
    const ctx = daemon.createToolContext()
    const manager = ctx.getManager(ctx.listClients()[0].clientId)
    const open = async (suffix: string) => (await manager.openTab({ url: url + suffix, active: false })).tabId
    const info = async (id: number) => {
      const tab = (await manager.listTabs()).find(t => t.tabId === id)
      if (!tab) throw new Error('Expected tab ' + id + ' to remain open')
      return tab
    }
    const toggle = async (enabled: boolean) => {
      await panel.click('#sp-row-groups')
      await panel.wait('chrome.storage.local.get("browserpilot_config_v1").then(s => s.browserpilot_config_v1?.groupTabs === ' + enabled + ')')
    }
    await panel.click('#tab-security')
    await panel.click('#sec-advanced > summary')
    await panel.wait('document.querySelector("#sp-opt-groups:checked")')
    const first = await open('-first')
    const group = await info(first)
    expect(group.groupTitle).toBe('browserpilot')
    expect(group.groupId).toBeDefined()

    await toggle(false)
    const ungrouped = await open('-disabled')
    expect((await info(ungrouped)).groupId).toBeUndefined()
    await toggle(true)
    const next = await open('-resumed')
    expect((await info(next)).groupId).toBe(group.groupId)
    expect((await info(first)).groupId).toBe(group.groupId)
    expect((await info(ungrouped)).groupId).toBeUndefined()
  })
}, 20_000)

it.skipIf(!chrome)('keeps existing tabs intact and shares one AI tab group per window under parallel requests', async () => {
  await withPanel(async ({ browser, daemon, panel, url }) => {
    const ctx = daemon.createToolContext()
    const clientId = ctx.listClients()[0].clientId
    const manager = ctx.getManager(clientId)
    const run = async (name: string, args: Record<string, unknown>) => {
      const result = await executeTool(ctx, name, { clientId, ...args })
      if (result.isError) throw new Error(String(result.content[0].text))
    }
    const pages = async (prefix = url) => (await manager.listTabs()).filter(t => t.url.startsWith(prefix))
    const groups = () => panel.evaluate('chrome.tabGroups.query({})') as Promise<Array<{ id: number; windowId: number; title: string }>>
    const open = (suffix: string, params = {}) => run('browser_open_tab', { url: url + suffix, background: true, ...params })
    const five = [0, 1, 2, 3, 4]
    const original = (await pages())[0].tabId
    await run('browser_snapshot', { tabId: original })
    expect((await pages()).find(t => t.tabId === original)?.groupTitle).toBe('browserpilot')
    // Upgrading an already-attached tab from default `browserpilot` to a named task group works cleanly,
    // while a subsequent different group name leaves the named task group intact.
    await run('browser_snapshot', { tabId: original, tabGroup: 'Upgrade Task' })
    expect((await pages()).find(t => t.tabId === original)?.groupTitle).toBe('Upgrade Task')
    await run('browser_snapshot', { tabId: original, tabGroup: 'Should Not Steal' })
    expect((await pages()).find(t => t.tabId === original)?.groupTitle).toBe('Upgrade Task')
    await manager.getTransport().detachTab(original)
    expect((await pages()).find(t => t.tabId === original)?.groupId).toBeUndefined()

    // Pulling an earlier existing tab into a distant managed group restores its original index on detach.
    const beforeIdx = await panel.evaluate(`chrome.tabs.get(${original}).then(t => t.index)`) as number
    await browser.send('Target.createTarget', { url: url + '-spacer', background: true })
    const spacer = await poll(async () => (await pages(url + '-spacer'))[0], 'spacer tab')
    const tail = await manager.openTab({ url: url + '-tail', active: false, tabGroup: 'Tail Group' })
    await run('browser_snapshot', { tabId: original, tabGroup: 'Tail Group' })
    expect((await pages()).find(t => t.tabId === original)?.groupTitle).toBe('Tail Group')
    expect(await panel.evaluate(`chrome.tabs.get(${original}).then(t => t.index)`)).toBeGreaterThan(beforeIdx)
    await manager.getTransport().detachTab(original)
    expect((await pages()).find(t => t.tabId === original)?.groupId).toBeUndefined()
    expect(await panel.evaluate(`chrome.tabs.get(${original}).then(t => t.index)`)).toBe(beforeIdx)
    await manager.closeTab(tail.tabId)
    await manager.closeTab(spacer.tabId)

    // Re-attach original into default `browserpilot` so the rest of the test verifies coexistence
    await run('browser_snapshot', { tabId: original })
    expect((await pages()).find(t => t.tabId === original)?.groupTitle).toBe('browserpilot')
    for (const batch of [1, 2]) {
      const prefix = url + '-existing-' + batch + '-'
      await Promise.all(five.map(i => browser.send('Target.createTarget', { url: prefix + i, background: true })))
      const existing = await poll(async () => {
        const list = await pages(prefix)
        return list.length === five.length ? list : undefined
      }, 'all existing tabs')
      await Promise.all(existing.map(t => run('browser_snapshot', { tabId: t.tabId, tabGroup: 'Task ' + batch })))
      const batchGroups = (await groups()).filter(g => g.title === 'Task ' + batch)
      expect(batchGroups).toHaveLength(1)
      const groupedExisting = await pages(prefix)
      expect(groupedExisting.every(t => t.groupId === batchGroups[0].id)).toBe(true)
      await Promise.all(existing.map(t => manager.getTransport().detachTab(t.tabId)))
      expect((await pages(prefix)).every(t => t.groupId === undefined)).toBe(true)
    }

    for (const batch of [1, 2]) {
      await Promise.all(five.map(i => open('-ai-' + batch + '-' + i, { sessionId: 'task-' + batch + '-' + i })))
      const opened = await pages(url + '-ai-')
      expect(opened).toHaveLength(batch * five.length)
      const actual = await groups()
      expect(actual).toHaveLength(1)
      expect(actual[0].title).toBe('browserpilot')
      expect(opened.every(t => t.groupId === actual[0].id)).toBe(true)
    }

    await open('-silent', { noGroup: true, tabGroup: 'Skip' })
    await run('browser_snapshot', { tabId: (await pages(url + '-silent'))[0].tabId, tabGroup: 'Ignored' })
    expect((await pages(url + '-silent'))[0].groupId).toBeUndefined()
    await Promise.all([open('-named1', { tabGroup: 'QA' }), open('-named2', { tabGroup: 'QA' })])
    const named = await pages(url + '-named')
    await run('browser_snapshot', { tabId: named[0].tabId, tabGroup: 'Next task' })
    expect((await groups()).map(g => g.title).sort()).toEqual(['QA', 'browserpilot'])
    expect(named[0].groupId).toBe(named[1].groupId)
    expect(named[0].groupTitle).toBe('QA')

    await panel.evaluate('chrome.tabGroups.update(' + named[0].groupId + ', { title: "My work" })')
    await manager.getTransport().detachTab(named[0].tabId)
    expect((await pages(url + '-named'))[0]).toMatchObject({ groupId: named[0].groupId, groupTitle: 'My work' })
    await open('-collision', { tabGroup: 'My work' })
    expect((await pages(url + '-collision'))[0].groupId).toBeUndefined()
    await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:update-config",patch:{groupTabs:false}})')
    await open('-disabled')
    expect((await pages(url + '-disabled'))[0].groupId).toBeUndefined()
    await manager.getTransport().detachTab(original)
    expect((await pages()).find(t => t.tabId === original)?.groupId).toBeUndefined()
    expect(await groups()).toHaveLength(2)
  })
}, 45_000)

it.skipIf(!chrome)('distinguishes AI and manual popups and never mixes windows or claims a user group', async () => {
  await withPanel(async ({ browser, daemon, page, panel, url }) => {
    const ctx = daemon.createToolContext()
    const manager = ctx.getManager(ctx.listClients()[0].clientId)
    const lookup = async (suffix: string) => (await manager.listTabs()).find(t => t.url === url + suffix)
    const source = (await lookup(''))!
    const tab = await manager.getOrAttachTab(source.tabId)
    await page.evaluate(`document.body.innerHTML = '<a id="next" style="display:block;width:180px;height:48px" target="_blank">Open</a>'
      document.querySelector('#next').href = location.href + '-human'`)
    await tab.snapshots.capture(tab.session)
    // Native input from outside the bridge must not be attributed to a recent snapshot.
    for (const type of ['mousePressed', 'mouseReleased']) {
      await browser.send('Input.dispatchMouseEvent', { type, x: 65, y: 20, button: 'left', clickCount: 1 }, page.sessionId)
    }
    const human = await poll(async () => {
      const popup = await lookup('-human')
      return popup?.attached ? popup : undefined
    }, 'manually opened popup')
    await manager.getTransport().activateTab(source.tabId)
    await page.evaluate("document.querySelector('#next').href = location.href + '-agent'")
    await tab.page.click('#next')
    const agent = await poll(async () => {
      const popup = await lookup('-agent')
      return popup?.groupTitle === 'browserpilot' ? popup : undefined
    }, 'AI popup has a group')
    expect((await lookup('-human'))?.groupId).toBeUndefined()
    expect((await lookup(''))?.groupId).toBe(agent.groupId)
    const sibling = await manager.openTab({ url: url + '-sibling', active: false })
    const firstWindow = await manager.listTabs()
    expect(firstWindow.find(t => t.tabId === sibling.tabId)?.groupId).toBe(agent.groupId)
    // Moving a tab into a manual group transfers ownership, even if the AI later detaches.
    const manual = await panel.evaluate('chrome.tabs.group({tabIds:[' + human.tabId + ',' + sibling.tabId + ']})')
    await panel.evaluate('chrome.tabGroups.update(' + manual + ', {title:"Research",color:"purple"})')
    await manager.getTransport().detachTab(sibling.tabId)
    expect(await lookup('-sibling')).toMatchObject({ groupTitle: 'Research', groupId: manual })
    expect(await lookup('-human')).toMatchObject({ groupTitle: 'Research', groupId: manual })

    const secondId = await panel.evaluate('chrome.windows.create({focused:true,url:' + JSON.stringify(url + '-second') + '}).then(w=>w.id)')
    await panel.wait('chrome.windows.getLastFocused().then(w => w.id === ' + secondId + ')')
    await Promise.all([1, 2].map(i => manager.openTab({ url: url + '-window-' + i, active: false })))
    const second = (await manager.listTabs()).filter(t => t.url.startsWith(url + '-window-'))
    expect(second).toHaveLength(2)
    expect(second.every(t => t.windowId === secondId && t.groupTitle === 'browserpilot')).toBe(true)
    expect(second[0].groupId).toBe(second[1].groupId)
    expect(second[0].groupId).not.toBe(agent.groupId)
    expect((await lookup('-agent'))?.windowId).toBe(source.windowId)
  })
}, 35_000)

it.skipIf(!chrome)('positions quick menus before the next pointer press and lets Escape cancel deletion', async () => {
  await withPanel(async ({ panel, page, browser }) => {
    const resize = (width: number) => browser.send('Emulation.setDeviceMetricsOverride', {
      width, height: 710, deviceScaleFactor: 1, mobile: false,
    }, panel.sessionId)
    const press = async (selector: string) => {
      const el = 'document.querySelector(' + JSON.stringify(selector) + ')'
      await panel.wait(el + '?.offsetWidth')
      const point = await panel.evaluate(`(() => {
        const el = ${el}, r = el.getBoundingClientRect()
        const x = r.x + r.width / 2, y = r.y + r.height / 2
        return { x, y, hit: el.contains(document.elementFromPoint(x,y)) }
      })()`) as { x: number; y: number; hit: boolean }
      expect(point.hit, selector).toBe(true)
      for (const type of ['mousePressed', 'mouseReleased']) {
        await browser.send('Input.dispatchMouseEvent', {
          type, x: point.x, y: point.y, button: 'left', clickCount: 1,
        }, panel.sessionId)
      }
    }
    await saveShortcut({ name: '1', steps: [{ action: 'click', target: '#apply' }] })
    await resize(728)
    await press('#chat-add')
    expect(await panel.evaluate('document.querySelector("#chat-add-menu").getBoundingClientRect().top > 300')).toBe(true)
    await press('#chat-open-flows')
    await press('.flow-more')
    await resize(310)
    await panel.wait('document.querySelector(".flow-menu:popover-open")?.getBoundingClientRect().right <= innerWidth')
    await press('.flow-more')
    expect(await panel.evaluate('!document.querySelector(".flow-menu:popover-open")')).toBe(true)
    await press('.flow-more')
    await press('.wf-del-sc')
    await panel.wait('!!document.querySelector(".manage-flow[open]")')
    for (const type of ['keyDown', 'keyUp']) {
      await browser.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, panel.sessionId)
    }
    await panel.wait('!document.querySelector(".manage-flow")')
    expect(await listShortcuts()).toHaveLength(1)
    await press('#wf-new')
    await press('#wf-sub-record')
    await press('#wf-sub-shortcuts')
    await press('.wf-run-sc')
    await panel.wait('!!document.querySelector("#tab-activity.active") && !!document.querySelector(".flow-task.is-done")')
    expect(await page.evaluate('document.getElementById("apply").innerText')).toBe('1')
  })
}, 20_000)

it.skipIf(!chrome)('streams the real CLI page decision to stderr before the single JSON result and never clicks on denial', async () => {
  await withPanel(async ({ daemon, page, panel, browser }) => {
    await writeDaemonRuntimeInfo(daemon.getConfig())
    await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:update-config",patch:{language:"en"}})')
    const id = await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:get-active-tab-context"}).then(t=>t.tabId)')
    await page.evaluate('window.count=0;document.querySelector("#apply").textContent="Pay now";document.querySelector("#apply").onclick=()=>window.count++')
    const cli = spawn(process.execPath, [path.resolve(import.meta.dirname, '../dist/cli.js'),
      'click', '#apply', '--tab', String(id), '--json'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let stdout = '', stderr = ''
    cli.stdout.on('data', buf => { stdout += buf })
    cli.stderr.on('data', buf => { stderr += buf })
    const closed = once(cli, 'close')
    try {
      await expect.poll(() => stderr, { timeout: 4000 }).toContain('waiting_for_approval')
      expect(JSON.parse(stderr)).toMatchObject({ status: 'waiting_for_approval', tabId: id, action: 'click' })
      expect(stdout).toBe('')
      await panel.wait('document.querySelector(".approval-strip")?.innerText.includes("CLI")')
      await panel.click('.approval-strip button')
      await panel.wait('document.querySelector(".task-approval")?.checkVisibility()')
      await clickCardButton(browser, page, 'Deny')
      expect((await closed)[0]).toBe(1)
      expect(JSON.parse(stdout)).toMatchObject({ status: 'rejected', reason: 'approval_denied', tabId: id })
      expect(await page.evaluate('window.count')).toBe(0)
      await panel.wait('!document.querySelector(".task-approval")')
    } finally {
      if (cli.exitCode === null) cli.kill()
      await closed
    }
  })
}, 20_000)

it.skipIf(!chrome)('shows the live approval target and keeps redacted CLI and MCP results on reopening Tasks', async () => {
  await withPanel(async ({ daemon, panel, page, browser }) => {
    const client = new DaemonClient(daemon.getConfig())
    const tabId = await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:get-active-tab-context"}).then(t=>t.tabId)')
    await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:update-config",patch:{language:"en"}})')
    await panel.click('#tab-activity')
    const fill = await client.callTool('browser_fill', { tabId, target: '#notes', value: 'not-for-history' }, undefined, { source: 'cli' })
    expect(fill.isError).toBeFalsy()
    await panel.wait('document.querySelector(".task-summary")?.innerText.includes("CLI")')
    await panel.click('#tab-chat')
    await page.evaluate('document.getElementById("apply").textContent="Delete account"')
    const click = client.callTool('browser_click', { tabId, target: '#apply' }, undefined, { source: 'mcp' })
    await page.wait('document.getElementById("__browserpilot_approval_host")')
    await panel.wait('document.querySelector("#wf-run-strip .approval-strip")?.innerText.includes("MCP")')
    await panel.click('.approval-strip button')
    await panel.wait('document.querySelector(".task-approval")?.innerText.includes("MCP")')
    expect(await panel.evaluate('document.querySelector("#sp-tabs").textContent')).not.toMatch(/暂无受控|No (?:active|controlled|attached) tabs/i)
    expect(await panel.evaluate('document.querySelector(".task-approval").innerText')).toContain('Orders')
    await clickCardButton(browser, page, 'Deny')
    expect((await click).structuredContent).toMatchObject({ status: 'rejected', reason: 'approval_denied' })
    await panel.wait('!document.querySelector(".task-approval") && document.querySelectorAll(".task-summary").length===2')
    expect(await panel.evaluate('document.querySelector(".task-summary[data-source=mcp] .flow-state").innerText')).toBe('Denied')
    const saved = await panel.evaluate('chrome.storage.session.get("browserpilot_tasks_v1")')
    expect(JSON.stringify(saved)).toContain('mcp')
    expect(JSON.stringify(saved)).not.toMatch(/not-for-history|private-query|Delete account|#notes|#apply/)
    await panel.evaluate('window.beforeReload = true')
    await browser.send('Page.reload', {}, panel.sessionId)
    await panel.wait('!window.beforeReload && document.querySelector("#sp-status.on")')
    await panel.click('#tab-activity')
    await panel.wait('document.querySelectorAll(".task-summary").length===2')
    await panel.click('.flow-clear-history')
    await panel.wait('document.querySelectorAll(".task-summary").length===0')
  })
}, 20_000)

it.skipIf(!chrome)('shows independent CLI actions and a direct takeover without exposing values or URL parameters', async () => {
  await withPanel(async ({ daemon, panel, page }) => {
    const ctx = daemon.createToolContext()
    const tabId = await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:get-active-tab-context"}).then(t=>t.tabId)')
    const result = await executeTool(ctx, 'browser_fill', { tabId, target: '#notes', value: 'ordinary hidden marker' })
    expect(result.isError).toBeFalsy()
    expect(await page.evaluate('document.querySelector("#notes").value')).toBe('ordinary hidden marker')
    await panel.wait('document.querySelector("#sp-tabs-count").textContent === "1"')
    await panel.click('#tab-activity')
    await panel.wait('document.querySelector(".standalone-row")?.offsetWidth')
    expect(await panel.evaluate('document.querySelector("#controlled-tabs").open')).toBe(true)
    expect(await panel.evaluate('!!document.querySelector(".task-empty")')).toBe(false)
    expect(await panel.evaluate('document.querySelector(".standalone-row").innerText')).toMatch(/填写|Fill/)
    await panel.click('#feed-heading')
    expect(await panel.evaluate('document.querySelector("#sp-main").innerText')).not.toMatch(/private-query|ordinary hidden marker/)
    const activity = await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:get-state"}).then(s=>s.recentActivity)')
    expect(JSON.stringify(activity)).not.toMatch(/private-query|ordinary hidden marker/)
  })
}, 20_000)

it.skipIf(!chrome)('pins a failed flow diagnosis, scopes both agent transports to reads and only offers a reviewed copy', async () => {
  const list = vi.spyOn(agentRegistry, 'listDetectedAgents').mockResolvedValue([{
    id: 'inspector', name: 'Example', protocol: 'jsonl', command: process.execPath, available: true,
    builtin: false, supportsResume: false, supportsPermissions: false,
  }])
  const runner = vi.spyOn(agentRegistry.AgentRunner.prototype, 'runChat')
  try {
    await withPanel(async ({ browser, panel, page, url }) => {
      await agentRegistry.saveCustomAgentAdapter({
        id: 'inspector', name: 'Example', protocol: 'jsonl', command: process.execPath,
        args: [path.join(import.meta.dirname, 'fixtures/panel-flow-agent.mjs'), url.split('?')[0], '{{prompt}}'],
      })
      await saveShortcut({ name: 'counter', steps: [{ action: 'assert_visible', target: '#old', timeoutMs: 350 }] })
      await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:update-config",patch:{theme:"light",language:"zh"}})')
      await panel.wait('document.querySelector("#chat-agent").value==="inspector" && document.documentElement.lang==="zh-CN"')
      await browser.send('Emulation.setDeviceMetricsOverride', { width: 340, height: 700, deviceScaleFactor: 1, mobile: false }, panel.sessionId)
      const id = await panel.evaluate('chrome.tabs.query({active:true,lastFocusedWindow:true}).then(([t])=>t.id)')
      await panel.click('#tab-workflows')
      await panel.wait('document.querySelector(".wf-run-sc:enabled")')
      await panel.click('.wf-run-sc')
      await panel.wait('document.querySelector(".flow-repair:enabled")')
      await panel.click('.flow-repair')
      await panel.wait('document.querySelector("#chat-input").value.includes("排查")')
      expect(await panel.evaluate('document.querySelector("#chat-input").value')).not.toContain('private-query')
      expect(await panel.evaluate('document.querySelector("#chat-flow-intent").innerText')).toContain('只读')
      expect(await panel.evaluate('document.querySelector(".chat-welcome h2").innerText')).toContain('/counter')
      expect(await panel.evaluate('!!document.querySelector(".quick-chip")')).toBe(false)
      expect(runner).not.toHaveBeenCalled()
      await panel.evaluate('chrome.tabs.create({active:true,url:' + JSON.stringify(url + '-other') + '})')
      await panel.wait('document.querySelector("#chat-tab-badge").innerText.includes("指定")')
      await panel.click('#chat-send')
      await panel.wait('document.querySelector(".chat-review-repair")?.checkVisibility()')
      expect(runner).toHaveBeenCalledOnce()
      expect(runner.mock.calls[0][0].activeTab?.tabId).toBe(id)
      expect(await page.evaluate('document.querySelector("#apply").innerText')).toBe('0')
      expect(await listShortcuts()).toHaveLength(1)
      await panel.click('.chat-review-repair')
      await panel.wait('!!document.querySelector(".copy-target")')
      expect(await panel.evaluate('document.querySelector(".copy-target").value')).toBe('#apply')
      await panel.click('.copy-submit')
      await panel.wait('document.querySelector(".copy-flow [role=alert]")')
      expect(await listShortcuts()).toHaveLength(1)
      await panel.evaluate('chrome.tabs.update(' + id + ',{active:true})')
      await panel.wait('chrome.tabs.get(' + id + ').then(tab=>tab.active)')
      await panel.click('.copy-submit')
      await panel.wait('document.querySelectorAll(".wf-run-sc").length===2')
      const items = await listShortcuts()
      expect(items.find(item => item.name === 'counter')?.steps?.[0].target).toBe('#old')
      expect(items.find(item => item.name === 'counter-copy')?.steps?.[0].target).toBe('#apply')
      expect(await page.evaluate('document.querySelector("#apply").innerText')).toBe('0')
    })
  } finally {
    list.mockRestore()
    runner.mockRestore()
  }
}, 24_000)

it.skipIf(!chrome)('creates a reusable copy in the side panel, checks the replacement without executing, then runs once', async () => {
  await withPanel(async ({ panel, page, browser, url }) => {
    await saveShortcut({ name: 'orders', steps: [
      { action: 'navigate', url: url.split('?')[0] },
      { action: 'fill', target: '#notes', value: 'old-fixed-text' },
      { action: 'click', target: '#missing', timeoutMs: 500 },
      { action: 'assert_value', target: '#notes', value: 'old-fixed-text' },
    ] })
    await browser.send('Emulation.setDeviceMetricsOverride', { width: 310, height: 600, deviceScaleFactor: 1, mobile: false }, panel.sessionId)
    await panel.click('#tab-workflows')
    await panel.wait('!!document.querySelector(".flow-more")')
    await panel.click('.flow-more')
    await panel.click('.flow-copy')
    await panel.wait('!!document.querySelector(".copy-flow[open]")')
    expect(await panel.evaluate('document.querySelector(".copy-flow").innerText')).not.toContain('old-fixed-text')
    await panel.click('.copy-current')
    await panel.evaluate('document.querySelector(".copy-step").value="2"; document.querySelector(".copy-step").dispatchEvent(new Event("change"))')
    await panel.wait('!!document.querySelector(".copy-target")')
    const edit = (selector: string) => panel.evaluate(`(() => {
      const field = document.querySelector('.copy-target')
      field.value = ${JSON.stringify(selector)}
      field.dispatchEvent(new Event('input'))
    })()`)
    await edit('#absent')
    await panel.click('.copy-submit')
    await panel.wait('!!document.querySelector(".copy-flow [role=alert]")')
    expect(await listShortcuts()).toHaveLength(1)
    await edit('#apply')
    await panel.click('.copy-submit')
    await panel.wait('document.querySelectorAll(".wf-run-sc").length===2')
    expect(await page.evaluate('document.querySelector("#apply").innerText')).toBe('0')
    expect(await page.evaluate('document.querySelector("#notes").value')).toBe('')
    const copy = (await listShortcuts()).find(s => s.name === 'orders-copy')
    expect(JSON.stringify(copy)).not.toContain('old-fixed-text')
    expect(copy?.steps?.[1]).toMatchObject({ target: '#apply', strict: true, expectedOrigin: new URL(url).origin })
    await panel.evaluate('document.querySelectorAll(".wf-run-sc")[1].click()')
    await panel.wait('!!document.querySelector(".flow-inputs[open]")')
    await panel.evaluate('document.querySelector(".flow-inputs input").value="fresh"; document.querySelector(".flow-inputs form").requestSubmit()')
    await panel.wait('!!document.querySelector(".flow-task.is-done")')
    expect(await page.evaluate('document.querySelector("#apply").innerText')).toBe('1')
    expect(await page.evaluate('document.querySelector("#notes").value')).toBe('fresh')
    expect(await page.evaluate('location.href')).toBe(url)
  })
}, 20_000)

it.skipIf(!chrome)('confirms destinations and never redirects a selected slash flow to another tab', async () => {
  await withPanel(async ({ browser, panel, page, url }) => {
    const home = new URL(url).origin
    await saveShortcut({ name: 'other-site', steps: [{ action: 'navigate', url: 'https://example.org/private?key=private-query' }] })
    await saveShortcut({ name: 'apply', steps: [{ action: 'click', target: '#apply', expectedOrigin: home }] })
    await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:update-config",patch:{language:"zh"}})')
    await panel.click('#tab-workflows')
    await panel.wait('document.querySelectorAll(".wf-run-sc:enabled").length === 2')
    await panel.click('.flow-entry:nth-child(2) .wf-run-sc')
    await panel.wait('!!document.querySelector(".flow-inputs[open]")')
    const preview = await panel.evaluate('document.querySelector(".flow-inputs").innerText')
    expect(preview).toContain('https://example.org')
    expect(preview).not.toContain('private')
    await panel.click('.flow-inputs .flow-cancel')
    await panel.wait('!document.querySelector(".flow-inputs")')
    expect(await page.evaluate('location.href')).toBe(url)
    const other = url + '-chosen'
    const id = await panel.evaluate('chrome.tabs.create({url:' + JSON.stringify(other) + ', active:false}).then(t=>t.id)')
    const second = await attach(browser, (await poll(async () => (await browser.targets()).find(t => t.url === other), 'selected page')).targetId)
    await second.wait('document.readyState==="complete"')
    await panel.click('#tab-chat')
    const prepare = async () => {
      await panel.click('#chat-ctx-toggle')
      const selector = '.choose-page[open] [data-choice="' + id + '"]'
      await panel.wait('document.querySelector(' + JSON.stringify(selector) + ')?.offsetWidth')
      await panel.click(selector)
      await panel.wait('document.querySelector("#chat-tab-badge").textContent.includes("指定")')
      await panel.evaluate('document.querySelector("#chat-input").value="/apply"')
      await panel.click('#chat-send')
      await panel.wait('!!document.querySelector(".flow-inputs[open]")')
      expect(await panel.evaluate('document.querySelector(".flow-inputs").innerText')).toContain('指定标签页')
    }
    await prepare()
    await second.evaluate('location.hash = "changed"')
    await second.wait('location.hash === "#changed"')
    await panel.click('.flow-inputs button[type=submit]')
    await panel.wait('document.querySelector("#chat-messages").innerText.includes("目标页面")')
    expect(await second.evaluate('document.querySelector("#apply").innerText')).toBe('0')
    expect(await page.evaluate('document.querySelector("#apply").innerText')).toBe('0')
    await prepare()
    await panel.click('.flow-inputs button[type=submit]')
    await panel.wait('!!document.querySelector(".flow-strip.is-done")')
    expect(await second.evaluate('document.querySelector("#apply").innerText')).toBe('1')
    expect(await page.evaluate('document.querySelector("#apply").innerText')).toBe('0')
  })
}, 25_000)

it.skipIf(!chrome)('stops the actual panel agent, releases just its starting tab and leaves the other attachment intact', async () => {
  const agents = vi.spyOn(agentRegistry, 'listDetectedAgents').mockResolvedValue([{
    id: 'waiting', name: 'Test Agent', protocol: 'jsonl', command: process.execPath, available: true, builtin: false,
    supportsResume: false, supportsPermissions: false,
  }])
  try {
    await withPanel(async ({ panel, daemon, page, url }) => {
      await agentRegistry.saveCustomAgentAdapter({
        id: 'waiting', name: 'Test Agent', protocol: 'jsonl', command: process.execPath,
        args: [path.join(import.meta.dirname, 'fixtures/panel-flow-agent.mjs'), url.split('?')[0], '{{prompt}}'],
      })
      const ctx = daemon.createToolContext()
      const manager = ctx.getManager(ctx.listClients()[0].clientId)
      const other = await manager.openTab({ url: url + '-other', active: false })
      await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:update-config",patch:{language:"zh"}})')
      await panel.wait('document.querySelector("#chat-agent").value === "waiting" && !!document.querySelector(".quick-chip")')
      await panel.evaluate('document.querySelector("#chat-input").value = "Read the page and wait for takeover"')
      await panel.click('#chat-send')
      await panel.wait('!!document.querySelector("#tab-activity.has-dot")')
      await panel.click('#tab-activity')
      await panel.wait('document.querySelector(".agent-task .task-log")?.textContent.includes("snapshot")')
      expect(await panel.evaluate('!!document.querySelector(".agent-task progress")')).toBe(false)
      expect(await panel.evaluate('document.querySelector(".agent-task").innerText')).not.toMatch(/private-query|snapshot|browser_/)
      await panel.click('.agent-takeover')
      await panel.wait('!!document.querySelector(".panel-dialog[open] [data-choice=confirm]")')
      await panel.click('.panel-dialog[open] .flow-cancel')
      await panel.wait('!document.querySelector(".panel-dialog")')
      expect(await panel.evaluate('!!document.querySelector(".agent-task.is-running")')).toBe(true)
      await panel.click('.agent-takeover')
      await panel.click('.panel-dialog[open] [data-choice=confirm]')
      await panel.wait('document.querySelector(".agent-task.is-stopped")?.innerText.includes("已交还起始页")')
      await panel.wait('document.querySelector("#sp-tabs-count").textContent === "1"')
      const attached = await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:get-state"}).then(s=>s.attachedTabs.map(t=>t.tabId))')
      expect(attached).toEqual([other.tabId])
      expect(await page.evaluate('document.querySelector("#apply").innerText')).toBe('0')
      await panel.click('#tabs-heading')
      await panel.click('.controlled-focus')
      await page.wait('document.visibilityState === "hidden"')
      await panel.click('.controlled-tab button:not(.controlled-focus)')
      await panel.wait('document.querySelector("#sp-tabs-count").textContent === "0"')
      expect(await panel.evaluate('!!document.querySelector(".panel-dialog[open]")')).toBe(false)
    })
  } finally {
    agents.mockRestore()
  }
}, 24_000)

it.skipIf(!chrome)('previews window groups, rejects a stale plan and undoes only its unmodified groups', async () => {
  await withPanel(async ({ panel, url }) => {
    await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:update-config",patch:{language:"zh"}})')
    const pages = await panel.evaluate(`(async () => {
      const create = (n, pinned = false) => chrome.tabs.create({url:${JSON.stringify(url)} + n, active:false, pinned}).then(t => t.id)
      const selected = await create('selected')
      const pinned = await create('pinned', true)
      const grouped = await create('manually-grouped')
      const group = await chrome.tabs.group({tabIds:[grouped]})
      await chrome.tabGroups.update(group,{title:"My existing group"})
      return { selected, pinned, grouped, group }
    })()`) as { selected: number; pinned: number; grouped: number; group: number }
    const groupOf = (id: number) => panel.evaluate('chrome.tabs.get(' + id + ').then(t => t.groupId)')
    const open = async () => {
      await panel.click('#chat-add')
      await panel.wait('document.querySelector("#sp-organize-tabs")?.offsetWidth')
      await panel.click('#sp-organize-tabs')
      await panel.wait('document.querySelector(".group-preview[open]")?.offsetWidth')
      expect(await panel.evaluate('document.querySelectorAll(".group-preview[open] .group-summary p").length')).toBe(2)
    }
    const close = async () => {
      await panel.click('.panel-dialog[open] .flow-cancel')
      await panel.wait('!document.querySelector(".panel-dialog")')
    }
    await panel.wait('chrome.tabs.query({currentWindow:true}).then(tabs=>tabs.every(t=>t.status==="complete"))')
    await open()
    expect(await groupOf(pages.selected)).toBe(-1)
    await close()
    await open()
    await panel.evaluate('chrome.tabs.update(' + pages.selected + ',{pinned:true})')
    await panel.click('.group-preview[open] [data-choice=group]')
    await panel.wait('document.querySelector(".panel-dialog[open] h2")?.innerText.includes("未完成")')
    expect(await groupOf(pages.selected)).toBe(-1)
    await close()
    await panel.evaluate('chrome.tabs.update(' + pages.selected + ',{pinned:false})')
    for (const renamed of [false, true]) {
      await open()
      await panel.click('.group-preview[open] [data-choice=group]')
      await panel.wait('!!document.querySelector(".panel-dialog[open] [data-choice=undo]")')
      const id = await groupOf(pages.selected)
      expect(id).not.toBe(-1)
      if (renamed) await panel.evaluate('chrome.tabGroups.update(' + id + ',{title:"Keep me"})')
      await panel.click('.panel-dialog[open] [data-choice=undo]')
      await panel.wait('document.querySelector(".panel-dialog[open] p")?.textContent.includes("已撤销")')
      expect(await groupOf(pages.selected)).toBe(renamed ? id : -1)
      expect(await groupOf(pages.pinned)).toBe(-1)
      expect(await groupOf(pages.grouped)).toBe(pages.group)
      await close()
    }
  })
}, 20_000)

it.skipIf(!chrome)('manages an eight-step flow from its collapsed row without replaying or overwriting saved inputs', async () => {
  await withPanel(async ({ panel, browser, url, page }) => {
    const steps = [{ action: 'navigate', url }, { action: 'fill', target: '#notes', value: 'ordinary note' },
      ...Array.from({ length: 6 }, () => ({ action: 'click', target: '#apply' }))]
    const saved = await saveShortcut({ name: '1', steps })
    await saveShortcut({ name: '0', steps: [{ action: 'click', target: '#apply' }] })
    await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:update-config",patch:{language:"zh"}})')
    const row = '.flow-entry:nth-child(2) '
    await panel.click('#tab-workflows')
    await panel.wait('document.querySelectorAll(".flow-entry").length === 2')
    expect(await panel.evaluate('document.querySelector("#wf-shortcuts-list").textContent')).not.toMatch(/ordinary note|private-query/)
    await panel.click(row + '.flow-more')
    await panel.click(row + '.flow-rename')
    await panel.wait('document.querySelector(".manage-flow[open]")?.offsetWidth')
    await panel.evaluate('(() => {const i = document.querySelector(".flow-rename-input"); i.value = "我的核对任务"; i.dispatchEvent(new Event("input", { bubbles: true }))})()')
    await panel.click('.flow-rename-save')
    await panel.wait('document.querySelector(".flow-entry:nth-child(2) strong").innerText.includes("我的核对任务")')
    await panel.click(row + '.flow-more')
    await panel.click(row + '.flow-pin')
    await panel.wait('document.querySelector(".flow-entry:first-child .flow-pinned")?.offsetWidth')
    await panel.evaluate('window.oldPanel = true')
    await browser.send('Page.reload', {}, panel.sessionId)
    await panel.wait('!window.oldPanel && document.querySelector("#sp-status.on")')
    await panel.click('#tab-workflows')
    await panel.wait('document.querySelector(".flow-entry:first-child .flow-pinned")?.offsetWidth')
    expect(await panel.evaluate('document.querySelector(".flow-entry strong").innerText')).toContain('我的核对任务')
    const begin = async () => {
      await panel.click('.flow-more')
      await panel.wait('document.querySelector(".flow-menu:popover-open .wf-del-sc")?.offsetWidth')
      await panel.click('.flow-menu:popover-open .wf-del-sc')
      await panel.wait('document.querySelector(".flow-confirm-delete")?.offsetWidth')
      expect(await panel.evaluate('document.querySelector(".manage-flow").innerText')).toContain('/1')
    }
    await begin()
    await panel.click('.flow-cancel-delete')
    expect((await listShortcuts()).find(s => s.name === '1')).toEqual(saved)
    await begin()
    const updated = await saveShortcut({ name: '1', description: '新版本', steps })
    await panel.click('.flow-confirm-delete')
    await panel.wait('document.querySelector("#wf-shortcuts-list .flow-note.is-error")?.textContent.includes("删除失败")')
    expect((await listShortcuts()).find(s => s.name === '1')).toEqual(updated)
    await panel.click('#tab-workflows')
    await panel.wait('document.querySelector(".flow-entry:nth-child(2) strong").innerText.includes("新版本")')
    await panel.click(row + '.flow-more')
    await panel.click('.flow-menu:popover-open .wf-del-sc')
    await panel.click('.flow-confirm-delete')
    await panel.wait('document.querySelectorAll(".flow-entry").length === 1')
    expect((await listShortcuts()).map(s => s.name)).toEqual(['0'])
    expect(await page.evaluate('document.querySelector("#apply").innerText')).toBe('0')
  })
}, 20_000)

it.skipIf(!chrome)('edits suggestions without sending, targets a chosen tab once and omits optional page context', async () => {
  const agents = vi.spyOn(agentRegistry, 'listDetectedAgents').mockResolvedValue([{
    id: 'panel-test', name: 'Test Agent', protocol: 'jsonl', command: 'test', available: true, builtin: false,
    supportsResume: false, supportsPermissions: false,
  }])
  const run = vi.spyOn(agentRegistry.AgentRunner.prototype, 'runChat').mockImplementation(async (req, emit) => {
    const runId = req.runId!
    emit({ type: 'done', text: 'Done', runId })
    return { runId, text: 'Done', ok: true }
  })
  try {
    await withPanel(async ({ browser, panel, url }) => {
      const draft = () => panel.evaluate('document.querySelector("#chat-input").value')
      await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:update-config",patch:{language:"zh"}})')
      await panel.wait('document.querySelectorAll(".quick-chip").length === 3 && document.documentElement.lang==="zh-CN"')
      await panel.click('.quick-chip')
      const first = await draft()
      expect(first).toMatch(/总结/)
      await panel.click('.quick-chip[data-q="1"]')
      await panel.wait('!!document.querySelector(".draft-choice[open]")')
      await panel.click('.draft-choice[open] .flow-cancel')
      await panel.wait('!document.querySelector(".draft-choice")')
      expect(await draft()).toBe(first)
      await panel.click('.quick-chip[data-q="1"]')
      await panel.click('.draft-choice[open] [data-choice="append"]')
      await panel.wait('document.querySelector("#chat-input").value.includes("链接")')
      expect(await draft()).toContain(first + '\n')
      await panel.click('.quick-chip[data-q="2"]')
      await panel.click('.draft-choice[open] [data-choice="replace"]')
      await panel.wait('document.querySelector("#chat-input").value.includes("表格")')
      expect(await draft()).not.toContain(first)
      expect(run).not.toHaveBeenCalled()

      const initial = await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:get-active-tab-context"}).then(t=>t.tabId)')
      const id = await panel.evaluate('chrome.tabs.create({active:false,url:' + JSON.stringify(url + '-other') + '}).then(t=>t.id)')
      await panel.wait('chrome.tabs.get(' + id + ').then(tab => tab.status === "complete")')
      await panel.click('#chat-ctx-toggle')
      const select = '.choose-page[open] [data-choice="' + id + '"]'
      await panel.wait('document.querySelector(' + JSON.stringify(select) + ')?.offsetWidth')
      await panel.click(select)
      await panel.wait('document.querySelector("#chat-tab-badge").textContent.includes("指定")')
      await panel.click('#chat-send')
      await expect.poll(() => run.mock.calls.length).toBe(1)
      expect(run.mock.calls[0][0].activeTab?.tabId).toBe(id)
      await panel.wait('document.querySelector("#chat-send.primary")')
      await panel.wait('!document.querySelector("#chat-tab-badge").textContent.includes("指定")')
      await panel.click('#chat-ctx-toggle')
      await panel.wait('!!document.querySelector(".choose-page[open] [data-choice=omit]")')
      await panel.click('.choose-page[open] [data-choice=omit]')
      await panel.wait('document.querySelector("#chat-ctx-toggle").innerText.includes("未附带")')
      await panel.evaluate('document.querySelector("#chat-input").value="Check timing"')
      await panel.click('#chat-send')
      await expect.poll(() => run.mock.calls.length).toBe(2)
      expect(run.mock.calls[1][0].activeTab).toEqual({ tabId: initial })
      expect(run.mock.calls[1][0].includePageContext).toBe(false)
      await panel.wait('document.querySelector("#chat-send.primary")')
      await panel.click('#tab-activity')
      expect(await panel.evaluate('document.querySelector(".agent-task h2").innerText')).toBe('Check timing')
      expect(await panel.evaluate('document.querySelectorAll(".flow-history-row").length')).toBe(1)
      await panel.click('.task-back')
      expect(await panel.evaluate('document.querySelectorAll(".flow-history-row").length')).toBe(2)
      await panel.click('.flow-history-row')
      await panel.click('.task-chat')
      await panel.wait('document.querySelector("#tab-chat.active")')
      await browser.send('Emulation.setDeviceMetricsOverride', { width: 310, height: 600, deviceScaleFactor: 1, mobile: false }, panel.sessionId)
      await panel.click('[data-for-select=chat-history]')
      await panel.wait('document.querySelector("[data-menu-for=chat-history]")?.offsetWidth')
      await saveShortcut({ name: 'history-test', steps: [{ action: 'click', target: '#apply' }] })
      await panel.click('#tab-workflows')
      await panel.wait('!!document.querySelector(".wf-run-sc:enabled")')
      await panel.click('.wf-run-sc')
      await panel.wait('!!document.querySelector(".flow-task.is-done")')
      await panel.wait('chrome.storage.session.get("browserpilot_tasks_v1").then(d=>d.browserpilot_tasks_v1?.length===3)')
      const summaries = await panel.evaluate('chrome.storage.session.get("browserpilot_tasks_v1")')
      expect(JSON.stringify(summaries)).not.toMatch(/Check timing|private-query|#apply/)
      await panel.evaluate('window.beforeReload = true')
      await browser.send('Page.reload', {}, panel.sessionId)
      await panel.wait('!window.beforeReload && document.querySelector("#sp-status.on")')
      await panel.click('#tab-activity')
      await panel.wait('document.querySelectorAll(".task-summary").length===3')
      expect(await panel.evaluate('document.querySelector("#wf-history").innerText')).toMatch(/history-test/)
      await panel.click('.task-summary[data-source="chat"] summary')
      await panel.click('.task-summary[open] .task-chat')
      await panel.wait('document.querySelector("#tab-chat.active") && document.querySelector("#chat-messages").innerText.includes("Check timing")')
    })
  } finally {
    run.mockRestore()
    agents.mockRestore()
  }
}, 25_000)

it.skipIf(!chrome)('fits the group controls in the popup and refreshes renamed groups', async () => {
  await withPanel(async ({ browser, daemon, panel, url }) => {
    const ctx = daemon.createToolContext()
    const manager = ctx.getManager(ctx.listClients()[0].clientId)
    const created = await manager.openTab({ url: url + '-new', active: false })
    const groupId = (await manager.listTabs()).find(t => t.tabId === created.tabId)?.groupId
    const popupUrl = await panel.evaluate('chrome.runtime.getURL("popup.html")')
    const { targetId } = await browser.send<{ targetId: string }>('Target.createTarget', { url: popupUrl })
    const popup = await attach(browser, targetId)
    await browser.send('Emulation.setDeviceMetricsOverride', {
      width: 320, height: 560, deviceScaleFactor: 1, mobile: false,
    }, popup.sessionId)
    await popup.wait('document.querySelector(".tab-group-pill")?.textContent === "browserpilot"')
    for (const language of ['en', 'zh-CN']) {
      if (await popup.evaluate('document.documentElement.lang') !== language) await popup.click('#btn-lang')
      await popup.wait('document.documentElement.lang === ' + JSON.stringify(language))
      expect(await popup.evaluate('Array.from(document.querySelectorAll("#lbl-groups,.tab-group-pill")).every(el => el.clientWidth >= el.scrollWidth)')).toBe(true)
    }
    await panel.evaluate('chrome.tabGroups.update(' + groupId + ', {title: "My work"})')
    await popup.wait('document.querySelector(".tab-group-pill")?.textContent === "My work"')
  })
}, 20_000)

it.skipIf(!chrome)('keeps primary actions and checked switches legible in both monochrome themes', async () => {
  await withPanel(async ({ browser, panel }) => {
    const url = await panel.evaluate('chrome.runtime.getURL("popup.html")') as string
    const { targetId } = await browser.send<{ targetId: string }>('Target.createTarget', { url })
    const popup = await attach(browser, targetId)
    await popup.wait('document.querySelector("#status-dot.on")')
    await panel.click('#tab-security')
    await panel.click('#sec-approval-heading')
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
    await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:update-config",patch:{autoRelease:false}})')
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
    expect(await panel.evaluate('document.querySelector(".previous-checks").open')).toBe(false)
    await panel.click('.previous-checks summary')
    expect(await panel.evaluate('document.querySelector(".previous-checks").innerText')).toMatch(/文字不匹配|Text did not match/)
    await panel.click('.task-back')
    expect(await panel.evaluate('document.querySelectorAll(".flow-history-row").length')).toBe(1)
    await panel.click('.flow-history-row.is-done')
    await panel.wait('document.querySelector(".flow-task.is-done .flow-retry")?.offsetWidth')
    await panel.click('.flow-retry')
    expect(await page.evaluate(clicks)).toBe('1')
    await panel.click('.flow-confirm-run')
    await panel.wait('document.querySelector(".flow-task.is-done .flow-meter")?.innerText.includes("3 / 3")')
    expect(await page.evaluate(clicks)).toBe('2')
    expect(await second.evaluate(clicks)).toBe('0')
    await panel.click('#tab-activity')
    await panel.click('.task-back')
    expect(await panel.evaluate('document.querySelectorAll(".flow-history-row").length')).toBe(2)
    await panel.click('#sp-more')
    await panel.wait('document.querySelector("#sp-detach-all:enabled")?.offsetWidth')
    await panel.click('#sp-detach-all')
    await panel.wait('document.querySelector("#detach-dialog")?.open')
    await panel.click('#detach-cancel')
    await panel.wait('!document.querySelector("#detach-dialog").open')
    expect(await panel.evaluate('Number(document.querySelector("#sp-tabs-count").textContent)')).toBeGreaterThan(0)
    expect(await panel.evaluate('document.querySelector("#activity-log").open')).toBe(false)
    await panel.click('#feed-heading')
    const feed = await panel.evaluate('document.querySelector("#sp-feed").innerText')
    expect(feed).not.toContain('extension.logActivity')
    expect(feed).toMatch(/核对文字|Check text/)
    expect(await panel.evaluate('document.querySelector("#sp-tabs").innerText')).not.toContain('private-query')
    await panel.click('#tab-workflows')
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

it.skipIf(!chrome)('offers the local example only in Flows and repairs it without saving a shortcut', async () => {
  await withPanel(async ({ browser, page, panel }) => {
    const checkChat = async () => {
      await panel.wait('document.querySelector(".chat-welcome h2")?.offsetWidth')
      expect(await panel.evaluate('document.querySelector("#chat-messages").textContent')).not.toMatch(
        /松屿商店|Pine Isle|运行本地示例|Run local demo|3 笔待处理订单|3 pending orders/i,
      )
      expect(await panel.evaluate('document.querySelectorAll("#chat-messages .wf-open-demo, .chat-open-demo").length')).toBe(0)
    }
    await checkChat()
    if (await panel.evaluate('document.documentElement.lang === "en"')) await switchLanguage(panel, '#tab-chat')
    await panel.click('#tab-workflows')
    await panel.wait('document.querySelector(".wf-open-demo:enabled")?.textContent.includes("运行本地示例")')
    await panel.click('.wf-open-demo')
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
    await switchLanguage(panel, '#tab-activity')
    await panel.wait('document.querySelector(".flow-task .flow-practice")?.innerText.includes("Click")')
    expect(await panel.evaluate('document.querySelector(".flow-practice").innerText')).toContain('修正角标')
    await switchLanguage(panel, '#tab-activity')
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
    await panel.click('#feed-heading')
    const activity = await panel.evaluate('document.getElementById("sp-main").innerText')
    const marker = target.url.split('/orders/')[1]
    expect(activity).not.toContain(marker)
    expect(activity).toContain('/orders/…')
    const details = await panel.evaluate('chrome.runtime.sendMessage({ type: "browserpilot:get-state" }).then(s => s.recentActivity.map(e => e.detail))')
    expect(JSON.stringify(details)).not.toContain(marker)
    expect(activity).not.toContain('待处理 4 笔')
    expect(activity).not.toMatch(/bridge\.ready|open_tab|tabs\.create|tab\.attach|AI 实时操作/)
    expect(activity).toContain('打开标签页')
    await panel.click('.flow-return')
    await page.wait('document.visibilityState === "visible"')
    await panel.wait('document.querySelector(".flow-focus") && !document.querySelector(".flow-return")')
    expect(await page.evaluate('document.querySelector("#apply").textContent')).toBe('0')
    await panel.click('#tab-chat')
    await checkChat()
    await panel.click('#tab-activity')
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
    await switchLanguage(panel, '#tab-chat')
    await checkChat()
    await panel.click('#tab-workflows')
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
      await panel.click('#tab-workflows')
      await panel.click('#sp-pause')
      await panel.wait('document.querySelector(".wf-open-demo:disabled")')
      await panel.click('#sp-pause')
      await panel.wait('document.querySelector(".wf-open-demo:enabled")')
      await panel.click('#tab-chat')
      await panel.click('.welcome-agents')
      await panel.wait('document.querySelector("#sec-agents-drawer[open] #wf-agent-id")?.offsetWidth')
      await panel.wait('document.querySelector("#sec-host").textContent === "127.0.0.1"')
      expect(await panel.evaluate('!!document.querySelector("#sec-site-enabled:enabled:checked")')).toBe(true)
      await panel.click('#sec-site-access-heading')
      await panel.wait('document.querySelector("#sec-blocked-input").offsetWidth > 0')
      await panel.evaluate('document.getElementById("sec-blocked-input").value = "127.0.0.1"')
      await panel.click('#sec-blocked-add')
      await panel.wait('document.querySelector("#sec-blocked-chips [data-remove]")')
      expect(await panel.evaluate('!!document.querySelector("#sec-site-enabled:enabled:not(:checked)")')).toBe(true)
      await panel.click('#tab-workflows')
      await panel.click('.wf-open-demo')
      await panel.wait('document.querySelector(".flow-demo-error")?.innerText.includes("127.0.0.1")')
      expect(await panel.evaluate('document.querySelector("#chat-messages").textContent')).not.toContain('127.0.0.1')
      expect((await browser.targets()).some((t) => t.url.includes('/orders/'))).toBe(false)
      await panel.click('#tab-security')
      await panel.click('#sec-blocked-chips [data-remove]')
      await panel.wait('!document.querySelector("#sec-blocked-chips [data-remove]")')
      await panel.wait('document.querySelector("#sec-site-enabled:enabled:checked")')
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
      await panel.wait('document.querySelector("#sp-status.on") && document.querySelector(".welcome-agents")')
      await panel.wait('document.querySelector("#chat-input").offsetHeight > 0')
      expect(await panel.evaluate('document.querySelector("#chat-input").value')).toBe('keep my draft')
      const { targetId } = await browser.send<{ targetId: string }>('Target.createTarget', { url: 'chrome://version/' })
      const restricted = await attach(browser, targetId)
      await restricted.wait('document.readyState === "complete" && document.visibilityState === "visible"')
      await panel.wait('chrome.runtime.sendMessage({type:"browserpilot:get-active-tab-context"}).then(tab => !tab)')
      await panel.click('#tab-security')
      await panel.wait('document.querySelector("#sec-site-enabled:disabled:not(:checked)") && !document.querySelector("#sec-policy").textContent')
      await panel.click('#tab-workflows')
      await panel.wait('document.querySelector(".wf-open-demo:enabled")?.offsetWidth')
      await panel.click('.wf-open-demo')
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
