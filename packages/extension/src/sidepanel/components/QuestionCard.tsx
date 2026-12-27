import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import type { QuestionDraft } from '../chat-drafts.js'
import {
  formatAgentQuestionReply,
  type AgentQuestionPrompt,
  type ExtensionLanguage,
} from '@browserpilot/protocol'

interface QuestionProps {
  prompt: AgentQuestionPrompt
  lang: ExtensionLanguage
  disabled?: boolean
  draft?: QuestionDraft
  editOnly?: boolean
  contextLabel?: { text: string; title: string; mode: string }
  onEdit?: (answer: string) => void
  onAnswer: (answer: string, titles: string[], values: string[]) => Promise<void> | void
}

/** Answers stay separate from the composer until the entire set is reviewed. */
export function QuestionCard({ prompt, lang, disabled, draft, editOnly, contextLabel, onAnswer, onEdit }: QuestionProps) {
  const zh = lang === 'zh'
  const { questions } = prompt
  const [step, setStep] = useState(draft?.step ?? 0)
  const [selections, setSelections] = useState<Record<number, number[]>>(draft?.selections ?? {})
  const [customOpen, setCustomOpen] = useState<Record<number, boolean>>(draft?.customOpen ?? {})
  const [texts, setTexts] = useState<Record<number, string>>(draft?.texts ?? {})
  const [submitting, setSubmitting] = useState(false)
  const composer = document.getElementById('chat-input') as HTMLTextAreaElement | null
  const [folded, setFolded] = useState(() => !!draft?.folded ||
    (!!composer?.value && document.activeElement === composer))
  useLayoutEffect(() => {
    if (draft) Object.assign(draft, { step, selections, customOpen, texts, folded })
  }, [draft, step, selections, customOpen, texts, folded])
  const [error, setError] = useState('')
  const pending = useRef(false)
  const headingRef = useRef<HTMLDivElement>(null)
  const textRef = useRef<HTMLInputElement>(null)
  const submitRef = useRef<HTMLButtonElement>(null)
  const moving = useRef(false)
  const total = questions.length
  const current = Math.min(step, total - 1)
  const q = questions[current]
  const last = current === total - 1
  const locked = disabled || submitting
  const showText = !q.options.length || customOpen[current]
  const chosen = selections[current] ?? []
  const custom: Record<number, string> = {}
  const answers = questions.map((question, index) => {
    if (!question.options.length || customOpen[index]) custom[index] = texts[index]?.trim() ?? ''
    return [...question.options.filter(opt => selections[index]?.includes(opt.index)).map(opt => opt.label),
      custom[index]].filter(Boolean).join(zh ? '、' : ', ')
  })
  const missing = answers.findIndex(answer => !answer)
  const go = (next: number) => {
    moving.current = true
    setStep(next)
  }
  useLayoutEffect(() => {
    if (!moving.current) return
    moving.current = false
    headingRef.current?.focus({ preventScroll: true })
    headingRef.current?.closest('.chat-q-block')?.scrollTo?.(0, 0)
  }, [current])
  const select = (choice: number) => {
    if (locked) return
    setError('')
    if (!q.multiSelect) {
      setSelections(prev => ({ ...prev, [current]: [choice] }))
      setCustomOpen(prev => ({ ...prev, [current]: false }))
      if (!last) go(current + 1)
      return
    }
    setSelections(prev => {
      const existing = prev[current] ?? []
      const next = existing.includes(choice) ? existing.filter(n => n !== choice) : [...existing, choice]
      return { ...prev, [current]: next }
    })
  }
  const editAnswers = () => {
    setFolded(true)
    onEdit?.(questions.map((item, i) => item.question + '\n' + answers[i]).join('\n\n'))
  }
  const advance = async () => {
    if (locked || pending.current || !answers[current]) return
    if (!last) return go(current + 1)
    if (missing >= 0) return go(missing)
    const reply = formatAgentQuestionReply(prompt, selections, custom)
    if (!reply) return
    if (editOnly) return editAnswers()
    pending.current = true
    setSubmitting(true)
    setError('')
    try {
      await onAnswer(reply, questions.map(q => q.question), answers)
    } catch (e) {
      setError(e instanceof Error ? e.message : zh ? '未能发送回答，请重试。' : 'Could not send your answer. Try again.')
    } finally {
      pending.current = false
      setSubmitting(false)
    }
  }
  const heading = total > 1
    ? zh ? `问题 ${current + 1} / ${total}` : `Question ${current + 1} of ${total}`
    : !q.options.length ? zh ? '请你回答' : 'Your answer'
      : q.multiSelect ? zh ? '可选择多项' : 'Choose one or more'
        : zh ? '请你选择' : 'Choose an option'
  const action = submitting ? zh ? '发送中…' : 'Sending…'
    : !last ? zh ? '下一题' : 'Next'
      : missing >= 0 && missing !== current ? zh ? `返回第 ${missing + 1} 题` : `Go to question ${missing + 1}`
        : editOnly ? zh ? '放入草稿' : 'Edit in composer'
          : zh ? '发送回答' : 'Send answer'

  const showComposer = () => {
    setFolded(true)
    queueMicrotask(() => composer?.focus())
  }
  if (folded) return <button type="button" class="chat-q-resume" onClick={() => {
    setFolded(false)
    queueMicrotask(() => headingRef.current?.focus({ preventScroll: true }))
  }}>
    <span>{zh ? '继续回答' : 'Resume answer'}</span>
    <bdi>{q.question}</bdi>
    <span aria-hidden="true">⌃</span>
  </button>

  return <div class="chat-q-panel">
    <div class="chat-question-card" role="group" aria-label={heading}
      onKeyDown={event => {
        if (event.isComposing || event.keyCode === 229 || event.repeat || event.altKey ||
            event.ctrlKey || event.metaKey || event.shiftKey || submitting) return
        if (event.key === 'Escape') {
          event.stopPropagation()
          event.preventDefault()
          showComposer()
        } else if (event.target !== textRef.current && /^[1-9]$/.test(event.key) &&
            q.options.some(option => option.index === Number(event.key))) {
          event.preventDefault()
          select(Number(event.key))
        }
      }}
      data-question-call-id={prompt.callId} data-question-step={current}>
      <div class="chat-q-head">
        <div class="chat-q-head-title">
          <span>{heading}</span>
          {total > 1 && q.multiSelect && <span class="chat-q-mode">{zh ? '多选' : 'Multi'}</span>}
        </div>
        {total > 1 && <div class="chat-q-steps" role="group" aria-label={zh ? '问题进度' : 'Questions'}>
          {questions.map((_, i) => {
            const done = !!answers[i]
            const label = zh ? `第 ${i + 1} 题，${done ? '已回答' : '待回答'}`
              : `Question ${i + 1}, ${done ? 'answered' : 'unanswered'}`
            return <button key={i} type="button" disabled={locked} aria-current={i === current ? 'step' : undefined}
              class={`chat-q-step-pill${i === current ? ' is-active' : ''}${done ? ' is-done' : ''}`}
              aria-label={label} title={label} onClick={() => go(i)}>
              {done && i !== current ? '✓' : i + 1}
            </button>
          })}
        </div>}
      </div>
      <div key={current} class="chat-q-block">
        <div class="chat-q-prompt" ref={headingRef} tabIndex={-1}>
          {q.header && <span class="chat-q-header">{q.header}</span>}
          <bdi>{q.question}</bdi>
        </div>
        {!!q.options.length && <div class="chat-q-options">
          {q.options.map(opt => {
            const selected = chosen.includes(opt.index)
            return <button key={opt.index} type="button" class={'chat-q-opt' + (selected ? ' is-selected' : '')}
              aria-keyshortcuts={opt.index <= 9 ? String(opt.index) : undefined}
              aria-pressed={selected} disabled={locked} onClick={() => select(opt.index)}>
              <span class={'chat-q-idx' + (q.multiSelect ? ' is-multi' : '')} aria-hidden="true">
                {selected ? '✓' : opt.index}
              </span>
              <span class="chat-q-body">
                <bdi class="chat-q-label">{opt.label}</bdi>
                {opt.description && <bdi class="chat-q-desc">{opt.description}</bdi>}
              </span>
              {opt.recommended && <span class="chat-q-rec">{zh ? '推荐' : 'Recommended'}</span>}
            </button>
          })}
        </div>}
        <div class="chat-q-other-wrap">
          {!showText ? (
            <button type="button" class="chat-q-other-toggle" disabled={locked} onClick={() => {
              if (!q.multiSelect) setSelections(prev => ({ ...prev, [current]: [] }))
              setCustomOpen(prev => ({ ...prev, [current]: true }))
              queueMicrotask(() => textRef.current?.focus())
            }}>{q.multiSelect ? zh ? '补充说明…' : 'Add a note…' : zh ? '自己填写…' : 'Other answer…'}</button>
          ) : <div class="chat-q-other-row">
            <input ref={textRef} type="text" class="chat-q-other-input" disabled={locked}
              aria-label={q.question} value={texts[current] ?? ''}
              placeholder={zh ? '输入回答…' : 'Your answer…'}
              onInput={e => {
                const value = e.currentTarget.value
                setTexts(prev => ({ ...prev, [current]: value }))
                setError('')
              }}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229 && !e.repeat) {
                  e.preventDefault()
                  if (last && missing === -1) submitRef.current?.focus()
                  else void advance()
                }
              }} />
            {!!q.options.length && <button type="button" class="chat-q-nav" disabled={locked}
              onClick={() => setCustomOpen(prev => ({ ...prev, [current]: false }))}>
              {zh ? '收起' : 'Hide'}
            </button>}
          </div>}
        </div>
        {last && total > 1 && missing === -1 && <details class="chat-q-review">
          <summary>{zh ? `核对 ${total} 个回答` : `Review ${total} answers`}</summary>
          {answers.map((answer, i) => <button key={i} type="button" disabled={locked} onClick={() => go(i)}>
            <span>{i + 1}. {questions[i].question}</span>
            <bdi>{answer}</bdi>
          </button>)}
        </details>}
      </div>
      {editOnly && <div role="status" class="chat-q-notice">{zh
        ? '暂时无法继续原会话。可先放入草稿，补充任务背景后再发送。'
        : 'The original session is unavailable. Edit your answer and add context before sending.'}</div>}
      {error && <div role="alert" class="chat-q-error">
        {error}
        {onEdit && missing === -1 && <button type="button" class="chat-q-edit" disabled={locked}
          onClick={editAnswers}>
          {zh ? '放入草稿' : 'Edit in composer'}
        </button>}
      </div>}
      <div class="chat-q-footer">
        {current > 0 && <button type="button" class="chat-q-nav" disabled={locked} onClick={() => go(current - 1)}>
          {zh ? '上一题' : 'Back'}
        </button>}
        {contextLabel && <bdi class="chat-q-target" title={contextLabel.title}>{contextLabel.text}</bdi>}
        <button type="button" ref={submitRef} class="primary chat-q-submit" disabled={locked || !answers[current]} onClick={() => void advance()}>
          {action}
        </button>
      </div>
    </div>
    <button type="button" class="chat-q-compose" onClick={showComposer} disabled={submitting}>
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true">
        <path d="m5 15 11-11 4 4-11 11-5 1zM14 6l4 4M12 20h8" />
      </svg>
      <span>{composer?.value.trim() ? zh ? '回到草稿' : 'Return to draft' : zh ? '另写消息' : 'Write a message'}</span>
      {contextLabel && <span>{contextLabel.mode}</span>}
    </button>
  </div>
}
