import { execFileSync } from 'node:child_process'

export type CliLocale = 'zh' | 'en'

function parseLocaleTag(raw: unknown): CliLocale | null {
  if (typeof raw !== 'string') return null
  const normalized = raw.trim().toLowerCase()
  if (!normalized || normalized === 'c' || normalized === 'posix' || normalized === 'c.utf-8' || normalized === 'c.utf8') {
    return null
  }
  if (normalized === 'zh' || normalized.startsWith('zh-') || normalized.startsWith('zh_')) {
    return 'zh'
  }
  if (normalized === 'en' || normalized.startsWith('en-') || normalized.startsWith('en_')) {
    return 'en'
  }
  return 'en'
}

function readMacOsPreferredLanguage(): string | null {
  try {
    const out = execFileSync('defaults', ['read', '-g', 'AppleLanguages'], {
      encoding: 'utf8',
      timeout: 500,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const match = /"([^"]+)"/.exec(out)
    return match ? match[1] : null
  } catch {
    return null
  }
}

/**
 * Detects CLI display language (`zh` or `en`) from:
 * 1. Explicit `--lang` flag
 * 2. `BROWSERPILOT_LANG`
 * 3. Explicit POSIX overrides (`LC_ALL`, `LC_MESSAGES`, `LANGUAGE`)
 * 4. `LANG` (when explicitly Chinese) or macOS `AppleLanguages` (since macOS terminals often set `LANG=en_US.UTF-8` even when macOS UI is Chinese)
 * 5. `LANG` / Node `Intl.DateTimeFormat().resolvedOptions().locale` (covers Windows & Linux)
 */
export function detectSystemLocale(options: {
  flag?: unknown
  env?: NodeJS.ProcessEnv
  intlLocale?: string
  platform?: NodeJS.Platform
  macOsPrimaryLanguage?: string | null
} = {}): CliLocale {
  const fromFlag = parseLocaleTag(options.flag)
  if (fromFlag) return fromFlag

  const env = options.env ?? process.env
  const explicitOverrides = [
    env.BROWSERPILOT_LANG,
    env.LC_ALL,
    env.LC_MESSAGES,
    env.LANGUAGE?.split(':')[0],
  ]
  for (const candidate of explicitOverrides) {
    const parsed = parseLocaleTag(candidate)
    if (parsed) return parsed
  }

  const fromLang = parseLocaleTag(env.LANG)
  if (fromLang === 'zh') return 'zh'

  const platform = options.platform ?? process.platform
  if (platform === 'darwin') {
    const macPrimary =
      options.macOsPrimaryLanguage !== undefined
        ? options.macOsPrimaryLanguage
        : readMacOsPreferredLanguage()
    const fromMac = parseLocaleTag(macPrimary)
    if (fromMac) return fromMac
  }

  if (fromLang) return fromLang

  let intlLocale = options.intlLocale
  if (intlLocale === undefined) {
    try {
      intlLocale = Intl.DateTimeFormat().resolvedOptions().locale
    } catch {
      intlLocale = ''
    }
  }
  return parseLocaleTag(intlLocale) ?? 'en'
}
