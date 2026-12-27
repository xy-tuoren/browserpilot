import { isShortcutDatePreset, SHORTCUT_DATE_PRESETS, shortcutDateValue, type ShortcutDatePreset } from '@browserpilot/protocol'
import { dateLabel } from '../shortcut-editor.js'

type Mode = 'ask' | 'fixed' | ShortcutDatePreset

interface Props {
  zh: boolean
  label: string
  value: Mode
  busy: boolean
  allowFixed?: boolean
  choose: (mode: Mode) => void
}

/** Only the calendar rule is saved. This local date is a preview, never a submitted value. */
export function FlowParameter({ zh, label, value, busy, allowFixed, choose }: Props) {
  const preview = isShortcutDatePreset(value) ? shortcutDateValue(value, new Date()) : undefined
  return <label>
      <span class="flow-param-name"><strong><bdi>{label}</bdi></strong>
        {preview && <span class="flow-date-preview" role="status">
          <span class="sr-only">{zh ? '今天运行将填入' : 'If run today'}</span>
          <time dateTime={preview} title={zh ? '按运行当天的本地日期计算' : 'Based on the local date at run time'}>{preview}</time>
        </span>}
      </span>
      <select value={value} disabled={busy} onChange={event => {
        const next = event.currentTarget.value
        if (next === 'ask' || (allowFixed && next === 'fixed') || isShortcutDatePreset(next)) choose(next)
      }}>
        <option value="ask">{zh ? '每次询问' : 'Ask each run'}</option>
        {allowFixed && <option value="fixed">{zh ? '固定内容' : 'Fixed text'}</option>}
        <optgroup label={zh ? '运行时计算日期' : 'Date at run time'}>
          {SHORTCUT_DATE_PRESETS.map(preset =>
            <option key={preset} value={preset}>{dateLabel(preset, zh)}</option>)}
        </optgroup>
      </select>
    </label>
}
