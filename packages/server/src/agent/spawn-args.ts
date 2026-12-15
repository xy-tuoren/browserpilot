import { execFile, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  deriveTaskTabGroup,
  resolveAgentPermissionMode,
  type AgentAdapterSpec,
  type AgentChatRequest,
} from '@browserpilot/protocol'
import type { AcpAgentClient, AcpMcpServerConfig } from './acp-client.js'
import { buildAugmentedEnvPath, interpolateTemplateArgs } from './registry.js'

const execFileAsync = promisify(execFile)

export interface AgentRunnerDaemonInfo {
  daemonHttpUrl: string
  daemonToken: string
  mcpHttpUrl: string
}

// A read-only filesystem sandbox still permits reading credentials. Remove the
// native host tools as well; BrowserPilot's scoped MCP is the browser interface.
const CODEX_BROWSER_ONLY_DISABLED_FEATURES = [
  'shell_tool', 'unified_exec', 'view_image', 'apps', 'plugins', 'remote_plugin',
  'hooks', 'multi_agent', 'multi_agent_v2', 'code_mode', 'code_mode_host',
  'browser_use', 'computer_use', 'in_app_browser', 'in_app_local_automation',
]

/**
 * Resolves Windows `.cmd`/`.bat` shims (such as global npm CLIs `claude.cmd`, `codex.cmd`,
 * `agy.cmd`, `gemini.cmd`) so Node 22+ never throws `spawn EINVAL` and prompts containing
 * spaces/quotes/newlines/CJK are passed verbatim without `cmd.exe` escaping corruption.
 */
export function resolveCrossPlatformSpawn(
  command: string,
  args: string[],
  options: { platform?: NodeJS.Platform; nodePath?: string; readFile?: (p: string) => string } = {},
): { command: string; args: string[]; shell?: boolean } {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32' || !/\.(?:cmd|bat)$/i.test(command)) {
    return { command, args }
  }

  try {
    const content = (options.readFile ?? ((p) => readFileSync(p, 'utf8')))(command).slice(0, 4096)
    // Match standard npm/pnpm cmd-shim target: "%dp0%\node_modules\...\cli.js" or "%~dp0...\cli.js"
    const match = /"(?:%dp0%|%~dp0)\\?([^"\r\n]+\.(?:c?m?js))"/i.exec(content)
    if (match?.[1]) {
      const baseDir = path.win32.dirname(command)
      const rel = match[1].replace(/^\\+/, '')
      const targetJs = path.win32.resolve(baseDir, rel)
      if (options.readFile || existsSync(targetJs)) {
        return {
          command: options.nodePath ?? process.execPath,
          args: [targetJs, ...args],
        }
      }
    }
  } catch {
    // Fall through to cmd.exe wrapper for non-Node custom .cmd/.bat scripts
  }

  return {
    command: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', command, ...args],
  }
}

/** Disable inherited MCP servers without replacing the user's login/provider settings. */
export async function restrictCodexMcpServers(input: {
  command: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  signal: AbortSignal
}): Promise<string[]> {
  const { command, args, cwd, env, signal } = input
  signal.throwIfAborted()
  const execIndex = args.indexOf('exec')
  if (execIndex < 0) throw new Error('Browser-only Codex adapters must use codex exec')
  const prefix = args.slice(0, execIndex)
  let servers: unknown
  try {
    const resolved = resolveCrossPlatformSpawn(command, [...prefix, 'mcp', 'list', '--json'])
    const { stdout } = await execFileAsync(resolved.command, resolved.args, {
      cwd, env, signal, timeout: 10_000, maxBuffer: 1024 * 1024, windowsHide: true,
    })
    servers = JSON.parse(stdout)
  } catch {
    signal.throwIfAborted()
    // Do not include CLI stderr/configuration here: it may contain credentials.
    throw new Error('Cannot verify Codex MCP configuration for browser-only mode. Check that codex mcp list --json works.')
  }
  if (!Array.isArray(servers) || servers.some((server) =>
    !server || typeof server.name !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(server.name))) {
    throw new Error('Cannot safely restrict the inherited Codex MCP configuration')
  }
  const overrides = servers.flatMap((server: { name: string }) => server.name === 'browserpilot'
    ? [] : ['-c', `mcp_servers.${server.name}.enabled=false`])
  return [...prefix, ...overrides, ...args.slice(execIndex)]
}

/**
 * Builds the final CLI argument array for a JSONL agent adapter, applying
 * template interpolation, MCP injection, model override, and browser-only sandbox
 * guardrails consistently across Claude Code and Codex CLI.
 */
export function buildJsonlSpawnArgs(input: {
  spec: AgentAdapterSpec
  req: AgentChatRequest
  prompt: string
  cwd: string
  daemonInfo: AgentRunnerDaemonInfo
  tempMcpPath?: string | null
}): string[] {
  const { spec, req, prompt, cwd, daemonInfo, tempMcpPath } = input
  const templateVars: Record<string, string | undefined> = {
    prompt,
    sessionId: req.sessionId,
    cwd,
    mcpUrl: daemonInfo.mcpHttpUrl,
    mcpConfigPath: tempMcpPath ?? undefined,
    daemonUrl: daemonInfo.daemonHttpUrl,
    daemonToken: daemonInfo.daemonToken,
    tabId: req.activeTab?.tabId !== undefined ? String(req.activeTab.tabId) : undefined,
  }

  let args: string[]
  if (spec.jsonlFormat === 'codex' && req.sessionId && spec.resumeArgs?.length) {
    args = interpolateTemplateArgs(spec.resumeArgs, templateVars)
  } else {
    args = interpolateTemplateArgs(spec.args ?? [], templateVars)
    if (req.sessionId && spec.resumeArgs?.length) {
      args.push(...interpolateTemplateArgs(spec.resumeArgs, templateVars))
    }
  }

  const mode = resolveAgentPermissionMode(req)
  if (spec.mcpInjection === 'claude-mcp-config' && tempMcpPath) {
    args.push('--mcp-config', tempMcpPath)
    if (mode === 'browser-only') {
      // Strict browser-only sandbox: expose only BrowserPilot MCP tools, block shell/file edits
      args.push(
        '--strict-mcp-config',
        '--allowedTools',
        'mcp__browserpilot__*',
        '--disallowedTools',
        'Bash,Read,Glob,Grep,Edit,Write,NotebookEdit,MultiEdit',
      )
    } else if (!args.includes('--permission-mode') && !args.includes('--dangerously-skip-permissions')) {
      args.push('--permission-mode', mode === 'auto' ? 'bypassPermissions' : 'acceptEdits')
    }
  } else if (spec.mcpInjection === 'codex-config') {
    // Prefix top-level `-c` overrides before `exec` / `exec resume` and positional prompt
    // so both new turns and resumed threads honor MCP + sandbox policies cleanly.
    const codexPrefix: string[] = [
      '-c',
      `mcp_servers.browserpilot.url=${JSON.stringify(daemonInfo.mcpHttpUrl)}`,
      '-c',
      'mcp_servers.browserpilot.bearer_token_env_var="BROWSERPILOT_DAEMON_TOKEN"',
      '-c',
      'mcp_servers.browserpilot.enabled=true',
    ]
    if (mode === 'browser-only') {
      codexPrefix.push('-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"')
      for (const feature of CODEX_BROWSER_ONLY_DISABLED_FEATURES) {
        codexPrefix.push('-c', `features.${feature}=false`)
      }
    } else if (mode === 'ask') {
      codexPrefix.push('-c', 'sandbox_mode="workspace-write"', '-c', 'approval_policy="never"')
    } else {
      codexPrefix.push('-c', 'sandbox_mode="danger-full-access"', '-c', 'approval_policy="never"')
    }
    if (req.model?.trim()) {
      codexPrefix.push('-c', `model=${JSON.stringify(req.model.trim())}`)
    }
    args = [...codexPrefix, ...args]
  }

  if (
    req.model?.trim() &&
    spec.mcpInjection !== 'codex-config' &&
    (spec.jsonlFormat === 'claude' || spec.jsonlFormat === 'codex' || spec.jsonlFormat === 'gemini')
  ) {
    args.push('--model', req.model.trim())
  }

  return args
}

export function resolveCliSpawnCommand(): { command: string; args: string[] } {
  const dir = path.dirname(fileURLToPath(import.meta.url))
  const candidates = [
    path.join(dir, 'cli.js'),
    path.resolve(dir, '../dist/cli.js'),
    path.resolve(dir, '../../dist/cli.js'),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return { command: process.execPath, args: [candidate, 'mcp'] }
    }
  }
  return { command: 'browserpilot', args: ['mcp'] }
}

export async function terminateProcessCleanly(proc: ChildProcess | null): Promise<void> {
  if (!proc || proc.exitCode !== null) return
  if (process.platform === 'win32' && typeof proc.pid === 'number') {
    await execFileAsync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], {
      timeout: 3_000,
      windowsHide: true,
    }).catch(() => {
      try {
        proc.kill()
      } catch {}
    })
    return
  }
  try {
    proc.kill('SIGTERM')
  } catch {}
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        if (proc.exitCode === null) proc.kill('SIGKILL')
      } catch {}
      resolve()
    }, 1500)
    proc.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

export function resolveTaskTabGroup(req: AgentChatRequest): string | undefined {
  return req.tabGroup?.trim() || deriveTaskTabGroup(req.prompt)
}

export function buildAcpMcpServers(
  client: AcpAgentClient,
  spec: AgentAdapterSpec,
  req: AgentChatRequest,
  getDaemonInfo: (allowLocalTools?: boolean) => AgentRunnerDaemonInfo,
): AcpMcpServerConfig[] {
  if (spec.mcpInjection === 'none' || spec.mcpInjection === 'env-only') return []
  const mode = resolveAgentPermissionMode(req)
  const allowLocal = mode !== 'browser-only'
  const taskTabGroup = resolveTaskTabGroup(req)
  const info = getDaemonInfo(allowLocal)
  const caps = client.getCapabilities()
  if (caps?.mcpCapabilities?.http) {
    return [
      {
        type: 'http',
        name: 'browserpilot',
        url: info.mcpHttpUrl,
        headers: [
          { name: 'Authorization', value: `Bearer ${info.daemonToken}` },
          ...(taskTabGroup ? [{ name: 'X-BrowserPilot-Tab-Group', value: encodeURIComponent(taskTabGroup) }] : []),
        ],
      },
    ]
  }
  const cliSpawn = resolveCliSpawnCommand()
  return [
    {
      name: 'browserpilot',
      command: cliSpawn.command,
      args: cliSpawn.args,
      env: [
        { name: 'BROWSERPILOT_DAEMON_URL', value: info.daemonHttpUrl },
        { name: 'BROWSERPILOT_DAEMON_TOKEN', value: info.daemonToken },
        { name: 'BROWSERPILOT_MCP_URL', value: info.mcpHttpUrl },
        { name: 'BROWSERPILOT_ACCESS_POLICY', value: allowLocal ? 'full' : 'browser-only' },
        { name: 'BROWSERPILOT_PERMISSION_MODE', value: mode },
        ...(taskTabGroup ? [{ name: 'BROWSERPILOT_TAB_GROUP', value: taskTabGroup }] : []),
      ],
    },
  ]
}

export async function buildAgentBaseEnv(
  spec: AgentAdapterSpec,
  req: AgentChatRequest,
  getDaemonInfo: (allowLocalTools?: boolean) => AgentRunnerDaemonInfo,
  resolvedPath?: string,
): Promise<NodeJS.ProcessEnv> {
  const mode = resolveAgentPermissionMode(req)
  const allowLocal = mode !== 'browser-only'
  const taskTabGroup = resolveTaskTabGroup(req)
  const info = getDaemonInfo(allowLocal)
  const augmentedPath = await buildAugmentedEnvPath(resolvedPath)
  return {
    ...process.env,
    PATH: augmentedPath,
    ...spec.env,
    BROWSERPILOT_DAEMON_URL: info.daemonHttpUrl,
    BROWSERPILOT_DAEMON_TOKEN: info.daemonToken,
    BROWSERPILOT_MCP_URL: info.mcpHttpUrl,
    BROWSERPILOT_ACCESS_POLICY: allowLocal ? 'full' : 'browser-only',
    BROWSERPILOT_PERMISSION_MODE: mode,
    ...(taskTabGroup ? { BROWSERPILOT_TAB_GROUP: taskTabGroup } : {}),
    ...(req.activeTab?.tabId !== undefined ? { BROWSERPILOT_ACTIVE_TAB: String(req.activeTab.tabId) } : {}),
  }
}
