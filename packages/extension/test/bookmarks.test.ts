import { describe, expect, it } from 'vitest'
import { executeBookmarkRpc, normalizeBookmarkUrlKey, type BookmarksApi } from '../src/bg/bookmarks.js'

interface MockNode {
  id: string
  parentId?: string
  index?: number
  title: string
  url?: string
  syncing?: boolean
  folderType?: string
  children?: MockNode[]
}

function createInMemoryBookmarksApi(initialRoots: MockNode[]): BookmarksApi {
  let nextId = 500
  const root: MockNode = { id: '0', title: '', children: structuredClone(initialRoots) }

  const findById = (id: string, node: MockNode = root): MockNode | null => {
    if (node.id === id) return node
    for (const child of node.children ?? []) {
      const found = findById(id, child)
      if (found) return found
    }
    return null
  }

  const clone = (node: MockNode): MockNode => structuredClone(node)

  const syncIndices = (parent: MockNode) => {
    if (!parent.children) return
    parent.children.forEach((c, i) => {
      c.index = i
      c.parentId = parent.id
    })
  }

  const api = {
    getTree: async () => [clone(root)],
    getSubTree: async (id: string) => {
      const found = findById(id)
      if (!found) throw new Error(`Bookmark not found: ${id}`)
      return [clone(found)]
    },
    get: async (idOrList: string | string[]) => {
      const ids = Array.isArray(idOrList) ? idOrList : [idOrList]
      return ids.map((id) => {
        const found = findById(id)
        if (!found) throw new Error(`Bookmark not found: ${id}`)
        const copy = clone(found)
        delete copy.children
        return copy
      })
    },
    search: async (query: string | { query?: string; url?: string; title?: string }) => {
      const q = typeof query === 'string' ? { query } : query
      const matches: MockNode[] = []
      const walk = (node: MockNode) => {
        if (node.id !== '0') {
          let ok = true
          if (q.query) {
            const needle = q.query.toLowerCase()
            ok = ok && ((node.title || '').toLowerCase().includes(needle) || (node.url || '').toLowerCase().includes(needle))
          }
          if (q.title) ok = ok && node.title === q.title
          if (q.url) ok = ok && node.url === q.url
          if (ok) {
            const copy = clone(node)
            delete copy.children
            matches.push(copy)
          }
        }
        for (const c of node.children ?? []) walk(c)
      }
      walk(root)
      return matches
    },
    create: async (details: { parentId?: string; index?: number; title?: string; url?: string }) => {
      const parent = findById(details.parentId ?? '1')
      if (!parent || parent.url !== undefined) throw new Error('Invalid parentId')
      parent.children ??= []
      const node: MockNode = {
        id: String(nextId++),
        parentId: parent.id,
        title: details.title ?? '',
        ...(details.url !== undefined ? { url: details.url } : { children: [] }),
      }
      const idx = details.index !== undefined ? Math.min(details.index, parent.children.length) : parent.children.length
      parent.children.splice(idx, 0, node)
      syncIndices(parent)
      const copy = clone(node)
      delete copy.children
      return copy
    },
    update: async (id: string, changes: { title?: string; url?: string }) => {
      const node = findById(id)
      if (!node) throw new Error(`Bookmark not found: ${id}`)
      if (changes.title !== undefined) node.title = changes.title
      if (changes.url !== undefined) node.url = changes.url
      const copy = clone(node)
      delete copy.children
      return copy
    },
    move: async (id: string, destination: { parentId?: string; index?: number }) => {
      const node = findById(id)
      if (!node || !node.parentId) throw new Error(`Bookmark not found: ${id}`)
      const oldParent = findById(node.parentId)!
      const targetParent = destination.parentId ? findById(destination.parentId)! : oldParent
      if (!targetParent || targetParent.url !== undefined) throw new Error('Invalid destination parent')
      oldParent.children = (oldParent.children ?? []).filter((c) => c.id !== id)
      syncIndices(oldParent)
      targetParent.children ??= []
      const idx = destination.index !== undefined ? Math.min(destination.index, targetParent.children.length) : targetParent.children.length
      targetParent.children.splice(idx, 0, node)
      syncIndices(targetParent)
      const copy = clone(node)
      delete copy.children
      return copy
    },
    remove: async (id: string) => {
      const node = findById(id)
      if (!node || !node.parentId) throw new Error(`Bookmark not found: ${id}`)
      if (node.children && node.children.length > 0) throw new Error('Cannot remove non-empty folder')
      const parent = findById(node.parentId)!
      parent.children = (parent.children ?? []).filter((c) => c.id !== id)
      syncIndices(parent)
    },
    removeTree: async (id: string) => {
      const node = findById(id)
      if (!node || !node.parentId) throw new Error(`Bookmark not found: ${id}`)
      const parent = findById(node.parentId)!
      parent.children = (parent.children ?? []).filter((c) => c.id !== id)
      syncIndices(parent)
    },
  }

  return api as unknown as BookmarksApi
}

describe('extension native chrome.bookmarks RPCs', () => {
  const createSyncedFixture = () =>
    createInMemoryBookmarksApi([
      // Empty local Bookmarks Bar (common in Chrome 130+ with Google Account Bookmarks enabled)
      { id: '1', parentId: '0', title: '书签栏', syncing: false, folderType: 'bookmarks-bar', children: [] },
      // Populated account-synced Bookmarks Bar
      {
        id: '5',
        parentId: '0',
        title: '书签栏',
        syncing: true,
        folderType: 'bookmarks-bar',
        children: [
          {
            id: '246',
            parentId: '5',
            title: '设计与内容',
            children: [
              {
                id: '247',
                parentId: '246',
                title: '设计灵感与规范',
                children: [
                  { id: '248', parentId: '247', title: 'Awwwards', url: 'https://www.awwwards.com/' },
                ],
              },
              {
                id: '255',
                parentId: '246',
                title: '动效',
                children: [
                  { id: '256', parentId: '255', title: 'Uiverse 加载动画', url: 'https://uiverse.io/' },
                ],
              },
            ],
          },
        ],
      },
      { id: '6', parentId: '0', title: '其他书签', syncing: true, folderType: 'other', children: [] },
    ])

  it('resolves account-synced folders over empty local roots and supports foldersOnly + relative paths', async () => {
    const api = createSyncedFixture()

    const foldersRes = (await executeBookmarkRpc(
      'bookmarks.tree',
      { folderPath: '书签栏/设计与内容', foldersOnly: true },
      api,
    )) as { roots: Array<{ id: string; children?: Array<{ id: string; title: string; children?: unknown[] }> }> }
    expect(foldersRes.roots[0].id).toBe('246')
    expect(foldersRes.roots[0].children?.map((c) => c.title)).toEqual(['设计灵感与规范', '动效'])
    expect(foldersRes.roots[0].children?.[0].children).toEqual([])

    const relRes = (await executeBookmarkRpc('bookmarks.tree', { folderPath: '设计与内容/动效' }, api)) as {
      roots: Array<{ id: string; path?: string; children?: Array<{ url?: string }> }>
    }
    expect(relRes.roots[0].id).toBe('255')
    expect(relRes.roots[0].path).toBe('书签栏/设计与内容/动效')
    expect(relRes.roots[0].children?.[0].url).toBe('https://uiverse.io/')
  })

  it('batch-creates bookmarks across multiple folders, auto-creates missing folders, and skips global & intra-batch duplicates', async () => {
    const api = createSyncedFixture()

    const batch = (await executeBookmarkRpc(
      'bookmarks.batchCreate',
      {
        items: [
          { title: 'Awwwards Dup', url: 'https://WWW.AWWWARDS.COM', folderPath: '设计与内容/设计灵感与规范' },
          { title: 'Lapa Ninja', url: 'https://www.lapa.ninja/', folderPath: '设计与内容/设计灵感与规范' },
          { title: 'Lapa Ninja Intra Dup', url: 'https://www.lapa.ninja', folderPath: '设计与内容/设计灵感与规范' },
          { title: 'Uiverse Dup', url: 'https://uiverse.io', folderPath: '设计与内容/动效' },
          { title: 'Codrops', url: 'https://tympanus.net/codrops/', folderPath: '设计与内容/动效' },
          { title: 'Brutalist', url: 'https://brutalistwebsites.com/', folderPath: '设计与内容/风格灵感/粗野主义' },
        ],
      },
      api,
    )) as {
      created: Array<{ id: string; title: string; parentId?: string; path?: string }>
      skipped: Array<{ title: string; existingId: string; reason: string }>
      createdFolders: Array<{ id: string; title: string; path?: string }>
    }

    expect(batch.created.map((c) => c.title)).toEqual(['Lapa Ninja', 'Codrops', 'Brutalist'])
    expect(batch.created[0].parentId).toBe('247')
    expect(batch.created[1].parentId).toBe('255')
    expect(batch.createdFolders.map((f) => f.title)).toEqual(['风格灵感', '粗野主义'])
    expect(batch.skipped).toHaveLength(3)
    expect(batch.skipped.map((s) => s.title)).toEqual(['Awwwards Dup', 'Lapa Ninja Intra Dup', 'Uiverse Dup'])

    const searchRes = (await executeBookmarkRpc('bookmarks.search', { query: 'Codrops' }, api)) as {
      matches: Array<{ title: string; path?: string }>
      total: number
    }
    expect(searchRes.total).toBe(1)
    expect(searchRes.matches[0].path).toBe('书签栏/设计与内容/动效/Codrops')
  })

  it('supports create, update, move, remove, blocks unsafe bookmarklet URLs, and protects root folders', async () => {
    const api = createSyncedFixture()

    expect(normalizeBookmarkUrlKey('HTTPS://Example.COM/')).toBe('https://example.com')

    await expect(
      executeBookmarkRpc('bookmarks.create', { title: 'XSS', url: 'javascript:alert(1)' }, api),
    ).rejects.toThrow('Blocked unsafe bookmark URL protocol')

    await expect(executeBookmarkRpc('bookmarks.remove', { id: '5', recursive: true }, api)).rejects.toThrow(
      'Refusing to remove protected root bookmark folder',
    )

    const created = (await executeBookmarkRpc(
      'bookmarks.create',
      { title: 'Magic UI', url: 'https://magicui.design/', folderPath: '设计与内容/动效' },
      api,
    )) as { node: { id: string; parentId?: string } }
    expect(created.node.parentId).toBe('255')

    const updated = (await executeBookmarkRpc(
      'bookmarks.update',
      { id: created.node.id, title: 'Magic UI - 动效组件' },
      api,
    )) as { node: { title: string } }
    expect(updated.node.title).toBe('Magic UI - 动效组件')

    const moved = (await executeBookmarkRpc(
      'bookmarks.move',
      { id: created.node.id, folderPath: '设计与内容/新分类', ensureFolder: true },
      api,
    )) as { node: { parentId?: string }; createdFolders: Array<{ id: string; title: string }> }
    expect(moved.createdFolders[0].title).toBe('新分类')
    expect(moved.node.parentId).toBe(moved.createdFolders[0].id)

    const removed = (await executeBookmarkRpc(
      'bookmarks.remove',
      { id: moved.createdFolders[0].id, recursive: true },
      api,
    )) as { removed: boolean; recursive: boolean }
    expect(removed).toEqual({ removed: true, id: moved.createdFolders[0].id, recursive: true })
  })
})
