import { render } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import { QuestionCard } from './QuestionCard.js'
import type { QuestionDraft } from '../chat-drafts.js'
import { questionLabel } from '../question-context.js'
import { SaveShortcut, type SaveChatShortcut } from './SaveShortcut.js'
import { repairReviews } from './CopyFlow.js'
import { readableAction } from '../task-model.js'
import { WelcomeView, type WelcomeProps } from './Welcome.js'
import type { AgentPermissionOption, ExtensionLanguage } from '@browserpilot/protocol'
import { MESSAGES } from '../../i18n.js'
import {
  extractAgentQuestions,
  shortcutForMessage,
  toolForDisplay,
  isQuestionTool,
  permissionReceiptStatus,
  renderMarkdownSafe,
  stripRedundantQuestionFallback,
  type AgentQuestionPrompt,
  type ChatMessage,
  type ChatPermissionItem,
  type ChatToolItem,
} from '../chat-utils.js'

export interface ChatMessagesProps extends WelcomeProps {
  lang: ExtensionLanguage
  messages: ChatMessage[]
  busy?: boolean
  questionDraft?: (replyId: string) => QuestionDraft | undefined
  onAnswerQuestion?: (message: ChatMessage, answer: string, titles: string[], values: string[]) => Promise<void> | void
  onEditAnswer?: (answer: string) => void
  onResolvePermission: (msg: ChatMessage, perm: ChatPermissionItem, option: AgentPermissionOption) => void
  onSaveShortcut: SaveChatShortcut
  shortcutNames: string[]
  onViewShortcuts: () => void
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
      {bodyText ? <pre class="tool-detail">{bodyText}</pre>
        : <p class="muted">{/browser_/.test(tool.name)
          ? zh ? '已隐藏网页原始输入和输出。' : 'Raw browser inputs and outputs are hidden.'
          : zh ? '没有更多详情。' : 'No additional details.'}</p>}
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
  const doneLabel = msg.shortcut ? zh ? '查看操作' : 'View actions' : zh ? `已完成 ${stepCount}` : `${stepCount} completed`
  const failedLabel = errors === count
    ? zh ? `${stepCount}失败` : `${stepCount} failed`
    : zh ? `${count} 步中有 ${errors} 步失败` : `${errors} of ${stepCount} failed`
  return (
    <summary>
      <Mark name={errors ? 'error' : awaitingChoice ? 'question' : running ? 'clock' : 'ok'} />
      {running && <>{runningLabel}<span class="tool-name">{readableAction(running.name, lang)}</span></>}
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

function CopyReply({ text, lang }: { text: string; lang: ExtensionLanguage }) {
  const [result, setResult] = useState<'idle' | 'pending' | 'copied' | 'failed'>('idle')
  useEffect(() => {
    if (result !== 'copied' && result !== 'failed') return
    const timer = setTimeout(() => setResult('idle'), 2000)
    return () => clearTimeout(timer)
  }, [result])
  const label = lang === 'zh' ? '复制回复' : 'Copy reply'
  const copy = async () => {
    setResult('pending')
    try {
      await navigator.clipboard.writeText(text)
      setResult('copied')
    } catch { setResult('failed') }
  }
  return <button type="button" class="chat-copy-reply" disabled={result === 'pending'}
    onClick={() => void copy()} title={label} aria-label={label}>
    <span role="status" class={result === 'failed' ? 'error' : ''}>
      {result === 'copied' ? MESSAGES[lang].copied : result === 'failed' ? lang === 'zh' ? '复制失败' : 'Copy failed' : ''}
    </span>
    <svg width="15" height="15" viewBox="0 0 24 24" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" fill="none" aria-hidden="true">
      {result === 'copied' ? <path d={marks.ok}/> : <>
        <rect x="8" y="8" width="12" height="13" rx="2"/><path d="M4 16V5a2 2 0 0 1 2-2h10"/>
      </>}
    </svg>
  </button>
}

function MessageBubble({
  msg,
  lang,
  activeQuestion,
  shortcutNames,
  onViewShortcuts,
  onSaveShortcut,
}: {
  msg: ChatMessage
  lang: ExtensionLanguage
  activeQuestion?: AgentQuestionPrompt | null
  onSaveShortcut: SaveChatShortcut
  shortcutNames: string[]
  onViewShortcuts: () => void
}) {
  if (msg.role === 'user') {
    const values = msg.answerTitles && msg.text.split('\n')
    const titles = msg.answerTitles
    return (
      <div class="chat-msg user" data-msg-id={msg.id}>
        {values && titles && titles.length === values.length
          ? <dl class="chat-bubble user chat-answer">
              {titles.map((title, i) => <div key={i}>
                <dt dir="auto">{title}</dt>
                <dd dir="auto">{values[i]}</dd>
              </div>)}
            </dl>
          : <div class="chat-bubble user chat-user-text" dir="auto">{msg.text}</div>}
      </div>
    )
  }

  const t = MESSAGES[lang]
  const displayText = activeQuestion && msg.text
    ? stripRedundantQuestionFallback(msg.text, activeQuestion)
    : msg.text
  const metaText = [msg.agentName, msg.durationMs !== undefined ? `${(msg.durationMs / 1000).toFixed(1)}s` : '']
    .filter(Boolean)
    .join(' · ')
  const canCopy = !!displayText.trim() && !msg.streaming && !msg.error && !msg.cancelled && !msg.interrupted
  const showTyping = Boolean(msg.streaming && !msg.text && !msg.thinking && !msg.tools.length && !msg.permissions.length)
  const draft = shortcutForMessage(msg)
  const review = repairReviews.get(msg)
  // The choice itself is shown in the question card and the user's reply.
  // Do not count asking the question as an automated step.
  const actions = msg.tools.filter(tool => tool.status === 'error' || !isQuestionTool(tool))

  // Keep fixed positional slots so Preact preserves <details> DOM node identity and `.open`
  // state across streaming deltas, tool updates, and completion events.
  return (
    <div class="chat-msg assistant" data-msg-id={msg.id}>
      <div class="chat-bubble assistant">
        {metaText || canCopy ? <div class={msg.streaming ? 'chat-meta is-working' : 'chat-meta'}>
          {msg.streaming
            ? <span class="chat-wave" aria-hidden="true"><i/><i/><i/></span>
            : <svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="m2 4 4 4-4 4m6 0h6" />
            </svg>}
          <span>{metaText || 'Agent'}</span>
          {canCopy && <CopyReply text={displayText} lang={lang} />}
        </div> : null}
        {displayText ? (
          <div class="chat-text" dangerouslySetInnerHTML={{ __html: renderMarkdownSafe(displayText) }} />
        ) : null}
        {showTyping ? <div class="muted">…</div> : null}
        {msg.error ? <div class="detail error">{msg.error}</div> : null}
        {msg.cancelled || msg.interrupted ? (
          <div class="detail muted" role="status">{msg.cancelled ? t.chatCancelled : t.wfUnknown}</div>
        ) : null}
        {actions.length > 0 && !actions[0].name.startsWith('shortcut:/') ? (
          <details class="chat-steps">
            <ToolSummary msg={{ ...msg, tools: actions }} lang={lang} />
            <div class="chat-tools">
              {actions.map((tool) => (
                <ToolCallRow key={tool.callId} tool={toolForDisplay(tool)} lang={lang} streaming={msg.streaming} />
              ))}
            </div>
          </details>
        ) : null}
        {review && <button class="chat-review-repair" onClick={review}>
          {lang === 'zh' ? '检查修复建议' : 'Review suggested fix'}
        </button>}
        {!review && !msg.streaming && !msg.error && !msg.interrupted && !msg.cancelled && !activeQuestion &&
          (draft || msg.creatingShortcut || msg.savedAs) ? (
          <SaveShortcut msg={msg} lang={lang} draft={draft} save={onSaveShortcut} existing={shortcutNames} view={onViewShortcuts} />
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

function ChatMessageList(props: ChatMessagesProps & { activeQuestion?: AgentQuestionPrompt | null; activeQuestionMsgId?: string }) {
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
          activeQuestion={msg.id === props.activeQuestionMsgId ? props.activeQuestion : null}
          onSaveShortcut={props.onSaveShortcut}
          shortcutNames={props.shortcutNames}
          onViewShortcuts={props.onViewShortcuts}
        />
      ))}
    </>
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
            draft={props.questionDraft?.(lastMsg.id)}
            lang={props.lang}
            disabled={!!props.busy}
            editOnly={lastMsg.questionContext === null || !props.connected}
            contextLabel={questionLabel(lastMsg.questionContext, props.lang === 'zh')}
            onEdit={props.onEditAnswer}
            onAnswer={(text, titles, values) => props.onAnswerQuestion!(lastMsg, text, titles, values)}
          />,
        ]
      : []),
  ]
  render(
    <>
      <ChatMessageList
        {...props}
        activeQuestion={activeQuestion}
        activeQuestionMsgId={activeQuestion && lastMsg ? lastMsg.id : undefined}
      />
      {!pending && cards}
    </>,
    container,
  )
  if (pending && (cards.length || pending.hasChildNodes())) render(cards, pending)
}
