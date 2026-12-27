import { describe, expect, it } from 'vitest'
import type { ActivityLogEntry, ReplayFlowStep } from '@browserpilot/protocol'
import { matchingActivity, taskTitle } from '../src/sidepanel/task-model.js'
import { sanitizeConversationForStorage, toolForDisplay, type ChatMessage } from '../src/sidepanel/chat-utils.js'
import { flowOrigins, flowSites, previewFlow } from '../src/sidepanel/flow-model.js'
import { flowTitle } from '../src/sidepanel/flow-copy.js'
import { suggestShortcut } from '../src/sidepanel/shortcut-editor.js'

describe('task display and data boundaries', () => {
  it('never assigns unrelated tool events on the same tab to an agent or shortcut', () => {
    const actions: ActivityLogEntry[] = ['first', undefined, 'other', 'first'].map((runId, i) => ({
      id: String(i), runId, timestamp: 1000, tabId: 3, action: 'snapshot', status: 'ok',
    }))
    expect(matchingActivity(actions, 'first').map(a => a.id)).toEqual(['0', '3'])
    expect(matchingActivity(actions)).toEqual([])
    expect(matchingActivity(actions, 'missing')).toEqual([])
  })

  it('summarizes familiar actions, separates slash commands and ignores numeric hosts', () => {
    const steps: ReplayFlowStep[] = [
      { action: 'navigate', url: 'http://127.0.0.1:8080/secret?token=private' },
      { action: 'fill', target: '#notes', inputName: 'notes' },
      { action: 'click', target: '#apply' },
      { action: 'assert_text', target: '#status', value: '3' },
    ]
    expect(suggestShortcut(steps, 'zh', ['notes-check'])).toEqual({ title: '填写备注并核对结果', name: 'notes-check-2' })
    const flow = previewFlow({ name: '1', steps })
    expect(flowTitle(flow, 'zh')).toBe('填写并核对文字')
    expect(flow.name).toBe('1')
    expect(flowSites(flow)).toEqual(['127.0.0.1:8080'])
    expect(JSON.stringify(flow)).not.toContain('private')
    const mixed = previewFlow({ name: 'test', steps: [
      { action: 'navigate', url: 'http://test.example/start?private' },
      { action: 'navigate', url: 'https://test.example/end' },
    ] })
    expect(flowOrigins(mixed)).toEqual(['http://test.example', 'https://test.example'])
    expect(flowSites(mixed)).toEqual(['test.example'])
  })

  it('keeps just the outstanding question and visible choices when archiving an agent tool', () => {
    const msg: ChatMessage = {
      id: 'reply', role: 'assistant', text: 'Ready', thinking: '', permissions: [],
      tools: [
        { callId: 'earlier', name: 'ask_question', status: 'ok',
          input: { questions: [{ question: 'Previous choice?', options: ['Old question'] }] } },
        { callId: 'pending', name: 'functions.request_user_input_async', status: 'ok',
          input: { internal: 'private-note', questions: [{
            title: 'Fields?', multiple: true, source: 'private-origin',
            options: [{ label: 'Order ID (Recommended)', description: 'Public explanation', extra: 'private-hint' }, 'Price'],
          }] }, output: 'Awaiting user selection' },
      ],
    }
    const archive = (messages: ChatMessage[]) => sanitizeConversationForStorage({ id: 'c', agentId: 'test', title: 'Orders', updatedAt: 1, messages })
    const saved = archive([msg])
    expect(JSON.stringify(saved)).not.toMatch(/private-|Old question/)
    expect(saved.messages[0].tools[1].input).toMatchObject({
      questions: [{ question: 'Fields?', multiSelect: true, options: [
        { label: 'Order ID (Recommended)', description: 'Public explanation' }, { label: 'Price' },
      ] }],
    })
    const answered = archive([msg, { ...msg, role: 'user', id: 'answer', text: 'Accepted', tools: [] }])
    expect(JSON.stringify(answered)).not.toMatch(/private-|Fields\?|Previous choice\?|Public explanation/)
    expect(JSON.stringify(msg)).toContain('private-origin')
  })

  it('keeps browser tool details out of history without removing replay placeholders or question answers', () => {
    const msg: ChatMessage = {
      role: 'assistant', id: 'a', text: 'ok', thinking: '', permissions: [],
      tools: [
        { callId: 'f', name: 'browser_fill', status: 'ok', input: { target: '#note', value: 'private note' }, output: 'private note' },
        { callId: 's', name: 'mcp__browserpilot__browser_snapshot', status: 'ok', output: 'private contents' },
      ],
    }
    const archive = () => sanitizeConversationForStorage({ id: 'c', agentId: 'test', title: 'ok', updatedAt: 0, messages: [msg] })
    const saved = archive()
    expect(saved.messages[0].shortcut).toMatchObject({ steps: [{ action: 'fill', target: '#note', inputName: 'note' }] })
    expect(JSON.stringify(saved)).not.toContain('private')
    expect(JSON.stringify(msg.tools.map(toolForDisplay))).not.toContain('private')
    msg.tools.push({ callId: 'n', name: 'browser_navigate', status: 'ok', input: { url: 'https://example.org/?q=private' } })
    expect(JSON.stringify(archive())).not.toContain('private')
    expect(archive().messages[0].shortcut).toEqual({ issue: 'sensitive' })
    const question = { callId: 'q', name: 'ask_question', status: 'ok' as const, input: { questions: ['Test'] } }
    expect(toolForDisplay(question)).toEqual(question)
    expect(taskTitle('填写备注 private', 'zh')).not.toContain('private')
    expect(taskTitle('Go to https://example.org?q=private', 'en')).not.toContain('private')
  })
})
