import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ExtensionBridgeTransport, SessionManager, type ExtensionChannel } from '@browserpilot/core'
import type { BridgeMessage, BridgeRequest } from '@browserpilot/protocol'
import {
  BROWSERPILOT_MCP_INSTRUCTIONS,
  BrowserPilotDaemon,
  buildHostStopHookSnippet,
  DaemonClient,
  ensureOwnerAuthBinary,
  isOwnerAuthRequired,
  listTrustedDomains,
  normalizeMcpInputSchema,
  OwnerAuthError,
  runHookCommand,
  runTrustCommand,
  startMcpHttpServer,
  TOOL_DEFINITIONS,
  validateStrictMcpToolSchema,
  verifyDeviceOwner,
  writeSecurityConfig,
} from '../src/index.js'

const execFileAsync = promisify(execFile)

function createTabLifecycleMockChannel() {
  const msgHandlers = new Set<(m: BridgeMessage) => void>()
  const closeHandlers = new Set<() => void>()
  const detachedIds: number[] = []
  const closedIds: number[] = []
  let nextCreatedId = 200

  const channel: ExtensionChannel = {
    send(msg: BridgeMessage) {
      if (msg.type !== 'request') return
      const req = msg as BridgeRequest
      queueMicrotask(() => {
        let result: unknown = {}
        if (req.method === 'tabs.create') {
          const tabId = ++nextCreatedId
          result = {
            tabId,
            url: String(req.params?.url ?? 'about:blank'),
            title: `Created ${tabId}`,
            active: true,
            attached: false,
          }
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
        } else if (req.method === 'tabs.close') {
          closedIds.push(Number(req.params?.tabId))
          result = { closed: true }
        } else if (req.method === 'tabs.list') {
          result = {
            tabs: [
              { tabId: 101, url: 'https://example.com/user-tab', title: 'User Tab', active: true, attached: false },
            ],
          }
        }
        for (const h of msgHandlers) {
          h({ type: 'response', id: req.id, ok: true, result })
        }
      })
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

  return { channel, detachedIds, closedIds }
}

async function createMockAuthScript(dir: string, name: string, exitCode: number, stderrMsg = ''): Promise<string> {
  const scriptPath = path.join(dir, name)
  const body = `${stderrMsg ? `process.stderr.write(${JSON.stringify(`${stderrMsg}\n`)});\n` : ''}process.exit(${exitCode});\n`
  await fs.writeFile(scriptPath, body, { mode: 0o700 })
  return scriptPath
}

describe('LCU-Inspired Enhancements: Strict MCP Schemas, Host Stop Hooks & macOS Owner Auth', () => {
  let tempHome = ''

  beforeEach(async () => {
    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-lcu-test-'))
    vi.stubEnv('BROWSERPILOT_HOME', tempHome)
    vi.stubEnv('BROWSERPILOT_REQUIRE_OWNER_AUTH', '')
    vi.stubEnv('BROWSERPILOT_OWNER_AUTH_BIN', '')
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    await fs.rm(tempHome, { recursive: true, force: true })
  })

  it('guarantees all 60 MCP tool schemas satisfy strict multi-host constraints and emits MCP initialize.instructions', async () => {
    expect(TOOL_DEFINITIONS.length).toBe(60)
    const allIssues = TOOL_DEFINITIONS.flatMap((t) => validateStrictMcpToolSchema(t))
    expect(allIssues).toEqual([])

    // Schema normalizer strips accidental top-level combinators (e.g., Antigravity oneOf quirk)
    const normalized = normalizeMcpInputSchema({
      type: 'object',
      oneOf: [{ required: ['a'] }, { required: ['b'] }],
      anyOf: [],
      allOf: [],
      properties: { a: { type: 'string' } },
    } as unknown as (typeof TOOL_DEFINITIONS)[number]['inputSchema'])
    expect('oneOf' in normalized).toBe(false)
    expect('anyOf' in normalized).toBe(false)
    expect('allOf' in normalized).toBe(false)
    expect(normalized.type).toBe('object')
    expect(normalized.properties).toEqual({ a: { type: 'string' } })

    // Verify Streamable HTTP MCP initialize returns `instructions`
    const httpMcp = await startMcpHttpServer({
      httpHost: '127.0.0.1',
      httpPort: 0,
      httpToken: 'mcp-instructions-token',
    })
    try {
      const initRes = await fetch(httpMcp.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: 'Bearer mcp-instructions-token',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
        }),
      })
      expect(initRes.status).toBe(200)
      const bodyText = await initRes.text()
      expect(bodyText).toContain('browser_snapshot')
      expect(bodyText).toContain('browser_exec')
      expect(bodyText).toContain('browser_handoff')
      expect(bodyText).toContain('browser_tabs')
      expect(bodyText).toMatch(/reuse .*tabId/i)
      expect(bodyText).toMatch(/omit `tabGroup` unless the user/i)
      expect(BROWSERPILOT_MCP_INSTRUCTIONS).toContain('pure CDP')
    } finally {
      await httpMcp.close()
    }
  })

  it('detaches attached tabs and optionally closes ONLY agent-opened tabs in SessionManager.endTurn()', async () => {
    const mock = createTabLifecycleMockChannel()
    const transport = new ExtensionBridgeTransport(mock.channel)
    const manager = new SessionManager(transport)

    // 1. Pre-existing user tab (101) + agent-opened tabs in two sessions (s1 -> 201, s2 -> 202)
    await manager.getOrAttachTab(101)
    manager.createSession({ id: 's1' })
    manager.createSession({ id: 's2' })
    const tab201 = await manager.openTab({ url: 'https://example.com/s1', sessionId: 's1' })
    const tab202 = await manager.openTab({ url: 'https://example.com/s2', sessionId: 's2' })
    expect(tab201.tabId).toBe(201)
    expect(tab202.tabId).toBe(202)

    // Scoped cleanup for s1 with closeOpenedTabs closes ONLY 201, leaving 101 and 202 untouched
    const s1Cleanup = await manager.endTurn({ sessionId: 's1', closeOpenedTabs: true })
    expect(s1Cleanup.closedTabIds).toEqual([201])
    expect(s1Cleanup.detachedTabIds).toEqual([])
    expect(mock.closedIds).toEqual([201])
    expect(manager.getAttachedTabCount()).toBe(2)

    // Default global endTurn detaches remaining attached tabs (101 & 202) WITHOUT closing any tab
    const defaultCleanup = await manager.endTurn()
    expect(defaultCleanup.closedTabIds).toEqual([])
    expect(defaultCleanup.detachedTabIds.sort((a, b) => a - b)).toEqual([101, 202])
    expect(mock.closedIds).toEqual([201])
    expect(manager.getAttachedTabCount()).toBe(0)

    // Global endTurn with closeOpenedTabs closes newly agent-opened tab (203) while only detaching user tab (101)
    await manager.getOrAttachTab(101)
    const tab203 = await manager.openTab({ url: 'https://example.com/temp' })
    expect(tab203.tabId).toBe(203)
    const fullCleanup = await manager.endTurn({ closeOpenedTabs: true, detachTabs: true })
    expect(fullCleanup.closedTabIds).toEqual([203])
    expect(fullCleanup.detachedTabIds).toEqual([101])
    expect(mock.closedIds).toEqual([201, 203])
    expect(manager.getAttachedTabCount()).toBe(0)

    manager.dispose()
    await transport.close()
  })

  it('generates host Stop hook snippets, handles POST /api/turn-ended, and exits silently when daemon is offline', async () => {
    const claude = buildHostStopHookSnippet('claude', { nodePath: '/usr/bin/node', cliPath: '/app/cli.js' })
    const codex = buildHostStopHookSnippet('codex', {
      nodePath: '/usr/bin/node',
      cliPath: '/app/cli.js',
      closeOpenedTabs: true,
    })
    const agy = buildHostStopHookSnippet('antigravity', { nodePath: '/usr/bin/node', cliPath: '/app/cli.js' })

    expect(claude.targetFile).toContain('.claude/settings.json')
    expect((claude.json as { hooks: { Stop: unknown[] } }).hooks.Stop).toHaveLength(1)
    expect(codex.command).toContain('--close-opened')
    expect(codex.command).toContain('--hook-json')
    expect(agy.targetFile).toContain('hooks.json')
    const agyStop = (agy.json as Record<string, { Stop: Array<{ command: string }> }>)['browserpilot-turn-cleanup'].Stop
    expect(agyStop).toHaveLength(1)
    expect(agyStop[0].command).toContain('hook turn-ended --hook-json')

    // Offline `hook turn-ended --hook-json` outputs `{}` cleanly without starting daemon or throwing
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      await runHookCommand(['hook', 'turn-ended'], { 'hook-json': true })
      expect(logSpy).toHaveBeenCalledWith('{}')
    } finally {
      logSpy.mockRestore()
    }

    // Online Daemon `POST /api/turn-ended` succeeds gracefully even with 0 browsers connected
    const daemon = new BrowserPilotDaemon()
    const cfg = await daemon.start({ host: '127.0.0.1', port: 0, token: 'turn-test-token', persistRuntime: false })
    try {
      const client = new DaemonClient(cfg)
      const res = await client.notifyTurnEnded({ closeOpenedTabs: true })
      expect(res).toEqual({ ok: true, detachedTabIds: [], closedTabIds: [] })
    } finally {
      await daemon.stop()
    }
  })

  it('enforces optional owner-auth on trust mutations (CLI + Daemon HTTP) and prevents unverified auth disable', async () => {
    const approveBin = await createMockAuthScript(tempHome, 'auth-ok.mjs', 0)
    const denyBin = await createMockAuthScript(tempHome, 'auth-deny.mjs', 1, 'User canceled Touch ID')
    const unavailBin = await createMockAuthScript(tempHome, 'auth-unavail.mjs', 2, 'No GUI session')

    expect(await verifyDeviceOwner({ reason: 'test ok', binaryPath: approveBin })).toMatchObject({
      approved: true,
      status: 'approved',
      method: 'custom-binary',
    })
    expect(await verifyDeviceOwner({ reason: 'test deny', binaryPath: denyBin })).toMatchObject({
      approved: false,
      status: 'denied',
      message: 'User canceled Touch ID',
    })
    expect(await verifyDeviceOwner({ reason: 'test unavail', binaryPath: unavailBin })).toMatchObject({
      approved: false,
      status: 'unavailable',
      message: 'No GUI session',
    })

    // Daemon HTTP `/api/security/trust` lifecycle
    const daemon = new BrowserPilotDaemon()
    const cfg = await daemon.start({ host: '127.0.0.1', port: 0, token: 'trust-test-token', persistRuntime: false })
    const base = `http://${cfg.host}:${cfg.port}`
    const headers = {
      Authorization: `Bearer ${cfg.token}`,
      'Content-Type': 'application/json',
    }

    try {
      // 1. Default (owner-auth disabled): add + list + delete works without prompt
      vi.stubEnv('BROWSERPILOT_REQUIRE_OWNER_AUTH', '0')
      const addRes = await fetch(`${base}/api/security/trust`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ domain: 'https://github.com/org/repo' }),
      })
      expect(addRes.status).toBe(200)
      const addData = (await addRes.json()) as { domain: string; trustedDomains: string[]; ownerAuthVerified: boolean }
      expect(addData.domain).toBe('github.com')
      expect(addData.trustedDomains).toContain('github.com')
      expect(addData.ownerAuthVerified).toBe(false)

      // 2. Owner-auth enabled + denying binary -> HTTP 403 and list unchanged
      vi.stubEnv('BROWSERPILOT_REQUIRE_OWNER_AUTH', '1')
      vi.stubEnv('BROWSERPILOT_OWNER_AUTH_BIN', denyBin)
      const deniedRes = await fetch(`${base}/api/security/trust`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ domain: 'evil.example' }),
      })
      expect(deniedRes.status).toBe(403)
      expect(await listTrustedDomains()).not.toContain('evil.example')

      // 3. Owner-auth enabled + approving binary -> HTTP 200 with ownerAuthVerified: true
      vi.stubEnv('BROWSERPILOT_OWNER_AUTH_BIN', approveBin)
      const okRes = await fetch(`${base}/api/security/trust`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ domain: 'approved.example' }),
      })
      expect(okRes.status).toBe(200)
      const okData = (await okRes.json()) as { ownerAuthVerified: boolean; trustedDomains: string[] }
      expect(okData.ownerAuthVerified).toBe(true)
      expect(okData.trustedDomains).toContain('approved.example')

      const delRes = await fetch(`${base}/api/security/trust?domain=approved.example`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${cfg.token}` },
      })
      expect(delRes.status).toBe(200)
      expect(await listTrustedDomains()).not.toContain('approved.example')
    } finally {
      await daemon.stop()
    }

    // 4. Persistent security.json: disabling owner-auth via CLI requires owner verification!
    vi.stubEnv('BROWSERPILOT_REQUIRE_OWNER_AUTH', '')
    await writeSecurityConfig({ requireOwnerAuth: true })
    expect(await isOwnerAuthRequired()).toBe(true)

    vi.stubEnv('BROWSERPILOT_OWNER_AUTH_BIN', denyBin)
    await expect(runTrustCommand(['trust', 'auth', 'off'], {})).rejects.toThrow(OwnerAuthError)
    expect(await isOwnerAuthRequired()).toBe(true)

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      vi.stubEnv('BROWSERPILOT_OWNER_AUTH_BIN', approveBin)
      await runTrustCommand(['trust', 'auth', 'off'], {})
      expect(await isOwnerAuthRequired()).toBe(false)
    } finally {
      logSpy.mockRestore()
    }
  })

  it('compiles and caches the native macOS Swift owner-auth helper cleanly without triggering a GUI prompt', async () => {
    if (process.platform !== 'darwin') return
    vi.stubEnv('BROWSERPILOT_OWNER_AUTH_BIN', '')

    const first = await ensureOwnerAuthBinary()
    expect(first.ok).toBe(true)
    expect(first.compiled).toBe(true)
    expect(first.binaryPath).toBeTruthy()

    // Second call uses SHA-256 cache with zero recompilation
    const second = await ensureOwnerAuthBinary()
    expect(second.ok).toBe(true)
    expect(second.compiled).toBe(false)
    expect(second.binaryPath).toBe(first.binaryPath)

    // Invoking `--help` exits cleanly with code 64 and NEVER opens a Touch ID prompt
    let exitCode: number | string | undefined
    try {
      await execFileAsync(first.binaryPath!, ['--help'], { timeout: 5_000 })
    } catch (err) {
      exitCode = (err as { code?: number | string }).code
    }
    expect(exitCode).toBe(64)
  }, 30_000)
})
