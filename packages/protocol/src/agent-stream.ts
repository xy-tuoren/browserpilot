import type { AgentStreamEvent } from './agent.js'
import {
  canPreviewAssertionText,
  isShortcutAction,
  type AssertionDiagnostic,
  type ShortcutAction,
  type ShortcutStreamEvent,
} from './workflow.js'

interface EventStreamReader {
  read(): Promise<{ done: boolean; value?: Uint8Array }>
  releaseLock(): void
  cancel(): Promise<void>
}

/** A partial response can follow a completed browser action. Never retry or count EOF as success. */
export async function readAgentEventStream(
  reader: EventStreamReader,
  onEvent: (event: AgentStreamEvent) => void,
  incompleteMessage = 'Agent outcome unknown. The response was incomplete. Check the page before retrying.',
): Promise<void> {
  await readStream<AgentStreamEvent>(reader, (event) => {
    onEvent(event)
    return event.type === 'done' || event.type === 'error'
  }, incompleteMessage)
}

function readDiagnostic(info: AssertionDiagnostic | undefined, action?: ShortcutAction): AssertionDiagnostic | undefined {
  if (!info || !['text', 'value', 'visible'].includes(info.kind) || action !== 'assert_' + info.kind) return
  const { kind, problem } = info
  if (problem === 'not-visible' || problem === 'unreadable') return { kind, problem }
  if (problem !== 'mismatch') return
  if (info.kind === 'value') return { kind: 'value', problem }
  if (info.kind !== 'text') return
  const { expected, actual } = info
  return canPreviewAssertionText(expected) && canPreviewAssertionText(actual)
    ? { kind: 'text', problem, expected, actual }
    : { kind: 'text', problem }
}

export async function readShortcutEventStream(
  reader: EventStreamReader,
  onEvent: (event: Exclude<ShortcutStreamEvent, { type: 'finish' }>) => void,
  incompleteMessage: string,
): Promise<Extract<ShortcutStreamEvent, { type: 'finish' }>> {
  let result: Extract<ShortcutStreamEvent, { type: 'finish' }> | undefined
  let runId: string | undefined
  let actions: ShortcutAction[] = []
  let completed = 0
  await readStream<ShortcutStreamEvent>(reader, (event) => {
    if (result || !event.runId || (runId && runId !== event.runId)) throw new Error(incompleteMessage)
    if (event.type === 'start') {
      if (runId || !Array.isArray(event.actions) || !event.actions.length || !event.actions.every(isShortcutAction)) {
        throw new Error(incompleteMessage)
      }
      runId = event.runId
      actions = event.actions
      onEvent(event)
      return false
    }
    const total = actions.length
    if (!Number.isInteger(event.completed) || event.completed < completed || event.completed > total) {
      throw new Error(incompleteMessage)
    }
    if (event.type === 'finish') {
      // A preflight error can arrive before the first step. Success cannot.
      if (!['done', 'stopped', 'failed', 'unknown'].includes(event.status) ||
          (event.status === 'done' && (!runId || event.completed !== total)) ||
          (event.output !== undefined && typeof event.output !== 'string')) throw new Error(incompleteMessage)
      const diagnostic = event.status === 'failed' && event.reason === 'assertion'
        ? readDiagnostic(event.diagnostic, actions[event.completed]) : undefined
      result = { ...event, diagnostic }
      return true
    }
    if (!runId || event.type !== 'progress' || event.completed >= total ||
        !['running', 'pausing', 'paused', 'stopping'].includes(event.status)) throw new Error(incompleteMessage)
    completed = event.completed
    onEvent(event)
    return false
  }, incompleteMessage)
  if (!result) throw new Error(incompleteMessage)
  return result
}

async function readStream<T extends { type: string; runId: string }>(
  reader: EventStreamReader,
  handle: (event: T) => boolean,
  incompleteMessage: string,
): Promise<void> {
  const decoder = new TextDecoder()
  let buffer = ''
  let terminal = false
  try {
    while (true) {
      const { done, value } = await reader.read().catch((cause: unknown) => {
        if (cause instanceof Error && cause.name === 'AbortError') throw cause
        throw new Error(incompleteMessage, { cause })
      })
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const frames = buffer.split(/\r?\n\r?\n/)
      buffer = frames.pop() ?? ''
      for (const frame of frames) {
        const lines = frame.split(/\r?\n/).filter((line) => line.startsWith('data:'))
        if (!lines.length) continue
        let event: T
        try {
          event = JSON.parse(lines.map((line) => line.slice(5).trimStart()).join('\n')) as T
        } catch (cause) {
          throw new Error(incompleteMessage, { cause })
        }
        if (!event || typeof event.type !== 'string' || typeof event.runId !== 'string') throw new Error(incompleteMessage)
        if (handle(event)) terminal = true
      }
    }
    if (!terminal) throw new Error(incompleteMessage)
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  } finally {
    reader.releaseLock()
  }
}
