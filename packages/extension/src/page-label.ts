/** For display only. Never use a shortened label as a navigation or execution target. */
export function pageLabel(raw: string): string {
  try {
    const url = new URL(raw)
    if (url.protocol === 'file:') return url.pathname.split('/').pop() || 'file:'
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return url.protocol
    const path = url.pathname.replace(/\/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}(?=\/|$)/gi, '/…')
    return url.host + path
  } catch {
    return ''
  }
}

/** While loading, Chrome may use the page address without its scheme as the title. */
export function displayLabel(raw?: string): string {
  if (!raw) return ''
  const text = raw.trim()
  if (/^(?:https?|file):/i.test(text)) return pageLabel(text)
  if (/^(?:localhost|(?:[\w-]+\.)+[\w-]+|\[[\da-f:]+\])(?::\d+)?[/?#]/i.test(text)) {
    return pageLabel('https://' + text)
  }
  return text
}
