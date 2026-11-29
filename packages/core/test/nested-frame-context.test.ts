import { describe, expect, it } from 'vitest'
import { TabCDPSession } from '../src/cdp-client.js'
import { evaluateInPage } from '../src/page/context.js'
import type { CDPEventPacket, CDPSendOptions, CDPTransport } from '../src/transport.js'

type FrameTree = {
  frame: { id: string; url: string; parentId?: string }
  childFrames?: FrameTree[]
}

function mockSession(options: {
  trees: Record<string, FrameTree>
  respond?: (method: string, params: Record<string, unknown>, sessionId?: string) => unknown
}) {
  let listener: (event: CDPEventPacket) => void = () => {}
  const calls: Array<{ method: string; params: Record<string, unknown>; sessionId?: string }> = []
  const transport = {
    mode: 'extension',
    onEvent(fn: typeof listener) {
      listener = fn
      return () => {}
    },
    async send(_tabId: number, method: string, params: Record<string, unknown> = {}, sendOptions?: CDPSendOptions) {
      const sessionId = sendOptions?.sessionId
      calls.push({ method, params, sessionId })
      const response = options.respond?.(method, params, sessionId)
      if (response !== undefined) return response
      if (method === 'Page.getFrameTree') return { frameTree: options.trees[sessionId ?? 'main'] }
      return {}
    },
  } as unknown as CDPTransport
  const session = new TabCDPSession(transport, 1)
  const emit = (method: string, params: Record<string, unknown>, sessionId?: string) => {
    listener({ tabId: 1, method, params, sessionId })
  }
  const attach = (sessionId: string, targetId: string, parentSessionId?: string) => emit(
    'Target.attachedToTarget',
    { sessionId, targetInfo: { targetId, type: 'iframe', url: options.trees[sessionId]?.frame.url ?? '' } },
    parentSessionId,
  )
  const context = (frameId: string, id: number, sessionId?: string) => emit(
    'Runtime.executionContextCreated', { context: { id, auxData: { frameId, isDefault: true } } }, sessionId,
  )
  return { session, calls, emit, attach, context }
}

const nestedTrees: Record<string, FrameTree> = {
  main: { frame: { id: 'main-frame', url: 'https://main.test/' } },
  'outer-session': {
    frame: { id: 'outer-frame', url: 'https://partner.test/outer', parentId: 'main-frame' },
    childFrames: [{ frame: { id: 'inner-frame', url: 'https://partner.test/inner' } }],
  },
}

describe('nested iframe session ownership and execution contexts', () => {
  it('lists in-process children within an OOPIF and preserves tree parent edges', async () => {
    const { session, attach } = mockSession({ trees: nestedTrees })
    attach('outer-session', 'outer-frame')

    const frames = await session.listFrames()
    expect(frames).toHaveLength(3)
    expect(frames.find((f) => f.frameId === 'main-frame')?.sessionId).toBeUndefined()
    expect(frames.find((f) => f.frameId === 'outer-frame')).toMatchObject({
      sessionId: 'outer-session', parentId: 'main-frame',
    })
    expect(frames.find((f) => f.frameId === 'inner-frame')).toMatchObject({
      sessionId: 'outer-session', parentId: 'outer-frame', url: 'https://partner.test/inner',
    })
  })

  it('does not assign an OOPIF session to a different in-process frame with the same URL', async () => {
    const trees = {
      ...nestedTrees,
      main: {
        ...nestedTrees.main,
        childFrames: [{ frame: { id: 'same-url-frame', url: nestedTrees['outer-session'].frame.url } }],
      },
    }
    const { session, attach } = mockSession({ trees })
    attach('outer-session', 'outer-frame')

    const frames = await session.listFrames()
    expect(frames.find((f) => f.frameId === 'same-url-frame')).toMatchObject({ parentId: 'main-frame' })
    expect(frames.find((f) => f.frameId === 'same-url-frame')?.sessionId).toBeUndefined()
    expect(frames.find((f) => f.frameId === 'outer-frame')?.sessionId).toBe('outer-session')
  })

  it('recovers a missing OOPIF parent from its actual owner document, without target parent metadata', async () => {
    const trees = {
      main: {
        frame: { id: 'main-frame', url: 'https://main.test/' },
        childFrames: [{ frame: { id: 'wrapper-frame', url: 'https://main.test/wrapper' } }],
      },
      'outer-session': {
        ...nestedTrees['outer-session'],
        frame: { id: 'outer-frame', url: 'https://partner.test/outer' },
      },
    }
    const mock = mockSession({
      trees,
      respond(method, params, sessionId) {
        if (method === 'DOM.getFrameOwner' && params.frameId === 'outer-frame' && !sessionId) {
          return { backendNodeId: 42 }
        }
        if (method === 'DOM.getDocument' && !sessionId) {
          expect(params.depth).toBe(0)
          return { root: { nodeId: 1, nodeType: 9 } }
        }
        if (method === 'DOM.pushNodesByBackendIdsToFrontend' && !sessionId) {
          mock.emit('DOM.setChildNodes', { parentId: 1, nodes: [{ nodeId: 2, nodeType: 1 }] })
          mock.emit('DOM.setChildNodes', { parentId: 2, nodes: [{
            nodeId: 3, frameId: 'wrapper-frame', contentDocument: { nodeId: 4, nodeType: 9 },
          }] })
          mock.emit('DOM.setChildNodes', { parentId: 4, nodes: [{
            nodeId: 5, backendNodeId: 42, frameId: 'outer-frame',
          }] })
          return { nodeIds: [5] }
        }
      },
    })
    mock.attach('outer-session', 'outer-frame')

    const frames = await mock.session.listFrames()
    expect(frames.find((f) => f.frameId === 'outer-frame')?.parentId).toBe('wrapper-frame')
    await mock.session.listFrames()
    expect(mock.calls.filter((call) => call.method === 'DOM.getDocument')).toHaveLength(1)
  })

  it('discovers recursively attached OOPIF sessions and deduplicates shared frame-tree entries', async () => {
    const trees = {
      main: {
        ...nestedTrees.main,
        childFrames: [{ frame: { id: 'outer-frame', url: 'https://partner.test/outer' } }],
      },
      'outer-session': {
        ...nestedTrees['outer-session'],
        childFrames: [{
          frame: { id: 'inner-frame', url: 'https://partner.test/inner' },
          childFrames: [{ frame: { id: 'leaf-frame', url: 'https://third.test/leaf' } }],
        }],
      },
      'leaf-session': { frame: { id: 'leaf-frame', url: 'https://third.test/leaf', parentId: 'inner-frame' } },
    }
    let added = false
    const mock = mockSession({
      trees,
      respond(method, _params, sessionId) {
        if (method === 'Target.setAutoAttach' && sessionId === 'outer-session' && !added) {
          added = true
          mock.attach('leaf-session', 'leaf-frame', 'outer-session')
        }
      },
    })
    mock.attach('outer-session', 'outer-frame')

    const frames = await mock.session.listFrames()
    expect(frames).toHaveLength(4)
    expect(frames.find((f) => f.frameId === 'leaf-frame')).toMatchObject({
      parentId: 'inner-frame', sessionId: 'leaf-session',
    })
    expect(frames.find((f) => f.frameId === 'inner-frame')?.sessionId).toBe('outer-session')
  })

  it('evaluates the requested child document using its session and execution context together', async () => {
    const mock = mockSession({
      trees: nestedTrees,
      respond(method, params, sessionId) {
        if (method === 'Runtime.evaluate') return { result: { value: { sessionId, contextId: params.contextId } } }
      },
    })
    mock.attach('outer-session', 'outer-frame')
    mock.context('outer-frame', 7, 'outer-session')
    mock.context('inner-frame', 8, 'outer-session')

    expect(await evaluateInPage(mock.session, 'location.href', { frame: 'https://partner.test/inner' })).toEqual({
      sessionId: 'outer-session', contextId: 8,
    })
  })

  it('creates a missing execution context in the owning session without universal access', async () => {
    const mock = mockSession({
      trees: nestedTrees,
      respond(method, params, sessionId) {
        if (method === 'Page.createIsolatedWorld' && params.frameId === 'inner-frame' && sessionId === 'outer-session') {
          return { executionContextId: 81 }
        }
      },
    })
    mock.attach('outer-session', 'outer-frame')

    expect(await mock.session.resolveFrame('inner-frame')).toMatchObject({ sessionId: 'outer-session', contextId: 81 })
    const creation = mock.calls.find((c) => c.method === 'Page.createIsolatedWorld')!
    expect(creation.params).not.toHaveProperty('grantUniversalAccess')
  })

  it('keeps main-session frames on the main session', async () => {
    const mock = mockSession({
      trees: {
        main: {
          ...nestedTrees.main,
          childFrames: [{ frame: { id: 'local-frame', url: 'https://main.test/local' } }],
        },
      },
    })
    mock.context('local-frame', 9)
    expect(await mock.session.resolveFrame('local-frame')).toMatchObject({ contextId: 9, sessionId: undefined })
  })

  it('scopes destruction and clearing of reused context IDs to their CDP sessions', () => {
    const mock = mockSession({ trees: nestedTrees })
    mock.context('main-frame', 7)
    mock.context('outer-frame', 7, 'outer-session')
    mock.context('inner-frame', 8, 'outer-session')
    mock.emit('Runtime.executionContextDestroyed', { executionContextId: 7 }, 'outer-session')
    expect(mock.session.getExecutionContextForFrame('main-frame')).toBe(7)
    expect(mock.session.getExecutionContextForFrame('outer-frame', 'outer-session')).toBeUndefined()
    expect(mock.session.getExecutionContextForFrame('inner-frame', 'outer-session')).toBe(8)
    mock.emit('Runtime.executionContextsCleared', {}, 'outer-session')
    expect(mock.session.getExecutionContextForFrame('main-frame')).toBe(7)
    expect(mock.session.getExecutionContextForFrame('inner-frame', 'outer-session')).toBeUndefined()
  })

  it('does not use a detached child session context', () => {
    const mock = mockSession({ trees: nestedTrees })
    mock.attach('outer-session', 'outer-frame')
    mock.context('inner-frame', 8, 'outer-session')
    mock.emit('Target.detachedFromTarget', { sessionId: 'outer-session' })
    expect(mock.session.getExecutionContextForFrame('inner-frame', 'outer-session')).toBeUndefined()
  })

  it('fails explicitly instead of evaluating the session root when a child context is unavailable', async () => {
    const mock = mockSession({ trees: nestedTrees })
    mock.attach('outer-session', 'outer-frame')
    await expect(evaluateInPage(mock.session, 'document.title', { frame: 'inner-frame' }))
      .rejects.toThrow('Execution context unavailable for frame: inner-frame')
    expect(mock.calls.some((c) => c.method === 'Runtime.evaluate')).toBe(false)
  })

  it('only reads frame trees on repeated enumeration after initialization', async () => {
    const mock = mockSession({ trees: nestedTrees })
    mock.attach('outer-session', 'outer-frame')
    await mock.session.listFrames()
    const firstCallCount = mock.calls.length
    expect(await mock.session.listFrames()).toHaveLength(3)
    expect(mock.calls.slice(firstCallCount).map((call) => call.method)).toEqual([
      'Page.getFrameTree', 'Page.getFrameTree',
    ])
    expect(mock.calls.filter((call) => call.method === 'Target.setAutoAttach' && call.sessionId === 'outer-session')).toHaveLength(1)
    expect(mock.calls.filter((call) => call.method === 'Page.enable' && call.sessionId === 'outer-session')).toHaveLength(1)
  })

  it('shares a frame-tree read between simultaneous callers', async () => {
    const mock = mockSession({ trees: nestedTrees })
    mock.attach('outer-session', 'outer-frame')
    const [first, second] = await Promise.all([mock.session.listFrames(), mock.session.listFrames()])
    expect(first).toEqual(second)
    expect(mock.calls.filter((call) => call.method === 'Page.getFrameTree')).toHaveLength(2)
  })

  it('keeps session collection order when frame-tree responses arrive in different orders', async () => {
    const trees: Record<string, FrameTree> = {
      ...nestedTrees,
      'second-session': { frame: { id: 'second-frame', url: 'https://second.test/', parentId: 'main-frame' } },
    }
    let slowSession = 'outer-session'
    const mock = mockSession({
      trees,
      respond(method, _params, sessionId) {
        if (method === 'Page.getFrameTree' && sessionId === slowSession) {
          return Promise.resolve().then(() => Promise.resolve().then(() => ({ frameTree: trees[sessionId] })))
        }
      },
    })
    mock.attach('outer-session', 'outer-frame')
    mock.attach('second-session', 'second-frame')
    const first = (await mock.session.listFrames()).map((frame) => frame.frameId)
    slowSession = 'second-session'
    const second = (await mock.session.listFrames()).map((frame) => frame.frameId)
    expect(first).toEqual(['main-frame', 'outer-frame', 'inner-frame', 'second-frame'])
    expect(second).toEqual(first)
  })

  it('discards an in-flight detached session and removes descendant contexts', async () => {
    const trees: Record<string, FrameTree> = {
      ...nestedTrees,
      'leaf-session': { frame: { id: 'leaf-frame', url: 'https://leaf.test/', parentId: 'inner-frame' } },
    }
    let detach = true
    const mock = mockSession({
      trees,
      respond(method, _params, sessionId) {
        if (method === 'Page.getFrameTree' && sessionId === 'outer-session' && detach) {
          detach = false
          mock.emit('Target.detachedFromTarget', { sessionId: 'outer-session' })
          return { frameTree: trees['outer-session'] }
        }
      },
    })
    mock.attach('outer-session', 'outer-frame')
    mock.attach('leaf-session', 'leaf-frame', 'outer-session')
    mock.context('leaf-frame', 12, 'leaf-session')
    expect((await mock.session.listFrames()).map((frame) => frame.frameId)).toEqual(['main-frame'])
    expect(mock.session.getChildSessions()).toEqual([])
    expect(mock.session.getExecutionContextForFrame('leaf-frame', 'leaf-session')).toBeUndefined()

    mock.attach('outer-session', 'outer-frame')
    expect(await mock.session.listFrames()).toHaveLength(3)
    expect(mock.calls.filter((call) => call.method === 'Page.enable' && call.sessionId === 'outer-session')).toHaveLength(2)
  })

  it('terminates repeated topology changes and allows a later stable retry', async () => {
    let changing = true
    let mainReads = 0
    const mock = mockSession({
      trees: nestedTrees,
      respond(method, _params, sessionId) {
        if (method === 'Page.getFrameTree' && !sessionId) {
          mainReads++
          // Stop after ten changes so an unbounded implementation fails without hanging the suite.
          if (changing && mainReads <= 10) {
            mock.emit('Page.frameNavigated', { frame: { id: 'main-frame' } })
          }
        }
      },
    })
    mock.attach('outer-session', 'outer-frame')
    await expect(mock.session.listFrames()).rejects.toThrow('retry after the page settles')
    expect(mainReads).toBe(3)

    changing = false
    expect(await mock.session.listFrames()).toHaveLength(3)
  })

  it('bounds discovery when every child-tree read creates another session', async () => {
    const trees: Record<string, FrameTree> = { main: nestedTrees.main }
    let created = 0
    let growing = true
    const attachNext = () => {
      const id = ++created
      trees[`session-${id}`] = {
        frame: { id: `frame-${id}`, url: `https://child.test/${id}`, parentId: 'main-frame' },
      }
      mock.attach(`session-${id}`, `frame-${id}`)
    }
    const mock = mockSession({
      trees,
      respond(method, _params, sessionId) {
        if (method === 'Page.getFrameTree' && sessionId && growing && created < 40) attachNext()
      },
    })
    attachNext()
    await expect(mock.session.listFrames()).rejects.toThrow('retry after the page settles')
    expect(created).toBeLessThan(40)

    growing = false
    const frames = await mock.session.listFrames()
    expect(frames).toHaveLength(created + 1)
    expect(new Set(frames.map((frame) => frame.frameId)).size).toBe(frames.length)
  })
})
