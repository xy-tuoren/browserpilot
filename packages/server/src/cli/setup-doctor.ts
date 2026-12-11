import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { BROWSERPILOT_VERSION } from '@browserpilot/protocol'
import { listDetectedAgents, resolveExecutable } from '../agent/index.js'
import { DaemonClient } from '../client.js'
import {
  isDaemonReachable,
  loadOrCreateDaemonConfig,
  probeDaemonHealth,
  readDaemonConfig,
  type DaemonConfigFile,
  type DaemonHealthProbe,
} from '../config.js'
import {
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
  const daemonRunning = cfg ? await isDaemonReachable(cfg) : false
  let health: Awaited<ReturnType<DaemonClient['health']>> | null = null
  if (daemonRunning && cfg) {
    health = await new DaemonClient(cfg).health().catch(() => null)
  }
  const connectedClients = health?.clients ?? []
  const versionMismatch = Boolean(health?.version && health.version !== BROWSERPILOT_VERSION)
  const staleExtensionClients = connectedClients.filter(
    (c) => Boolean(c.extensionVersion && c.extensionVersion !== BROWSERPILOT_VERSION),
  )

  const report = {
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

  const locale: CliLocale = detectSystemLocale({ flag: flags.lang })
  const zh = locale === 'zh'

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
  if (versionMismatch) {
    console.log(
      zh
        ? `  ⚠ 版本不一致：当前 CLI 为 v${BROWSERPILOT_VERSION}，后台守护进程为 v${health?.version}。请运行：browserpilot setup 或 browserpilot daemon restart`
        : `  ⚠ Version mismatch: CLI is v${BROWSERPILOT_VERSION}, running daemon is v${health?.version}. Run: browserpilot setup or browserpilot daemon restart`,
    )
  }
  for (const c of connectedClients) {
    const extVerNote = c.extensionVersion
      ? ` ext v${c.extensionVersion}${
          c.extensionVersion !== BROWSERPILOT_VERSION
            ? zh
              ? `（⚠ 版本偏旧，当前 CLI 为 v${BROWSERPILOT_VERSION}）`
              : ` (⚠ stale, CLI is v${BROWSERPILOT_VERSION})`
            : ''
        }`
      : ''
    console.log(
      `  • ${c.browser} [${c.transport}]${extVerNote}${c.extensionId ? ` (${c.extensionId})` : ''} — ${
        zh ? '已附着标签页' : 'attached tabs'
      }: ${c.attachedTabCount}`,
    )
  }
  if (staleExtensionClients.length > 0) {
    console.log(
      zh
        ? `  ⚠ Chrome 中当前加载的扩展版本低于 v${BROWSERPILOT_VERSION}，请到 chrome://extensions 点一次刷新按钮。`
        : `  ⚠ Loaded Chrome extension is on an older build than v${BROWSERPILOT_VERSION}. Click Reload once in chrome://extensions (future idle updates auto-reload automatically).`,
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
  | { status: 'up-to-date'; currentVersion: string; clients: number }
  | { status: 'would-restart'; previousVersion: string; targetVersion: string }
  | { status: 'restarted'; previousVersion: string; currentVersion: string; clients: number }
  | { status: 'restart-failed'; previousVersion: string; targetVersion: string; error: string }

export async function reconcileRunningDaemonForSetup(
  cfg: DaemonConfigFile,
  options: {
    dryRun?: boolean
    synced?: boolean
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
  const health = await probe(cfg)
  if (!health) return { status: 'stopped' }

  const reloadExtensions =
    options.deps?.reloadExtensions ??
    (async (c: DaemonConfigFile) => {
      await new DaemonClient(c).reloadExtensions(false).catch(() => {})
    })
  if (!dryRun && options.synced) {
    await reloadExtensions(cfg)
  }

  const runningVersion = health.version ?? expectedVersion
  const previousClients = health.clients?.length ?? 0
  if (runningVersion === expectedVersion) {
    return { status: 'up-to-date', currentVersion: runningVersion, clients: previousClients }
  }

  if (dryRun) {
    return { status: 'would-restart', previousVersion: runningVersion, targetVersion: expectedVersion }
  }

  const restart =
    options.deps?.restart ??
    (async (c: DaemonConfigFile, prevClients: number) => {
      await DaemonClient.restartLocalDaemon(c, { previousClientCount: prevClients })
      return await probeDaemonHealth(c)
    })

  try {
    const nextHealth = await restart(cfg, previousClients)
    return {
      status: 'restarted',
      previousVersion: runningVersion,
      currentVersion: nextHealth?.version ?? expectedVersion,
      clients: nextHealth?.clients?.length ?? 0,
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
  const cfg = await loadOrCreateDaemonConfig()
  const extDist = await getExtensionDistPath()
  const explicitExtId = typeof flags['extension-id'] === 'string' ? flags['extension-id'] : ''
  const dryRun = Boolean(flags['dry-run'])
  const skipNative = Boolean(flags['no-native-host'])

  const synced = await syncExtensionToHome(extDist, { dryRun })
  const daemonState = await reconcileRunningDaemonForSetup(cfg, {
    dryRun,
    synced: synced.synced,
  })
  const discovered = await discoverInstalledExtensionIds()
  const bundledReal = await fs.realpath(extDist).catch(() => path.resolve(extDist))
  const bundledExtId = computeChromeExtensionId(bundledReal)

  const allExtIds = Array.from(
    new Set(
      [
        synced.extensionId,
        bundledExtId,
        ...discovered.map((d) => d.extensionId),
        ...explicitExtId.split(',').map((s) => s.trim()),
      ].filter(Boolean),
    ),
  )

  const locale: CliLocale = detectSystemLocale({ flag: flags.lang })
  const zh = locale === 'zh'
  const cliBin = path.resolve(resolveServerEntryDir(import.meta.url), 'cli.js')

  if (zh) {
    console.log(`\nBrowserPilot 初始化向导 (v${BROWSERPILOT_VERSION})`)
    console.log(`────────────────────────────────────────────────────`)
    console.log(`1. 固定扩展目录（升级不换路径）：`)
    console.log(`   ${synced.extensionDir}`)
    console.log(`   预期扩展 ID    ：${synced.extensionId}`)
    if (discovered.length > 0) {
      console.log(
        `   Chrome 已检测到：${discovered.map((d) => `${d.browser}/${d.profile} (${d.extensionId})`).join(', ')}`,
      )
      if (!dryRun && synced.synced) {
        console.log(`   -> 扩展文件已更新，若未自动重载，请在 chrome://extensions 点一次刷新即可。`)
      }
    } else {
      console.log(`   -> 【下一步】打开 chrome://extensions -> 右上角开启「开发者模式」-> 点击「加载已解压的扩展程序」-> 选择上方目录。`)
    }

    console.log(`\n2. 本地守护进程配置 (~/.browserpilot/daemon.json)：`)
    console.log(`   WebSocket 地址 ：ws://${cfg.host}:${cfg.port}/extension`)
    console.log(`   鉴权 Token     ：${cfg.token}`)
    if (daemonState.status === 'restarted') {
      console.log(
        `   守护进程状态   ：已平滑重启 v${daemonState.previousVersion} -> v${daemonState.currentVersion}（已连浏览器: ${daemonState.clients}）`,
      )
    } else if (daemonState.status === 'would-restart') {
      console.log(
        `   守护进程状态   ：[dry-run] 将重启旧版守护进程（v${daemonState.previousVersion} -> v${daemonState.targetVersion}）`,
      )
    } else if (daemonState.status === 'up-to-date') {
      console.log(`   守护进程状态   ：运行中 v${daemonState.currentVersion}（已连浏览器: ${daemonState.clients}）`)
    } else if (daemonState.status === 'restart-failed') {
      console.log(
        `   守护进程状态   ：⚠ 旧版本 v${daemonState.previousVersion}（自动重启失败：${daemonState.error}，请手动运行：browserpilot daemon restart）`,
      )
    } else {
      console.log(`   守护进程状态   ：未运行（首次使用 CLI / MCP / Chrome 扩展时会自动后台拉起）`)
    }

    if (!skipNative) {
      const res = await installNativeHost({ extensionIds: allExtIds, dryRun })
      console.log(`\n3. Chrome Native Messaging 桥接（${dryRun ? 'dry-run 预览' : '已自动安装'}）：`)
      console.log(`   启动脚本       ：${res.wrapperPath}`)
      console.log(`   允许扩展 ID    ：${allExtIds.join(', ')}`)
      for (const m of res.installedManifests) {
        console.log(`   - ${m.browser}：${m.manifestPath}${m.registryKey ? ` (reg: ${m.registryKey})` : ''}`)
      }
      console.log(`   -> 无需手动填写 Token 或 --extension-id，扩展加载后会自动连接。`)
    }

    console.log(`\n4. 接入你的 AI Agent（二选一，setup 不会修改你的任何客户端配置）：`)
    console.log(`\n   方式 A — Agent Skill + CLI（按需安装到你的 Agent）：`)
    console.log(`     npx skills add xy-tuoren/browserpilot`)
    console.log(`     （或查看内置 Skill 说明：browserpilot skill）`)
    console.log(
      `\n   方式 B — MCP Server（默认暴露 ${CORE_MCP_TOOL_NAMES.size} 个低 Token 核心工具 + Code Mode；加 "--full" 开放全部 ${TOOL_DEFINITIONS.length} 个工具）：`,
    )
    console.log(
      JSON.stringify(
        {
          mcpServers: {
            browserpilot: {
              command: process.execPath,
              args: [cliBin, 'mcp'],
            },
          },
        },
        null,
        2,
      ),
    )
    console.log(
      process.platform === 'darwin'
        ? `\n5. 可选增强：回合结束自动清理 Hook 与 macOS Touch ID 保护：`
        : `\n5. 可选增强：回合结束自动清理 Hook：`,
    )
    console.log(`   - 打印宿主 Stop Hook 片段（Agent 回答结束后自动取消标签附着）：`)
    console.log(`     browserpilot hook print claude | codex | antigravity`)
    if (process.platform === 'darwin') {
      console.log(`   - 开启可信域名变更 Touch ID 校验（macOS）：`)
      console.log(`     browserpilot trust init-auth --enable`)
    }
    console.log(`\n提示：可随时运行 browserpilot doctor 检查连通性；如需切换英文输出可加 --lang en。`)
    return
  }

  console.log(`\nBrowserPilot Setup (v${BROWSERPILOT_VERSION})`)
  console.log(`────────────────────────────────────────────────────`)
  console.log(`1. Stable Unpacked Extension Path (upgrade-safe):`)
  console.log(`   ${synced.extensionDir}`)
  console.log(`   Expected Chrome Extension ID : ${synced.extensionId}`)
  if (discovered.length > 0) {
    console.log(
      `   Already detected in Chrome   : ${discovered.map((d) => `${d.browser}/${d.profile} (${d.extensionId})`).join(', ')}`,
    )
    if (!dryRun && synced.synced) {
      console.log(`   -> Extension files updated. If not reloaded automatically, click Reload once in chrome://extensions.`)
    }
  } else {
    console.log(`   -> [Next Step] Open chrome://extensions -> Enable "Developer mode" -> "Load unpacked" -> select the path above.`)
  }

  console.log(`\n2. Local Daemon Config (~/.browserpilot/daemon.json):`)
  console.log(`   WebSocket URL : ws://${cfg.host}:${cfg.port}/extension`)
  console.log(`   Auth Token    : ${cfg.token}`)
  if (daemonState.status === 'restarted') {
    console.log(
      `   Daemon Status : Restarted v${daemonState.previousVersion} -> v${daemonState.currentVersion} (clients: ${daemonState.clients})`,
    )
  } else if (daemonState.status === 'would-restart') {
    console.log(
      `   Daemon Status : [dry-run] Would restart stale daemon (v${daemonState.previousVersion} -> v${daemonState.targetVersion})`,
    )
  } else if (daemonState.status === 'up-to-date') {
    console.log(`   Daemon Status : Running v${daemonState.currentVersion} (clients: ${daemonState.clients})`)
  } else if (daemonState.status === 'restart-failed') {
    console.log(
      `   Daemon Status : ⚠ Stale v${daemonState.previousVersion} (auto-restart failed: ${daemonState.error} — run: browserpilot daemon restart)`,
    )
  } else {
    console.log(`   Daemon Status : Stopped (starts automatically on first CLI, MCP, or Extension use)`)
  }

  if (!skipNative) {
    const res = await installNativeHost({ extensionIds: allExtIds, dryRun })
    console.log(`\n3. Chrome Native Messaging Host (${dryRun ? 'dry-run' : 'installed automatically'}):`)
    console.log(`   Wrapper : ${res.wrapperPath}`)
    console.log(`   Allowed : ${allExtIds.join(', ')}`)
    for (const m of res.installedManifests) {
      console.log(`   - ${m.browser}: ${m.manifestPath}${m.registryKey ? ` (reg: ${m.registryKey})` : ''}`)
    }
    console.log(`   -> Zero manual token entry or --extension-id needed! Extension connects automatically once loaded.`)
  }

  console.log(`\n4. Connect Your AI Agent (Choose Option A or B — setup never modifies your agent configs):`)
  console.log(`\n   Option A — Agent Skill + CLI (install only where you want):`)
  console.log(`     npx skills add xy-tuoren/browserpilot`)
  console.log(`     (or print skill instructions with: browserpilot skill)`)
  console.log(
    `\n   Option B — MCP Server (${CORE_MCP_TOOL_NAMES.size} low-token core tools + Code Mode by default; pass "--full" for all ${TOOL_DEFINITIONS.length} tools):`,
  )
  console.log(
    JSON.stringify(
      {
        mcpServers: {
          browserpilot: {
            command: process.execPath,
            args: [cliBin, 'mcp'],
          },
        },
      },
      null,
      2,
    ),
  )
  console.log(
    process.platform === 'darwin'
      ? `\n5. Optional Auto-Cleanup Hook & Touch ID Trust Protection:`
      : `\n5. Optional Auto-Cleanup Hook:`,
  )
  console.log(`   - Print host Stop hook snippet (auto-detach tabs when a turn ends):`)
  console.log(`     browserpilot hook print claude | codex | antigravity`)
  if (process.platform === 'darwin') {
    console.log(`   - Enable optional macOS Touch ID verification for trusted domains:`)
    console.log(`     browserpilot trust init-auth --enable`)
  }
  console.log(`\nTip: Run "browserpilot doctor" anytime to verify connectivity (pass --lang zh for Chinese output).`)
}
