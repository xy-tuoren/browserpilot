import { createTwoFilesPatch } from 'diff'
import type { FrameInfo, RefTarget, SnapshotOptions, SnapshotResult } from '@browserpilot/protocol'
import type { ResolvedFrameContext, TabCDPSession } from './cdp-client.js'

export interface RawAXValue {
  type?: string
  value?: unknown
}

export interface RawAXProperty {
  name: string
  value: RawAXValue
}

export interface RawAXNode {
  nodeId: string
  ignored?: boolean
  role?: RawAXValue
  name?: RawAXValue
  value?: RawAXValue
  description?: RawAXValue
  properties?: RawAXProperty[]
  childIds?: string[]
  backendDOMNodeId?: number
  frameId?: string
}

const INTERACTIVE_ROLES = new Set([
  'link',
  'button',
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'option',
  'checkbox',
  'radio',
  'switch',
  'slider',
  'spinbutton',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'treeitem',
  'gridcell',
  'summary',
])

const LANDMARK_AND_STRUCTURE_ROLES = new Set([
  'RootWebArea',
  'WebArea',
  'banner',
  'navigation',
  'main',
  'complementary',
  'contentinfo',
  'region',
  'form',
  'search',
  'dialog',
  'alertdialog',
  'alert',
  'status',
  'article',
  'heading',
  'list',
  'listitem',
  'table',
  'row',
  'cell',
  'columnheader',
  'rowheader',
  'tablist',
  'tabpanel',
  'menu',
  'menubar',
  'toolbar',
  'tree',
  'img',
  'figure',
  'blockquote',
  'code',
  'Iframe',
  'iframe',
])

const CONTAINER_LANDMARK_ROLES = new Set([
  'banner',
  'navigation',
  'main',
  'complementary',
  'contentinfo',
  'region',
  'form',
  'search',
  'dialog',
  'alertdialog',
  'tablist',
  'tabpanel',
  'menu',
  'menubar',
  'toolbar',
  'Iframe',
  'iframe',
])

// Leaf-only text layout artifacts that never contain semantic descendants.
// LayoutTable / LayoutTableRow / LayoutTableCell are intentionally NOT skipped here —
// they flatten transparently via the non-meaningful wrapper branch so table-layout sites
// (e.g. Hacker News, legacy enterprise ERPs, email portals) still expose all child controls.
const SKIPPED_ROLES = new Set(['InlineTextBox', 'LineBreak'])

const LEAF_LABELED_ROLES = new Set([
  'link',
  'button',
  'heading',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'checkbox',
  'radio',
  'switch',
  'textbox',
  'searchbox',
  'combobox',
])

function getProp(node: RawAXNode, name: string): unknown {
  const prop = node.properties?.find((p) => p.name === name)
  return prop?.value?.value
}

function normalizeWs(raw: unknown): string {
  if (raw === undefined || raw === null) return ''
  return String(raw).replace(/\s+/g, ' ').trim()
}

function cleanText(raw: unknown, maxLen: number = 140): string {
  const s = normalizeWs(raw)
  if (!s) return ''
  if (s.length <= maxLen) return s
  return `${s.slice(0, maxLen - 1)}…`
}

export interface FormatAXTreeOptions {
  sessionId?: string
  /** Document frame used when CDP only includes frameId on the AX root. */
  frameId?: string
  /** Shared across frame trees to avoid rendering nodes already included by a parent tree. */
  visitedBackendKeys?: Set<string>
  includeText?: boolean
  interactiveOnly?: boolean
  maxDepth?: number
  startingRefIndex?: number
  /** Optional map of `${sessionId ?? ''}:${backendDOMNodeId}` -> existing `eN` ref for stable ref reuse across snapshots. */
  existingRefByBackendKey?: Map<string, string>
  scopeBackendNodeId?: number
  scopeBackendNodeIds?: Set<number>
  visibleBackendNodeIds?: Set<number>
}

export interface FormattedAXTree {
  lines: string[]
  refs: Record<string, RefTarget>
  nextRefIndex: number
  skippedOffscreen?: number
}

/**
 * Pure function converting Chromium CDP Accessibility.getFullAXTree nodes into a compact,
 * LLM-friendly hierarchical snapshot with deterministic short refs (`e1`, `e2`, ...).
 */
export function formatAXTree(nodes: RawAXNode[], options: FormatAXTreeOptions = {}): FormattedAXTree {
  const interactiveOnly = options.interactiveOnly === true
  const includeText = interactiveOnly ? false : (options.includeText ?? true)
  const maxDepth = options.maxDepth ?? 40
  const visibleSet = options.visibleBackendNodeIds
  let refCounter = options.startingRefIndex ?? 1
  let emittedRefCount = 0
  let skippedOffscreen = 0
  const refs: Record<string, RefTarget> = {}
  const lines: string[] = []

  if (!nodes.length) {
    return { lines, refs, nextRefIndex: refCounter, skippedOffscreen }
  }

  const nodeMap = new Map<string, RawAXNode>()
  for (const n of nodes) {
    nodeMap.set(n.nodeId, n)
  }

  let startNodes: RawAXNode[] = [nodes[0]]
  if (options.scopeBackendNodeId !== undefined) {
    const direct = nodes.find((n) => n.backendDOMNodeId === options.scopeBackendNodeId)
    if (direct) {
      startNodes = [direct]
    } else if (options.scopeBackendNodeIds && options.scopeBackendNodeIds.size > 0) {
      startNodes = nodes.filter(
        (n) => n.backendDOMNodeId !== undefined && options.scopeBackendNodeIds!.has(n.backendDOMNodeId),
      )
      if (!startNodes.length) {
        return { lines, refs, nextRefIndex: refCounter, skippedOffscreen }
      }
    } else {
      return { lines, refs, nextRefIndex: refCounter, skippedOffscreen }
    }
  }

  const visited = new Set<string>()
  const treeBackendKeys = new Set<string>()

  function renderNode(
    node: RawAXNode,
    depth: number,
    parentName: string,
    parentLeafText: string,
    ancestorVisible: boolean,
    parentFrameId?: string,
  ): void {
    if (depth > maxDepth || visited.has(node.nodeId)) return
    visited.add(node.nodeId)
    const backendKey = node.backendDOMNodeId === undefined ? undefined : `${options.sessionId ?? ''}:${node.backendDOMNodeId}`
    if (backendKey && options.visitedBackendKeys?.has(backendKey)) return
    if (backendKey && options.visitedBackendKeys) treeBackendKeys.add(backendKey)
    const frameId = node.frameId ?? parentFrameId

    const role = String(node.role?.value ?? '')
    if (SKIPPED_ROLES.has(role)) return

    const children = (node.childIds ?? [])
      .map((id) => nodeMap.get(id))
      .filter((c): c is RawAXNode => Boolean(c))

    const selfVisible = !visibleSet
      ? true
      : node.backendDOMNodeId !== undefined
        ? visibleSet.has(node.backendDOMNodeId)
        : ancestorVisible

    if (node.ignored) {
      for (const child of children) renderNode(child, depth, parentName, parentLeafText, selfVisible, frameId)
      return
    }

    const fullRawName = normalizeWs(node.name?.value)
    const name = cleanText(fullRawName)
    const value = cleanText(node.value?.value, 100)
    const isInteractive = INTERACTIVE_ROLES.has(role) || getProp(node, 'focusable') === true

    // Root container: recurse transparently
    if (role === 'RootWebArea' || role === 'WebArea') {
      for (const child of children) renderNode(child, depth, name, '', false, frameId)
      return
    }

    // Static text: skip when already represented inside a parent accessible name or split highlight fragment
    if (role === 'StaticText') {
      if (!includeText || !name || name === parentName) return
      if (parentLeafText && parentLeafText.includes(fullRawName)) return
      if (visibleSet && !selfVisible && !ancestorVisible) {
        skippedOffscreen++
        return
      }
      lines.push(`${'  '.repeat(depth)}- text: "${name}"`)
      return
    }

    // Transparent generic / structural wrappers (in interactiveOnly mode, non-container prose/list/table wrappers flatten transparently)
    const isMeaningful = interactiveOnly
      ? isInteractive || CONTAINER_LANDMARK_ROLES.has(role)
      : isInteractive || LANDMARK_AND_STRUCTURE_ROLES.has(role)
    if (!isMeaningful) {
      for (const child of children) renderNode(child, depth, parentName, parentLeafText, selfVisible, frameId)
      return
    }

    // In viewportOnly mode, leaf interactive/content nodes outside viewport are skipped (unless they have visible descendants)
    const isLeafLike = isInteractive || LEAF_LABELED_ROLES.has(role) || role === 'img' || role === 'cell' || role === 'row'
    if (visibleSet && isLeafLike && !selfVisible && children.length === 0) {
      skippedOffscreen++
      return
    }

    // Skip empty containers with no name and no rendered children
    const lineStartIndex = lines.length
    const refsStartIndex = refCounter
    const emittedRefsStart = emittedRefCount
    const indent = '  '.repeat(depth)

    let assignedRef: string | null = null
    let allocatedNewRef = false
    let refPrefix = ''
    if (isInteractive && node.backendDOMNodeId && (!visibleSet || selfVisible)) {
      const backendKey = `${options.sessionId ?? ''}:${node.backendDOMNodeId}`
      const reusedRef = options.existingRefByBackendKey?.get(backendKey)
      const ref = reusedRef ?? `e${refCounter++}`
      allocatedNewRef = !reusedRef
      assignedRef = ref
      emittedRefCount++
      refs[ref] = {
        ref,
        backendDOMNodeId: node.backendDOMNodeId,
        frameId,
        sessionId: options.sessionId,
        role,
        name,
      }
      refPrefix = `[${ref}] `
    }

    const attrs: string[] = []
    const level = getProp(node, 'level')
    if (role === 'heading' && typeof level === 'number') attrs.push(`level=${level}`)
    if (value && value !== name) attrs.push(`value="${value}"`)

    const checked = getProp(node, 'checked')
    if (checked === 'true' || checked === true) attrs.push('checked')
    else if (checked === 'mixed') attrs.push('checked=mixed')

    const selected = getProp(node, 'selected')
    if (selected === true) attrs.push('selected')

    const expanded = getProp(node, 'expanded')
    if (expanded === true) attrs.push('expanded=true')
    else if (expanded === false) attrs.push('expanded=false')

    const disabled = getProp(node, 'disabled')
    if (disabled === true) attrs.push('disabled')

    const required = getProp(node, 'required')
    if (required === true) attrs.push('required')

    const urlProp = getProp(node, 'url')
    if (typeof urlProp === 'string' && urlProp && role === 'link') {
      attrs.push(`url="${cleanText(urlProp, 80)}"`)
    }

    const namePart = name ? ` "${name}"` : ''
    const attrPart = attrs.length > 0 ? ` (${attrs.join(', ')})` : ''
    lines.push(`${indent}- ${refPrefix}${role}${namePart}${attrPart}`)

    // Recurse children (suppress duplicate/split StaticText fragments already covered by leaf-labeled ancestor)
    const nextLeafText = fullRawName && LEAF_LABELED_ROLES.has(role) ? fullRawName : parentLeafText
    for (const child of children) {
      renderNode(child, depth + 1, name || parentName, nextLeafText, selfVisible, frameId)
    }

    // In viewportOnly mode, drop offscreen nodes that ended up with no rendered visible descendants
    if (visibleSet && !selfVisible && lines.length === lineStartIndex + 1) {
      lines.pop()
      if (assignedRef) {
        delete refs[assignedRef]
        emittedRefCount--
        if (allocatedNewRef) refCounter = refsStartIndex
      }
      skippedOffscreen++
      return
    }

    // In interactiveOnly mode, drop any container landmark that enclosed zero interactive elements
    // (must compare emittedRefCount, not refCounter, because reused refs do not increment refCounter)
    if (interactiveOnly && !isInteractive && emittedRefCount === emittedRefsStart) {
      lines.length = lineStartIndex
      return
    }

    // Prune completely empty non-interactive landmark containers
    if (!isInteractive && !name && attrs.length === 0 && lines.length === lineStartIndex + 1) {
      lines.pop()
    }
  }

  for (const start of startNodes) {
    renderNode(start, 0, '', '', false, options.frameId ?? nodes[0]?.frameId)
  }
  for (const key of treeBackendKeys) options.visitedBackendKeys?.add(key)
  return { lines, refs, nextRefIndex: refCounter, skippedOffscreen }
}

export function filterSnapshotLines(fullText: string, search: string | RegExp, maxMatches = 40): string {
  const allLines = fullText.split('\n')
  const header = allLines[0]?.startsWith('URL:') ? allLines[0] : ''
  const body = header ? allLines.slice(1) : allLines
  let regex: RegExp
  if (search instanceof RegExp) {
    regex = search
  } else {
    try {
      regex = new RegExp(search, 'i')
    } catch {
      regex = new RegExp(escapeRegex(search), 'i')
    }
  }

  const matchedIndices = new Set<number>()
  let count = 0
  for (let i = 0; i < body.length; i++) {
    if (regex.test(body[i])) {
      count++
      if (count > maxMatches) break
      for (let ctx = Math.max(0, i - 1); ctx <= Math.min(body.length - 1, i + 1); ctx++) {
        matchedIndices.add(ctx)
      }
    }
  }

  if (matchedIndices.size === 0) {
    return `${header ? `${header}\n` : ''}No matches found for ${String(search)}`
  }

  const sorted = Array.from(matchedIndices).sort((a, b) => a - b)
  const out: string[] = []
  if (header) out.push(header, '')
  let prev = -2
  for (const idx of sorted) {
    if (prev >= 0 && idx > prev + 1) out.push('...')
    out.push(body[idx])
    prev = idx
  }
  if (count > maxMatches) {
    out.push(`... (${count - maxMatches}+ more matches omitted)`)
  }
  return out.join('\n')
}

export function computeDiffIfShorter(prevText: string, nextText: string, headerLine: string): { text: string; isDiff: boolean } {
  if (prevText === nextText) {
    return {
      text: `${headerLine}\n\nNo changes since last snapshot.`,
      isDiff: true,
    }
  }

  const patch = createTwoFilesPatch('previous', 'current', prevText, nextText, '', '', { context: 2 })
  const diffBody = patch
    .split('\n')
    .filter((line) => !line.startsWith('===') && !line.startsWith('---') && !line.startsWith('+++'))
    .join('\n')
    .trim()

  const formattedDiff = `${headerLine}\n\n${diffBody}`
  if (formattedDiff.length < nextText.length) {
    return { text: formattedDiff, isDiff: true }
  }
  return { text: nextText, isDiff: false }
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

type BudgetedText = { text: string; truncated: boolean; omittedLines: number }

function limitSnapshotText(text: string, maxChars = 0): BudgetedText {
  if (!(maxChars > 0) || text.length <= maxChars) return { text, truncated: false, omittedLines: 0 }

  const limit = Math.floor(maxChars)
  const headerEnd = text.indexOf('\n')
  const header = headerEnd < 0 ? text : text.slice(0, headerEnd)
  const body = text.slice(header.length).replace(/^\n\n?/, '')
  const lines = body ? body.split('\n') : []
  const hint = limit >= 240 ? '. Narrow with scope or search' : ''
  const footer = (omitted: number) => `[Truncated: ${omitted} lines omitted${hint}]`
  const reserve = footer(lines.length).length
  if (reserve > limit) {
    return { text: limit >= '[Truncated]'.length ? '[Truncated]' : '…'.slice(0, limit), truncated: true, omittedLines: lines.length }
  }

  // A long URL or title must leave room for both the notice and the document itself.
  const available = limit - reserve - 2
  let shownHeader = header
  if (header.length > available) {
    const headerLimit = Math.floor(available / 2)
    shownHeader = headerLimit > 0 ? header.slice(0, headerLimit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…' : ''
  }
  const prefix = shownHeader ? `${shownHeader}\n\n` : ''
  let used = prefix.length + reserve
  let kept = 0
  for (const line of lines) {
    if (used + line.length + 1 > limit) break
    used += line.length + 1 // Each retained line has a newline before the footer.
    kept++
  }
  const omittedLines = lines.length - kept
  return { text: prefix + [...lines.slice(0, kept), footer(omittedLines)].join('\n'), truncated: true, omittedLines }
}

export function applyCharBudget(headerLine: string, lines: string[], maxChars: number): BudgetedText {
  return limitSnapshotText(`${headerLine}\n\n${lines.join('\n')}`, maxChars)
}

function presentSnapshot(text: string, options: SnapshotOptions): BudgetedText {
  const filtered = options.search === undefined ? text : filterSnapshotLines(text, options.search)
  return limitSnapshotText(filtered, options.maxChars)
}

interface RawDOMSnapshotDoc {
  nodes?: {
    backendNodeId?: number[]
    contentDocumentIndex?: { index?: number[]; value?: number[] }
  }
  layout?: { nodeIndex?: number[]; bounds?: number[][] }
  scrollOffsetX?: number
  scrollOffsetY?: number
  contentWidth?: number
  contentHeight?: number
}

interface RawDOMSnapshot {
  documents?: RawDOMSnapshotDoc[]
}

function extractVisibleBackendIds(
  snap: RawDOMSnapshot | null,
  viewport: { vw: number; vh: number; scrollX: number; scrollY: number },
  marginPx = 120,
): Set<number> | undefined {
  const docs = snap?.documents
  if (!docs || docs.length === 0) return undefined

  const visible = new Set<number>()
  const visitedDocs = new Set<number>()
  // A linked document may be unvisited because its iframe (or an ancestor) is offscreen.
  // Only genuinely unlinked documents are eligible for the fallback below.
  const linkedDocs = new Set(docs.flatMap((doc) => doc.nodes?.contentDocumentIndex?.value ?? []))

  const collectDoc = (
    docIdx: number,
    viewBox: { minX: number; maxX: number; minY: number; maxY: number },
  ): void => {
    if (visitedDocs.has(docIdx)) return
    visitedDocs.add(docIdx)
    const doc = docs[docIdx]
    const backendIds = doc?.nodes?.backendNodeId
    const nodeIndices = doc?.layout?.nodeIndex
    const bounds = doc?.layout?.bounds
    if (!backendIds || !nodeIndices || !bounds) return

    // Map nodeIndex -> bounding rect for iframe contentDocument visibility checks
    const rectByNodeIndex = new Map<number, number[]>()
    for (let i = 0; i < nodeIndices.length; i++) {
      const idx = nodeIndices[i]
      const rect = bounds[i]
      if (!rect || rect.length < 4) continue
      const [x, y, w, h] = rect
      if (w <= 0 || h <= 0) continue
      rectByNodeIndex.set(idx, rect)
      const bid = backendIds[idx]
      if (!bid) continue
      if (x + w >= viewBox.minX && x <= viewBox.maxX && y + h >= viewBox.minY && y <= viewBox.maxY) {
        visible.add(bid)
      }
    }

    // Traverse same-origin sub-documents (iframes) linked via contentDocumentIndex
    const cdi = doc.nodes?.contentDocumentIndex
    if (cdi?.index && cdi?.value) {
      const len = Math.min(cdi.index.length, cdi.value.length)
      for (let i = 0; i < len; i++) {
        const ownerNodeIdx = cdi.index[i]
        const childDocIdx = cdi.value[i]
        const ownerRect = rectByNodeIndex.get(ownerNodeIdx)
        if (!ownerRect) continue
        const [ix, iy, iw, ih] = ownerRect
        // Skip sub-documents whose host iframe is completely outside the visible viewport
        if (ix + iw < viewBox.minX || ix > viewBox.maxX || iy + ih < viewBox.minY || iy > viewBox.maxY) {
          continue
        }
        const childDoc = docs[childDocIdx]
        const childScrollX = childDoc?.scrollOffsetX ?? 0
        const childScrollY = childDoc?.scrollOffsetY ?? 0
        collectDoc(childDocIdx, {
          minX: childScrollX - marginPx,
          maxX: childScrollX + iw + marginPx,
          minY: childScrollY - marginPx,
          maxY: childScrollY + ih + marginPx,
        })
      }
    }
  }

  collectDoc(0, {
    minX: viewport.scrollX - marginPx,
    maxX: viewport.scrollX + viewport.vw + marginPx,
    minY: viewport.scrollY - marginPx,
    maxY: viewport.scrollY + viewport.vh + marginPx,
  })

  // Fallback for any same-origin sub-document without a contentDocumentIndex link
  for (let d = 1; d < docs.length; d++) {
    if (visitedDocs.has(d) || linkedDocs.has(d)) continue
    const childDoc = docs[d]
    const cx = childDoc?.scrollOffsetX ?? 0
    const cy = childDoc?.scrollOffsetY ?? 0
    collectDoc(d, {
      minX: cx - marginPx,
      maxX: cx + viewport.vw + marginPx,
      minY: cy - marginPx,
      maxY: cy + viewport.vh + marginPx,
    })
  }

  return visible.size > 0 ? visible : undefined
}

const MAX_REFS_PER_TAB = 5_000

/**
 * Per-tab stateful Accessibility Snapshot engine with ref registry and diff history.
 */
const SCOPE_LANDMARK_TAG_TO_ROLE: Record<string, string> = {
  main: '[role="main"]',
  nav: '[role="navigation"]',
  header: '[role="banner"]',
  footer: '[role="contentinfo"]',
  aside: '[role="complementary"]',
  dialog: '[role="dialog"], [role="alertdialog"]',
  search: '[role="search"]',
  form: '[role="form"]',
  article: '[role="article"]',
  section: '[role="region"]',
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

const SNAPSHOT_SCOPE_REF_RE = /^(?:@|aria-ref=)?e\d+$/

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
  const roleFallback = SCOPE_LANDMARK_TAG_TO_ROLE[lower]
  if (roleFallback) {
    return [lower, roleFallback]
  }
  return [trimmed]
}

export class SnapshotEngine {
  private lastFullSnapshot = new Map<string, string>()
  private refMaps = new Map<number, Record<string, RefTarget>>()
  private refCounters = new Map<number, number>()
  private lastTabUrls = new Map<number, string>()
  private mainFrameIds = new Map<number, string>()

  private buildBackendRefLookup(tabId: number): Map<string, string> {
    const map = this.refMaps.get(tabId)
    const lookup = new Map<string, string>()
    if (!map) return lookup
    for (const [ref, entry] of Object.entries(map)) {
      if (entry.backendDOMNodeId) {
        lookup.set(`${entry.sessionId ?? ''}:${entry.backendDOMNodeId}`, ref)
      }
    }
    return lookup
  }

  private mergeTabRefs(tabId: number, newRefs: Record<string, RefTarget>, nextRefIndex: number): void {
    const prev = this.refMaps.get(tabId) ?? {}
    const merged: Record<string, RefTarget> = { ...prev, ...newRefs }
    const keys = Object.keys(merged)
    if (keys.length > MAX_REFS_PER_TAB) {
      const keep = keys.slice(keys.length - MAX_REFS_PER_TAB)
      const trimmed: Record<string, RefTarget> = {}
      for (const k of keep) trimmed[k] = merged[k]
      this.refMaps.set(tabId, trimmed)
    } else {
      this.refMaps.set(tabId, merged)
    }
    const prevCounter = this.refCounters.get(tabId) ?? 1
    this.refCounters.set(tabId, Math.max(prevCounter, nextRefIndex))
  }

  private async resolveScope(
    session: TabCDPSession,
    scope: string,
    frame?: ResolvedFrameContext,
  ): Promise<number> {
    const existingRef = this.getRef(session.tabId, scope)
    if (existingRef) {
      if (existingRef.sessionId !== frame?.sessionId ||
        (frame?.frameId && existingRef.frameId && existingRef.frameId !== frame.frameId)) {
        throw new Error(`Snapshot scope ref belongs to a different frame: ${scope}`)
      }
      return existingRef.backendDOMNodeId
    }
    if (SNAPSHOT_SCOPE_REF_RE.test(scope.trim())) {
      throw new Error(`Unknown or expired snapshot scope ref "${scope}". Take a fresh snapshot to get updated refs.`)
    }
    const selectors = buildScopeSelectors(scope)
    const route = { sessionId: frame?.sessionId }
    const found = await session.send<{ result?: { objectId?: string } }>('Runtime.evaluate', {
      expression: `(() => {
        const selectors = ${JSON.stringify(selectors)};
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
        existingRefByBackendKey: this.buildBackendRefLookup(session.tabId),
      })

      this.mergeTabRefs(session.tabId, formatted.refs, formatted.nextRefIndex)
      const frameHeader = `URL: ${url}${title ? ` | Title: ${title}` : ''} | Frame: ${cleanText(targetFrame.url || options.frame, 120)}`
      const frameFullText = `${frameHeader}\n\n${formatted.lines.join('\n') || '(empty frame accessibility tree)'}`
      return {
        url: targetFrame.url || url,
        title,
        ...presentSnapshot(frameFullText, options),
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

    // Reset per-tab ref numbering ONLY on a fresh full-page document navigation (URL changed AND
    // zero DOM backendNodeId overlap with previous refs). Within the same document (SPA mutations,
    // viewportOnly, scoped snapshots, or returnDiff), reuse existing [eN] refs for unchanged nodes
    // and assign monotonic new IDs so previously issued refs are never silently clobbered.
    const prevUrl = this.lastTabUrls.get(session.tabId)
    let existingRefLookup = this.buildBackendRefLookup(session.tabId)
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
        this.refCounters.set(session.tabId, 1)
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

    this.mergeTabRefs(session.tabId, allRefs, nextRef)

    const modeFlags: string[] = []
    if (options.interactiveOnly) modeFlags.push('interactive')
    if (options.viewportOnly) modeFlags.push('viewport')
    if (options.scope) modeFlags.push(`scope=${cleanText(options.scope, 40)}`)
    const modeLabel = modeFlags.length ? ` | Mode: ${modeFlags.join(',')}` : ''
    const headerLine = `URL: ${url}${title ? ` | Title: ${title}` : ''}${scrollInfo}${modeLabel}`
    const emptyMsg = options.viewportOnly
      ? '(no visible elements in current viewport — try scrolling or disabling viewportOnly)'
      : options.interactiveOnly
        ? '(no interactive elements)'
        : '(empty accessibility tree)'

    const rawFullText = `${headerLine}\n\n${allLines.join('\n') || emptyMsg}`
    const snapshotCacheKey = `${session.tabId}:${options.interactiveOnly ? 'interactive' : 'full'}${options.viewportOnly ? ':vp' : ''}`
    const prevFull = this.lastFullSnapshot.get(snapshotCacheKey)
    if (!options.scope) {
      this.lastFullSnapshot.set(snapshotCacheKey, rawFullText)
    }

    const showDiff = options.showDiffSinceLastCall ?? (options.search === undefined && !options.scope)
    const output = showDiff && prevFull !== undefined
      ? computeDiffIfShorter(prevFull, rawFullText, headerLine)
      : { text: rawFullText, isDiff: false }

    return {
      url,
      title,
      ...presentSnapshot(output.text, options),
      isDiff: output.isDiff,
      totalRefs: Object.keys(allRefs).length,
      refs: allRefs,
    }
  }

  getRef(tabId: number, ref: string): RefTarget | undefined {
    const clean = ref.replace(/^@/, '').replace(/^aria-ref=/, '')
    return this.refMaps.get(tabId)?.[clean]
  }

  getAllRefs(tabId: number): Record<string, RefTarget> {
    return this.refMaps.get(tabId) ?? {}
  }

  /**
   * Registers a resolved element into the tab's ref map (reusing an existing `[eN]` ref if
   * the same `backendDOMNodeId` + `sessionId` is already tracked) without clobbering existing refs.
   */
  registerRef(tabId: number, entry: Omit<RefTarget, 'ref'>): string {
    let map = this.refMaps.get(tabId)
    if (!map) {
      map = {}
      this.refMaps.set(tabId, map)
    }
    for (const [ref, existing] of Object.entries(map)) {
      if (existing.backendDOMNodeId === entry.backendDOMNodeId && existing.sessionId === entry.sessionId) {
        return ref
      }
    }
    let maxIdx = Math.max(0, (this.refCounters.get(tabId) ?? 1) - 1)
    for (const ref of Object.keys(map)) {
      const m = /^e(\d+)$/.exec(ref)
      if (m) {
        const n = Number(m[1])
        if (n > maxIdx) maxIdx = n
      }
    }
    const newRef = `e${maxIdx + 1}`
    map[newRef] = { ref: newRef, ...entry }
    this.refCounters.set(tabId, maxIdx + 2)
    return newRef
  }

  clearTab(tabId: number): void {
    this.lastFullSnapshot.delete(`${tabId}:full`)
    this.lastFullSnapshot.delete(`${tabId}:interactive`)
    this.lastFullSnapshot.delete(`${tabId}:full:vp`)
    this.lastFullSnapshot.delete(`${tabId}:interactive:vp`)
    this.refMaps.delete(tabId)
    this.refCounters.delete(tabId)
    this.lastTabUrls.delete(tabId)
    this.mainFrameIds.delete(tabId)
  }
}
