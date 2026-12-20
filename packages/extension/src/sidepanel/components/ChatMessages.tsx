import { render } from 'preact'
import { useRef, useState } from 'preact/hooks'
import { WelcomeView, type WelcomeProps } from './Welcome.js'
import type { AgentPermissionOption, ExtensionLanguage } from '@browserpilot/protocol'
import { MESSAGES } from '../../i18n.js'
import {
  escapeHtml,
  extractAgentQuestions,
  extractReplayStepsFromChatTools,
  formatAgentQuestionReply,
  isQuestionTool,
  permissionReceiptStatus,
  renderMarkdownSafe,
  type AgentQuestionPrompt,
  type ChatMessage,
  type ChatPermissionItem,
  type ChatToolItem,
} from '../chat-utils.js'

export interface ChatMessagesProps extends WelcomeProps {
  lang: ExtensionLanguage
  messages: ChatMessage[]
  busy?: boolean
  onAnswerQuestion?: (answer: string) => void
  onResolvePermission: (msg: ChatMessage, perm: ChatPermissionItem, option: AgentPermissionOption) => void
  onSaveShortcut: (name: string, steps: Array<Record<string, unknown>>) => Promise<void>
}

const marks = {
  ok: 'm4 12 5 5L20 6',
  error: 'M12 8v5m0 3v.1M12 3 2 21h20L12 3Z',
  denied: 'M6 6l12 12M18 6 6 18',
  clock: 'M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18Zm0 4v5l3 2',
  selected: 'M5 6h14M5 12h14M5 18h9',
  shield: 'm12 2 8 3v7q0 6-8 10-8-4-8-10V5zM12 7v5m0 3v.1',
  question: 'M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3m0 4h.01M12 3a9 9 0 1 1 0 18 9 9 0 0 1 0-18Z',
}

function Mark({ name }: { name: keyof typeof marks }) {
  return <svg class={`chat-mark ${name}`} aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d={marks[name]} /></svg>
}

function ToolCallRow({ tool, lang, streaming }: { tool: ChatToolItem; lang: ExtensionLanguage; streaming?: boolean }) {
  const zh = lang === 'zh'
  const awaitingChoice = !streaming && tool.status === 'running' && isQuestionTool(tool)
  const status = awaitingChoice
    ? (zh ? '等待选择' : 'Awaiting choice')
    : {
        running: streaming ? MESSAGES[lang].chatRunningTool : zh ? '未完成' : 'Unfinished',
        error: zh ? '失败' : 'Failed',
        ok: zh ? '完成' : 'Done',
      }[tool.status]
  const bodyParts = [
    tool.input !== undefined
      ? `${zh ? '输入' : 'Input'}\n${typeof tool.input === 'string' ? tool.input : JSON.stringify(tool.input, null, 2)}`
      : '',
    tool.output ? `${zh ? '输出' : 'Output'}\n${tool.output}` : '',
  ].filter(Boolean)
  const bodyText = bodyParts.join('\n\n')

  return (
    <details class="chat-tool" data-call-id={tool.callId}>
      <summary>
        <Mark name={awaitingChoice ? 'question' : tool.status === 'running' ? 'clock' : tool.status} />
        <span class="tool-name">{tool.name}</span>
        <span class={tool.status === 'ok' ? 'sr-only' : 'time'}>{status}</span>
        {tool.durationMs !== undefined && <span class="time">{tool.durationMs} ms</span>}
      </summary>
      {bodyText ? <pre class="tool-detail">{bodyText}</pre> : null}
    </details>
  )
}

function ToolSummary({ msg, lang }: { msg: ChatMessage; lang: ExtensionLanguage }) {
  const zh = lang === 'zh'
  const running = msg.tools.find((tool) => tool.status === 'running')
  const awaitingChoice = Boolean(running && !msg.streaming && isQuestionTool(running))
  const errors = msg.tools.filter((tool) => tool.status === 'error').length
  const count = msg.tools.length
  const stepCount = zh ? `${count} 步` : `${count} step${count === 1 ? '' : 's'}`
  const runningLabel = awaitingChoice
    ? (zh ? '等待选择' : 'Awaiting choice')
    : msg.streaming ? MESSAGES[lang].chatRunningTool : zh ? '未完成' : 'Unfinished'
  const doneLabel = zh ? `已完成 ${stepCount}` : `${stepCount} completed`
  const failedLabel = errors === count
    ? zh ? `${stepCount}失败` : `${stepCount} failed`
    : zh ? `${count} 步中有 ${errors} 步失败` : `${errors} of ${stepCount} failed`
  return (
    <summary>
      <Mark name={errors ? 'error' : awaitingChoice ? 'question' : running ? 'clock' : 'ok'} />
      {running && <>{runningLabel}<span class="tool-name">{running.name}</span></>}
      {errors > 0 ? <span class="error">{failedLabel}</span> : !running && doneLabel}
    </summary>
  )
}

function needsDecision(msg: ChatMessage, perm: ChatPermissionItem): boolean {
  return Boolean(msg.streaming && (!perm.status || perm.status === 'submitting' || perm.status === 'failed'))
}

function PermissionReceipt({ perm, lang }: { perm: ChatPermissionItem; lang: ExtensionLanguage }) {
  const zh = lang === 'zh'
  const status = permissionReceiptStatus(perm)
  const label = {
    allowed: zh ? '已允许' : 'Allowed',
    denied: zh ? '已拒绝' : 'Denied',
    selected: zh ? '已选择' : 'Selected',
    expired: zh ? '已失效' : 'Expired',
    unconfirmed: zh ? '提交未确认' : 'Unconfirmed',
  }[status]
  const icon = status === 'allowed' ? 'ok' : status === 'unconfirmed' ? 'error'
    : status === 'denied' || status === 'selected' ? status : 'clock'
  return (
    <details class="chat-perm-card is-resolved" data-request-id={perm.requestId}>
      <summary>
        <Mark name={icon} />
        <span class="chat-perm-resolved-title">{perm.title}</span>
        <span class="chat-perm-resolved-badge" role="status">{label}</span>
      </summary>
      {perm.resolvedLabel && status !== 'expired' && <div>{perm.resolvedLabel}</div>}
      {perm.detail && <pre class="tool-detail">{perm.detail}</pre>}
    </details>
  )
}

function PermissionCard({
  msg,
  perm,
  lang,
  onResolvePermission,
}: {
  msg: ChatMessage
  perm: ChatPermissionItem
  lang: ExtensionLanguage
  onResolvePermission: ChatMessagesProps['onResolvePermission']
}) {
  const t = MESSAGES[lang]
  const submitting = perm.status === 'submitting'
  // Some agents offer both one-time and persistent grants with the same kind.
  // Avoid giving either one extra emphasis if the scope is ambiguous.
  const grants = perm.options.filter((option) => option.kind === 'allow')
  return (
    <div class="chat-perm-card" data-request-id={perm.requestId} role="group" aria-label={perm.title}>
      <div class="chat-perm-status" role="status">
        <Mark name={submitting ? 'clock' : 'shield'} />
        {submitting ? lang === 'zh' ? '正在提交决定…' : 'Submitting decision…' : t.chatPermTitle}
      </div>
      <strong>{perm.title}</strong>
      {perm.detail && <pre class="tool-detail">{perm.detail}</pre>}
      {perm.status === 'failed' && <div class="error" role="alert">
        {lang === 'zh' ? '未收到确认，请检查连接后重试。' : 'No confirmation received. Check the connection and try again.'}
      </div>}
      <div class="chat-perm-actions">
        {perm.options.map((opt) => {
          const label = opt.label || (opt.kind === 'deny' ? t.chatPermDeny : opt.kind === 'allow' ? t.chatPermAllow : opt.id)
          return (
            <button
              key={opt.id}
              type="button"
              class={grants.length === 1 && opt === grants[0] ? 'primary' : undefined}
              disabled={submitting}
              onClick={() => onResolvePermission(msg, perm, opt)}
            >
              {label}
            </button>
          )
        })}
      </div>
    </div>
  )
}

function SaveShortcutRow({
  lang,
  tools,
  stepCount,
  onSaveShortcut,
}: {
  lang: ExtensionLanguage
  tools: ChatToolItem[]
  stepCount: number
  onSaveShortcut: ChatMessagesProps['onSaveShortcut']
}) {
  const t = MESSAGES[lang]
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [error, setError] = useState('')
  const [savedNotice, setSavedNotice] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  const handleToggle = () => {
    const next = !open
    setOpen(next)
    setError('')
    if (next) {
      queueMicrotask(() => inputRef.current?.focus?.())
    }
  }

  const handleSave = async () => {
    const scName = name.trim()
    const latestSteps = extractReplayStepsFromChatTools(tools)
    if (!scName || !latestSteps.length) {
      setError(t.shortcutNamePh)
      return
    }
    setError('')
    try {
      await onSaveShortcut(scName, latestSteps)
      setOpen(false)
      setName('')
      setSavedNotice(true)
      setTimeout(() => setSavedNotice(false), 1500)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  return (
    <div class="chat-actions-row">
      <button type="button" class="fmt-btn chat-save-shortcut-btn" onClick={handleToggle}>
        {savedNotice ? t.shortcutSaved : `${t.saveAsShortcut} (${stepCount})`}
      </button>
      <div class="chat-save-inline" style={{ display: open ? 'flex' : 'none' }}>
        <input
          ref={inputRef}
          type="text"
          value={name}
          placeholder={t.shortcutNamePh}
          onInput={(e) => setName((e.currentTarget as HTMLInputElement).value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              void handleSave()
            }
          }}
        />
        <button type="button" class="fmt-btn primary" onClick={() => void handleSave()}>
          {t.save}
        </button>
      </div>
      {error ? (
        <div class="form-error" style={{ display: 'block' }}>
          {error}
        </div>
      ) : null}
    </div>
  )
}

function MessageBubble({
  msg,
  lang,
  onSaveShortcut,
}: {
  msg: ChatMessage
  lang: ExtensionLanguage
  onSaveShortcut: ChatMessagesProps['onSaveShortcut']
}) {
  if (msg.role === 'user') {
    const userHtml = escapeHtml(msg.text).replace(/\n/g, '<br/>')
    return (
      <div class="chat-msg user" data-msg-id={msg.id}>
        <div class="chat-bubble user" dangerouslySetInnerHTML={{ __html: userHtml }} />
      </div>
    )
  }

  const t = MESSAGES[lang]
  const metaText = [msg.agentName, msg.durationMs !== undefined ? `${(msg.durationMs / 1000).toFixed(1)}s` : '']
    .filter(Boolean)
    .join(' · ')
  const showTyping = Boolean(msg.streaming && !msg.text && !msg.thinking && !msg.tools.length && !msg.permissions.length)
  const completed = !msg.streaming && !msg.error && !msg.cancelled && !msg.interrupted &&
    msg.tools.every((tool) => tool.status === 'ok')
  const replaySteps = completed ? extractReplayStepsFromChatTools(msg.tools) : []

  // Keep fixed positional slots so Preact preserves <details> DOM node identity and `.open`
  // state across streaming deltas, tool updates, and completion events.
  return (
    <div class="chat-msg assistant" data-msg-id={msg.id}>
      <div class="chat-bubble assistant">
        {metaText ? <div class="chat-meta">{metaText}</div> : null}
        {msg.text ? (
          <div class="chat-text" dangerouslySetInnerHTML={{ __html: renderMarkdownSafe(msg.text) }} />
        ) : null}
        {showTyping ? <div class="muted">…</div> : null}
        {msg.error ? <div class="detail error">{msg.error}</div> : null}
        {msg.cancelled || msg.interrupted ? (
          <div class="detail muted" role="status">{msg.cancelled ? t.chatCancelled : t.wfUnknown}</div>
        ) : null}
        {msg.tools.length > 0 ? (
          <details class="chat-steps">
            <ToolSummary msg={msg} lang={lang} />
            <div class="chat-tools">
              {msg.tools.map((tool) => (
                <ToolCallRow key={tool.callId} tool={tool} lang={lang} streaming={msg.streaming} />
              ))}
            </div>
            {replaySteps.length > 0 && (
              <SaveShortcutRow
                lang={lang}
                tools={msg.tools}
                stepCount={replaySteps.length}
                onSaveShortcut={onSaveShortcut}
              />
            )}
          </details>
        ) : null}
        {msg.thinking ? (
          <details class="chat-thinking">
            <summary>{t.chatThinking}</summary>
            <pre class="chat-thinking-body">{msg.thinking}</pre>
          </details>
        ) : null}
        {msg.permissions.map((perm) => !needsDecision(msg, perm) && (
          <PermissionReceipt key={perm.requestId} perm={perm} lang={lang} />
        ))}
      </div>
    </div>
  )
}

function ChatMessageList(props: ChatMessagesProps) {
  if (props.messages.length === 0) {
    return <WelcomeView {...props} />
  }
  return (
    <>
      {props.messages.map((msg) => (
        <MessageBubble
          key={msg.id}
          msg={msg}
          lang={props.lang}
          onSaveShortcut={props.onSaveShortcut}
        />
      ))}
    </>
  )
}

function QuestionCard({
  prompt,
  lang,
  disabled,
  onAnswer,
}: {
  prompt: AgentQuestionPrompt
  lang: ExtensionLanguage
  disabled?: boolean
  onAnswer: (answer: string) => void
}) {
  const zh = lang === 'zh'
  const instantSingle = prompt.questions.length === 1 && !prompt.questions[0].multiSelect
  const [selections, setSelections] = useState<Record<number, number[]>>({})
  const [customOpen, setCustomOpen] = useState<Record<number, boolean>>({})
  const [customTexts, setCustomTexts] = useState<Record<number, string>>({})

  const toggleOption = (qIdx: number, optIndex: number, multiSelect: boolean) => {
    if (disabled) return
    if (instantSingle) {
      const reply = formatAgentQuestionReply(prompt, { 0: [optIndex] })
      if (reply) onAnswer(reply)
      return
    }
    setSelections((prev) => {
      const cur = prev[qIdx] ?? []
      if (!multiSelect) {
        return { ...prev, [qIdx]: cur.includes(optIndex) ? [] : [optIndex] }
      }
      const next = cur.includes(optIndex) ? cur.filter((x) => x !== optIndex) : [...cur, optIndex]
      return { ...prev, [qIdx]: next }
    })
  }

  const submitAll = () => {
    if (disabled) return
    const reply = formatAgentQuestionReply(prompt, selections, customTexts)
    if (reply) onAnswer(reply)
  }

  const hasAnyAnswer = prompt.questions.some(
    (_q, idx) => (selections[idx]?.length ?? 0) > 0 || Boolean((customTexts[idx] ?? '').trim()),
  )
  const heading = instantSingle
    ? (zh ? '请选择一项继续' : 'Choose an option to continue')
    : prompt.questions.length > 1
      ? (zh ? `请回答以下 ${prompt.questions.length} 个问题` : `Answer ${prompt.questions.length} questions`)
      : (zh ? '可多选后点击提交' : 'Select one or more options')

  return (
    <div class="chat-question-card" data-question-call-id={prompt.callId} role="group" aria-label={heading}>
      <div class="chat-q-head">
        <Mark name="question" />
        <span>{heading}</span>
      </div>
      {prompt.questions.map((q, qIdx) => {
        const chosen = selections[qIdx] ?? []
        const showCustom = Boolean(customOpen[qIdx])
        return (
          <div key={qIdx} class="chat-q-block">
            <div class="chat-q-prompt">
              {q.header ? <span class="chat-q-header">{q.header}</span> : null}
              <span>{prompt.questions.length > 1 ? `${qIdx + 1}. ` : ''}{q.question}</span>
            </div>
            <div class="chat-q-options">
              {q.options.map((opt) => {
                const selected = chosen.includes(opt.index)
                return (
                  <button
                    key={opt.index}
                    type="button"
                    class={`chat-q-opt${selected ? ' is-selected' : ''}`}
                    aria-pressed={!instantSingle ? selected : undefined}
                    disabled={disabled}
                    onClick={() => toggleOption(qIdx, opt.index, q.multiSelect)}
                  >
                    <span class={`chat-q-idx${q.multiSelect ? ' is-multi' : ''}`}>
                      {selected ? '✓' : opt.index}
                    </span>
                    <span class="chat-q-body">
                      <span class="chat-q-label">{opt.label}</span>
                      {opt.description ? <span class="chat-q-desc">{opt.description}</span> : null}
                    </span>
                    {opt.recommended ? (
                      <span class="chat-q-rec">{zh ? '推荐' : 'Recommended'}</span>
                    ) : null}
                  </button>
                )
              })}
            </div>
            <div class="chat-q-other-wrap">
              {!showCustom ? (
                <button
                  type="button"
                  class="chat-q-other-toggle"
                  disabled={disabled}
                  onClick={() => setCustomOpen((prev) => ({ ...prev, [qIdx]: true }))}
                >
                  {zh ? '其他 / 自定义回复…' : 'Other / custom reply…'}
                </button>
              ) : (
                <div class="chat-q-other-row">
                  <input
                    type="text"
                    class="chat-q-other-input"
                    value={customTexts[qIdx] ?? ''}
                    disabled={disabled}
                    placeholder={zh ? '输入自定义回复…' : 'Type a custom reply…'}
                    onInput={(e) => {
                      const val = (e.currentTarget as HTMLInputElement).value
                      setCustomTexts((prev) => ({ ...prev, [qIdx]: val }))
                    }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && instantSingle) {
                        e.preventDefault()
                        const text = ((e.currentTarget as HTMLInputElement).value || customTexts[qIdx] || '').trim()
                        if (text && !disabled) onAnswer(text)
                      }
                    }}
                  />
                  {instantSingle ? (
                    <button
                      type="button"
                      class="primary chat-q-submit"
                      disabled={disabled || !(customTexts[qIdx] ?? '').trim()}
                      onClick={() => {
                        const text = (customTexts[qIdx] ?? '').trim()
                        if (text && !disabled) onAnswer(text)
                      }}
                    >
                      {zh ? '发送' : 'Send'}
                    </button>
                  ) : null}
                </div>
              )}
            </div>
          </div>
        )
      })}
      {!instantSingle ? (
        <div class="chat-q-footer">
          <button
            type="button"
            class="primary chat-q-submit"
            disabled={disabled || !hasAnyAnswer}
            onClick={submitAll}
          >
            {zh ? '提交选择' : 'Submit selection'}
          </button>
        </div>
      ) : null}
    </div>
  )
}

export function renderChatMessages(container: HTMLElement, props: ChatMessagesProps): void {
  const pending = document.getElementById('chat-pending')
  const permCards = props.messages.flatMap((msg) => msg.permissions
    .filter((perm) => needsDecision(msg, perm))
    .map((perm) => <PermissionCard key={perm.requestId} msg={msg} perm={perm} lang={props.lang}
      onResolvePermission={props.onResolvePermission} />))

  const lastMsg = props.messages[props.messages.length - 1]
  const activeQuestion =
    lastMsg &&
    lastMsg.role === 'assistant' &&
    !lastMsg.streaming &&
    !lastMsg.error &&
    !lastMsg.cancelled &&
    !lastMsg.interrupted &&
    props.connected &&
    !props.busy &&
    props.onAnswerQuestion
      ? extractAgentQuestions(lastMsg)
      : null

  const cards = [
    ...permCards,
    ...(activeQuestion && props.onAnswerQuestion
      ? [
          <QuestionCard
            key={`q:${lastMsg.id}:${activeQuestion.callId}`}
            prompt={activeQuestion}
            lang={props.lang}
            disabled={props.busy || !props.connected}
            onAnswer={props.onAnswerQuestion}
          />,
        ]
      : []),
  ]
  render(<><ChatMessageList {...props} />{!pending && cards}</>, container)
  if (pending && (cards.length || pending.hasChildNodes())) render(cards, pending)
}
