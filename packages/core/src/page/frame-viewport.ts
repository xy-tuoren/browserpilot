import type { FrameInfo } from '@browserpilot/protocol'
import type { TabCDPSession } from '../cdp-client.js'
import { readFrameIdAndRelease } from '../locator/evaluator.js'
import type { ResolvedElement } from './types.js'
import { compose, frameClip, project, projectBox, type Clip, type Point, type Transform } from './frame-transform.js'

type Owner = Transform & {
  width: number; height: number; clip: Clip
  blocked?: 'offscreen' | 'occluded'
  underOwnPill?: boolean
}
export interface FrameViewport extends Transform {
  clip: Clip
  points: Point[]
}

export class FrameTransformError extends Error {}

// Injected once per document search. Cache scroll-container bounds across
// siblings and walk through open shadow hosts as well as ordinary ancestors.
export const CLIP_ANCESTORS = `
  const scrollBounds = new WeakMap();
  function clipAncestors(el, clip) {
    const win = el.ownerDocument.defaultView;
    const parent = node => node.assignedSlot || node.parentElement || node.getRootNode().host;
    if (win.getComputedStyle(el).position === 'fixed') return;
    for (let node = parent(el); node && node !== el.ownerDocument.documentElement; node = parent(node)) {
      let bounds = scrollBounds.get(node);
      if (bounds === undefined) {
        const style = win.getComputedStyle(node);
        const cropX = style.overflowX !== 'visible', cropY = style.overflowY !== 'visible';
        bounds = { fixed: style.position === 'fixed' };
        if ((cropX || cropY) && style.display !== 'contents') {
          const rect = node.getBoundingClientRect();
          const sx = node.offsetWidth ? rect.width / node.offsetWidth : 1;
          const sy = node.offsetHeight ? rect.height / node.offsetHeight : 1;
          if (cropX) {
            bounds.left = rect.left + node.clientLeft * sx;
            bounds.right = bounds.left + node.clientWidth * sx;
          }
          if (cropY) {
            bounds.top = rect.top + node.clientTop * sy;
            bounds.bottom = bounds.top + node.clientHeight * sy;
          }
        }
        scrollBounds.set(node, bounds);
      }
      if (bounds.left !== undefined) {
        clip.left = Math.max(clip.left, bounds.left);
        clip.right = Math.min(clip.right, bounds.right);
      }
      if (bounds.top !== undefined) {
        clip.top = Math.max(clip.top, bounds.top);
        clip.bottom = Math.min(clip.bottom, bounds.bottom);
      }
      if (bounds.fixed || clip.left >= clip.right || clip.top >= clip.bottom) break;
    }
  }
`

// Read the owner in its own document. window.frameElement is null across origins
// even when Chromium hosts both documents in the same renderer process.
const OWNER_GEOMETRY = `async function({point, scroll, settle, margin = 0}) {
  if (!this.isConnected) return null;
  const win = this.ownerDocument.defaultView;
  // The OOPIF compositor can still route input with the previous transform
  // for one frame after layout. Never stall a hidden tab on a suspended rAF.
  if (settle && !this.ownerDocument.hidden) {
    await new Promise(resolve => {
      const timer = win.setTimeout(resolve, 64);
      win.requestAnimationFrame(() => win.requestAnimationFrame(() => {
        win.clearTimeout(timer);
        resolve();
      }));
    });
    if (!this.isConnected) return null;
  }
  const style = win.getComputedStyle(this);
  const rect = this.getBoundingClientRect();
  // Compose the linear part of CSS transforms, including transforms on shadow hosts.
  // Translation and transform-origin are already reflected in the border box centre.
  let matrix = new win.DOMMatrixReadOnly();
  for (let node = this; node; node = node.assignedSlot || node.parentElement || node.getRootNode().host) {
    const s = win.getComputedStyle(node);
    if (s.display === 'contents') continue;
    if (s.offsetPath && s.offsetPath !== 'none') return { unsupported: true };
    if (s.transform !== 'none') {
      const m = new win.DOMMatrixReadOnly(s.transform);
      if (!m.is2D) return { unsupported: true };
      matrix = m.multiply(matrix);
    }
    if (s.scale && s.scale !== 'none') {
      const scale = s.scale.split(' ').map(Number);
      matrix = new win.DOMMatrixReadOnly().scale(scale[0], scale[1] ?? scale[0]).multiply(matrix);
    }
    if (s.rotate && s.rotate !== 'none') {
      const angle = s.rotate.replace(/^z /, '');
      if (angle.includes(' ') || !angle.endsWith('deg')) return { unsupported: true };
      matrix = new win.DOMMatrixReadOnly().rotate(parseFloat(angle)).multiply(matrix);
    }
  }
  const pxOf = key => parseFloat(style[key]) || 0;
  const left = pxOf('borderLeftWidth') + pxOf('paddingLeft');
  const top = pxOf('borderTopWidth') + pxOf('paddingTop');
  const insetX = left + pxOf('borderRightWidth') + pxOf('paddingRight');
  const insetY = top + pxOf('borderBottomWidth') + pxOf('paddingBottom');
  const bw = pxOf('width') + (style.boxSizing === 'border-box' ? 0 : insetX) || this.offsetWidth;
  const bh = pxOf('height') + (style.boxSizing === 'border-box' ? 0 : insetY) || this.offsetHeight;
  const width = bw - insetX, height = bh - insetY;
  // Fit the transformed extents to the measured box to account for CSS zoom.
  const sx = rect.width / (Math.abs(matrix.a) * bw + Math.abs(matrix.c) * bh || 1);
  const sy = rect.height / (Math.abs(matrix.b) * bw + Math.abs(matrix.d) * bh || 1);
  const a = matrix.a * sx, c = matrix.c * sx, b = matrix.b * sy, d = matrix.d * sy;
  const x = rect.left + rect.width / 2 + a * (left - bw / 2) + c * (top - bh / 2);
  const y = rect.top + rect.height / 2 + b * (left - bw / 2) + d * (top - bh / 2);
  if (![a,b,c,d,x,y].every(Number.isFinite)) return { unsupported: true };
  const clip = { left: -margin, top: -margin, right: win.innerWidth + margin, bottom: win.innerHeight + margin };
  ${CLIP_ANCESTORS}
  clipAncestors(this, clip);
  if (Math.abs(a*d - b*c) < 1e-9 || !this.getClientRects().length || style.visibility !== 'visible' ||
    this.checkVisibility?.({checkOpacity: true, checkVisibilityCSS: true}) === false) {
    clip.right = clip.left;
    clip.bottom = clip.top;
  }
  const info = { x, y, a, b, c, d, width, height, clip };
  if (!point) return info;
  const px = x + a * point.x + c * point.y, py = y + b * point.x + d * point.y;
  if (px < clip.left || py < clip.top || px >= clip.right || py >= clip.bottom) {
    if (scroll) this.scrollIntoView({block:'center', inline:'center', behavior:'instant'});
    info.blocked = 'offscreen';
    return info;
  }
  const hit = () => {
    let node = this.ownerDocument.elementFromPoint(px, py);
    while (node?.shadowRoot) {
      const next = node.shadowRoot.elementFromPoint(px, py);
      if (!next || next === node) break;
      node = next;
    }
    return node;
  };
  let node = hit();
  if (node?.id === '__browserpilot_ui_host' && win === win.top) {
    const host = node, display = host.style.display;
    host.style.display = 'none';
    try { node = hit(); } finally { host.style.display = display; }
    info.underOwnPill = true;
  }
  if (node !== this) info.blocked = 'occluded';
  return info;
}`

async function ownerGeometry(
  session: TabCDPSession, frameId: string, sessionId: string | undefined,
  options: { point?: Point; scroll?: boolean; settle?: boolean; margin?: number },
): Promise<Owner> {
  const route = { sessionId }
  const { backendNodeId } = await session.send<{ backendNodeId: number }>('DOM.getFrameOwner', { frameId }, route)
  const { object } = await session.send<{ object: { objectId: string } }>('DOM.resolveNode', { backendNodeId }, route)
  try {
    const { result } = await session.send<{ result?: { value?: Owner | { unsupported: true } } }>('Runtime.callFunctionOn', {
      objectId: object.objectId, functionDeclaration: OWNER_GEOMETRY, returnByValue: true, awaitPromise: true,
      arguments: [{ value: options }],
    }, route)
    if (!result?.value) throw new Error('Frame owner changed during observation.')
    if ('unsupported' in result.value) throw new FrameTransformError('Cannot safely project a 3D or motion-path iframe. Return it to a flat layout and observe again.')
    return result.value
  } finally {
    void session.send('Runtime.releaseObject', { objectId: object.objectId }, route).catch(() => {})
  }
}

/** Same-origin chains can resolve entirely in a parent execution context. */
export async function elementFrameId(
  session: TabCDPSession, el: Pick<ResolvedElement, 'objectId' | 'sessionId' | 'frameId'>, localOwner?: boolean,
) {
  let frameId = el.frameId
  if (localOwner) {
    const { result } = await session.send<{ result: { objectId?: string } }>('Runtime.callFunctionOn', {
      objectId: el.objectId, functionDeclaration: 'function() { return this.ownerDocument.defaultView.frameElement; }',
    }, { sessionId: el.sessionId })
    frameId = result.objectId ? await readFrameIdAndRelease(session, result.objectId, el.sessionId) : undefined
  }
  if (!frameId) throw new Error('The target iframe is no longer available.')
  return frameId
}

export async function measureFrameBox(
  session: TabCDPSession, el: ResolvedElement, localOwner?: boolean,
) {
  const frameId = await elementFrameId(session, el, localOwner)
  const frames = await session.listFrames()
  const frame = frames.find(item => item.frameId === frameId)
  if (!frame?.parentId) throw new Error('The target frame detached.')
  const geometry = await frameViewports(session, frames, { settle: true })(frame)
  const localPoint = { x: el.box.x + el.box.width / 2, y: el.box.y + el.box.height / 2 }
  const center = project(geometry, localPoint)
  const box = projectBox(geometry, el.box)
  const frameOffset = { x: center.x - localPoint.x, y: center.y - localPoint.y }
  return { ...el, frameId, localPoint, box, center, frameOffset }
}

/** A hit in a child document is insufficient. Verify the actual iframe owner
 * under the projected point in every parent, including intermediate OOPIFs. */
export async function projectFramePoint(session: TabCDPSession, frameId: string, local: Point, scroll: boolean) {
  const frames = new Map((await session.listFrames()).map(frame => [frame.frameId, frame]))
  let child = frames.get(frameId)
  if (!child?.parentId) throw new Error('The target frame detached.')
  const seen = new Set<string>()
  let center = local
  let transform: Transform = { a: 1, b: 0, c: 0, d: 1, x: 0, y: 0 }
  let underOwnPill = false
  while (child.parentId) {
    const parent = frames.get(child.parentId)
    if (!parent || seen.has(child.frameId)) throw new Error('The target frame changed.')
    seen.add(child.frameId)
    const owner = await ownerGeometry(session, child.frameId, parent.sessionId, { point: center, scroll })
    if (owner.blocked) return { blocked: owner.blocked } as const
    center = project(owner, center)
    transform = compose(owner, transform)
    underOwnPill ||= !!owner.underOwnPill
    child = parent
  }
  return { center, transform, underOwnPill } as const
}

/** Check again after a human review, without scrolling or retargeting. */
export async function framePointUnchanged(session: TabCDPSession, el: ResolvedElement) {
  if (!el.frameId || !el.localPoint) return true
  const hit = await projectFramePoint(session, el.frameId, el.localPoint, false).catch(() => null)
  return !!hit?.center && !hit.underOwnPill &&
    Math.abs(hit.center.x - el.center.x) < 0.5 && Math.abs(hit.center.y - el.center.y) < 0.5
}

/** One per observation. Siblings share ancestor reads, never stale measurements
 * from a previous search, navigation or scroll. */
export function frameViewports(
  session: TabCDPSession, frames: FrameInfo[], options: { settle?: boolean; rootMargin?: number } = {},
) {
  const directory = new Map(frames.map(frame => [frame.frameId, frame]))
  const pending = new Map<string, Promise<FrameViewport>>()
  const measure = async (frame: FrameInfo, path: Set<string>): Promise<FrameViewport> => {
    const parent = frame.parentId && directory.get(frame.parentId)
    if (!parent) throw new Error('Frame parent unavailable. List frames again.')
    const [owner, outer] = await Promise.all([
      ownerGeometry(session, frame.frameId, parent.sessionId, {
        settle: options.settle, margin: parent.parentId ? 0 : options.rootMargin,
      }),
      parent.parentId ? resolve(parent, path) : undefined,
    ])
    return { ...(outer ? compose(outer, owner) : owner), ...frameClip(owner, outer?.points) }
  }
  function resolve(frame: FrameInfo, path = new Set<string>()): Promise<FrameViewport> {
    if (path.has(frame.frameId)) throw new Error('Invalid frame ancestry.')
    if (!pending.has(frame.frameId)) pending.set(frame.frameId, measure(frame, path.add(frame.frameId)))
    return pending.get(frame.frameId)!
  }
  return resolve
}
