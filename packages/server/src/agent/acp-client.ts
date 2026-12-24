import { spawn, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import {
  BROWSERPILOT_VERSION,
  type AgentPermissionDecision,
  type AgentPermissionOption,
  type AgentStreamEvent,
} from '@browserpilot/protocol'
import { resolveCrossPlatformSpawn } from './spawn-args.js'

export interface AcpMcpServerStdio {
  name: string
  command: string
  args: string[]
  env: Array<{ name: string; value: string }>
}

export interface AcpMcpServerHttp {
  type: 'http'
  name: string
  url: string
  headers: Array<{ name: string; value: string }>
}

export type AcpMcpServerConfig = AcpMcpServerStdio | AcpMcpServerHttp

export interface AcpInitializeResult {
  protocolVersion?: number
  agentCapabilities?: {
    loadSession?: boolean
    mcpCapabilities?: { http?: boolean; sse?: boolean }
    [key: string]: unknown
  }
  agentInfo?: { name?: string; version?: string }
}

interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer?: ReturnType<typeof setTimeout>
}

interface ActiveTurnHandler {
  runId: string
  autoApprovePermissions: boolean
  emit: (event: AgentStreamEvent) => void
  requestPermission: (
    event: Extract<AgentStreamEvent, { type: 'permission' }>,
  ) => Promise<AgentPermissionDecision>
  textBuffer: string
  toolStarts: Map<string, { name: string; startedAt: number; input?: unknown }>
}

const QUESTION_TOOL_NAME_RE = /\b(?:ask_question|ask_user_question|askuserquestion)\b/i

function isQuestionPayload(name: string, input: unknown): boolean {
  if (QUESTION_TOOL_NAME_RE.test(name)) return true
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false
  const questions = (input as { questions?: unknown }).questions
  return Array.isArray(questions) && questions.length > 0
}

function extractTextFromUpdateContent(content: unknown): string {
  if (!content) return ''
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content.map(extractTextFromUpdateContent).filter(Boolean).join('\n')
  }
  if (typeof content === 'object') {
    const obj = content as Record<string, unknown>
    if (typeof obj.text === 'string') return obj.text
    if (obj.content) return extractTextFromUpdateContent(obj.content)
  }
  return ''
}

/**
 * Standard Agent Client Protocol (ACP v1) JSON-RPC 2.0 client over stdio.
 * Connects BrowserPilot Daemon to any ACP-compliant CLI agent (Antigravity `agy acp`,
 * Gemini CLI `gemini --acp`, OpenCode `opencode acp`, Claude/Codex ACP adapters, etc.)
 * with live streaming, MCP injection, cancellation, and interactive permission callbacks.
 */
export class AcpAgentClient {
  private proc: ChildProcess | null = null
  private seq = 1
  private pending = new Map<number, PendingRpc>()
  private buffer = ''
  private stderrTail = ''
  private initialized: AcpInitializeResult | null = null
  private activeTurn: ActiveTurnHandler | null = null
  private closed = false

  constructor(
    private readonly command: string,
    private readonly args: string[],
    private readonly options: {
      cwd?: string
      env?: NodeJS.ProcessEnv
    } = {},
  ) {}

  get isAlive(): boolean {
    return !this.closed && Boolean(this.proc && this.proc.exitCode === null && !this.proc.killed)
  }

  get hasActiveTurn(): boolean {
    return this.activeTurn !== null
  }

  getCapabilities(): AcpInitializeResult['agentCapabilities'] {
    return this.initialized?.agentCapabilities
  }

  getAgentInfo(): AcpInitializeResult['agentInfo'] {
    return this.initialized?.agentInfo
  }

  async start(timeoutMs = 20_000): Promise<AcpInitializeResult> {
    if (this.initialized && this.isAlive) return this.initialized

    this.closed = false
    const launch = resolveCrossPlatformSpawn(this.command, this.args)
    const proc = spawn(launch.command, launch.args, {
      cwd: this.options.cwd || process.cwd(),
      env: { ...process.env, ...this.options.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.proc = proc

    proc.stdout?.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString('utf8')
      let idx: number
      while ((idx = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, idx).trim()
        this.buffer = this.buffer.slice(idx + 1)
        if (line) this.handleLine(line)
      }
    })

    proc.stderr?.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-2000)
    })

    proc.on('error', (err) => {
      this.rejectAllPending(new Error(`ACP process error (${this.command}): ${err.message}`))
    })

    proc.on('exit', (code, signal) => {
      const detail = this.stderrTail.trim() ? `: ${this.stderrTail.trim().slice(-300)}` : ''
      this.rejectAllPending(
        new Error(`ACP process "${this.command}" exited (code=${code ?? 'null'}, signal=${signal ?? 'none'})${detail}`),
      )
      this.proc = null
    })

    const res = (await this.request(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'browserpilot', version: BROWSERPILOT_VERSION },
      },
      timeoutMs,
    )) as AcpInitializeResult

    this.initialized = res ?? {}
    return this.initialized
  }

  async newSession(cwd: string, mcpServers: AcpMcpServerConfig[] = []): Promise<{ sessionId: string; model?: string }> {
    const attempt = async (servers: AcpMcpServerConfig[]) =>
      (await this.request('session/new', { cwd, mcpServers: servers }, 30_000)) as {
        sessionId: string
        models?: { currentModelId?: string }
      }

    let result: { sessionId: string; models?: { currentModelId?: string } }
    try {
      result = await attempt(mcpServers)
    } catch (err) {
      if (mcpServers.length > 0) {
        // Graceful fallback if an ACP server rejects non-empty mcpServers schema
        result = await attempt([])
      } else {
        throw err
      }
    }

    if (!result?.sessionId) {
      throw new Error('ACP session/new did not return a sessionId')
    }
    return {
      sessionId: result.sessionId,
      model: result.models?.currentModelId,
    }
  }

  async loadSession(
    sessionId: string,
    cwd: string,
    mcpServers: AcpMcpServerConfig[] = [],
  ): Promise<{ sessionId: string; model?: string }> {
    const attempt = async (servers: AcpMcpServerConfig[]) =>
      (await this.request('session/load', { sessionId, cwd, mcpServers: servers }, 30_000)) as
        | { sessionId?: string; models?: { currentModelId?: string } }
        | null

    let result: { sessionId?: string; models?: { currentModelId?: string } } | null
    try {
      result = await attempt(mcpServers)
    } catch (err) {
      if (mcpServers.length > 0) {
        result = await attempt([])
      } else {
        throw err
      }
    }
    return {
      sessionId: result?.sessionId || sessionId,
      model: result?.models?.currentModelId,
    }
  }

  async prompt(
    sessionId: string,
    text: string,
    turn: Omit<ActiveTurnHandler, 'textBuffer' | 'toolStarts'>,
    signal?: AbortSignal,
    timeoutMs = 180_000,
  ): Promise<{ stopReason?: string; text: string }> {
    if (this.activeTurn) {
      throw new Error('ACP session already has a prompt in flight')
    }

    const handler: ActiveTurnHandler = {
      ...turn,
      textBuffer: '',
      toolStarts: new Map(),
    }
    this.activeTurn = handler

    const onAbort = () => {
      this.notify('session/cancel', { sessionId })
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    try {
      const res = (await this.request(
        'session/prompt',
        {
          sessionId,
          prompt: [{ type: 'text', text }],
        },
        timeoutMs,
      )) as { stopReason?: string } | null
      return {
        stopReason: res?.stopReason,
        text: handler.textBuffer,
      }
    } finally {
      signal?.removeEventListener('abort', onAbort)
      if (this.activeTurn === handler) {
        this.activeTurn = null
      }
    }
  }

  cancel(sessionId: string): void {
    this.notify('session/cancel', { sessionId })
  }

  async close(): Promise<void> {
    this.closed = true
    const proc = this.proc
    this.proc = null
    this.rejectAllPending(new Error('ACP client closed'))
    if (!proc || proc.exitCode !== null) return
    try {
      proc.stdin?.end()
    } catch {}
    try {
      proc.kill('SIGTERM')
    } catch {}
    await new Promise<void>((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          if (proc.exitCode === null) proc.kill('SIGKILL')
        } catch {}
        try {
          proc.stdout?.destroy()
          proc.stderr?.destroy()
          proc.stdin?.destroy()
        } catch {}
        resolve()
      }, 1500)
      killTimer.unref?.()
      proc.once('exit', () => {
        clearTimeout(killTimer)
        try {
          proc.stdout?.destroy()
          proc.stderr?.destroy()
          proc.stdin?.destroy()
        } catch {}
        resolve()
      })
    })
  }

  private sendRaw(payload: Record<string, unknown>): void {
    if (!this.proc?.stdin || this.proc.stdin.destroyed) {
      throw new Error('ACP process stdin is not writable')
    }
    this.proc.stdin.write(JSON.stringify(payload) + '\n')
  }

  private notify(method: string, params: Record<string, unknown>): void {
    try {
      this.sendRaw({ jsonrpc: '2.0', method, params })
    } catch {}
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
    const id = this.seq++
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`ACP request "${method}" timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
      try {
        this.sendRaw({ jsonrpc: '2.0', id, method, params })
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  private rejectAllPending(err: Error): void {
    for (const [id, slot] of this.pending.entries()) {
      if (slot.timer) clearTimeout(slot.timer)
      this.pending.delete(id)
      slot.reject(err)
    }
  }

  private handleLine(line: string): void {
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }

    // Response to our outgoing JSON-RPC request
    if (typeof msg.id === 'number' && !msg.method && this.pending.has(msg.id)) {
      const slot = this.pending.get(msg.id)!
      this.pending.delete(msg.id)
      if (slot.timer) clearTimeout(slot.timer)
      if (msg.error && typeof msg.error === 'object') {
        const err = msg.error as { message?: string; code?: number }
        slot.reject(new Error(err.message || `ACP error ${err.code ?? ''}`.trim()))
      } else {
        slot.resolve(msg.result)
      }
      return
    }

    // Incoming notification from agent (session/update)
    if (msg.method === 'session/update' && msg.params && typeof msg.params === 'object') {
      this.handleSessionUpdate(msg.params as Record<string, unknown>)
      return
    }

    // Incoming request from agent (e.g. session/request_permission)
    if (typeof msg.method === 'string' && msg.id !== undefined) {
      void this.handleServerRequest(msg.id as string | number, msg.method, (msg.params ?? {}) as Record<string, unknown>)
    }
  }

  private handleSessionUpdate(params: Record<string, unknown>): void {
    const turn = this.activeTurn
    if (!turn) return
    const update = (params.update ?? {}) as Record<string, unknown>
    const kind = String(update.sessionUpdate ?? '')

    if (kind === 'agent_message_chunk') {
      const text = extractTextFromUpdateContent(update.content)
      if (text) {
        turn.textBuffer += text
        turn.emit({ type: 'delta', runId: turn.runId, text })
      }
    } else if (kind === 'agent_thought_chunk') {
      const text = extractTextFromUpdateContent(update.content)
      if (text) {
        turn.emit({ type: 'thinking', runId: turn.runId, text })
      }
    } else if (kind === 'tool_call') {
      const callId = String(update.toolCallId ?? `acp_call_${Date.now()}`)
      const name = String(update.title ?? update.name ?? update.kind ?? 'tool')
      const input = update.rawInput ?? update.args
      turn.toolStarts.set(callId, { name, startedAt: Date.now(), input })
      turn.emit({
        type: 'tool_call',
        runId: turn.runId,
        callId,
        name,
        input,
      })
    } else if (kind === 'tool_call_update') {
      const callId = String(update.toolCallId ?? '')
      const status = String(update.status ?? '')
      const started = turn.toolStarts.get(callId)
      const name = started?.name ?? (typeof update.title === 'string' ? update.title : typeof update.name === 'string' ? update.name : undefined)
      const input = update.rawInput ?? update.args
      if (input !== undefined && callId) {
        if (started) started.input = input
        turn.emit({
          type: 'tool_call',
          runId: turn.runId,
          callId,
          name: name ?? 'tool',
          input,
        })
      }
      if (status === 'completed' || status === 'failed') {
        turn.toolStarts.delete(callId)
        const rawOut = update.rawOutput ?? extractTextFromUpdateContent(update.content)
        const preview =
          typeof rawOut === 'string'
            ? rawOut.slice(0, 600)
            : rawOut !== undefined
              ? JSON.stringify(rawOut).slice(0, 600)
              : undefined
        turn.emit({
          type: 'tool_result',
          runId: turn.runId,
          callId,
          name,
          output: preview,
          isError: status === 'failed',
          durationMs: started ? Date.now() - started.startedAt : undefined,
        })
      } else if (status === 'pending' && callId && isQuestionPayload(name ?? '', input ?? started?.input)) {
        // ACP servers like `agy acp` pause ask_question as `pending` and finish the turn so
        // the user can answer in the next prompt; mark the tool call cleanly resolved.
        turn.toolStarts.delete(callId)
        turn.emit({
          type: 'tool_result',
          runId: turn.runId,
          callId,
          name,
          output: 'Awaiting user selection',
          isError: false,
          durationMs: started ? Date.now() - started.startedAt : undefined,
        })
      }
    }
  }

  private async handleServerRequest(
    rpcId: string | number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    if (method === 'session/request_permission') {
      const turn = this.activeTurn
      const toolCall = (params.toolCall ?? {}) as { title?: string; kind?: string; rawInput?: unknown }
      const rawOptions = Array.isArray(params.options)
        ? (params.options as Array<{ optionId?: string; name?: string; kind?: string }>)
        : []

      const normalizedOptions: AgentPermissionOption[] = rawOptions
        .filter((o) => typeof o.optionId === 'string')
        .map((o) => ({
          id: o.optionId!,
          label: o.name || o.optionId!,
          kind: o.kind?.startsWith('allow') ? 'allow' : o.kind?.startsWith('reject') ? 'deny' : undefined,
        }))

      const title = toolCall.title || toolCall.kind || 'Agent Tool Permission'
      const firstAllow = normalizedOptions.find((o) => o.kind === 'allow') ?? normalizedOptions[0]
      const firstDeny = normalizedOptions.find((o) => o.kind === 'deny')

      // ACP titles are descriptive text, not authenticated tool identities. A
      // shell command mentioning "browserpilot" must not bypass permission UI.
      if (firstAllow && turn?.autoApprovePermissions) {
        this.replyRpcResult(rpcId, {
          outcome: { outcome: 'selected', optionId: firstAllow.id },
        })
        return
      }

      if (!turn) {
        this.replyRpcResult(rpcId, {
          outcome: firstDeny ? { outcome: 'selected', optionId: firstDeny.id } : { outcome: 'cancelled' },
        })
        return
      }

      const requestId = `perm_${crypto.randomBytes(6).toString('hex')}`
      try {
        const decision = await turn.requestPermission({
          type: 'permission',
          runId: turn.runId,
          requestId,
          title,
          toolName: toolCall.title || toolCall.kind,
          detail: toolCall.rawInput ? JSON.stringify(toolCall.rawInput).slice(0, 400) : undefined,
          options:
            normalizedOptions.length > 0
              ? normalizedOptions
              : [
                  { id: 'allow_once', label: 'Allow Once', kind: 'allow' },
                  { id: 'reject_once', label: 'Deny', kind: 'deny' },
                ],
        })

        const chosenId =
          decision.optionId ??
          (decision.allow ? firstAllow?.id : firstDeny?.id)

        if (chosenId) {
          this.replyRpcResult(rpcId, { outcome: { outcome: 'selected', optionId: chosenId } })
        } else {
          this.replyRpcResult(rpcId, { outcome: { outcome: 'cancelled' } })
        }
      } catch {
        this.replyRpcResult(rpcId, { outcome: { outcome: 'cancelled' } })
      }
      return
    }

    // Unsupported client method (e.g. fs/read_text_file when clientCapabilities is empty)
    this.sendRaw({
      jsonrpc: '2.0',
      id: rpcId,
      error: { code: -32601, message: `Method not supported by BrowserPilot ACP client: ${method}` },
    })
  }

  private replyRpcResult(id: string | number, result: Record<string, unknown>): void {
    try {
      this.sendRaw({ jsonrpc: '2.0', id, result })
    } catch {}
  }
}
