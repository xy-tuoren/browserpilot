import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import http from 'node:http'
import { once } from 'node:events'
import os from 'node:os'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import { BROWSERPILOT_VERSION } from '@browserpilot/protocol'
import { resolveCrossPlatformSpawn } from '../src/agent/spawn-args.js'
import { compareSemver, DaemonClient } from '../src/client.js'
import { BrowserPilotDaemon } from '../src/daemon.js'
import { runCli } from './helpers/cli.js'
import { detectSystemLocale } from '../src/cli/locale.js'
import { reconcileRunningDaemonForSetup } from '../src/cli/setup-doctor.js'
import type { DaemonConfigFile } from '../src/config.js'
import {
  buildNativeHostWrapperScript,
  buildSetupAllowedExtensionIds,
  CHROME_WEB_STORE_EXTENSION_ID,
  computeChromeExtensionId,
  installNativeHost,
  syncExtensionToHome,
} from '../src/native-install.js'

const TEST_CFG: DaemonConfigFile = { host: '127.0.0.1', port: 19999, token: 'test-token' }

async function createMockDaemonServer(options: {
  version: string
  clients?: Array<{ clientId: string; attachedTabCount: number; transport?: string }>
  liveTabs?: Record<string, Array<{ tabId: number; attached?: boolean }>>
  activeRuns?: string[]
}): Promise<{
  port: number
  token: string
  shutdownCount: () => number
  close: () => Promise<void>
}> {
  let shutdowns = 0
  const token = 'auto-restart-test-token'
  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401)
      res.end(JSON.stringify({ error: 'Unauthorized' }))
      return
    }
    if (req.method === 'GET' && req.url === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          ok: true,
          version: options.version,
          pid: process.pid,
          uptimeMs: 100,
          clients: options.clients ?? [],
        }),
      )
      return
    }
    if (req.method === 'GET' && req.url === '/api/agents') {
      res.end(JSON.stringify({ ok: true, agents: [], activeRuns: options.activeRuns ?? [] }))
      return
    }
    if (req.method === 'POST' && req.url === '/api/tool' && options.liveTabs) {
      let raw = ''
      req.on('data', data => { raw += data })
      req.on('end', () => {
        const { name, args } = JSON.parse(raw)
        const tabs = name === 'browser_tabs' && options.liveTabs?.[args.clientId]
        res.end(JSON.stringify({ content: [], meta: { tabs } }))
      })
      return
    }
    if (req.method === 'POST' && req.url === '/api/shutdown') {
      shutdowns += 1
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      setTimeout(() => {
        server.close()
      }, 20)
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    port,
    token,
    shutdownCount: () => shutdowns,
    close: async () => {
      if (!server.listening) return
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

describe('stale daemon auto-restart on setup and idle connectOrStart', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it.each([
    { scenario: 'all idle', tabs: [{ tabId: 42, attached: false }], expected: 'would-restart' },
    { scenario: 'a second browser still working', tabs: [{ tabId: 42, attached: true }], expected: 'deferred' },
    { scenario: 'missing attachment status', tabs: [{ tabId: 42 }], expected: 'deferred' },
    { scenario: 'empty list', tabs: [], expected: 'deferred' },
    { scenario: 'unavailable bridge', tabs: undefined, expected: 'deferred' },
    { scenario: 'agent between steps', tabs: [{ tabId: 42, attached: false }], activeRuns: ['running'], expected: 'deferred' },
  ])('checks legacy cached counts before setup with $scenario', async ({ tabs, expected, activeRuns }) => {
    const idle = [{ tabId: 42, attached: false }]
    const mock = await createMockDaemonServer({
      version: '0.5.8',
      clients: [
        { clientId: 'a', transport: 'extension-ws', attachedTabCount: 4 },
        { clientId: 'b', transport: 'extension-native', attachedTabCount: 0 },
      ],
      liveTabs: tabs && { a: idle, b: tabs },
      activeRuns,
    })
    try {
      const cfg = { ...TEST_CFG, port: mock.port, token: mock.token }
      expect(await reconcileRunningDaemonForSetup(cfg, { dryRun: true })).toMatchObject({ status: expected })
      if (expected === 'deferred') {
        expect(await reconcileRunningDaemonForSetup(cfg)).toMatchObject({ status: 'deferred', reason: 'busy' })
      }
      expect(mock.shutdownCount()).toBe(0)
    } finally {
      await mock.close()
    }
  })

  it('compares semver strings accurately including prereleases and malformed inputs', () => {
    expect(compareSemver('0.5.1', '0.5.0')).toBe(1)
    expect(compareSemver('0.5.0', '0.5.1')).toBe(-1)
    expect(compareSemver('0.5.1', '0.5.1')).toBe(0)
    expect(compareSemver('v1.0.0', '0.9.9')).toBe(1)
    expect(compareSemver('0.5.1', '0.5.1-rc.1')).toBe(1)
    expect(compareSemver('0.5.1-beta.1', '0.5.1')).toBe(-1)
    expect(compareSemver('invalid', '0.5.0')).toBe(0)
  })

  it('reconciles daemon state during setup across stopped, up-to-date, dry-run, stale restart, and error paths', async () => {
    const reload = vi.fn(async () => {})
    const restart = vi.fn(async () => ({ ok: true, version: '0.5.1', clients: [{ clientId: 'c1', attachedTabCount: 0 }] }))

    // 1. Stopped daemon: never spawns or reloads
    const stopped = await reconcileRunningDaemonForSetup(TEST_CFG, {
      synced: true,
      expectedVersion: '0.5.1',
      deps: { probe: async () => null, reloadExtensions: reload, restart },
    })
    expect(stopped).toEqual({ status: 'stopped' })
    expect(reload).not.toHaveBeenCalled()
    expect(restart).not.toHaveBeenCalled()

    // 2. Up-to-date daemon: reloads synced extensions, does NOT restart
    const upToDate = await reconcileRunningDaemonForSetup(TEST_CFG, {
      synced: true,
      expectedVersion: '0.5.1',
      deps: {
        probe: async () => ({ ok: true, version: '0.5.1', clients: [{ clientId: 'c1', attachedTabCount: 1 }] }),
        reloadExtensions: reload,
        restart,
      },
    })
    expect(upToDate).toEqual({ status: 'up-to-date', currentVersion: '0.5.1', clients: 1 })
    expect(reload).toHaveBeenCalledTimes(1)
    expect(restart).not.toHaveBeenCalled()

    // 3. Stale daemon with --dry-run: reports would-restart without side effects
    reload.mockClear()
    const dryRun = await reconcileRunningDaemonForSetup(TEST_CFG, {
      dryRun: true,
      synced: true,
      expectedVersion: '0.5.1',
      deps: {
        probe: async () => ({ ok: true, version: '0.5.0', clients: [] }),
        reloadExtensions: reload,
        restart,
      },
    })
    expect(dryRun).toEqual({ status: 'would-restart', previousVersion: '0.5.0', targetVersion: '0.5.1' })
    expect(reload).not.toHaveBeenCalled()
    expect(restart).not.toHaveBeenCalled()

    // 4. Never ask a legacy daemon to broadcast a reload before restarting.
    const restarted = await reconcileRunningDaemonForSetup(TEST_CFG, {
      synced: true,
      expectedVersion: '0.5.1',
      deps: {
        probe: async () => ({ ok: true, version: '0.5.0', clients: [{ clientId: 'c1', attachedTabCount: 0 }] }),
        reloadExtensions: reload,
        restart,
      },
    })
    expect(restarted).toEqual({
      status: 'restarted',
      previousVersion: '0.5.0',
      currentVersion: '0.5.1',
      clients: 1,
    })
    expect(reload).not.toHaveBeenCalled()
    expect(restart).toHaveBeenCalledWith(TEST_CFG, 1)

    // 5. Restart failure: degrades cleanly without throwing
    const failed = await reconcileRunningDaemonForSetup(TEST_CFG, {
      synced: false,
      expectedVersion: '0.5.1',
      deps: {
        probe: async () => ({ ok: true, version: '0.5.0', clients: [] }),
        reloadExtensions: reload,
        restart: async () => {
          throw new Error('port busy')
        },
      },
    })
    expect(failed).toEqual({
      status: 'restart-failed',
      previousVersion: '0.5.0',
      targetVersion: '0.5.1',
      error: 'port busy',
    })
  })

  it.each([
    { version: '0.5.0', attached: 2, reason: 'busy' },
    { version: '0.7.0', attached: 0, reason: 'newer' },
  ])('previews and defers a $reason daemon without reloading or shutting down browsers', async ({ version, attached, reason }) => {
    const reloadExtensions = vi.fn()
    const restart = vi.fn()
    const probe = async () => ({ ok: true, version, clients: [{ attachedTabCount: 0 }, { attachedTabCount: attached }] })
    for (const dryRun of [true, false]) {
      const result = await reconcileRunningDaemonForSetup(TEST_CFG, {
        expectedVersion: '0.6.0', synced: true, dryRun, deps: { probe, reloadExtensions, restart },
      })
      expect(result).toMatchObject({ status: 'deferred', reason, currentVersion: version, attachedTabCount: attached })
    }
    expect(restart).not.toHaveBeenCalled()
    expect(reloadExtensions).not.toHaveBeenCalled()
  })

  it('only reloads the managed copy, leaving store, separate unpacked and newer clients connected', async () => {
    const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'bp-reload-')))
    vi.stubEnv('BROWSERPILOT_HOME', home)
    const daemon = new BrowserPilotDaemon()
    const sockets: WebSocket[] = []
    try {
      const dir = path.join(home, 'extension')
      await fs.mkdir(dir)
      await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify({ version: BROWSERPILOT_VERSION }))
      const managed = computeChromeExtensionId(dir)
      const cfg = await daemon.start({ host: '127.0.0.1', port: 0, persistRuntime: false })
      const reloaded: string[] = []
      const attach = async (name: string, extensionId: string, extensionVersion: string) => {
        const ws = new WebSocket(`ws://127.0.0.1:${cfg.port}/extension?token=${cfg.token}`)
        sockets.push(ws)
        await once(ws, 'open')
        ws.on('message', raw => {
          const msg = JSON.parse(raw.toString())
          if (msg.method !== 'extension.reload') return
          reloaded.push(name)
          ws.send(JSON.stringify({ type: 'response', id: msg.id, ok: true, result: { reloaded: true } }))
        })
        ws.send(JSON.stringify({ type: 'hello', transport: 'websocket', browser: 'Chrome', extensionId, extensionVersion }))
        await once(ws, 'message')
      }
      await attach('store', CHROME_WEB_STORE_EXTENSION_ID, '0.5.8')
      await attach('separate', computeChromeExtensionId(path.join(home, 'manual')), '0.5.8')
      await attach('newer', managed, '9.0.0')
      await attach('managed', managed, '0.5.8')
      await attach('second profile', managed, '0.5.8')
      await vi.waitFor(() => expect(reloaded).toContain('second profile'), { timeout: 3_000 })
      expect(reloaded.sort()).toEqual(['managed', 'second profile'])
      reloaded.length = 0
      await reconcileRunningDaemonForSetup(cfg, { synced: true, syncedExtensionId: managed })
      expect(reloaded.sort()).toEqual(['managed', 'second profile'])
      expect(daemon.listClients()).toHaveLength(5)
    } finally {
      for (const socket of sockets) socket.terminate()
      await daemon.stop()
      await fs.rm(home, { recursive: true, force: true, maxRetries: 4 })
    }
  }, 12_000)

  it('does not mistake another connected profile or a stale worker for the upgraded extension', async () => {
    const managed = 'a'.repeat(32)
    for (const returned of [
      { extensionId: 'b'.repeat(32), extensionVersion: BROWSERPILOT_VERSION, attachedTabCount: 0 },
      { extensionId: managed, extensionVersion: '0.5.8', attachedTabCount: 0 },
    ]) {
      const result = await reconcileRunningDaemonForSetup(TEST_CFG, {
        synced: true, syncedExtensionId: managed,
        deps: {
          probe: async () => ({ ok: true, version: '0.5.8', clients: [{ extensionId: managed, extensionVersion: '0.5.8', attachedTabCount: 0 }] }),
          restart: async () => ({ ok: true, version: BROWSERPILOT_VERSION, clients: [returned] }),
        },
      })
      expect(result).toMatchObject({ status: 'restarted', reconnectPending: true })
    }
  })

  it('waits for both managed profiles if only one returned after an upgrade', async () => {
    const managed = 'a'.repeat(32)
    const client = { extensionId: managed, extensionVersion: '0.5.8', attachedTabCount: 0 }
    const result = await reconcileRunningDaemonForSetup(TEST_CFG, {
      synced: true, syncedExtensionId: managed,
      deps: {
        probe: async () => ({ ok: true, version: '0.5.8', clients: [client, { ...client }] }),
        restart: async () => ({ ok: true, version: BROWSERPILOT_VERSION,
          clients: [{ ...client, extensionVersion: BROWSERPILOT_VERSION }] }),
      },
    })
    expect(result).toMatchObject({ status: 'restarted', clients: 1, reconnectPending: true })
  })

  it('only reports a successful restart after confirming the replacement version', async () => {
    for (const after of [null, { ok: true, version: '0.5.0' }]) {
      const result = await reconcileRunningDaemonForSetup(TEST_CFG, { expectedVersion: '0.6.0',
        deps: { probe: async () => ({ ok: true, version: '0.5.0' }), restart: async () => after } })
      expect(result.status).toBe('restart-failed')
    }
  })

  it('distinguishes a restarted service from a browser that has not returned yet', async () => {
    const result = await reconcileRunningDaemonForSetup(TEST_CFG, {
      expectedVersion: '0.6.0',
      deps: {
        probe: async () => ({ ok: true, version: '0.5.8', clients: [{ clientId: 'old', attachedTabCount: 0 }] }),
        restart: async () => ({ ok: true, version: '0.6.0', clients: [] }),
      },
    })
    expect(result).toMatchObject({ status: 'restarted', clients: 0, reconnectPending: true })
  })

  it('preserves the working extension when staging an incomplete update', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-stage-'))
    try {
      vi.stubEnv('BROWSERPILOT_HOME', home)
      const dest = path.join(home, 'extension')
      const source = path.join(home, 'broken')
      await fs.mkdir(dest)
      await fs.mkdir(source)
      await fs.writeFile(path.join(dest, 'background.js'), 'previous worker')
      const bundled = path.resolve(import.meta.dirname, '../extension')
      await fs.copyFile(path.join(bundled, 'manifest.json'), path.join(source, 'manifest.json'))
      await expect(syncExtensionToHome(source)).rejects.toThrow()
      expect(await fs.readFile(path.join(dest, 'background.js'), 'utf8')).toBe('previous worker')
      const preview = await syncExtensionToHome(bundled, { dryRun: true })
      expect(preview.synced).toBe(false)
      const rename = fs.rename.bind(fs)
      const swap = vi.spyOn(fs, 'rename').mockImplementation(async (source, target) => {
        if (path.basename(String(source)) === 'next' && target === dest) throw new Error('simulated file in use')
        await rename(source, target)
      })
      try {
        await expect(syncExtensionToHome(bundled)).rejects.toThrow('simulated file in use')
        expect(await fs.readFile(path.join(dest, 'background.js'), 'utf8')).toBe('previous worker')
      } finally { swap.mockRestore() }
      const installed = await syncExtensionToHome(bundled)
      expect(installed).toMatchObject({ synced: true, extensionId: preview.extensionId, version: BROWSERPILOT_VERSION })
      const expected = await fs.readFile(path.join(bundled, 'background.js'))
      expect((await fs.readFile(path.join(dest, 'background.js'))).equals(expected)).toBe(true)
      expect((await fs.readdir(home)).sort()).toEqual(['broken', 'extension'])
    } finally { await fs.rm(home, { recursive: true, force: true }) }
  })

  it('leaves the current installation untouched when the CLI sees busy clients', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-defer-'))
    const mock = await createMockDaemonServer({ version: '0.4.0', clients: [{ clientId: 'live', attachedTabCount: 2 }] })
    try {
      const cfg = JSON.stringify({ host: '127.0.0.1', port: mock.port, token: mock.token })
      await fs.writeFile(path.join(home, 'daemon.json'), cfg)
      const doctor = await runCli(home, ['doctor', '--check', '--json'])
      expect(JSON.parse(doctor.stdout)).toMatchObject({
        ready: true, stage: 'connected', update: { status: 'deferred', reason: 'busy', attachedTabCount: 2 },
      })
      expect(doctor.stdout).not.toContain(mock.token)
      for (const dryRun of [true, false]) {
        const result = await runCli(home, ['setup', '--unpacked', '--no-native-host', '--json', ...(dryRun ? ['--dry-run'] : [])])
        expect(result.code).toBe(dryRun ? 0 : 1)
        expect(JSON.parse(result.stdout)).toMatchObject({ dryRun, daemon: { status: 'deferred', reason: 'busy', attachedTabCount: 2 } })
        expect(JSON.parse(result.stdout).nextStep).toContain('setup --unpacked')
        expect(result.stdout).not.toContain(mock.token)
      }
      expect(await fs.readdir(home)).toEqual(['daemon.json'])
      expect(await fs.readFile(path.join(home, 'daemon.json'), 'utf8')).toBe(cfg)
      expect(mock.shutdownCount()).toBe(0)
    } finally {
      await mock.close()
      await fs.rm(home, { recursive: true, force: true })
    }
  }, 15_000)

  it('auto-restarts a strictly older idle daemon in connectOrStart and waits for replacement startup', async () => {
    const stale = await createMockDaemonServer({
      version: '0.4.0',
      clients: [{ clientId: 'chrome-1', attachedTabCount: 0 }],
    })
    const replacementHolder: { server?: http.Server } = {}
    let spawned = false

    try {
      const client = await DaemonClient.connectOrStart({
        host: '127.0.0.1',
        port: stale.port,
        token: stale.token,
        autoUpgradeIdle: true,
        spawnFn: (cfg) => {
          spawned = true
          const srv = http.createServer((req, res) => {
            if (req.headers.authorization !== `Bearer ${cfg.token}`) {
              res.writeHead(401)
              res.end()
              return
            }
            if (req.method === 'GET' && req.url === '/api/health') {
              res.writeHead(200, { 'Content-Type': 'application/json' })
              res.end(
                JSON.stringify({
                  ok: true,
                  version: BROWSERPILOT_VERSION,
                  pid: process.pid,
                  uptimeMs: 10,
                  clients: [{ clientId: 'chrome-1', attachedTabCount: 0 }],
                }),
              )
              return
            }
            res.writeHead(404)
            res.end()
          })
          replacementHolder.server = srv
          srv.listen(cfg.port, cfg.host)
        },
      })

      expect(stale.shutdownCount()).toBe(1)
      expect(spawned).toBe(true)
      const health = await client.health()
      expect(health.version).toBe(BROWSERPILOT_VERSION)
      expect(health.clients).toHaveLength(1)
    } finally {
      await stale.close()
      const srv = replacementHolder.server
      if (srv) {
        await new Promise<void>((resolve) => srv.close(() => resolve()))
      }
    }
  })

  it('does NOT auto-restart when older daemon has active attached tabs, is newer, or opt-out env is set', async () => {
    // 1. Older daemon WITH attached tab -> preserve active session!
    const busyOlder = await createMockDaemonServer({
      version: '0.4.0',
      clients: [{ clientId: 'chrome-1', attachedTabCount: 2 }],
    })
    const spawnSpy = vi.fn()
    try {
      const client = await DaemonClient.connectOrStart({
        host: '127.0.0.1',
        port: busyOlder.port,
        token: busyOlder.token,
        autoUpgradeIdle: true,
        spawnFn: spawnSpy,
      })
      expect(busyOlder.shutdownCount()).toBe(0)
      expect(spawnSpy).not.toHaveBeenCalled()
      expect((await client.health()).version).toBe('0.4.0')
    } finally {
      await busyOlder.close()
    }

    // 2. Newer daemon -> never downgrade!
    const newer = await createMockDaemonServer({ version: '9.9.9', clients: [] })
    try {
      const client = await DaemonClient.connectOrStart({
        host: '127.0.0.1',
        port: newer.port,
        token: newer.token,
        autoUpgradeIdle: true,
        spawnFn: spawnSpy,
      })
      expect(newer.shutdownCount()).toBe(0)
      expect(spawnSpy).not.toHaveBeenCalled()
      expect((await client.health()).version).toBe('9.9.9')
    } finally {
      await newer.close()
    }

    // 3. Opt-out via BROWSERPILOT_NO_AUTO_RESTART=1
    vi.stubEnv('BROWSERPILOT_NO_AUTO_RESTART', '1')
    const idleOlder = await createMockDaemonServer({ version: '0.4.0', clients: [] })
    try {
      await DaemonClient.connectOrStart({
        host: '127.0.0.1',
        port: idleOlder.port,
        token: idleOlder.token,
        autoUpgradeIdle: true,
        spawnFn: spawnSpy,
      })
      expect(idleOlder.shutdownCount()).toBe(0)
      expect(spawnSpy).not.toHaveBeenCalled()
    } finally {
      await idleOlder.close()
    }
  })

  it('detects CLI system locale across --lang, env vars, macOS AppleLanguages, and Intl fallback', () => {
    // Explicit --lang overrides everything
    expect(detectSystemLocale({ flag: 'en', env: { BROWSERPILOT_LANG: 'zh', LANG: 'zh_CN.UTF-8' } })).toBe('en')
    expect(detectSystemLocale({ flag: 'zh-CN', env: { LANG: 'en_US.UTF-8' } })).toBe('zh')

    // Explicit env overrides (BROWSERPILOT_LANG, LC_ALL, LC_MESSAGES) beat macOS AppleLanguages
    expect(
      detectSystemLocale({
        env: { BROWSERPILOT_LANG: 'en', LANG: 'zh_CN.UTF-8' },
        platform: 'darwin',
        macOsPrimaryLanguage: 'zh-Hans-CN',
      }),
    ).toBe('en')
    expect(
      detectSystemLocale({
        env: { LC_ALL: 'en_US.UTF-8' },
        platform: 'darwin',
        macOsPrimaryLanguage: 'zh-Hans-US',
      }),
    ).toBe('en')

    // macOS terminal often sets LANG=en_US.UTF-8 even when macOS system language is Chinese
    expect(
      detectSystemLocale({
        env: { LANG: 'en_US.UTF-8' },
        platform: 'darwin',
        macOsPrimaryLanguage: 'zh-Hans-US',
        intlLocale: 'en-US',
      }),
    ).toBe('zh')
    expect(
      detectSystemLocale({
        env: { LANG: 'en_US.UTF-8' },
        platform: 'darwin',
        macOsPrimaryLanguage: 'en-US',
        intlLocale: 'en-US',
      }),
    ).toBe('en')

    // Linux & Windows fall back cleanly to LANG / Intl
    expect(detectSystemLocale({ env: { LANG: 'zh_TW.UTF-8' }, platform: 'linux', intlLocale: 'en-US' })).toBe('zh')
    expect(detectSystemLocale({ env: { LANG: 'C.UTF-8' }, platform: 'win32', intlLocale: 'zh-CN' })).toBe('zh')
    expect(detectSystemLocale({ env: {}, platform: 'win32', intlLocale: 'en-GB' })).toBe('en')
  })

  it('generates a pure-ASCII Windows .cmd Native Messaging wrapper for non-ASCII user profile paths', () => {
    const winAscii = buildNativeHostWrapperScript(
      'C:\\Program Files\\nodejs\\node.exe',
      'C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\browserpilot-cdp\\dist\\native-host.js',
      true,
    )
    expect(winAscii).toContain('"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\alice\\')

    const winCjk = buildNativeHostWrapperScript(
      'C:\\Program Files\\nodejs\\node.exe',
      'C:\\Users\\我\\AppData\\Roaming\\npm\\node_modules\\browserpilot-cdp\\dist\\native-host.js',
      true,
    )
    expect(/[^\x00-\x7F]/.test(winCjk)).toBe(false)
    expect(winCjk).not.toContain('chcp 65001')
    expect(winCjk).toContain('\\u6211')
    expect(winCjk).toContain('pathToFileURL')

    const winCjkNode = buildNativeHostWrapperScript(
      'C:\\Users\\我\\nvm\\node.exe',
      'C:\\Users\\我\\AppData\\Roaming\\npm\\node_modules\\browserpilot-cdp\\dist\\native-host.js',
      true,
    )
    expect(winCjkNode).toContain('chcp 65001 >nul 2>&1')
    expect(winCjkNode).toContain('\\u6211')
  })

  it('unwraps Windows npm .cmd shims directly to node.exe and falls back to cmd.exe for custom batch scripts', () => {
    const npmShim = `@ECHO off\r\n"%_prog%" "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n`
    const unwrapped = resolveCrossPlatformSpawn(
      'C:\\Users\\我\\AppData\\Roaming\\npm\\claude.cmd',
      ['-p', 'hello & world | 中文'],
      {
        platform: 'win32',
        nodePath: 'C:\\Program Files\\nodejs\\node.exe',
        readFile: () => npmShim,
      },
    )
    expect(unwrapped.command).toBe('C:\\Program Files\\nodejs\\node.exe')
    expect(unwrapped.args).toEqual([
      'C:\\Users\\我\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js',
      '-p',
      'hello & world | 中文',
    ])

    const customBatch = resolveCrossPlatformSpawn('C:\\Tools\\custom-agent.cmd', ['--flag'], {
      platform: 'win32',
      readFile: () => '@echo off\r\nmy-agent.exe %*\r\n',
    })
    expect(customBatch.command.toLowerCase()).toContain('cmd.exe')
    expect(customBatch.args.slice(0, 4)).toEqual(['/d', '/s', '/c', 'C:\\Tools\\custom-agent.cmd'])

    const posix = resolveCrossPlatformSpawn('/usr/local/bin/claude', ['-p', 'hi'], { platform: 'darwin' })
    expect(posix).toEqual({ command: '/usr/local/bin/claude', args: ['-p', 'hi'] })
  })

  it('times out DaemonClient HTTP requests cleanly instead of hanging indefinitely on stalled daemons', async () => {
    const stalled = http.createServer(() => {
      // Intentionally never responds to simulate a hung daemon/socket
    })
    await new Promise<void>((resolve) => stalled.listen(0, '127.0.0.1', resolve))
    const port = (stalled.address() as AddressInfo).port
    try {
      const client = new DaemonClient({ host: '127.0.0.1', port, token: 'tok' })
      await expect(client.health(200)).rejects.toThrow(/timed out after 200ms/i)
    } finally {
      stalled.closeAllConnections?.()
      await new Promise<void>((resolve) => stalled.close(() => resolve()))
    }
  })

  it('fails fast on browserpilot exec when invoked with an unclosed empty non-TTY stdin pipe instead of hanging', async () => {
    const cliEntry = path.resolve(import.meta.dirname, '..', 'dist', 'cli.js')
    const daemon = await createMockDaemonServer({ version: BROWSERPILOT_VERSION, clients: [] })
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-stdin-'))
    try {
      await fs.writeFile(path.join(home, 'daemon.json'), JSON.stringify({
        host: '127.0.0.1', port: daemon.port, token: daemon.token,
      }))
      const proc = spawn(process.execPath, [cliEntry, 'exec'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: {
          ...process.env,
          BROWSERPILOT_HOME: home,
          BROWSERPILOT_DAEMON_HOST: '127.0.0.1',
          BROWSERPILOT_DAEMON_PORT: String(daemon.port),
          BROWSERPILOT_DAEMON_TOKEN: daemon.token,
        },
      })
      // Deliberately keep proc.stdin OPEN (never call end()) to mimic Windows/Agent non-TTY runners
      let stderr = ''
      proc.stderr.on('data', (c: Buffer) => {
        stderr += c.toString('utf8')
      })
      const started = Date.now()
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const guard = setTimeout(() => {
          proc.kill('SIGKILL')
          reject(new Error('browserpilot exec hung on unclosed empty stdin pipe'))
        }, 6_000)
        proc.once('exit', (code) => {
          clearTimeout(guard)
          resolve(code)
        })
      })
      expect(exitCode).toBe(1)
      expect(stderr).toContain('Provide code with -e')
      expect(Date.now() - started).toBeLessThan(5_000)
    } finally {
      await daemon.close()
      await fs.rm(home, { recursive: true, force: true })
    }
  })

  it('always includes the official Chrome Web Store extension ID in setup Native Messaging allowed_origins', async () => {
    const ids = buildSetupAllowedExtensionIds(['  abcdefghijklmnopabcdefghijklmnop  ', '', CHROME_WEB_STORE_EXTENSION_ID])
    expect(ids).toEqual([CHROME_WEB_STORE_EXTENSION_ID, 'abcdefghijklmnopabcdefghijklmnop'])
    const dry = await installNativeHost({ extensionIds: ids, dryRun: true })
    expect(dry.manifestJson.allowed_origins).toContain(`chrome-extension://${CHROME_WEB_STORE_EXTENSION_ID}/`)
    expect(dry.manifestJson.allowed_origins).toContain('chrome-extension://abcdefghijklmnopabcdefghijklmnop/')
  })
})
