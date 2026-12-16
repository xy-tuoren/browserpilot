import { createTwoFilesPatch } from 'diff'
import { CONTROL_BAR_LABEL, type RefTarget, type SnapshotOptions } from '@browserpilot/protocol'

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

export function cleanText(raw: unknown, maxLen: number = 140): string {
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
    // Keep the extension accessible to humans without turning its live status
    // and takeover button into page content or actionable agent refs.
    if (role === 'group' && (node.name?.value === CONTROL_BAR_LABEL.zh || node.name?.value === CONTROL_BAR_LABEL.en)) return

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
    // Live regions are assertion targets, including inside nested frames. Keep action-only snapshots lean.
    const isReceipt = !interactiveOnly && (role === 'status' || role === 'alert')
    if ((isInteractive || isReceipt) && node.backendDOMNodeId && (!visibleSet || selfVisible)) {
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
      if (assignedRef) {
        delete refs[assignedRef]
        emittedRefCount--
        if (allocatedNewRef) refCounter = refsStartIndex
      }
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

export function presentSnapshot(text: string, options: SnapshotOptions): BudgetedText {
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

export interface RawDOMSnapshot {
  documents?: RawDOMSnapshotDoc[]
}

export function extractVisibleBackendIds(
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

