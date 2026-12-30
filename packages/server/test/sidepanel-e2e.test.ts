import { spawn } from 'node:child_process'
import { once } from 'node:events'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { expect, it, vi } from 'vitest'
import * as agentRegistry from '../src/agent/index.js'
import { writeDaemonRuntimeInfo } from '../src/config.js'
import { monoContrast } from '../../../scripts/test-contrast.js'
import { poll } from '../../extension/test/helpers/browser-cdp.js'
import { DaemonClient, executeTool, listShortcuts, saveShortcut } from '../src/index.js'
import { runCli } from './helpers/cli.js'
import { attach, chrome, clickCardButton, setPanelLanguage, switchLanguage, withPanel } from './helpers/sidepanel.js'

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
    await panel.fill('#sp-opt-groups', 'off')
    await stored('groupTabs', false)
    await panel.click('#sec-approval summary')
    await panel.click('#appr-off')
    await stored('approvalMode', 'off')
    await browser.send('Page.reload', {}, panel.sessionId)
    await panel.wait('document.querySelector("#sp-status.on") && !document.querySelector("#tab-security.active")')
    await panel.click('#tab-security')
    await panel.wait('document.querySelector("#sec-site-enabled:enabled:checked")')
    expect(await panel.evaluate('document.querySelectorAll("#security-section .switch-input:checked").length')).toBe(1)
    expect(await panel.evaluate('document.querySelector("#sp-opt-groups").value')).toBe('off')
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
        await panel.fill('#chat-input', 'Message ' + n)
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
      const chooseInput = (mode: string) => panel.evaluate(`(() => {
        const select = document.querySelector('.save-flow .flow-param select')
        select.value = ${JSON.stringify(mode)}
        select.dispatchEvent(new Event('change'))
      })()`)
      await chooseInput('fixed')
      await panel.wait('!!document.querySelector(".save-flow .flow-param input")')
      await write('.save-flow .flow-param input', 'discard this')
      await chooseInput('today')
      await panel.wait('!!document.querySelector(".save-flow .flow-param time")')
      expect(await panel.evaluate('document.querySelector(".save-flow .flow-param input")')).toBeNull()
      await chooseInput('ask')
      await panel.wait('!document.querySelector(".save-flow .flow-param time")')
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

it.skipIf(!chrome)('keeps a panel conversation in its group across fresh agent processes after other work finishes', async () => {
  const list = vi.spyOn(agentRegistry, 'listDetectedAgents').mockResolvedValue([{
    id: 'example', name: 'Example', protocol: 'jsonl', command: process.execPath, available: true,
    builtin: false, supportsResume: false, supportsPermissions: false,
  }])
  try {
    await withPanel(async ({ daemon, panel, url }) => {
      await agentRegistry.saveCustomAgentAdapter({
        id: 'example', name: 'Example', protocol: 'jsonl', command: process.execPath,
        args: [path.join(import.meta.dirname, 'fixtures/panel-flow-agent.mjs'), url, '{{prompt}}', 'group-check'],
      })
      const manager = daemon.getManager()
      const other = await manager.openTab({ url: url + '-other', active: false })
      const send = async (text: string, check: string) => {
        await panel.fill('#chat-input', text)
        await panel.click('#chat-send')
        await panel.wait('document.querySelector("#chat-section").innerText.includes("Opened ' + check + '") && !document.querySelector("#chat-send").classList.contains("danger")')
        return poll(async () => (await manager.listTabs()).find(t => t.url === url + '&check=' + check && !t.attached), 'released chat tab')
      }
      await panel.wait('document.querySelector("#chat-agent").value==="example"')
      await setPanelLanguage(panel, 'zh')
      const first = await send('请帮我配置运营视图', 'one')
      expect(first.groupId).toBeDefined()
      expect(first.groupTitle).toBe('运营视图配置')
      expect(first.groupId).not.toBe((await manager.listTabs()).find(t => t.tabId === other.tabId)!.groupId)
      await manager.getTransport().detachTab(other.tabId)
      const next = await send('Recheck this view', 'two')
      expect(next.groupId).toBe(first.groupId)
      expect(next.groupTitle).toBe('运营视图配置')
    })
  } finally { list.mockRestore() }
}, 25_000)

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
        await panel.fill('#chat-input', text)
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
        await panel.fill('#chat-input', text)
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

it.skipIf(!chrome)('reuses an idle exact page without reloading its draft, moving it or claiming it for cleanup', async () => {
  await withPanel(async ({ browser, daemon, page, panel, url }) => {
    const ctx = daemon.createToolContext()
    const manager = ctx.getManager(ctx.listClients()[0].clientId)
    const original = (await manager.listTabs()).find(t => t.url === url)!
    await page.fill('#notes', 'unfinished')
    // Release the fixture's own CDP session. A DevTools target is not idle.
    await browser.send('Target.detachFromTarget', { sessionId: page.sessionId })
    const draft = async () => (await manager.getOrAttachTab(original.tabId)).locator('#notes').inputValue()
    const open = (target: string) => executeTool(ctx, 'browser_open_tab', { url: target, background: true })
    const result = await open(url)
    expect(result.isError).toBeFalsy()
    expect(result.meta).toMatchObject({ tabId: original.tabId, reused: true })
    expect(result.structuredContent).toMatchObject({ tabId: original.tabId, reused: true })
    for (let i = 0; i < 3; i++) {
      expect((await open(url)).meta).toMatchObject({ tabId: original.tabId, reused: true })
    }
    expect((await manager.listTabs()).filter(t => t.url === url)).toHaveLength(1)
    expect(await panel.evaluate('chrome.tabGroups.query({})')).toHaveLength(0)
    expect(await draft()).toBe('unfinished')
    const cleanup = await manager.endTurn({ closeOpenedTabs: true })
    expect(cleanup.closedTabIds).toEqual([])
    expect((await manager.listTabs()).find(t => t.tabId === original.tabId)).toMatchObject({ attached: false, url })
    expect((await open(url)).meta).toMatchObject({ tabId: original.tabId, reused: true })
    const other = await open(url + '&view=other')
    expect(other.meta?.tabId).not.toBe(original.tabId)
    expect((await manager.listTabs()).find(t => t.tabId === other.meta?.tabId)?.groupTitle).toBe('browserpilot')
    expect(await draft()).toBe('unfinished')
  })
}, 20_000)

it.skipIf(!chrome)('continues a page observed by this session without taking another session’s tab', async () => {
  await withPanel(async ({ browser, daemon, page, url }) => {
    const ctx = daemon.createToolContext()
    const manager = daemon.getManager()
    const original = (await manager.listTabs()).find(t => t.url === url)!
    await browser.send('Target.detachFromTarget', { sessionId: page.sessionId })
    const observe = await executeTool(ctx, 'browser_snapshot', { tabId: original.tabId, sessionId: 'review' })
    expect(observe.isError).toBeFalsy()
    const open = (sessionId: string) => executeTool(ctx, 'browser_open_tab', { url, sessionId, background: true })
    expect((await open('review')).meta).toMatchObject({ tabId: original.tabId, reused: true })
    const other = await open('elsewhere')
    expect(other.meta).toMatchObject({ reused: false })
    expect(other.meta?.tabId).not.toBe(original.tabId)
    expect((await open('review')).meta).toMatchObject({ tabId: original.tabId, reused: true })
    expect((await manager.listTabs()).find(t => t.tabId === original.tabId)?.groupId).toBeUndefined()
  })
}, 20_000)

it.skipIf(!chrome)('keeps cleanup ownership only for new pages still in the same turn', async () => {
  await withPanel(async ({ daemon, url }) => {
    const ctx = daemon.createToolContext()
    const manager = daemon.getManager()
    const open = (view: string) => executeTool(ctx, 'browser_open_tab', { url: url + '&view=' + view, background: true })
    const created = await open('temporary')
    const released = await open('saved')
    await manager.getTransport().detachTab(released.meta!.tabId as number)
    expect((await open('saved')).meta).toMatchObject({ tabId: released.meta?.tabId, reused: true })
    expect((await open('temporary')).meta).toMatchObject({ tabId: created.meta?.tabId, reused: true })
    const result = await manager.endTurn({ closeOpenedTabs: true })
    expect(result.closedTabIds).toEqual([created.meta?.tabId])
    expect(result.detachedTabIds).toContain(released.meta?.tabId)
    expect((await manager.listTabs()).some(t => t.tabId === released.meta?.tabId)).toBe(true)
  })
}, 20_000)

it.skipIf(!chrome)('never creates another copy to resolve ambiguous drafts or moves a matching manual group', async () => {
  await withPanel(async ({ daemon, panel, url }) => {
    const ctx = daemon.createToolContext()
    const link = url + '&view=drafts'
    const create = () => panel.evaluate(`chrome.tabs.create({url:${JSON.stringify(link)},active:false}).then(t=>t.id)`) as Promise<number>
    const first = await create()
    const second = await create()
    await panel.wait(`chrome.tabs.query({currentWindow:true}).then(ts=>ts.filter(t=>t.url===${JSON.stringify(link)}&&t.status==='complete').length===2)`)
    const manual = await panel.evaluate(`chrome.tabs.group({tabIds:[${first}]}).then(id=>chrome.tabGroups.update(id,{title:'My docs'})).then(g=>g.id)`)
    const open = () => executeTool(ctx, 'browser_open_tab', { url: link, background: true })
    const ambiguous = await open()
    expect(ambiguous.isError).toBe(true)
    expect(ambiguous.content[0].text).toMatch(/multiple.*tab/i)
    const manager = daemon.getManager()
    expect((await manager.listTabs()).filter(t => t.url === link)).toHaveLength(2)
    await panel.evaluate(`chrome.tabs.update(${first}, { active: true })`)
    expect((await open()).meta).toMatchObject({ tabId: first, reused: true })
    await manager.endTurn({ closeOpenedTabs: true })
    const tabs = await manager.listTabs()
    expect(tabs.find(t => t.tabId === first)).toMatchObject({ groupId: manual, groupTitle: 'My docs', attached: false })
    expect(tabs.find(t => t.tabId === second)?.groupId).toBeUndefined()
  })
}, 20_000)

it.skipIf(!chrome)('keeps busy sessions, pinned tabs and other windows out of idle page matching', async () => {
  await withPanel(async ({ daemon, panel, url }) => {
    const ctx = daemon.createToolContext()
    const manager = daemon.getManager()
    const link = url + '&view=work'
    const open = async (sessionId: string) => {
      const result = await executeTool(ctx, 'browser_open_tab', { url: link, background: true, sessionId })
      expect(result.isError, result.content[0].text).toBeFalsy()
      return result.structuredContent!
    }
    const first = await open('a')
    const other = await open('b')
    expect(other.tabId).not.toBe(first.tabId)
    expect(await open('a')).toMatchObject({ tabId: first.tabId, reused: true })
    const source = (await manager.listTabs()).find(t => t.tabId === first.tabId)!
    expect(source.groupId).toBeDefined()
    const parallel = (await manager.listTabs()).find(t => t.tabId === other.tabId)!
    expect(parallel.groupId).toBeDefined()
    expect(parallel.groupId).not.toBe(source.groupId)
    expect(parallel.groupTitle).not.toBe(source.groupTitle)
    const follow = await executeTool(ctx, 'browser_open_tab', { url: link + '&check=1', background: true, sessionId: 'a' })
    expect((await manager.listTabs()).find(t => t.tabId === follow.meta?.tabId)?.groupId).toBe(source.groupId)
    await manager.getTransport().detachTab(first.tabId!)
    await panel.evaluate(`chrome.tabs.update(${first.tabId}, {pinned:true})`)
    const next = await open('a')
    expect(next.reused).toBe(false)
    expect((await manager.listTabs()).find(t => t.tabId === next.tabId)?.groupId).toBe(source.groupId)
    const second = await panel.evaluate(`chrome.windows.create({focused:true,url:${JSON.stringify(url + '-other')}}).then(w=>w.id)`)
    await panel.wait('chrome.windows.getLastFocused().then(w => w.id === ' + second + ')')
    const isolated = await open('b')
    expect(isolated.reused).toBe(false)
    const tab = (await manager.listTabs()).find(t => t.tabId === isolated.tabId)!
    expect(tab.windowId).toBe(second)
    expect(tab.groupTitle).toBe(parallel.groupTitle)
    expect(tab.groupId).not.toBe(source.groupId)
  })
}, 30_000)

it.skipIf(!chrome)('links task names and stable page numbers across Chrome and the activity panel', async () => {
  await withPanel(async ({ daemon, panel, url }) => {
    const manager = daemon.getManager()
    const open = (sessionId: string, view: string) => manager.openTab({
      sessionId, url: url + '&view=' + view, active: false, reuse: true,
    })
    const a = await open('private-config', 'config')
    const b = await open('private-config', 'review')
    const c = await open('private-monitor', 'monitor')
    const tabs = await manager.listTabs()
    const title = (id: number) => tabs.find(tab => tab.tabId === id)?.groupTitle
    expect(title(a.tabId)).toBeTruthy()
    expect(title(b.tabId)).toBe(title(a.tabId))
    expect(title(c.tabId)).not.toBe(title(a.tabId))
    await panel.click('#tab-activity')
    const rows = 'Array.from(document.querySelectorAll("#controlled-tabs .controlled-group"), group => [' +
      'group.querySelector("h3 bdi").textContent, ...Array.from(group.querySelectorAll(".controlled-focus .page-mark"), el => el.textContent)])'
    await panel.wait('document.querySelectorAll("#controlled-tabs .controlled-focus .page-mark").length===3')
    expect(await panel.evaluate(rows)).toEqual(expect.arrayContaining([[title(a.tabId), '01', '02'], [title(c.tabId), '03']]))
    expect(await panel.evaluate('document.querySelector("#controlled-tabs").innerText')).not.toContain('private-')
    await manager.endTurn({ sessionId: 'private-config' })
    await panel.wait('document.querySelectorAll("#controlled-tabs .controlled-focus").length===1')
    expect((await open('private-config', 'review')).tabId).toBe(b.tabId)
    await panel.wait('document.querySelectorAll("#controlled-tabs .controlled-focus .page-mark").length===2')
    expect(await panel.evaluate(rows)).toEqual(expect.arrayContaining([[title(a.tabId), '02'], [title(c.tabId), '03']]))
  })
}, 25_000)

it.skipIf(!chrome)('reserves released groups for their task while they still contain pages', async () => {
  await withPanel(async ({ daemon, url, panel }) => {
    const manager = daemon.getManager()
    const ctx = daemon.createToolContext()
    const open = async (sessionId: string, suffix = '') => {
      const result = await executeTool(ctx, 'browser_open_tab', { sessionId, url: url + '&task=review' + suffix, background: true })
      expect(result.isError, result.content[0].text).toBeFalsy()
      return (await manager.listTabs()).find(t => t.tabId === result.meta?.tabId)!
    }
    const groups = () => panel.evaluate('chrome.tabGroups.query({}).then(gs=>gs.map(g=>g.color))')
    const [config, review] = await Promise.all([open('config'), open('review')])
    expect(config.groupId).not.toBe(review.groupId)
    expect(new Set(await groups() as string[]).size).toBe(2)
    await manager.endTurn()
    expect((await open('review')).tabId).toBe(review.tabId)
    expect((await open('config')).tabId).toBe(config.tabId)
    expect((await open('review', '&check=two')).groupId).toBe(review.groupId)
    await manager.endTurn()
    const next = await open('next', '&check=three')
    expect([config.groupId, review.groupId]).not.toContain(next.groupId)
    expect(await groups()).toHaveLength(3)
    expect((await open('config')).tabId).toBe(config.tabId)
    expect((await open('config', '&check=four')).groupId).toBe(config.groupId)
    expect((await manager.listTabs()).find(t => t.tabId === next.tabId)).toMatchObject({ groupId: next.groupId, attached: true })
  })
}, 25_000)

it.skipIf(!chrome)('keeps independent MCP connections separate while honoring shared explicit CLI and MCP sessions', async () => {
  await withPanel(async ({ daemon, url }) => {
    const { host, port, token } = daemon.getConfig()
    await writeDaemonRuntimeInfo(daemon.getConfig())
    const manager = daemon.getManager()
    const clients = [new Client({ name: 'config', version: '1' }), new Client({ name: 'review', version: '1' })]
    const open = async (client: Client, suffix: string, sessionId?: string) => {
      const result = await client.callTool({ name: 'browser_open_tab', arguments: { url: url + suffix, background: true, sessionId } })
      expect(result.isError).toBeFalsy()
      const { tabId } = result.structuredContent as { tabId: number }
      return (await manager.listTabs()).find(t => t.tabId === tabId)!
    }
    try {
      await Promise.all(clients.map(c => c.connect(new StreamableHTTPClientTransport(new URL(`http://${host}:${port}/mcp`), {
        requestInit: { headers: { Authorization: 'Bearer ' + token } },
      }))))
      const [first, other] = await Promise.all([open(clients[0], '-config'), open(clients[1], '-review')])
      expect(first.groupId).toBeDefined()
      expect(other.groupId).toBeDefined()
      expect(other.groupId).not.toBe(first.groupId)
      expect((await open(clients[1], '-recheck')).groupId).toBe(other.groupId)
      expect((await open(clients[0], '-config')).tabId).toBe(first.tabId)
      const filled = await clients[0].callTool({ name: 'browser_fill', arguments: {
        tabId: first.tabId, target: '#notes', value: 'unfinished test draft',
      } })
      expect(filled.isError).toBeFalsy()
      const secondCopy = await open(clients[1], '-config')
      expect(secondCopy.tabId).not.toBe(first.tabId)
      expect(secondCopy.groupId).toBe(other.groupId)
      expect(await (await manager.getOrAttachTab(secondCopy.tabId)).locator('#notes').inputValue()).toBe('')
      await manager.getTransport().detachTab(first.tabId)
      expect((await open(clients[0], '-config')).tabId).toBe(first.tabId)
      expect(await (await manager.getOrAttachTab(first.tabId)).locator('#notes').inputValue()).toBe('unfinished test draft')
      const exec = async (client: Client, code: string, sessionId?: string) => {
        const result = await client.callTool({ name: 'browser_exec', arguments: { code, sessionId } })
        expect(result.isError, JSON.stringify(result.content)).toBeFalsy()
        return (result.content as { text: string }[])[0].text
      }
      await exec(clients[0], "state.note='owner only'; return state.note")
      expect(await exec(clients[1], "return state.note ?? 'empty'")).toContain('empty')
      expect(await exec(clients[0], 'return state.note')).toContain('owner only')
      await exec(clients[0], "state.note='shared'; return state.note", 'shared-script')
      expect(await exec(clients[1], 'return state.note', 'shared-script')).toContain('shared')
      const cli = await runCli(process.env.BROWSERPILOT_HOME!, ['open', '--session', 'private-scope', url + '-cli', '--background', '--json'])
      expect(cli.code, cli.stderr).toBe(0)
      const fromCli = (await manager.listTabs()).find(t => t.tabId === JSON.parse(cli.stdout).tabId)!
      expect((await open(clients[0], '-cli-check', 'private-scope')).groupId).toBe(fromCli.groupId)
      expect(fromCli.groupTitle).not.toContain('private-scope')
    } finally {
      await Promise.all(clients.map(c => c.close()))
    }
  })
}, 25_000)

it.skipIf(!chrome)('groups separate Codex CLI and stdio processes by thread without sending raw thread IDs to Chrome', async () => {
  await withPanel(async ({ daemon, panel, url }) => {
    await writeDaemonRuntimeInfo(daemon.getConfig())
    const manager = daemon.getManager()
    const mcp = new Client({ name: 'config-check', version: '1' })
    const open = async (thread: string, view: string) => {
      vi.stubEnv('CODEX_THREAD_ID', thread)
      const result = await runCli(process.env.BROWSERPILOT_HOME!, ['open', url + view, '--background', '--json'])
      expect(result.code, result.stderr).toBe(0)
      return (await manager.listTabs()).find(t => t.tabId === JSON.parse(result.stdout).tabId)!
    }
    try {
      const first = await open('local-thread-config', '-orders')
      const other = await open('local-thread-login', '-sign-in')
      expect(first.groupId).toBeDefined()
      expect(other.groupId).toBeDefined()
      expect(first.groupId).not.toBe(other.groupId)
      expect((await open('local-thread-config', '-orders')).tabId).toBe(first.tabId)
      expect((await open('local-thread-config', '-verify')).groupId).toBe(first.groupId)
      const { host, port, token } = daemon.getConfig()
      await mcp.connect(new StdioClientTransport({
        command: process.execPath, args: [path.resolve(import.meta.dirname, '../dist/cli.js'), 'mcp'],
        env: {
          BROWSERPILOT_HOME: process.env.BROWSERPILOT_HOME!, BROWSERPILOT_DAEMON_URL: `http://${host}:${port}`,
          BROWSERPILOT_DAEMON_TOKEN: token, CODEX_THREAD_ID: 'local-thread-config',
        },
      }))
      const script = await runCli(process.env.BROWSERPILOT_HOME!, ['exec', '-e', "state.stage = 'configured'", '--json'])
      expect(script.code, script.stderr).toBe(0)
      const stage = await mcp.callTool({ name: 'browser_exec', arguments: { code: 'return state.stage' } })
      expect((stage.content as { text: string }[])[0].text).toContain('configured')
      vi.stubEnv('CODEX_THREAD_ID', 'local-thread-login')
      const unrelated = await runCli(process.env.BROWSERPILOT_HOME!, ['exec', '-e', "return state.stage ?? 'fresh'", '--json'])
      expect(unrelated.code, unrelated.stderr).toBe(0)
      expect(unrelated.stdout).toContain('fresh')
      const checked = await mcp.callTool({ name: 'browser_open_tab', arguments: { url: url + '-stdio', background: true } })
      expect(checked.isError).toBeFalsy()
      const { tabId } = checked.structuredContent as { tabId: number }
      expect((await manager.listTabs()).find(t => t.tabId === tabId)?.groupId).toBe(first.groupId)
      expect(await panel.evaluate('chrome.storage.session.get(null).then(r=>JSON.stringify(r))')).not.toContain('local-thread-')
      expect((await manager.listTabs()).map(t => t.groupTitle).join(' ')).not.toContain('local-thread-')
    } finally { await mcp.close() }
  })
}, 25_000)

it.skipIf(!chrome)('keeps CLI and MCP follow-ups on one tab and groups only new pages unless explicitly named', async () => {
  await withPanel(async ({ daemon, panel, url }) => {
    const { host, port, token } = daemon.getConfig()
    await writeDaemonRuntimeInfo(daemon.getConfig())
    const open = async (link: string, ...flags: string[]) => {
      const result = await runCli(process.env.BROWSERPILOT_HOME!, ['open', '--session', 'shared-review', ...flags, link, '--background', '--json'])
      expect(result.code, result.stderr).toBe(0)
      return JSON.parse(result.stdout) as { tabId: number; reused: boolean }
    }
    const groups = () => panel.evaluate('chrome.tabGroups.query({}).then(gs=>gs.map(g=>g.title).sort())')
    const manager = daemon.getManager()
    const link = url + '&view=review'
    const first = await open(link)
    expect(first.reused).toBe(false)
    const groupId = (await manager.listTabs()).find(t => t.tabId === first.tabId)?.groupId
    expect(groupId).toBeDefined()
    const mcp = new Client({ name: 'tab-reuse', version: '1' })
    try {
      await mcp.connect(new StreamableHTTPClientTransport(new URL(`http://${host}:${port}/mcp`), {
        requestInit: { headers: { Authorization: 'Bearer ' + token } },
      }))
      const follow = await mcp.callTool({ name: 'browser_open_tab', arguments: { url: link, returnSnapshot: true, background: true, sessionId: 'shared-review' } })
      expect(follow.structuredContent).toMatchObject({ tabId: first.tabId, reused: true, operationId: expect.any(String) })
      expect(await open(link)).toMatchObject({ tabId: first.tabId, reused: true })
      expect((await manager.listTabs()).filter(t => t.url === link)).toHaveLength(1)
      const other = await open(link + '#other')
      const copy = await open(link, '--new')
      expect(new Set([first.tabId, other.tabId, copy.tabId]).size).toBe(3)
      const originalGroups = await groups() as string[]
      expect(originalGroups).toHaveLength(1)
      expect(originalGroups[0]).not.toContain('shared-review')
      const all = (await manager.listTabs()).filter(t => t.url.startsWith(link))
      expect(all.every(t => t.groupId === groupId && !t.active)).toBe(true)
      const separate = await open(link, '--tab-group', 'Separate review')
      expect(separate.reused).toBe(false)
      expect(await groups()).toEqual(['Separate review', ...originalGroups].sort())
    } finally {
      await mcp.close()
    }
  })
}, 35_000)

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
    const selectMode = async (mode: 'off' | 'new' | 'control') => {
      await panel.fill('#sp-opt-groups', mode)
      await panel.wait(`chrome.storage.local.get("browserpilot_config_v1").then(({browserpilot_config_v1:c}) =>
        c?.groupTabs === ${mode !== 'off'} && c?.groupExistingTabs === ${mode === 'control'})`)
    }
    await panel.click('#tab-security')
    await panel.click('#sec-advanced > summary')
    expect(await panel.evaluate('document.querySelector("#sp-opt-groups").value')).toBe('new')
    const first = await open('-first')
    const group = await info(first)
    expect(group.groupTitle).toBe('browserpilot')
    expect(group.groupId).toBeDefined()
    expect(await panel.evaluate('chrome.tabGroups.get(' + group.groupId + ').then(g=>g.color)')).toBe('blue')
    const original = (await manager.listTabs()).find(t => t.url === url)!
    await (await manager.getOrAttachTab(original.tabId)).page.click('#apply')
    expect((await info(original.tabId)).groupId).toBeUndefined()

    await selectMode('off')
    const ungrouped = await open('-disabled')
    expect((await info(ungrouped)).groupId).toBeUndefined()
    await selectMode('new')
    const next = await open('-resumed')
    expect((await info(next)).groupId).toBe(group.groupId)
    expect((await info(first)).groupId).toBe(group.groupId)
    expect((await info(ungrouped)).groupId).toBeUndefined()
    const existing = (await manager.listTabs()).find(t => t.url === url)!
    const { page } = await manager.getOrAttachTab(existing.tabId)
    await page.click('#apply')
    expect((await info(existing.tabId)).groupId).toBeUndefined()
    await selectMode('control')
    await page.click('#apply')
    expect((await info(existing.tabId)).groupId).toBe(group.groupId)
    await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:update-config",patch:{autoAttach:false}})')
    const scoped = async (n: number) => manager.openTab({ url: url + '-manual-' + n, sessionId: 'review', active: false })
    const review = await scoped(1)
    const recheck = await scoped(2)
    expect((await info(review.tabId)).groupId).not.toBe(group.groupId)
    expect((await info(recheck.tabId)).groupId).toBe((await info(review.tabId)).groupId)
  })
}, 20_000)

it.skipIf(!chrome)('retains new pages across turns, restores borrowed pages and respects manual removal on later actions', async () => {
  await withPanel(async ({ daemon, panel, url }) => {
    await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:update-config",patch:{groupExistingTabs:true}})')
    const manager = daemon.getManager()
    const info = async (id: number) => (await manager.listTabs()).find(t => t.tabId === id)!
    const index = (id: number) => panel.evaluate('chrome.tabs.get(' + id + ').then(t=>t.index)')
    const existing = (await manager.listTabs()).find(t => t.url === url)!
    const before = await index(existing.tabId)
    const opened = await manager.openTab({ url: url + '&ai=1', active: false })
    const group = (await info(opened.tabId)).groupId
    expect(group).toBeDefined()
    const click = async (id: number) => (await manager.getOrAttachTab(id)).page.click('#apply')
    await click(existing.tabId)
    expect((await info(existing.tabId)).groupId).toBe(group)
    await manager.endTurn()
    await panel.wait('chrome.tabs.get(' + existing.tabId + ').then(t=>t.groupId===-1 && t.index===' + before + ')')
    expect(await info(opened.tabId)).toMatchObject({ attached: false, groupId: group })

    await click(existing.tabId)
    expect((await info(existing.tabId)).groupId).toBe(group)
    await panel.evaluate('chrome.tabs.ungroup(' + opened.tabId + ')')
    await click(opened.tabId)
    expect((await info(opened.tabId)).groupId).toBeUndefined()
    await manager.endTurn()
    await click(opened.tabId)
    expect((await info(opened.tabId)).groupId).toBeUndefined()
  })
}, 20_000)

it.skipIf(!chrome)('keeps drafts private on existing pages and AI popups when grouping is disabled', async () => {
  await withPanel(async ({ daemon, browser, page, url, panel }) => {
    const ctx = daemon.createToolContext()
    const manager = daemon.getManager()
    const lookup = async (target: string) => (await manager.listTabs()).find(t => t.url === target)
    const source = (await lookup(url))!
    const popupUrl = url + '-no-group'
    await page.evaluate(`document.body.insertAdjacentHTML("beforeend", '<a id="next" target="_blank">Open</a>')
      document.querySelector('#next').href = location.href + '-no-group'`)
    await browser.send('Target.detachFromTarget', { sessionId: page.sessionId })
    const run = async (name: string, args: Record<string, unknown>) => {
      const result = await executeTool(ctx, name, args)
      expect(result.isError, result.content[0].text).toBeFalsy()
      return result.meta
    }
    const options = { tabId: source.tabId, sessionId: 'owner', noGroup: true }
    await run('browser_snapshot', { tabId: source.tabId })
    await run('browser_fill', { ...options, target: '#notes', value: 'local draft' })
    await run('browser_click', { ...options, target: '#next' })
    const popup = await poll(async () => {
      const t = await lookup(popupUrl)
      return t?.attached && t.status === 'complete' ? t : undefined
    }, 'attached ungrouped AI popup')
    expect(popup.groupId).toBeUndefined()
    const pages = await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:get-state"}).then(s=>s.attachedTabs.map(t=>t.taskKey))') as string[]
    expect(pages).toHaveLength(2)
    expect(pages[0]).toBeTruthy()
    expect(pages[1]).toBe(pages[0])
    await manager.endTurn()
    for (const original of [source, popup]) {
      const open = (sessionId: string) => run('browser_open_tab', { url: original.url, sessionId, background: true })
      expect((await open('other'))?.tabId).not.toBe(original.tabId)
      expect(await open('owner')).toMatchObject({ tabId: original.tabId, reused: true })
    }
  })
}, 25_000)

it.skipIf(!chrome)('respects noGroup after a cached read and uses the session of the first control action', async () => {
  await withPanel(async ({ daemon, panel, url }) => {
    await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:update-config",patch:{groupExistingTabs:true}})')
    const manager = daemon.getManager()
    const ctx = daemon.createToolContext()
    const info = async (id: number) => (await manager.listTabs()).find(t => t.tabId === id)!
    const tabId = (await manager.listTabs()).find(t => t.url === url)!.tabId
    const run = async (name: string, extra = {}) => {
      const result = await executeTool(ctx, name, { tabId, ...extra })
      expect(result.isError, result.content[0].text).toBeFalsy()
    }
    await run('browser_snapshot')
    await run('browser_click', { target: '#apply', noGroup: true })
    expect((await info(tabId)).groupId).toBeUndefined()
    await manager.getTransport().detachTab(tabId)
    const work = await manager.openTab({ url: url + '-session', active: false, sessionId: 'review' })
    await run('browser_snapshot')
    expect((await info(tabId)).groupId).toBeUndefined()
    await run('browser_click', { target: '#apply', sessionId: 'review' })
    expect((await info(tabId)).groupId).toBe((await info(work.tabId)).groupId)
  })
}, 20_000)

it.skipIf(!chrome)('returns three borrowed Chrome tabs to their original order after out-of-order releases', async () => {
  await withPanel(async ({ daemon, panel, url }) => {
    await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:update-config",patch:{groupExistingTabs:true}})')
    const manager = daemon.getManager()
    const order = async () => (await manager.listTabs()).map(t => t.tabId)
    const ids = [(await manager.listTabs()).find(t => t.url === url)!.tabId]
    for (const name of ['second', 'third']) {
      ids.push(await panel.evaluate(`chrome.tabs.create({active:false,url:${JSON.stringify(url + '-' + name)}}).then(t=>t.id)`) as number)
    }
    const task = await manager.openTab({ url: url + '-tail', active: false })
    const original = await order()
    for (const id of ids) await (await manager.getOrAttachTab(id)).page.click('#apply')
    const group = (await manager.listTabs()).find(t => t.tabId === task.tabId)?.groupId
    expect(group).toBeDefined()
    expect((await manager.listTabs()).filter(t => t.groupId === group)).toHaveLength(4)
    for (const i of [1, 0, 2]) await manager.getTransport().detachTab(ids[i])
    await expect.poll(order).toEqual(original)
    expect((await manager.listTabs()).filter(t => t.groupId === group).map(t => t.tabId)).toEqual([task.tabId])
  })
}, 20_000)

it.skipIf(!chrome)('keeps existing tabs intact and shares one AI group for parallel requests in the same task', async () => {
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
    expect((await pages()).find(t => t.tabId === original)?.groupId).toBeUndefined()
    // An explicit group request can group an existing ungrouped page. A later
    // request must leave that named group intact.
    await run('browser_snapshot', { tabId: original, tabGroup: 'Upgrade Task' })
    expect((await pages()).find(t => t.tabId === original)?.groupTitle).toBe('Upgrade Task')
    await run('browser_snapshot', { tabId: original, tabGroup: 'Should Not Steal' })
    expect((await pages()).find(t => t.tabId === original)?.groupTitle).toBe('Upgrade Task')
    await manager.getTransport().detachTab(original)
    expect((await pages()).find(t => t.tabId === original)?.groupId).toBeUndefined()
    // A released tab can stay cached for reattachment without keeping the browser busy.
    expect(ctx.listClients().find(c => c.clientId === clientId)?.attachedTabCount).toBe(0)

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

    // Ordinary reads should never move the user's page into a group.
    await run('browser_snapshot', { tabId: original })
    expect((await pages()).find(t => t.tabId === original)?.groupId).toBeUndefined()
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
      await Promise.all(five.map(i => open('-ai-' + batch + '-' + i, { sessionId: 'same-task' })))
      const opened = await pages(url + '-ai-')
      expect(opened).toHaveLength(batch * five.length)
      const actual = await groups()
      expect(actual).toHaveLength(1)
      expect(actual[0].title).toBeTruthy()
      expect(actual[0].title).not.toContain('same-task')
      expect(opened.every(t => t.groupId === actual[0].id)).toBe(true)
    }

    await open('-silent', { noGroup: true, tabGroup: 'Skip' })
    await run('browser_snapshot', { tabId: (await pages(url + '-silent'))[0].tabId, tabGroup: 'Ignored' })
    expect((await pages(url + '-silent'))[0].groupId).toBeUndefined()
    await Promise.all([open('-named1', { tabGroup: 'QA' }), open('-named2', { tabGroup: 'QA' })])
    const named = await pages(url + '-named')
    await run('browser_snapshot', { tabId: named[0].tabId, tabGroup: 'Next task' })
    expect((await groups()).map(g => g.title).sort()).toEqual(['QA', (await pages(url + '-ai-'))[0].groupTitle].sort())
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
      return popup?.groupTitle === 'browserpilot' && popup.status === 'complete' ? popup : undefined
    }, 'AI popup has a group')
    expect((await lookup('-human'))?.groupId).toBeUndefined()
    expect((await lookup(''))?.groupId).toBeUndefined()
    const follow = await executeTool(ctx, 'browser_open_tab', { url: agent.url, background: true })
    expect(follow.meta).toMatchObject({ reused: true, tabId: agent.tabId })
    const sibling = await manager.openTab({ url: url + '-sibling', active: false })
    const firstWindow = await manager.listTabs()
    expect(firstWindow.find(t => t.tabId === sibling.tabId)?.groupId).toBe(agent.groupId)
    await manager.getTransport().detachTab(source.tabId)
    await panel.wait('chrome.tabs.get(' + source.tabId + ').then(t=>t.groupId===-1)')
    await manager.getTransport().detachTab(agent.tabId)
    expect(await lookup('-agent')).toMatchObject({ attached: false, groupId: agent.groupId })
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
    await setPanelLanguage(panel, 'en')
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

it.skipIf(!chrome)('links same-title pages to their control bars and task rows without revealing input or changing the page title', async () => {
  await withPanel(async ({ browser, daemon, page, panel, url }) => {
    const manager = daemon.getManager()
    const client = new DaemonClient(daemon.getConfig())
    const source = (await manager.listTabs()).find(t => t.url === url)!
    const visible = async (view: typeof page) => {
      const { nodes } = await browser.send<{ nodes: Array<{ name?: { value: string } }> }>('Accessibility.getFullAXTree', {}, view.sessionId)
      return nodes.map(n => n.name?.value).filter(Boolean)
    }
    await setPanelLanguage(panel, 'en')
    await client.callTool('browser_fill', { tabId: source.tabId, target: '#notes', value: 'not-for-history' }, undefined, { source: 'cli' })
    await expect.poll(() => visible(page)).toContain('AI in control')
    expect(await visible(page)).not.toContain('01')
    const other = await manager.openTab({ url: url + '-other', active: false })
    const target = await poll(async () => (await browser.targets()).find(t => t.url === url + '-other'), 'second orders page')
    const second = await attach(browser, target.targetId)
    await client.callTool('browser_click', { tabId: other.tabId, target: '#apply' }, undefined, { source: 'mcp' })
    await panel.click('#tab-activity')
    await panel.wait('document.querySelectorAll(".task-summary").length === 2')
    await expect.poll(() => visible(page)).toContain('01')
    await expect.poll(() => visible(second)).toContain('02')
    expect(await page.evaluate('document.title')).toBe(await second.evaluate('document.title'))
    expect(await panel.evaluate('document.querySelector(".task-summary[data-source=cli] .page-mark")?.textContent')).toBe('01')
    expect(await panel.evaluate('document.querySelector(".task-summary[data-source=mcp] .page-mark")?.textContent')).toBe('02')
    expect(await panel.evaluate('Array.from(document.querySelectorAll(".controlled-focus"), el => el.innerText)')).toEqual([
      expect.stringMatching(/01[\s\S]*Fill/), expect.stringMatching(/02[\s\S]*Click/),
    ])
    expect(await panel.evaluate('document.querySelector("#sp-main").innerText')).not.toMatch(/private-query|not-for-history/)
    await panel.click('.task-summary[data-source=mcp] summary')
    await panel.click('.task-summary[data-source=mcp] .task-locate')
    await expect.poll(async () => (await manager.listTabs()).find(t => t.active)?.tabId).toBe(other.tabId)
    await manager.getTransport().detachTab(source.tabId)
    await expect.poll(() => visible(second)).not.toContain('02')
    await panel.wait('!document.querySelector("#sp-tabs .page-mark")')
  })
}, 20_000)

it.skipIf(!chrome)('shows the live approval target and keeps redacted CLI and MCP results on reopening Tasks', async () => {
  await withPanel(async ({ daemon, panel, page, browser }) => {
    const client = new DaemonClient(daemon.getConfig())
    const tabId = await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:get-active-tab-context"}).then(t=>t.tabId)')
    await setPanelLanguage(panel, 'en')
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
    const { nodes } = await browser.send<{ nodes: Array<{ name?: { value: string } }> }>('Accessibility.getFullAXTree', {}, page.sessionId)
    const visible = nodes.map(n => n.name?.value).join(' ')
    expect(visible).toContain('Click “Delete account”')
    expect(visible).not.toContain('click #apply')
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

it.skipIf(!chrome)('makes a dated copy without exposing old values, then runs the date and linked check with no prompt', async () => {
  await withPanel(async ({ panel, page, browser }) => {
    await page.evaluate("document.querySelector('#notes').type = 'date'")
    await saveShortcut({ name: 'report', steps: [
      { action: 'fill', target: '#notes', value: '2001-04-02' },
      { action: 'assert_value', target: '#notes', value: '2001-04-02' },
      { action: 'click', target: '#apply' },
    ] })
    await browser.send('Emulation.setDeviceMetricsOverride', { width: 310, height: 600, deviceScaleFactor: 1, mobile: false }, panel.sessionId)
    await panel.click('#tab-workflows')
    await panel.wait('!!document.querySelector(".flow-more")')
    await panel.click('.flow-more')
    await panel.click('.flow-copy')
    await panel.wait('!!document.querySelector(".copy-flow[open]")')
    const choose = (mode: string) => panel.evaluate(`(() => {
      const control = document.querySelector('.copy-flow .flow-param select')
      control.value = ${JSON.stringify(mode)}
      control.dispatchEvent(new Event('change'))
    })()`)
    await choose('previous-month-end')
    await panel.wait('!!document.querySelector(".copy-flow .flow-param time")')
    const shown = await panel.evaluate('document.querySelector(".copy-flow .flow-param time").dateTime')
    expect(shown).toMatch(/^\d{4}-\d{2}-(28|29|30|31)$/)
    expect(await panel.evaluate('document.querySelector(".copy-flow").innerText')).not.toContain('2001-04-02')
    expect(await panel.evaluate('document.querySelector(".copy-flow .flow-dialog-body").scrollWidth <= document.querySelector(".copy-flow .flow-dialog-body").clientWidth')).toBe(true)
    await panel.click('.copy-submit')
    await panel.wait('document.querySelectorAll(".wf-run-sc").length===2')
    const items = await listShortcuts()
    expect(items.find(s => s.name === 'report')?.steps?.[0].value).toBe('2001-04-02')
    const copy = items.find(s => s.name === 'report-copy')
    expect(copy?.steps?.slice(0, 2).map(s => s.datePreset)).toEqual(['previous-month-end', 'previous-month-end'])
    expect(JSON.stringify(copy)).not.toContain(String(shown))
    expect(await page.evaluate('document.querySelector("#notes").value')).toBe('')
    await panel.evaluate('document.querySelectorAll(".wf-run-sc")[1].click()')
    await panel.wait('!!document.querySelector(".flow-task.is-done")')
    expect(await page.evaluate('document.querySelector("#notes").value')).toBe(shown)
    expect(await page.evaluate('document.querySelector("#apply").innerText')).toBe('1')
    expect(await panel.evaluate('!!document.querySelector(".flow-inputs[open]")')).toBe(false)
  })
}, 20_000)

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
    await setPanelLanguage(panel, 'zh')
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
      await panel.fill('#chat-input', '/apply')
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
      await setPanelLanguage(panel, 'zh')
      await panel.wait('document.querySelector("#chat-agent").value === "waiting" && !!document.querySelector(".quick-chip")')
      await panel.fill('#chat-input', 'Read the page and wait for takeover')
      await panel.click('#chat-send')
      await panel.wait('!!document.querySelector("#tab-activity.has-dot")')
      expect(await panel.evaluate('!!document.querySelector("#chat-send.danger:enabled")')).toBe(true)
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
    await setPanelLanguage(panel, 'zh')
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
    await panel.wait('chrome.tabs.get(' + pages.selected + ').then(t => t.pinned)')
    await panel.click('.group-preview[open] [data-choice=group]')
    await panel.wait('document.querySelector(".panel-dialog[open] h2")?.innerText.includes("未完成")')
    expect(await groupOf(pages.selected)).toBe(-1)
    await close()
    await panel.evaluate('chrome.tabs.update(' + pages.selected + ',{pinned:false})')
    await panel.wait('chrome.tabs.get(' + pages.selected + ').then(t => !t.pinned)')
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
    await setPanelLanguage(panel, 'zh')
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
      await setPanelLanguage(panel, 'zh')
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
      await panel.fill('#chat-input', 'Check timing')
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
      await panel.wait('!!document.querySelector(".task-summary[open] .task-chat:enabled")')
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
      expect(await popup.evaluate(`(() => {
        const option = document.querySelector('#opt-groups')
        return option.options.length === 3 && option.getBoundingClientRect().right <= innerWidth &&
          document.querySelector('#lbl-groups').getBoundingClientRect().height < 22
      })()`)).toBe(true)
    }
    await panel.click('#tab-security')
    await panel.click('#sec-advanced > summary')
    await popup.fill('#opt-groups', 'off')
    await panel.wait('document.querySelector("#sp-opt-groups").value === "off"')
    await panel.fill('#sp-opt-groups', 'control')
    await popup.wait('document.querySelector("#opt-groups").value === "control"')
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
    await browser.send('Emulation.setDeviceMetricsOverride', {
      width: 320, height: 540, deviceScaleFactor: 1, mobile: false,
    }, popup.sessionId)
    await popup.click('details.advanced summary')
    await popup.wait('document.querySelector("#ext-id-row")?.offsetHeight > 0')
    expect(await popup.evaluate('document.documentElement.scrollWidth <= document.documentElement.clientWidth')).toBe(true)
    expect(await popup.evaluate('document.querySelector("#ext-id").scrollWidth <= document.querySelector("#ext-id").clientWidth')).toBe(true)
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
      await panel.fill('#chat-input', 'keep my draft')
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
