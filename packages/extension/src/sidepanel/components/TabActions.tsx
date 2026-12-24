import { isRestrictedUrl, type AgentActiveTabContext } from '@browserpilot/protocol'
import { displayLabel, pageLabel } from '../../page-label.js'
import { applyPlan, reviewWindow, undoPlan } from '../tab-plan.js'
import { choose } from './PanelDialog.js'

export async function organizeWindow(zh: boolean) {
  const title = zh ? '整理当前窗口' : 'Organize this window'
  const close = zh ? '关闭' : 'Close'
  const plan = await reviewWindow().catch(() => null)
  if (!plan || !plan.groups.length) {
    await choose(title, close, [], { description: !plan
      ? zh ? '窗口已切换，请回到原窗口后再试。' : 'Return to the original window and try again.'
      : zh ? '没有可合并的页面。同一网站至少需要两个未固定、未分组的标签页。'
        : 'No matches. A site needs at least two unpinned, ungrouped pages.' })
    return
  }
  const count = plan.groups.reduce((sum, g) => sum + g.pages.length, 0)
  const approved = await choose(title, zh ? '取消' : 'Cancel', [{ id: 'group', label: zh ? '确认分组' : 'Group tabs' }], {
    inline: true, className: 'group-preview',
    description: zh ? count + ' 个标签页将按网站分为 ' + plan.groups.length + ' 组。固定页和已有分组保持原样。'
      : 'Group ' + count + ' tabs by site into ' + plan.groups.length + ' groups. Pinned tabs and existing groups stay as they are.',
    content: plan.groups.map(group => <div key={group.host} class="group-summary">
      <strong>{group.host} · {group.pages.length}</strong>
      {group.pages.map(tab => <p key={tab.id}>{tab.title}</p>)}
    </div>),
  })
  if (!approved) return
  const { changes, complete } = await applyPlan(plan)
  const description = zh ? '已创建 ' + changes.length + ' 个分组。' : 'Created ' + changes.length + ' groups.'
  const undo = await choose(complete ? zh ? '已整理' : 'Tabs grouped' : zh ? '未完成分组' : 'Grouping stopped',
    zh ? '完成' : 'Done', changes.length ? [{ id: 'undo', label: zh ? '撤销本次分组' : 'Undo grouping' }] : [], {
      description: description + (complete ? '' : zh ? '窗口或标签页有变化，或浏览器拒绝了操作。请重新预览。'
        : ' The window or tabs changed, or the browser declined the action. Review the preview again.'), inline: true,
    })
  if (undo) {
    const count = await undoPlan(plan.windowId, changes)
    await choose(title, close, [], { description: zh ? '已撤销 ' + count + ' 个分组，已更改的分组会保留。'
      : 'Undid ' + count + ' groups. Changed groups were left alone.' })
  }
}

export type PageChoice = 'follow' | 'omit' | AgentActiveTabContext

export async function choosePage(zh: boolean, current: PageChoice): Promise<PageChoice | undefined> {
  const tabs = await chrome.tabs.query({ currentWindow: true }).catch(() => [])
  const available = tabs.filter(tab => tab.id !== undefined && tab.url && !isRestrictedUrl(tab.url) && !isRestrictedUrl(tab.pendingUrl))
  const selected = await choose(zh ? '选择目标网页' : 'Choose a page', zh ? '取消' : 'Cancel', [
    { id: 'follow', label: zh ? '跟随当前标签页' : 'Follow the current tab', selected: current === 'follow',
      hint: displayLabel(available.find(t => t.active)?.title) },
    { id: 'omit', label: zh ? '不附带网页信息' : 'Omit page context', selected: current === 'omit',
      hint: zh ? '不附带标题、网址和报错。浏览器工具仍可操作当前页。' : 'Omit title, URL and errors. Browser tools can still use the active tab.' },
    ...available.map(tab => ({
      id: String(tab.id), label: displayLabel(tab.title) || pageLabel(tab.url!), hint: pageLabel(tab.url!),
      selected: typeof current === 'object' && current.tabId === tab.id,
    })),
  ], {
    className: 'choose-page',
    description: zh ? '也可以指定下方网页，仅用于下一条指令。' : 'Or select a specific tab for the next message only.',
  })
  if (!selected) return
  if (selected === 'follow' || selected === 'omit') return selected
  const tab = available.find(t => String(t.id) === selected)
  return tab && { tabId: tab.id, title: tab.title, url: tab.url }
}
