import { describe, expect, it, vi } from 'vitest'
import { SessionManager, type CDPTransport } from '@browserpilot/core'
import { executeTool, type ToolRuntimeContext } from '../src/tools.js'

function createMockExtensionContext(
  rpcImpl: (method: string, params?: Record<string, unknown>) => Promise<unknown>,
  accessPolicy: ToolRuntimeContext['accessPolicy'] = 'full',
): ToolRuntimeContext {
  const transport = {
    mode: 'extension' as const,
    listTabs: async () => [],
    onEvent: () => () => {},
    rpc: rpcImpl,
  } as unknown as CDPTransport
  const manager = new SessionManager(transport)
  return {
    getManager: () => manager,
    listClients: () => [],
    accessPolicy,
  }
}

describe('browser_bookmarks tool, sandbox helper & access policy', () => {
  it('routes tree, search, create, batch_create, update, move, and remove through extension RPC', async () => {
    const rpc = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === 'extension.logActivity') return { ok: true }
      if (method === 'bookmarks.tree') {
        return {
          roots: [
            {
              id: '5',
              title: '书签栏',
              folder: true,
              syncing: true,
              children: [{ id: '10', title: 'Codrops', url: 'https://tympanus.net/codrops/' }],
            },
          ],
          totalFolders: 1,
          totalBookmarks: 1,
        }
      }
      if (method === 'bookmarks.batchCreate') {
        return {
          created: [{ id: '11', title: 'Lapa Ninja', url: 'https://www.lapa.ninja/', parentId: '5' }],
          skipped: [{ title: 'Codrops', url: 'https://tympanus.net/codrops/', reason: 'duplicate', existingId: '10' }],
          createdFolders: [],
        }
      }
      if (method === 'bookmarks.search') {
        return {
          matches: [{ id: '10', title: 'Codrops', url: 'https://tympanus.net/codrops/', path: '书签栏/Codrops' }],
          total: 1,
        }
      }
      if (method === 'bookmarks.create') {
        return {
          node: { id: '12', title: String(params?.title ?? ''), ...(params?.url ? { url: String(params.url) } : { folder: true }) },
          created: true,
          createdFolders: [],
        }
      }
      if (method === 'bookmarks.update') {
        return { node: { id: String(params?.id), title: String(params?.title ?? 'Renamed') } }
      }
      if (method === 'bookmarks.move') {
        return { node: { id: String(params?.id), title: 'Renamed', parentId: '5' }, createdFolders: [] }
      }
      if (method === 'bookmarks.remove') {
        return { removed: true, id: String(params?.id), recursive: Boolean(params?.recursive) }
      }
      throw new Error(`Unexpected RPC: ${method}`)
    })

    const ctx = createMockExtensionContext(rpc)

    const treeRes = await executeTool(ctx, 'browser_bookmarks', { action: 'tree', foldersOnly: false })
    expect(treeRes.isError).not.toBe(true)
    expect(treeRes.content[0].text).toContain('[Folder 5] 书签栏 [synced]')
    expect(treeRes.content[0].text).toContain('Codrops — https://tympanus.net/codrops/')

    const batchRes = await executeTool(ctx, 'browser_bookmarks', {
      action: 'batch_create',
      folderPath: '书签栏/设计灵感',
      items: [
        { title: 'Lapa Ninja', url: 'https://www.lapa.ninja/' },
        { title: 'Codrops', url: 'https://tympanus.net/codrops/' },
      ],
    })
    expect(batchRes.isError).not.toBe(true)
    expect(batchRes.content[0].text).toContain('created 1, skipped 1 duplicate(s)')

    const searchRes = await executeTool(ctx, 'browser_bookmarks', { action: 'search', query: 'Codrops' })
    expect(searchRes.isError).not.toBe(true)
    expect(searchRes.content[0].text).toContain('书签栏/Codrops')

    const folderRes = await executeTool(ctx, 'browser_bookmarks', { action: 'create_folder', title: 'Vibe Coding' })
    expect(folderRes.isError).not.toBe(true)
    expect(folderRes.content[0].text).toContain('Created folder [12] "Vibe Coding"')

    const updRes = await executeTool(ctx, 'browser_bookmarks', { action: 'update', id: '12', title: 'Vibe' })
    expect(updRes.isError).not.toBe(true)
    const movRes = await executeTool(ctx, 'browser_bookmarks', { action: 'move', id: '12', parentId: '5' })
    expect(movRes.isError).not.toBe(true)
    const rmRes = await executeTool(ctx, 'browser_bookmarks', { action: 'remove', id: '12', recursive: true })
    expect(rmRes.isError).not.toBe(true)

    // Sandbox `bookmarks` global executes cleanly through browser_exec
    const execRes = await executeTool(ctx, 'browser_exec', {
      code: 'const t = await bookmarks.tree({ foldersOnly: true }); return t.totalBookmarks;',
    })
    expect(execRes.isError).not.toBe(true)
    expect(execRes.content[0].text).toContain('=> 1')
  })

  it('enforces HTTP(S)-only bookmark URLs in browser-only access policy and errors clearly on Direct CDP', async () => {
    const rpc = vi.fn(async () => ({ node: { id: '20', title: 'OK', url: 'https://example.com' }, created: true, createdFolders: [] }))
    const restrictedCtx = createMockExtensionContext(rpc, 'browser-only')

    const allowed = await executeTool(restrictedCtx, 'browser_bookmarks', {
      action: 'create',
      title: 'Example',
      url: 'https://example.com',
    })
    expect(allowed.isError).not.toBe(true)

    const blockedFile = await executeTool(restrictedCtx, 'browser_bookmarks', {
      action: 'create',
      title: 'Secret',
      url: 'file:///etc/passwd',
    })
    expect(blockedFile.isError).toBe(true)
    expect(blockedFile.content[0].text).toContain('requires Allow Local Tools')

    const blockedBatch = await executeTool(restrictedCtx, 'browser_bookmarks', {
      action: 'batch_create',
      items: [{ title: 'Local', url: 'chrome://settings' }],
    })
    expect(blockedBatch.isError).toBe(true)
    expect(blockedBatch.content[0].text).toContain('requires Allow Local Tools')

    // Direct CDP transport without `rpc` returns clear error
    const directManager = new SessionManager({
      mode: 'direct-cdp',
      listTabs: async () => [],
      onEvent: () => () => {},
    } as unknown as CDPTransport)
    const directRes = await executeTool(
      { getManager: () => directManager, listClients: () => [] },
      'browser_bookmarks',
      { action: 'tree' },
    )
    expect(directRes.isError).toBe(true)
    expect(directRes.content[0].text).toContain('require the BrowserPilot Chrome extension')
  })
})
