import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { BROWSERPILOT_VERSION, DEFAULT_DAEMON_HOST, DEFAULT_DAEMON_PORT } from '@browserpilot/protocol'
import { listDetectedAgents, resolveExecutable } from '../agent/index.js'
import { compareSemver, DaemonClient } from '../client.js'
import {
  loadOrCreateDaemonConfig,
  probeDaemonHealth,
  readDaemonConfig,
  type DaemonConfigFile,
  type DaemonHealthProbe,
} from '../config.js'
import {
  buildSetupAllowedExtensionIds,
  CHROME_WEB_STORE_EXTENSION_ID,
  computeChromeExtensionId,
  discoverInstalledExtensionIds,
  getStableExtensionDir,
  installNativeHost,
  readInstalledNativeHosts,
  syncExtensionToHome,
} from '../native-install.js'
import { CORE_MCP_TOOL_NAMES } from '../mcp.js'
import { TOOL_DEFINITIONS } from '../tools.js'
import { getExtensionDistPath, resolveServerEntryDir, type CliFlags } from './args.js'
import { detectSystemLocale, type CliLocale } from './locale.js'
import { checkDemoPage, type PageReadCheck } from './demo.js'

const storeUrl = 'https://chromewebstore.google.com/detail/browserpilot/' + CHROME_WEB_STORE_EXTENSION_ID

function extensionGuide(
  installed: { extensionId: string }[], localId: string, localPath: string, flags: CliFlags, zh: boolean,
) {
  const store = installed.some(item => item.extensionId === CHROME_WEB_STORE_EXTENSION_ID)
  const local = installed.some(item => item.extensionId === localId)
  if (flags.unpacked || (!store && local)) {
    const instructions = local
      ? zh ? '在 chrome://extensions 重新加载本地扩展，然后打开侧栏重连。'
        : 'Reload the local extension at chrome://extensions and reconnect in the side panel.'
      : zh ? '在 chrome://extensions 开启开发者模式，点击「加载已解压的扩展程序」，选择 ' + localPath
        : 'Open chrome://extensions, enable Developer mode and choose Load unpacked with ' + localPath
    return { channel: 'unpacked', extensionId: localId, path: localPath, instructions }
  }
  const instructions = store
    ? zh ? '已检测到商店扩展。打开 BrowserPilot 侧栏，点击「重新连接」。'
      : 'Open the installed BrowserPilot extension and click Reconnect in its side panel.'
    : zh ? '已有扩展请打开侧栏重连。首次使用请从 Chrome 应用商店安装扩展 ' + storeUrl
      : 'Reconnect in the side panel if already installed. Otherwise install the Chrome Web Store extension ' + storeUrl
  return { channel: 'store', extensionId: CHROME_WEB_STORE_EXTENSION_ID, url: storeUrl, instructions }
}

async function findDynamicCachedChrome(): Promise<string[]> {
  const found: string[] = []
  const home = os.homedir()
  const searchRoots = [
    path.join(home, '.cache', 'browserpilot-chrome', 'chrome'),
    path.join(home, 'Library', 'Caches', 'ms-playwright'),
    path.join(home, '.cache', 'ms-playwright'),
    ...(process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, 'ms-playwright')] : []),
  ]
  for (const root of searchRoots) {
    let entries: string[]
    try {
      entries = (await fs.readdir(root)).sort().reverse()
    } catch {
      continue
    }
    for (const entry of entries) {
      if (
        !entry.startsWith('chromium-') &&
        !entry.startsWith('mac') &&
        !entry.startsWith('linux') &&
        !entry.startsWith('win')
      ) {
        continue
      }
      const candidates = [
        path.join(root, entry, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
        path.join(root, entry, 'chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
        path.join(root, entry, 'chrome-linux64', 'chrome'),
        path.join(root, entry, 'chrome-linux', 'chrome'),
        path.join(root, entry, 'chrome-win', 'chrome.exe'),
        path.join(root, entry, 'chrome-win64', 'chrome.exe'),
      ]
      for (const c of candidates) {
        try {
          await fs.access(c)
          found.push(c)
        } catch {}
      }
    }
  }
  return found
}

export async function findChromeBinary(): Promise<string | null> {
  const winProgramFiles = [
    process.env.PROGRAMFILES,
    process.env['PROGRAMFILES(X86)'],
    process.env.LOCALAPPDATA,
  ].filter(Boolean) as string[]

  const staticCandidates = [
    process.env.BROWSERPILOT_CHROME_BIN,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    ...winProgramFiles.flatMap((base) => [
      path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(base, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    ]),
  ].filter(Boolean) as string[]

  for (const bin of staticCandidates) {
    try {
      await fs.access(bin)
      return bin
    } catch {}
  }

  const cached = await findDynamicCachedChrome()
  return cached[0] ?? null
}

export async function runDoctorCommand(flags: CliFlags): Promise<void> {
  const extDist = await getExtensionDistPath()
  let extBuilt = false
  try {
    await fs.access(path.join(extDist, 'manifest.json'))
    await fs.access(path.join(extDist, 'background.js'))
    extBuilt = true
  } catch {}

  const stableExtDir = getStableExtensionDir()
  let stableExtVersion: string | null = null
  try {
    const m = JSON.parse(await fs.readFile(path.join(stableExtDir, 'manifest.json'), 'utf8')) as { version?: string }
    stableExtVersion = m.version ?? null
  } catch {}
  const expectedStableExtId = computeChromeExtensionId(await fs.realpath(stableExtDir).catch(() => stableExtDir))

  const chromeBin = await findChromeBinary()
  const ffmpegPath = await resolveExecutable('ffmpeg')
  const hasFfmpeg = Boolean(ffmpegPath)
  const detectedAgents = await listDetectedAgents()
  const availableAgents = detectedAgents.filter((a) => a.available)

  const nativeHosts = await readInstalledNativeHosts()
  const discoveredExts = await discoverInstalledExtensionIds()

  const cfg = await readDaemonConfig()
  const client = cfg ? new DaemonClient(cfg) : null
  const health = client && await verifyLegacyHealth(client, await client.health(1_500).catch(() => null), BROWSERPILOT_VERSION)
  const daemonRunning = Boolean(health)
  const connectedClients = health?.clients ?? []
  const selectedClientId = flags.client === undefined
    ? health?.pinnedClientId ?? (connectedClients.length === 1 ? connectedClients[0].clientId : undefined)
    : flags.client
  const selected = connectedClients.find((c) => c.clientId === selectedClientId)
  const versionMismatch = Boolean(health?.version && health.version !== BROWSERPILOT_VERSION)
  const staleExtensionClients = connectedClients.filter(
    (c) => Boolean(c.extensionVersion && c.extensionVersion !== BROWSERPILOT_VERSION),
  )

  const zh = detectSystemLocale({ flag: flags.lang }) === 'zh'
  const pending = health && deferredUpdate(health, BROWSERPILOT_VERSION)
  const setupCommand = 'browserpilot setup' + (flags.unpacked ? ' --unpacked' : '')
  const update = pending ? { ...pending, nextStep: updateGuidance(pending, zh, setupCommand) }
    : versionMismatch ? { status: 'available', currentVersion: health?.version, targetVersion: BROWSERPILOT_VERSION, nextStep: setupCommand }
    : undefined
  const extensionUpdates = staleExtensionClients.map(c => {
    const newer = compareSemver(c.extensionVersion!, BROWSERPILOT_VERSION) > 0
    const fromStore = c.extensionId === CHROME_WEB_STORE_EXTENSION_ID
    const nextStep = newer
      ? zh ? '扩展版本更高，请先更新 CLI。' : 'The extension is newer. Update the CLI first.'
      : c.attachedTabCount > 0
        ? zh ? '请等待当前任务结束并释放标签页后再更新扩展。' : 'Wait for tasks to finish and release tabs before updating the extension.'
        : fromStore
          ? zh ? '请在 Chrome 扩展管理页检查商店版更新。' : 'Check for a store update in chrome://extensions.'
          : c.extensionId === expectedStableExtId && stableExtVersion !== BROWSERPILOT_VERSION
            ? 'browserpilot setup --unpacked'
            : zh ? '请确认扩展文件已更新，然后到 chrome://extensions 重新加载。' : 'Update the extension files and reload in chrome://extensions.'
    return { clientId: c.clientId, currentVersion: c.extensionVersion, nextStep }
  })
  const pageRead: PageReadCheck = flags.smoke && selected && client
    ? await checkDemoPage(client, selected.clientId)
    : { status: 'not-tested' }
  const stage = !cfg ? 'setup' : !daemonRunning ? 'start-daemon' : !connectedClients.length ? 'connect-browser'
    : !selected ? 'select-browser' : pageRead.status === 'failed' ? 'read-page'
      : pageRead.status === 'passed' ? 'verified' : 'connected'
  const ready = stage === 'connected' || stage === 'verified'
  const nextStep = {
    setup: 'browserpilot setup',
    'start-daemon': 'browserpilot daemon start',
    'connect-browser': !stableExtVersion && !nativeHosts.some(host => host.installed)
      ? 'browserpilot setup' : extensionGuide(discoveredExts, expectedStableExtId, stableExtDir, flags, zh).instructions,
    'select-browser': zh ? '运行 browserpilot clients，再指定 --client <id>。'
      : 'Run browserpilot clients and specify --client <id>.',
    'read-page': zh ? '检查扩展是否暂停、能否访问 127.0.0.1，再运行 browserpilot doctor --smoke。'
      : 'Check that the extension is active and allows 127.0.0.1 before retrying browserpilot doctor --smoke.',
    connected: `browserpilot doctor --smoke --client ${selected?.clientId}`,
    verified: null,
  }[stage]
  if ((flags.check || flags.smoke) && !ready) process.exitCode = 1
  const report = {
    ready,
    stage,
    nextStep,
    selectedClientId: selected?.clientId ?? null,
    extensionConnected: connectedClients.some((c) => c.transport !== 'direct-cdp'),
    localAgentAvailable: availableAgents.length > 0,
    pageRead,
    version: BROWSERPILOT_VERSION,
    node: process.version,
    extensionBuilt: extBuilt,
    extensionDistPath: extDist,
    stableExtensionDir: stableExtDir,
    stableExtensionVersion: stableExtVersion,
    expectedExtensionId: expectedStableExtId,
    discoveredChromeExtensions: discoveredExts,
    chromeBinary: chromeBin,
    ffmpegAvailable: hasFfmpeg,
    ffmpegPath,
    localAgents: detectedAgents.map((a) => ({
      id: a.id,
      name: a.name,
      protocol: a.protocol,
      available: a.available,
      resolvedPath: a.resolvedPath ?? null,
    })),
    daemonConfigPresent: Boolean(cfg),
    daemonRunning,
    daemonVersion: health?.version ?? null,
    daemonPid: health?.pid ?? cfg?.pid ?? null,
    daemonAddress: cfg ? `${cfg.host}:${cfg.port}` : null,
    daemonVersionMismatch: versionMismatch,
    update,
    extensionUpdates,
    extensionVersionMismatch: staleExtensionClients.length > 0,
    connectedBrowsers: connectedClients.length,
    clients: connectedClients,
    nativeMessagingInstalled: nativeHosts.filter((n) => n.installed).map((n) => n.browser),
    nativeMessagingHosts: nativeHosts.filter((n) => n.installed),
  }

  if (flags.json) {
    console.log(JSON.stringify(report, null, 2))
    return
  }

  const status = pageRead.status === 'passed'
    ? (zh ? `已读取示例页「${pageRead.title}」` : `Verified page read · ${pageRead.title}`)
    : ready ? (zh ? '浏览器已连接，尚未验证页面读取' : 'Browser connected. Page read not yet tested.')
      : (zh ? '尚未就绪' : 'Not ready')
  console.log(`${ready ? '✓' : '·'} ${status}${selected ? ` · ${selected.profileLabel || selected.browser} [${selected.clientId}]` : ''}`)
  if (pageRead.status === 'failed') console.log(pageRead.error)
  if (nextStep) console.log(`${zh ? '下一步' : 'Next'}  ${nextStep}`)
  if (update) console.log(`${zh ? '本地服务' : 'Daemon'} v${update.currentVersion} · CLI v${BROWSERPILOT_VERSION} · ${update.nextStep}`)
  for (const ext of extensionUpdates) console.log(`${zh ? '扩展' : 'Extension'} [${ext.clientId}] v${ext.currentVersion} · ${ext.nextStep}`)
  if (flags.check || flags.smoke) return

  console.log(zh ? `BrowserPilot 环境诊断 (v${BROWSERPILOT_VERSION})` : `BrowserPilot Doctor (v${BROWSERPILOT_VERSION})`)
  console.log(`──────────────────────────────────────────────────`)
  console.log(`Node.js          : ${report.node}`)
  console.log(
    `${zh ? '扩展构建产物     ' : 'Extension dist/  '}: ${
      extBuilt ? 'OK' : zh ? '缺失（请先运行 pnpm build）' : 'MISSING (run pnpm build)'
    } (${extDist})`,
  )
  console.log(
    `${zh ? '固定扩展目录     ' : 'Stable ext copy  '}: ${
      stableExtVersion
        ? `v${stableExtVersion} (${stableExtDir}, id: ${expectedStableExtId})`
        : zh
          ? '尚未同步（请先运行：browserpilot setup）'
          : 'Not synced yet (run: browserpilot setup)'
    }`,
  )
  console.log(
    `${zh ? 'Chrome 已加载扩展' : 'Chrome loaded    '}: ${
      discoveredExts.length
        ? discoveredExts.map((e) => `${e.browser}/${e.profile} (${e.extensionId})`).join(', ')
        : zh
          ? '暂未检测到（请在 chrome://extensions 中加载 ~/.browserpilot/extension）'
          : 'Not detected yet (load ~/.browserpilot/extension in chrome://extensions)'
    }`,
  )
  console.log(
    `${zh ? 'Chrome 可执行文件' : 'Chrome binary    '}: ${
      chromeBin ?? (zh ? '未找到（可设置环境变量 BROWSERPILOT_CHROME_BIN）' : 'Not found (set BROWSERPILOT_CHROME_BIN)')
    }`,
  )
  console.log(
    `ffmpeg           : ${
      hasFfmpeg
        ? zh
          ? 'OK（已支持录屏与 GIF 导出）'
          : 'OK (video recording ready)'
        : zh
          ? '未安装（可选，仅录屏需要）'
          : 'Not found (optional for recording)'
    }`,
  )
  console.log(
    `${zh ? '守护进程状态     ' : 'Daemon status    '}: ${
      daemonRunning
        ? zh
          ? `运行中 v${health?.version ?? '?'} @ ${cfg?.host}:${cfg?.port}（pid: ${health?.pid ?? cfg?.pid ?? '?'}，已连浏览器: ${connectedClients.length}）`
          : `RUNNING v${health?.version ?? '?'} @ ${cfg?.host}:${cfg?.port} (pid: ${health?.pid ?? cfg?.pid ?? '?'}, browsers: ${connectedClients.length})`
        : zh
          ? '未运行（首次使用 CLI / MCP / 扩展时会自动后台拉起）'
          : 'STOPPED'
    }`,
  )
  for (const c of connectedClients) {
    const extVerNote = c.extensionVersion ? ` ext v${c.extensionVersion}` : ''
    console.log(
      `  • ${c.browser} [${c.transport}]${extVerNote}${c.extensionId ? ` (${c.extensionId})` : ''} — ${
        zh ? '已附着标签页' : 'attached tabs'
      }: ${c.attachedTabCount}`,
    )
  }
  console.log(
    `Native Messaging : ${
      report.nativeMessagingInstalled.length
        ? `${zh ? '已安装' : 'Installed'} (${report.nativeMessagingInstalled.join(', ')})`
        : zh
          ? '未安装（请运行：browserpilot setup）'
          : 'Not installed (run: browserpilot setup)'
    }`,
  )
  console.log(
    `${zh ? '本地 CLI Agent   ' : 'Local CLI Agents '}: ${
      availableAgents.length
        ? zh
          ? `已就绪 ${availableAgents.length} 个（${availableAgents.map((a) => `${a.id} -> ${a.resolvedPath}`).join(', ')}）`
          : `${availableAgents.length} ready (${availableAgents.map((a) => `${a.id} -> ${a.resolvedPath}`).join(', ')})`
        : zh
          ? '暂未检测到（可安装 claude / agy / codex / gemini / opencode 或配置 ~/.browserpilot/agents.json）'
          : 'None detected (install claude / agy / codex / gemini / opencode or configure ~/.browserpilot/agents.json)'
    }`,
  )
}

export type SetupDaemonReconcileResult =
  | { status: 'stopped' }
  | { status: 'deferred'; reason: 'busy' | 'newer'; attachedTabCount: number; currentVersion: string; targetVersion: string; clients: number }
  | { status: 'up-to-date'; currentVersion: string; clients: number }
  | { status: 'would-restart'; previousVersion: string; targetVersion: string }
  | { status: 'restarted'; previousVersion: string; currentVersion: string; clients: number; reconnectPending?: true }
  | { status: 'restart-failed'; previousVersion: string; targetVersion: string; error: string }

async function verifyLegacyHealth<T extends DaemonHealthProbe>(client: DaemonClient, health: T | null, targetVersion: string): Promise<T | null> {
  if (!health?.clients?.length || deferredUpdate(health, targetVersion)?.reason !== 'busy') return health
  const ids: string[] = []
  for (const c of health.clients) {
    if (!c.clientId || (c.transport !== 'extension-native' && c.transport !== 'extension-ws')) return health
    ids.push(c.clientId)
  }
  if (!await client.confirmIdleExtensions(ids)) return health
  return { ...health, clients: health.clients.map(c => ({ ...c, attachedTabCount: 0 })) }
}

function deferredUpdate(health: DaemonHealthProbe, targetVersion: string) {
  const currentVersion = health.version
  if (!currentVersion || currentVersion === targetVersion) return
  const attachedTabCount = (health.clients ?? []).reduce((count, c) => count + (c.attachedTabCount ?? 0), 0)
  const reason = compareSemver(currentVersion, targetVersion) > 0 ? 'newer' : attachedTabCount > 0 ? 'busy' : undefined
  if (!reason) return
  return { status: 'deferred', reason, currentVersion, targetVersion, attachedTabCount, clients: health.clients?.length ?? 0 } as const
}

function updateGuidance(plan: NonNullable<ReturnType<typeof deferredUpdate>>, zh: boolean, command: string) {
  if (plan.reason === 'newer') return zh
    ? `本地服务 v${plan.currentVersion} 高于 CLI v${plan.targetVersion}。请先更新 CLI，再运行 ${command}。`
    : `Daemon v${plan.currentVersion} is newer than CLI v${plan.targetVersion}. Update the CLI before running ${command}.`
  return zh
    ? `仍有 ${plan.attachedTabCount} 个受控标签页。请等待任务结束并释放标签页，再运行 ${command}。`
    : `${plan.attachedTabCount} tab(s) still attached. Let tasks finish and release them before running ${command}.`
}

export async function reconcileRunningDaemonForSetup(
  cfg: DaemonConfigFile,
  options: {
    dryRun?: boolean
    synced?: boolean
    syncedExtensionId?: string
    expectedVersion?: string
    deps?: {
      probe?: (cfg: DaemonConfigFile) => Promise<DaemonHealthProbe | null>
      reloadExtensions?: (cfg: DaemonConfigFile) => Promise<void>
      restart?: (cfg: DaemonConfigFile, previousClientCount: number) => Promise<DaemonHealthProbe | null>
    }
  } = {},
): Promise<SetupDaemonReconcileResult> {
  const expectedVersion = options.expectedVersion ?? BROWSERPILOT_VERSION
  const dryRun = Boolean(options.dryRun)
  const probe = options.deps?.probe ?? probeDaemonHealth
  const health = await verifyLegacyHealth(new DaemonClient(cfg), await probe(cfg), expectedVersion)
  if (!health) return { status: 'stopped' }
  const deferred = deferredUpdate(health, expectedVersion)
  if (deferred) return deferred

  const runningVersion = health.version ?? expectedVersion
  const previousClients = health.clients?.length ?? 0
  if (runningVersion === expectedVersion) {
    if (!dryRun && options.synced) {
      if (options.deps?.reloadExtensions) await options.deps.reloadExtensions(cfg)
      else await new DaemonClient(cfg).reloadManagedExtension().catch(() => {})
    }
    return { status: 'up-to-date', currentVersion: runningVersion, clients: previousClients }
  }

  if (dryRun) {
    return { status: 'would-restart', previousVersion: runningVersion, targetVersion: expectedVersion }
  }

  // A legacy daemon can only broadcast reloads. Let the replacement reload a
  // stale managed copy on first contact, and wait through that second handshake.
  const managedId = options.synced ? options.syncedExtensionId : undefined
  const managedCount = managedId ? (health.clients ?? []).filter(c => c.extensionId === managedId &&
    c.extensionVersion && compareSemver(c.extensionVersion, expectedVersion) <= 0).length : 0
  const reconnected = (clients: NonNullable<DaemonHealthProbe['clients']>) => managedCount > 0
    ? clients.filter(c => c.extensionId === managedId && c.extensionVersion === expectedVersion).length >= managedCount
    : clients.length > 0
  const restart =
    options.deps?.restart ??
    (async (c: DaemonConfigFile, prevClients: number) => {
      // The freshly reloaded worker can hit the port while the service is
      // restarting. Its first WebSocket retry runs after five seconds.
      await DaemonClient.restartLocalDaemon(c, { previousClientCount: prevClients, reconnectTimeoutMs: 8_000, reconnected })
      return await probe(c)
    })

  try {
    const nextHealth = await restart(cfg, previousClients)
    if (!nextHealth?.ok || nextHealth.version !== expectedVersion) {
      throw new Error(`Expected daemon v${expectedVersion} after restart, received ${nextHealth?.version ?? 'no version'}.`)
    }
    return {
      status: 'restarted',
      previousVersion: runningVersion,
      currentVersion: nextHealth.version,
      clients: nextHealth.clients?.length ?? 0,
      ...(previousClients > 0 && !reconnected(nextHealth.clients ?? []) && { reconnectPending: true as const }),
    }
  } catch (err) {
    return {
      status: 'restart-failed',
      previousVersion: runningVersion,
      targetVersion: expectedVersion,
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

export async function runSetupCommand(flags: CliFlags): Promise<void> {
  const extDist = await getExtensionDistPath()
  const explicitExtId = typeof flags['extension-id'] === 'string' ? flags['extension-id'] : ''
  const dryRun = Boolean(flags['dry-run'])
  const skipNative = Boolean(flags['no-native-host'])

  // The preflight must precede writes to the working extension or native host.
  // Probe again after copying, in case a task started during the install.
  const previous = await readDaemonConfig()
  const plan: SetupDaemonReconcileResult = previous
    ? await reconcileRunningDaemonForSetup(previous, { dryRun: true }) : { status: 'stopped' }
  const apply = !dryRun && plan.status !== 'deferred'
  const synced = await syncExtensionToHome(extDist, { dryRun: !apply, expectedVersion: BROWSERPILOT_VERSION })
  const cfg = apply ? await loadOrCreateDaemonConfig() : previous
  const daemonState = apply && cfg
    ? await reconcileRunningDaemonForSetup(cfg, { synced: synced.synced, syncedExtensionId: synced.extensionId })
    : plan
  const discovered = await discoverInstalledExtensionIds()
  const bundledReal = await fs.realpath(extDist).catch(() => path.resolve(extDist))
  const bundledExtId = computeChromeExtensionId(bundledReal)

  const allExtIds = buildSetupAllowedExtensionIds([
    synced.extensionId,
    bundledExtId,
    ...discovered.map((d) => d.extensionId),
    ...explicitExtId.split(','),
  ])

  const locale: CliLocale = detectSystemLocale({ flag: flags.lang })
  const zh = locale === 'zh'
  const cliBin = path.resolve(resolveServerEntryDir(import.meta.url), 'cli.js')

  const say = (cn: string, en: string) => console.log(zh ? cn : en)
  const native = skipNative ? null : await installNativeHost({ extensionIds: allExtIds, dryRun: !apply || daemonState.status === 'deferred' })
  const mcp = { mcpServers: { browserpilot: { command: process.execPath, args: [cliBin, 'mcp'] } } }
  const extension = extensionGuide(discovered, synced.extensionId, synced.extensionDir, flags, zh)
  const reconnectPending = daemonState.status === 'restarted' && daemonState.reconnectPending
  const connected = !reconnectPending && 'clients' in daemonState && daemonState.clients > 0
  if (reconnectPending) {
    extension.instructions = (extension.channel === 'unpacked'
      ? zh ? '请在 chrome://extensions 确认开发者模式和本地扩展保持启用。'
        : 'Check that Developer mode and the unpacked extension are enabled in chrome://extensions. '
      : '') + (zh ? '本地服务已更新，浏览器尚未重连。请检查原连接并运行 browserpilot doctor --check。'
        : 'Service updated. Waiting for the browser to reconnect. Check the existing connection with browserpilot doctor --check.')
  }
  const setupCommand = 'browserpilot setup' + (flags.unpacked ? ' --unpacked' : '') + (skipNative ? ' --no-native-host' : '')
  const nextStep = daemonState.status === 'deferred' ? updateGuidance(daemonState, zh, setupCommand)
    : daemonState.status === 'restart-failed' ? 'browserpilot daemon restart'
    : dryRun ? setupCommand
      : connected ? 'browserpilot doctor --smoke' : extension.instructions
  if (daemonState.status === 'restart-failed' || (!dryRun && daemonState.status === 'deferred')) process.exitCode = 1
  if (flags.json) {
    console.log(JSON.stringify({ version: BROWSERPILOT_VERSION, dryRun, extension, nextStep,
      daemon: daemonState, bridge: native?.manifestJson.name, mcp,
      ...(flags['show-token'] === true && { token: cfg?.token }),
    }))
    return
  }
  if (daemonState.status === 'deferred') {
    say('更新已暂缓，当前服务未重启。', 'Update deferred. The running daemon was left in place.')
    console.log(nextStep)
    return
  }
  console.log(`BrowserPilot v${BROWSERPILOT_VERSION} · ${dryRun ? (zh ? '预览，不会写入配置' : 'Dry run, no files will be written') : (zh ? '初始化' : 'Setup')}`)
  if (extension.channel === 'unpacked' || flags.verbose) console.log(synced.extensionDir)
  if (dryRun || flags.verbose) say(`预期扩展 ID  ${extension.extensionId}`, `Expected Chrome Extension ID  ${extension.extensionId}`)
  if (native) {
    console.log(`Native Messaging · ${native.manifestJson.name} · ${dryRun ? (zh ? '计划安装' : 'planned') : (zh ? '已安装' : 'installed')}`)
  }
  if (skipNative || flags.verbose) console.log(`WebSocket  ws://${cfg?.host ?? DEFAULT_DAEMON_HOST}:${cfg?.port ?? DEFAULT_DAEMON_PORT}/extension`)
  if (flags['show-token'] === true && cfg?.token) {
    console.log(`Token  ${cfg.token}`)
  } else if (skipNative) {
    say('手动连接时可运行 browserpilot setup --dry-run --show-token 查看已有令牌。', 'For manual pairing, use browserpilot setup --dry-run --show-token to view an existing token.')
  }

  if (daemonState.status === 'restart-failed') {
    say(`守护进程重启失败，运行 browserpilot daemon restart。\n${daemonState.error}`,
      `Daemon restart failed. Run browserpilot daemon restart.\n${daemonState.error}`)
  } else if (daemonState.status === 'would-restart') {
    say(`将重启守护进程 v${daemonState.previousVersion} → v${daemonState.targetVersion}`,
      `Would restart daemon v${daemonState.previousVersion} → v${daemonState.targetVersion}`)
  } else if (daemonState.status !== 'stopped') {
    say(`守护进程 v${daemonState.currentVersion} · 已连接 ${daemonState.clients} 个浏览器`,
      `Daemon v${daemonState.currentVersion} · ${daemonState.clients} connected browser(s)`)
  }

  if (daemonState.status === 'restart-failed') return
  if (dryRun || !connected) console.log(extension.instructions)
  if (reconnectPending) return
  if (dryRun) console.log((zh ? '应用配置  ' : 'Apply changes  ') + nextStep)
  say('连接后打开侧栏，选择「快捷流 → 运行本地示例」核对 3 笔虚构订单，无需 Agent。',
    'Open the side panel and choose “Flows → Run local demo” to check 3 sample orders without an agent.')
  say('只需验证页面读取时，运行 browserpilot doctor --smoke。',
    'Run browserpilot doctor --smoke to verify a page read in a temporary tab.')
  if (dryRun || flags.verbose) {
    say('可选的 MCP 配置（不会自动修改客户端）', 'Optional MCP configuration (no client settings changed)')
    console.log(JSON.stringify(mcp, null, flags.verbose ? 2 : undefined))
  }

  if (flags.verbose) {
    if (native) {
      console.log(native.wrapperPath)
      console.log(allExtIds.join(', '))
      for (const m of native.installedManifests) console.log(`${m.browser}  ${m.manifestPath}${m.registryKey ? ` (${m.registryKey})` : ''}`)
    }
    for (const d of discovered) console.log(`${d.browser}/${d.profile}  ${d.extensionId}`)
    console.log(`MCP  ${CORE_MCP_TOOL_NAMES.size} · --full ${TOOL_DEFINITIONS.length}`)
    console.log('browserpilot skill')
    console.log('browserpilot hook print claude | codex | antigravity')
    if (process.platform === 'darwin') console.log('browserpilot trust init-auth --enable')
  }
}
