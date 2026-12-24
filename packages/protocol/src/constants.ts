export const BROWSERPILOT_VERSION = '0.5.8'
export const CDP_PROTOCOL_VERSION = '1.3'

export const DEFAULT_DAEMON_HOST = '127.0.0.1'
export const DEFAULT_DAEMON_PORT = 19888

export const NATIVE_HOST_NAME = 'com.browserpilot.bridge'
export const NATIVE_MESSAGE_MAX_BYTES = 1024 * 1024 // Chrome Native Messaging 1MB host->extension cap
export const NATIVE_INCOMING_MAX_BYTES = 64 * 1024 * 1024 // Chrome Native Messaging 64MB extension->host cap
export const NATIVE_CHUNK_MAX_CHARS = 220_000 // <= ~660KB UTF-8 even for 3-byte CJK, safely under 1MB cap

export const EXTENSION_KEEPALIVE_INTERVAL_MS = 20_000
export const DEFAULT_CDP_TIMEOUT_MS = 15_000
export const DEFAULT_ACTION_TIMEOUT_MS = 10_000
export const DEFAULT_NAVIGATION_TIMEOUT_MS = 30_000

export const MAX_CONSOLE_BUFFER = 5_000
export const MAX_NETWORK_BUFFER = 2_000
export const MAX_ACTIVITY_BUFFER = 200

export const DEFAULT_TAB_GROUP_TITLE = 'browserpilot'
export const CONTROL_BAR_LABEL = { zh: 'BrowserPilot · AI 控制条', en: 'BrowserPilot · AI controls' } as const

export const TAB_GROUP_COLORS = [
  'grey',
  'blue',
  'red',
  'yellow',
  'green',
  'pink',
  'purple',
  'cyan',
  'orange',
] as const

export type TabGroupColor = (typeof TAB_GROUP_COLORS)[number]

/**
 * Deterministic Chrome Tab Group color: keeps `'green'` for the default `'browserpilot'`
 * fallback group and assigns stable distinct colors to task-named groups.
 */
export function colorForGroupName(name: string): TabGroupColor {
  if (!name || name === DEFAULT_TAB_GROUP_TITLE) return 'green'
  let hash = 0
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) >>> 0
  return TAB_GROUP_COLORS[hash % TAB_GROUP_COLORS.length]
}

/**
 * Derives a compact, human-readable Chrome Tab Group title from a task prompt or conversation title
 * (e.g. `"http://127.0.0.1:8787/ 使用这个调试一下这个面板"` -> `"调试一下这个面板"`).
 * Returns `undefined` when no meaningful task label can be extracted so callers fall back to `DEFAULT_TAB_GROUP_TITLE`.
 */
export function deriveTaskTabGroup(rawText: string | undefined): string | undefined {
  if (!rawText) return undefined
  const withoutDiag = rawText.replace(/^\[Attached Page Diagnostics\][\s\S]*?(?:\n\n|$)/, '').trim()
  const firstLine = withoutDiag
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find(Boolean)
  if (!firstLine) return undefined

  let cleaned = firstLine
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  if (!cleaned) {
    const urlMatch = firstLine.match(/https?:\/\/([^\s/]+)/i)
    if (urlMatch?.[1]) return urlMatch[1].slice(0, 22)
    return undefined
  }

  cleaned = cleaned
    .replace(/^(?:请帮我|麻烦帮我|请帮忙|帮我|帮忙|麻烦|请|使用这个|用这个)\s*/u, '')
    .replace(/^(?:please\s+help\s+me\s+|please\s+|help\s+me\s+|can\s+you\s+|could\s+you\s+)/i, '')
    .replace(/^[\s,.;:!?，。；：！？、·\-—_`"'“”‘’()[\]【】]+|[\s,.;:!?，。；：！？、·\-—_`"'“”‘’()[\]【】]+$/gu, '')
    .trim()

  if (!cleaned) return undefined
  const hasCjk = /[\u4e00-\u9fff]/u.test(cleaned)
  const maxLen = hasCjk ? 14 : 24
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1).trimEnd()}…` : cleaned
}

/**
 * Profile-wide destructive CDP commands that would wipe cookies/cache across
 * every website in the user's real Chrome profile. Always blocked by default.
 */
export const BLOCKED_PROFILE_WIDE_CDP_COMMANDS = new Set<string>([
  'Network.clearBrowserCookies',
  'Network.clearBrowserCache',
])

/**
 * URL schemes Chrome prohibits extensions from attaching chrome.debugger to.
 */
export const RESTRICTED_URL_PREFIXES = [
  'chrome://',
  'chrome-extension://',
  'chrome-untrusted://',
  'devtools://',
  'edge://',
  'brave://',
  'about:blank#blocked',
  'https://chrome.google.com/webstore',
  'https://chromewebstore.google.com',
] as const

export function isRestrictedUrl(url: string | undefined): boolean {
  if (!url) return false
  const lower = url.toLowerCase()
  return RESTRICTED_URL_PREFIXES.some((prefix) => lower.startsWith(prefix))
}

export function isBlockedProfileWideCommand(method: string): boolean {
  return BLOCKED_PROFILE_WIDE_CDP_COMMANDS.has(method)
}
