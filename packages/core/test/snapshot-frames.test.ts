import { describe, expect, it, vi } from 'vitest'
import type { FrameInfo } from '@browserpilot/protocol'
import type { TabCDPSession } from '../src/cdp-client.js'
import { formatAXTree, SnapshotEngine, type RawAXNode } from '../src/snapshot.js'

function tree(frameId: string, rootId: number, controls: Array<[number, string]>): RawAXNode[] {
  return [
    { nodeId: String(rootId), backendDOMNodeId: rootId, frameId, role: { value: 'RootWebArea' }, childIds: controls.map(([id]) => String(id)) },
    ...controls.map(([id, name]) => ({ nodeId: String(id), backendDOMNodeId: id, role: { value: 'button' }, name: { value: name } })),
  ]
}

function fixture(options: { embedLeaf?: boolean; hiddenOuter?: boolean; leafControls?: Array<[number, string]> } = {}) {
  const frames: FrameInfo[] = [
    { frameId: 'main', url: 'https://main.test/', crossOrigin: false },
    { frameId: 'outer', parentId: 'main', sessionId: 'oopif-a', url: 'https://other.test/', crossOrigin: true },
    { frameId: 'leaf', parentId: 'outer', sessionId: 'oopif-a', url: 'https://other.test/leaf', crossOrigin: true },
    { frameId: 'sibling', parentId: 'outer', sessionId: 'oopif-a', url: 'https://other.test/leaf', crossOrigin: true },
    { frameId: 'other', parentId: 'main', sessionId: 'oopif-b', url: 'https://other.test/', crossOrigin: true },
  ]
  const leaf = tree('leaf', 20, options.leafControls ?? [[21, 'Leaf action'], [22, 'Leaf secondary']])
  const outer = tree('outer', 10, [[11, 'Outer action']])
  if (options.embedLeaf) {
    outer[0].childIds!.push('20')
    outer.push(...leaf)
  }
  const trees = new Map([
    ['main', tree('main', 1, [[11, 'Main action']])],
    ['outer', outer],
    ['leaf', leaf],
    ['sibling', tree('sibling', 30, [[31, 'Sibling action']])],
    ['other', tree('other', 10, [[11, 'Other process action']])],
  ])
  const send = vi.fn(async (method: string, params: Record<string, unknown> = {}, route: { sessionId?: string } = {}): Promise<unknown> => {
    if (method === 'Runtime.evaluate') {
      if (String(params.expression).includes('const selectors =')) return { result: { objectId: 'scope-object' } }
      return { result: { value: { url: 'https://main.test/', title: 'Main', vw: 800, vh: 600, scrollX: 0, scrollY: 0, scrollHeight: 600 } } }
    }
    if (method === 'Accessibility.getFullAXTree') {
      const id = String(params.frameId ?? (route.sessionId === 'oopif-a' ? 'outer' : route.sessionId === 'oopif-b' ? 'other' : 'main'))
      const frame = frames.find((f) => f.frameId === id)
      if (!frame || frame.sessionId !== route.sessionId) throw new Error(`Incorrect session for ${id}`)
      return { nodes: trees.get(id) }
    }
    if (method === 'DOM.describeNode') {
      if (params.objectId) return { node: { backendNodeId: 200 } }
      return { node: { backendNodeId: 200, shadowRoots: [{ children: [{ backendNodeId: 21 }] }] } }
    }
    if (method === 'DOM.getFrameOwner') {
      const owners: Record<string, number> = { outer: 100, leaf: 110, sibling: 111, other: 101 }
      return { backendNodeId: owners[String(params.frameId)] }
    }
    if (method === 'DOMSnapshot.captureSnapshot') {
      const ids = route.sessionId === 'oopif-a' ? [11, 21, 22, 31, 110, 111] : route.sessionId === 'oopif-b' ? [11] : [11, 100, 101]
      return { documents: [{ nodes: { backendNodeId: ids }, layout: { nodeIndex: ids.map((_, i) => i), bounds: ids.map((id) => [0, options.hiddenOuter && id === 100 ? 3000 : 0, 100, 40]) } }] }
    }
    if (method === 'Runtime.releaseObject') return {}
    throw new Error(`Unexpected method ${method}`)
  })
  const resolveFrame = vi.fn(async (query: string) => {
    const frame = frames.find((f) => f.frameId === query)
    return frame ? { ...frame, contextId: frame.frameId === 'leaf' ? 42 : undefined } : null
  })
  const session = {
    tabId: 1,
    ensureBaseDomains: vi.fn(async () => {}),
    enableDomain: vi.fn(async () => {}),
    ensureChildAccessibility: vi.fn(async () => {}),
    listFrames: vi.fn(async () => frames),
    resolveFrame,
    send,
  } as unknown as TabCDPSession
  return { session, send, resolveFrame, engine: new SnapshotEngine() }
}

describe('snapshot frame routing', () => {
  it('keeps the refs returned from a large frame usable after truncation, search, and subsequent finds', async () => {
    const leafControls = Array.from({ length: 6_250 }, (_, i): [number, string] => [1000 + i, 'Control ' + i])
    const { session, engine } = fixture({ leafControls })
    const options = { frame: 'leaf', maxChars: 375, interactiveOnly: true }
    const first = await engine.capture(session, options)
    expect(first.text).toContain('Control 0"')
    expect(first.truncated).toBe(true)
    expect(engine.getRef(1, 'e1')).toMatchObject({ name: 'Control 0', sessionId: 'oopif-a' })
    const search = await engine.capture(session, { ...options, search: 'Control 739"' })
    const match = search.text.match(/\[(e\d+)\] button "Control 739"/)![1]
    const node = { backendDOMNodeId: 1739, role: 'button', name: 'Control 739', sessionId: 'oopif-a' }
    expect(engine.getRef(1, match)).toMatchObject(node)
    expect(engine.registerRef(1, node)).toBe(match)
    expect(engine.registerRef(1, { ...node, sessionId: 'oopif-b' })).not.toBe(match)
    expect(Object.keys(engine.getAllRefs(1)).length).toBeLessThanOrEqual(5_000)
    engine.documentChanged(1)
    expect(engine.getRef(1, match)).toBeUndefined()
    expect(engine.registerRef(1, node)).not.toBe(match)
  })

  it('inherits a document frameId for controls that omit it, including scoped roots', () => {
    const nodes = tree('leaf', 20, [[21, 'Leaf action']])
    const result = formatAXTree(nodes, { sessionId: 'oopif-a', scopeBackendNodeId: 21 })
    expect(result.refs.e1).toMatchObject({ backendDOMNodeId: 21, frameId: 'leaf', sessionId: 'oopif-a' })
  })

  it('includes distinct documents sharing an OOPIF session and keeps identical backend IDs in other sessions separate', async () => {
    const { session, engine, send } = fixture()
    const result = await engine.capture(session)
    expect(Object.values(result.refs).map((r) => r.name)).toEqual([
      'Main action', 'Outer action', 'Leaf action', 'Leaf secondary', 'Sibling action', 'Other process action',
    ])
    expect(Object.values(result.refs).find((r) => r.name === 'Leaf action')).toMatchObject({ backendDOMNodeId: 21, frameId: 'leaf', sessionId: 'oopif-a' })
    expect(Object.values(result.refs).find((r) => r.name === 'Sibling action')).toMatchObject({ frameId: 'sibling', sessionId: 'oopif-a' })
    expect(send).toHaveBeenCalledWith('Accessibility.getFullAXTree', { frameId: 'leaf' }, { sessionId: 'oopif-a' })
  })

  it('renders embedded frame contents only once and preserves refs between full and targeted snapshots', async () => {
    const { session, engine } = fixture({ embedLeaf: true })
    const full = await engine.capture(session)
    const leafRef = Object.values(full.refs).find((r) => r.name === 'Leaf action')!
    expect(full.text.match(/button "Leaf action"/g)).toHaveLength(1)
    expect(full.totalRefs).toBe(6)
    const targeted = await engine.capture(session, { frame: 'leaf' })
    expect(targeted.refs[leafRef.ref]).toEqual(leafRef)
    expect(targeted.text).not.toContain('Outer action')
    expect(targeted.text).not.toContain('Sibling action')
    const repeated = await engine.capture(session)
    expect(repeated.text).toContain('No changes since last snapshot.')
    expect(repeated.refs).toEqual(full.refs)
  })

  it('budgets both targeted and searched output after filtering while retaining all refs', async () => {
    const leafControls = Array.from({ length: 120 }, (_, i): [number, string] => [1000 + i, `Action ${i} ${'x'.repeat(64)}`])
    const { session, engine } = fixture({ leafControls })
    for (const options of [{ frame: 'leaf' }, { frame: 'leaf', search: 'Action' }, { search: 'Action' }]) {
      const full = await engine.capture(session, { ...options, maxChars: 0 })
      const small = await engine.capture(session, { ...options, maxChars: 500 })
      expect(full.text.length).toBeGreaterThan(500)
      expect(small.text.length).toBeLessThanOrEqual(500)
      expect(small.truncated).toBe(true)
      expect(small.text).toContain('[Truncated:')
      expect(small.refs).toEqual(full.refs)
      const fullBody = full.text.slice(full.text.indexOf('\n\n') + 2).split('\n')
      const shownBody = small.text.slice(small.text.indexOf('\n\n') + 2).split('\n').slice(0, -1)
      expect(shownBody).toEqual(fullBody.slice(0, shownBody.length))
      expect(small.omittedLines).toBe(fullBody.length - shownBody.length)
    }
    const tail = await engine.capture(session, { frame: 'leaf', search: 'Action 119', maxChars: 500 })
    expect(tail.text).toContain('Action 119')
    expect(tail.truncated).toBe(false)
    const unchanged = await engine.capture(session, { showDiffSinceLastCall: true })
    expect(unchanged.text).toContain('No changes since last snapshot.')
    const miss = await engine.capture(session, { frame: 'leaf', search: 'NoSuchButton', maxChars: 500 })
    expect(miss.text).toContain('\nNo matches found for NoSuchButton')
    expect(miss).toMatchObject({ truncated: false, omittedLines: 0 })
  })

  it('routes a scope selector through the selected frame context and releases its remote object', async () => {
    const { session, engine, send } = fixture()
    const result = await engine.capture(session, { frame: 'leaf', scope: '#shadow-host' })
    expect(Object.values(result.refs).map((r) => r.name)).toEqual(['Leaf action'])
    expect(send).toHaveBeenCalledWith('Runtime.evaluate', expect.objectContaining({ contextId: 42 }), { sessionId: 'oopif-a' })
    expect(send).toHaveBeenCalledWith('DOM.describeNode', { backendNodeId: 200, depth: 4, pierce: true }, { sessionId: 'oopif-a' })
    expect(send).toHaveBeenCalledWith('Runtime.releaseObject', { objectId: 'scope-object' }, { sessionId: 'oopif-a' })
  })

  it('uses a scoped ref from a nested frame without falling back to its OOPIF root', async () => {
    const { session, engine, resolveFrame } = fixture()
    const full = await engine.capture(session)
    const leafRef = Object.values(full.refs).find((r) => r.name === 'Leaf action')!
    const scoped = await engine.capture(session, { scope: leafRef.ref })
    expect(resolveFrame).toHaveBeenCalledWith('leaf')
    expect(Object.values(scoped.refs)).toEqual([leafRef])
    await expect(engine.capture(session, { frame: 'sibling', scope: leafRef.ref })).rejects.toThrow('different frame')
  })

  it('keeps concurrently issued refs distinct across targeted frames', async () => {
    const { session, engine } = fixture()
    const results = await Promise.all(['leaf', 'sibling'].map((frame) => engine.capture(session, { frame })))
    const refs = results.flatMap((result) => Object.values(result.refs))
    expect(new Set(refs.map((ref) => ref.ref)).size).toBe(refs.length)
    for (const ref of refs) expect(engine.getRef(session.tabId, ref.ref)).toEqual(ref)
  })

  it('preserves main-document viewport scoping when the ref carries its frame ID', async () => {
    const { session, engine, resolveFrame } = fixture()
    const full = await engine.capture(session)
    const mainRef = Object.values(full.refs).find((r) => r.name === 'Main action')!
    const scoped = await engine.capture(session, { scope: mainRef.ref, viewportOnly: true })
    expect(resolveFrame).not.toHaveBeenCalled()
    expect(scoped.text).toContain('Mode: viewport')
    expect(Object.values(scoped.refs)).toEqual([mainRef])
  })

  it('excludes all descendants of an offscreen OOPIF while retaining other visible frames', async () => {
    const { session, engine, send } = fixture({ hiddenOuter: true })
    const result = await engine.capture(session, { viewportOnly: true })
    expect(Object.values(result.refs).map((r) => r.name)).toEqual(['Main action', 'Other process action'])
    expect(send.mock.calls.filter(([method, , route]) => method === 'DOMSnapshot.captureSnapshot' && route?.sessionId === 'oopif-a')).toHaveLength(1)
  })

  it('applies viewport filtering to a targeted frame and its ref without querying unrelated processes', async () => {
    const { session, engine, send } = fixture({ hiddenOuter: true })
    const all = await engine.capture(session, { frame: 'leaf' })
    const leaf = Object.values(all.refs)[0]
    expect(leaf.name).toBe('Leaf action')
    const viewport = await engine.capture(session, { frame: 'leaf', viewportOnly: true })
    expect(viewport.totalRefs).toBe(0)
    expect(viewport.text).toContain('viewport')
    expect(viewport.text).not.toContain('Leaf action')
    const scoped = await engine.capture(session, { scope: leaf.ref, viewportOnly: true })
    expect(scoped.totalRefs).toBe(0)
    expect(send.mock.calls.some(([, , route]) => route?.sessionId === 'oopif-b')).toBe(false)
    expect(engine.getRef(session.tabId, leaf.ref)).toEqual(leaf)
  })

  it('does not discover or include iframe documents when includeIframes is false', async () => {
    const { session, engine } = fixture()
    const result = await engine.capture(session, { includeIframes: false })
    expect(Object.values(result.refs).map((r) => r.name)).toEqual(['Main action'])
    expect(session.listFrames).not.toHaveBeenCalled()
  })
})
