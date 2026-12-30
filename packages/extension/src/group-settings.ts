import type { ExtensionConfig } from '@browserpilot/protocol'
import type { ExtensionMessages } from './i18n.js'

const modes = ['off', 'new', 'control'] as const

export function mountGroupSetting(
  select: HTMLSelectElement,
  save: (patch: Pick<ExtensionConfig, 'groupTabs' | 'groupExistingTabs'>) => void,
) {
  for (const mode of modes) {
    const option = document.createElement('option')
    option.value = mode
    select.append(option)
  }
  select.addEventListener('input', () => save({
    groupTabs: select.value !== 'off',
    groupExistingTabs: select.value === 'control',
  }))
  return (config: ExtensionConfig, t: ExtensionMessages) => {
    const mode = !config.groupTabs ? 'off' : config.groupExistingTabs === true ? 'control' : 'new'
    for (const [index, key] of modes.entries()) {
      const label = t.groupModes[key].label
      if (select.options[index].text !== label) select.options[index].text = label
    }
    if (select.value !== mode) select.value = mode
    select.title = t.groupModes[mode].hint
    return select.title
  }
}
