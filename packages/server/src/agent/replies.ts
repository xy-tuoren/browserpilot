import { createHash, randomBytes } from 'node:crypto'
import {
  PendingAgentQuestion, resolveAgentPermissionMode,
  type AgentChatRequest, type AgentStreamEvent,
} from '@browserpilot/protocol'
import { HttpRequestError } from '../http-utils.js'
import type { ToolRuntimeContext } from '../tools.js'
import type { AgentRunner } from './runner.js'

type Reply = NonNullable<Extract<AgentStreamEvent, { type: 'done' }>['reply']>
type Destination = Reply & Pick<AgentChatRequest, 'tabGroup' | 'replyPageDigest' | 'permissionMode'> & {
  sessionId: string
  agentId: string
}

export const pageDigest = (url: string) => createHash('sha256').update(url).digest('hex')

/** Short-lived CLI reply addresses. The registry never stores prompts, answers,
 * question labels, raw URLs, or authorization to run a tool. */
export class AgentReplies {
  private entries = new Map<string, Destination>()

  clear() { this.entries.clear() }

  private prune() {
    for (const [id, item] of this.entries) {
      if (item.expiresAt <= Date.now()) this.entries.delete(id)
    }
  }

  take(id: unknown, body: Record<string, unknown>): Record<string, unknown> {
    this.prune()
    const target = typeof id === 'string' && this.entries.get(id)
    if (!target) throw new HttpRequestError(409, 'This question expired or was already answered.')
    if (resolveAgentPermissionMode(body) !== target.permissionMode) {
      throw new HttpRequestError(409, 'Use the original permission mode to answer this question.')
    }
    if (typeof body.prompt !== 'string' || !body.prompt.trim() || body.inspectPageDigest !== undefined ||
        body.clientId !== undefined || body.activeTab !== undefined || body.agentId !== undefined ||
        body.sessionId !== undefined || body.tabGroup !== undefined || body.replyPageDigest !== undefined) {
      throw new HttpRequestError(400, 'Supply the answer and reply ID without overriding its agent, session or browser.')
    }
    // Claim before any await. Concurrent retries cannot start a second turn.
    this.entries.delete(target.replyId)
    return {
      prompt: body.prompt, replyId: id, requestReply: true,
      sessionId: target.sessionId, agentId: target.agentId, permissionMode: target.permissionMode,
      clientId: target.clientId, tabGroup: target.tabGroup, replyPageDigest: target.replyPageDigest,
      activeTab: target.tabId !== undefined ? { tabId: target.tabId } : undefined,
    }
  }

  async run(
    request: AgentChatRequest, runner: AgentRunner, ctx: ToolRuntimeContext,
    emit: (event: AgentStreamEvent) => void, signal: AbortSignal,
  ) {
    const question = new PendingAgentQuestion()
    let agentId = request.agentId
    let done: Extract<AgentStreamEvent, { type: 'done' }> | undefined
    let sessionId: string | undefined
    const invalidate = () => {
      for (const [id, entry] of this.entries) {
        if (entry.agentId === agentId && entry.sessionId === sessionId &&
            entry.clientId === request.clientId && entry.tabId === request.activeTab?.tabId) {
          this.entries.delete(id)
        }
      }
    }
    const result = await runner.runChat(request, event => {
      if (event.type === 'session') {
        agentId = event.agentId
        sessionId = event.sessionId
        invalidate()
      }
      question.update(event)
      if (event.type === 'done' && question.read()) done = event
      else emit(event)
    }, signal)
    if (!done || signal.aborted) return
    sessionId = done.sessionId ?? sessionId
    if (!agentId || !sessionId || !result.ok || result.resumable === false) return emit(done)
    const { clientId } = request
    const tabId = request.activeTab?.tabId
    let replyPageDigest: string | undefined
    if (clientId) {
      // Reading the list does not reattach a tab released by the user.
      try {
        const tabs = await ctx.getManager(clientId).listTabs()
        const tab = tabs.find(item => item.tabId === tabId)
        if (!tab?.url) return emit(done)
        replyPageDigest = pageDigest(tab.url)
      } catch {
        return emit(done)
      }
    }
    if (signal.aborted) return
    invalidate()
    this.prune()
    if (this.entries.size >= 64) this.entries.delete(this.entries.keys().next().value!)
    const reply: Reply = {
      replyId: randomBytes(12).toString('hex'), expiresAt: Date.now() + 15 * 60_000,
      clientId, tabId,
    }
    this.entries.set(reply.replyId, {
      ...reply, agentId, sessionId, replyPageDigest, permissionMode: resolveAgentPermissionMode(request),
      tabGroup: request.tabGroup,
    })
    emit({ ...done, reply })
  }
}
