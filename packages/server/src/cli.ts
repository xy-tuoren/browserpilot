#!/usr/bin/env node
import { BROWSERPILOT_VERSION } from '@browserpilot/protocol'
import { listDetectedAgents } from './agent/index.js'
import { DaemonClient, DaemonRequestError, localGroupTask } from './client.js'
import { printHelp } from './cli/help.js'
import { detectSystemLocale } from './cli/locale.js'
import { parseFlags, resolveCliTarget } from './cli/args.js'
import { runAskCommand } from './cli/ask.js'
import { runDirectToolShortcutCommand } from './cli/commands.js'
import {
  runBrowserStartCommand,
  runCodegenCommand,
  runDaemonCommand,
  runExecCommand,
  runSessionCommand,
  runTraceCommand,
} from './cli/daemon-browser.js'
import { runHookCommand } from './cli/hooks.js'
import { runLaunchCommand } from './cli/launch.js'
import { runReplayCommand } from './cli/replay.js'
import { runDoctorCommand, runSetupCommand } from './cli/setup-doctor.js'
import { runTrustCommand } from './cli/trust.js'
import { startMcpServer } from './mcp.js'
import { BROWSERPILOT_SKILL_DOC, getSkillDirectory, readSkillFile } from './skill-doc.js'

async function main(): Promise<'keep-alive' | void> {
  const { positional, flags } = parseFlags(process.argv.slice(2))
  const cmd = positional[0]

  if (cmd === 'version' || flags.version || flags.v) {
    console.log(flags.json ? JSON.stringify({ version: BROWSERPILOT_VERSION }) : BROWSERPILOT_VERSION)
    return
  }

  if (!cmd || cmd === 'help' || flags.help || flags.h) {
    printHelp(cmd === 'help' ? positional[1] : cmd, flags)
    return
  }

  // Reject unsupported machine mode before starting an interactive or long-running action.
  if (flags.json && (['skill', 'mcp', 'codegen', 'browser', 'run'].includes(cmd) ||
      (cmd === 'daemon' && positional[1] && positional[1] !== 'status'))) {
    throw new Error(`browserpilot ${cmd} does not support --json. See browserpilot ${cmd} --help.`)
  }

  if (cmd === 'skill') {
    if (flags.path) console.log(getSkillDirectory())
    else if (flags.reference || flags.raw) process.stdout.write(readSkillFile(flags.reference ? 'REFERENCE.md' : 'SKILL.md'))
    else process.stdout.write(BROWSERPILOT_SKILL_DOC)
    return
  }

  if (cmd === 'doctor') {
    await runDoctorCommand(flags)
    return
  }

  if (cmd === 'agents') {
    if (positional[1] === 'test') {
      const targetId = positional[2]?.trim()
      if (!targetId) throw new Error('Usage: browserpilot agents test <agentId>')
      const client = await DaemonClient.connectOrStart()
      const res = await client.testAgent(targetId)
      if (!res.ok) process.exitCode = 1
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2))
      } else if (res.ok) {
        console.log(`✓ ${res.name} [${res.protocol}] ready (${res.durationMs}ms): ${res.detail || res.resolvedPath}`)
      } else {
        console.error(`✕ ${res.name} [${res.protocol}] failed (${res.durationMs}ms): ${res.error}`)
      }
      return
    }
    const agents = await listDetectedAgents()
    if (flags.json) {
      console.log(JSON.stringify(agents, null, 2))
      return
    }
    for (const a of agents) {
      const mark = a.available ? '✓' : '·'
      console.log(`${mark} ${a.id.padEnd(14)} [${a.protocol.padEnd(5)}] ${a.name} (${a.resolvedPath ?? 'not installed'})`)
    }
    return
  }

  if (cmd === 'mcp') {
    const httpMode = Boolean(flags.http)
    await startMcpServer({
      cdpEndpoint: typeof flags.cdp === 'string' ? flags.cdp : undefined,
      daemonHost: !httpMode && typeof flags.host === 'string' ? flags.host : undefined,
      daemonPort: !httpMode && typeof flags.port === 'string' ? Number(flags.port) : undefined,
      daemonToken: !httpMode && typeof flags.token === 'string' ? flags.token : undefined,
      full: Boolean(flags.full),
      capabilities: typeof flags.caps === 'string' ? flags.caps : undefined,
      http: httpMode,
      httpHost: httpMode && typeof flags.host === 'string' ? flags.host : undefined,
      httpPort: httpMode && typeof flags.port === 'string' ? Number(flags.port) : undefined,
      httpToken: httpMode && typeof flags.token === 'string' ? flags.token : undefined,
    })
    return 'keep-alive'
  }

  if (cmd === 'setup') {
    await runSetupCommand(flags)
    return
  }

  if (cmd === 'hook') {
    await runHookCommand(positional, flags)
    return
  }

  if (cmd === 'trust') {
    await runTrustCommand(positional, flags)
    return
  }

  if (cmd === 'daemon') {
    const sub = positional[1] || 'status'
    await runDaemonCommand(sub, flags, positional[2])
    return sub === 'run' ? 'keep-alive' : undefined
  }

  if (cmd === 'launch') {
    await runLaunchCommand(positional[1], flags)
    return
  }

  if (cmd === 'browser' && positional[1] === 'start') {
    await runBrowserStartCommand(flags)
    return
  }

  const target = resolveCliTarget(flags)
  if (cmd === 'run' && (flags.headless || flags.cdp !== undefined)) {
    await runReplayCommand(null, positional[1], flags, target)
    return
  }

  const client = await DaemonClient.connectOrStart()
  client.toolOptions = {
    source: 'cli',
    groupTask: localGroupTask(),
    onApproval: notice => {
      if (flags.json) return console.error(JSON.stringify(notice))
      const seconds = Math.max(0, Math.ceil((notice.expiresAt - Date.now()) / 1000))
      const zh = detectSystemLocale({ flag: flags.lang }) === 'zh'
      if (notice.action === 'handoff_choice') return console.error(zh
        ? `请你选择 · 标签页 ${notice.tabId}。请在网页上选择并发送，剩余 ${seconds} 秒。`
        : `Choose an option in tab ${notice.tabId}. Send your answer or cancel within ${seconds}s.`)
      if (notice.status === 'waiting_for_user') return console.error(zh
        ? `需要你操作 · 标签页 ${notice.tabId}。请在网页上完成或取消，剩余 ${seconds} 秒。`
        : `Your turn · tab ${notice.tabId}. Complete or cancel the step in the browser within ${seconds}s.`)
      console.error(zh
        ? `等待网页确认 · 标签页 ${notice.tabId} · ${notice.action}。请在网页上允许或拒绝，剩余 ${seconds} 秒。`
        : `Waiting for page approval · tab ${notice.tabId} · ${notice.action}. Allow or deny in the browser within ${seconds}s.`)
    },
  }
  const { clientId, tabId, sessionId } = target

  if (cmd === 'clients') {
    const h = await client.health()
    if (flags.json) {
      console.log(JSON.stringify({ status: 'observed', primaryClientId: h.primaryClientId ?? null,
        pinnedClientId: h.pinnedClientId ?? null, clients: h.clients }))
      return
    }
    if (!h.clients.length) {
      console.log('(no connected browsers)')
      return
    }
    for (const c of h.clients) {
      const mark = c.clientId === h.primaryClientId ? '*' : ' '
      const profile = c.profileLabel ? ` [${c.profileLabel}]` : ''
      console.log(`${mark} ${c.clientId}\t${c.browser}${profile}\t${c.transport}\tv${c.extensionVersion ?? '-'}\ttabs=${c.attachedTabCount}`)
    }
    return
  }

  if (cmd === 'connect-cdp') {
    const endpoint = positional[1] || 'http://127.0.0.1:9222'
    const info = await client.connectDirectCDP(endpoint)
    console.log(JSON.stringify(info, null, 2))
    return
  }

  if (cmd === 'session') {
    await runSessionCommand(client, positional, flags)
    return
  }

  if (cmd === 'exec') {
    await runExecCommand(client, flags, target, positional)
    return
  }

  if (cmd === 'run') {
    await runReplayCommand(client, positional[1], flags, { tabId, sessionId, clientId })
    return
  }

  if (cmd === 'codegen') {
    await runCodegenCommand(client, positional, flags, { tabId, sessionId, clientId })
    return
  }

  if (cmd === 'trace') {
    await runTraceCommand(client, positional, flags, { tabId, sessionId, clientId })
    return
  }

  if (cmd === 'ask') return runAskCommand(client, positional, flags, target)

  await runDirectToolShortcutCommand(client, cmd, positional, flags, target)
}

void main()
  .then((mode) => {
    if (mode === 'keep-alive') return
    // Explicitly exit after one-shot CLI commands so Undici HTTP keep-alive sockets
    // and Windows IOCP/stdio handles never keep the CLI process hanging.
    const code = typeof process.exitCode === 'number' ? process.exitCode : 0
    process.stdout.write('', () => {
      process.stderr.write('', () => {
        process.exit(code)
      })
    })
  })
  .catch((err) => {
    const message = err instanceof Error ? err.message : String(err)
    process.exitCode = 1
    if (parseFlags(process.argv.slice(2)).flags.json) {
      const unknown = err instanceof DaemonRequestError ? err.delivery === 'unknown' : /outcome unknown/i.test(message)
      console.log(JSON.stringify({
        status: unknown ? 'unknown' : 'rejected', reason: unknown ? 'lost_response' : 'request',
        next: unknown ? 'inspect' : 'fix_request', error: err instanceof SyntaxError ? 'Invalid JSON input.' : message,
      }))
    } else console.error(message)
    process.stdout.write('', () => process.stderr.write('', () => process.exit(1)))
  })
