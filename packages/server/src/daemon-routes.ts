import type http from 'node:http'
import { pageDigest, type AgentReplies } from './agent/replies.js'
import {
  resolveAgentPermissionMode,
  isChatCommandName,
  isTaskLabel,
  shortcutPreview,
  shortcutStepIssue,
  validateShortcutTemplate,
  type AgentAdapterSpec,
  type AgentChatRequest,
  type AgentPermissionDecision,
  type BrowserTarget,
  type ResolvedBrowserTarget,
} from '@browserpilot/protocol'
import {
  listDetectedAgents,
  removeCustomAgentAdapter,
  saveCustomAgentAdapter,
  type AgentRunner,
} from './agent/index.js'
import { HttpRequestError } from './http-utils.js'
import type { DemoSessions } from './demo-sessions.js'
import { isOwnerAuthRequired, OwnerAuthError, requireDeviceOwnerIfEnabled } from './owner-auth.js'
import { ShortcutRun, shortcutRevision } from './shortcut-run.js'
import { copyShortcut } from './shortcut-copy.js'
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
  ShortcutExistsError,
  setSiteMemory,
} from './shortcuts-memory.js'
import { executeTool, type ToolRuntimeContext } from './tools.js'

export interface ExtendedRouteHelpers {
  agentRunner: AgentRunner
  replies: AgentReplies
  demos: DemoSessions
  shortcutRuns: Map<string, ShortcutRun>
  previewChatTarget: (target: BrowserTarget) => Promise<ResolvedBrowserTarget & { url: string }>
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

function beginEventStream(req: http.IncomingMessage, res: http.ServerResponse, helpers: ExtendedRouteHelpers) {
  helpers.applyCorsHeaders(req, res)
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  return (event: unknown) => {
    if (!res.writableEnded && !res.destroyed) res.write('data: ' + JSON.stringify(event) + '\n\n')
  }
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
  const { agentRunner, createToolContext, endTurn, readJsonBody, sendJson } = helpers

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

  if (method === 'POST' && ['/api/agent/chat', '/api/agent/inspect', '/api/agent/reply'].includes(url.pathname)) {
    const input = await readJsonBody(req)
    if (input.replyId !== undefined && url.pathname !== '/api/agent/reply') {
      throw new HttpRequestError(400, 'Use the reply endpoint to continue a question.')
    }
    const body = input.replyId === undefined ? input : helpers.replies.take(input.replyId, input)
    const offlineReply = input.replyId !== undefined && body.clientId === undefined
    if (offlineReply && createToolContext().listClients().length) {
      throw new HttpRequestError(409, 'The browser context changed. Answer not sent.')
    }
    const digest = body.inspectPageDigest
    const replyDigest = body.replyPageDigest
    if (!offlineReply && (url.pathname === '/api/agent/reply' || replyDigest !== undefined) &&
        (url.pathname === '/api/agent/inspect' || digest !== undefined ||
          typeof replyDigest !== 'string' || !/^[0-9a-f]{64}$/.test(replyDigest) ||
          typeof body.clientId !== 'string' || !body.clientId || !Number.isSafeInteger((body.activeTab as AgentChatRequest['activeTab'])?.tabId))) {
      throw new HttpRequestError(400, 'Select the original page to answer this question.')
    }
    if ((url.pathname === '/api/agent/inspect' || digest !== undefined) &&
        (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest) ||
        !body.clientId || !Number.isSafeInteger((body.activeTab as AgentChatRequest['activeTab'])?.tabId))) {
      throw new HttpRequestError(400, 'Select the original browser and page to inspect.')
    }
    const permissionMode = digest ? 'browser-only' : resolveAgentPermissionMode({
      permissionMode: body.permissionMode,
      allowLocalTools: Boolean(body.allowLocalTools),
    })
    const previousShortcutSteps =
      Array.isArray(body.previousShortcutSteps) &&
      body.previousShortcutSteps.length > 0 &&
      body.previousShortcutSteps.length <= 100
        ? (body.previousShortcutSteps as AgentChatRequest['previousShortcutSteps'])
        : undefined
    const chatReq: AgentChatRequest = {
      conversationId: typeof body.conversationId === 'string' && /^conv_[a-z0-9]{1,20}_[a-z0-9]{1,20}$/i.test(body.conversationId)
        ? body.conversationId : undefined,
      groupTaskLabel: isTaskLabel(body.groupTaskLabel) ? body.groupTaskLabel : undefined,
      inspectPageDigest: digest,
      replyId: typeof body.replyId === 'string' ? body.replyId : undefined,
      replyPageDigest: typeof replyDigest === 'string' ? replyDigest : undefined,
      replyRunId: replyDigest && typeof body.replyRunId === 'string' ? body.replyRunId : undefined,
      prepareShortcut: body.prepareShortcut === true,
      createShortcut: body.createShortcut === true,
      ...(previousShortcutSteps ? { previousShortcutSteps } : {}),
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

    // Context-only agents can still work offline. Explicit selections must be live
    // before starting a process, and a chat never follows a later default change.
    const explicitCliTab = body.requestReply === true && chatReq.activeTab?.tabId !== undefined
    if (body.clientId !== undefined || explicitCliTab || createToolContext().listClients().length) {
      const target = await helpers.previewChatTarget({
        clientId: body.clientId as string | undefined, tabId: chatReq.activeTab?.tabId,
      })
      chatReq.clientId = target.clientId
      chatReq.activeTab = { ...chatReq.activeTab, tabId: target.tabId }
      if (replyDigest && (body.clientId !== target.clientId || pageDigest(target.url) !== replyDigest)) {
        throw new HttpRequestError(409, 'The original page changed. Answer not sent.')
      }
      if (chatReq.activeTab.url && chatReq.activeTab.url !== target.url) {
        throw new HttpRequestError(409, 'The selected page changed. Check the current page before sending.')
      }
    }

    const writeEvent = beginEventStream(req, res, helpers)
    const ac = new AbortController()
    let finished = false
    res.on('close', () => {
      if (!finished) ac.abort()
    })

    try {
      if (body.requestReply === true && !digest && !chatReq.prepareShortcut) {
        await helpers.replies.run(chatReq, agentRunner, createToolContext(), writeEvent, ac.signal)
      } else {
        await agentRunner.runChat(chatReq, writeEvent, ac.signal)
      }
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

  if (method === 'POST' && url.pathname === '/api/demo/open') {
    const { clientId, language } = await readJsonBody(req)
    if (typeof clientId !== 'string' || !clientId || (language !== 'zh' && language !== 'en')) {
      throw new HttpRequestError(400, 'Choose a connected browser and demo language.')
    }
    sendJson(res, 200, await helpers.demos.open(createToolContext(), clientId, language))
    return true
  }

  if (method === 'GET' && url.pathname === '/api/shortcuts') {
    const preview = url.searchParams.get('view') === 'preview'
    const shortcuts = (await listShortcuts()).map((sc) => {
      const revision = shortcutRevision(sc)
      return { ...(preview ? shortcutPreview(sc) : sc), revision }
    })
    sendJson(res, 200, { ok: true, shortcuts })
    return true
  }

  // Older daemons must not interpret a create-only request as an upsert.
  // Distinct paths prevent an older service silently ignoring calendar rules.
  if (method === 'POST' && ['/api/shortcuts/from-chat', '/api/shortcuts/from-chat/dated'].includes(url.pathname)) {
    const { name, description, steps } = await readJsonBody(req)
    if (!isChatCommandName(name) ||
        typeof description !== 'string' || !description.trim() || description.length > 64 ||
        !Array.isArray(steps) || !steps.length || steps.length > 100) {
      throw new HttpRequestError(400, 'Invalid shortcut name, title or steps.')
    }
    let template
    try {
      template = validateShortcutTemplate(steps)
      if (template.some(step => shortcutStepIssue(step))) throw new Error()
    } catch {
      throw new HttpRequestError(400, 'Unsupported or sensitive shortcut steps.')
    }
    try {
      const saved = await saveShortcut({ name, description, steps: template, createOnly: true })
      sendJson(res, 200, { ok: true, name: saved.name })
    } catch (error) {
      if (error instanceof ShortcutExistsError) throw new HttpRequestError(409, error.message)
      throw error
    }
    return true
  }

  if (method === 'POST' && ['/api/shortcuts/copy', '/api/shortcuts/copy/dated'].includes(url.pathname)) {
    const saved = await copyShortcut(await readJsonBody(req), createToolContext())
    sendJson(res, 200, { ok: true, name: saved.name })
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

  if (method === 'POST' && url.pathname === '/api/shortcuts/control') {
    const { runId, clientId, tabId, action, pageDigest } = await readJsonBody(req)
    const run = typeof runId === 'string' && helpers.shortcutRuns.get(runId)
    if (!run || run.target.clientId !== clientId || run.target.tabId !== tabId) {
      throw new HttpRequestError(404, 'No active shortcut run on this target.')
    }
    if (action !== 'pause' && action !== 'resume' && action !== 'next' && action !== 'stop') {
      throw new HttpRequestError(400, 'Invalid shortcut control.')
    }
    if (pageDigest !== undefined && typeof pageDigest !== 'string') throw new HttpRequestError(400, 'Invalid page digest.')
    if (!run.control(action, pageDigest)) throw new HttpRequestError(409, 'The run is no longer in that state.')
    sendJson(res, 200, { ok: true })
    return true
  }

  const workflow = /^\/api\/(shortcuts|demo)\/(run|step|recheck)$/.exec(url.pathname)
  if (method === 'POST' && workflow) {
    const demo = workflow[1] === 'demo'
    const singleStep = workflow[2] === 'step'
    const recheck = workflow[2] === 'recheck'
    const body = await readJsonBody(req)
    const streaming = req.headers.accept?.includes('text/event-stream')
    // A dedicated route prevents a previous daemon from treating a check as a full replay.
    if ((demo || recheck || singleStep) && (!streaming || !body.revision || !body.pageDigest)) {
      throw new HttpRequestError(400, 'Step controls require the reviewed flow revision and page digest.')
    }
    const index = recheck ? body.index : undefined
    if (recheck && (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0)) {
      throw new HttpRequestError(400, 'Rechecking requires a valid step index.')
    }
    const ctx = createToolContext()
    const clients = ctx.listClients()
    // An extension connection ID is an identity, not a browser/profile search
    // term. Older panels without an ID are unambiguous only with one client.
    const clientId = body.clientId === undefined && clients.length === 1 ? clients[0].clientId : body.clientId
    if (!clients.some((client) => client.clientId === clientId)) {
      sendJson(res, 409, { ok: false, error: 'Browser connection changed or is ambiguous. Reconnect and select the target tab again.' })
      return true
    }
    if ((body.clientId !== undefined || body.tabId !== undefined) &&
        (typeof body.tabId !== 'number' || !Number.isSafeInteger(body.tabId) || body.tabId < 0)) {
      sendJson(res, 400, { ok: false, error: 'Missing or invalid tabId. Select the target tab again.' })
      return true
    }
    for (const { target } of helpers.shortcutRuns.values()) {
      if (target.clientId === clientId && (body.tabId === undefined || target.tabId === body.tabId)) {
        sendJson(res, 409, { ok: false, error: 'A shortcut is already running on this tab.', reason: 'busy' })
        return true
      }
    }
    const args = {
      action: 'run',
      name: String(body.name ?? ''),
      inputs: body.inputs,
      clientId,
      tabId: body.tabId,
    }
    if (streaming) {
      if (typeof body.clientId !== 'string' || typeof body.tabId !== 'number') {
        throw new HttpRequestError(400, 'Streaming requires an explicit browser and tab.')
      }
      const target = { clientId: body.clientId, tabId: body.tabId }
      const { revision, pageDigest } = body
      if ((revision !== undefined && typeof revision !== 'string') ||
          (pageDigest !== undefined && typeof pageDigest !== 'string')) {
        throw new HttpRequestError(400, 'Invalid shortcut revision or page digest.')
      }
      const example = demo ? helpers.demos.resolve(target.clientId, target.tabId, pageDigest, revision, body.name) : undefined
      const transport = ctx.getManager(target.clientId).getTransport()
      const shortcutRun = new ShortcutRun(target, beginEventStream(req, res, helpers), {
        revision, pageDigest, singleStep, index: typeof index === 'number' ? index : undefined,
      }, example)
      helpers.shortcutRuns.set(shortcutRun.runId, shortcutRun)
      const unsubscribe = transport.onTabDetached?.((tabId) => {
        if (tabId === target.tabId) shortcutRun.disconnect()
      })
      const disconnect = () => shortcutRun.abandon()
      res.once('close', disconnect)
      try {
        const result = await executeTool({ ...ctx, shortcutRun }, 'browser_shortcuts', args)
        await shortcutRun.finish(result)
      } finally {
        helpers.shortcutRuns.delete(shortcutRun.runId)
        unsubscribe?.()
        res.off('close', disconnect)
        if (!res.destroyed) res.end()
      }
      return true
    }
    const result = await executeTool(ctx, 'browser_shortcuts', args)
    sendJson(res, 200, { ok: !result.isError, result })
    return true
  }

  if (method === 'DELETE' && url.pathname === '/api/shortcuts') {
    const name = url.searchParams.get('name') || ''
    const revision = url.searchParams.get('revision') ?? undefined
    const deleted = await deleteShortcut(name, revision)
    if (revision !== undefined && !deleted) throw new HttpRequestError(409, 'Flow changed. Refresh the list.')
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
