import { createInterface } from 'node:readline/promises'
import { stripVTControlCharacters } from 'node:util'
import type { AgentStreamEvent } from '@browserpilot/protocol'
import type { DaemonClient } from '../client.js'
import type { CliFlags, resolveCliTarget } from './args.js'
import { detectSystemLocale } from './locale.js'

type Permission = Extract<AgentStreamEvent, { type: 'permission' }>
const plain = (text: string) => stripVTControlCharacters(text).replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, 180)

async function promptPermission(event: Permission, zh: boolean, signal: AbortSignal) {
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true })
  const closed = new AbortController()
  rl.once('close', () => closed.abort())
  rl.once('SIGINT', () => closed.abort())
  try {
    const choices = event.options.map((option, index) => {
      const kind = option.kind === 'allow' ? (zh ? '允许' : 'Allow') : option.kind === 'deny' ? (zh ? '拒绝' : 'Deny') : '?'
      return '  ' + (index + 1) + '. [' + kind + '] ' + plain(option.label)
    })
    const question = ['\n[BrowserPilot] ' + (zh ? '请求授权 · ' : 'Permission requested · ') + plain(event.title),
      ...choices, zh ? '输入选项编号，直接回车拒绝 > ' : 'Enter a number, or press Enter to deny > '].join('\n')
    const raw = (await rl.question(question, { signal: AbortSignal.any([signal, closed.signal]) })).trim()
    return /^[1-9]\d*$/.test(raw) ? event.options[Number(raw) - 1] : undefined
  } catch (err) {
    if (!closed.signal.aborted && !signal.aborted) throw err
    return undefined
  } finally {
    rl.close()
  }
}

export async function runAskCommand(
  client: DaemonClient, positional: string[], flags: CliFlags, target: ReturnType<typeof resolveCliTarget>,
) {
  const prompt = positional.slice(1).join(' ').trim()
  if (!prompt) throw new Error('Usage: browserpilot ask "<prompt>" [--agent <id>] [--permission-mode browser-only|ask|auto]')
  const mode = flags['permission-mode'] ?? (flags.local === true ? 'auto' : 'browser-only')
  if (mode !== 'browser-only' && mode !== 'ask' && mode !== 'auto') {
    throw new Error('Use --permission-mode browser-only, ask or auto.')
  }
  const { clientId, tabId, sessionId, tabGroup } = target
  const connection = tabId !== undefined && !clientId ? await client.resolveTarget({ tabId }) : undefined
  const zh = detectSystemLocale({ flag: flags.lang }) === 'zh'
  const interactive = !flags.json && process.stdin.isTTY && process.stderr.isTTY
  const stop = new AbortController()
  let reply = Promise.resolve()
  let failure: Error | undefined
  let text = ''
  let printedDelta = false
  let session: string | undefined
  let error: string | undefined
  let blocked: string | undefined
  async function answer(ev: Permission, deadline: AbortSignal) {
    if (stop.signal.aborted) return
    if (!interactive) {
      blocked = 'permission_required'
      console.error(zh ? '[BrowserPilot] 需要授权。非交互模式已拒绝，请在交互终端中确认后再继续。'
        : '[BrowserPilot] Permission required. Denied in non-interactive mode. Review in an interactive terminal.')
    }
    const choice = interactive ? await promptPermission(ev, zh, deadline) : undefined
    if (stop.signal.aborted) return
    const optionId = deadline.aborted ? undefined : choice?.id
    const accepted = await client.replyToPermission({ requestId: ev.requestId, ...(optionId ? { optionId } : { allow: false }) })
    if (!accepted) throw new Error(zh ? '授权请求已过期。请检查执行状态。' : 'Permission request expired. Check the task status.')
    if (interactive && (!optionId || choice?.kind === 'deny')) blocked = 'permission_denied'
  }
  try {
    await client.streamAgentChat({
      clientId: connection?.clientId ?? clientId,
      agentId: typeof flags.agent === 'string' ? flags.agent : undefined,
      prompt, sessionId, activeTab: tabId !== undefined ? { tabId } : undefined,
      permissionMode: mode, allowLocalTools: mode !== 'browser-only', tabGroup,
    }, (ev) => {
      if (ev.type === 'session') session = ev.sessionId
      if (ev.type === 'delta') {
        if (flags.json) text += ev.text
        else {
          printedDelta ||= !!ev.text
          process.stdout.write(ev.text)
        }
      } else if (ev.type === 'tool_call' && !flags.json) {
        process.stderr.write('\n[tool] ' + plain(ev.name) + '\n')
      } else if (ev.type === 'permission') {
        // Queue concurrent requests. Their deadlines run from arrival, not when the prompt opens.
        const deadline = AbortSignal.any([stop.signal, AbortSignal.timeout(110_000)])
        reply = reply.then(() => answer(ev, deadline)).catch(err => {
          failure = err instanceof Error ? err : new Error(String(err))
          stop.abort(failure)
        })
      } else if (ev.type === 'error') {
        error = ev.message
        if (!flags.json) console.error('\n[error] ' + ev.message)
      } else if (ev.type === 'done') {
        if (flags.json) text = ev.text ?? text
        else process.stdout.write((printedDelta ? '' : ev.text ?? '') + '\n')
      }
    }, stop.signal)
  } finally {
    stop.abort()
    await reply
  }
  if (failure) throw failure
  if (blocked || error) process.exitCode = 1
  if (flags.json) console.log(JSON.stringify({
    status: blocked ? 'rejected' : error ? 'failed' : 'completed',
    reason: blocked, ...(blocked === 'permission_required' && { next: 'interactive' }),
    text, sessionId: session, error,
  }))
}
