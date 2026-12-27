import { spawn } from 'node:child_process'
import { once } from 'node:events'
import path from 'node:path'
import { WebSocketServer } from 'ws'
import { expect, it, vi } from 'vitest'
import * as agentRegistry from '../src/agent/index.js'
import { writeDaemonRuntimeInfo } from '../src/config.js'
import { DaemonClient, executeTool, listShortcuts } from '../src/index.js'
import { runCli } from './helpers/cli.js'
import { chrome, clickCardButton, setPanelLanguage, withPanel } from './helpers/sidepanel.js'

it.skipIf(!chrome)('keeps the real panel in connecting state until a live daemon acknowledges the current connection', async () => {
  const stub = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(stub, 'listening')
  const agents = vi.spyOn(agentRegistry, 'listDetectedAgents').mockResolvedValue([{
    id: 'local', name: 'Local Agent', command: 'local', protocol: 'jsonl', builtin: false,
    supportsResume: false, supportsPermissions: false, available: true,
  }])
  try {
    await withPanel(async ({ panel }) => {
      await setPanelLanguage(panel, 'zh')
      await panel.wait('document.querySelector("#chat-agent").value==="local"')
      const port = (stub.address() as { port: number }).port
      await panel.evaluate(`(async () => {
        const state = await chrome.runtime.sendMessage({ type: 'browserpilot:get-state' })
        window.originalService = state.config.daemonUrl
        const url = new URL(window.originalService)
        url.port = '${port}'
        await chrome.runtime.sendMessage({ type: 'browserpilot:update-config', patch: { daemonUrl: url.href } })
      })()`)
      await panel.wait('document.querySelector("#sp-status").innerText==="连接中"')
      expect(await panel.evaluate('!!document.querySelector("#start-daemon")')).toBe(false)
      expect(await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:get-daemon-connection"}).then(Boolean)')).toBe(false)
      await panel.evaluate(`(() => {
        const el = document.querySelector('#chat-input')
        el.value = '汇总当前页面的订单'
        el.dispatchEvent(new Event('input', { bubbles:true }))
      })()`)
      expect(await panel.evaluate('document.querySelector("#chat-send").disabled')).toBe(true)
      await panel.click('#tab-security')
      await panel.wait('document.querySelector("#sec-connection-value").textContent==="连接中"')
      await panel.click('#tab-chat')
      await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:update-config",patch:{daemonUrl:window.originalService}}).then(r=>r.ok)')
      await panel.wait('document.querySelector("#sp-status").innerText==="已连接" && document.querySelector("#chat-agent").value==="local"')
      expect(await panel.evaluate('document.querySelector("#chat-input").value')).toBe('汇总当前页面的订单')
      expect(await panel.evaluate('document.querySelector("#chat-send").disabled')).toBe(false)
      expect(await panel.evaluate('!!document.querySelector(".chat-msg.user")')).toBe(false)
    })
  } finally {
    agents.mockRestore()
    for (const peer of stub.clients) peer.terminate()
    stub.close()
  }
}, 20_000)

it.skipIf(!chrome)('explains an external check failure and returns to its tab without storing values or repeating the action', async () => {
  await withPanel(async ({ daemon, panel, page, url }) => {
    await setPanelLanguage(panel, 'zh')
    const client = new DaemonClient(daemon.getConfig())
    const tabId = await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:get-active-tab-context"}).then(t=>t.tabId)') as number
    await panel.click('#tab-activity')
    await page.evaluate('document.querySelector("#apply").textContent = "private-actual"')
    const result = await client.callTool('browser_wait', {
      tabId, selector: '#apply', expectedExactText: 'private-expected', timeoutMs: 200,
    }, undefined, { source: 'cli' })
    expect(result.structuredContent).toMatchObject({ status: 'failed', reason: 'mismatch' })
    await panel.wait('!!document.querySelector(".task-summary.is-failed")')
    expect(await panel.evaluate('document.querySelector(".task-summary .flow-state").innerText')).toBe('结果不符')
    await panel.click('.task-summary summary')
    expect(await panel.evaluate('document.querySelector(".task-guidance")?.innerText')).toContain('只复查')
    expect(await panel.evaluate('document.querySelector(".task-summary")?.innerText')).not.toContain(String(tabId))
    await panel.click('.task-summary .task-log summary')
    expect(await panel.evaluate('document.querySelector(".task-summary .task-log")?.innerText')).toContain(String(tabId))
    await panel.click('.task-summary .task-log summary')
    const saved = await panel.evaluate('chrome.storage.session.get("browserpilot_tasks_v1")')
    expect(JSON.stringify(saved)).not.toMatch(/private-|#apply/)
    const temp = await panel.evaluate('chrome.tabs.create({active:true,url:' + JSON.stringify(url + '-alt') + '}).then(t=>t.id)')
    const current = 'chrome.tabs.query({active:true,lastFocusedWindow:true}).then(t=>t[0].id)'
    await panel.wait(current + '.then(id=>id===' + temp + ')')
    await panel.click('.task-summary .task-locate')
    await panel.wait(current + '.then(id=>id===' + tabId + ')')
    await panel.wait('document.querySelector(".task-summary .task-locate")?.innerText==="已定位"')
    expect(await page.evaluate('document.querySelector("#apply").innerText')).toBe('private-actual')
    expect(await panel.evaluate('document.querySelectorAll(".task-summary").length')).toBe(1)
    await page.evaluate(`(() => {
      const mask = document.createElement('div')
      mask.style = 'position:fixed;inset:0;z-index:10000;background:#ddd'
      mask.innerText = 'private-blocking-message'
      mask.onclick = () => { window.maskClicked = true }
      document.body.append(mask)
    })()`)
    const blocked = await client.callTool('browser_click', { tabId, target: '#apply', timeoutMs: 450 }, undefined, { source: 'mcp' })
    expect(blocked.structuredContent?.reason).toBe('occluded')
    await panel.wait('document.querySelector(".task-summary[data-source=mcp] .flow-state")?.innerText==="目标被遮挡"')
    await panel.click('.task-summary[data-source=mcp] summary')
    expect(await panel.evaluate('document.querySelector(".task-summary[data-source=mcp] .task-guidance").innerText')).toContain('浮层')
    expect(await page.evaluate('!!window.maskClicked')).toBe(false)
    expect(await panel.evaluate('chrome.storage.session.get("browserpilot_tasks_v1").then(s=>JSON.stringify(s))')).not.toMatch(/private-|#apply/)
    await panel.evaluate('chrome.tabs.remove(' + tabId + ')')
    await panel.click('.task-summary .task-locate')
    await panel.wait('document.querySelector(".task-summary")?.innerText.includes("标签页已关闭或无法访问")')
    expect(await panel.evaluate(current)).toBe(temp)
  })
}, 20_000)

it.skipIf(!chrome)('keeps a wide Agent table inside the reply and the controls reachable on narrow panels', async () => {
  const agents = vi.spyOn(agentRegistry, 'listDetectedAgents').mockResolvedValue([{
    id: 'table', name: 'Local Agent', command: 'local', protocol: 'jsonl', builtin: false,
    supportsResume: false, supportsPermissions: false, available: true,
  }])
  const reply = ['| Order ID | Product | Quantity | Amount | Status |', '| --- | --- | ---: | ---: | --- |',
    '| SO-1208 | Linen tablecloth | 1 | ¥168.00 | Pending |'].join('\n')
  const run = vi.spyOn(agentRegistry.AgentRunner.prototype, 'runChat').mockImplementation(async (req, emit) => {
    const runId = req.runId!
    emit({ type: 'delta', text: reply, runId })
    emit({ type: 'done', text: reply, runId })
    return { runId, text: reply, ok: true }
  })
  try {
    await withPanel(async ({ browser, panel }) => {
      await panel.wait('document.querySelector("#chat-agent").value==="table"')
      const resize = (width: number) => browser.send('Emulation.setDeviceMetricsOverride', {
        width, height: 600, deviceScaleFactor: 1, mobile: false,
      }, panel.sessionId)
      await resize(310)
      await panel.wait('!!document.querySelector("#chat-send:disabled")')
      await panel.fill('#chat-input', 'Summarize my orders')
      await panel.click('#chat-send')
      await panel.wait('!!document.querySelector(".chat-table td") && !!document.querySelector(".chat-copy-reply")')
      expect(await panel.evaluate(`(() => {
        const holder = document.querySelector('.chat-table')
        const first = holder.querySelector('td')
        const last = holder.querySelector('td:last-child')
        const left = first.getBoundingClientRect().left
        holder.scrollLeft = holder.scrollWidth
        const amount = holder.querySelector('td.align-right + td.align-right')
        return [
          holder.scrollLeft > 0, left === first.getBoundingClientRect().left,
          last.getBoundingClientRect().right <= holder.getBoundingClientRect().right + 1,
          amount.clientHeight < 2 * parseFloat(getComputedStyle(amount).lineHeight) + 16
        ]
      })()`)).toEqual([true, true, true, true])
      for (const language of ['en', 'zh']) {
        await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:update-config",patch:{language:"' + language + '"}})')
        await panel.wait('document.documentElement.lang.startsWith("' + language + '")')
        for (const width of [280, 310, 336, 360]) {
          await resize(width)
          expect(await panel.evaluate(`(() => {
            const status = document.getElementById('sp-status')
            const tools = document.querySelector('.header-right')
            const messages = document.getElementById('chat-messages')
            const send = document.getElementById('chat-send')
            const tabs = [...document.querySelectorAll('.tab-btn')]
            return [
              status.clientWidth <= 1 || status.getBoundingClientRect().right <= tools.getBoundingClientRect().left,
              messages.scrollWidth <= messages.clientWidth + 1,
              send.getBoundingClientRect().bottom <= innerHeight && send.disabled,
              tabs.every(b => b.querySelector('svg[aria-hidden=true]') && b.innerText.trim() && b.scrollWidth <= b.clientWidth + 1)
            ]
          })()`), language + ' ' + width).toEqual([true, true, true, true])
        }
      }
    })
  } finally {
    agents.mockRestore()
    run.mockRestore()
  }
}, 20_000)

it.skipIf(!chrome)('keeps keyboard navigation, focus and the live section in sync without empty disclosures', async () => {
  await withPanel(async ({ browser, panel }) => {
    const key = async (key: string) => {
      for (const type of ['keyDown', 'keyUp']) {
        await browser.send('Input.dispatchKeyEvent', { type, key, code: key }, panel.sessionId)
      }
    }
    const selected = () => panel.evaluate(`(() => {
      const current = document.querySelector('.tabs [role=tab][aria-selected=true]')
      return [document.activeElement?.id, current?.id,
        document.querySelectorAll('.tabs [role=tab][tabindex="0"]').length,
        document.querySelectorAll('#sp-main > [role=tabpanel]').length,
        !!document.getElementById(current?.getAttribute('aria-controls'))?.checkVisibility()]
    })()`)
    await panel.evaluate('document.querySelector("#tab-chat").focus()')
    await key('ArrowRight')
    expect(await selected()).toEqual(['tab-activity', 'tab-activity', 1, 4, true])
    expect(await panel.evaluate('document.querySelector(".task-empty")?.checkVisibility()')).toBe(true)
    expect(await panel.evaluate('!!document.querySelector("#controlled-tabs").offsetHeight')).toBe(false)
    expect(await panel.evaluate('!!document.querySelector("#activity-log").offsetHeight')).toBe(false)
    await key('End')
    expect(await selected()).toEqual(['tab-security', 'tab-security', 1, 4, true])
    await key('ArrowRight')
    expect(await selected()).toEqual(['tab-chat', 'tab-chat', 1, 4, true])
    await key('ArrowLeft')
    await key('ArrowLeft')
    expect(await selected()).toEqual(['tab-workflows', 'tab-workflows', 1, 4, true])
    await key('Home')
    await panel.evaluate('document.getElementById("chat-input").focus()')
    await key('ArrowLeft')
    expect(await selected()).toEqual(['chat-input', 'tab-chat', 1, 4, true])
  })
}, 15_000)

it.skipIf(!chrome)('withdraws a frame approval when a parent covers it and then acts on the unblocked target exactly once', async () => {
  await withPanel(async ({ browser, daemon, panel, page }) => {
    await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:update-config",patch:{language:"en"}})')
    const tabId = await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:get-active-tab-context"}).then(t=>t.tabId)')
    await page.evaluate(`(() => {
      window.coverHits = 0
      window.confirmed = 0
      document.body.innerHTML = '<iframe id="host" style="border:11px solid #ccc;padding:8px;transform:scale(.8);transform-origin:0 0" srcdoc="<button onclick=parent.confirmed++>Pay now</button>"></iframe>'
    })()`)
    await page.wait('!!document.querySelector("#host").contentDocument?.querySelector("button")')
    const ctx = daemon.createToolContext()
    const click = () => executeTool(ctx, 'browser_click', { tabId, target: '#host >> button' })
    const pending = click()
    await page.wait('document.getElementById("__browserpilot_approval_host")')
    await page.evaluate(`(() => {
      const mask = document.createElement('button')
      mask.id='mask'
      mask.onclick=()=>window.coverHits++
      mask.style='position:fixed;inset:0;background:#eee;z-index:20'
      document.body.append(mask)
    })()`)
    await clickCardButton(browser, page, 'Allow Once')
    expect((await pending).structuredContent).toMatchObject({ status: 'rejected', reason: 'approval_changed' })
    expect(await page.evaluate('[window.confirmed,window.coverHits]')).toEqual([0,0])
    await page.evaluate('document.querySelector("#mask").remove()')
    const next = click()
    await clickCardButton(browser, page, 'Allow Once')
    expect((await next).isError).toBeFalsy()
    expect(await page.evaluate('[window.confirmed,window.coverHits]')).toEqual([1,0])
  })
}, 20_000)

it.skipIf(!chrome)('asks a choice via CLI and shows the tab without storing labels or granting subsequent approvals', async () => {
  await withPanel(async ({ daemon, browser, panel, page }) => {
    await writeDaemonRuntimeInfo(daemon.getConfig())
    await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:update-config",patch:{language:"zh",theme:"light"}})')
    await panel.wait('document.documentElement.lang==="zh-CN"')
    const tabId = await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:get-active-tab-context"}).then(t=>t.tabId)')
    const cli = spawn(process.execPath, [path.resolve(import.meta.dirname, '../dist/cli.js'),
      'handoff', '希望导出哪个时间段的订单？', '--choices', '["本周的订单","上个月的订单"]', '--tab', String(tabId), '--json', '--timeout', '9000'],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let stdout = '', stderr = ''
    cli.stdout.on('data', buf => { stdout += buf })
    cli.stderr.on('data', buf => { stderr += buf })
    const closed = once(cli, 'close')
    try {
      await page.wait('document.getElementById("__browserpilot_handoff_host")')
      await panel.wait('document.querySelector(".approval-strip")?.innerText.includes("请你选择")')
      await panel.click('.approval-strip button')
      await panel.wait('document.querySelector(".task-approval")?.innerText.includes("前往网页选择")')
      await clickCardButton(browser, page, '发送选择')
      await clickCardButton(browser, page, '本周的订单')
      await clickCardButton(browser, page, '收起操作卡')
      await clickCardButton(browser, page, '展开操作卡')
      expect(stdout).toBe('')
      expect(JSON.parse(stderr)).toMatchObject({ status: 'waiting_for_user', action: 'handoff_choice', tabId })
      await clickCardButton(browser, page, '发送选择')
      expect((await closed)[0]).toBe(0)
      expect(JSON.parse(stdout)).toMatchObject({ status: 'completed', next: 'observe', choiceIndex: 0, tabId })
      await panel.wait('!document.querySelector(".task-approval") && document.querySelector(".task-summary")?.innerText.includes("已回答")')
      const log = JSON.stringify(await panel.evaluate('chrome.storage.session.get("browserpilot_tasks_v1")'))
      expect(log + stdout + stderr).not.toMatch(/本周的订单|上个月的订单|哪个时间段|private-query/)
      await page.evaluate('document.querySelector("#apply").textContent="Pay now"')
      const next = executeTool(daemon.createToolContext(), 'browser_click', { tabId, target: '#apply' })
      await page.wait('document.getElementById("__browserpilot_approval_host")')
      await clickCardButton(browser, page, '拒绝')
      expect((await next).structuredContent).toMatchObject({ status: 'rejected', reason: 'approval_denied' })
      expect(await page.evaluate('document.querySelector("#apply").textContent')).toBe('Pay now')
    } finally {
      if (cli.exitCode === null) cli.kill()
      await closed
    }
  })
}, 20_000)

it.skipIf(!chrome)('lets the user fold a timed request, use the page and restore the same card on a narrow screen', async () => {
  await withPanel(async ({ browser, page, panel, daemon }) => {
    await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:update-config",patch:{theme:"dark",language:"en"}})')
    await browser.send('Emulation.setDeviceMetricsOverride',
      { width: 310, height: 340, deviceScaleFactor: 1, mobile: false }, page.sessionId)
    await page.evaluate('document.body.style.margin="0";document.querySelector("#notes").focus()')
    const tabId = await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:get-active-tab-context"}).then(t=>t.tabId)')
    const read = async () => {
      const { nodes } = await browser.send<{ nodes: Array<{ name?: { value: string } }> }>('Accessibility.getFullAXTree', {}, page.sessionId)
      return nodes.map(n => n.name?.value).filter(Boolean)
    }
    const client = new DaemonClient(daemon.getConfig())
    const controller = new AbortController()
    const pending = client.callTool('browser_handoff', {
      tabId, message: 'Check the order. ' + 'W'.repeat(190), timeoutMs: 12000,
    }, undefined, { signal: controller.signal }).catch(() => null)
    try {
      await page.wait('document.getElementById("__browserpilot_handoff_host")')
      expect((await read()).join(' ')).toMatch(/0:1[012]/)
      const original = 'document.documentElement.scrollWidth===310 && document.documentElement.scrollHeight===340'
      expect(await page.evaluate(original)).toBe(true)
      expect(await page.evaluate('document.activeElement.id')).toBe('notes')
      await clickCardButton(browser, page, 'Minimize request')
      expect(await read()).not.toContain('Done, Continue AI')
      expect(await page.evaluate(original)).toBe(true)
      await page.evaluate('document.querySelector("#notes").focus()')
      await browser.send('Input.insertText', { text: 'Manual edit' }, page.sessionId)
      await clickCardButton(browser, page, 'Expand request')
      expect(await read()).toContain('Done, Continue AI')
      await clickCardButton(browser, page, 'Done, Continue AI')
      expect((await pending)?.structuredContent).toMatchObject({ status: 'completed', next: 'observe' })
      expect(await page.evaluate('document.querySelector("#notes").value')).toBe('Manual edit')
    } finally { controller.abort(); await pending }
  })
}, 20_000)

it.skipIf(!chrome)('shows a manual request in Tasks and CLI, survives same-tab reload, stops on cancel without saving the instruction', async () => {
  await withPanel(async ({ daemon, browser, panel, page }) => {
    await writeDaemonRuntimeInfo(daemon.getConfig())
    await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:update-config",patch:{language:"zh",theme:"light"}})')
    await panel.wait('document.documentElement.lang==="zh-CN"')
    const tabId = await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:get-active-tab-context"}).then(t=>t.tabId)')
    const cli = spawn(process.execPath, [path.resolve(import.meta.dirname, '../dist/cli.js'),
      'handoff', '核对这笔订单的数量', '--tab', String(tabId), '--json'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let stdout = '', stderr = ''
    cli.stdout.on('data', buf => { stdout += buf })
    cli.stderr.on('data', buf => { stderr += buf })
    const closed = once(cli, 'close')
    try {
      await page.wait('document.getElementById("__browserpilot_handoff_host")')
      await expect.poll(() => stderr, { timeout: 1800 }).toContain('waiting_for_user')
      expect(JSON.parse(stderr)).toMatchObject({ action: 'handoff', tabId })
      expect(stdout).toBe('')
      await panel.wait('document.querySelector(".approval-strip")?.innerText.includes("需要你操作")')
      await panel.click('.approval-strip button')
      await panel.wait('document.querySelector(".task-approval")?.innerText.includes("需要你操作")')
      expect(await panel.evaluate('document.querySelector(".task-approval time").innerText')).toMatch(/4:5\d|5:00/)
      await page.evaluate('window.before=true')
      await browser.send('Page.reload', {}, page.sessionId)
      await page.wait('!window.before && document.getElementById("__browserpilot_handoff_host")')
      await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:update-config",patch:{theme:"dark"}})')
      await panel.click('.task-approval button')
      await panel.wait('document.querySelector(".task-approval time").innerText.includes("4:5")')
      expect(await panel.evaluate('document.querySelectorAll(".task-summary").length')).toBe(0)
      await clickCardButton(browser, page, '取消')
      await page.wait('!document.getElementById("__browserpilot_handoff_host")')
      expect((await closed)[0]).toBe(1)
      expect(JSON.parse(stdout)).toMatchObject({ status: 'cancelled', reason: 'handoff_cancelled', tabId })
      await panel.wait('!document.querySelector(".task-approval") && document.querySelector(".task-summary")?.innerText.includes("已取消")')
      expect(JSON.stringify(await panel.evaluate('chrome.storage.session.get("browserpilot_tasks_v1")'))).not.toContain('订单的数量')
    } finally {
      if (cli.exitCode === null) cli.kill()
      await closed
    }
  })
}, 20_000)

it.skipIf(!chrome)('removes the manual card immediately after cancellation or takeover and never reclaims the tab', async () => {
  await withPanel(async ({ daemon, page, panel }) => {
    const client = new DaemonClient(daemon.getConfig())
    const tabId = await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:get-active-tab-context"}).then(t=>t.tabId)')
    const request = (signal?: AbortSignal) => client.callTool('browser_handoff', { tabId, message: 'Choose the date', timeoutMs: 15000 },
      undefined, { source: 'mcp', signal }).catch(() => null)
    const controller = new AbortController()
    const first = request(controller.signal)
    await page.wait('document.getElementById("__browserpilot_handoff_host")')
    controller.abort()
    await first
    await page.wait('!document.getElementById("__browserpilot_handoff_host")')
    await panel.wait('!document.querySelector(".approval-strip")')
    await panel.click('#tab-activity')
    const next = request()
    await page.wait('document.getElementById("__browserpilot_handoff_host")')
    await panel.wait('document.querySelector(".task-approval") && document.querySelector(".controlled-tab button:last-of-type")')
    await panel.click('.controlled-tab button:last-of-type')
    await panel.wait('!document.querySelector(".task-approval,.controlled-tab")')
    await page.wait('!document.getElementById("__browserpilot_handoff_host")')
    expect((await next)?.structuredContent).toMatchObject({ status: 'cancelled' })
    expect(await panel.evaluate('document.querySelector("#sp-tabs-count").textContent')).toBe('0')
    expect(await page.evaluate('document.querySelector("#apply").innerText')).toBe('0')
  })
}, 20_000)

it.skipIf(!chrome)('clears a stale page decision when the local service disconnects', async () => {
  await withPanel(async ({ daemon, page, panel, disconnect, reconnect }) => {
    const tabId = await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:get-active-tab-context"}).then(t=>t.tabId)')
    const client = new DaemonClient(daemon.getConfig())
    const pending = client.callTool('browser_handoff', { tabId, message: 'Review the cart', timeoutMs: 15000 },
      undefined, { source: 'cli' }).catch(() => null)
    await page.wait('document.getElementById("__browserpilot_handoff_host")')
    await panel.wait('document.querySelector(".approval-strip")')
    await disconnect()
    await pending
    await panel.wait('!document.querySelector(".approval-strip")')
    await page.wait('!document.getElementById("__browserpilot_handoff_host")')
    await reconnect()
    await panel.wait('document.querySelector("#sp-status.on")')
    expect((await client.callTool('browser_click', { tabId, target: '#apply' })).isError).toBeFalsy()
    expect(await page.evaluate('document.querySelector("#apply").innerText')).toBe('1')
  })
}, 25_000)

it.skipIf(!chrome)('keeps the reviewed button visible, clears a stale marker and never acts on a moved target', async () => {
  await withPanel(async ({ browser, page, panel, daemon }) => {
    await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:update-config",patch:{language:"en"}})')
    const tabId = await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:get-active-tab-context"}).then(t=>t.tabId)')
    const client = new DaemonClient(daemon.getConfig())
    await browser.send('Emulation.setDeviceMetricsOverride', { width: 448, height: 538, deviceScaleFactor: 1, mobile: false }, page.sessionId)
    await page.evaluate(`(() => {
      const pay = document.querySelector('#apply')
      pay.textContent = 'Pay now'
      pay.style = 'position:fixed;bottom:80px;left:144px;width:160px;height:40px'
      pay.onclick = () => { window.confirmed = (window.confirmed ?? 0) + 1 }
    })()`)
    const hasOutline = async () => {
      const { nodes } = await browser.send<{ nodes: Array<{ role?: { value: string }; backendDOMNodeId?: number }> }>(
        'Accessibility.getFullAXTree', {}, page.sessionId,
      )
      const id = nodes.find(node => node.role?.value === 'dialog')?.backendDOMNodeId
      if (!id) return false
      const { object } = await browser.send<{ object: { objectId: string } }>('DOM.resolveNode', { backendNodeId: id }, page.sessionId)
      try {
        const { result } = await browser.send<{ result: { value: boolean } }>('Runtime.callFunctionOn', {
          objectId: object.objectId, returnByValue: true,
          functionDeclaration: `function() {
            const marker = this.getRootNode().querySelector('.bp-review-target')
            return !!marker?.checkVisibility() && marker.getBoundingClientRect().width >= 160 &&
              getComputedStyle(marker).pointerEvents === 'none'
          }`,
        }, page.sessionId)
        return result.value
      } finally { await browser.send('Runtime.releaseObject', { objectId: object.objectId }, page.sessionId) }
    }
    const ac = new AbortController()
    const request = () => client.callTool('browser_click', { tabId, target: '#apply' }, undefined, { source: 'mcp', signal: ac.signal })
    const click = request()
    try {
      await page.wait('document.getElementById("__browserpilot_approval_host")')
      expect(await page.evaluate('document.elementFromPoint(224,438)?.id')).toBe('apply')
      expect(await hasOutline()).toBe(true)
      expect(await page.evaluate('[document.documentElement.scrollWidth,document.documentElement.scrollHeight]')).toEqual([448, 538])
      await page.evaluate('document.querySelector("#apply").style.bottom="415px"')
      await expect.poll(hasOutline).toBe(false)
      await clickCardButton(browser, page, 'Allow Once')
      expect((await click).structuredContent).toMatchObject({ reason: 'approval_changed' })
      expect(await page.evaluate('window.confirmed ?? 0')).toBe(0)
      const second = request()
      await page.wait('document.getElementById("__browserpilot_approval_host")')
      expect(await page.evaluate('document.elementFromPoint(224,103)?.id')).toBe('apply')
      await clickCardButton(browser, page, 'Allow Once')
      expect((await second).isError).toBeFalsy()
      expect(await page.evaluate('window.confirmed')).toBe(1)
    } finally { ac.abort(); await click.catch(() => {}) }
  })
}, 20_000)

it.skipIf(!chrome)('keeps one manual handoff on the original page until a real user gesture and frees the tab afterwards', async () => {
  await withPanel(async ({ daemon, browser, panel, page }) => {
    await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:update-config",patch:{language:"en"}})')
    const tabId = await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:get-active-tab-context"}).then(t=>t.tabId)')
    const client = new DaemonClient(daemon.getConfig())
    const control = new AbortController()
    const pending = client.callTool('browser_handoff', { tabId, message: 'Check the total in Chrome', timeoutMs: 6000 },
      undefined, { source: 'cli', signal: control.signal }).catch(() => null)
    try {
      await page.wait('document.getElementById("__browserpilot_handoff_host")')
      const other = daemon.createToolContext('browser-only')
      const competing = await executeTool(other, 'browser_handoff', { tabId, message: 'Another request', timeoutMs: 300 })
      expect(competing.structuredContent).toMatchObject({ status: 'rejected', reason: 'user_input_pending' })
      expect((await executeTool(other, 'browser_click', { tabId, target: '#apply' })).structuredContent)
        .toMatchObject({ status: 'rejected', reason: 'user_input_pending' })
      const full = daemon.createToolContext()
      for (const [tool, extra] of [
        ['browser_select_tab', {}],
        ['browser_exec', { code: "await click('#apply')" }],
        ['browser_close_tab', {}],
      ] as const) {
        const blocked = await executeTool(full, tool, { tabId, ...extra })
        expect(blocked.structuredContent, tool).toMatchObject({ status: 'rejected', reason: 'user_input_pending' })
      }
      expect((await full.getManager().endTurn({ closeOpenedTabs: true })).detachedTabIds).not.toContain(tabId)
      const sibling = await panel.evaluate('chrome.tabs.create({url:"about:blank", active:false}).then(t=>t.id)')
      expect((await executeTool(full, 'browser_close_tab', { tabId: sibling })).isError).toBeFalsy()

      expect(await page.evaluate('typeof globalThis.__browserpilotUserDecision')).toBe('undefined')
      await clickCardButton(browser, page, 'Done, Continue AI')
      expect((await pending)?.structuredContent).toMatchObject({ status: 'completed', next: 'observe', tabId })
      expect(await page.evaluate('document.querySelector("#apply").innerText')).toBe('0')
      expect((await client.callTool('browser_click', { tabId, target: '#apply' })).isError).toBeFalsy()
      expect(await page.evaluate('document.querySelector("#apply").innerText')).toBe('1')
    } finally { control.abort(); await pending }
  })
}, 20_000)

it.skipIf(!chrome).each(['choice', 'manual'])('distinguishes a page %s when saving actions on both sides of a handoff', async mode => {
  const agent = { id: 'choice', name: 'Local Agent', protocol: 'jsonl' as const, command: process.execPath }
  const agents = vi.spyOn(agentRegistry, 'listDetectedAgents').mockResolvedValue([{
    ...agent, available: true, builtin: false, supportsResume: false, supportsPermissions: false,
  }])
  try {
    await withPanel(async ({ browser, panel, page, url }) => {
      await agentRegistry.saveCustomAgentAdapter({
        ...agent, args: [path.join(import.meta.dirname, 'fixtures/panel-flow-agent.mjs'), url, '{{prompt}}'],
      })
      await panel.wait('document.querySelector("#chat-agent").value==="choice"')
      await setPanelLanguage(panel, 'zh')
      const prompt = mode === 'manual' ? '手动核对清单范围' : '请核对清单范围'
      await panel.fill('#chat-input', prompt)
      await panel.click('#chat-send')
      await page.wait('document.getElementById("__browserpilot_handoff_host")')
      if (mode === 'choice') {
        await clickCardButton(browser, page, '待处理清单')
        await clickCardButton(browser, page, '发送选择')
      } else {
        await clickCardButton(browser, page, '我已完成，继续执行')
      }
      await panel.wait('document.querySelector(".chat-save-shortcut-btn, .chat-flow-hint")')
      expect(await page.evaluate('document.querySelector("#apply").innerText')).toBe('1')
      if (mode === 'manual') {
        expect(await panel.evaluate('document.querySelector(".chat-flow-hint")?.innerText')).toContain('手动操作')
        expect(await panel.evaluate('!!document.querySelector(".chat-save-shortcut-btn")')).toBe(false)
      } else {
        expect(await panel.evaluate('!!document.querySelector(".chat-save-shortcut-btn")')).toBe(true)
        await panel.click('.chat-save-shortcut-btn')
        await panel.wait('!!document.querySelector(".save-flow[open]")')
        expect(await panel.evaluate('document.querySelectorAll(".flow-draft li").length')).toBe(3)
        expect(await panel.evaluate('document.querySelector(".flow-draft").innerText')).toContain('不会重复提问')
      }
      expect(await panel.evaluate('chrome.storage.local.get(null).then(s=>JSON.stringify(s))'))
        .not.toMatch(/待处理清单|完整列表|选择一个清单|sample note/)
    })
  } finally { agents.mockRestore() }
}, 20_000)

it.skipIf(!chrome)('keeps a verified flow and the action history together across a real Agent question without replaying earlier steps', async () => {
  const agents = vi.spyOn(agentRegistry, 'listDetectedAgents').mockResolvedValue([{
    id: 'phased', name: 'Local Agent', protocol: 'jsonl', command: process.execPath, available: true,
    builtin: false, supportsResume: true, supportsPermissions: false,
  }])
  try {
    await withPanel(async ({ browser, panel, page, url }) => {
      await agentRegistry.saveCustomAgentAdapter({
        id: 'phased', name: 'Local Agent', protocol: 'jsonl', command: process.execPath,
        args: [path.join(import.meta.dirname, 'fixtures/panel-flow-agent.mjs'), url, '{{prompt}}'],
        resumeArgs: ['{{sessionId}}'],
      })
      const attached = 'chrome.runtime.sendMessage({type:"browserpilot:get-state"}).then(s=>s.attachedTabs.length)'
      const controls = async () => {
        const { nodes } = await browser.send<{ nodes: Array<{ name?: { value?: string }; role?: { value?: string } }> }>(
          'Accessibility.getFullAXTree', {}, page.sessionId,
        )
        return nodes.some(n => n.role?.value === 'group' && n.name?.value?.startsWith('BrowserPilot ·'))
      }
      await panel.wait('document.querySelector("#chat-agent").value==="phased"')
      await setPanelLanguage(panel, 'zh')
      await page.evaluate('window.edits=0; document.getElementById("notes").oninput=()=>++window.edits')
      await panel.fill('#chat-input', '整理订单并核对结果')
      await panel.click('#chat-send')
      await page.wait('document.querySelector("#notes").value==="sample note"')
      await expect.poll(controls).toBe(true)
      expect(await panel.evaluate(attached)).toBe(1)
      await page.evaluate('document.getElementById("gate").hidden=false')
      await panel.wait('!!document.querySelector(".chat-q-opt:enabled")')
      await panel.wait(attached + '.then(n=>n===0)')
      await expect.poll(controls).toBe(false)
      expect(await page.evaluate('document.querySelector("#apply").innerText')).toBe('0')
      expect(await panel.evaluate('!!document.querySelector(".chat-save-shortcut-btn")')).toBe(false)
      await panel.wait('chrome.storage.local.get(null).then(s=>JSON.stringify(s).includes("phased-export"))')
      expect(await panel.evaluate('chrome.storage.local.get(null).then(s=>JSON.stringify(s))')).not.toContain('private-adapter-state')
      await panel.evaluate('window.beforeQuestion=true')
      await browser.send('Page.reload', {}, panel.sessionId)
      await panel.wait('!window.beforeQuestion && document.querySelector(".chat-q-opt:enabled") && document.querySelector("#chat-agent").value==="phased"')
      await panel.click('.chat-q-opt')
      await panel.wait('!!document.querySelector(".chat-q-submit:enabled")')
      await panel.click('.chat-q-submit')
      await panel.wait('!!document.querySelector(".chat-save-shortcut-btn")')
      await panel.wait(attached + '.then(n=>n===0)')
      expect(await page.evaluate('[window.edits,document.querySelector("#apply").innerText]')).toEqual([1, '1'])
      await panel.click('.chat-save-shortcut-btn')
      await panel.wait('!!document.querySelector(".save-flow[open]")')
      expect(await panel.evaluate('document.querySelector(".chat-answer dt").textContent')).toBe('选择要核对的订单范围')
      expect(await panel.evaluate('document.querySelector(".chat-answer dd").textContent')).toBe('仅待处理')
      expect(await panel.evaluate('document.querySelectorAll(".flow-draft li").length')).toBe(5)
      expect(await panel.evaluate('document.querySelector(".flow-choice-note")?.innerText')).toContain('不会重复提问')
      expect(await panel.evaluate('document.querySelector(".save-flow").innerText')).not.toContain('sample note')
      expect(await panel.evaluate('chrome.storage.local.get(null).then(d=>JSON.stringify(d))')).not.toContain('sample note')
      const write = (selector: string, value: string) => panel.evaluate(`(() => {
        const el = document.querySelector('${selector}')
        el.value = ${JSON.stringify(value)}
        el.dispatchEvent(new Event('input', { bubbles: true }))
      })()`)
      await write('.flow-name', '订单备注与核对')
      await write('.flow-command input', 'phased-orders')
      await panel.click('.save-flow button[type=submit]')
      await panel.wait('!!document.querySelector(".chat-flow-saved")?.innerText.includes("/phased-orders")')
      const saved = (await listShortcuts()).find(sc => sc.name === 'phased-orders')
      expect(saved?.steps?.map(step => step.action)).toEqual(['fill', 'assert_value', 'assert_visible', 'click', 'assert_text_exact'])
      expect(saved?.steps?.[0].inputName).toBeTruthy()
      expect(saved?.steps?.[1].inputName).toBe(saved?.steps?.[0].inputName)
      expect(JSON.stringify(saved)).not.toMatch(/sample note|private-query|仅待处理|选择要核对的订单范围/)
      await panel.click('#tab-activity')
      await panel.wait('!!document.querySelector(".agent-task.is-done")')
      expect(await panel.evaluate('document.querySelectorAll(".flow-history-row,.task-reply").length')).toBe(0)
      await panel.click('.agent-task .flow-expand-steps')
      const steps = await panel.evaluate('document.querySelector(".agent-task .flow-steps").innerText')
      expect(steps).toMatch(/(?:填写|Fill)[\s\S]*(?:回答后|After reply)[\s\S]*(?:单击|Click)/i)
      expect(steps).not.toMatch(/sample note|仅待处理|选择要核对的订单范围/)
      await page.evaluate('document.getElementById("apply").textContent = "0"; document.getElementById("notes").value = ""')
      await panel.click('#tab-chat')
      await write('#chat-input', '/phased-orders')
      await panel.click('#chat-send')
      await panel.wait('!!document.querySelector(".flow-inputs[open]")')
      await write('.flow-inputs input', 'renewed note')
      await panel.click('.flow-inputs button[type=submit]')
      await panel.wait('!!document.querySelector(".flow-strip.is-done")')
      expect(await page.evaluate('[window.edits, document.querySelector("#apply").innerText, document.querySelector("#notes").value]'))
        .toEqual([2, '1', 'renewed note'])
      expect(JSON.stringify(await listShortcuts())).not.toContain('renewed note')
    })
  } finally { agents.mockRestore() }
}, 30_000)

it.skipIf(!chrome)('keeps CLI question replies on the original browser page even when the active tab changes', async () => {
  const run = vi.spyOn(agentRegistry.AgentRunner.prototype, 'runChat').mockImplementation(async (req, emit) => {
    const runId = 'question-to-terminal'
    emit({ type: 'session', agentId: 'alpha', sessionId: 'terminal-session', protocol: 'acp', runId })
    if (!req.sessionId) emit({ type: 'tool_call', name: 'ask_question', callId: 'q', runId, input: {
      questions: [{ question: 'Choose your format', options: ['PDF', 'CSV'] }],
    } })
    emit({ type: 'done', sessionId: 'terminal-session', runId })
    return { runId, sessionId: 'terminal-session', text: '', ok: true }
  })
  try {
    await withPanel(async ({ daemon, panel, url }) => {
      await writeDaemonRuntimeInfo(daemon.getConfig())
      const tabId = await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:get-active-tab-context"}).then(t=>t.tabId)')
      const ask = (...parts: string[]) => runCli(process.env.BROWSERPILOT_HOME!, ['ask', ...parts, '--json'])
      const begin = async () => {
        const start = await ask('Export my orders', '--tab', String(tabId), '--agent', 'alpha')
        expect(start.code).toBe(2)
        const question = JSON.parse(start.stdout)
        expect(question).toMatchObject({ status: 'needs_input', tabId, sessionId: 'terminal-session' })
        expect(question.replyId).toBeTruthy()
        expect(start.stdout).not.toMatch(/private-query|pageDigest/)
        return question.replyId
      }
      const replyId = await begin()
      expect(daemon.getManager().getAttachedTabCount()).toBe(0)
      const other = await panel.evaluate('chrome.tabs.create({active:true,url:' + JSON.stringify(url + '-other') + '}).then(t=>t.id)')
      await panel.wait('chrome.tabs.get(' + other + ').then(t=>t.active && t.status==="complete")')
      const result = await ask('--reply', replyId, 'CSV')
      expect(result.code).toBe(0)
      expect(daemon.getManager().getAttachedTabCount()).toBe(0)
      expect(run.mock.calls[1][0]).toMatchObject({
        activeTab: { tabId }, sessionId: 'terminal-session', permissionMode: 'browser-only', prompt: 'CSV',
      })
      const stale = await begin()
      await panel.evaluate('chrome.tabs.update(' + tabId + ', {url:' + JSON.stringify(url + '-changed') + '})')
      await panel.wait('chrome.tabs.get(' + tabId + ').then(t=>t.status==="complete" && t.url.endsWith("-changed"))')
      const rejected = await ask('--reply', stale, 'PDF')
      expect(rejected.code).toBe(1)
      expect(JSON.parse(rejected.stdout).error).toMatch(/original page changed/i)
      expect(daemon.getManager().getAttachedTabCount()).toBe(0)
      const site = new URL(url).hostname
      const rules = { blockedDomains: [site], allowedDomains: [] }
      await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:update-config",patch:{domainRules:' + JSON.stringify(rules) + '}})')
      const blocked = await ask('Export', '--tab', String(tabId), '--agent', 'alpha')
      expect(blocked.code).toBe(1)
      expect(JSON.parse(blocked.stdout).error).toMatch(/domain|site/i)
      expect(daemon.getManager().getAttachedTabCount()).toBe(0)
      expect(run.mock.calls.length).toBe(3)
    })
  } finally { run.mockRestore() }
}, 20_000)

it.skipIf(!chrome)('keeps replies on the original tab and agent across a panel reload without overwriting drafts or escalating permission', async () => {
  const agents = vi.spyOn(agentRegistry, 'listDetectedAgents').mockResolvedValue(['alpha', 'beta'].map(id => ({
    id, name: id, protocol: 'acp' as const, command: id, available: true, builtin: false,
    supportsResume: true, supportsPermissions: true,
  })))
  const run = vi.spyOn(agentRegistry.AgentRunner.prototype, 'runChat').mockImplementation(async (req, emit) => {
    const runId = req.runId!
    emit({ type: 'session', agentId: 'alpha', sessionId: 'alpha-same-turn', protocol: 'acp', runId })
    emit({ type: 'tool_call', runId, callId: 'ask_' + runId, name: 'AskUserQuestion', input: {
      questions: [{ question: '需要导出哪些订单？', options: ['本周全部订单', '只导出待处理订单'] }],
    } })
    emit({ type: 'done', text: '找到 3 笔待处理订单。', sessionId: 'alpha-same-turn', runId })
    return { runId, sessionId: 'alpha-same-turn', text: '', ok: true }
  })
  try {
    await withPanel(async ({ browser, panel, url, daemon }) => {
      const write = async (text: string) => panel.fill('#chat-input', text)
      const changeAgent = (id: string) => panel.evaluate('(()=>{const el=document.getElementById("chat-agent");el.value="' + id + '";el.dispatchEvent(new Event("change"))})()')
      await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:update-config",patch:{language:"zh"}})')
      await panel.wait('document.querySelector("#chat-agent").value==="alpha" && document.documentElement.lang==="zh-CN"')
      const initial = await panel.evaluate('chrome.runtime.sendMessage({type:"browserpilot:get-active-tab-context"}).then(t=>t.tabId)')
      const id = await panel.evaluate('chrome.tabs.create({active:false,url:' + JSON.stringify(url + '-second') + '}).then(t=>t.id)')
      await panel.wait('chrome.tabs.get(' + id + ').then(tab=>tab.status==="complete")')
      await panel.click('#chat-ctx-toggle')
      const select = '.choose-page[open] [data-choice="' + id + '"]'
      await panel.wait('document.querySelector(' + JSON.stringify(select) + ')?.offsetWidth')
      await panel.click(select)
      await panel.wait('document.querySelector("#chat-tab-badge").textContent.includes("指定")')
      await write('请整理订单')
      await panel.click('#chat-send')
      await panel.wait('!!document.querySelector(".chat-q-opt:not(:disabled)")')
      expect(run.mock.calls[0][0].activeTab?.tabId).toBe(id)
      expect(daemon.getManager().getAttachedTabCount()).toBe(0)
      await panel.wait('chrome.storage.local.get(null).then(s=>JSON.stringify(s).includes("alpha-same-turn"))')
      expect(await panel.evaluate('chrome.storage.local.get(null).then(s=>JSON.stringify(s))')).not.toContain('private-query')
      await panel.evaluate('window.beforeReload=true')
      await browser.send('Page.reload', {}, panel.sessionId)
      await panel.wait('!window.beforeReload && document.querySelector(".chat-q-opt:not(:disabled)") && document.querySelector("#chat-agent").value==="alpha"')
      await browser.send('Emulation.setDeviceMetricsOverride',{ width: 310, height: 480, deviceScaleFactor: 1, mobile: false },panel.sessionId)
      expect(await panel.evaluate('document.querySelector(".chat-composer-wrap").offsetHeight')).toBe(0)
      expect(await panel.evaluate('document.querySelector("#chat-messages").innerText')).not.toContain('已完成 1 步')
      await panel.click('.chat-q-compose')
      await panel.wait('document.querySelector(".chat-composer-wrap").offsetHeight>0')
      await write('另一个任务的草稿')
      await panel.click('#chat-new')
      expect(await panel.evaluate('document.querySelector("#chat-input").value')).toBe('')
      await write('新对话专属草稿')
      await panel.click('#tab-activity')
      expect(await panel.evaluate('document.querySelector("#tab-activity").classList.contains("has-dot")')).toBe(true)
      expect(await panel.evaluate('document.querySelector(".task-reply")?.innerText')).toContain('请整理订单')
      expect(await panel.evaluate('document.querySelector("#task-current").innerText')).not.toContain('导出哪些订单')
      expect(await panel.evaluate('document.querySelectorAll(".flow-history-row").length')).toBe(0)
      await panel.click('.task-reply')
      await panel.wait('document.querySelector(".chat-q-opt")?.offsetWidth>0')
      expect(await panel.evaluate('document.querySelector("#chat-input").value')).toBe('另一个任务的草稿')
      expect(run).toHaveBeenCalledTimes(1)
      await panel.click('.chat-q-opt')
      await panel.wait('!!document.querySelector(".chat-q-submit:not(:disabled)")')
      await panel.click('.chat-q-compose')
      await changeAgent('beta')
      await panel.click('.chat-q-resume')
      await panel.wait('document.querySelector(".chat-q-opt.is-selected")?.offsetWidth>0')
      await panel.click('.chat-q-submit')
      await panel.wait('!!document.querySelector(".chat-q-error")?.textContent.includes("alpha")')
      await panel.click('.chat-q-compose')
      await changeAgent('alpha')
      await panel.click('#chat-local-toggle')
      await panel.click('#chat-perm-menu [data-mode="auto"]')
      await panel.click('.chat-q-resume')
      await panel.click('.chat-q-submit')
      await panel.wait('!!document.querySelector(".chat-q-error")?.textContent.includes("权限")')
      expect(run).toHaveBeenCalledTimes(1)
      await panel.click('.chat-q-compose')
      await panel.click('#chat-local-toggle')
      await panel.click('#chat-perm-menu [data-mode="browser-only"]')
      await panel.click('.chat-q-resume')
      expect(await panel.evaluate('document.querySelector(".chat-q-target").title')).toContain(String(id))
      expect(await panel.evaluate('document.querySelector(".chat-q-target").textContent')).not.toContain(String(id))
      await panel.click('.chat-q-submit')
      await expect.poll(() => run.mock.calls.length).toBe(2)
      expect(run.mock.calls[1][0]).toMatchObject({
        agentId: 'alpha', sessionId: 'alpha-same-turn', permissionMode: 'browser-only',
        prompt: '[1] 本周全部订单', activeTab: { tabId: id, url: url + '-second' },
      })
      expect(await panel.evaluate('document.querySelector("#chat-input").value')).toBe('另一个任务的草稿')
      expect(await panel.evaluate('chrome.tabs.query({active:true, lastFocusedWindow:true}).then(t=>t[0].id)')).toBe(initial)
      await panel.wait('!!document.querySelector(".chat-q-opt:not(:disabled)")')
      await panel.click('#tab-activity')
      await panel.wait('document.querySelector(".agent-task h2")?.innerText === "请整理订单"')
      expect(await panel.evaluate('document.querySelectorAll(".task-reply").length')).toBe(0)
      expect(await panel.evaluate('document.querySelectorAll(".flow-history-row").length')).toBe(0)
      await panel.click('.task-chat')
      await panel.evaluate('chrome.tabs.update(' + id + ', {url:' + JSON.stringify(url + '-elsewhere') + '})')
      await panel.wait('chrome.tabs.get(' + id + ').then(tab=>tab.status==="complete" && tab.url.endsWith("-elsewhere"))')
      await panel.click('.chat-q-opt')
      await panel.wait('!!document.querySelector(".chat-q-submit:not(:disabled)")')
      await panel.click('.chat-q-submit')
      await panel.wait('!!document.querySelector(".chat-q-error")?.textContent.includes("原网页")')
      // Recheck the target even if navigation occurs between the panel check and HTTP dispatch.
      const request = run.mock.calls[1][0]
      expect(request.replyPageDigest).toMatch(/^[a-f0-9]{64}$/)
      const client = new DaemonClient(daemon.getConfig())
      await expect(client.streamAgentChat(request, () => {})).rejects.toThrow(/original page/i)
      await panel.click('.chat-q-edit')
      await panel.wait('!!document.querySelector(".draft-choice[open]")')
      await panel.click('.draft-choice [data-choice="append"]')
      await panel.wait('document.querySelector("#chat-input").value==="另一个任务的草稿\\n需要导出哪些订单？\\n本周全部订单"')
      expect(run).toHaveBeenCalledTimes(2)
    })
  } finally {
    run.mockRestore()
    agents.mockRestore()
  }
}, 25_000)
