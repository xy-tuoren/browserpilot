import { describe, expect, it, vi } from 'vitest'
import { updateAttachedTargets, type AttachedTargetInfo, type BridgeMessage, type BridgeRequest } from '@browserpilot/protocol'
import { TabCDPSession } from '../src/cdp-client.js'
import { ExtensionBridgeTransport, type ExtensionChannel } from '../src/extension-transport.js'
import { SessionManager } from '../src/session-manager.js'

const attachment = (sessionId: string, parentSessionId?: string): AttachedTargetInfo => ({
  sessionId,
  ...(parentSessionId ? { parentSessionId } : {}),
  targetInfo: { targetId: `${sessionId}-frame`, type: 'iframe', url: `https://frames.test/${sessionId}` },
})

function harness(options: { earlyCreate?: boolean; legacySnapshot?: boolean } = {}) {
  const listeners = new Set<(message: BridgeMessage) => void>()
  const closeListeners = new Set<() => void>()
  const sourceTargets = new Map<string, AttachedTargetInfo>()
  const emit = (message: BridgeMessage) => { for (const listener of listeners) listener(message) }
  const event = (method: string, params: Record<string, unknown>, sessionId?: string) => {
    updateAttachedTargets(sourceTargets, method, params, sessionId)
    emit({ type: 'event', event: 'cdp.event', params: { tabId: 1, method, params, ...(sessionId ? { sessionId } : {}) } })
  }
  const attach = (id: string, parent?: string) => event('Target.attachedToTarget', attachment(id, parent) as unknown as Record<string, unknown>, parent)
  const requests: BridgeRequest[] = []
  const channel: ExtensionChannel = {
    send(message) {
      if (message.type !== 'request') return
      requests.push(message)
      if (message.method === 'tabs.create' && options.earlyCreate) attach('outer')
      let result: unknown = {}
      if (message.method === 'tabs.create' || message.method === 'tabs.attach') {
        result = {
          tabId: 1, url: 'https://main.test/', title: 'Main', attached: true, active: true,
          ...(message.method === 'tabs.attach' && !options.legacySnapshot ? { childTargets: [...sourceTargets.values()] } : {}),
        }
      }
      emit({ type: 'response', id: message.id, ok: true, result })
    },
    onMessage(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    onClose(listener) { closeListeners.add(listener); return () => closeListeners.delete(listener) },
    close() { for (const listener of closeListeners) listener() },
  }
  const transport = new ExtensionBridgeTransport(channel)
  return { sourceTargets, transport, channel, event, attach, emit, requests }
}

describe('extension attachment state hydration', () => {
  it.each(['new', 'cached'])('keeps task ownership when attaching a %s tab with noGroup', async (kind) => {
    const { transport, requests } = harness()
    const manager = new SessionManager(transport)
    const owner = { noGroup: true, sessionId: 'review', groupTask: 'conv_demo_1', groupTaskLabel: '订单核对' }
    const options = { ...owner, tabGroup: 'unused', tabGroupColor: 'red' as const }
    try {
      if (kind === 'new') {
        await manager.openTab(options)
      } else {
        await manager.getOrAttachTab(1)
        await manager.resolveActiveTab({ tabId: 1, ...options })
      }
      const attach = requests.filter(req => req.method === 'tabs.attach').at(-1)
      expect(attach?.params).toMatchObject({ tabId: 1, ...owner })
      expect(attach?.params?.tabGroup).toBeUndefined()
      expect(attach?.params?.tabGroupColor).toBeUndefined()
    } finally {
      manager.dispose()
      await transport.close()
    }
  })

  it('retains child targets announced before tabs.create returns and the tab session exists', async () => {
    const { transport } = harness({ earlyCreate: true, legacySnapshot: true })
    const manager = new SessionManager(transport)
    const tab = await manager.openTab({ url: 'https://main.test/' })
    expect(tab.session.getChildSessions()).toEqual([expect.objectContaining({ sessionId: 'outer', targetId: 'outer-frame' })])
    manager.discardTabState(1)
    await transport.close()
  })

  it('hydrates an already-attached tab from the source snapshot without replaying ordinary event listeners', async () => {
    const { transport, sourceTargets } = harness()
    sourceTargets.set('outer', attachment('outer'))
    sourceTargets.set('nested', attachment('nested', 'outer'))
    const observer = vi.fn()
    transport.onEvent(observer)
    await transport.attachTab(1)
    expect(observer).not.toHaveBeenCalled()
    const session = new TabCDPSession(transport, 1)
    expect(session.getChildSessions()).toEqual([
      expect.objectContaining({ sessionId: 'outer' }),
      expect.objectContaining({ sessionId: 'nested', parentSessionId: 'outer' }),
    ])
    session.dispose()
    await transport.close()
  })

  it('removes a detached target and its descendants before a late session can observe them', async () => {
    const { transport, attach, event } = harness()
    attach('outer')
    attach('nested', 'outer')
    attach('deep', 'nested')
    attach('sibling')
    event('Target.detachedFromTarget', { sessionId: 'outer' })
    const session = new TabCDPSession(transport, 1)
    expect(session.getChildSessions().map((child) => child.sessionId)).toEqual(['sibling'])
    session.dispose()
    await transport.close()
  })

  it('uses current target metadata and returns a detached copy of the attachment snapshot', async () => {
    const { transport, attach, event } = harness()
    attach('outer')
    event('Target.targetInfoChanged', { targetInfo: { targetId: 'outer-frame', url: 'https://frames.test/updated' } })
    const packets = transport.getAttachedTargetEvents(1)
    ;(packets[0].params.targetInfo as Record<string, unknown>).url = 'https://wrong.test/'
    const session = new TabCDPSession(transport, 1)
    expect(session.getChildSessions()[0].url).toBe('https://frames.test/updated')
    session.dispose()
    await transport.close()
  })

  it.each(['tab.detached', 'tab.removed'])('clears cached children on %s', async (eventName) => {
    const { transport, attach, emit } = harness()
    attach('outer')
    emit({ type: 'event', event: eventName, params: { tabId: 1 } })
    expect(transport.getAttachedTargetEvents(1)).toEqual([])
    await transport.close()
  })

  it('reconnects from the current source snapshot without reviving targets detached while offline', async () => {
    const { transport, channel, sourceTargets, attach } = harness()
    attach('outer')
    attach('nested', 'outer')
    channel.close()
    expect(transport.getAttachedTargetEvents(1)).toEqual([])
    await transport.close()
    updateAttachedTargets(sourceTargets, 'Target.detachedFromTarget', { sessionId: 'outer' })
    sourceTargets.set('fresh', attachment('fresh'))
    const reconnected = new ExtensionBridgeTransport(channel)
    await reconnected.attachTab(1)
    const session = new TabCDPSession(reconnected, 1)
    expect(session.getChildSessions().map((child) => child.sessionId)).toEqual(['fresh'])
    session.dispose()
    await reconnected.close()
  })

  it('does not hydrate an attachment that detaches after the attach response but before construction', async () => {
    const { transport, sourceTargets, event } = harness()
    sourceTargets.set('outer', attachment('outer'))
    const pending = transport.attachTab(1)
    event('Target.detachedFromTarget', { sessionId: 'outer' })
    await pending
    const session = new TabCDPSession(transport, 1)
    expect(session.getChildSessions()).toEqual([])
    session.dispose()
    await transport.close()
  })
})
