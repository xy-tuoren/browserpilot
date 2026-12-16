import { describe, expect, it } from 'vitest'
import {
  applyCharBudget,
  computeDiffIfShorter,
  filterSnapshotLines,
  formatAXTree,
  isIgnoredAnalyticsUrl,
  type RawAXNode,
} from '../src/index.js'

describe('Snapshot & Wait helpers', () => {
  it.each(['BrowserPilot · AI controls', 'BrowserPilot · AI 控制条'])('omits the %s group without hiding similarly named page buttons', (label) => {
    const nodes: RawAXNode[] = [
      { nodeId: '1', role: { value: 'RootWebArea' }, childIds: ['2', '3'] },
      { nodeId: '2', role: { value: 'group' }, name: { value: label }, childIds: ['4', '5'] },
      { nodeId: '3', role: { value: 'group' }, name: { value: 'BrowserPilot' }, childIds: ['6'] },
      { nodeId: '4', role: { value: 'StaticText' }, name: { value: 'Reading page' } },
      { nodeId: '5', role: { value: 'button' }, name: { value: 'Take over tab' }, backendDOMNodeId: 12 },
      { nodeId: '6', role: { value: 'button' }, name: { value: 'Take over tab' }, backendDOMNodeId: 15 },
    ]
    for (const interactiveOnly of [false, true]) {
      const result = formatAXTree(nodes, { interactiveOnly })
      expect(result.lines).toEqual(['- [e1] button "Take over tab"'])
      expect(result.refs.e1.backendDOMNodeId).toBe(15)
    }
  })

  it('compresses AXTree nodes into compact ref-addressed hierarchy', () => {
    const nodes: RawAXNode[] = [
      { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'App' }, childIds: ['2', '3'] },
      { nodeId: '2', role: { value: 'generic' }, childIds: ['4', '5'] },
      { nodeId: '3', role: { value: 'ignored' }, ignored: true, childIds: ['6'] },
      { nodeId: '4', role: { value: 'heading' }, name: { value: 'Dashboard' }, properties: [{ name: 'level', value: { value: 1 } }] },
      { nodeId: '5', role: { value: 'button' }, name: { value: 'Submit' }, backendDOMNodeId: 101 },
      { nodeId: '6', role: { value: 'textbox' }, name: { value: 'Email' }, value: { value: 'a@b.com' }, backendDOMNodeId: 102 },
    ]

    const result = formatAXTree(nodes)
    expect(result.lines).toEqual([
      '- heading "Dashboard" (level=1)',
      '- [e1] button "Submit"',
      '- [e2] textbox "Email" (value="a@b.com")',
    ])
    expect(result.refs.e1.backendDOMNodeId).toBe(101)
    expect(result.refs.e2.backendDOMNodeId).toBe(102)
  })

  it('prunes non-interactive prose, headings, and empty landmarks in interactiveOnly (-i) mode while keeping enclosing landmarks', () => {
    const nodes: RawAXNode[] = [
      { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Docs' }, childIds: ['2', '5', '8'] },
      // Empty / prose-only complementary sidebar — must be pruned completely!
      { nodeId: '2', role: { value: 'complementary' }, name: { value: 'TOC' }, childIds: ['3', '4'] },
      { nodeId: '3', role: { value: 'heading' }, name: { value: 'On this page' } },
      { nodeId: '4', role: { value: 'StaticText' }, name: { value: 'Long article paragraph...' } },
      // Primary navigation containing an interactive link — landmark + link must be kept!
      { nodeId: '5', role: { value: 'navigation' }, name: { value: 'Main' }, childIds: ['6', '7'] },
      { nodeId: '6', role: { value: 'listitem' }, childIds: ['7'] },
      { nodeId: '7', role: { value: 'link' }, name: { value: 'Pricing' }, backendDOMNodeId: 301 },
      // Form containing a button — landmark + button must be kept!
      { nodeId: '8', role: { value: 'form' }, name: { value: 'Login' }, childIds: ['9'] },
      { nodeId: '9', role: { value: 'button' }, name: { value: 'Sign in' }, backendDOMNodeId: 302 },
    ]

    const compact = formatAXTree(nodes, { interactiveOnly: true })
    expect(compact.lines).toEqual([
      '- navigation "Main"',
      '  - [e1] link "Pricing"',
      '- form "Login"',
      '  - [e2] button "Sign in"',
    ])
    expect(Object.keys(compact.refs)).toEqual(['e1', 'e2'])
  })

  it('suppresses split StaticText highlight children already covered by parent link/button name', () => {
    const nodes: RawAXNode[] = [
      { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Forum' }, childIds: ['2', '6'] },
      {
        nodeId: '2',
        role: { value: 'link' },
        name: { value: 'Jio Pro Gemini 4 讨论' },
        backendDOMNodeId: 201,
        childIds: ['3', '4', '5'],
      },
      { nodeId: '3', role: { value: 'StaticText' }, name: { value: 'Jio Pro' } },
      { nodeId: '4', role: { value: 'StaticText' }, name: { value: 'Gemini' } },
      { nodeId: '5', role: { value: 'StaticText' }, name: { value: '4 讨论' } },
      { nodeId: '6', role: { value: 'StaticText' }, name: { value: 'Standalone summary text' } },
    ]
    const result = formatAXTree(nodes)
    expect(result.lines).toEqual([
      '- [e1] link "Jio Pro Gemini 4 讨论"',
      '- text: "Standalone summary text"',
    ])
  })

  it('includes the header and notice in the budget even with a very long first line', () => {
    const header = 'URL: https://example.com'
    const lines = ['x'.repeat(1000), 'last']
    const result = applyCharBudget(header, lines, 80)
    expect(result).toMatchObject({ truncated: true, omittedLines: 2 })
    expect(result.text).toContain('[Truncated:')
    expect(result.text.length).toBeLessThanOrEqual(80)
    const longHeader = header + '🙂'.repeat(700)
    for (const limit of [1, 10, 11, 27, 50, 300]) {
      const clipped = applyCharBudget(longHeader, lines, limit)
      expect(clipped).toMatchObject({ truncated: true, omittedLines: 2 })
      expect(clipped.text.length).toBeLessThanOrEqual(limit)
      expect(clipped.text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
    }
    const unlimited = applyCharBudget(header, lines, 0)
    expect(unlimited).toEqual({ text: [header, '', ...lines].join('\n'), truncated: false, omittedLines: 0 })
    expect(applyCharBudget(header, lines, unlimited.text.length)).toEqual(unlimited)
  })

  it('filters snapshot lines by regex with context', () => {
    const text = [
      'URL: https://example.com',
      '',
      '- heading "Title"',
      '- [e1] link "Home"',
      '- [e2] button "Checkout"',
      '- text: "Total: $10"',
    ].join('\n')

    const filtered = filterSnapshotLines(text, /checkout/i)
    expect(filtered).toContain('URL: https://example.com')
    expect(filtered).toContain('[e2] button "Checkout"')
    expect(filtered).not.toContain('heading "Title"')

    // String regex alternation and invalid-regex literal fallback
    const altFiltered = filterSnapshotLines(text, 'Home|Checkout')
    expect(altFiltered).toContain('[e1] link "Home"')
    expect(altFiltered).toContain('[e2] button "Checkout"')

    const literalFallback = filterSnapshotLines(text, '[e2')
    expect(literalFallback).toContain('[e2] button "Checkout"')
  })

  it('returns concise diff or "No changes" when snapshots match', () => {
    const header = 'URL: https://example.com'
    const a = `${header}\n\n` + Array.from({ length: 30 }, (_, i) => `- [e${i + 1}] button "Item ${i + 1}"`).join('\n')
    const b = a.replace('Item 15', 'Item 15 (Updated)')

    const same = computeDiffIfShorter(a, a, header)
    expect(same.isDiff).toBe(true)
    expect(same.text).toContain('No changes since last snapshot')

    const diff = computeDiffIfShorter(a, b, header)
    expect(diff.isDiff).toBe(true)
    expect(diff.text.length).toBeLessThan(b.length)
    expect(diff.text).toContain('- [e15] button "Item 15 (Updated)"')
  })

  it('flattens LayoutTable/LayoutTableRow/LayoutTableCell transparently so table-layout sites (e.g. Hacker News) expose all child links and inputs', () => {
    const nodes: RawAXNode[] = [
      { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'HN' }, childIds: ['2'] },
      { nodeId: '2', role: { value: 'LayoutTable' }, childIds: ['3'] },
      { nodeId: '3', role: { value: 'LayoutTableRow' }, childIds: ['4'] },
      { nodeId: '4', role: { value: 'LayoutTableCell' }, childIds: ['5', '6'] },
      { nodeId: '5', role: { value: 'link' }, name: { value: 'Show HN: BrowserPilot' }, backendDOMNodeId: 501 },
      { nodeId: '6', role: { value: 'textbox' }, name: { value: 'Search' }, backendDOMNodeId: 502 },
    ]
    const result = formatAXTree(nodes)
    expect(result.lines).toEqual([
      '- [e1] link "Show HN: BrowserPilot"',
      '- [e2] textbox "Search"',
    ])
    expect(Object.keys(result.refs)).toEqual(['e1', 'e2'])
  })

  it('reuses existing [eN] refs for unchanged backendDOMNodeIds and assigns monotonic new IDs when new controls appear', () => {
    const initialNodes: RawAXNode[] = [
      { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'App' }, childIds: ['2', '3'] },
      { nodeId: '2', role: { value: 'button' }, name: { value: 'Save' }, backendDOMNodeId: 701 },
      { nodeId: '3', role: { value: 'button' }, name: { value: 'Cancel' }, backendDOMNodeId: 702 },
    ]
    const first = formatAXTree(initialNodes)
    expect(first.lines).toEqual(['- [e1] button "Save"', '- [e2] button "Cancel"'])

    const existingLookup = new Map<string, string>([
      [':701', 'e1'],
      [':702', 'e2'],
    ])
    // A new banner button is inserted BEFORE Save & Cancel
    const updatedNodes: RawAXNode[] = [
      { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'App' }, childIds: ['9', '2', '3'] },
      { nodeId: '9', role: { value: 'button' }, name: { value: 'Dismiss Banner' }, backendDOMNodeId: 799 },
      { nodeId: '2', role: { value: 'button' }, name: { value: 'Save' }, backendDOMNodeId: 701 },
      { nodeId: '3', role: { value: 'button' }, name: { value: 'Cancel' }, backendDOMNodeId: 702 },
    ]
    const second = formatAXTree(updatedNodes, {
      startingRefIndex: first.nextRefIndex,
      existingRefByBackendKey: existingLookup,
    })
    expect(second.lines).toEqual([
      '- [e3] button "Dismiss Banner"',
      '- [e1] button "Save"',
      '- [e2] button "Cancel"',
    ])
    expect(second.nextRefIndex).toBe(4)
  })

  it('identifies ignored analytics/ad and long-polling URLs for smart waitForPageLoad', () => {
    expect(isIgnoredAnalyticsUrl('https://www.google-analytics.com/g/collect?v=2')).toBe(true)
    expect(isIgnoredAnalyticsUrl('https://cdn.sentry.io/api/1/envelope')).toBe(true)
    expect(isIgnoredAnalyticsUrl('https://linux.do/message-bus/abc123/poll')).toBe(true)
    expect(isIgnoredAnalyticsUrl('https://app.example.com/socket.io/?EIO=4&transport=polling')).toBe(true)
    expect(isIgnoredAnalyticsUrl('https://api.myapp.com/v1/users')).toBe(false)
  })
})
