import { EventEmitter } from 'node:events'
import type { FrameInfo, PageActivity } from '@browserpilot/protocol'
import { AMBIGUOUS_FRAME, queryFrameId } from './locator/evaluator.js'
import { assertNoPendingUserInput, beginGesture, forgetGestures, isUserInputPending } from './user-input.js'
import type { CDPEventPacket, CDPSendOptions, CDPTransport } from './transport.js'

export interface ChildFrameSession {
  sessionId: string
  targetId: string
  url: string
  type: string
  parentSessionId?: string
  parentFrameId?: string
}

export interface DialogEventInfo {
  url: string
  message: string
  type: 'alert' | 'confirm' | 'prompt' | 'beforeunload'
  defaultPrompt?: string
  timestamp?: number
  handled?: boolean
}

export interface ResolvedFrameContext {
  frameId?: string
  sessionId?: string
  contextId?: number
  url?: string
  crossOrigin: boolean
}

interface FrameTreeNode {
  frame: { id: string; parentId?: string; url: string; name?: string }
  childFrames?: FrameTreeNode[]
}

interface FrameDOMNode {
  nodeId?: number
  nodeType?: number
  backendNodeId?: number
  frameId?: string
  children?: FrameDOMNode[]
  shadowRoots?: FrameDOMNode[]
  contentDocument?: FrameDOMNode
}

/**
 * Tab-scoped CDP session wrapper handling domain enablement, OOPIF child sessions,
 * same-origin frame execution contexts, dialog tracking, and typed event subscriptions.
 */
export class TabCDPSession {
  readonly tabId: number
  readonly transport: CDPTransport
  private readonly takeover = new AbortController()
  private emitter = new EventEmitter()
  private unsubscribeTransport: () => void
  private enabledDomains = new Set<string>()
  private baseDomainsReady = false
  private baseDomainsPromise: Promise<void> | null = null
  private childAxEnabled = new Set<string>()
  private childSessions = new Map<string, ChildFrameSession>()
  private childFrameDomains = new Map<string, Promise<void>>()
  private frameListPromise: Promise<FrameInfo[]> | null = null
  private frameEpoch = 0
  private frameExecutionContexts = new Map<string, { contextId: number; sessionId?: string }>()
  private frameParents = new Map<string, string>()
  private frameRoots = new Map<string | undefined, string>()
  private pendingDialog: DialogEventInfo | null = null
  private dialogHistory: Array<DialogEventInfo & { timestamp: number; handled?: boolean }> = []
  private autoDialogAction: { accept: boolean; promptText?: string } | null = null

  constructor(transport: CDPTransport, tabId: number) {
    this.transport = transport
    this.tabId = tabId
    this.emitter.setMaxListeners(100)

    const onEvent = (packet: CDPEventPacket): void => {
      if (packet.tabId !== this.tabId && packet.tabId !== 0) return

      if (packet.tabId === this.tabId) {
        if (packet.method === 'Target.attachedToTarget' && packet.params.sessionId) {
          const info = (packet.params.targetInfo ?? {}) as { targetId?: string; url?: string; type?: string; parentFrameId?: string }
          const sid = String(packet.params.sessionId)
          if (info.type === 'iframe' || info.type === 'page') {
            this.frameEpoch++
            this.childSessions.set(sid, {
              sessionId: sid,
              targetId: info.targetId ?? '',
              url: info.url ?? '',
              type: info.type ?? 'iframe',
              ...(packet.sessionId ? { parentSessionId: packet.sessionId } : {}),
              ...(info.parentFrameId ? { parentFrameId: info.parentFrameId } : {}),
            })
            // Start once on attach; frame enumeration awaits the same initialization.
            void this.ensureChildFrameDomains(sid)
          }
        } else if (packet.method === 'Target.targetInfoChanged' && packet.params.targetInfo) {
          const info = packet.params.targetInfo as { targetId?: string; url?: string }
          if (info.targetId) {
            for (const child of this.childSessions.values()) {
              if (child.targetId === info.targetId && info.url) {
                child.url = info.url
              }
            }
          }
        } else if (packet.method === 'Target.detachedFromTarget' && packet.params.sessionId) {
          const detachedSid = String(packet.params.sessionId)
          this.detachChildSessions(detachedSid)
        } else if (packet.method === 'Runtime.executionContextCreated') {
          const ctx = packet.params.context as {
            id?: number
            auxData?: { frameId?: string; isDefault?: boolean }
          } | undefined
          if (ctx?.id !== undefined && ctx.auxData?.frameId && ctx.auxData.isDefault !== false) {
            this.frameExecutionContexts.set(ctx.auxData.frameId, { contextId: ctx.id, sessionId: packet.sessionId })
          }
        } else if (packet.method === 'Runtime.executionContextDestroyed') {
          const id = packet.params.executionContextId as number | undefined
          if (id !== undefined) {
            for (const [fid, context] of this.frameExecutionContexts.entries()) {
              if (context.contextId === id && context.sessionId === packet.sessionId) this.frameExecutionContexts.delete(fid)
            }
          }
        } else if (packet.method === 'Runtime.executionContextsCleared') {
          this.clearFrameContexts(packet.sessionId)
        } else if (packet.method === 'Page.frameAttached') {
          this.frameEpoch++
          const frameId = packet.params.frameId as string | undefined
          const parentId = packet.params.parentFrameId as string | undefined
          if (frameId && parentId) this.frameParents.set(frameId, parentId)
        } else if (packet.method === 'Page.frameNavigated') {
          this.frameEpoch++
          const frame = packet.params.frame as { id?: string; parentId?: string } | undefined
          if (frame?.id && frame.parentId) this.frameParents.set(frame.id, frame.parentId)
        } else if (packet.method === 'Page.frameDetached' && packet.params.reason !== 'swap') {
          this.frameEpoch++
          const frameId = packet.params.frameId as string | undefined
          if (frameId) {
            this.frameParents.delete(frameId)
            this.frameExecutionContexts.delete(frameId)
          }
        } else if (packet.method === 'Page.javascriptDialogOpening') {
          const dialog: DialogEventInfo & { timestamp: number; handled?: boolean } = {
            url: String(packet.params.url ?? ''),
            message: String(packet.params.message ?? ''),
            type: (packet.params.type as DialogEventInfo['type']) ?? 'alert',
            defaultPrompt: packet.params.defaultPrompt as string | undefined,
            timestamp: Date.now(),
            handled: Boolean(this.autoDialogAction),
          }
          this.pendingDialog = dialog
          this.dialogHistory.push(dialog)
          if (this.dialogHistory.length > 100) this.dialogHistory.shift()
          if (this.autoDialogAction) {
            const { accept, promptText } = this.autoDialogAction
            void this.handleDialog(accept, promptText).catch(() => {})
          }
        } else if (packet.method === 'Page.javascriptDialogClosed') {
          this.pendingDialog = null
        }
      }

      this.emitter.emit(packet.method, packet.params, packet.sessionId)
      this.emitter.emit('*', packet)
    }
    this.unsubscribeTransport = transport.onEvent(onEvent)
    for (const packet of transport.getAttachedTargetEvents?.(tabId) ?? []) onEvent(packet)
  }

  get takeoverSignal(): AbortSignal { return this.takeover.signal }

  /** Presentation never delays a trusted input or retries it on failure. */
  showActivity(action: PageActivity['action'], target: Omit<PageActivity, 'action'> = {}): void {
    if (this.takeover.signal.aborted || isUserInputPending(this.transport, this.tabId)) return
    const { point, box, direction, waitId, finished } = target
    if (this.transport.showActivity) {
      void this.transport.showActivity(this.tabId, {
        action, box, direction, waitId, finished, point: point && { x: point.x, y: point.y },
      }).catch(() => {})
    } else if (box) {
      void this.transport.highlightElement?.(this.tabId, box, action).catch(() => {})
    }
  }

  /** Retire this handle permanently. A later, explicit attach gets a new session. */
  releaseToUser(): void {
    forgetGestures(this)
    this.takeover.abort(new Error(`The user took over tab ${this.tabId}. Stop the current operation.`))
  }

  async send<T = Record<string, unknown>>(
    method: string,
    params?: Record<string, unknown>,
    options?: CDPSendOptions,
  ): Promise<T> {
    this.takeover.signal.throwIfAborted()
    // An actionability check started before a handoff can resolve while the
    // user is still typing. Guard the final input dispatch as well as tool entry.
    if (method.startsWith('Input.') || /^Page\.(?:navigate|reload|close)/.test(method)) {
      assertNoPendingUserInput(this.transport, this.tabId)
    }
    const finish = method.startsWith('Input.dispatch') ? beginGesture(this, method, params) : undefined
    let failed = true
    try {
      const result = await this.transport.send<T>(this.tabId, method, params, options)
      failed = false
      return result
    } finally {
      finish?.(failed)
    }
  }

  async enableDomain(domain: string, params?: Record<string, unknown>): Promise<void> {
    if (this.enabledDomains.has(domain)) return
    await this.send(`${domain}.enable`, params)
    this.enabledDomains.add(domain)
  }

  async ensureBaseDomains(): Promise<void> {
    if (this.baseDomainsReady) return
    if (this.baseDomainsPromise) return await this.baseDomainsPromise
    this.baseDomainsPromise = (async () => {
      await Promise.all([
        this.enableDomain('Page'),
        this.enableDomain('Runtime'),
        this.enableDomain('DOM'),
        this.enableDomain('Network'),
        this.enableDomain('Log').catch(() => {}),
        // Emulate page focus so background tabs do not stall 5s per Input.dispatchMouseEvent('mouseMoved')
        // in Chromium's InputRouter compositor queue — without stealing the user's active tab/window focus.
        this.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {}),
        // Enable OOPIF child frame auto-attach on this tab
        this.send('Target.setAutoAttach', {
          autoAttach: true,
          waitForDebuggerOnStart: false,
          flatten: true,
        }).catch(() => {}),
      ])
      this.baseDomainsReady = true
    })().finally(() => {
      this.baseDomainsPromise = null
    })
    return await this.baseDomainsPromise
  }

  async ensureChildAccessibility(childSessionId: string): Promise<void> {
    if (this.childAxEnabled.has(childSessionId)) return
    await this.send('Accessibility.enable', {}, { sessionId: childSessionId }).catch(() => {})
    this.childAxEnabled.add(childSessionId)
  }

  on(method: string, handler: (params: Record<string, unknown>, sessionId?: string) => void): () => void {
    this.emitter.on(method, handler)
    return () => this.emitter.off(method, handler)
  }

  onAny(handler: (packet: CDPEventPacket) => void): () => void {
    this.emitter.on('*', handler)
    return () => this.emitter.off('*', handler)
  }

  once(
    method: string,
    predicate?: (params: Record<string, unknown>, sessionId?: string) => boolean,
    timeoutMs: number = 15_000,
  ): Promise<{ params: Record<string, unknown>; sessionId?: string }> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off()
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for CDP event ${method}`))
      }, timeoutMs)

      const off = this.on(method, (params, sessionId) => {
        if (!predicate || predicate(params, sessionId)) {
          clearTimeout(timer)
          off()
          resolve({ params, sessionId })
        }
      })
    })
  }

  getChildSessions(): ChildFrameSession[] {
    return Array.from(this.childSessions.values())
  }

  getExecutionContextForFrame(frameId: string, sessionId?: string): number | undefined {
    const context = this.frameExecutionContexts.get(frameId)
    return context?.sessionId === sessionId ? context?.contextId : undefined
  }

  private clearFrameContexts(sessionId?: string): void {
    for (const [frameId, context] of this.frameExecutionContexts) {
      if (context.sessionId === sessionId) this.frameExecutionContexts.delete(frameId)
    }
  }

  private ensureChildFrameDomains(sessionId: string): Promise<void> {
    const existing = this.childFrameDomains.get(sessionId)
    if (existing) return existing
    const pending = Promise.all([
      this.send('Target.setAutoAttach', {
        autoAttach: true, waitForDebuggerOnStart: false, flatten: true,
      }, { sessionId }),
      this.send('Page.enable', {}, { sessionId }),
    ]).then(() => {}).catch(() => {
      // Retry on the next enumeration if the target was not ready yet.
      if (this.childFrameDomains.get(sessionId) === pending) this.childFrameDomains.delete(sessionId)
    })
    this.childFrameDomains.set(sessionId, pending)
    return pending
  }

  private detachChildSessions(sessionId: string): void {
    this.frameEpoch++
    const detached = new Set([sessionId])
    for (const sid of detached) {
      for (const child of this.childSessions.values()) {
        if (child.parentSessionId === sid) detached.add(child.sessionId)
      }
      const rootId = this.frameRoots.get(sid) || this.childSessions.get(sid)?.targetId
      if (rootId) this.frameParents.delete(rootId)
      this.childSessions.delete(sid)
      this.childFrameDomains.delete(sid)
      this.childAxEnabled.delete(sid)
      this.frameRoots.delete(sid)
      this.clearFrameContexts(sid)
    }
  }

  private async frameOwnerDocument(
    backendNodeId: number,
    rootFrameId: string,
    sessionId?: string,
  ): Promise<string | undefined> {
    const nodes = new Map<number, FrameDOMNode>()
    const parents = new Map<number, number>()
    const documentFrames = new Map<number, string>()
    const record = (node: FrameDOMNode, parentId?: number): void => {
      if (node.nodeId === undefined) return
      nodes.set(node.nodeId, node)
      if (parentId !== undefined) parents.set(node.nodeId, parentId)
      for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) record(child, node.nodeId)
      if (node.contentDocument) {
        record(node.contentDocument, node.nodeId)
        if (node.frameId && node.contentDocument.nodeId !== undefined) {
          documentFrames.set(node.contentDocument.nodeId, node.frameId)
        }
      }
    }
    const off = this.on('DOM.setChildNodes', (params, sourceSessionId) => {
      if (sourceSessionId !== sessionId) return
      for (const node of (params.nodes ?? []) as FrameDOMNode[]) record(node, params.parentId as number)
    })
    try {
      // Request only the document root, then let CDP push the owner's ancestor path.
      // This avoids serializing every node and every iframe document in the page.
      const document = await this.send<{ root?: FrameDOMNode }>(
        'DOM.getDocument', { depth: 0 }, { sessionId },
      )
      if (!document.root?.nodeId) return undefined
      record(document.root)
      documentFrames.set(document.root.nodeId, rootFrameId)
      const pushed = await this.send<{ nodeIds?: number[] }>(
        'DOM.pushNodesByBackendIdsToFrontend', { backendNodeIds: [backendNodeId] }, { sessionId },
      )
      let nodeId = pushed.nodeIds?.[0]
      const visited = new Set<number>()
      while (nodeId && !visited.has(nodeId)) {
        visited.add(nodeId)
        const frameId = documentFrames.get(nodeId)
        if (frameId) return frameId
        const parentId = parents.get(nodeId)
        if (nodes.get(nodeId)?.nodeType === 9 && parentId !== undefined) {
          return nodes.get(parentId)?.frameId
        }
        nodeId = parentId
      }
      return undefined
    } catch {
      return undefined
    } finally {
      off()
    }
  }

  /**
   * Lists every frame, including in-process children of an OOPIF. sessionId identifies
   * the CDP session owning the frame; multiple frames can share that session.
   */
  async listFrames(): Promise<FrameInfo[]> {
    if (this.frameListPromise) return await this.frameListPromise
    const pending = this.collectFrames().finally(() => {
      if (this.frameListPromise === pending) this.frameListPromise = null
    })
    this.frameListPromise = pending
    return await pending
  }

  private async collectFrames(attempt = 0): Promise<FrameInfo[]> {
    if (attempt >= 3) {
      throw new Error('Frame directory changed repeatedly during enumeration; retry after the page settles')
    }
    await this.ensureBaseDomains()
    const epoch = this.frameEpoch

    const trees = new Map<string | undefined, FrameTreeNode>()
    const mainTree = await this.send<{ frameTree?: FrameTreeNode }>('Page.getFrameTree').catch(() => null)
    if (mainTree?.frameTree) trees.set(undefined, mainTree.frameTree)

    // Enabling recursive auto-attach can reveal further sessions while a batch is read.
    const visited = new Set<string>()
    let pending = this.getChildSessions()
    let batches = 0
    while (pending.length) {
      // Limit discovery waves, not the number of already attached frames on a stable page.
      if (++batches > 16) {
        throw new Error('New frame sessions kept attaching during enumeration; retry after the page settles')
      }
      const batch = await Promise.all(pending.map(async (child) => {
        visited.add(child.sessionId)
        await this.ensureChildFrameDomains(child.sessionId)
        if (this.childSessions.get(child.sessionId) !== child) return { child }
        const result = await this.send<{ frameTree?: FrameTreeNode }>(
          'Page.getFrameTree', {}, { sessionId: child.sessionId },
        ).catch(() => null)
        return { child, tree: result?.frameTree }
      }))
      // Promise completion order must not change frame order or snapshot ref ordering.
      for (const { child, tree } of batch) {
        if (tree && this.childSessions.get(child.sessionId) === child) {
          trees.set(child.sessionId, tree)
          child.url = tree.frame.url || child.url
        }
      }
      pending = this.getChildSessions().filter((child) => !visited.has(child.sessionId))
    }

    if (epoch !== this.frameEpoch) return await this.collectFrames(attempt + 1)

    const children = this.getChildSessions()
    const ownerByRootId = new Map<string, string>()
    const frameRoots = new Map<string | undefined, string>()
    for (const [sessionId, tree] of trees) {
      frameRoots.set(sessionId, tree.frame.id)
      if (sessionId) ownerByRootId.set(tree.frame.id, sessionId)
    }
    for (const child of children) {
      if (child.targetId) ownerByRootId.set(child.targetId, child.sessionId)
      if (!frameRoots.has(child.sessionId) && child.targetId) frameRoots.set(child.sessionId, child.targetId)
    }

    const frames = new Map<string, FrameInfo>()
    const walk = (node: FrameTreeNode, sessionId?: string, parentId?: string): void => {
      const frame = node.frame
      const previous = frames.get(frame.id)
      const ownerSessionId = ownerByRootId.get(frame.id) ?? sessionId
      const resolvedParent = frame.parentId || parentId || previous?.parentId || this.frameParents.get(frame.id)
      if (resolvedParent) this.frameParents.set(frame.id, resolvedParent)
      frames.set(frame.id, {
        frameId: frame.id,
        parentId: resolvedParent,
        url: frame.url || previous?.url || '',
        name: frame.name || previous?.name,
        sessionId: ownerSessionId,
        crossOrigin: false,
      })
      for (const child of node.childFrames ?? []) walk(child, ownerSessionId, frame.id)
    }
    for (const [sessionId, tree] of trees) walk(tree, sessionId)

    for (const child of children) {
      const rootId = frameRoots.get(child.sessionId)
      if (!rootId) continue
      const frame = frames.get(rootId)
      if (frame) {
        frame.parentId ||= child.parentFrameId || this.frameParents.get(rootId)
      } else {
        frames.set(rootId, {
          frameId: rootId,
          parentId: child.parentFrameId || this.frameParents.get(rootId),
          url: child.url,
          sessionId: child.sessionId,
          crossOrigin: true,
        })
      }
    }

    // Some extension target metadata and child roots omit parentId. Resolve the owner
    // in its actual parent document instead of assuming it belongs to the main frame.
    for (const child of children) {
      const rootId = frameRoots.get(child.sessionId)
      const frame = rootId ? frames.get(rootId) : undefined
      if (!frame || frame.parentId) continue
      const candidates = [...new Set([child.parentSessionId, ...trees.keys()])]
        .filter((sessionId) => sessionId !== child.sessionId)
      for (const parentSessionId of candidates) {
        const owner = await this.send<{ backendNodeId?: number }>(
          'DOM.getFrameOwner', { frameId: frame.frameId }, { sessionId: parentSessionId },
        ).catch(() => null)
        if (owner?.backendNodeId === undefined) continue
        const parentRootId = frameRoots.get(parentSessionId)
        const parentId = parentRootId
          ? await this.frameOwnerDocument(owner.backendNodeId, parentRootId, parentSessionId)
          : undefined
        if (parentId) {
          frame.parentId = parentId
          this.frameParents.set(frame.frameId, parentId)
          child.parentSessionId = parentSessionId
          break
        }
      }
    }

    if (epoch !== this.frameEpoch) return await this.collectFrames(attempt + 1)
    this.frameRoots = frameRoots

    const originOf = (url: string): string => {
      try { return new URL(url).origin } catch { return '' }
    }
    const mainOrigin = originOf(trees.get(undefined)?.frame.url || '')
    for (const frame of frames.values()) {
      const origin = originOf(frame.url)
      frame.crossOrigin = ownerByRootId.has(frame.frameId) || Boolean(
        frame.parentId && mainOrigin && origin && origin !== 'null' && origin !== mainOrigin,
      )
    }
    return [...frames.values()]
  }

  /**
   * Resolves a frame specifier (frameId, sessionId, iframe locator or chain, frame name, or URL substring/regex)
   * into an execution context in the CDP session that owns the selected document.
   */
  async resolveFrame(frameQuery: string, options: { frames?: FrameInfo[]; strict?: boolean } = {}): Promise<ResolvedFrameContext | null> {
    const query = frameQuery.trim()
    if (!query) return null

    const frames = options.frames ?? await this.listFrames()
    const matchOne = (matches: FrameInfo[]) => {
      if (options.strict && matches.length > 1) {
        throw new Error(AMBIGUOUS_FRAME)
      }
      return matches[0]
    }
    const sessionRootId = this.frameRoots.get(query)
    const direct = frames.find((f) => f.frameId === query)
      ?? frames.find((f) => f.frameId === sessionRootId)
      ?? matchOne(frames.filter((f) => f.name === query))
    if (direct) return await this.resolveFrameContext(direct)

    // Keep exact URLs ahead of substring/regex matches (including sibling URLs with the same prefix).
    const subframes = frames.filter((f) => f.parentId !== undefined || f.sessionId)
    const preferred = [...subframes, ...frames.filter((f) => f.parentId === undefined && !f.sessionId)]
    const exactUrl = matchOne(preferred.filter((f) => f.url === query))
    if (exactUrl) return await this.resolveFrameContext(exactUrl)

    // Resolve selectors against their owner elements, even when siblings have the same URL or srcdoc.
    const chain = query.includes('>>')
    const looksLikeLocator = chain || ['.', '#', '[', ':'].includes(query[0])
      || /(?:^|[\s>+~])(?:iframe|frame)\b/i.test(query)
      || /^(?:xpath|testid|title|role|label|text)=/i.test(query)
    if (looksLikeLocator) {
      const frameId = await queryFrameId(this, query, options.strict)
      const match = frameId && frames.find((f) => f.frameId === frameId)
      if (match) return await this.resolveFrameContext(match)
      if (chain || options.strict) return null
    }

    const needle = query.toLowerCase()
    const partial = matchOne(preferred.filter((f) => f.url.toLowerCase().includes(needle) || f.name?.toLowerCase().includes(needle)))
    if (partial) return await this.resolveFrameContext(partial)
    let pattern: RegExp
    try {
      pattern = new RegExp(query, 'i')
    } catch {
      return null
    }
    const match = matchOne(preferred.filter((f) => pattern.test(f.url)))
    return match ? await this.resolveFrameContext(match) : null
  }

  async resolveFrameContext(frame: FrameInfo): Promise<ResolvedFrameContext> {
    const sessionId = frame.sessionId
    await this.send('Runtime.enable', {}, { sessionId }).catch(() => {})
    let contextId = this.getExecutionContextForFrame(frame.frameId, sessionId)
    if (contextId === undefined) {
      const world = await this.send<{ executionContextId?: number }>('Page.createIsolatedWorld', {
        frameId: frame.frameId,
        worldName: 'browserpilot-frame',
      }, { sessionId }).catch(() => null)
      contextId = world?.executionContextId
    }
    // Falling back to the session default is only correct for that session's root.
    // A detached or unresolved inner frame must never silently evaluate its parent.
    if (contextId === undefined && this.frameRoots.get(sessionId) !== frame.frameId) {
      throw new Error(`Execution context unavailable for frame: ${frame.frameId}`)
    }
    return {
      frameId: frame.frameId,
      sessionId,
      contextId,
      url: frame.url,
      crossOrigin: frame.crossOrigin,
    }
  }

  getPendingDialog(): DialogEventInfo | null {
    return this.pendingDialog
  }

  getDialogsSince(sinceTimestamp: number): Array<DialogEventInfo & { timestamp: number; handled?: boolean }> {
    return this.dialogHistory.filter((d) => d.timestamp > sinceTimestamp)
  }

  setAutoDialog(action: { accept: boolean; promptText?: string } | null): void {
    this.autoDialogAction = action
  }

  async handleDialog(accept: boolean, promptText?: string): Promise<void> {
    const params: Record<string, unknown> = { accept }
    if (promptText !== undefined) params.promptText = promptText
    await this.send('Page.handleJavaScriptDialog', params)
    if (this.pendingDialog) {
      const latest = this.dialogHistory[this.dialogHistory.length - 1]
      if (latest && latest.message === this.pendingDialog.message) latest.handled = true
    }
    this.pendingDialog = null
  }

  resetDomains(): void {
    this.frameEpoch++
    this.enabledDomains.clear()
    this.baseDomainsReady = false
    this.baseDomainsPromise = null
    this.childAxEnabled.clear()
    this.childSessions.clear()
    this.childFrameDomains.clear()
    this.frameExecutionContexts.clear()
    this.frameParents.clear()
    this.frameRoots.clear()
  }

  dispose(): void {
    forgetGestures(this)
    this.emitter.emit('browserpilot.sessionDisposed', {})
    this.unsubscribeTransport()
    this.emitter.removeAllListeners()
  }
}
