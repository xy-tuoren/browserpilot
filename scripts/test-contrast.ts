/** Relative luminance for opaque, neutral sRGB colors read via getComputedStyle. */
export function monoLuminance(color: string): number {
  const match = /^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/.exec(color)
  if (!match || match[1] !== match[2] || match[1] !== match[3]) {
    throw new Error(`Expected an opaque gray, received ${color}`)
  }
  const channel = Number(match[1]) / 255
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
}

export function monoContrast(foreground: string, background: string): number {
  const a = monoLuminance(foreground)
  const b = monoLuminance(background)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}
