import fs from 'node:fs/promises'
import path from 'node:path'
import zlib from 'node:zlib'

function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
  }
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0)
  return Buffer.concat([len, typeBuf, data, crc])
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v
}

function lerp(a, b, t) {
  return a + (b - a) * t
}

function smoothstep(edge0, edge1, x) {
  const t = clamp01((x - edge0) / (edge1 - edge0))
  return t * t * (3 - 2 * t)
}

/** Exact SDF of a rounded rectangle centered at (0.5, 0.5). */
function sdRoundedBox(x, y, halfW, halfH, radius) {
  const dx = Math.abs(x - 0.5) - halfW + radius
  const dy = Math.abs(y - 0.5) - halfH + radius
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - radius
}

/** Exact SDF of a capsule (line segment with rounded caps) from (ax, ay) to (bx, by). */
function sdCapsule(px, py, ax, ay, bx, by, r) {
  const pax = px - ax
  const pay = py - ay
  const bax = bx - ax
  const bay = by - ay
  const h = clamp01((pax * bax + pay * bay) / (bax * bax + bay * bay))
  return Math.hypot(pax - bax * h, pay - bay * h) - r
}

/** Smooth 4-point geometric spark (astroid-like concave star) centered at (cx, cy). */
function sdFourPointSpark(px, py, cx, cy, radius) {
  const x = Math.abs(px - cx) / radius
  const y = Math.abs(py - cy) / radius
  // Concave superellipse p = 0.62 gives a crisp modern AI/pilot 4-point star
  const d = Math.pow(Math.pow(x, 0.62) + Math.pow(y, 0.62), 1 / 0.62) - 1
  return d * radius * 0.55
}

function blendOver(dstR, dstG, dstB, dstA, srcR, srcG, srcB, srcA) {
  const sa = clamp01(srcA)
  const da = clamp01(dstA)
  const outA = sa + da * (1 - sa)
  if (outA <= 1e-6) return [0, 0, 0, 0]
  return [
    (srcR * sa + dstR * da * (1 - sa)) / outA,
    (srcG * sa + dstG * da * (1 - sa)) / outA,
    (srcB * sa + dstB * da * (1 - sa)) / outA,
    outA,
  ]
}

/**
 * Evaluates the BrowserPilot Ceramic Light icon at normalized coordinate (nx, ny) in [0, 1].
 * Palette: frosted ceramic off-white squircle (#FFFFFF -> #F4F6FA -> #E8ECF3) with subtle slate hairline rim,
 * deep obsidian-ink `>_` prompt (#111827), and emerald-teal 4-point pilot spark (#0D9488).
 */
function sampleIcon(nx, ny, size) {
  const pad = size <= 16 ? 0.02 : 0.04
  const half = 0.5 - pad
  const corner = size <= 16 ? 0.24 : 0.235
  const bgDist = sdRoundedBox(nx, ny, half, half, corner)
  // Supersampling already performs geometric AA, so keep SDF transition tight & razor crisp
  const aa = 0.25 / size

  if (bgDist > aa * 2) return [0, 0, 0, 0]
  const bgMask = 1 - smoothstep(-aa, aa, bgDist)

  // Frosted ceramic off-white gradient: pure porcelain white -> cool pearl -> subtle slate mist
  const gradT = clamp01(nx * 0.45 + ny * 0.7 - 0.08)
  let r, g, b
  if (gradT < 0.5) {
    const k = gradT * 2
    r = lerp(255, 244, k)
    g = lerp(255, 246, k)
    b = lerp(255, 250, k)
  } else {
    const k = (gradT - 0.5) * 2
    r = lerp(244, 232, k)
    g = lerp(246, 236, k)
    b = lerp(250, 243, k)
  }

  // Subtle emerald-teal ambient bloom behind the 4-point pilot spark
  const glowDist = Math.hypot(nx - 0.685, ny - 0.335)
  const glow = (1 - smoothstep(0.0, 0.4, glowDist)) * 0.1
  r = lerp(r, 13, glow)
  g = lerp(g, 148, glow)
  b = lerp(b, 136, glow)

  // Crisp precision hairline inner rim so the light squircle reads cleanly on white toolbars too
  const rimWidth = size <= 32 ? 0.036 : 0.02
  const rimMask = smoothstep(-rimWidth - aa, -rimWidth + aa, bgDist) * (1 - smoothstep(-aa, aa, bgDist))
  const rimStrength = size <= 32 ? lerp(0.15, 0.2, ny) : lerp(0.12, 0.16, ny)
  r = lerp(r, 15, rimMask * rimStrength)
  g = lerp(g, 23, rimMask * rimStrength)
  b = lerp(b, 42, rimMask * rimStrength)

  let outR = r
  let outG = g
  let outB = b
  let outA = bgMask

  // Boldness tuning for small 16px/32px toolbar legibility
  const boldBoost = size <= 16 ? 0.016 : size <= 32 ? 0.008 : 0
  const chevronR = 0.056 + boldBoost
  const barR = 0.052 + boldBoost
  const sparkR = 0.118 + boldBoost * 0.6

  const chevronSdf = (x, y) =>
    Math.min(
      sdCapsule(x, y, 0.255, 0.305, 0.475, 0.5, chevronR),
      sdCapsule(x, y, 0.255, 0.695, 0.475, 0.5, chevronR),
    )
  const barSdf = (x, y) => sdCapsule(x, y, 0.535, 0.685, 0.745, 0.685, barR)
  const sparkSdf = (x, y) => sdFourPointSpark(x, y, 0.685, 0.335, sparkR)
  const glyphSdf = (x, y) => Math.min(chevronSdf(x, y), barSdf(x, y), sparkSdf(x, y))

  // Soft ink drop shadow beneath glyph at larger sizes for tactile porcelain depth
  if (size >= 48) {
    const shDist = glyphSdf(nx, ny - 0.022)
    const shAlpha = (1 - smoothstep(-0.015, 0.045, shDist)) * 0.12 * bgMask
    ;[outR, outG, outB, outA] = blendOver(outR, outG, outB, outA, 15, 23, 42, shAlpha)
  }

  // Deep obsidian-ink `>_` prompt (#111827) + emerald-teal 4-point pilot spark (#0D9488)
  const promptDist = Math.min(chevronSdf(nx, ny), barSdf(nx, ny))
  const promptMask = (1 - smoothstep(-aa, aa, promptDist)) * bgMask
  if (promptMask > 0) {
    ;[outR, outG, outB, outA] = blendOver(outR, outG, outB, outA, 17, 24, 39, promptMask)
  }
  const sMask = (1 - smoothstep(-aa, aa, sparkSdf(nx, ny))) * bgMask
  if (sMask > 0) {
    ;[outR, outG, outB, outA] = blendOver(outR, outG, outB, outA, 13, 148, 136, sMask)
  }

  return [outR, outG, outB, outA]
}

function renderIconPng(size) {
  const raw = Buffer.alloc(size * (1 + size * 4))
  const ss = size <= 32 ? 6 : 4 // supersampling grid per pixel
  const invSamples = 1 / (ss * ss)

  for (let y = 0; y < size; y++) {
    const rowStart = y * (1 + size * 4)
    raw[rowStart] = 0 // PNG filter None
    for (let x = 0; x < size; x++) {
      let sumR = 0
      let sumG = 0
      let sumB = 0
      let sumA = 0

      for (let sy = 0; sy < ss; sy++) {
        const ny = (y + (sy + 0.5) / ss) / size
        for (let sx = 0; sx < ss; sx++) {
          const nx = (x + (sx + 0.5) / ss) / size
          const [sr, sg, sb, sa] = sampleIcon(nx, ny, size)
          // Premultiply alpha for accurate anti-aliased averaging
          sumR += sr * sa
          sumG += sg * sa
          sumB += sb * sa
          sumA += sa
        }
      }

      const avgA = sumA * invSamples
      const px = rowStart + 1 + x * 4
      if (avgA <= 1e-4) {
        raw[px] = 0
        raw[px + 1] = 0
        raw[px + 2] = 0
        raw[px + 3] = 0
      } else {
        raw[px] = Math.round(clamp01(sumR / sumA / 255) * 255)
        raw[px + 1] = Math.round(clamp01(sumG / sumA / 255) * 255)
        raw[px + 2] = Math.round(clamp01(sumB / sumA / 255) * 255)
        raw[px + 3] = Math.round(clamp01(avgA) * 255)
      }
    }
  }

  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0

  const idat = zlib.deflateSync(raw, { level: 9 })
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

const iconsDir = path.resolve(import.meta.dirname, '..', 'icons')
await fs.mkdir(iconsDir, { recursive: true })
for (const size of [16, 32, 48, 128]) {
  const png = renderIconPng(size)
  await fs.writeFile(path.join(iconsDir, `icon-${size}.png`), png)
}
console.log('Generated BrowserPilot extension PNG icons in', iconsDir)
