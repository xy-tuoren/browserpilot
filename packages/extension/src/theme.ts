import type { ExtensionTheme } from '@browserpilot/protocol'

export const systemTheme = globalThis.matchMedia?.('(prefers-color-scheme: dark)')

export function resolveTheme(theme?: ExtensionTheme): 'light' | 'dark' {
  return theme === 'system' ? (systemTheme?.matches ? 'dark' : 'light') : theme ?? 'dark'
}
