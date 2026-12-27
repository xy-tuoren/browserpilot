import { createInterface } from 'node:readline/promises'
import { stripVTControlCharacters } from 'node:util'
import {
  PendingAgentQuestion, formatAgentQuestionReply, isQuestionTool, stripRedundantQuestionFallback,
  type AgentChatRequest, type AgentQuestionPrompt, type AgentStreamEvent,
} from '@browserpilot/protocol'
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

function questionText(prompt: AgentQuestionPrompt, zh: boolean) {
  return prompt.questions.map((question, index) => {
    const mode = question.multiSelect ? zh ? '（多选）' : ' (multiple allowed)' : ''
    const heading = `${index + 1}. ${plain(question.question)}${mode}`
    const choices = question.options.map(option => {
      const hint = option.recommended ? zh ? '（推荐）' : ' (recommended)' : ''
      return `  [${option.index}] ${plain(option.label)}${hint}${option.description ? ' · ' + plain(option.description) : ''}`
    })
    return [heading, ...choices].join('\n')
  })
}

async function promptQuestions(prompt: AgentQuestionPrompt, zh: boolean, expiresAt: number) {
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true })
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), Math.max(0, expiresAt - Date.now()))
  rl.once('close', () => abort.abort())
  rl.once('SIGINT', () => abort.abort())
  const ask = (text: string) => rl.question(text, { signal: abort.signal })
  const messages = questionText(prompt, zh)
  const selections: Record<number, number[]> = {}
  const custom: Record<number, string> = {}
  try {
    for (const [i, question] of prompt.questions.entries()) {
      console.error('\n' + messages[i])
      const help = !question.options.length ? zh ? '输入回答' : 'Type an answer'
        : zh ? '输入编号或直接回答' + (question.multiSelect ? '，多选用逗号分隔' : '')
          : 'Enter a number or type an answer' + (question.multiSelect ? ' (separate numbers with commas)' : '')
      for (;;) {
        const raw = (await ask(help + (zh ? '，回车暂不回答 > ' : ', Enter to defer > '))).trim()
        if (!raw) return
        if (!question.options.length || !/^[\d,，\s]+$/.test(raw)) {
          custom[i] = raw
          break
        }
        const indices = [...new Set(raw.split(/[,，\s]+/).map(Number))]
        if ((question.multiSelect || indices.length === 1) && indices.every(n => question.options.some(o => o.index === n))) {
          selections[i] = indices
          break
        }
        console.error(zh ? '请选择列表中的有效编号。' : 'Choose valid numbers from the list.')
      }
    }
    const reply = formatAgentQuestionReply(prompt, selections, custom)
    if (!reply) return
    console.error('\n' + reply.split('\n').map(plain).join('\n'))
    const confirm = await ask(zh ? '发送这些回答？[y/N] ' : 'Send these answers? [y/N] ')
    if (/^(?:y|yes|确认|发送)$/i.test(confirm.trim())) return reply
  } catch (err) {
    if (!abort.signal.aborted) throw err
  } finally {
    clearTimeout(timer)
    rl.close()
  }
}

type Address = NonNullable<Extract<AgentStreamEvent, { type: 'done' }>['reply']>

async function askOnce(client: DaemonClient, request: AgentChatRequest, zh: boolean, json: boolean, interactive: boolean) {
  const pending = new PendingAgentQuestion()
  const announced = new Set<string>()
  let address: Address | undefined
  let agentId = request.agentId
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
    await client.streamAgentChat(request, (ev) => {
      pending.update(ev)
      if (ev.type === 'session') {
        session = ev.sessionId
        agentId = ev.agentId
      }
      if (ev.type === 'delta') {
        if (json) text += ev.text
        else {
          printedDelta ||= !!ev.text
          process.stdout.write(ev.text)
        }
      } else if (ev.type === 'tool_call' && !json && !isQuestionTool(ev) && !announced.has(ev.callId)) {
        announced.add(ev.callId)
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
        if (!json) console.error('\n[error] ' + ev.message)
      } else if (ev.type === 'done') {
        address = ev.reply
        session = ev.sessionId ?? session
        if (json) text = ev.text ?? text
        else process.stdout.write((printedDelta ? '' : ev.text ?? '') + '\n')
      }
    }, stop.signal)
  } finally {
    stop.abort()
    await reply
  }
  if (failure) throw failure
  return { session, error, blocked, text, agentId, pending: pending.read(), address }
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
  const answerId = flags.reply
  if (answerId !== undefined) {
    if (typeof answerId !== 'string' || !/^[a-f0-9]{24}$/.test(answerId)) throw new Error('Use --reply with the replyId from a pending question.')
    if (clientId || sessionId || tabId !== undefined || flags.agent || flags.group || flags['tab-group']) {
      throw new Error('A reply already has an agent, session and browser. Omit those flags.')
    }
  }
  const zh = detectSystemLocale({ flag: flags.lang }) === 'zh'
  const json = !!flags.json
  const interactive = !json && !!process.stdin.isTTY && !!process.stderr.isTTY
  const access = { permissionMode: mode, allowLocalTools: mode !== 'browser-only', requestReply: true } as const
  let request: AgentChatRequest = {
    ...access, prompt,
    ...(answerId ? { replyId: answerId } : {
      clientId, sessionId, tabGroup,
      agentId: typeof flags.agent === 'string' ? flags.agent : undefined,
      activeTab: tabId !== undefined ? { tabId } : undefined,
    }),
  }
  for (;;) {
    const { session, error, blocked, text, agentId, pending, address } = await askOnce(client, request, zh, json, interactive)
    if (blocked || error) process.exitCode = 1
    if (!pending || blocked || error) {
      if (json) console.log(JSON.stringify({
        status: blocked ? 'rejected' : error ? 'failed' : 'completed',
        reason: blocked, ...(blocked === 'permission_required' && { next: 'interactive' }),
        text, sessionId: session, error,
      }))
      return
    }
    if (interactive && address) {
      const answer = await promptQuestions(pending, zh, address.expiresAt)
      if (answer) {
        request = { ...access, replyId: address.replyId, prompt: answer }
        continue
      }
    }
    process.exitCode = 2
    const active = address && Date.now() < address.expiresAt ? address : undefined
    if (json) {
      console.log(JSON.stringify({
        status: 'needs_input', next: active ? 'reply' : 'new_prompt',
        sessionId: session, agentId, permissionMode: mode, ...active,
        questions: pending.questions.map(q => ({ ...q, options: q.options.map(({ rawLabel: _, ...opt }) => opt) })),
        text: stripRedundantQuestionFallback(text, pending),
      }))
    } else {
      if (!interactive || !address) console.log(questionText(pending, zh).join('\n\n'))
      if (active) {
        const permission = mode === 'browser-only' ? '' : ' --permission-mode ' + mode
        console.error((zh ? '稍后回答' : 'Reply later') +
          '   browserpilot ask --reply ' + active.replyId + permission + (zh ? ' "你的回答"' : ' "your answer"'))
      } else console.error(zh ? '无法继续原会话。请在新指令中补充上下文和回答。'
        : 'Cannot resume the original session. Include the context and your answer in a new prompt.')
    }
    return
  }
}
