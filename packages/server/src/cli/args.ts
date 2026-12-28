import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { type TabGroupColor } from '@browserpilot/protocol'

export type CliFlags = Record<string, string | boolean>

/** Shared by the CLI entrypoint and shortcut dispatch tests so target aliases cannot diverge. */
export function resolveCliTarget(flags: CliFlags): {
  tabId?: number
  sessionId?: string
  clientId?: string
  tabGroup?: string
  tabGroupColor?: TabGroupColor
  noGroup?: boolean
} {
  for (const key of ['client', 'browser', 'profile', 'session', 's']) {
    const value = flags[key]
    if (value !== undefined && (typeof value !== 'string' || !value.trim())) {
      throw new Error(`Missing value for ${key === 's' ? '-s' : '--' + key}`)
    }
  }
  if (flags.tab !== undefined &&
      (typeof flags.tab !== 'string' || !/^\d+$/.test(flags.tab) || !Number.isSafeInteger(Number(flags.tab)))) {
    throw new Error(`Invalid tabId: "${flags.tab}". Use --tab <id> from browserpilot tabs.`)
  }
  const noGroup = Boolean(flags['no-group'])
  const rawGroup =
    typeof flags['tab-group'] === 'string'
      ? flags['tab-group']
      : typeof flags.group === 'string'
        ? flags.group
        : process.env.BROWSERPILOT_TAB_GROUP
  const tabGroup = noGroup ? undefined : (rawGroup?.trim() || undefined)
  const tabGroupColor =
    !noGroup && typeof flags['tab-group-color'] === 'string' && flags['tab-group-color'].trim()
      ? (flags['tab-group-color'].trim() as TabGroupColor)
      : undefined
  return {
    clientId: typeof flags.client === 'string' ? flags.client
      : typeof flags.browser === 'string' ? flags.browser
        : typeof flags.profile === 'string' ? flags.profile : undefined,
    tabId: typeof flags.tab === 'string' ? Number(flags.tab) : undefined,
    sessionId: typeof flags.s === 'string' ? flags.s : typeof flags.session === 'string' ? flags.session : undefined,
    ...(noGroup ? { noGroup: true } : {}),
    ...(tabGroup ? { tabGroup } : {}),
    ...(tabGroupColor ? { tabGroupColor } : {}),
  }
}

export function resolveServerEntryDir(metaUrl: string): string {
  const dir = path.dirname(fileURLToPath(metaUrl))
  const base = path.basename(dir)
  if (base === 'cli' || base === 'chunks') {
    return path.dirname(dir)
  }
  return dir
}

export async function getExtensionDistPath(metaUrl = import.meta.url): Promise<string> {
  const entryDir = resolveServerEntryDir(metaUrl)
  const bundled = path.resolve(entryDir, '..', 'extension')
  try {
    await fs.access(path.join(bundled, 'manifest.json'))
    return bundled
  } catch {
    return path.resolve(entryDir, '..', '..', 'extension', 'dist')
  }
}

const BOOLEAN_FLAGS = new Set([
  'headless',
  'headed',
  'ephemeral',
  'json',
  'snapshot',
  'recover-fields',
  'open',
  'viewport',
  'viewport-only',
  'main-only',
  'interactive',
  'full',
  'diff',
  'wrap-untrusted',
  'no-connect',
  'dry-run',
  'unpacked',
  'all',
  'check',
  'smoke',
  'show-token',
  'verbose',
  'http',
  'force',
  'strict',
  'double',
  'auto',
  'gone',
  'popup',
  'landscape',
  'full-page',
  'grid',
  'failed',
  'since-last',
  'run-now',
  'restricted-sandbox',
  'ignore-cache',
  'no-extension',
  'no-background',
  'background',
  'no-group',
  'new',
  'verbose-errors',
  'console',
  'no-screenshots',
  'no-snapshots',
  'no-network-bodies',
  'no-mask-passwords',
  'no-click-indicators',
  'no-labels',
  'no-progress',
  'collapsed',
  'collapse-others',
  'down',
  'up',
  'local',
  'close-opened',
  'keep-attached',
  'hook-json',
  'quiet',
  'owner-auth',
  'require-owner-auth',
  'enable',
  'folders-only',
  'ensure-folder',
  'no-ensure-folder',
  'skip-duplicates',
  'no-skip-duplicates',
  'recursive',
  'help',
  'version',
])

export function parseFlags(argv: string[]): { positional: string[]; flags: CliFlags } {
  const positional: string[] = []
  const flags: CliFlags = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=')
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1)
      } else {
        const key = arg.slice(2)
        const next = argv[i + 1]
        if (!BOOLEAN_FLAGS.has(key) && next && (next === '-' || !next.startsWith('-'))) {
          flags[key] = next
          i++
        } else {
          flags[key] = true
        }
      }
    } else if (arg.startsWith('-') && arg.length === 2) {
      const key = arg.slice(1)
      const next = argv[i + 1]
      if (key !== 'i' && key !== 'h' && key !== 'v' && next && (next === '-' || !next.startsWith('-'))) {
        flags[key] = next
        i++
      } else {
        flags[key] = true
      }
    } else {
      positional.push(arg)
    }
  }
  return { positional, flags }
}

export function parseRect(raw: unknown): { x: number; y: number; width: number; height: number } | undefined {
  if (typeof raw !== 'string') return undefined
  const nums = raw.split(',').map((s) => Number(s.trim()))
  if (nums.length !== 4 || nums.some((n) => !Number.isFinite(n))) {
    throw new Error(`Expected x,y,width,height numeric tuple, got "${raw}"`)
  }
  return { x: nums[0], y: nums[1], width: nums[2], height: nums[3] }
}

export function printToolOutput(res: {
  content: Array<{ type: string; text?: string; mimeType?: string }>
  isError?: boolean
}): void {
  for (const item of res.content) {
    if (item.type === 'text' && item.text) {
      if (res.isError) console.error(item.text)
      else console.log(item.text)
    } else if (item.type === 'image') {
      console.log(`[image ${item.mimeType}]`)
    }
  }
  if (res.isError) process.exitCode = 1
}
