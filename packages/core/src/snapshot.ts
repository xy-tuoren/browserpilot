import type { FrameInfo, RefTarget, SnapshotOptions, SnapshotResult } from '@browserpilot/protocol'
import type { ResolvedFrameContext, TabCDPSession } from './cdp-client.js'
import {
  cleanText,
  computeDiffIfShorter,
  extractVisibleBackendIds,
  formatAXTree,
  presentSnapshot,
  type RawAXNode,
  type RawDOMSnapshot,
} from './snapshot-formatter.js'

export {
  applyCharBudget,
  computeDiffIfShorter,
  filterSnapshotLines,
  formatAXTree,
  type FormatAXTreeOptions,
  type FormattedAXTree,
  type RawAXNode,
  type RawAXProperty,
  type RawAXValue,
} from './snapshot-formatter.js'

const MAX_REFS_PER_TAB = 5_000

const backendKey = (entry: Pick<RefTarget, 'sessionId' | 'backendDOMNodeId'>) =>
  `${entry.sessionId ?? ''}:${entry.backendDOMNodeId}`

/** The two indexes have one lifetime, including on reload and same-ID frame swaps. */
class TabRefs {
  readonly entries = new Map<string, RefTarget>()
  readonly byBackend = new Map<string, string>()

  add(entry: RefTarget) {
    // Move a freshly observed node to the end so a later find retires older refs first.
    this.entries.delete(entry.ref)
    this.entries.set(entry.ref, entry)
    this.byBackend.set(backendKey(entry), entry.ref)
  }

  trim(budget = MAX_REFS_PER_TAB) {
    for (const [ref, entry] of this.entries) {
      if (this.entries.size <= budget) break
      this.entries.delete(ref)
      this.byBackend.delete(backendKey(entry))
    }
  }

  merge(refs: Record<string, RefTarget>, text: string) {
    const keys = Object.keys(refs)
    if (keys.length <= MAX_REFS_PER_TAB) {
      for (const key of keys) this.add(refs[key])
      this.trim()
      return
    }
    // Keep the refs the caller can actually see, including search results in the
    // middle of a long document. Only an explicitly large response may exceed
    // the history budget, for as long as that observation is current.
    const shown = new Set<string>()
    for (const match of text.matchAll(/\[(e\d+)\]/g)) {
      if (refs[match[1]]) shown.add(match[1])
    }
    let spare = MAX_REFS_PER_TAB - shown.size
    for (const ref of keys) {
      if (spare <= 0) break
      if (!shown.has(ref)) { this.add(refs[ref]); spare-- }
    }
    for (const ref of shown) this.add(refs[ref])
    this.trim(Math.max(MAX_REFS_PER_TAB, shown.size))
  }
}

const SCOPE_LANDMARK_TAG_SELECTORS: Record<string, readonly string[]> = {
  main: ['main', '[role="main"]'],
  nav: ['nav', '[role="navigation"]'],
  header: ['header', '[role="banner"]'],
  footer: ['footer', '[role="contentinfo"]'],
  aside: ['aside', '[role="complementary"]'],
  dialog: ['dialog[open]', '[role="dialog"], [role="alertdialog"]', 'dialog'],
  search: ['search', '[role="search"]'],
  form: ['form', '[role="form"]'],
  article: ['article', '[role="article"]'],
  section: ['section', '[role="region"]'],
}

const SCOPE_ROLE_TO_NATIVE_TAG: Record<string, string> = {
  main: 'main',
  navigation: 'nav',
  banner: 'header',
  contentinfo: 'footer',
  complementary: 'aside',
  dialog: 'dialog',
  alertdialog: 'dialog',
  search: 'search',
  form: 'form',
  article: 'article',
  region: 'section',
}

const SNAPSHOT_REF_SYNTAX_RE = /^(?:(?:@|aria-ref=)?(e\d+)|\[(e\d+)\])$/

/** A new observation is required. Polling or falling back to CSS could target a different element. */
export class SnapshotRefError extends Error {}

export function isSnapshotRefSyntax(target: string): boolean {
  return SNAPSHOT_REF_SYNTAX_RE.test(target.trim())
}

/**
 * Expands a snapshot `--scope` selector into ordered CSS candidates so bare HTML landmark
 * tags (e.g. `main`, `nav`, `dialog`) fall back to their ARIA role equivalents on SPAs
 * that render `<div role="main">` instead of semantic `<main>`.
 */
export function buildScopeSelectors(scope: string): string[] {
  const trimmed = scope.trim()
  const roleMatch = /^role=([a-z0-9_-]+)$/i.exec(trimmed)
  if (roleMatch) {
    const role = roleMatch[1].toLowerCase()
    const nativeTag = SCOPE_ROLE_TO_NATIVE_TAG[role] ?? role
    return [`[role="${role}"], ${nativeTag}`]
  }
  const lower = trimmed.toLowerCase()
  const landmarkSelectors = SCOPE_LANDMARK_TAG_SELECTORS[lower]
  if (landmarkSelectors) {
    return [...landmarkSelectors]
  }
  return [trimmed]
}

/**
 * Per-tab stateful Accessibility Snapshot engine with ref registry and diff history.
 */
export class SnapshotEngine {
  private lastFullSnapshot = new Map<string, string>()
  private refMaps = new Map<number, TabRefs>()
  private refCounters = new Map<number, number>()
  private lastTabUrls = new Map<number, string>()
  private mainFrameIds = new Map<number, string>()
  private documents = new Map<number, object>()

  observeDocument(tabId: number): () => void {
    const current = this.documents.get(tabId) ?? {}
    this.documents.set(tabId, current)
    return () => {
      if (current !== this.documents.get(tabId)) {
        throw new SnapshotRefError('The document changed during observation. Take a fresh snapshot before acting.')
      }
    }
  }

  private tabRefs(tabId: number): TabRefs {
    let refs = this.refMaps.get(tabId)
    if (!refs) this.refMaps.set(tabId, refs = new TabRefs())
    return refs
  }

  private mergeTabRefs(tabId: number, newRefs: Record<string, RefTarget>, nextRefIndex: number, text: string): void {
    this.tabRefs(tabId).merge(newRefs, text)
    const prevCounter = this.refCounters.get(tabId) ?? 1
    this.refCounters.set(tabId, Math.max(prevCounter, nextRefIndex))
  }

  private async resolveScope(
    session: TabCDPSession,
    scope: string,
    frame?: ResolvedFrameContext,
  ): Promise<number> {
    const trimmedScope = scope.trim()
    const existingRef = this.getRef(session.tabId, trimmedScope)
    if (existingRef) {
      if (existingRef.sessionId !== frame?.sessionId ||
        (frame?.frameId && existingRef.frameId && existingRef.frameId !== frame.frameId)) {
        throw new Error(`Snapshot scope ref belongs to a different frame: ${scope}`)
      }
      return existingRef.backendDOMNodeId
    }
    if (isSnapshotRefSyntax(trimmedScope)) {
      throw new Error(`Unknown or expired snapshot scope ref "${scope}". Take a fresh snapshot to get updated refs.`)
    }
    const selectors = buildScopeSelectors(trimmedScope)
    const route = { sessionId: frame?.sessionId }
    const found = await session.send<{ result?: { objectId?: string } }>('Runtime.evaluate', {
      expression: `(() => {
        const selectors = ${JSON.stringify(selectors)};
        if (selectors.length) {
          try {
            const fast = document.querySelector(selectors[0]);
            if (fast) return fast;
          } catch {}
        }
        const roots = [];
        const queue = [document];
        while (queue.length) {
          const root = queue.shift();
          roots.push(root);
          for (const el of root.querySelectorAll('*')) {
            if (el.shadowRoot) queue.push(el.shadowRoot);
          }
        }
        for (const sel of selectors) {
          for (const root of roots) {
            try {
              const hit = root.querySelector(sel);
              if (hit) return hit;
            } catch {}
          }
        }
        return null;
      })()`,
      ...(frame?.contextId !== undefined ? { contextId: frame.contextId } : {}),
    }, route)
    const objectId = found.result?.objectId
    if (!objectId) throw new Error(`Snapshot scope selector not found: ${scope}`)
    try {
      const desc = await session.send<{ node: { backendNodeId: number } }>('DOM.describeNode', { objectId }, route)
      return desc.node.backendNodeId
    } finally {
      await session.send('Runtime.releaseObject', { objectId }, route).catch(() => {})
    }
  }

  private async detectPortalDialogOverlay(
    session: TabCDPSession,
    frame?: ResolvedFrameContext,
  ): Promise<{ role: string; label: string } | null> {
    const route = { sessionId: frame?.sessionId }
    const res = await session
      .send<{ result?: { value?: { found?: boolean; role?: string; label?: string } | null } }>(
        'Runtime.evaluate',
        {
          expression: `(() => {
            const sel = '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open]';
            const checkRoot = (root) => {
              const nodes = root.querySelectorAll(sel);
              for (const el of nodes) {
                const st = window.getComputedStyle(el);
                if (!st || st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) continue;
                const r = el.getBoundingClientRect();
                if (r.width > 10 && r.height > 10) {
                  const rawLabel = (el.getAttribute('aria-label') || '').trim();
                  return {
                    found: true,
                    role: el.getAttribute('role') || el.tagName.toLowerCase(),
                    label: rawLabel.slice(0, 60),
                  };
                }
              }
              return null;
            };
            const direct = checkRoot(document);
            if (direct) return direct;
            const queue = [document];
            while (queue.length) {
              const root = queue.shift();
              for (const el of root.querySelectorAll('*')) {
                if (el.shadowRoot) {
                  const hit = checkRoot(el.shadowRoot);
                  if (hit) return hit;
                  queue.push(el.shadowRoot);
                }
              }
            }
            return { found: false };
          })()`,
          returnByValue: true,
          ...(frame?.contextId !== undefined ? { contextId: frame.contextId } : {}),
        },
        route,
      )
      .catch(() => null)
    const val = res?.result?.value
    if (val && val.found === true) {
      return { role: val.role || 'dialog', label: val.label || '' }
    }
    return null
  }

  private async scopeDescendants(
    session: TabCDPSession,
    nodes: RawAXNode[],
    scopeBackendNodeId?: number,
    sessionId?: string,
  ): Promise<Set<number> | undefined> {
    if (scopeBackendNodeId === undefined || nodes.some((n) => n.backendDOMNodeId === scopeBackendNodeId)) return undefined
    type DomDescNode = { backendNodeId?: number; children?: DomDescNode[]; shadowRoots?: DomDescNode[] }
    const desc = await session.send<{ node?: DomDescNode }>('DOM.describeNode', {
      backendNodeId: scopeBackendNodeId,
      depth: 4,
      pierce: true,
    }, { sessionId }).catch(() => null)
    if (!desc?.node) return undefined
    const axBackendIds = new Set(nodes.map((n) => n.backendDOMNodeId).filter((id): id is number => id !== undefined))
    const matched = new Set<number>()
    const walk = (node: DomDescNode): void => {
      if (node.backendNodeId && node.backendNodeId !== scopeBackendNodeId && axBackendIds.has(node.backendNodeId)) {
        matched.add(node.backendNodeId)
        return
      }
      for (const sr of node.shadowRoots ?? []) walk(sr)
      for (const child of node.children ?? []) walk(child)
    }
    walk(desc.node)
    return matched.size ? matched : undefined
  }

  async capture(session: TabCDPSession, options: SnapshotOptions = {}): Promise<SnapshotResult> {
    // A scoped ref carries its own CDP route, including ordinary frames inside an OOPIF.
    const scopeRef = options.scope ? this.getRef(session.tabId, options.scope) : undefined
    if (!options.frame && scopeRef && (scopeRef.sessionId || (scopeRef.frameId && scopeRef.frameId !== this.mainFrameIds.get(session.tabId)))) {
      return this.capture(session, { ...options, frame: scopeRef.frameId ?? scopeRef.sessionId })
    }
    await Promise.all([session.ensureBaseDomains(), session.enableDomain('Accessibility').catch(() => {})])

    const checkDocument = this.observeDocument(session.tabId)
    const metaPromise = session.send<{
      result?: {
        value?: {
          url: string
          title: string
          vw: number
          vh: number
          scrollX: number
          scrollY: number
          scrollHeight: number
        }
      }
    }>('Runtime.evaluate', {
      expression: `({
        url: location.href,
        title: document.title,
        vw: window.innerWidth,
        vh: window.innerHeight,
        scrollX: Math.round(window.scrollX || document.documentElement.scrollLeft || 0),
        scrollY: Math.round(window.scrollY || document.documentElement.scrollTop || 0),
        scrollHeight: Math.round(document.documentElement.scrollHeight || document.body?.scrollHeight || 0),
      })`,
      returnByValue: true,
    })

    // Single-frame targeted snapshot (supports cross-origin OOPIF and same-origin iframes)
    if (options.frame) {
      const [meta, targetFrame] = await Promise.all([metaPromise, session.resolveFrame(options.frame)])
      const m = meta.result?.value
      const url = m?.url ?? ''
      const title = m?.title ?? ''
      if (!targetFrame) {
        throw new Error(`Snapshot frame not found: ${options.frame}`)
      }
      if (targetFrame.sessionId) await session.ensureChildAccessibility(targetFrame.sessionId)
      const route = { sessionId: targetFrame.sessionId }
      const [frameRes, scopeBackendNodeId] = await Promise.all([
        session.send<{ nodes: RawAXNode[] }>(
          'Accessibility.getFullAXTree',
          targetFrame.frameId ? { frameId: targetFrame.frameId } : {},
          route,
        ),
        options.scope ? this.resolveScope(session, options.scope, targetFrame) : Promise.resolve(undefined),
      ])
      const nodes = frameRes.nodes ?? []
      const scopeBackendNodeIds = await this.scopeDescendants(session, nodes, scopeBackendNodeId, targetFrame.sessionId)
      checkDocument()
      const formatted = formatAXTree(nodes, {
        sessionId: targetFrame.sessionId,
        frameId: targetFrame.frameId,
        includeText: options.includeText,
        interactiveOnly: options.interactiveOnly,
        maxDepth: options.maxDepth,
        scopeBackendNodeId,
        scopeBackendNodeIds,
        // Allocate after the final await so concurrent captures cannot reuse a ref for another frame.
        startingRefIndex: this.refCounters.get(session.tabId) ?? 1,
        existingRefByBackendKey: this.tabRefs(session.tabId).byBackend,
      })

      const frameHeader = `URL: ${url}${title ? ` | Title: ${title}` : ''} | Frame: ${cleanText(targetFrame.url || options.frame, 120)}`
      let frameEmptyMsg = '(empty frame accessibility tree)'
      if (formatted.lines.length === 0 && options.scope && !/dialog/i.test(options.scope)) {
        const dialog = await this.detectPortalDialogOverlay(session, targetFrame)
        if (dialog) {
          const desc = dialog.label ? `"${dialog.label}"` : dialog.role
          frameEmptyMsg += `\nHint: A visible dialog/modal overlay (${desc}) is open outside scope "${options.scope}". Try --scope "[role=dialog]" or omit --scope.`
        }
      }
      const frameFullText = `${frameHeader}\n\n${formatted.lines.join('\n') || frameEmptyMsg}`
      checkDocument()
      const presented = presentSnapshot(frameFullText, options)
      this.mergeTabRefs(session.tabId, formatted.refs, formatted.nextRefIndex, presented.text)
      return {
        url: targetFrame.url || url,
        title,
        ...presented,
        isDiff: false,
        totalRefs: Object.keys(formatted.refs).length,
        refs: formatted.refs,
      }
    }

    // Kick off main AXTree + optional DOMSnapshot + optional OOPIF child AXTrees concurrently with meta & scope resolution!
    const domSnapPromise: Promise<RawDOMSnapshot | null> = options.viewportOnly
      ? session
          .send<RawDOMSnapshot>('DOMSnapshot.captureSnapshot', { computedStyles: [] })
          .catch(() => null)
      : Promise.resolve(null)
    const mainAxPromise = session.send<{ nodes: RawAXNode[] }>('Accessibility.getFullAXTree')

    // Frame identity and CDP routing are separate: one OOPIF session can own several documents.
    const frameResultsPromise = (async () => {
      if (options.includeIframes === false || options.scope) return []
      const frames = await session.listFrames()
      const framesById = new Map(frames.map((frame) => [frame.frameId, frame]))
      const subFrames = [...framesById.values()].filter((frame) => frame.parentId !== undefined || frame.sessionId)
      const accessibilityBySession = new Map(
        [...new Set(subFrames.map((frame) => frame.sessionId).filter((id): id is string => Boolean(id)))]
          .map((id) => [id, session.ensureChildAccessibility(id)]),
      )
      const visibilityBySession = new Map<string, Promise<Set<number> | undefined>>()
      const childVisibility = (sessionId: string): Promise<Set<number> | undefined> => {
        let pending = visibilityBySession.get(sessionId)
        if (!pending) {
          pending = (async () => {
            const [snap, vp] = await Promise.all([
              session.send<RawDOMSnapshot>('DOMSnapshot.captureSnapshot', { computedStyles: [] }, { sessionId }).catch(() => null),
              session.send<{ result?: { value?: { vw: number; vh: number; scrollX: number; scrollY: number } } }>(
                'Runtime.evaluate',
                { expression: '({ vw: window.innerWidth, vh: window.innerHeight, scrollX: Math.round(window.scrollX || 0), scrollY: Math.round(window.scrollY || 0) })', returnByValue: true },
                { sessionId },
              ).catch(() => null),
            ])
            const viewport = vp?.result?.value
            return viewport?.vw && viewport?.vh ? extractVisibleBackendIds(snap, viewport) : undefined
          })()
          visibilityBySession.set(sessionId, pending)
        }
        return pending
      }
      return Promise.all(subFrames.map(async (frame) => {
        const parentSessionId = frame.parentId ? framesById.get(frame.parentId)?.sessionId : undefined
        try {
          if (frame.sessionId) await accessibilityBySession.get(frame.sessionId)
          const [result, visibleBackendNodeIds, owner] = await Promise.all([
            session.send<{ nodes: RawAXNode[] }>('Accessibility.getFullAXTree', { frameId: frame.frameId }, { sessionId: frame.sessionId }),
            options.viewportOnly && frame.sessionId ? childVisibility(frame.sessionId) : Promise.resolve(undefined),
            options.viewportOnly && frame.parentId
              ? session.send<{ backendNodeId?: number }>('DOM.getFrameOwner', { frameId: frame.frameId }, { sessionId: parentSessionId }).catch(() => null)
              : Promise.resolve(null),
          ])
          return { frame, nodes: result.nodes ?? [], visibleBackendNodeIds, ownerBackendNodeId: owner?.backendNodeId }
        } catch {
          return { frame, nodes: [] as RawAXNode[], visibleBackendNodeIds: undefined, ownerBackendNodeId: undefined }
        }
      }))
    })()

    const scopePromise = options.scope ? this.resolveScope(session, options.scope) : Promise.resolve(undefined)
    const [meta, rawDomSnap, mainRes, scopeBackendNodeId, frameResults] = await Promise.all([
      metaPromise,
      domSnapPromise,
      mainAxPromise,
      scopePromise,
      frameResultsPromise,
    ])

    const m = meta.result?.value
    const url = m?.url ?? ''
    const title = m?.title ?? ''
    const scrollInfo =
      m && m.scrollHeight > m.vh + 20
        ? ` | Viewport: ${m.vw}x${m.vh} | Scroll: ${m.scrollY}/${m.scrollHeight}px (${Math.min(100, Math.round(((m.scrollY + m.vh) / m.scrollHeight) * 100))}%)`
        : m?.vw
          ? ` | Viewport: ${m.vw}x${m.vh}`
          : ''

    const visibleBackendNodeIds =
      options.viewportOnly && m?.vw && m?.vh
        ? extractVisibleBackendIds(rawDomSnap, {
            vw: m.vw,
            vh: m.vh,
            scrollX: m.scrollX ?? 0,
            scrollY: m.scrollY ?? 0,
          })
        : undefined

    const mainNodes = mainRes.nodes ?? []
    if (mainNodes[0]?.frameId) this.mainFrameIds.set(session.tabId, mainNodes[0].frameId)

    // Shadow hosts and generic wrappers can be absent from the AX tree.
    const scopeBackendNodeIds = await this.scopeDescendants(session, mainNodes, scopeBackendNodeId)

    checkDocument()
    // A detached document's refs must never be reassigned. An agent may still
    // hold them even after another caller takes a snapshot of the new page.
    const prevUrl = this.lastTabUrls.get(session.tabId)
    let existingRefLookup = this.tabRefs(session.tabId).byBackend
    if (!options.scope && !options.viewportOnly && prevUrl && url && prevUrl !== url && existingRefLookup.size > 0) {
      let hasOverlap = false
      for (const n of mainNodes) {
        if (n.backendDOMNodeId && existingRefLookup.has(`:${n.backendDOMNodeId}`)) {
          hasOverlap = true
          break
        }
      }
      if (!hasOverlap) {
        this.refMaps.delete(session.tabId)
        existingRefLookup = new Map()
      }
    }
    if (url) this.lastTabUrls.set(session.tabId, url)
    const startingRefIndex = this.refCounters.get(session.tabId) ?? 1

    const visitedBackendKeys = new Set<string>()
    const mainFormatted = formatAXTree(mainNodes, {
      visitedBackendKeys,
      includeText: options.includeText,
      interactiveOnly: options.interactiveOnly,
      maxDepth: options.maxDepth,
      scopeBackendNodeId,
      scopeBackendNodeIds,
      visibleBackendNodeIds,
      startingRefIndex,
      existingRefByBackendKey: existingRefLookup,
    })

    const allLines = [...mainFormatted.lines]
    const allRefs: Record<string, RefTarget> = { ...mainFormatted.refs }
    let nextRef = mainFormatted.nextRefIndex

    const frameResultById = new Map(frameResults.map((result) => [result.frame.frameId, result]))
    const frameIsVisible = (frame: FrameInfo, seen = new Set<string>()): boolean => {
      if (!options.viewportOnly || !frame.parentId || seen.has(frame.frameId)) return true
      seen.add(frame.frameId)
      const result = frameResultById.get(frame.frameId)
      const parent = frameResultById.get(frame.parentId)
      if (parent && !frameIsVisible(parent.frame, seen)) return false
      const parentVisibleIds = parent?.frame.sessionId ? parent.visibleBackendNodeIds : visibleBackendNodeIds
      return !result?.ownerBackendNodeId || !parentVisibleIds || parentVisibleIds.has(result.ownerBackendNodeId)
    }

    // Render each document once even when Chromium embeds its AX nodes in an ancestor response.
    for (const { frame, nodes, visibleBackendNodeIds: frameVisibleIds } of frameResults) {
      if (!nodes.length || !frameIsVisible(frame)) continue
      const formatted = formatAXTree(nodes, {
        sessionId: frame.sessionId,
        frameId: frame.frameId,
        includeText: options.includeText,
        interactiveOnly: options.interactiveOnly,
        maxDepth: options.maxDepth,
        visibleBackendNodeIds: frame.sessionId ? frameVisibleIds : visibleBackendNodeIds,
        visitedBackendKeys,
        startingRefIndex: nextRef,
        existingRefByBackendKey: existingRefLookup,
      })
      if (formatted.lines.length > 0) {
        allLines.push(`- iframe "${cleanText(frame.url || frame.frameId, 100)}":`)
        for (const line of formatted.lines) allLines.push(`  ${line}`)
        Object.assign(allRefs, formatted.refs)
        nextRef = formatted.nextRefIndex
      }
    }

    const modeFlags: string[] = []
    if (options.interactiveOnly) modeFlags.push('interactive')
    if (options.viewportOnly) modeFlags.push('viewport')
    if (options.scope) modeFlags.push(`scope=${cleanText(options.scope, 40)}`)
    const modeLabel = modeFlags.length ? ` | Mode: ${modeFlags.join(',')}` : ''
    const headerLine = `URL: ${url}${title ? ` | Title: ${title}` : ''}${scrollInfo}${modeLabel}`
    let emptyMsg = options.viewportOnly
      ? '(no visible elements in current viewport — try scrolling or disabling viewportOnly)'
      : options.interactiveOnly
        ? '(no interactive elements)'
        : '(empty accessibility tree)'
    if (allLines.length === 0 && options.scope && !/dialog/i.test(options.scope)) {
      const dialog = await this.detectPortalDialogOverlay(session)
      if (dialog) {
        const desc = dialog.label ? `"${dialog.label}"` : dialog.role
        emptyMsg += `\nHint: A visible dialog/modal overlay (${desc}) is open outside scope "${options.scope}". Try --scope "[role=dialog]" or omit --scope.`
      }
    }

    checkDocument()
    const rawFullText = `${headerLine}\n\n${allLines.join('\n') || emptyMsg}`
    const snapshotCacheKey = `${session.tabId}:${options.interactiveOnly ? 'interactive' : 'full'}${options.viewportOnly ? ':vp' : ''}`
    const prevFull = this.lastFullSnapshot.get(snapshotCacheKey)
    if (!options.scope) {
      this.lastFullSnapshot.set(snapshotCacheKey, rawFullText)
    }

    const showDiff = options.showDiffSinceLastCall ?? (options.search === undefined && !options.scope)
    // If a previous tree exceeded the ref cache, a diff would compare thousands
    // of newly allocated IDs even when the page itself has not changed.
    const totalRefs = Object.keys(allRefs).length
    const output = showDiff && prevFull !== undefined && totalRefs <= MAX_REFS_PER_TAB
      ? computeDiffIfShorter(prevFull, rawFullText, headerLine)
      : { text: rawFullText, isDiff: false }

    const presented = presentSnapshot(output.text, options)
    this.mergeTabRefs(session.tabId, allRefs, nextRef, presented.text)
    return {
      url,
      title,
      ...presented,
      isDiff: output.isDiff,
      totalRefs,
      refs: allRefs,
    }
  }

  getRef(tabId: number, ref: string): RefTarget | undefined {
    const match = SNAPSHOT_REF_SYNTAX_RE.exec(ref.trim())
    return match ? this.refMaps.get(tabId)?.entries.get(match[1] ?? match[2]) : undefined
  }

  getAllRefs(tabId: number): Record<string, RefTarget> {
    return Object.fromEntries(this.refMaps.get(tabId)?.entries ?? [])
  }

  /**
   * Registers a resolved element into the tab's ref map (reusing an existing `[eN]` ref if
   * the same `backendDOMNodeId` + `sessionId` is already tracked) without clobbering existing refs.
   */
  registerRef(tabId: number, entry: Omit<RefTarget, 'ref'>): string {
    const refs = this.tabRefs(tabId)
    const previous = refs.byBackend.get(backendKey(entry))
    const index = this.refCounters.get(tabId) ?? 1
    const ref = previous ?? `e${index}`
    if (!previous) this.refCounters.set(tabId, index + 1)
    // A find can have less precise frame metadata than a previous AX observation.
    refs.add(refs.entries.get(ref) ?? { ...entry, ref })
    refs.trim()
    return ref
  }

  /** A page reload can keep the same URL and reuse backend node IDs. Keep
   * the public counter monotonic until this tab's session is disposed. */
  documentChanged(tabId: number): void {
    this.documents.delete(tabId)
    this.lastFullSnapshot.delete(`${tabId}:full`)
    this.lastFullSnapshot.delete(`${tabId}:interactive`)
    this.lastFullSnapshot.delete(`${tabId}:full:vp`)
    this.lastFullSnapshot.delete(`${tabId}:interactive:vp`)
    this.refMaps.delete(tabId)
    this.lastTabUrls.delete(tabId)
    this.mainFrameIds.delete(tabId)
  }

  clearTab(tabId: number): void {
    this.documentChanged(tabId)
    this.refCounters.delete(tabId)
  }
}
