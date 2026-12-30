import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it, vi } from 'vitest'
import { ExtensionBridgeTransport, SessionManager, type ExtensionChannel } from '@browserpilot/core'
import type { BridgeMessage, BridgeRequest } from '@browserpilot/protocol'
import { ShortcutCapture } from '../src/agent/shortcut-capture.js'
import {
  BROWSERPILOT_SKILL_DOC,
  buildLinuxSystemdUnit,
  buildMacLaunchAgentPlist,
  buildWindowsStartupScript,
  CAPABILITY_GROUP_TOOLS,
  CORE_MCP_TOOL_NAMES,
  executeTool,
  getNativeMessagingHostDirs,
  installDaemonService,
  installNativeHost,
  parseWorkflowPayload,
  resolveMcpToolDefinitions,
  startMcpHttpServer,
  TOOL_DEFINITIONS,
  validateAndNormalizeToolArgs,
  type ToolRuntimeContext,
} from '../src/index.js'

const execFileAsync = promisify(execFile)
const serverRoot = path.resolve(import.meta.dirname, '..')
const repoRoot = path.resolve(serverRoot, '..', '..')

function createMockExtensionChannel() {
  const msgHandlers = new Set<(m: BridgeMessage) => void>()
  const closeHandlers = new Set<() => void>()
  const detachedIds: number[] = []
  const rpcLog: string[] = []

  const channel: ExtensionChannel = {
    send(msg: BridgeMessage) {
      if (msg.type === 'request') {
        const req = msg as BridgeRequest
        rpcLog.push(req.method)
        queueMicrotask(() => {
          let result: unknown = {}
          if (req.method === 'tabs.create') {
            result = { tabId: 105, url: 'about:blank', title: '', active: false, attached: true }
          } else if (req.method === 'tabs.attach') {
            const tabId = Number(req.params?.tabId ?? 1)
            result = {
              tabId,
              url: `https://example.com/tab-${tabId}`,
              title: `Tab ${tabId}`,
              active: true,
              attached: true,
            }
          } else if (req.method === 'tabs.detach') {
            detachedIds.push(Number(req.params?.tabId))
            result = { detached: true }
          } else if (req.method === 'tabs.list') {
            result = {
              tabs: [
                { tabId: 101, url: 'https://example.com/101', title: '101', active: true, attached: true },
                { tabId: 102, url: 'https://example.com/102', title: '102', active: false, attached: true },
                { tabId: 103, url: 'https://example.com/103', title: '103', active: false, attached: true },
                { tabId: 104, url: 'https://example.com/104', title: '104', active: false, attached: false },
              ],
            }
          } else if (req.method === 'cdp.send') {
            const cdpMethod = String(req.params?.method ?? '')
            if (cdpMethod === 'Runtime.evaluate') {
              result = {
                result: {
                  value: {
                    url: 'https://example.com',
                    title: 'Example',
                    headings: ['Heading 1'],
                    snippet: 'Summary text',
                  },
                },
              }
            }
          } else if (req.method === 'extension.getConfig') {
            result = {
              config: {
                approvalMode: 'off',
                autoAttach: true,
                paused: false,
                domainRules: { blockedDomains: [], allowedDomains: [] },
              },
            }
          } else if (req.method === 'extension.reload') {
            result = { reloaded: true }
          }
          for (const h of msgHandlers) {
            h({ type: 'response', id: req.id, ok: true, result })
          }
        })
      }
    },
    onMessage(handler) {
      msgHandlers.add(handler)
      return () => msgHandlers.delete(handler)
    },
    onClose(handler) {
      closeHandlers.add(handler)
      return () => closeHandlers.delete(handler)
    },
    close() {
      for (const h of closeHandlers) h()
    },
  }

  return {
    channel,
    detachedIds,
    rpcLog,
    emitBridgeEvent(event: string, params: Record<string, unknown>) {
      for (const h of msgHandlers) {
        h({ type: 'event', event, params })
      }
    },
  }
}

describe('v1.7 Architecture, Schema Validation, Lifecycle GC, Windows Host & TypeScript SDK', () => {
  it('coerces stringified numeric/boolean tool args safely and rejects invalid types, enums, and missing required fields', async () => {
    const clickTool = TOOL_DEFINITIONS.find((t) => t.name === 'browser_click')!
    const coerced = validateAndNormalizeToolArgs(clickTool, {
      target: '#save',
      tabId: '42',
      clickCount: '2',
      force: 'true',
      strict: 'false',
      button: 'left',
      sessionId: 7,
      extraUndefined: undefined,
    })
    expect(coerced).toEqual({
      target: '#save',
      tabId: 42,
      clickCount: 2,
      force: true,
      strict: false,
      button: 'left',
      sessionId: '7',
    })

    // Empty string value on browser_fill MUST be accepted (clearing an input)
    const fillTool = TOOL_DEFINITIONS.find((t) => t.name === 'browser_fill')!
    expect(validateAndNormalizeToolArgs(fillTool, { target: '#email', value: '' })).toEqual({
      target: '#email',
      value: '',
    })

    // Uncoercible tabId MUST fail loudly in executeTool BEFORE touching any active browser tab!
    let managerTouched = false
    const dummyCtx: ToolRuntimeContext = {
      getManager: () => {
        managerTouched = true
        throw new Error('Should never reach manager on invalid schema!')
      },
      listClients: () => [],
    }

    const badTabRes = await executeTool(dummyCtx, 'browser_click', {
      target: '#danger-delete',
      tabId: 'not-a-tab-number',
    })
    expect(badTabRes.isError).toBe(true)
    expect(badTabRes.content[0].text).toContain('Invalid parameter "tabId"')
    expect(managerTouched).toBe(false)

    const missingReqRes = await executeTool(dummyCtx, 'browser_navigate', {})
    expect(missingReqRes.isError).toBe(true)
    expect(missingReqRes.content[0].text).toContain('Missing required parameter "url"')
    expect(managerTouched).toBe(false)

    const badEnumRes = await executeTool(dummyCtx, 'browser_history', { action: 'teleport' })
    expect(badEnumRes.isError).toBe(true)
    expect(badEnumRes.content[0].text).toContain('expected one of [reload, back, forward]')
    expect(managerTouched).toBe(false)

    const unknownRes = await executeTool(dummyCtx, 'browser_nonexistent_tool', {})
    expect(unknownRes.isError).toBe(true)
    expect(unknownRes.content[0].text).toContain('Unknown tool: browser_nonexistent_tool')
  })

  it('carries a panel task label to new and existing tabs independently of explicit group names', async () => {
    const mock = createMockExtensionChannel()
    const sent = vi.spyOn(mock.channel, 'send')
    const transport = new ExtensionBridgeTransport(mock.channel)
    const manager = new SessionManager(transport)
    const ctx = {
      getManager: () => manager, listClients: () => [], defaultClientId: 'local',
      shortcutCapture: new ShortcutCapture('local', 'sp_one', undefined, false, 'conv_demo_1', '订单核对'),
    }
    try {
      const opened = await executeTool(ctx, 'browser_open_tab', { background: true, groupTaskLabel: 'unsafe tool argument' })
      expect(opened.isError, opened.content[0].text).toBeFalsy()
      // A previously attached tab can acquire a label once the user states a
      // clear task. Reject free text even if a caller bypassed the HTTP route.
      const early = { ...ctx, shortcutCapture: new ShortcutCapture('local', 'sp_early', undefined, false,
        'conv_demo_1', 'Check orders for alice@example.test') }
      const first = await executeTool(early, 'browser_select_tab', { tabId: 101, groupTaskLabel: 'Verify orders' })
      expect(first.isError, first.content[0].text).toBeFalsy()
      const selected = await executeTool(ctx, 'browser_select_tab', { tabId: 101 })
      expect(selected.isError, selected.content[0].text).toBeFalsy()
      await executeTool(ctx, 'browser_select_tab', { tabId: 101 })
      const messages = sent.mock.calls.map(([message]) => message).filter((m): m is BridgeRequest =>
        m.type === 'request' && (m.method === 'tabs.attach' || m.method === 'tabs.create'))
      expect(messages.map(m => m.method)).toEqual(['tabs.create', 'tabs.attach', 'tabs.attach', 'tabs.attach'])
      expect(messages.map(m => m.params?.groupTaskLabel)).toEqual(['订单核对', '订单核对', undefined, '订单核对'])
      for (const { params } of messages) {
        expect(params?.groupTask).toBe('conv_demo_1')
        expect(params?.tabGroup).toBeUndefined()
      }
      const ungrouped = await executeTool(ctx, 'browser_select_tab', { tabId: 102, sessionId: 'review', noGroup: true })
      expect(ungrouped.isError, ungrouped.content[0].text).toBeFalsy()
      const selectedTabs = sent.mock.calls.map(([m]) => m).filter((m): m is BridgeRequest =>
        m.type === 'request' && m.method === 'tabs.attach')
      expect(selectedTabs.at(-1)?.params).toMatchObject({
        tabId: 102, noGroup: true, sessionId: 'review', groupTask: 'conv_demo_1', groupTaskLabel: '订单核对',
      })
    } finally {
      manager.dispose()
      await transport.close()
    }
  })

  it.each(['during', 'after'])('stops the original batch if the user takes over %s a wait', async (when) => {
    const mock = createMockExtensionChannel()
    const transport = new ExtensionBridgeTransport(mock.channel)
    const manager = new SessionManager(transport)
    const takeover = () => mock.emitBridgeEvent('tab.detached', { tabId: 101, reason: 'user_takeover' })
    try {
      const tab = await manager.getOrAttachTab(101)
      const resolve = vi.spyOn(manager, 'resolveActiveTab')
      if (when === 'after') {
        // Simulate a successful wait whose last observation coincides with a takeover.
        vi.spyOn(tab.page, 'waitForLocator').mockImplementationOnce(async () => {
          takeover()
          return true
        })
      }
      const batch = executeTool({ getManager: () => manager, listClients: () => [] }, 'browser_batch', {
        tabId: 101,
        steps: [
          when === 'during' ? { action: 'wait', ms: 2500 } : { action: 'wait', selector: '#ready' },
          { action: 'press_key', key: 'Enter' },
        ],
        returnSnapshot: false,
      })
      if (when === 'during') {
        await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(2))
        takeover()
      }
      const result = await batch
      expect(result.isError).toBe(true)
      expect(result.content[0].text).toMatch(/user took over/i)
      expect(resolve).toHaveBeenCalledTimes(2)
      expect(mock.rpcLog.filter(name => name === 'tabs.attach')).toHaveLength(1)
      expect(manager.getAttachedTabCount()).toBe(0)
    } finally {
      manager.dispose()
      await transport.close()
    }
  })

  it('retires in-flight popup and network waits, and prevents old scripts from reacquiring the tab', async () => {
    const mock = createMockExtensionChannel()
    const transport = new ExtensionBridgeTransport(mock.channel)
    const manager = new SessionManager(transport)
    const ctx = { getManager: () => manager, listClients: () => [] }
    try {
      const tab = await manager.getOrAttachTab(101)
      const response = vi.spyOn(tab.network, 'onResponse')
      const script = manager.exec('owned', `
        const t = await tabs.current()
        await new Promise(resolve => { state.resume = resolve })
        await tabs.use(t.tabId)
        await tabs.close(t.tabId)
      `, { tabId: 101, timeoutMs: 2000 })
      const network = executeTool(ctx, 'browser_wait', { tabId: 101, responseUrl: '/future', timeoutMs: 2000 })
      const popup = executeTool(ctx, 'browser_wait', { tabId: 101, popup: true, timeoutMs: 2000 })
      await vi.waitFor(() => {
        expect(response).toHaveBeenCalled()
        expect(mock.rpcLog).toContain('tabs.list')
        expect(manager.listSessions().find(s => s.id === 'owned')?.stateKeys).toContain('resume')
      })
      mock.emitBridgeEvent('tab.detached', { tabId: 101, reason: 'user_takeover' })
      for (const result of await Promise.all([network, popup])) {
        expect(result.isError).toBe(true)
        expect(result.content[0].text).toMatch(/user took over/i)
      }
      // A fresh connection must not restore the old script's permission to act.
      expect(await manager.getOrAttachTab(101)).not.toBe(tab)
      await manager.exec('owned', 'state.resume()', { timeoutMs: 1000 })
      expect((await script).error).toMatch(/user took over/i)
      expect(mock.rpcLog).not.toContain('tabs.close')
    } finally {
      manager.dispose()
      await transport.close()
    }
  })

  it('disposes closed tabs on target_closed / tab.removed while preserving temporarily detached tabs and bounding idle sessions', async () => {
    const mock = createMockExtensionChannel()
    const transport = new ExtensionBridgeTransport(mock.channel)
    const manager = new SessionManager(transport)

    await manager.getOrAttachTab(101)
    await manager.getOrAttachTab(102)
    const resumable = await manager.getOrAttachTab(103)
    const s1 = manager.createSession({ id: 'work-1' })
    expect(s1.id).toBe('work-1')
    await manager.resolveActiveTab({ tabId: 101, sessionId: 'work-1' })
    expect(manager.getAttachedTabCount()).toBe(3)

    // 1. Temporary debugger detach (user cancelled banner) keeps tab state alive for re-attach
    mock.emitBridgeEvent('tab.detached', { tabId: 103, reason: 'canceled_by_user' })
    expect(manager.getAttachedTabCount()).toBe(2)
    expect(await manager.getOrAttachTab(103)).toBe(resumable)
    expect(manager.getAttachedTabCount()).toBe(3)

    // 2. Permanent target_closed & tab.removed events MUST dispose and evict BrowserPilotTab from memory
    mock.emitBridgeEvent('tab.detached', { tabId: 101, reason: 'target_closed' })
    expect(manager.getAttachedTabCount()).toBe(2)
    expect(manager.listSessions().find((s) => s.id === 'work-1')?.activeTabId).toBeUndefined()

    mock.emitBridgeEvent('tab.removed', { tabId: 102 })
    expect(manager.getAttachedTabCount()).toBe(1)

    // 3. Bounded LRU session eviction preserves 'default' and caps non-default sessions at <= 50
    manager.createSession({ id: 'default' })
    for (let i = 0; i < 65; i++) {
      manager.createSession({ id: `ephemeral-${i}` })
    }
    const remainingIds = manager.listSessions().map((s) => s.id)
    expect(remainingIds).toContain('default')
    expect(remainingIds).toContain('ephemeral-64')
    expect(remainingIds.length).toBeLessThanOrEqual(50)

    // 4. Playwright misuse guards inside exec sandbox return actionable BrowserPilot guidance without blocking local `const page`
    const badGoto = await manager.exec('guard-1', `await page.goto("https://example.com")`)
    expect(badGoto.error).toContain('Playwright "page.goto()" is not used')
    expect(badGoto.error).toContain('tabs.open(url)')

    const badRole = await manager.exec('guard-1', `await page.getByRole("button").click()`)
    expect(badRole.error).toContain('Playwright "page.getByRole()" is not used')
    expect(badRole.error).toContain("role=button")

    const badRequire = await manager.exec('guard-1', `const pw = require("playwright")`)
    expect(badRequire.error).toContain('100% pure CDP')

    const shadowedLocal = await manager.exec('guard-1', `const page = { customVal: 99 }; return page.customVal`)
    expect(shadowedLocal.error).toBeUndefined()
    expect(shadowedLocal.returnValue).toBe(99)

    // 4b. Restricted exec guardrail blocks host modules AND dynamic eval/Function codegen while allowing normal JS
    const blockedFs = await manager.exec('guard-r', `require('fs')`, { sandboxMode: 'restricted' })
    expect(blockedFs.error).toContain('Blocked module "fs"')

    const blockedEval = await manager.exec('guard-r', `eval('1 + 1')`, { sandboxMode: 'restricted' })
    expect(blockedEval.error).toMatch(/Code generation from strings disallowed/i)

    const blockedFnCtor = await manager.exec(
      'guard-r',
      `const F = ({}).constructor.constructor; return F('return process')()`,
      { sandboxMode: 'restricted' },
    )
    expect(blockedFnCtor.error).toMatch(/Code generation from strings disallowed/i)

    const normalRestricted = await manager.exec('guard-r', `return [1, 2, 3].map((x) => x * 2)`, {
      sandboxMode: 'restricted',
    })
    expect(normalRestricted.error).toBeUndefined()
    expect(normalRestricted.returnValue).toEqual([2, 4, 6])

    // 5. Extension idle reload RPC works cleanly over ExtensionBridgeTransport
    const reloadRes = await transport.reloadExtension({ force: false })
    expect(reloadRes.reloaded).toBe(true)

    // 6. readTabsContext auto-detaches previously-unattached tabs (tab 104) while keeping already-attached tabs (tab 103)
    const readRes = await manager.readTabsContext({ tabIds: [103, 104], mode: 'summary' })
    expect(readRes.tabs).toHaveLength(2)
    expect(mock.detachedIds).toContain(104)
    expect(mock.detachedIds).not.toContain(103)
    expect(manager.getAttachedTabCount()).toBe(1)

    // 7. Batch-1 RPC waterfall elimination:
    //    - config.updated populates ExtensionBridgeTransport config cache (0 extra RPCs)
    //    - getOrAttachTab skips redundant tabs.attach on already-attached initialized tabs
    //    - runWithFeedback tracks opened tabs via tab.created event with 0 tabs.list RPCs
    mock.emitBridgeEvent('config.updated', {
      approvalMode: 'off',
      paused: false,
      config: {
        approvalMode: 'off',
        autoAttach: true,
        paused: false,
        domainRules: { blockedDomains: [], allowedDomains: [] },
      },
    })
    const tab103 = await manager.getOrAttachTab(103)
    const rpcStart = mock.rpcLog.length
    const cachedCfg = await transport.getExtensionConfig()
    expect(cachedCfg?.approvalMode).toBe('off')
    await manager.getOrAttachTab(103)
    const { feedback } = await tab103.runWithFeedback(async () => {
      mock.emitBridgeEvent('tab.created', { tabId: 205, openerTabId: 103, url: 'https://example.com/pop', title: 'Pop' })
      return 'ok'
    }, { settle: false })
    const newRpcs = mock.rpcLog.slice(rpcStart)
    expect(newRpcs).not.toContain('extension.getState')
    expect(newRpcs).not.toContain('extension.getConfig')
    expect(newRpcs).not.toContain('tabs.attach')
    expect(newRpcs).not.toContain('tabs.list')
    expect(feedback.openedTabIds).toEqual([205])

    manager.dispose()
    await transport.close()
  })

  it('reduces upfront MCP schema payload by >60% in default core mode while supporting --caps and --full', () => {
    const coreTools = resolveMcpToolDefinitions()
    const fullTools = resolveMcpToolDefinitions({ full: true })
    const customCaps = resolveMcpToolDefinitions({ capabilities: 'devtools,media' })

    expect(coreTools.length).toBe(CORE_MCP_TOOL_NAMES.size)
    expect(coreTools.length).toBe(22)
    expect(fullTools.length).toBe(60)
    expect(customCaps.some((t) => t.name === 'browser_debugger')).toBe(true)
    expect(customCaps.some((t) => t.name === 'browser_trace')).toBe(true)
    expect(customCaps.some((t) => t.name === 'browser_gif')).toBe(true)
    expect(customCaps.some((t) => t.name === 'browser_cookies')).toBe(false)

    const coreBytes = Buffer.byteLength(JSON.stringify(coreTools), 'utf8')
    const fullBytes = Buffer.byteLength(JSON.stringify(fullTools), 'utf8')
    expect(coreBytes).toBeLessThan(fullBytes * 0.4)
  })

  it('serves authenticated Streamable HTTP MCP (/mcp & /health), parses replay workflows, and generates cross-platform daemon auto-start services', async () => {
    // 1. Cross-platform auto-start service manifests (macOS launchd, Linux systemd, Windows Startup)
    const plist = buildMacLaunchAgentPlist({ nodePath: '/usr/bin/node', cliPath: '/app/cli.js', host: '127.0.0.1', port: 19888, logPath: '/tmp/bp.log' })
    expect(plist).toContain('com.browserpilot.daemon')
    expect(plist).toContain('<key>RunAtLoad</key>')
    const systemd = buildLinuxSystemdUnit({ nodePath: '/usr/bin/node', cliPath: '/app/cli.js', host: '127.0.0.1', port: 19888 })
    expect(systemd).toContain('ExecStart="/usr/bin/node" "/app/cli.js" daemon run')
    const winCmd = buildWindowsStartupScript({ nodePath: 'C:\\node.exe', cliPath: 'C:\\cli.js', host: '127.0.0.1', port: 19888 })
    expect(winCmd).toContain('daemon run')
    const drySvc = await installDaemonService({ dryRun: true, platform: 'darwin', homeDir: '/tmp/fake-home' })
    expect(drySvc.servicePath).toContain('com.browserpilot.daemon.plist')

    // 2. Workflow JSON parser accepts both array and { steps } envelope
    const flowA = parseWorkflowPayload('[{"action":"navigate","url":"https://example.com"}]')
    const flowB = parseWorkflowPayload('{"name":"Smoke","steps":[{"action":"click","target":"#ok"}]}')
    expect(flowA.steps).toHaveLength(1)
    expect(flowB.name).toBe('Smoke')

    // 3. Authenticated Streamable HTTP MCP server (/health, 401 auth guard, initialize + tools/list)
    const httpMcp = await startMcpHttpServer({
      httpHost: '127.0.0.1',
      httpPort: 0,
      httpToken: 'mcp-secret-token-xyz',
    })
    try {
      const health = (await (await fetch(`http://127.0.0.1:${httpMcp.port}/health`)).json()) as {
        ok: boolean
        transport: string
        tools: number
      }
      expect(health.ok).toBe(true)
      expect(health.transport).toBe('streamable-http')
      expect(health.tools).toBe(22)

      // Unauthorized POST /mcp must be rejected with 401
      const unauth = await fetch(httpMcp.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      })
      expect(unauth.status).toBe(401)

      // Authorized initialize + tools/list succeeds cleanly over Streamable HTTP!
      const initRes = await fetch(httpMcp.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: 'Bearer mcp-secret-token-xyz',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
        }),
      })
      expect(initRes.status).toBe(200)
      const sessionId = initRes.headers.get('mcp-session-id')
      expect(sessionId).toBeTruthy()

      const listRes = await fetch(httpMcp.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: 'Bearer mcp-secret-token-xyz',
          'mcp-session-id': sessionId!,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      })
      expect(listRes.status).toBe(200)
      const listRaw = await listRes.text()
      expect(listRaw).toContain('browser_snapshot')
      expect(listRaw).toContain('browser_exec')
    } finally {
      await httpMcp.close()
    }
  })

  it('generates Windows (win32) Native Messaging .cmd wrapper and HKCU registry host manifests cleanly', async () => {
    const winTargets = getNativeMessagingHostDirs('win32')
    expect(winTargets.length).toBeGreaterThanOrEqual(4)
    expect(winTargets.map((t) => t.name)).toContain('Google Chrome')
    expect(winTargets.map((t) => t.name)).toContain('Microsoft Edge')
    expect(winTargets[0].registryKey).toContain('HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.browserpilot.bridge')

    const dry = await installNativeHost({
      extensionIds: ['jgfmchhmcnkfiogeenjckefcllkajdod'],
      platform: 'win32',
      dryRun: true,
    })
    expect(dry.wrapperPath.endsWith('browserpilot-native-host.cmd')).toBe(true)
    expect(dry.manifestJson.allowed_origins).toEqual([
      'chrome-extension://jgfmchhmcnkfiogeenjckefcllkajdod/',
    ])
    expect(dry.installedManifests.some((m) => Boolean(m.registryKey))).toBe(true)
  })

  it('ships a classic-IIFE idempotent content-script, synchronized versions/skill doc, and self-contained TypeScript .d.ts SDK', async () => {
    // 1. Version sync check across all 7 manifests/packages/constants
    const { stdout: verOut } = await execFileAsync(process.execPath, [
      path.join(repoRoot, 'scripts', 'sync-version.mjs'),
      '--check',
    ])
    expect(verOut).toContain('packages/server/package.json')

    // 2. Single-source skill doc & README tool matrices stay 100% synchronized with all 60 registered tools
    expect(TOOL_DEFINITIONS.length).toBe(60)
    expect(BROWSERPILOT_SKILL_DOC).toContain('60 MCP tools')
    expect(BROWSERPILOT_SKILL_DOC).toContain('browserpilot codegen')
    expect(BROWSERPILOT_SKILL_DOC).toContain('browserpilot run')
    expect(BROWSERPILOT_SKILL_DOC).toContain('browserpilot trace')

    // Every TOOL_DEFINITION must belong to exactly one tier (core or one capability group)
    const groupedToolNames = new Set<string>(CORE_MCP_TOOL_NAMES)
    for (const groupSet of Object.values(CAPABILITY_GROUP_TOOLS)) {
      for (const toolName of groupSet) {
        expect(groupedToolNames.has(toolName)).toBe(false)
        groupedToolNames.add(toolName)
      }
    }
    const registeredToolNames = new Set(TOOL_DEFINITIONS.map((t) => t.name))
    expect(groupedToolNames).toEqual(registeredToolNames)

    const readmeEn = await fs.readFile(path.join(repoRoot, 'README.md'), 'utf8')
    const readmeZh = await fs.readFile(path.join(repoRoot, 'README.zh-CN.md'), 'utf8')
    for (const toolName of registeredToolNames) {
      expect(readmeEn).toContain(toolName)
      expect(readmeZh).toContain(toolName)
    }
    expect(readmeEn).not.toMatch(/\b53 Tools\b|\b19-tool\b/)
    expect(readmeZh).not.toMatch(/共 53 个工具|19 个低 Token 核心工具/)

    // 3. Extension content-script.js is bundled as an IIFE with idempotent __browserpilotContentBooted guard
    const contentJs = await fs.readFile(
      path.join(repoRoot, 'packages', 'extension', 'dist', 'content-script.js'),
      'utf8',
    )
    expect(contentJs.trimStart()).toMatch(/^("use strict";\s*)?\(\(\) => \{/)
    expect(contentJs).toContain('__browserpilotContentBooted')
    expect(contentJs).not.toMatch(/^\s*(import|export)\s/m)

    // 4. External TypeScript SDK consumer compiles against browserpilot-cdp .d.ts with ZERO workspace leaks
    const tmpConsumer = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'bp-sdk-consumer-')))
    try {
      await fs.mkdir(path.join(tmpConsumer, 'node_modules', '@types'), { recursive: true })
      const linkType = process.platform === 'win32' ? 'junction' : 'dir'
      // Mirror the npm file list. Linking the entire workspace hides omissions from package.json#files.
      const packArgs = ['pack', '--json', '--offline', '--dry-run', '--ignore-scripts']
      const pack = process.platform === 'win32'
        ? await execFileAsync('cmd.exe', ['/d', '/c', 'npm', ...packArgs], { cwd: serverRoot })
        : await execFileAsync('npm', packArgs, { cwd: serverRoot })
      const [manifest] = JSON.parse(pack.stdout) as Array<{ files: Array<{ path: string }> }>
      const modules = path.join(tmpConsumer, 'node_modules')
      const installed = path.join(modules, 'browserpilot-cdp')
      const dirs = new Set(manifest.files.map(file => path.dirname(path.join(installed, file.path))))
      await Promise.all([...dirs].map(dir => fs.mkdir(dir, { recursive: true })))
      for (let i = 0; i < manifest.files.length; i += 8) {
        await Promise.all(manifest.files.slice(i, i + 8).map(file =>
          fs.copyFile(path.join(serverRoot, file.path), path.join(installed, file.path))))
      }
      const metadata = JSON.parse(await fs.readFile(path.join(installed, 'package.json'), 'utf8'))
      for (const dependency of Object.keys(metadata.dependencies)) {
        const dest = path.join(modules, dependency)
        await fs.mkdir(path.dirname(dest), { recursive: true })
        await fs.symlink(await fs.realpath(path.join(serverRoot, 'node_modules', dependency)), dest, linkType)
      }
      const entry = path.join(installed, metadata.bin.browserpilot)
      const cli = async (...args: string[]) =>
        (await execFileAsync(process.execPath, [entry, ...args], { cwd: tmpConsumer })).stdout.trim()
      expect(await cli('version')).toBe(metadata.version)
      const skill = await cli('skill', '--path')
      expect(skill).toBe(path.join(installed, 'dist', 'skills', 'browserpilot'))
      expect(await cli('skill', '--raw')).toMatch(/^---\r?\nname: browserpilot/)
      expect(await cli('skill', '--reference')).toContain('browser_action_recorder')
      expect(JSON.parse(await fs.readFile(path.join(installed, 'extension', 'manifest.json'), 'utf8')).version).toBe(metadata.version)
      await fs.symlink(
        await fs.realpath(path.join(repoRoot, 'node_modules', '@types', 'node')),
        path.join(tmpConsumer, 'node_modules', '@types', 'node'),
        linkType,
      )
      await fs.symlink(
        await fs.realpath(path.join(serverRoot, 'node_modules', '@types', 'ws')),
        path.join(tmpConsumer, 'node_modules', '@types', 'ws'),
        linkType,
      )

      await fs.writeFile(
        path.join(tmpConsumer, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            target: 'ES2022',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            strict: true,
            skipLibCheck: false,
            noEmit: true,
          },
          include: ['consumer.ts'],
        }),
      )

      await fs.writeFile(
        path.join(tmpConsumer, 'consumer.ts'),
        `import {
          BROWSERPILOT_VERSION,
          BrowserPilotDaemon,
          DaemonClient,
          DirectCDPTransport,
          SessionManager,
          computeStableDomSelector,
          validateAndNormalizeToolArgs,
          parseWorkflowPayload,
          runSingleReplayStep,
          type BrowserTarget,
          type ReplayFlowFile,
          type Locator,
          type PageController,
          type TraceData,
        } from 'browserpilot-cdp'

        export function verifyTypes(page: PageController): Locator {
          const v: string = BROWSERPILOT_VERSION
          void v
          void BrowserPilotDaemon
          void DaemonClient
          void DirectCDPTransport
          void SessionManager
          void computeStableDomSelector
          void validateAndNormalizeToolArgs
          const target: BrowserTarget = {clientId:'test',tabId:42}
          const flow: ReplayFlowFile = parseWorkflowPayload('[{"action":"click","target":"#item"}]')
          void target
          void flow
          void runSingleReplayStep
          const trace: Partial<TraceData> = {}
          void trace
          return page.locator('role=button[name="Save"]')
        }
        `,
      )

      const tscBin = path.join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc')
      try {
        await execFileAsync(process.execPath, [tscBin, '-p', path.join(tmpConsumer, 'tsconfig.json')])
      } catch (err) {
        const e = err as { message?: string; stdout?: string; stderr?: string }
        throw new Error(`SDK consumer tsc failed:\n${e.stdout || ''}\n${e.stderr || ''}\n${e.message || ''}`)
      }
    } finally {
      await fs.rm(tmpConsumer, { recursive: true, force: true }).catch(() => {})
    }
  }, 60_000)
})
