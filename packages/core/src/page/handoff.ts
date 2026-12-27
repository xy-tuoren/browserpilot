import type { TabCDPSession } from '../cdp-client.js'
import { inputSessionClosed, withUserInput } from '../user-input.js'
import { cardExpression, type CardOptions } from './decision-card.js'
import type { HumanHandoffResult } from './types.js'

export interface HandoffDeps {
  session: TabCDPSession
  evaluate: <T = unknown>(expression: string) => Promise<T>
  getUrlAndTitle: () => Promise<{ url: string; title: string }>
}

async function cardPreferences(deps: HandoffDeps, language?: 'zh' | 'en') {
  const config = await deps.session.transport.getExtensionConfig?.().catch(() => null)
  return { en: (language ?? config?.language) === 'en', theme: config?.theme === 'system' ? undefined : config?.theme }
}

const approvalActions: Record<string, [string, string]> = {
  click: ['点击', 'Click'], fill: ['填写', 'Fill'], submit: ['提交', 'Submit'],
  key_down: ['按下按键', 'Hold key'], key_up: ['松开按键', 'Release key'],
  type: ['输入文字', 'Type text'], press_key: ['按键', 'Press key'], check: ['更改勾选状态', 'Change checkbox'],
  select_option: ['选择选项', 'Select option'], upload_file: ['上传文件', 'Upload files'],
  drag: ['拖拽', 'Drag'], tap: ['点按', 'Tap'], swipe: ['滑动', 'Swipe'],
  evaluate: ['执行脚本', 'Run script'], cdp: ['执行 CDP 命令', 'Run CDP command'],
  cookies: ['访问 Cookie', 'Access cookies'], storage: ['访问网页存储', 'Access web storage'],
}

function approvalReason(reason: string, en: boolean): string {
  if (reason.startsWith('One-time confirmation required')) {
    return en ? 'This action needs approval every time, even on trusted sites.'
      : '此操作每次都需要单独确认，已信任的网站也不例外。'
  }
  if (en) return reason
  const keyword = /^Matched high-risk action keyword "(.+)"$/.exec(reason)
  if (keyword) return `匹配高风险操作关键词「${keyword[1]}」`
  const sensitive = /^Sensitive domain "(.+)" requires confirmation before (.+)$/.exec(reason)
  if (sensitive) return `在敏感站点 ${sensitive[1]} 执行此操作前需要确认`
  if (/^Strict approval mode requires confirmation for ".+"$/.test(reason)) return '已启用严格模式，执行此操作前需要确认'
  return reason
}

export type HumanHandoffOptions = {
  timeoutMs?: number
  language?: 'zh' | 'en'
  choices?: readonly string[]
  signal?: AbortSignal
}

/** Prevent ambiguous, invisible or multiline choices. Never use a label as a command. */
export function validHandoffChoices(input: unknown): input is string[] {
  if (!Array.isArray(input) || input.length < 2 || input.length > 6) return false
  const labels = new Set<string>()
  for (const label of input) {
    if (typeof label !== 'string' || label.length > 80 ||
        /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(label)) return false
    const key = label.normalize('NFKC').trim().replace(/\s+/g, ' ')
    if (!key || labels.has(key)) return false
    labels.add(key)
  }
  return true
}

/** Pause automation while the user completes a task in the page. */
export function requestHumanHandoff(
  deps: HandoffDeps,
  message: string,
  options: HumanHandoffOptions = {},
): Promise<HumanHandoffResult> {
  const choices = options.choices
  if (choices !== undefined && (!validHandoffChoices(choices) || !message.trim())) {
    return Promise.reject(new Error('Provide a question and 2 to 6 distinct labels with up to 80 characters each.'))
  }
  const request = { ...options, choices: choices?.map(label => label.trim()) }
  return withUserInput(deps.session, options.signal, signal => displayHandoff(deps, message, request, signal))
}

type Decision = 'allow' | 'deny' | 'trust' | 'resume' | 'cancel' | 'timeout' | 'changed' | { choiceIndex: number }

/** Bind only inside an isolated top-frame world. A callback from another tab,
 * document, nested frame, earlier request or the site's own scripts cannot answer. */
async function waitForDecision(
  session: TabCDPSession, signal: AbortSignal, card: Omit<CardOptions, 'token'>,
): Promise<Decision> {
  const { tabId, transport } = session
  const { expiresAt, approval, choices } = card
  const binding = '__browserpilotUserDecision'
  const world = 'browserpilot-user-input'
  const token = crypto.randomUUID()
  const host = approval ? '__browserpilot_approval_host' : '__browserpilot_handoff_host'
  let contextId: number | undefined
  let documentEpoch = 0
  let settled = false
  let decide!: (value: Decision) => void
  const decision = new Promise<Decision>(resolve => {
    decide = value => {
      if (settled) return
      settled = true
      resolve(Date.now() >= expiresAt ? 'timeout' : value)
    }
  })
  const abort = () => decide('cancel')
  signal.throwIfAborted()
  if (Date.now() >= expiresAt) return 'timeout'
  const offBinding = session.on('Runtime.bindingCalled', (params, child) => {
    if (child || !contextId || params.executionContextId !== contextId || params.name !== binding) return
    if (typeof params.payload !== 'string' || !params.payload.startsWith(token + ':')) return
    const value = params.payload.slice(token.length + 1)
    if (approval) {
      if (value === 'allow' || value === 'deny' || (value === 'trust' && approval.allowTrust)) decide(value)
    } else if (value === 'cancel') decide('cancel')
    else if (choices) {
      if (/^choice:[0-5]$/.test(value)) {
        const choiceIndex = Number(value.slice(7))
        if (choiceIndex < choices.length) decide({ choiceIndex })
      }
    } else if (value === 'resume') decide('resume')
  })
  const offNavigation = session.on('Page.frameNavigated', (params, child) => {
    if (child || (params.frame as { parentId?: string })?.parentId) return
    contextId = undefined
    documentEpoch++
    if (approval || choices) decide('changed')
  })
  const inject = async () => {
    const epoch = documentEpoch
    if (settled || signal.aborted) return
    try {
      const { frameTree } = await session.send<{ frameTree: { frame: { id: string } } }>('Page.getFrameTree')
      const created = await session.send<{ executionContextId: number }>('Page.createIsolatedWorld', {
        frameId: frameTree.frame.id, worldName: world,
      })
      if (settled || signal.aborted || epoch !== documentEpoch || created.executionContextId === contextId) return
      contextId = created.executionContextId
      const response = await session.send<{ exceptionDetails?: unknown }>('Runtime.evaluate', {
        contextId, expression: cardExpression({ ...card, token }), returnByValue: true,
      })
      if (response.exceptionDetails) throw new Error('Unable to show the BrowserPilot card.')
    } catch (error) {
      if (epoch === documentEpoch && !settled) throw error
    }
  }
  signal.addEventListener('abort', abort, { once: true })
  let offLoad: (() => void) | undefined
  const timer = setTimeout(() => decide('timeout'), Math.max(0, expiresAt - Date.now()))
  try {
    await session.ensureBaseDomains()
    await session.send('Runtime.addBinding', { name: binding, executionContextName: world })
    await transport.setControlBanner?.(tabId, { active: true, status: 'Waiting for you...', mode: 'handoff' }).catch(() => {})
    if (!approval && !choices) offLoad = session.on('Page.loadEventFired', (_, child) => {
      if (!child) void inject().catch(abort)
    })
    await inject()
    return await decision
  } finally {
    settled = true
    clearTimeout(timer)
    offBinding()
    offNavigation()
    offLoad?.()
    signal.removeEventListener('abort', abort)
    // A cleanup command after detach could implicitly reattach a tab that the
    // user just took over. The extension removes the card locally in that case.
    if (!session.takeoverSignal.aborted && signal.reason !== inputSessionClosed) {
      if (contextId) await session.send('Runtime.evaluate', {
        contextId, expression: `document.getElementById('${host}')?.remove()`,
      }).catch(() => {})
      await session.send('Runtime.removeBinding', { name: binding }).catch(() => {})
      await transport.setControlBanner?.(tabId, { active: true, status: 'Active', mode: 'working' }).catch(() => {})
    }
  }
}

async function displayHandoff(
  deps: HandoffDeps, message: string, options: HumanHandoffOptions, signal: AbortSignal,
): Promise<HumanHandoffResult> {
  const start = Date.now()
  const expiresAt = start + (options.timeoutMs ?? 300_000)
  const preferences = await cardPreferences(deps, options.language)
  const outcome = await waitForDecision(deps.session, signal, { ...preferences, message, expiresAt, choices: options.choices })
  const answered = outcome === 'resume' || typeof outcome === 'object'
  const meta = answered && !signal.aborted ? await deps.getUrlAndTitle().catch(() => undefined) : undefined
  const resumed = answered && !signal.aborted
  return {
    ...(resumed && typeof outcome === 'object' && { choiceIndex: outcome.choiceIndex }),
    ...(outcome === 'changed' && { pageChanged: true }),
    resumed, cancelled: !resumed && outcome !== 'timeout', timedOut: outcome === 'timeout',
    elapsedMs: Date.now() - start, url: meta?.url ?? '', title: meta?.title ?? '',
  }
}

export interface ActionApprovalResult {
  approved: boolean
  pageChanged?: boolean
  /** True when the user clicked "Trust This Site" / "信任本站" */
  trustSite?: boolean
  hostname?: string
  cancelled: boolean
  timedOut: boolean
  elapsedMs: number
}

export interface ActionApprovalOptions {
  signal?: AbortSignal
  action: string
  detail: string
  targetLabel?: string
  target?: NonNullable<CardOptions['approval']>['target']
  reason?: string
  allowSiteTrust?: boolean
  timeoutMs?: number
  language?: 'zh' | 'en'
}

export function requestActionApproval(deps: HandoffDeps, options: ActionApprovalOptions): Promise<ActionApprovalResult> {
  return withUserInput(deps.session, options.signal, async signal => {
    const start = Date.now()
    const expiresAt = start + (options.timeoutMs ?? 45_000)
    const [preferences, meta] = await Promise.all([
      cardPreferences(deps, options.language),
      deps.getUrlAndTitle().catch(() => ({ url: '', title: '' })),
    ])
    let hostname = ''
    try { hostname = new URL(meta.url).hostname.toLowerCase() } catch {}
    const outcome = await waitForDecision(deps.session, signal, {
      ...preferences, expiresAt, message: options.detail,
      approval: {
        hostname, allowTrust: options.allowSiteTrust !== false,
        target: options.target,
        targetLabel: options.targetLabel?.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim().slice(0, 120),
        action: Object.hasOwn(approvalActions, options.action)
          ? approvalActions[options.action][preferences.en ? 1 : 0]
          : options.action,
        reason: options.reason && approvalReason(options.reason, preferences.en),
      },
    })
    const approved = !signal.aborted && (outcome === 'allow' || outcome === 'trust')
    return {
      approved, trustSite: approved && outcome === 'trust',
      ...(outcome === 'changed' && { pageChanged: true }),
      ...(hostname ? { hostname } : {}),
      cancelled: !approved && outcome !== 'timeout',
      timedOut: outcome === 'timeout', elapsedMs: Date.now() - start,
    }
  }, options.action === 'key_up')
}
