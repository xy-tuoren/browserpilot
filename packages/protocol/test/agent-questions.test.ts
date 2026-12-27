import { describe, expect, it } from 'vitest'
import { extractAgentQuestions, formatAgentQuestionReply } from '../src/index.js'

describe('agent questions', () => {
  const ask = { callId: 'id1', name: 'AskUserQuestion', input: { questions: [
    { question: 'Which city?', options: ['Paris', 'London (Recommended)'] },
    { question: 'When?', options: ['Monday', 'Tuesday'] },
  ] } }

  it('does not send partial, ambiguous, blank, or out-of-range replies', () => {
    const prompt = extractAgentQuestions({ tools: [ask] })!
    expect(formatAgentQuestionReply(prompt, { 1: [1] })).toBe('')
    expect(formatAgentQuestionReply(prompt, { 0: [1, 2], 1: [1] })).toBe('')
    expect(formatAgentQuestionReply(prompt, { 0: [1], 1: [99] })).toBe('')
    expect(formatAgentQuestionReply(prompt, { 0: [1], 1: [1] }, { 0: 'York' })).toBe('')
    expect(formatAgentQuestionReply(prompt, { 0: [2] }, { 1: '  ' })).toBe('')
    expect(formatAgentQuestionReply(prompt, { 0: [2] }, { 1: '  Next week  ' }))
      .toBe('1. Which city?\n   → [2] London\n2. When?\n   → Next week')
  })

  it('reads explicit title-based questions and only maps multiselect fields when enabled', () => {
    const input = { questions: [
      { title: 'Choose fields', options: ['ID', 'Name'], multiple: true },
      { title: 'Anything else?' },
    ] }
    for (const name of ['functions.request_user_input_async', 'request_user_input', 'mcp__local__ask_question']) {
      const prompt = extractAgentQuestions({ tools: [{ callId: 'item', name, input }] })
      expect(prompt?.questions).toMatchObject([
        { question: 'Choose fields', multiSelect: true, options: [{ label: 'ID' }, { label: 'Name' }] },
        { question: 'Anything else?', multiSelect: false, options: [] },
      ])
      expect(formatAgentQuestionReply(prompt!, { 0: [1, 2] }, { 1: 'Next week' })).toContain('[1] ID; [2] Name')
    }
    for (const name of ['browser_evaluate', 'mcp__browserpilot__browser_click', 'save_survey']) {
      expect(extractAgentQuestions({ tools: [{ callId: 'item', name, input }] })).toBeNull()
    }
    expect(extractAgentQuestions({ tools: [{ ...ask, name: 'browser_evaluate' }] })).toBeNull()
  })

  it('never skips malformed items or falls back to an older question after a broken update', () => {
    for (const questions of [[ask.input.questions[0], null], [{ question: 'Format', options: 'A or B' }], [], [false]]) {
      const latest = { ...ask, callId: 'latest', input: { questions } }
      expect(extractAgentQuestions({ tools: [ask, latest] })).toBeNull()
    }
  })

  it('ignores failed or completed answers and accepts a text-only question', () => {
    expect(extractAgentQuestions({ tools: [{ ...ask, status: 'error' }] })).toBeNull()
    expect(extractAgentQuestions({ tools: [{ ...ask, status: 'ok', output: 'Selected: London' }] })).toBeNull()
    const textOnly = { ...ask, input: { questions: [{ question: 'What name should I use?' }] } }
    const prompt = extractAgentQuestions({ tools: [{ ...textOnly, output: 'Awaiting user selection' }] })!
    expect(prompt.questions[0].options).toEqual([])
    expect(formatAgentQuestionReply(prompt, {}, { 0: 'A name' })).toBe('A name')
  })
})
