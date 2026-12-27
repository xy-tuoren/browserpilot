/** Only these calendar rules may supply a whole shortcut field. No template expressions. */
export const SHORTCUT_DATE_PRESETS = [
  'today', 'yesterday', 'tomorrow', 'week-start', 'month-start', 'previous-month-start', 'previous-month-end',
] as const
export type ShortcutDatePreset = typeof SHORTCUT_DATE_PRESETS[number]
export type ShortcutDateField = { index: number; datePreset: ShortcutDatePreset | null }

export function isShortcutDatePreset(value: unknown): value is ShortcutDatePreset {
  return typeof value === 'string' && SHORTCUT_DATE_PRESETS.some(preset => preset === value)
}

/** The caller snapshots the local clock once for the entire run, including linked checks. */
export function shortcutDateValue(preset: ShortcutDatePreset, now: Date): string {
  if (!isShortcutDatePreset(preset) || !Number.isFinite(now.getTime())) throw new Error('Invalid shortcut date.')
  const date = new Date(now)
  // Calendar arithmetic at noon avoids both UTC truncation and 23/25-hour days.
  date.setHours(12, 0, 0, 0)
  switch (preset) {
    case 'yesterday': date.setDate(date.getDate() - 1); break
    case 'tomorrow': date.setDate(date.getDate() + 1); break
    case 'week-start': date.setDate(date.getDate() - (date.getDay() + 6) % 7); break
    case 'month-start': date.setDate(1); break
    case 'previous-month-start': date.setMonth(date.getMonth() - 1, 1); break
    case 'previous-month-end': date.setDate(0); break
  }
  const two = (n: number) => String(n).padStart(2, '0')
  return String(date.getFullYear()).padStart(4, '0') + '-' + two(date.getMonth() + 1) + '-' + two(date.getDate())
}
