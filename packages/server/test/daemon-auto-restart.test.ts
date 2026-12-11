import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BROWSERPILOT_VERSION } from '@browserpilot/protocol'
import { compareSemver, DaemonClient } from '../src/client.js'
import { detectSystemLocale } from '../src/cli/locale.js'
import { reconcileRunningDaemonForSetup } from '../src/cli/setup-doctor.js'
import type { DaemonConfigFile } from '../src/config.js'
import { buildNativeHostWrapperScript } from '../src/native-install.js'

const TEST_CFG: DaemonConfigFile = { host: '127.0.0.1', port: 19999, token: 'test-token' }

async function createMockDaemonServer(options: {
  version: string
  clients?: Array<{ clientId: string; attachedTabCount: number }>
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

    // 4. Stale daemon: reloads extensions, restarts, and reports upgraded version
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
    expect(reload).toHaveBeenCalledTimes(1)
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
    expect(winCjk).toContain('chcp 65001 >nul 2>&1')
    expect(winCjk).toContain('\\u6211')
    expect(winCjk).toContain('pathToFileURL')
  })
})
