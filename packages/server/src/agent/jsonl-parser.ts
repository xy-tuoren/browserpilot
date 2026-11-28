import type { AgentJsonlFormat, AgentStreamEvent } from '@browserpilot/protocol'

function truncatePreview(value: unknown, maxLen = 600): string {
  const text =
    typeof value === 'string'
      ? value
      : value === undefined || value === null
        ? ''
        : JSON.stringify(value)
  return text.length > maxLen ? `${text.slice(0, maxLen)}…` : text
}

/**
 * Stateful parser normalizing structured JSONL / NDJSON streams from Claude Code,
 * Codex CLI, Gemini CLI, Antigravity CLI, or custom JSONL scripts into BrowserPilot's
 * unified `AgentStreamEvent` stream.
 */
export class JsonlAgentStreamParser {
  private readonly format: AgentJsonlFormat
  private readonly runId: string
  private readonly agentId: string
  private streamedDeltaText = ''
  private hasEmittedSession = false
  private hasEmittedDone = false
  private sessionId: string | undefined
  private toolStarts = new Map<string, { name: string; startedAt: number }>()

  constructor(options: { format: AgentJsonlFormat; runId: string; agentId: string }) {
    this.format = options.format
    this.runId = options.runId
    this.agentId = options.agentId
  }

  getSessionId(): string | undefined {
    return this.sessionId
  }

  getAccumulatedText(): string {
    return this.streamedDeltaText
  }

  hasFinished(): boolean {
    return this.hasEmittedDone
  }

  feedLine(rawLine: string): AgentStreamEvent[] {
    const line = rawLine.trim()
    if (!line) return []

    let msg: Record<string, unknown>
    try {
      const parsed = JSON.parse(line) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return this.format === 'generic' ? [this.emitDelta(`${line}\n`)] : []
      }
      msg = parsed as Record<string, unknown>
    } catch {
      return this.format === 'generic' ? [this.emitDelta(`${line}\n`)] : []
    }

    switch (this.format) {
      case 'claude':
        return this.parseClaude(msg)
      case 'codex':
        return this.parseCodex(msg)
      case 'gemini':
      case 'agy':
        return this.parseGeminiOrAgy(msg)
      case 'generic':
      default:
        return this.parseGeneric(msg)
    }
  }

  private emitSession(sessionId: string, model?: string): AgentStreamEvent {
    this.sessionId = sessionId
    this.hasEmittedSession = true
    return {
      type: 'session',
      runId: this.runId,
      agentId: this.agentId,
      sessionId,
      model,
      protocol: 'jsonl',
    }
  }

  private emitDelta(text: string): AgentStreamEvent {
    this.streamedDeltaText += text
    return { type: 'delta', runId: this.runId, text }
  }

  private parseClaude(msg: Record<string, unknown>): AgentStreamEvent[] {
    const out: AgentStreamEvent[] = []
    const type = String(msg.type ?? '')

    if (typeof msg.session_id === 'string' && !this.hasEmittedSession) {
      out.push(this.emitSession(msg.session_id, typeof msg.model === 'string' ? msg.model : undefined))
    }

    // Real-time partial deltas when --include-partial-messages is enabled
    if (type === 'stream_event' && msg.event && typeof msg.event === 'object') {
      const ev = msg.event as Record<string, unknown>
      if (ev.type === 'content_block_delta' && ev.delta && typeof ev.delta === 'object') {
        const delta = ev.delta as Record<string, unknown>
        if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
          out.push(this.emitDelta(delta.text))
        } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking) {
          out.push({ type: 'thinking', runId: this.runId, text: delta.thinking })
        }
      }
      return out
    }

    if (type === 'assistant' && msg.message && typeof msg.message === 'object') {
      const message = msg.message as { content?: Array<Record<string, unknown>> }
      const blocks = Array.isArray(message.content) ? message.content : []
      for (const block of blocks) {
        if (block.type === 'tool_use') {
          const callId = String(block.id ?? `call_${Date.now()}`)
          const name = String(block.name ?? 'tool')
          this.toolStarts.set(callId, { name, startedAt: Date.now() })
          out.push({
            type: 'tool_call',
            runId: this.runId,
            callId,
            name,
            input: block.input,
          })
        } else if (block.type === 'text' && typeof block.text === 'string' && block.text) {
          // Only emit text if it wasn't already streamed via content_block_delta
          if (!this.streamedDeltaText.endsWith(block.text)) {
            const missing =
              block.text.startsWith(this.streamedDeltaText) && this.streamedDeltaText.length > 0
                ? block.text.slice(this.streamedDeltaText.length)
                : block.text
            if (missing) out.push(this.emitDelta(missing))
          }
        }
      }
      return out
    }

    if (type === 'user' && msg.message && typeof msg.message === 'object') {
      const message = msg.message as { content?: Array<Record<string, unknown>> }
      const blocks = Array.isArray(message.content) ? message.content : []
      for (const block of blocks) {
        if (block.type === 'tool_result') {
          const callId = String(block.tool_use_id ?? '')
          const started = this.toolStarts.get(callId)
          this.toolStarts.delete(callId)
          out.push({
            type: 'tool_result',
            runId: this.runId,
            callId,
            name: started?.name,
            output: truncatePreview(block.content),
            isError: Boolean(block.is_error),
            durationMs: started ? Date.now() - started.startedAt : undefined,
          })
        }
      }
      return out
    }

    if (type === 'result') {
      const resultText = typeof msg.result === 'string' ? msg.result : undefined
      if (resultText && !this.streamedDeltaText) {
        out.push(this.emitDelta(resultText))
      }
      this.hasEmittedDone = true
      if (msg.is_error) {
        out.push({
          type: 'error',
          runId: this.runId,
          message: resultText || 'Claude Code execution failed',
        })
      } else {
        out.push({
          type: 'done',
          runId: this.runId,
          sessionId: this.sessionId,
          text: this.streamedDeltaText || resultText,
          stopReason: typeof msg.stop_reason === 'string' ? msg.stop_reason : undefined,
          durationMs: typeof msg.duration_ms === 'number' ? msg.duration_ms : undefined,
          costUsd: typeof msg.total_cost_usd === 'number' ? msg.total_cost_usd : undefined,
        })
      }
    }

    return out
  }

  private parseCodex(msg: Record<string, unknown>): AgentStreamEvent[] {
    const out: AgentStreamEvent[] = []
    const type = String(msg.type ?? '')

    if (type === 'thread.started' && typeof msg.thread_id === 'string') {
      out.push(this.emitSession(msg.thread_id))
      return out
    }

    if ((type === 'item.started' || type === 'item.completed') && msg.item && typeof msg.item === 'object') {
      const item = msg.item as Record<string, unknown>
      const itemType = String(item.type ?? '')
      const id = String(item.id ?? `item_${Date.now()}`)

      if (itemType === 'agent_message' && type === 'item.completed' && typeof item.text === 'string') {
        out.push(this.emitDelta(item.text))
      } else if (itemType === 'reasoning' && typeof item.text === 'string' && item.text) {
        out.push({ type: 'thinking', runId: this.runId, text: item.text })
      } else if (itemType === 'mcp_tool_call' || itemType === 'command_execution') {
        const name = String(item.tool ?? item.name ?? item.command ?? itemType)
        if (type === 'item.started') {
          this.toolStarts.set(id, { name, startedAt: Date.now() })
          out.push({
            type: 'tool_call',
            runId: this.runId,
            callId: id,
            name,
            input: item.arguments ?? item.command,
          })
        } else {
          const started = this.toolStarts.get(id)
          this.toolStarts.delete(id)
          out.push({
            type: 'tool_result',
            runId: this.runId,
            callId: id,
            name: started?.name ?? name,
            output: truncatePreview(item.result ?? item.aggregated_output ?? item.error),
            isError: item.status === 'failed' || Boolean(item.error),
            durationMs: started ? Date.now() - started.startedAt : undefined,
          })
        }
      }
      return out
    }

    if (type === 'turn.completed') {
      this.hasEmittedDone = true
      out.push({
        type: 'done',
        runId: this.runId,
        sessionId: this.sessionId,
        text: this.streamedDeltaText,
      })
    } else if (type === 'turn.failed' || type === 'error') {
      this.hasEmittedDone = true
      const errObj = msg.error as { message?: string } | string | undefined
      const message =
        typeof errObj === 'string'
          ? errObj
          : errObj?.message || (typeof msg.message === 'string' ? msg.message : 'Codex execution failed')
      out.push({ type: 'error', runId: this.runId, message })
    }

    return out
  }

  private parseGeminiOrAgy(msg: Record<string, unknown>): AgentStreamEvent[] {
    const out: AgentStreamEvent[] = []
    const type = String(msg.type ?? '')
    const sid =
      typeof msg.session_id === 'string'
        ? msg.session_id
        : typeof msg.conversation_id === 'string'
          ? msg.conversation_id
          : undefined

    if (sid && !this.hasEmittedSession) {
      out.push(this.emitSession(sid, typeof msg.model === 'string' ? msg.model : undefined))
    }

    if (type === 'message' && msg.role === 'assistant' && typeof msg.content === 'string' && msg.content) {
      out.push(this.emitDelta(msg.content))
    } else if (type === 'delta' && typeof msg.text === 'string' && msg.text) {
      out.push(this.emitDelta(msg.text))
    } else if (type === 'tool_use') {
      const callId = String(msg.tool_id ?? msg.id ?? `call_${Date.now()}`)
      const name = String(msg.tool_name ?? msg.name ?? 'tool')
      this.toolStarts.set(callId, { name, startedAt: Date.now() })
      out.push({
        type: 'tool_call',
        runId: this.runId,
        callId,
        name,
        input: msg.parameters ?? msg.input,
      })
    } else if (type === 'tool_result') {
      const callId = String(msg.tool_id ?? msg.tool_use_id ?? msg.id ?? '')
      const started = this.toolStarts.get(callId)
      this.toolStarts.delete(callId)
      out.push({
        type: 'tool_result',
        runId: this.runId,
        callId,
        name: started?.name,
        output: truncatePreview(msg.output ?? msg.content ?? msg.result),
        isError: msg.status === 'error' || Boolean(msg.is_error),
        durationMs: started ? Date.now() - started.startedAt : undefined,
      })
    } else if (type === 'result') {
      const finalText = typeof msg.result === 'string' ? msg.result : typeof msg.response === 'string' ? msg.response : undefined
      if (finalText && !this.streamedDeltaText) {
        out.push(this.emitDelta(finalText))
      }
      this.hasEmittedDone = true
      if (msg.status === 'error' || msg.is_error) {
        out.push({
          type: 'error',
          runId: this.runId,
          message: String(msg.error ?? finalText ?? 'Agent execution failed'),
        })
      } else {
        out.push({
          type: 'done',
          runId: this.runId,
          sessionId: this.sessionId,
          text: this.streamedDeltaText || finalText,
        })
      }
    } else if (type === 'assistant' || type === 'user') {
      // Fallback to Claude-compatible schema if agy emits Claude-shaped stream-json
      return [...out, ...this.parseClaude(msg)]
    }

    return out
  }

  private parseGeneric(msg: Record<string, unknown>): AgentStreamEvent[] {
    const out: AgentStreamEvent[] = []
    const type = String(msg.type ?? '')

    if (type === 'session' && typeof msg.sessionId === 'string') {
      out.push(this.emitSession(msg.sessionId, typeof msg.model === 'string' ? msg.model : undefined))
    } else if ((type === 'delta' || type === 'text') && typeof msg.text === 'string') {
      out.push(this.emitDelta(msg.text))
    } else if (type === 'thinking' && typeof msg.text === 'string') {
      out.push({ type: 'thinking', runId: this.runId, text: msg.text })
    } else if (type === 'tool_call') {
      const callId = String(msg.callId ?? msg.id ?? `call_${Date.now()}`)
      const name = String(msg.name ?? 'tool')
      this.toolStarts.set(callId, { name, startedAt: Date.now() })
      out.push({ type: 'tool_call', runId: this.runId, callId, name, input: msg.input })
    } else if (type === 'tool_result') {
      const callId = String(msg.callId ?? msg.id ?? '')
      const started = this.toolStarts.get(callId)
      this.toolStarts.delete(callId)
      out.push({
        type: 'tool_result',
        runId: this.runId,
        callId,
        name: started?.name ?? (typeof msg.name === 'string' ? msg.name : undefined),
        output: truncatePreview(msg.output ?? msg.result),
        isError: Boolean(msg.isError),
        durationMs: started ? Date.now() - started.startedAt : undefined,
      })
    } else if (type === 'done') {
      this.hasEmittedDone = true
      out.push({
        type: 'done',
        runId: this.runId,
        sessionId: typeof msg.sessionId === 'string' ? msg.sessionId : this.sessionId,
        text: typeof msg.text === 'string' ? msg.text : this.streamedDeltaText,
      })
    } else if (type === 'error') {
      this.hasEmittedDone = true
      out.push({
        type: 'error',
        runId: this.runId,
        message: String(msg.message ?? msg.error ?? 'Custom agent error'),
      })
    }

    return out
  }
}
