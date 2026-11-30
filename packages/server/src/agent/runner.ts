import { execFile, spawn, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import { existsSync } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  deriveTaskTabGroup,
  resolveAgentPermissionMode,
  type AgentAdapterSpec,
  type AgentChatRequest,
  type AgentPermissionDecision,
  type AgentStreamEvent,
  type AgentTestResult,
} from '@browserpilot/protocol'
import { AcpAgentClient, type AcpMcpServerConfig } from './acp-client.js'
import { JsonlAgentStreamParser } from './jsonl-parser.js'
import {
  buildAugmentedEnvPath,
  buildContextualPrompt,
  interpolateTemplateArgs,
  loadAllAgentAdapters,
  resolveAgentAdapter,
  resolveExecutable,
} from './registry.js'

const execFileAsync = promisify(execFile)

interface PooledAcpSession {
  key: string
  agentId: string
  sessionId: string
  client: AcpAgentClient
  lastUsedAt: number
}

interface PendingPermission {
  resolve: (decision: AgentPermissionDecision) => void
  timer: ReturnType<typeof setTimeout>
}

export interface AgentRunnerDaemonInfo {
  daemonHttpUrl: string
  daemonToken: string
  mcpHttpUrl: string
}

const ACP_SESSION_TTL_MS = 15 * 60_000
const PERMISSION_TIMEOUT_MS = 120_000

// A read-only filesystem sandbox still permits reading credentials. Remove the
// native host tools as well; BrowserPilot's scoped MCP is the browser interface.
const CODEX_BROWSER_ONLY_DISABLED_FEATURES = [
  'shell_tool', 'unified_exec', 'view_image', 'apps', 'plugins', 'remote_plugin',
  'hooks', 'multi_agent', 'multi_agent_v2', 'code_mode', 'code_mode_host',
  'browser_use', 'computer_use', 'in_app_browser', 'in_app_local_automation',
]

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
    const { stdout } = await execFileAsync(command, [...prefix, 'mcp', 'list', '--json'], {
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

function resolveCliSpawnCommand(): { command: string; args: string[] } {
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

async function terminateProcessCleanly(proc: ChildProcess | null): Promise<void> {
  if (!proc || proc.exitCode !== null) return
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

/**
 * Unified local CLI Agent Runner hosted by BrowserPilotDaemon.
 * Orchestrates ACP, JSONL, and Stdio local agents behind a single streaming interface
 * with automatic MCP injection, active-tab context enrichment, interactive permission
 * callbacks, and leak-free subprocess lifecycle management.
 */
export class AgentRunner {
  private readonly getDaemonInfo: (allowLocalTools?: boolean) => AgentRunnerDaemonInfo
  private activeRuns = new Map<string, { agentId: string; cancel: () => void }>()
  private acpPool = new Map<string, PooledAcpSession>()
  private pendingPermissions = new Map<string, PendingPermission>()
  private sweepTimer: ReturnType<typeof setInterval>

  constructor(getDaemonInfo: (allowLocalTools?: boolean) => AgentRunnerDaemonInfo) {
    this.getDaemonInfo = getDaemonInfo
    this.sweepTimer = setInterval(() => {
      void this.sweepIdleAcpSessions()
    }, 60_000)
    this.sweepTimer.unref?.()
  }

  getActiveRunIds(): string[] {
    return Array.from(this.activeRuns.keys())
  }

  /**
   * Probes a configured local CLI agent without consuming LLM tokens:
   * - For ACP agents, performs a real JSON-RPC `initialize` handshake and closes cleanly.
   * - For JSONL / Stdio agents, verifies executable resolution (and probes `--version` for built-in CLIs).
   */
  async testAgent(agentId: string, timeoutMs = 8_000): Promise<AgentTestResult> {
    const startedAt = Date.now()
    const trimmed = agentId.trim()
    const adapters = await loadAllAgentAdapters()
    const spec = adapters.find((a) => a.id === trimmed)
    if (!spec) {
      return {
        ok: false,
        agentId: trimmed,
        name: trimmed || 'unknown',
        protocol: 'stdio',
        durationMs: Date.now() - startedAt,
        error: `Unknown agent adapter "${trimmed}"`,
      }
    }

    const resolvedPath = await resolveExecutable(spec.command)
    if (!resolvedPath) {
      return {
        ok: false,
        agentId: spec.id,
        name: spec.name,
        protocol: spec.protocol,
        durationMs: Date.now() - startedAt,
        error: `Executable "${spec.command}" not found in PATH or standard user bin directories`,
      }
    }

    const augmentedPath = await buildAugmentedEnvPath(resolvedPath)
    const env: NodeJS.ProcessEnv = { ...process.env, PATH: augmentedPath, ...spec.env }

    if (spec.protocol === 'acp') {
      const client = new AcpAgentClient(resolvedPath, spec.args ?? [], {
        cwd: spec.cwd || process.cwd(),
        env,
      })
      try {
        const init = await client.start(timeoutMs)
        const caps = init.agentCapabilities
        const info = init.agentInfo
        const label = info?.name ? `${info.name}${info.version ? ` v${info.version}` : ''}` : 'ACP handshake OK'
        return {
          ok: true,
          agentId: spec.id,
          name: spec.name,
          protocol: spec.protocol,
          resolvedPath,
          durationMs: Date.now() - startedAt,
          version: info?.version,
          agentInfo: info,
          capabilities: {
            loadSession: Boolean(caps?.loadSession),
            mcpHttp: Boolean(caps?.mcpCapabilities?.http),
          },
          detail: label,
        }
      } catch (err) {
        return {
          ok: false,
          agentId: spec.id,
          name: spec.name,
          protocol: spec.protocol,
          resolvedPath,
          durationMs: Date.now() - startedAt,
          error: err instanceof Error ? err.message : String(err),
        }
      } finally {
        await client.close().catch(() => {})
      }
    }

    // JSONL / Stdio: executable resolved cleanly; optionally probe `--version` for built-in CLIs
    let version: string | undefined
    if (spec.builtin) {
      try {
        const { stdout } = await execFileAsync(resolvedPath, ['--version'], {
          env,
          timeout: Math.min(timeoutMs, 4_000),
          windowsHide: true,
        })
        const firstLine = stdout.trim().split(/\r?\n/)[0]?.trim()
        if (firstLine) version = firstLine.slice(0, 120)
      } catch {
        // Non-fatal: executable exists and is runnable even if `--version` is unsupported
      }
    }

    return {
      ok: true,
      agentId: spec.id,
      name: spec.name,
      protocol: spec.protocol,
      resolvedPath,
      durationMs: Date.now() - startedAt,
      ...(version ? { version } : {}),
      detail: version || `Executable ready (${resolvedPath})`,
    }
  }

  cancelRun(runId: string): boolean {
    const active = this.activeRuns.get(runId)
    if (!active) return false
    active.cancel()
    return true
  }

  resolvePermission(decision: AgentPermissionDecision): boolean {
    const slot = this.pendingPermissions.get(decision.requestId)
    if (!slot) return false
    clearTimeout(slot.timer)
    this.pendingPermissions.delete(decision.requestId)
    slot.resolve(decision)
    return true
  }

  async runChat(
    req: AgentChatRequest,
    emit: (event: AgentStreamEvent) => void,
    externalSignal?: AbortSignal,
  ): Promise<{ runId: string; sessionId?: string; text: string; ok: boolean; error?: string }> {
    const runId = req.runId?.trim() || `run_${crypto.randomBytes(6).toString('hex')}`
    const promptText = req.prompt?.trim()
    if (!promptText) {
      emit({ type: 'error', runId, message: 'Prompt cannot be empty' })
      return { runId, text: '', ok: false, error: 'Prompt cannot be empty' }
    }

    const ac = new AbortController()
    const onExternalAbort = () => ac.abort()
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true })
    if (externalSignal?.aborted) ac.abort()
    this.activeRuns.set(runId, {
      agentId: req.agentId ?? '',
      cancel: () => ac.abort(),
    })

    try {
      ac.signal.throwIfAborted()
      const { spec, resolvedPath } = await resolveAgentAdapter(req.agentId)
      ac.signal.throwIfAborted()
      let enrichedPrompt = await buildContextualPrompt(
        promptText,
        req.activeTab,
        req.includePageContext !== false,
      )
      ac.signal.throwIfAborted()
      const mode = resolveAgentPermissionMode(req)
      if (mode === 'browser-only') {
        enrichedPrompt = '[BrowserPilot browser-only access]\nUse individual BrowserPilot browser tools such as browser_snapshot, browser_find, browser_click, and browser_evaluate. Arbitrary host JavaScript (browser_exec), raw CDP, local file access, and stored workflow execution are unavailable. Ask the user to enable Allow Local Tools if local access is needed.\n\n' + enrichedPrompt
      }

      if (spec.protocol === 'acp') {
        return await this.runAcp(spec, resolvedPath, req, enrichedPrompt, runId, emit, ac.signal)
      }
      if (spec.protocol === 'jsonl') {
        return await this.runJsonl(spec, resolvedPath, req, enrichedPrompt, runId, emit, ac.signal)
      }
      return await this.runStdio(spec, resolvedPath, req, enrichedPrompt, runId, emit, ac.signal)
    } catch (err) {
      const msg = ac.signal.aborted ? 'Cancelled by user' : err instanceof Error ? err.message : String(err)
      emit({ type: 'error', runId, message: msg })
      return { runId, text: '', ok: false, error: msg }
    } finally {
      this.activeRuns.delete(runId)
      externalSignal?.removeEventListener('abort', onExternalAbort)
    }
  }

  /**
   * Convenience helper for non-streaming callers (DaemonScheduler recurring agent tasks & CLI `ask`).
   */
  async runPromptToCompletion(req: AgentChatRequest, signal?: AbortSignal): Promise<{
    runId: string
    sessionId?: string
    text: string
    ok: boolean
    error?: string
  }> {
    let text = ''
    let lastError: string | undefined
    let sessionId: string | undefined
    const res = await this.runChat(
      req,
      (ev) => {
        if (ev.type === 'session') sessionId = ev.sessionId
        else if (ev.type === 'delta') text += ev.text
        else if (ev.type === 'done' && ev.text && !text) text = ev.text
        else if (ev.type === 'error') lastError = ev.message
      },
      signal,
    )
    return {
      runId: res.runId,
      sessionId: res.sessionId ?? sessionId,
      text: text || res.text,
      ok: res.ok && !lastError,
      error: res.error ?? lastError,
    }
  }

  private resolveTaskTabGroup(req: AgentChatRequest): string | undefined {
    return req.tabGroup?.trim() || deriveTaskTabGroup(req.prompt)
  }

  private buildAcpMcpServers(client: AcpAgentClient, spec: AgentAdapterSpec, req: AgentChatRequest): AcpMcpServerConfig[] {
    if (spec.mcpInjection === 'none' || spec.mcpInjection === 'env-only') return []
    const mode = resolveAgentPermissionMode(req)
    const allowLocal = mode !== 'browser-only'
    const taskTabGroup = this.resolveTaskTabGroup(req)
    const info = this.getDaemonInfo(allowLocal)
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
          { name: 'BROWSERPILOT_ACCESS_POLICY', value: allowLocal ? 'full' : 'browser-only' },
          { name: 'BROWSERPILOT_PERMISSION_MODE', value: mode },
          ...(taskTabGroup ? [{ name: 'BROWSERPILOT_TAB_GROUP', value: taskTabGroup }] : []),
        ],
      },
    ]
  }

  private async buildBaseEnv(
    spec: AgentAdapterSpec,
    req: AgentChatRequest,
    resolvedPath?: string,
  ): Promise<NodeJS.ProcessEnv> {
    const mode = resolveAgentPermissionMode(req)
    const allowLocal = mode !== 'browser-only'
    const taskTabGroup = this.resolveTaskTabGroup(req)
    const info = this.getDaemonInfo(allowLocal)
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

  private awaitPermissionDecision(
    event: Extract<AgentStreamEvent, { type: 'permission' }>,
    emit: (ev: AgentStreamEvent) => void,
    signal: AbortSignal,
  ): Promise<AgentPermissionDecision> {
    emit(event)
    if (signal.aborted) return Promise.resolve({ requestId: event.requestId, allow: false })
    return new Promise<AgentPermissionDecision>((resolve) => {
      const cleanup = () => {
        const slot = this.pendingPermissions.get(event.requestId)
        if (slot) {
          clearTimeout(slot.timer)
          this.pendingPermissions.delete(event.requestId)
        }
        signal.removeEventListener('abort', onAbort)
      }
      const onAbort = () => {
        cleanup()
        resolve({ requestId: event.requestId, allow: false })
      }
      const timer = setTimeout(() => {
        cleanup()
        resolve({ requestId: event.requestId, allow: false })
      }, PERMISSION_TIMEOUT_MS)

      this.pendingPermissions.set(event.requestId, {
        resolve: (d) => {
          cleanup()
          resolve(d)
        },
        timer,
      })
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  private async runAcp(
    spec: AgentAdapterSpec,
    resolvedPath: string,
    req: AgentChatRequest,
    prompt: string,
    runId: string,
    emit: (event: AgentStreamEvent) => void,
    signal: AbortSignal,
  ): Promise<{ runId: string; sessionId?: string; text: string; ok: boolean; error?: string }> {
    const startedAt = Date.now()
    const cwd = req.cwd || spec.cwd || process.cwd()
    const mode = resolveAgentPermissionMode(req)
    const allowLocal = mode !== 'browser-only'
    const policy = allowLocal ? 'full' : 'browser-only'
    const poolKey = req.sessionId ? `${spec.id}:${req.sessionId}:${policy}` : null
    let pooled = poolKey ? this.acpPool.get(poolKey) : undefined
    let model: string | undefined

    if (!pooled || !pooled.client.isAlive) {
      if (pooled) {
        this.acpPool.delete(pooled.key)
        await pooled.client.close().catch(() => {})
      }
      const env = await this.buildBaseEnv(spec, req, resolvedPath)
      signal.throwIfAborted()
      const client = new AcpAgentClient(resolvedPath, spec.args ?? [], { cwd, env })
      const onStartupAbort = () => { void client.close().catch(() => {}) }
      signal.addEventListener('abort', onStartupAbort, { once: true })
      let created: { sessionId: string; model?: string }
      try {
        await client.start()
        signal.throwIfAborted()
        const mcpServers = this.buildAcpMcpServers(client, spec, req)
        if (req.sessionId && client.getCapabilities()?.loadSession) {
          try {
            created = await client.loadSession(req.sessionId, cwd, mcpServers)
          } catch {
            signal.throwIfAborted()
            created = await client.newSession(cwd, mcpServers)
          }
        } else {
          created = await client.newSession(cwd, mcpServers)
        }
        signal.throwIfAborted()
      } catch (err) {
        await client.close().catch(() => {})
        throw err
      } finally {
        signal.removeEventListener('abort', onStartupAbort)
      }
      model = created.model
      const key = `${spec.id}:${created.sessionId}:${policy}`
      pooled = {
        key,
        agentId: spec.id,
        sessionId: created.sessionId,
        client,
        lastUsedAt: Date.now(),
      }
      this.acpPool.set(key, pooled)
    }

    pooled.lastUsedAt = Date.now()
    emit({
      type: 'session',
      runId,
      agentId: spec.id,
      sessionId: pooled.sessionId,
      model,
      protocol: 'acp',
    })

    const onAbort = () => {
      pooled?.client.cancel(pooled.sessionId)
    }
    signal.addEventListener('abort', onAbort, { once: true })

    try {
      signal.throwIfAborted()
      const result = await pooled.client.prompt(
        pooled.sessionId,
        prompt,
        {
          runId,
          autoApprovePermissions: mode === 'auto',
          emit,
          requestPermission: (permEvent) => this.awaitPermissionDecision(permEvent, emit, signal),
        },
        signal,
        spec.timeoutMs ?? 180_000,
      )
      signal.throwIfAborted()
      pooled.lastUsedAt = Date.now()
      emit({
        type: 'done',
        runId,
        sessionId: pooled.sessionId,
        text: result.text,
        stopReason: result.stopReason,
        durationMs: Date.now() - startedAt,
      })
      return { runId, sessionId: pooled.sessionId, text: result.text, ok: true }
    } catch (err) {
      const msg = signal.aborted ? 'Cancelled by user' : err instanceof Error ? err.message : String(err)
      // If aborted or process broke, evict dead/stuck session cleanly
      if (signal.aborted || !pooled.client.isAlive) {
        this.acpPool.delete(pooled.key)
        await pooled.client.close().catch(() => {})
      }
      emit({ type: 'error', runId, message: msg })
      return { runId, sessionId: pooled.sessionId, text: '', ok: false, error: msg }
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  private async runJsonl(
    spec: AgentAdapterSpec,
    resolvedPath: string,
    req: AgentChatRequest,
    prompt: string,
    runId: string,
    emit: (event: AgentStreamEvent) => void,
    signal: AbortSignal,
  ): Promise<{ runId: string; sessionId?: string; text: string; ok: boolean; error?: string }> {
    const startedAt = Date.now()
    const mode = resolveAgentPermissionMode(req)
    const allowLocal = mode !== 'browser-only'
    const info = this.getDaemonInfo(allowLocal)
    const cwd = req.cwd || spec.cwd || process.cwd()
    let tempMcpPath: string | null = null

    try {
      if (spec.mcpInjection === 'claude-mcp-config') {
        const taskTabGroup = this.resolveTaskTabGroup(req)
        tempMcpPath = path.join(os.tmpdir(), `browserpilot-mcp-${runId}.json`)
        const mcpConfig = {
          mcpServers: {
            browserpilot: {
              type: 'http',
              url: info.mcpHttpUrl,
              headers: {
                Authorization: `Bearer ${info.daemonToken}`,
                ...(taskTabGroup ? { 'X-BrowserPilot-Tab-Group': encodeURIComponent(taskTabGroup) } : {}),
              },
            },
          },
        }
        await fs.writeFile(tempMcpPath, JSON.stringify(mcpConfig, null, 2), { mode: 0o600 })
      }

      let args = buildJsonlSpawnArgs({
        spec,
        req,
        prompt,
        cwd,
        daemonInfo: info,
        tempMcpPath,
      })

      const parser = new JsonlAgentStreamParser({
        format: spec.jsonlFormat ?? 'generic',
        runId,
        agentId: spec.id,
      })

      const env = await this.buildBaseEnv(spec, req, resolvedPath)
      signal.throwIfAborted()
      if (spec.mcpInjection === 'codex-config' && !allowLocal) {
        args = await restrictCodexMcpServers({ command: resolvedPath, args, cwd, env, signal })
      }
      signal.throwIfAborted()
      const proc = spawn(resolvedPath, args, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })

      let buf = ''
      let stderrTail = ''
      let timedOut = false
      const timeoutMs = spec.timeoutMs ?? 180_000
      const timeoutTimer = setTimeout(() => {
        timedOut = true
        void terminateProcessCleanly(proc)
      }, timeoutMs)

      const onAbort = () => {
        void terminateProcessCleanly(proc)
      }
      signal.addEventListener('abort', onAbort, { once: true })

      proc.stdout?.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8')
        let idx: number
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx)
          buf = buf.slice(idx + 1)
          for (const ev of parser.feedLine(line)) emit(ev)
        }
      })

      proc.stderr?.on('data', (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000)
      })

      const exitCode = await new Promise<number | null>((resolve, reject) => {
        proc.once('error', reject)
        proc.once('close', (code) => resolve(code))
      })

      clearTimeout(timeoutTimer)
      signal.removeEventListener('abort', onAbort)

      if (buf.trim()) {
        for (const ev of parser.feedLine(buf)) emit(ev)
      }

      const finalText = parser.getAccumulatedText()
      const sessionId = parser.getSessionId()

      if (signal.aborted) {
        if (!parser.hasFinished()) emit({ type: 'error', runId, message: 'Cancelled by user' })
        return { runId, sessionId, text: finalText, ok: false, error: 'Cancelled by user' }
      }
      if (timedOut) {
        if (!parser.hasFinished()) {
          emit({ type: 'error', runId, message: `Agent "${spec.name}" timed out after ${timeoutMs}ms` })
        }
        return { runId, sessionId, text: finalText, ok: false, error: 'Timed out' }
      }
      if (exitCode !== 0 && !parser.hasFinished()) {
        const msg = stderrTail.trim() || `Agent "${spec.name}" exited with code ${exitCode}`
        emit({ type: 'error', runId, message: msg })
        return { runId, sessionId, text: finalText, ok: false, error: msg }
      }
      if (!parser.hasFinished()) {
        emit({
          type: 'done',
          runId,
          sessionId,
          text: finalText,
          durationMs: Date.now() - startedAt,
        })
      }
      return { runId, sessionId, text: finalText, ok: true }
    } finally {
      if (tempMcpPath) {
        await fs.unlink(tempMcpPath).catch(() => {})
      }
    }
  }

  private async runStdio(
    spec: AgentAdapterSpec,
    resolvedPath: string,
    req: AgentChatRequest,
    prompt: string,
    runId: string,
    emit: (event: AgentStreamEvent) => void,
    signal: AbortSignal,
  ): Promise<{ runId: string; sessionId?: string; text: string; ok: boolean; error?: string }> {
    const startedAt = Date.now()
    const mode = resolveAgentPermissionMode(req)
    const allowLocal = mode !== 'browser-only'
    const info = this.getDaemonInfo(allowLocal)
    const cwd = req.cwd || spec.cwd || process.cwd()
    const sessionId = req.sessionId || `stdio_${crypto.randomBytes(4).toString('hex')}`

    emit({
      type: 'session',
      runId,
      agentId: spec.id,
      sessionId,
      protocol: 'stdio',
    })

    const templateVars: Record<string, string | undefined> = {
      prompt,
      sessionId,
      cwd,
      mcpUrl: info.mcpHttpUrl,
      daemonUrl: info.daemonHttpUrl,
      daemonToken: info.daemonToken,
      tabId: req.activeTab?.tabId !== undefined ? String(req.activeTab.tabId) : undefined,
    }
    const args = interpolateTemplateArgs(spec.args ?? [], templateVars)
    if (req.sessionId && spec.resumeArgs?.length) {
      args.push(...interpolateTemplateArgs(spec.resumeArgs, templateVars))
    }

    const env = await this.buildBaseEnv(spec, req, resolvedPath)
    signal.throwIfAborted()
    const proc = spawn(resolvedPath, args, {
      cwd,
      env,
      stdio: [spec.stdinPrompt ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })

    if (spec.stdinPrompt && proc.stdin) {
      proc.stdin.write(prompt)
      proc.stdin.end()
    }

    let text = ''
    let stderrTail = ''
    let timedOut = false
    const timeoutMs = spec.timeoutMs ?? 180_000
    const timeoutTimer = setTimeout(() => {
      timedOut = true
      void terminateProcessCleanly(proc)
    }, timeoutMs)

    const onAbort = () => {
      void terminateProcessCleanly(proc)
    }
    signal.addEventListener('abort', onAbort, { once: true })

    proc.stdout?.on('data', (chunk: Buffer) => {
      const piece = chunk.toString('utf8')
      if (piece) {
        text += piece
        emit({ type: 'delta', runId, text: piece })
      }
    })

    proc.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2000)
    })

    const exitCode = await new Promise<number | null>((resolve, reject) => {
      proc.once('error', reject)
      proc.once('close', (code) => resolve(code))
    })

    clearTimeout(timeoutTimer)
    signal.removeEventListener('abort', onAbort)

    if (signal.aborted) {
      emit({ type: 'error', runId, message: 'Cancelled by user' })
      return { runId, sessionId, text, ok: false, error: 'Cancelled by user' }
    }
    if (timedOut) {
      emit({ type: 'error', runId, message: `Agent "${spec.name}" timed out after ${timeoutMs}ms` })
      return { runId, sessionId, text, ok: false, error: 'Timed out' }
    }
    if (exitCode !== 0) {
      const msg = stderrTail.trim() || `Agent "${spec.name}" exited with code ${exitCode}`
      emit({ type: 'error', runId, message: msg })
      return { runId, sessionId, text, ok: false, error: msg }
    }

    emit({
      type: 'done',
      runId,
      sessionId,
      text,
      durationMs: Date.now() - startedAt,
    })
    return { runId, sessionId, text, ok: true }
  }

  private async sweepIdleAcpSessions(): Promise<void> {
    const now = Date.now()
    for (const [key, entry] of this.acpPool.entries()) {
      if (!entry.client.isAlive || now - entry.lastUsedAt > ACP_SESSION_TTL_MS) {
        this.acpPool.delete(key)
        await entry.client.close().catch(() => {})
      }
    }
  }

  async dispose(): Promise<void> {
    clearInterval(this.sweepTimer)
    for (const active of this.activeRuns.values()) {
      active.cancel()
    }
    this.activeRuns.clear()

    for (const [requestId, slot] of this.pendingPermissions.entries()) {
      clearTimeout(slot.timer)
      this.pendingPermissions.delete(requestId)
      slot.resolve({ requestId, allow: false })
    }

    const closing = Array.from(this.acpPool.values()).map((entry) => entry.client.close().catch(() => {}))
    this.acpPool.clear()
    await Promise.all(closing)
  }
}
