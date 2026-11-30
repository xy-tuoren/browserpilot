import type http from 'node:http'
import {
  resolveAgentPermissionMode,
  type AgentAdapterSpec,
  type AgentChatRequest,
  type AgentPermissionDecision,
  type AgentStreamEvent,
} from '@browserpilot/protocol'
import {
  listDetectedAgents,
  removeCustomAgentAdapter,
  saveCustomAgentAdapter,
  type AgentRunner,
} from './agent/index.js'
import { HttpRequestError } from './http-utils.js'
import { isOwnerAuthRequired, OwnerAuthError, requireDeviceOwnerIfEnabled } from './owner-auth.js'
import { toggleSchedule } from './scheduler.js'
import {
  addTrustedDomain,
  clearSiteMemories,
  deleteShortcut,
  deleteSiteMemory,
  getSiteMemory,
  listShortcuts,
  listSiteMemories,
  listTrustedDomains,
  normalizeMemoryDomain,
  removeTrustedDomain,
  saveShortcut,
  setSiteMemory,
} from './shortcuts-memory.js'
import { executeTool, type ToolRuntimeContext } from './tools.js'

export interface ExtendedRouteHelpers {
  agentRunner: AgentRunner
  createToolContext: () => ToolRuntimeContext
  endTurn?: (options?: {
    clientId?: string
    sessionId?: string
    detachTabs?: boolean
    closeOpenedTabs?: boolean
  }) => Promise<{ detachedTabIds: number[]; closedTabIds: number[] }>
  readJsonBody: (req: http.IncomingMessage) => Promise<Record<string, unknown>>
  sendJson: (res: http.ServerResponse, status: number, payload: unknown) => void
  applyCorsHeaders: (req: http.IncomingMessage, res: http.ServerResponse) => void
}

/**
 * Handles Daemon HTTP/SSE routes for:
 * - Local CLI Agent Bridge (`/api/agents`, `/api/agent/chat`, `/api/agent/cancel`, `/api/agent/permission`)
 * - Side Panel Workflow Management (`/api/shortcuts*`, `/api/memory*`, `PATCH /api/schedules`)
 */
export async function handleExtendedDaemonRoutes(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  method: string,
  url: URL,
  helpers: ExtendedRouteHelpers,
): Promise<boolean> {
  const { agentRunner, createToolContext, endTurn, readJsonBody, sendJson, applyCorsHeaders } = helpers

  // --------------------------------------------------------------------------
  // Host Stop-Hook Turn-Ended Cleanup & Owner-Verified Trust Rules
  // --------------------------------------------------------------------------

  if (method === 'POST' && url.pathname === '/api/turn-ended') {
    const body = await readJsonBody(req)
    const resPayload = endTurn
      ? await endTurn({
          clientId: typeof body.clientId === 'string' ? body.clientId : undefined,
          sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
          detachTabs: body.detachTabs !== false,
          closeOpenedTabs: Boolean(body.closeOpenedTabs),
        })
      : { detachedTabIds: [], closedTabIds: [] }
    sendJson(res, 200, { ok: true, ...resPayload })
    return true
  }

  if (method === 'GET' && url.pathname === '/api/security/trust') {
    const [trustedDomains, requireOwnerAuth] = await Promise.all([
      listTrustedDomains(),
      isOwnerAuthRequired(),
    ])
    sendJson(res, 200, {
      ok: true,
      trustedDomains,
      requireOwnerAuth,
      ownerAuthSupported: process.platform === 'darwin',
    })
    return true
  }

  if (method === 'POST' && url.pathname === '/api/security/trust') {
    const body = await readJsonBody(req)
    const rawDomain = String(body.domain ?? '').trim()
    if (!rawDomain) {
      throw new HttpRequestError(400, 'Missing required parameter "domain"')
    }
    const domain = normalizeMemoryDomain(rawDomain)
    try {
      const gate = await requireDeviceOwnerIfEnabled({
        reason: `Allow BrowserPilot to trust domain "${domain}" for high-risk actions`,
        forceRequire: Boolean(body.requireOwnerAuth),
      })
      const trustedDomains = await addTrustedDomain(domain)
      sendJson(res, 200, {
        ok: true,
        domain,
        trustedDomains,
        ownerAuthVerified: gate.required,
      })
    } catch (err) {
      if (err instanceof OwnerAuthError) {
        throw new HttpRequestError(403, err.message)
      }
      throw err
    }
    return true
  }

  if (method === 'DELETE' && url.pathname === '/api/security/trust') {
    const rawDomain = (url.searchParams.get('domain') || '').trim()
    if (!rawDomain) {
      throw new HttpRequestError(400, 'Missing required query parameter "domain"')
    }
    const domain = normalizeMemoryDomain(rawDomain)
    const forceRequire = url.searchParams.get('requireOwnerAuth') === '1' || url.searchParams.get('requireOwnerAuth') === 'true'
    try {
      const gate = await requireDeviceOwnerIfEnabled({
        reason: `Allow BrowserPilot to remove trusted domain "${domain}"`,
        forceRequire,
      })
      const trustedDomains = await removeTrustedDomain(domain)
      sendJson(res, 200, {
        ok: true,
        domain,
        trustedDomains,
        ownerAuthVerified: gate.required,
      })
    } catch (err) {
      if (err instanceof OwnerAuthError) {
        throw new HttpRequestError(403, err.message)
      }
      throw err
    }
    return true
  }

  // --------------------------------------------------------------------------
  // Unified Local CLI Agent Bridge
  // --------------------------------------------------------------------------

  if (method === 'GET' && url.pathname === '/api/agents') {
    const agents = await listDetectedAgents()
    sendJson(res, 200, { ok: true, agents, activeRuns: agentRunner.getActiveRunIds() })
    return true
  }

  if (method === 'POST' && url.pathname === '/api/agents') {
    const body = await readJsonBody(req)
    try {
      const saved = await saveCustomAgentAdapter(body as unknown as AgentAdapterSpec)
      sendJson(res, 200, { ok: true, agent: saved })
    } catch (err) {
      throw new HttpRequestError(400, err instanceof Error ? err.message : String(err))
    }
    return true
  }

  if (method === 'DELETE' && url.pathname === '/api/agents') {
    const id = url.searchParams.get('id') || ''
    const removed = await removeCustomAgentAdapter(id)
    sendJson(res, 200, { ok: true, removed })
    return true
  }

  if (method === 'POST' && url.pathname === '/api/agents/test') {
    const body = await readJsonBody(req)
    const agentId = String(body.agentId ?? body.id ?? '').trim()
    if (!agentId) {
      throw new HttpRequestError(400, 'Missing required parameter "agentId"')
    }
    const result = await agentRunner.testAgent(agentId)
    sendJson(res, 200, result)
    return true
  }

  if (method === 'POST' && url.pathname === '/api/agent/cancel') {
    const body = await readJsonBody(req)
    const runId = String(body.runId ?? '')
    const cancelled = agentRunner.cancelRun(runId)
    sendJson(res, 200, { ok: true, cancelled })
    return true
  }

  if (method === 'POST' && url.pathname === '/api/agent/permission') {
    const body = await readJsonBody(req)
    const decision: AgentPermissionDecision = {
      requestId: String(body.requestId ?? ''),
      optionId: typeof body.optionId === 'string' ? body.optionId : undefined,
      allow: typeof body.allow === 'boolean' ? body.allow : undefined,
    }
    const resolved = agentRunner.resolvePermission(decision)
    sendJson(res, 200, { ok: true, resolved })
    return true
  }

  if (method === 'POST' && url.pathname === '/api/agent/chat') {
    const body = await readJsonBody(req)
    const permissionMode = resolveAgentPermissionMode({
      permissionMode: body.permissionMode,
      allowLocalTools: Boolean(body.allowLocalTools),
    })
    const chatReq: AgentChatRequest = {
      agentId: typeof body.agentId === 'string' ? body.agentId : undefined,
      prompt: String(body.prompt ?? ''),
      sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
      runId: typeof body.runId === 'string' ? body.runId : undefined,
      cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
      activeTab:
        body.activeTab && typeof body.activeTab === 'object'
          ? (body.activeTab as AgentChatRequest['activeTab'])
          : undefined,
      includePageContext: body.includePageContext !== false,
      permissionMode,
      allowLocalTools: permissionMode !== 'browser-only',
      model: typeof body.model === 'string' ? body.model : undefined,
      tabGroup: typeof body.tabGroup === 'string' && body.tabGroup.trim() ? body.tabGroup.trim() : undefined,
    }

    applyCorsHeaders(req, res)
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    })

    const ac = new AbortController()
    let finished = false
    res.on('close', () => {
      if (!finished) ac.abort()
    })

    const writeEvent = (ev: AgentStreamEvent): void => {
      if (res.writableEnded || res.destroyed) return
      try {
        res.write(`data: ${JSON.stringify(ev)}\n\n`)
      } catch {}
    }

    try {
      await agentRunner.runChat(chatReq, writeEvent, ac.signal)
    } finally {
      finished = true
      if (!res.writableEnded && !res.destroyed) {
        res.end()
      }
    }
    return true
  }

  // --------------------------------------------------------------------------
  // Shortcuts, Schedules & Site Memory Management APIs (for Chrome Side Panel)
  // --------------------------------------------------------------------------

  if (method === 'GET' && url.pathname === '/api/shortcuts') {
    sendJson(res, 200, { ok: true, shortcuts: await listShortcuts() })
    return true
  }

  if (method === 'POST' && url.pathname === '/api/shortcuts') {
    const body = await readJsonBody(req)
    const saved = await saveShortcut({
      name: String(body.name ?? ''),
      description: typeof body.description === 'string' ? body.description : undefined,
      steps: Array.isArray(body.steps) ? (body.steps as Array<Record<string, unknown>> as never) : undefined,
      code: typeof body.code === 'string' ? body.code : undefined,
    })
    sendJson(res, 200, { ok: true, shortcut: saved })
    return true
  }

  if (method === 'POST' && url.pathname === '/api/shortcuts/run') {
    const body = await readJsonBody(req)
    const result = await executeTool(createToolContext(), 'browser_shortcuts', {
      action: 'run',
      name: String(body.name ?? ''),
      ...(typeof body.tabId === 'number' ? { tabId: body.tabId } : {}),
    })
    sendJson(res, 200, { ok: !result.isError, result })
    return true
  }

  if (method === 'DELETE' && url.pathname === '/api/shortcuts') {
    const name = url.searchParams.get('name') || ''
    const deleted = await deleteShortcut(name)
    sendJson(res, 200, { ok: true, deleted })
    return true
  }

  if (method === 'PATCH' && url.pathname === '/api/schedules') {
    const body = await readJsonBody(req)
    const key = String(body.id ?? body.name ?? '')
    const task = await toggleSchedule(key, typeof body.enabled === 'boolean' ? body.enabled : undefined)
    sendJson(res, task ? 200 : 404, task ? { ok: true, task } : { ok: false, error: `Schedule "${key}" not found` })
    return true
  }

  if (method === 'GET' && url.pathname === '/api/memory') {
    const domain = url.searchParams.get('domain') || ''
    if (domain) {
      sendJson(res, 200, { ok: true, domain, entries: await getSiteMemory(domain) })
    } else {
      sendJson(res, 200, { ok: true, memory: await listSiteMemories() })
    }
    return true
  }

  if (method === 'POST' && url.pathname === '/api/memory') {
    const body = await readJsonBody(req)
    const saved = await setSiteMemory(
      String(body.domain ?? ''),
      String(body.key ?? ''),
      String(body.value ?? ''),
      typeof body.note === 'string' ? body.note : undefined,
    )
    sendJson(res, 200, { ok: true, ...saved })
    return true
  }

  if (method === 'DELETE' && url.pathname === '/api/memory') {
    const domain = url.searchParams.get('domain') || ''
    const key = url.searchParams.get('key') || undefined
    if (!domain && url.searchParams.get('all') === '1') {
      await clearSiteMemories()
      sendJson(res, 200, { ok: true, cleared: true })
      return true
    }
    const deleted = await deleteSiteMemory(domain, key)
    sendJson(res, 200, { ok: true, deleted })
    return true
  }

  return false
}
