import type { BookmarkBatchItemInput, BookmarkBatchResult, BookmarkNode } from '@browserpilot/protocol'

type RawBookmarkTreeNode = chrome.bookmarks.BookmarkTreeNode & {
  syncing?: boolean
  folderType?: string
}

export type BookmarksApi = Pick<
  typeof chrome.bookmarks,
  'getTree' | 'getSubTree' | 'get' | 'search' | 'create' | 'update' | 'move' | 'remove' | 'removeTree'
>

const BLOCKED_BOOKMARK_PROTOCOLS = new Set(['javascript:', 'vbscript:', 'data:'])

const ROOT_ALIASES: Record<'bookmarks-bar' | 'other' | 'mobile', ReadonlySet<string>> = {
  'bookmarks-bar': new Set(['书签栏', 'bookmarks bar', 'bookmark bar', 'bookmark_bar', 'bookmarks-bar', 'bar']),
  other: new Set(['其他书签', 'other bookmarks', 'other', 'other-bookmarks']),
  mobile: new Set(['移动设备书签', 'mobile bookmarks', 'mobile', 'synced']),
}

function getBookmarksApi(api?: BookmarksApi): BookmarksApi {
  const resolved = api ?? chrome.bookmarks
  if (!resolved) {
    throw new Error('Chrome bookmarks API is unavailable. Reload the BrowserPilot extension in chrome://extensions to grant the bookmarks permission.')
  }
  return resolved
}

export function assertSafeBookmarkUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (!trimmed) throw new Error('Bookmark URL cannot be empty')
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`Invalid bookmark URL: "${trimmed}"`)
  }
  if (BLOCKED_BOOKMARK_PROTOCOLS.has(parsed.protocol.toLowerCase())) {
    throw new Error(`Blocked unsafe bookmark URL protocol "${parsed.protocol}"`)
  }
  return trimmed
}

export function normalizeBookmarkUrlKey(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl.trim())
    const protocol = parsed.protocol.toLowerCase()
    const host = parsed.host.toLowerCase()
    const pathname = parsed.pathname.replace(/\/+$/, '') || ''
    return `${protocol}//${host}${pathname}${parsed.search}${parsed.hash}`
  } catch {
    return rawUrl.trim().replace(/\/+$/, '').toLowerCase()
  }
}

function splitFolderPath(folderPath: string): string[] {
  return folderPath
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean)
}

function canonicalRootKind(segment: string): 'bookmarks-bar' | 'other' | 'mobile' | null {
  const norm = segment.trim().toLowerCase()
  for (const [kind, aliases] of Object.entries(ROOT_ALIASES) as Array<['bookmarks-bar' | 'other' | 'mobile', ReadonlySet<string>]>) {
    if (aliases.has(norm)) return kind
  }
  return null
}

function matchesRootNode(node: RawBookmarkTreeNode, segment: string): boolean {
  const segLower = segment.trim().toLowerCase()
  if ((node.title || '').trim().toLowerCase() === segLower) return true
  const wantKind = canonicalRootKind(segment)
  if (!wantKind) return false
  if (node.folderType && canonicalRootKind(node.folderType) === wantKind) return true
  if (canonicalRootKind(node.title || '') === wantKind) return true
  if (wantKind === 'bookmarks-bar' && node.id === '1') return true
  if (wantKind === 'other' && node.id === '2') return true
  if (wantKind === 'mobile' && node.id === '3') return true
  return false
}

function countSubtreeNodes(node: RawBookmarkTreeNode): number {
  let count = 0
  for (const child of node.children ?? []) {
    count += 1 + countSubtreeNodes(child as RawBookmarkTreeNode)
  }
  return count
}

function scoreRootCandidate(node: RawBookmarkTreeNode): number {
  let score = countSubtreeNodes(node)
  if (node.syncing === true) score += 100_000
  return score
}

function pickBestCandidate(candidates: RawBookmarkTreeNode[]): RawBookmarkTreeNode | null {
  if (candidates.length === 0) return null
  return [...candidates].sort((a, b) => scoreRootCandidate(b) - scoreRootCandidate(a))[0]
}

function getRootFolders(tree: RawBookmarkTreeNode[]): RawBookmarkTreeNode[] {
  const roots: RawBookmarkTreeNode[] = []
  for (const top of tree) {
    if (Array.isArray(top.children) && top.children.length > 0 && !top.title) {
      roots.push(...(top.children as RawBookmarkTreeNode[]))
    } else {
      roots.push(top)
    }
  }
  return roots
}

function findMatchingFoldersFrom(
  startNodes: RawBookmarkTreeNode[],
  segments: string[],
): RawBookmarkTreeNode[] {
  if (segments.length === 0) return startNodes
  const [head, ...rest] = segments
  const headLower = head.toLowerCase()
  const matches: RawBookmarkTreeNode[] = []
  for (const node of startNodes) {
    if (node.url !== undefined) continue
    if ((node.title || '').trim().toLowerCase() === headLower) {
      if (rest.length === 0) {
        matches.push(node)
      } else {
        matches.push(...findMatchingFoldersFrom((node.children ?? []) as RawBookmarkTreeNode[], rest))
      }
    }
  }
  return matches
}

function findDefaultBookmarksBar(roots: RawBookmarkTreeNode[]): RawBookmarkTreeNode {
  const barCandidates = roots.filter((r) => matchesRootNode(r, 'bookmarks-bar'))
  const bestBar = pickBestCandidate(barCandidates)
  if (bestBar) return bestBar
  const bestAny = pickBestCandidate(roots)
  if (bestAny) return bestAny
  throw new Error('Could not find Chrome Bookmarks Bar root folder')
}

function resolveExistingFolderNode(
  tree: RawBookmarkTreeNode[],
  folderPath: string,
): RawBookmarkTreeNode | null {
  const segments = splitFolderPath(folderPath)
  if (segments.length === 0) return null
  const roots = getRootFolders(tree)
  const [first, ...rest] = segments

  // 1. Direct root-prefixed path (e.g. "书签栏/设计与内容/动效" or "Bookmarks Bar/Work")
  const matchedRoots = roots.filter((r) => matchesRootNode(r, first))
  if (matchedRoots.length > 0) {
    if (rest.length === 0) return pickBestCandidate(matchedRoots)
    const nestedMatches: RawBookmarkTreeNode[] = []
    for (const root of matchedRoots) {
      nestedMatches.push(...findMatchingFoldersFrom((root.children ?? []) as RawBookmarkTreeNode[], rest))
    }
    if (nestedMatches.length > 0) return pickBestCandidate(nestedMatches)
  }

  // 2. Relative path without root prefix (e.g. "设计与内容/动效"): search Bookmarks Bar roots first, then all roots
  const barRoots = roots.filter((r) => matchesRootNode(r, 'bookmarks-bar'))
  const otherRoots = roots.filter((r) => !matchesRootNode(r, 'bookmarks-bar'))
  for (const group of [barRoots, otherRoots]) {
    const matches: RawBookmarkTreeNode[] = []
    for (const root of group) {
      matches.push(...findMatchingFoldersFrom((root.children ?? []) as RawBookmarkTreeNode[], segments))
    }
    if (matches.length > 0) return pickBestCandidate(matches)
  }

  return null
}

function buildPathIndex(tree: RawBookmarkTreeNode[]): Map<string, string> {
  const map = new Map<string, string>()
  const walk = (node: RawBookmarkTreeNode, parentPath: string) => {
    const name = (node.title || '').trim()
    const currentPath = parentPath && name ? `${parentPath}/${name}` : name || parentPath
    map.set(node.id, currentPath)
    for (const child of (node.children ?? []) as RawBookmarkTreeNode[]) {
      walk(child, currentPath)
    }
  }
  for (const root of getRootFolders(tree)) {
    walk(root, '')
  }
  return map
}

function toBookmarkNode(
  raw: RawBookmarkTreeNode,
  pathIndex?: Map<string, string>,
  opts?: { maxDepth?: number; foldersOnly?: boolean; depth?: number },
): BookmarkNode {
  const depth = opts?.depth ?? 0
  const maxDepth = opts?.maxDepth
  const foldersOnly = Boolean(opts?.foldersOnly)
  const isFolder = raw.url === undefined
  const node: BookmarkNode = {
    id: raw.id,
    ...(raw.parentId !== undefined ? { parentId: raw.parentId } : {}),
    ...(raw.index !== undefined ? { index: raw.index } : {}),
    title: raw.title || '',
    ...(raw.url !== undefined ? { url: raw.url } : { folder: true }),
    ...(raw.syncing !== undefined ? { syncing: raw.syncing } : {}),
    ...(raw.folderType !== undefined ? { folderType: raw.folderType } : {}),
    ...(raw.dateAdded !== undefined ? { dateAdded: raw.dateAdded } : {}),
    ...(raw.dateGroupModified !== undefined ? { dateGroupModified: raw.dateGroupModified } : {}),
    ...(pathIndex?.has(raw.id) ? { path: pathIndex.get(raw.id) } : {}),
  }

  if (isFolder && Array.isArray(raw.children)) {
    if (maxDepth === undefined || depth < maxDepth) {
      const nextChildren: BookmarkNode[] = []
      for (const child of raw.children as RawBookmarkTreeNode[]) {
        if (foldersOnly && child.url !== undefined) continue
        nextChildren.push(toBookmarkNode(child, pathIndex, { maxDepth, foldersOnly, depth: depth + 1 }))
      }
      node.children = nextChildren
    }
  }
  return node
}

function collectUrlIndex(
  nodes: RawBookmarkTreeNode[],
  pathIndex: Map<string, string>,
): Map<string, { id: string; parentId?: string; path?: string }> {
  const urls = new Map<string, { id: string; parentId?: string; path?: string }>()
  const walk = (node: RawBookmarkTreeNode) => {
    if (node.url) {
      const key = normalizeBookmarkUrlKey(node.url)
      if (!urls.has(key)) {
        urls.set(key, { id: node.id, parentId: node.parentId, path: pathIndex.get(node.id) })
      }
    }
    for (const child of (node.children ?? []) as RawBookmarkTreeNode[]) {
      walk(child)
    }
  }
  for (const n of nodes) walk(n)
  return urls
}

async function resolveOrCreateFolderPath(
  api: BookmarksApi,
  folderPath: string,
  ensureFolder: boolean,
  createdFolders: BookmarkNode[],
): Promise<{ folderId: string; path: string }> {
  const tree = (await api.getTree()) as RawBookmarkTreeNode[]
  const existing = resolveExistingFolderNode(tree, folderPath)
  const pathIndex = buildPathIndex(tree)
  if (existing) {
    return { folderId: existing.id, path: pathIndex.get(existing.id) ?? folderPath }
  }
  if (!ensureFolder) {
    throw new Error(
      `Bookmark folder not found: "${folderPath}". Pass ensureFolder: true to create missing folders automatically.`,
    )
  }

  const segments = splitFolderPath(folderPath)
  if (segments.length === 0) {
    const bar = findDefaultBookmarksBar(getRootFolders(tree))
    return { folderId: bar.id, path: pathIndex.get(bar.id) ?? bar.title }
  }

  const roots = getRootFolders(tree)
  const matchedRoots = roots.filter((r) => matchesRootNode(r, segments[0]))
  let current: RawBookmarkTreeNode
  let remaining: string[]
  if (matchedRoots.length > 0) {
    // Prefer a root that matches the longest existing prefix of remaining segments
    let bestRoot = pickBestCandidate(matchedRoots)!
    let bestDepth = 0
    for (const candidate of matchedRoots) {
      let node = candidate
      let depth = 0
      for (const seg of segments.slice(1)) {
        const next = ((node.children ?? []) as RawBookmarkTreeNode[]).find(
          (c) => c.url === undefined && (c.title || '').trim().toLowerCase() === seg.toLowerCase(),
        )
        if (!next) break
        node = next
        depth++
      }
      if (depth > bestDepth || (depth === bestDepth && scoreRootCandidate(candidate) > scoreRootCandidate(bestRoot))) {
        bestRoot = candidate
        bestDepth = depth
      }
    }
    current = bestRoot
    remaining = segments.slice(1)
  } else {
    current = findDefaultBookmarksBar(roots)
    remaining = segments
  }

  let currentPath = pathIndex.get(current.id) ?? current.title
  for (const seg of remaining) {
    const existingChild = ((current.children ?? []) as RawBookmarkTreeNode[]).find(
      (c) => c.url === undefined && (c.title || '').trim().toLowerCase() === seg.toLowerCase(),
    )
    if (existingChild) {
      current = existingChild
      currentPath = currentPath ? `${currentPath}/${current.title}` : current.title
      continue
    }
    const created = (await api.create({ parentId: current.id, title: seg })) as RawBookmarkTreeNode
    currentPath = currentPath ? `${currentPath}/${created.title}` : created.title
    const childNode: RawBookmarkTreeNode = { ...created, children: [] }
    current.children = [...(current.children ?? []), childNode]
    current = childNode
    createdFolders.push({
      id: created.id,
      parentId: created.parentId,
      index: created.index,
      title: created.title,
      folder: true,
      path: currentPath,
    })
  }

  return { folderId: current.id, path: currentPath }
}

async function resolveTargetParentId(
  api: BookmarksApi,
  opts: { parentId?: string; folderPath?: string; ensureFolder?: boolean },
  createdFolders: BookmarkNode[],
): Promise<{ parentId: string; parentPath?: string }> {
  if (opts.parentId && opts.parentId.trim()) {
    const id = opts.parentId.trim()
    const [found] = (await api.get(id)) as RawBookmarkTreeNode[]
    if (!found) throw new Error(`Bookmark parent folder not found: "${id}"`)
    if (found.url !== undefined) throw new Error(`Bookmark node "${id}" is a bookmark, not a folder`)
    return { parentId: found.id }
  }
  if (opts.folderPath && opts.folderPath.trim()) {
    const res = await resolveOrCreateFolderPath(api, opts.folderPath.trim(), Boolean(opts.ensureFolder), createdFolders)
    return { parentId: res.folderId, parentPath: res.path }
  }
  const tree = (await api.getTree()) as RawBookmarkTreeNode[]
  const bar = findDefaultBookmarksBar(getRootFolders(tree))
  return { parentId: bar.id, parentPath: bar.title }
}

function countTreeTotals(nodes: RawBookmarkTreeNode[]): { totalFolders: number; totalBookmarks: number } {
  let totalFolders = 0
  let totalBookmarks = 0
  const walk = (node: RawBookmarkTreeNode) => {
    if (node.url !== undefined) {
      totalBookmarks += 1
    } else {
      totalFolders += 1
      for (const child of (node.children ?? []) as RawBookmarkTreeNode[]) {
        walk(child)
      }
    }
  }
  for (const n of nodes) walk(n)
  return { totalFolders, totalBookmarks }
}

export async function executeBookmarkRpc(
  method: string,
  params: Record<string, unknown>,
  api?: BookmarksApi,
): Promise<unknown> {
  const bm = getBookmarksApi(api)

  switch (method) {
    case 'bookmarks.tree': {
      const fullTree = (await bm.getTree()) as RawBookmarkTreeNode[]
      const pathIndex = buildPathIndex(fullTree)
      const maxDepth = typeof params.maxDepth === 'number' && Number.isFinite(params.maxDepth)
        ? Math.max(0, Math.floor(params.maxDepth))
        : undefined
      const foldersOnly = Boolean(params.foldersOnly)

      let targetNodes: RawBookmarkTreeNode[]
      if (typeof params.parentId === 'string' && params.parentId.trim()) {
        const sub = (await bm.getSubTree(params.parentId.trim())) as RawBookmarkTreeNode[]
        targetNodes = sub
      } else if (typeof params.folderPath === 'string' && params.folderPath.trim()) {
        const found = resolveExistingFolderNode(fullTree, params.folderPath.trim())
        if (!found) {
          throw new Error(`Bookmark folder not found: "${params.folderPath.trim()}"`)
        }
        targetNodes = [found]
      } else {
        targetNodes = getRootFolders(fullTree)
      }

      const totals = countTreeTotals(targetNodes)
      const roots = targetNodes.map((n) => toBookmarkNode(n, pathIndex, { maxDepth, foldersOnly, depth: 0 }))
      return { roots, ...totals }
    }

    case 'bookmarks.search': {
      const query = typeof params.query === 'string' ? params.query.trim() : ''
      const url = typeof params.url === 'string' ? params.url.trim() : ''
      const title = typeof params.title === 'string' ? params.title.trim() : ''
      if (!query && !url && !title) {
        throw new Error('bookmarks.search requires query, url, or title')
      }
      const limit = typeof params.limit === 'number' && Number.isFinite(params.limit)
        ? Math.max(1, Math.min(500, Math.floor(params.limit)))
        : 50
      const criteria = url || title ? { ...(query ? { query } : {}), ...(url ? { url } : {}), ...(title ? { title } : {}) } : query
      const [rawMatches, fullTree] = await Promise.all([
        bm.search(criteria) as Promise<RawBookmarkTreeNode[]>,
        bm.getTree() as Promise<RawBookmarkTreeNode[]>,
      ])
      const pathIndex = buildPathIndex(fullTree)
      const matches = rawMatches.slice(0, limit).map((n) => toBookmarkNode(n, pathIndex, { maxDepth: 0 }))
      return { matches, total: rawMatches.length }
    }

    case 'bookmarks.create': {
      const title = typeof params.title === 'string' ? params.title.trim() : ''
      const rawUrl = typeof params.url === 'string' ? params.url.trim() : ''
      if (!title && !rawUrl) throw new Error('bookmarks.create requires title (and optional url)')
      const safeUrl = rawUrl ? assertSafeBookmarkUrl(rawUrl) : undefined
      const effectiveTitle = title || safeUrl || 'Untitled'
      const createdFolders: BookmarkNode[] = []
      const { parentId, parentPath } = await resolveTargetParentId(
        bm,
        {
          parentId: typeof params.parentId === 'string' ? params.parentId : undefined,
          folderPath: typeof params.folderPath === 'string' ? params.folderPath : undefined,
          ensureFolder: Boolean(params.ensureFolder),
        },
        createdFolders,
      )

      if (safeUrl && params.skipDuplicates) {
        const scope = params.dedupeScope === 'folder' ? 'folder' : 'global'
        const tree = (await bm.getTree()) as RawBookmarkTreeNode[]
        const pathIndex = buildPathIndex(tree)
        const existingMap = collectUrlIndex(
          scope === 'folder' ? ((await bm.getSubTree(parentId)) as RawBookmarkTreeNode[]) : tree,
          pathIndex,
        )
        const dup = existingMap.get(normalizeBookmarkUrlKey(safeUrl))
        if (dup) {
          return {
            skipped: true,
            reason: 'duplicate',
            existingId: dup.id,
            existingPath: dup.path,
            createdFolders,
          }
        }
      }

      const index = typeof params.index === 'number' && Number.isInteger(params.index) && params.index >= 0
        ? params.index
        : undefined
      const created = (await bm.create({
        parentId,
        title: effectiveTitle,
        ...(safeUrl ? { url: safeUrl } : {}),
        ...(index !== undefined ? { index } : {}),
      })) as RawBookmarkTreeNode
      const node: BookmarkNode = {
        ...toBookmarkNode(created),
        ...(parentPath ? { path: `${parentPath}/${created.title}` } : {}),
      }
      return { node, created: true, createdFolders }
    }

    case 'bookmarks.batchCreate': {
      const rawItems = Array.isArray(params.items) ? (params.items as BookmarkBatchItemInput[]) : []
      if (rawItems.length === 0) throw new Error('bookmarks.batchCreate requires a non-empty items array')
      const defaultParentId = typeof params.parentId === 'string' ? params.parentId : undefined
      const defaultFolderPath = typeof params.folderPath === 'string' ? params.folderPath : undefined
      const ensureFolder = params.ensureFolder !== false
      const skipDuplicates = params.skipDuplicates !== false
      const dedupeScope = params.dedupeScope === 'folder' ? 'folder' : 'global'

      const result: BookmarkBatchResult = { created: [], skipped: [], createdFolders: [] }
      const folderCache = new Map<string, { parentId: string; parentPath?: string }>()

      const initialTree = (await bm.getTree()) as RawBookmarkTreeNode[]
      const pathIndex = buildPathIndex(initialTree)
      const globalUrls = skipDuplicates ? collectUrlIndex(initialTree, pathIndex) : new Map()
      const folderUrlsCache = new Map<string, Map<string, { id: string; parentId?: string; path?: string }>>()

      const getFolderUrlIndex = async (folderId: string) => {
        let map = folderUrlsCache.get(folderId)
        if (!map) {
          const sub = (await bm.getSubTree(folderId)) as RawBookmarkTreeNode[]
          map = collectUrlIndex(sub, pathIndex)
          folderUrlsCache.set(folderId, map)
        }
        return map
      }

      for (const item of rawItems) {
        const title = typeof item?.title === 'string' ? item.title.trim() : ''
        const rawUrl = typeof item?.url === 'string' ? item.url.trim() : ''
        if (!title && !rawUrl) throw new Error('Each batch bookmark item requires a title or url')
        const safeUrl = rawUrl ? assertSafeBookmarkUrl(rawUrl) : undefined
        const effectiveTitle = title || safeUrl || 'Untitled'

        const itemParentId = typeof item.parentId === 'string' && item.parentId.trim() ? item.parentId.trim() : defaultParentId
        const itemFolderPath = !itemParentId && typeof item.folderPath === 'string' && item.folderPath.trim()
          ? item.folderPath.trim()
          : !itemParentId
            ? defaultFolderPath
            : undefined
        const cacheKey = itemParentId ? `id:${itemParentId}` : itemFolderPath ? `path:${itemFolderPath.toLowerCase()}` : 'default'

        let target = folderCache.get(cacheKey)
        if (!target) {
          target = await resolveTargetParentId(
            bm,
            { parentId: itemParentId, folderPath: itemFolderPath, ensureFolder },
            result.createdFolders,
          )
          folderCache.set(cacheKey, target)
        }

        if (safeUrl && skipDuplicates) {
          const key = normalizeBookmarkUrlKey(safeUrl)
          const indexMap = dedupeScope === 'folder' ? await getFolderUrlIndex(target.parentId) : globalUrls
          const dup = indexMap.get(key)
          if (dup) {
            result.skipped.push({
              title: effectiveTitle,
              url: safeUrl,
              reason: 'duplicate',
              existingId: dup.id,
              ...(dup.path ? { existingPath: dup.path } : {}),
            })
            continue
          }
        }

        const idx = typeof item.index === 'number' && Number.isInteger(item.index) && item.index >= 0 ? item.index : undefined
        const created = (await bm.create({
          parentId: target.parentId,
          title: effectiveTitle,
          ...(safeUrl ? { url: safeUrl } : {}),
          ...(idx !== undefined ? { index: idx } : {}),
        })) as RawBookmarkTreeNode
        const fullPath = target.parentPath ? `${target.parentPath}/${created.title}` : undefined
        const node: BookmarkNode = {
          ...toBookmarkNode(created),
          ...(fullPath ? { path: fullPath } : {}),
        }
        result.created.push(node)

        if (safeUrl && skipDuplicates) {
          const key = normalizeBookmarkUrlKey(safeUrl)
          const entry = { id: created.id, parentId: created.parentId, path: fullPath }
          globalUrls.set(key, entry)
          folderUrlsCache.get(target.parentId)?.set(key, entry)
        }
      }

      return result
    }

    case 'bookmarks.update': {
      const id = typeof params.id === 'string' ? params.id.trim() : ''
      if (!id) throw new Error('bookmarks.update requires id')
      const changes: { title?: string; url?: string } = {}
      if (typeof params.title === 'string') changes.title = params.title
      if (typeof params.url === 'string' && params.url.trim()) {
        changes.url = assertSafeBookmarkUrl(params.url)
      }
      if (changes.title === undefined && changes.url === undefined) {
        throw new Error('bookmarks.update requires title or url')
      }
      const updated = (await bm.update(id, changes)) as RawBookmarkTreeNode
      return { node: toBookmarkNode(updated) }
    }

    case 'bookmarks.move': {
      const id = typeof params.id === 'string' ? params.id.trim() : ''
      if (!id) throw new Error('bookmarks.move requires id')
      const createdFolders: BookmarkNode[] = []
      const hasParent =
        (typeof params.parentId === 'string' && Boolean(params.parentId.trim())) ||
        (typeof params.folderPath === 'string' && Boolean(params.folderPath.trim()))
      const destination: { parentId?: string; index?: number } = {}
      if (hasParent) {
        const target = await resolveTargetParentId(
          bm,
          {
            parentId: typeof params.parentId === 'string' ? params.parentId : undefined,
            folderPath: typeof params.folderPath === 'string' ? params.folderPath : undefined,
            ensureFolder: Boolean(params.ensureFolder),
          },
          createdFolders,
        )
        destination.parentId = target.parentId
      }
      if (typeof params.index === 'number' && Number.isInteger(params.index) && params.index >= 0) {
        destination.index = params.index
      }
      if (destination.parentId === undefined && destination.index === undefined) {
        throw new Error('bookmarks.move requires parentId, folderPath, or index')
      }
      const moved = (await bm.move(id, destination)) as RawBookmarkTreeNode
      return { node: toBookmarkNode(moved), createdFolders }
    }

    case 'bookmarks.remove': {
      const id = typeof params.id === 'string' ? params.id.trim() : ''
      if (!id) throw new Error('bookmarks.remove requires id')
      const tree = (await bm.getTree()) as RawBookmarkTreeNode[]
      const protectedIds = new Set<string>(['0', ...getRootFolders(tree).map((r) => r.id)])
      if (protectedIds.has(id)) {
        throw new Error(`Refusing to remove protected root bookmark folder "${id}"`)
      }
      const recursive = Boolean(params.recursive)
      if (recursive) {
        await bm.removeTree(id)
      } else {
        await bm.remove(id)
      }
      return { removed: true, id, recursive }
    }

    default:
      throw new Error(`Unknown bookmarks RPC method: ${method}`)
  }
}
