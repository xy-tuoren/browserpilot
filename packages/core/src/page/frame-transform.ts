import type { BoundingBox } from '@browserpilot/protocol'

export interface Point { x: number; y: number }
export interface Clip { left: number; top: number; right: number; bottom: number }
/** Maps a point in an iframe's content viewport to its parent (CSS coordinates). */
export interface Transform extends Point { a: number; b: number; c: number; d: number }

export function project(t: Transform, p: Point): Point {
  return { x: t.a * p.x + t.c * p.y + t.x, y: t.b * p.x + t.d * p.y + t.y }
}

export function compose(outer: Transform, inner: Transform): Transform {
  return {
    ...project(outer, inner),
    a: outer.a * inner.a + outer.c * inner.b,
    b: outer.b * inner.a + outer.d * inner.b,
    c: outer.a * inner.c + outer.c * inner.d,
    d: outer.b * inner.c + outer.d * inner.d,
  }
}

/** Map the centre and the two extents. A reflection must still have positive dimensions. */
export function projectBox(t: Transform, box: BoundingBox): BoundingBox {
  const center = project(t, { x: box.x + box.width / 2, y: box.y + box.height / 2 })
  const width = Math.abs(t.a) * box.width + Math.abs(t.c) * box.height
  const height = Math.abs(t.b) * box.width + Math.abs(t.d) * box.height
  return { x: center.x - width / 2, y: center.y - height / 2, width, height }
}

function rectangle(r: Clip) {
  return [{ x: r.left, y: r.top }, { x: r.right, y: r.top }, { x: r.right, y: r.bottom }, { x: r.left, y: r.bottom }]
}

/** Convex clipping keeps a rotated frame's offscreen corners out of find --viewport. */
function crop(vertices: Point[], bounds: Clip): Point[] {
  if (bounds.left >= bounds.right || bounds.top >= bounds.bottom) return []
  for (const [axis, edge, side] of [
    ['x', bounds.left, 1], ['x', bounds.right, -1], ['y', bounds.top, 1], ['y', bounds.bottom, -1],
  ] as const) {
    if (!vertices.length) break
    const result: Point[] = []
    let prev = vertices[vertices.length - 1]
    for (const p of vertices) {
      const inside = (p[axis] - edge) * side >= 0
      if (inside !== ((prev[axis] - edge) * side >= 0)) {
        const t = (edge - prev[axis]) / (p[axis] - prev[axis])
        result.push({ x: prev.x + t * (p.x - prev.x), y: prev.y + t * (p.y - prev.y) })
      }
      if (inside) result.push(p)
      prev = p
    }
    vertices = result
  }
  return vertices
}

export function frameClip(
  owner: Transform & { clip: Clip; width: number; height: number }, inherited?: Point[],
) {
  const { a, b, c, d, x, y, clip, width, height } = owner
  const det = a * d - b * c
  const parent = crop(inherited ?? rectangle(clip), clip)
  const points = Math.abs(det) < 1e-9 ? [] : crop(parent.map(p => ({
    x: (d * (p.x - x) - c * (p.y - y)) / det,
    y: (a * (p.y - y) - b * (p.x - x)) / det,
  })), { left: 0, top: 0, right: width, bottom: height })
  const xs = points.map(p => p.x), ys = points.map(p => p.y)
  return {
    points,
    clip: points.length ? {
      left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys),
    } : { left: 0, top: 0, right: 0, bottom: 0 },
  }
}

/** A candidate already intersects the polygon's bounding rectangle. Only
 * non-axis-aligned edges can still separate it from the visible polygon. */
export function obliqueEdges(points: Point[]) {
  return points.flatMap((p, i) => {
    const next = points[(i + 1) % points.length]
    const x = next.y - p.y, y = p.x - next.x
    if (Math.abs(x) < 1e-7 || Math.abs(y) < 1e-7) return []
    const values = points.map(v => x * v.x + y * v.y)
    return [{ x, y, min: Math.min(...values), max: Math.max(...values) }]
  })
}
