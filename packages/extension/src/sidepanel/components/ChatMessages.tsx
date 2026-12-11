import { render } from 'preact'
import { useRef, useState } from 'preact/hooks'
import type { ExtensionLanguage } from '@browserpilot/protocol'
import { MESSAGES } from '../../i18n.js'
import {
  escapeHtml,
  extractReplayStepsFromChatTools,
  renderMarkdownSafe,
  type ChatMessage,
  type ChatPermissionItem,
  type ChatToolItem,
} from '../chat-utils.js'

export interface ChatMessagesProps {
  lang: ExtensionLanguage
  messages: ChatMessage[]
  onQuickPrompt: (prompt: string) => void
  onResolvePermission: (msg: ChatMessage, perm: ChatPermissionItem, optionId: string, label: string, allow: boolean) => void
  onSaveShortcut: (name: string, steps: Array<Record<string, unknown>>) => Promise<void>
}

function WelcomeView({ lang, onQuickPrompt }: { lang: ExtensionLanguage; onQuickPrompt: (prompt: string) => void }) {
  const t = MESSAGES[lang]
  const presets = [t.chatPromptSummarize, t.chatPromptDebug, t.chatPromptOrganize]
  return (
    <div class="chat-welcome">
      <div class="chat-welcome-head">
        <span class="chat-welcome-icon">
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="9" />
            <polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76" />
          </svg>
        </span>
        <div class="chat-welcome-title">{t.chatWelcomeTitle}</div>
      </div>
      <div class="chat-welcome-desc">{t.chatWelcomeDesc}</div>
      <div class="chat-quick-prompts">
        {presets.map((text, idx) => (
          <button
            key={idx}
            type="button"
            class="quick-chip"
            data-q={String(idx)}
            onClick={() => onQuickPrompt(text)}
          >
            <span>{text}</span>
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <polyline points="9 18 15 12 9 6" />
            </svg>
          </button>
        ))}
      </div>
    </div>
  )
}

function ToolCallRow({ tool, runningLabel }: { tool: ChatToolItem; runningLabel: string }) {
  const icon = tool.status === 'running' ? '◌' : tool.status === 'ok' ? '✓' : '✕'
  const cls = tool.status === 'running' ? 'info' : tool.status === 'ok' ? 'ok' : 'error'
  const dur =
    tool.durationMs !== undefined
      ? ` (${tool.durationMs}ms)`
      : tool.status === 'running'
        ? ` ${runningLabel}`
        : ''
  const bodyParts = [
    tool.input !== undefined
      ? `Input:\n${typeof tool.input === 'string' ? tool.input : JSON.stringify(tool.input, null, 2)}`
      : '',
    tool.output ? `Output:\n${tool.output}` : '',
  ].filter(Boolean)
  const bodyText = bodyParts.join('\n\n')

  return (
    <details class="chat-tool" data-call-id={tool.callId}>
      <summary>
        <span class={cls}>{icon}</span>{' '}
        <span class="tool-name">{tool.name}</span>
        <span class="time">{dur}</span>
      </summary>
      {bodyText ? <pre class="tool-detail">{bodyText}</pre> : null}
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
  if (perm.resolvedLabel) {
    return (
      <details class="chat-perm-card is-resolved" data-request-id={perm.requestId}>
        <summary>
          <span class="ok">✓</span>
          <span class="chat-perm-resolved-title">{perm.title}</span>
          <span class="chat-perm-resolved-badge">
            {t.chatPermResolved}: {perm.resolvedLabel}
          </span>
        </summary>
        {perm.detail ? <pre class="tool-detail">{perm.detail}</pre> : null}
      </details>
    )
  }
  return (
    <div class="chat-perm-card" data-request-id={perm.requestId}>
      <div class="entry-head">
        <span class="info">{t.chatPermTitle}</span>
      </div>
      <div class="detail">
        <strong>{perm.title}</strong>
        {perm.detail ? (
          <>
            <br />
            <code>{perm.detail}</code>
          </>
        ) : null}
      </div>
      <div class="chat-perm-actions">
        {perm.options.map((opt) => {
          const label = opt.label || (opt.kind === 'deny' ? t.chatPermDeny : t.chatPermAllow)
          return (
            <button
              key={opt.id}
              type="button"
              class={opt.kind === 'deny' ? 'danger' : 'primary'}
              onClick={() => onResolvePermission(msg, perm, opt.id, label, opt.kind !== 'deny')}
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
  onResolvePermission,
  onSaveShortcut,
}: {
  msg: ChatMessage
  lang: ExtensionLanguage
  onResolvePermission: ChatMessagesProps['onResolvePermission']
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
  const showTyping = Boolean(msg.streaming && !msg.text && !msg.thinking && msg.tools.length === 0)
  const replaySteps = !msg.streaming ? extractReplayStepsFromChatTools(msg.tools) : []

  // Keep fixed positional slots so Preact preserves <details> DOM node identity and `.open`
  // state across streaming deltas, tool updates, and completion events.
  return (
    <div class="chat-msg assistant" data-msg-id={msg.id}>
      <div class="chat-bubble assistant">
        {metaText ? <div class="chat-meta">{metaText}</div> : null}
        {msg.thinking ? (
          <details class="chat-thinking">
            <summary>{t.chatThinking}</summary>
            <pre class="chat-thinking-body">{msg.thinking}</pre>
          </details>
        ) : null}
        {msg.tools.length > 0 ? (
          <div class="chat-tools">
            {msg.tools.map((tool) => (
              <ToolCallRow key={tool.callId} tool={tool} runningLabel={t.chatRunningTool} />
            ))}
          </div>
        ) : null}
        {msg.permissions.length > 0 ? (
          <div class="chat-perms">
            {msg.permissions.map((perm) => (
              <PermissionCard
                key={perm.requestId}
                msg={msg}
                perm={perm}
                lang={lang}
                onResolvePermission={onResolvePermission}
              />
            ))}
          </div>
        ) : null}
        {msg.text ? (
          <div class="chat-text" dangerouslySetInnerHTML={{ __html: renderMarkdownSafe(msg.text) }} />
        ) : null}
        {showTyping ? <div class="muted">…</div> : null}
        {msg.error ? <div class="detail error">{msg.error}</div> : null}
        {replaySteps.length > 0 ? (
          <SaveShortcutRow
            lang={lang}
            tools={msg.tools}
            stepCount={replaySteps.length}
            onSaveShortcut={onSaveShortcut}
          />
        ) : null}
      </div>
    </div>
  )
}

function ChatMessageList(props: ChatMessagesProps) {
  if (props.messages.length === 0) {
    return <WelcomeView lang={props.lang} onQuickPrompt={props.onQuickPrompt} />
  }
  return (
    <>
      {props.messages.map((msg) => (
        <MessageBubble
          key={msg.id}
          msg={msg}
          lang={props.lang}
          onResolvePermission={props.onResolvePermission}
          onSaveShortcut={props.onSaveShortcut}
        />
      ))}
    </>
  )
}

export function renderChatMessages(container: HTMLElement, props: ChatMessagesProps): void {
  render(<ChatMessageList {...props} />, container)
}
