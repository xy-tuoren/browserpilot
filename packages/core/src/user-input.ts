import type { TabCDPSession } from './cdp-client.js'

// CLI, full MCP and browser-only clients can own different sessions on the same
// transport. A human decision belongs to one browser and tab, across all of them.
const waiting = new WeakMap<TabCDPSession['transport'], Set<number>>()

export class PendingUserInputError extends Error {
  constructor() {
    super('This tab is waiting for the user. Do not interact with it until the user is finished.')
  }
}

export function isUserInputPending(transport: TabCDPSession['transport'], tabId: number): boolean {
  return waiting.get(transport)?.has(tabId) ?? false
}

export function assertNoPendingUserInput(transport: TabCDPSession['transport'], tabId: number): void {
  if (isUserInputPending(transport, tabId)) throw new PendingUserInputError()
}

// Keep the interval between press and release intact, even across two
// BrowserPilot sessions. No raw key text is included in error messages.
type Gesture = { held: Map<string, symbol>; sending: number }
const strokes = new WeakMap<TabCDPSession['transport'], Map<number, Map<TabCDPSession, Gesture>>>()

export class InputInProgressError extends Error {
  constructor() {
    super('Input in progress on this tab. Finish the current key, mouse or touch gesture before asking the user.')
  }
}

export function assertCanPrompt(session: TabCDPSession, keyRelease = false) {
  assertNoPendingUserInput(session.transport, session.tabId)
  const owners = strokes.get(session.transport)?.get(session.tabId)
  if (!owners?.size) return
  // Strict mode can require a second explicit approval for key-up. Only the
  // session holding those keys can request it, after the down events settled.
  const own = owners.get(session)
  if (keyRelease && owners.size === 1 && own && !own.sending &&
      [...own.held.keys()].every(key => key.startsWith('key:'))) return
  throw new InputInProgressError()
}

export function forgetGestures(session: TabCDPSession) {
  const tabs = strokes.get(session.transport)
  const owners = tabs?.get(session.tabId)
  if (!owners) return
  owners.delete(session)
  if (!owners.size) tabs?.delete(session.tabId)
}

export function beginGesture(session: TabCDPSession, method: string, params?: Record<string, unknown>) {
  const type = params?.type
  const down = type === 'mousePressed' || type === 'keyDown' || type === 'rawKeyDown' || type === 'touchStart'
  if (!down && type !== 'mouseReleased' && type !== 'keyUp' && type !== 'touchEnd' && type !== 'touchCancel') return
  const key = method === 'Input.dispatchKeyEvent' ? 'key:' + (params?.code ?? params?.windowsVirtualKeyCode ?? params?.key)
    : method === 'Input.dispatchMouseEvent' ? 'button:' + params?.button : 'touch'
  const { transport, tabId } = session
  const tabs = strokes.get(transport) ?? new Map<number, Map<TabCDPSession, Gesture>>()
  const owners = tabs.get(tabId) ?? new Map<TabCDPSession, Gesture>()
  const state = owners.get(session) ?? { held: new Map<string, symbol>(), sending: 0 }
  strokes.set(transport, tabs)
  tabs.set(tabId, owners)
  owners.set(session, state)
  // A click can send both events before either acknowledgement arrives.
  const token = Symbol()
  if (down && !state.held.has(key)) state.held.set(key, token)
  if (!down) state.held.delete(key)
  state.sending++
  return (failed: boolean) => {
    state.sending--
    if (failed && state.held.get(key) === token) state.held.delete(key)
    if (!state.sending && !state.held.size && owners.get(session) === state) forgetGestures(session)
  }
}

export const inputSessionClosed = new Error('The page is no longer connected.')

export async function withUserInput<T>(
  session: TabCDPSession, signal: AbortSignal | undefined, show: (abort: AbortSignal) => Promise<T>, keyRelease = false,
): Promise<T> {
  const { transport, tabId } = session
  assertCanPrompt(session, keyRelease)
  const controller = new AbortController()
  const abort = AbortSignal.any([controller.signal, session.takeoverSignal, ...(signal ? [signal] : [])])
  abort.throwIfAborted()
  const tabs = waiting.get(transport) ?? new Set<number>()
  waiting.set(transport, tabs)
  tabs.add(tabId)
  const lost = () => controller.abort(inputSessionClosed)
  const offDetach = transport.onTabDetached?.(id => { if (id === tabId) lost() })
  const offEnd = session.on('browserpilot.sessionDisposed', lost)
  try {
    return await show(abort)
  } finally {
    offEnd()
    offDetach?.()
    tabs.delete(tabId)
  }
}
