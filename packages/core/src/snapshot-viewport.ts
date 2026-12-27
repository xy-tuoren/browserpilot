import type { FrameInfo } from '@browserpilot/protocol'
import type { TabCDPSession } from './cdp-client.js'
import { frameViewports } from './page/frame-viewport.js'
import { obliqueEdges, type Clip, type Point } from './page/frame-transform.js'

type Viewport = { vw: number; vh: number; scrollX: number; scrollY: number }
interface LayoutDocument {
  frameId?: number
  nodes?: { backendNodeId?: number[] }
  layout?: { nodeIndex?: number[]; bounds?: number[][] }
  scrollOffsetX?: number
  scrollOffsetY?: number
}
interface Renderer {
  documents: Map<string, LayoutDocument>
  root?: LayoutDocument
  visible: Set<number>
}

// Keep a small amount of context outside the outermost viewport. Do not add
// the same padding at every iframe boundary or through a clipping ancestor.
const ROOT_MARGIN = 120

function collect(
  visible: Set<number>, doc: LayoutDocument, clip: Clip, polygon?: Point[],
  sx = doc.scrollOffsetX ?? 0, sy = doc.scrollOffsetY ?? 0,
) {
  const ids = doc.nodes?.backendNodeId
  const indices = doc.layout?.nodeIndex
  const bounds = doc.layout?.bounds
  if (!ids || !indices || !bounds || clip.left >= clip.right || clip.top >= clip.bottom) return
  const edges = polygon && obliqueEdges(polygon)
  for (let i = 0; i < indices.length; i++) {
    const id = ids[indices[i]]
    const box = bounds[i]
    if (!id || !box || box.length < 4 || box[2] <= 0 || box[3] <= 0) continue
    const x = box[0] - sx, y = box[1] - sy, right = x + box[2], bottom = y + box[3]
    if (right <= clip.left || bottom <= clip.top || x >= clip.right || y >= clip.bottom) continue
    if (edges?.some(e => {
      const low = e.x * (e.x >= 0 ? x : right) + e.y * (e.y >= 0 ? y : bottom)
      const high = e.x * (e.x >= 0 ? right : x) + e.y * (e.y >= 0 ? bottom : y)
      return low >= e.max || high <= e.min
    })) continue
    visible.add(id)
  }
}

/** Read each renderer once. DOMSnapshot reports layout coordinates separately
 * for every document, even for several same-origin frames sharing one session.
 * The views share a visibility set because an AX tree can embed a child tree. */
export function snapshotViewport(session: TabCDPSession, main: Promise<Viewport | undefined>) {
  const renderers = new Map<string | undefined, Promise<Renderer | undefined>>()
  let project: ReturnType<typeof frameViewports> | undefined

  const read = async (sessionId?: string): Promise<Renderer | undefined> => {
    const snapshot = await session.send<{ strings?: string[]; documents?: LayoutDocument[] }>(
      'DOMSnapshot.captureSnapshot', { computedStyles: [] }, { sessionId },
    ).catch(() => null)
    if (!snapshot?.documents?.length) return
    const documents = new Map<string, LayoutDocument>()
    for (const doc of snapshot.documents) {
      const id = doc.frameId !== undefined && snapshot.strings?.[doc.frameId]
      if (id) documents.set(id, doc)
    }
    return { documents, root: snapshot.documents[0], visible: new Set() }
  }
  const load = (sessionId?: string) => {
    if (!renderers.has(sessionId)) renderers.set(sessionId, read(sessionId))
    return renderers.get(sessionId)!
  }

  const root = async (sessionId?: string) => {
    const [renderer, view] = await Promise.all([
      load(sessionId),
      sessionId ? session.send<{ result?: { value?: Viewport } }>('Runtime.evaluate', {
        expression: '({vw: innerWidth, vh: innerHeight, scrollX, scrollY})', returnByValue: true,
      }, { sessionId }).then(result => result.result?.value).catch(() => undefined) : main,
    ])
    if (!renderer?.root || !view?.vw || !view.vh) return
    collect(renderer.visible, renderer.root, {
      left: -ROOT_MARGIN, top: -ROOT_MARGIN, right: view.vw + ROOT_MARGIN, bottom: view.vh + ROOT_MARGIN,
    }, undefined, view.scrollX, view.scrollY)
    return renderer.visible
  }
  const roots = new Map<string | undefined, Promise<Set<number> | undefined>>([[undefined, root()]])
  const rootIds = (id?: string) => {
    if (!roots.has(id)) roots.set(id, root(id))
    return roots.get(id)!
  }

  // Older transports can omit the document identifier table. At minimum,
  // verify every parent before accepting a renderer-wide visibility result.
  const unindexed = async (frame: FrameInfo, frames: Map<string, FrameInfo>) => {
    const seen = new Set<string>()
    for (let child: FrameInfo | undefined = frame; child?.parentId; child = frames.get(child.parentId)) {
      if (seen.has(child.frameId)) return new Set<number>()
      seen.add(child.frameId)
      const sessionId = frames.get(child.parentId)?.sessionId
      const [owner, parents] = await Promise.all([
        session.send<{ backendNodeId?: number }>('DOM.getFrameOwner', { frameId: child.frameId }, { sessionId }).catch(() => null),
        rootIds(sessionId),
      ])
      if (owner?.backendNodeId && parents && !parents.has(owner.backendNodeId)) return new Set<number>()
    }
    return rootIds(frame.sessionId)
  }

  return {
    main: rootIds(),
    async forFrame(frame: FrameInfo, frames: Map<string, FrameInfo>) {
      if (!frame.parentId) return rootIds(frame.sessionId)
      const renderer = await load(frame.sessionId)
      if (!renderer?.documents.size) return unindexed(frame, frames)
      const doc = renderer.documents.get(frame.frameId)
      if (!doc) return new Set<number>()
      project ??= frameViewports(session, [...frames.values()], { rootMargin: ROOT_MARGIN })
      const viewport = await project(frame)
      collect(renderer.visible, doc, viewport.clip, viewport.points)
      return renderer.visible
    },
  }
}
