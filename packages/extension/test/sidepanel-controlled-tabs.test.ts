import { Window } from 'happy-dom'
import { render } from 'preact'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderControlledTabs } from '../src/sidepanel/components/ControlledTabs.js'
import { PanelFlows } from '../src/sidepanel/flows.js'

describe('controlled pages in the Tasks panel', () => {
  let win: Window
  let el: HTMLElement
  let panel: PanelFlows
  const page = (tabId: number, pageMark: string) => ({
    tabId, pageMark, windowId: 21, title: 'Orders', active: false, attached: true,
    url: 'https://orders.example.test/orders?token=private-query',
  })

  beforeEach(() => {
    win = new Window()
    vi.stubGlobal('window', win)
    vi.stubGlobal('document', win.document)
    document.body.innerHTML = '<button id="tab-activity"></button><div id="sp-tabs"></div>'
    el = document.getElementById('sp-tabs')!
    panel = new PanelFlows()
  })
  afterEach(async () => {
    render(null, el)
    vi.unstubAllGlobals()
    await win.happyDOM.close()
  })

  it('keeps interleaved same-title pages under their owning tasks and targets the selected page', async () => {
    const tabs = [
      { ...page(90011, '01'), taskKey: 'opaque-a', taskLabel: '运营视图配置', groupId: 7 },
      { ...page(90012, '02'), taskKey: 'opaque-b', taskLabel: '订单验收', groupId: 7 },
      { ...page(90013, '03'), taskKey: 'opaque-a', groupId: 8 },
    ]
    const log = tabs.map(t => ({
      tabId: t.tabId, runId: 'private-run', timestamp: 1, action: 'click', detail: 'private-data', id: String(t.tabId), status: 'ok' as const,
    }))
    const update = vi.fn(async () => ({ windowId: 21 }))
    const focus = vi.fn()
    const sendMessage = vi.fn(async () => ({ clientId: 'test', ok: true }))
    vi.stubGlobal('chrome', { tabs: { update }, windows: { update: focus }, runtime: { sendMessage } })
    renderControlledTabs(el, tabs, 'zh', log, panel)
    const groups = el.querySelectorAll('.controlled-group')
    expect(groups).toHaveLength(2)
    expect(groups[0].querySelector('h3')?.textContent).toContain('运营视图配置')
    expect(groups[1].querySelector('h3')?.textContent).toContain('订单验收')
    expect([...groups[0].querySelectorAll('.page-mark')].map(m => m.textContent)).toEqual(['01', '03'])
    expect(groups[1].querySelector('.page-mark')?.textContent).toBe('02')
    expect(el.innerHTML).not.toMatch(/private-|opaque-|9001[123]/)
    const row = groups[0].querySelectorAll('.controlled-tab')[1]
    expect(row.textContent).toContain('单击')
    const button = row.querySelector<HTMLButtonElement>('.controlled-focus')!
    expect(button.getAttribute('aria-label')).toMatch(/运营视图配置.*03.*Orders/)
    button.click()
    await vi.waitFor(() => expect(focus).toHaveBeenCalledWith(21, { focused: true }))
    expect(update).toHaveBeenCalledWith(90013, { active: true })
    row.querySelector<HTMLButtonElement>('button:not(.controlled-focus)')!.click()
    await vi.waitFor(() => expect(sendMessage).toHaveBeenCalledWith({
      type: 'browserpilot:take-over-tab', clientId: 'test', tabId: 90013,
    }))
  })

  it('falls back to window and browser group, never merges by display name, and handles older ungrouped pages', () => {
    const tabs = [
      { ...page(1, '01'), groupId: 7, groupTitle: 'Orders' },
      { ...page(2, '02'), groupId: 7, groupTitle: 'Orders', windowId: 22 },
      { ...page(3, '03'), groupId: 7, groupTitle: 'Orders' },
      { ...page(4, '04'), groupId: -1 },
    ]
    renderControlledTabs(el, tabs, 'en', [], panel)
    const groups = el.querySelectorAll('.controlled-group')
    expect([...groups].map(g => g.querySelectorAll('.controlled-tab').length)).toEqual([2, 1, 1])
    expect(groups[0].querySelector('h3')?.textContent).toContain('2 pages')
    expect(groups[2].querySelector('h3')?.textContent).toContain('Other pages')
    renderControlledTabs(el, [tabs[3]], 'en', [], panel)
    expect(el.querySelector('h3')).toBeNull()
    expect(el.querySelector('.controlled-focus')?.textContent).toContain('Orders')
  })

  it('preserves the local run guard without assigning its controls to another page in the same task', () => {
    const tabs = [page(1, '01'), page(2, '02')].map(t => ({ ...t, taskKey: 'opaque-task' }))
    panel.updateAgent({
      runId: 'run', conversationId: 'c', replyId: 'r', title: 'Review orders', host: 'orders.example.test',
      tabId: 1, startedAt: 1, status: 'running', actions: [],
    })
    renderControlledTabs(el, tabs, 'en', [], panel)
    const actions = el.querySelectorAll<HTMLButtonElement>('.controlled-tab button:not(.controlled-focus)')
    expect(actions[0].textContent).toBe('View task')
    expect(actions[1].textContent).toBe('Take over')
    const view = vi.fn()
    document.getElementById('tab-activity')!.addEventListener('click', view)
    actions[0].click()
    expect(view).toHaveBeenCalledOnce()
    const manual = [page(1, '01'), page(2, '02')].map(t => ({ ...t, groupId: 1, groupTitle: 'Research' }))
    renderControlledTabs(el, manual, 'en', [], panel)
    expect(el.querySelector('h3 bdi')?.textContent).toBe('Research')
  })

  it('shows page numbers on repeated actions and the active approval without exposing the tab id', () => {
    const tabs = [{ ...page(90671, '01'), taskKey: 'opaque-a', taskLabel: 'View orders', title: '' }, page(90672, '02')]
    panel.controlledTab = id => tabs.find(tab => tab.tabId === id)
    document.body.insertAdjacentHTML('beforeend', '<div id="task-current"></div><div id="wf-history"></div>')
    panel.setLanguage('en')
    panel.setActivities([], 2, tabs.map((tab, i) => ({
      tabId: tab.tabId, runId: 'run-' + i, action: 'click', source: 'mcp', status: 'done',
      startedAt: 1, finishedAt: 2 + i,
    })), [{ id: 'a', source: 'cli', action: 'click', expiresAt: Date.now() + 30000, tabId: tabs[0].tabId }])
    const approval = document.querySelector('.task-approval')!
    expect(approval.textContent).toContain('View orders')
    expect(approval.textContent).not.toMatch(/90671|opaque-a|private-query/)
    expect(approval.querySelector('.page-mark')?.textContent).toBe('01')
    expect(document.querySelector('.flow-history h2')?.textContent).toBe('Recent actions')
    expect([...document.querySelectorAll('.task-summary summary > .page-mark')].map(m => m.textContent)).toEqual(['02', '01'])
    expect(document.querySelectorAll('.task-locate')).toHaveLength(2)
    render(null, document.getElementById('task-current')!)
    render(null, document.getElementById('wf-history')!)
  })
})
