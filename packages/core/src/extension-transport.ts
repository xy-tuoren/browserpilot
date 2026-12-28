import { EventEmitter } from 'node:events'
import {
  DEFAULT_CDP_TIMEOUT_MS,
  isBlockedProfileWideCommand,
  updateAttachedTargets,
  type AttachedTargetInfo,
  type BoundingBox,
  type BridgeEvent,
  type BridgeMessage,
  type BridgeRequest,
  type BridgeResponse,
  type DownloadEntry,
  type ExtensionConfig,
  type PageActivity,
  type TabGroupColor,
  type TabInfo,
} from '@browserpilot/protocol'
import type { AttachTabOptions, CDPEventPacket, CDPSendOptions, CDPTransport, CreateTabOptions, CreateTabResult } from './transport.js'

export interface ExtensionChannel {
  send(message: BridgeMessage): void
  onMessage(handler: (message: BridgeMessage) => void): () => void
  onClose(handler: () => void): () => void
  close(): void
}

interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
  method: string
}

/**
 * CDPTransport implementation communicating with the BrowserPilot Chrome MV3 Extension
 * over either Chrome Native Messaging or Authenticated Local WebSocket.
 */
export class ExtensionBridgeTransport implements CDPTransport {
  readonly mode = 'extension' as const
  private channel: ExtensionChannel
  private nextId = 1
  private pending = new Map<string, PendingRpc>()
  private events = new EventEmitter()
  private cachedConfig: ExtensionConfig | null = null
  private attachedTargets = new Map<number, Map<string, AttachedTargetInfo>>()
  private unsubMsg: () => void
  private unsubClose: () => void

  constructor(channel: ExtensionChannel) {
    this.channel = channel
    this.events.setMaxListeners(100)

    this.unsubMsg = channel.onMessage((msg) => this.handleMessage(msg))
    this.unsubClose = channel.onClose(() => {
      this.cachedConfig = null
      this.attachedTargets.clear()
      for (const [, p] of this.pending) {
        clearTimeout(p.timer)
        p.reject(new Error(`Extension bridge closed while awaiting ${p.method}`))
      }
      this.pending.clear()
      this.events.emit('closed')
    })
  }

  private handleMessage(msg: BridgeMessage): void {
    if (msg.type === 'ping') {
      this.channel.send({ type: 'pong', ts: msg.ts })
      return
    }
    if (msg.type === 'response') {
      const res = msg as BridgeResponse
      const p = this.pending.get(res.id)
      if (!p) return
      this.pending.delete(res.id)
      clearTimeout(p.timer)
      if (res.ok) {
        if (p.method === 'tabs.attach' && res.result && typeof res.result === 'object') {
          const result = res.result as { tabId?: number; childTargets?: AttachedTargetInfo[] }
          if (typeof result.tabId === 'number' && Array.isArray(result.childTargets)) {
            const targets = new Map<string, AttachedTargetInfo>()
            for (const target of result.childTargets) {
              updateAttachedTargets(targets, 'Target.attachedToTarget', target as unknown as Record<string, unknown>, target.parentSessionId)
            }
            this.attachedTargets.set(result.tabId, targets)
          }
        }
        if (p.method === 'extension.setConfig' && res.result && typeof res.result === 'object') {
          this.cachedConfig = res.result as ExtensionConfig
        } else if (p.method === 'extension.getConfig' && res.result && typeof res.result === 'object') {
          const cfg = (res.result as { config?: ExtensionConfig }).config
          if (cfg) this.cachedConfig = cfg
        }
        p.resolve(res.result)
      } else {
        p.reject(new Error(res.error?.message || `Extension RPC ${p.method} failed`))
      }
      return
    }
    if (msg.type === 'event') {
      const ev = msg as BridgeEvent
      const params = ev.params ?? {}
      if (ev.event === 'cdp.event') {
        const packet: CDPEventPacket = {
          tabId: Number(params.tabId),
          method: String(params.method),
          params: (params.params as Record<string, unknown>) ?? {},
          sessionId: params.sessionId as string | undefined,
        }
        if (packet.method.startsWith('Target.')) {
          let targets = this.attachedTargets.get(packet.tabId)
          if (!targets) {
            targets = new Map()
            this.attachedTargets.set(packet.tabId, targets)
          }
          updateAttachedTargets(targets, packet.method, packet.params, packet.sessionId)
        }
        this.events.emit('cdp-event', packet)
      } else if (ev.event === 'tab.detached') {
        this.attachedTargets.delete(Number(params.tabId))
        this.events.emit('tab-detached', Number(params.tabId), String(params.reason ?? 'detached'))
      } else if (ev.event === 'tab.removed') {
        this.attachedTargets.delete(Number(params.tabId))
        this.events.emit('tab-detached', Number(params.tabId), 'tab_removed')
      } else if (ev.event === 'tab.created') {
        this.events.emit('tab-created', {
          tabId: Number(params.tabId),
          ...(typeof params.openerTabId === 'number' ? { openerTabId: params.openerTabId } : {}),
          url: String(params.url ?? ''),
          title: String(params.title ?? ''),
        })
      } else if (ev.event === 'popup.opened') {
        this.events.emit('popup-opened', {
          openerTabId: Number(params.openerTabId),
          tabId: Number(params.tabId),
          url: String(params.url ?? ''),
        })
      } else if (ev.event === 'config.updated') {
        if (params.config && typeof params.config === 'object') {
          this.cachedConfig = params.config as ExtensionConfig
        } else if (this.cachedConfig) {
          this.cachedConfig = {
            ...this.cachedConfig,
            ...(params.approvalMode === 'off' || params.approvalMode === 'high-risk' || params.approvalMode === 'strict'
              ? { approvalMode: params.approvalMode }
              : {}),
            ...(typeof params.paused === 'boolean' ? { paused: params.paused } : {}),
            ...(typeof params.profileLabel === 'string' ? { profileLabel: params.profileLabel } : {}),
          }
        }
      } else if (ev.event === 'download.updated' && params.download) {
        this.events.emit('download-event', params.download as DownloadEntry)
      }
      this.events.emit('extension-event', ev)
    }
  }

  async rpc<T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs = DEFAULT_CDP_TIMEOUT_MS): Promise<T> {
    const id = `rpc_${this.nextId++}`
    const req: BridgeRequest = { type: 'request', id, method, params }

    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`Extension RPC "${method}" timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
        method,
      })
      try {
        this.channel.send(req)
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  async send<T = Record<string, unknown>>(
    tabId: number,
    method: string,
    params?: Record<string, unknown>,
    options?: CDPSendOptions,
  ): Promise<T> {
    if (!options?.allowUnsafeBrowserWide && isBlockedProfileWideCommand(method)) {
      throw new Error(
        `Blocked destructive profile-wide CDP command "${method}". Use page-scoped cookie deletion instead.`,
      )
    }
    return await this.rpc<T>(
      'cdp.send',
      {
        tabId,
        method,
        params,
        ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
        ...(options?.allowUnsafeBrowserWide ? { allowUnsafeBrowserWide: true } : {}),
      },
      options?.timeoutMs ?? DEFAULT_CDP_TIMEOUT_MS,
    )
  }

  onEvent(listener: (event: CDPEventPacket) => void): () => void {
    this.events.on('cdp-event', listener)
    return () => this.events.off('cdp-event', listener)
  }

  getAttachedTargetEvents(tabId: number): CDPEventPacket[] {
    return [...(this.attachedTargets.get(tabId)?.values() ?? [])].map((target) => ({
      tabId,
      method: 'Target.attachedToTarget',
      params: {
        sessionId: target.sessionId,
        targetInfo: { ...target.targetInfo },
        ...(target.waitingForDebugger !== undefined ? { waitingForDebugger: target.waitingForDebugger } : {}),
      },
      ...(target.parentSessionId ? { sessionId: target.parentSessionId } : {}),
    }))
  }

  onTabDetached(listener: (tabId: number, reason: string) => void): () => void {
    this.events.on('tab-detached', listener)
    return () => this.events.off('tab-detached', listener)
  }

  onTabCreated(
    listener: (info: { tabId: number; openerTabId?: number; url: string; title: string }) => void,
  ): () => void {
    this.events.on('tab-created', listener)
    return () => this.events.off('tab-created', listener)
  }

  onPopupOpened(listener: (info: { openerTabId: number; tabId: number; url: string }) => void): () => void {
    this.events.on('popup-opened', listener)
    return () => this.events.off('popup-opened', listener)
  }

  async getExtensionConfig(): Promise<ExtensionConfig | null> {
    if (this.cachedConfig) return this.cachedConfig
    try {
      const res = await this.rpc<{ config?: ExtensionConfig }>('extension.getConfig')
      if (res?.config) {
        this.cachedConfig = res.config
        return res.config
      }
    } catch {
      const st = await this.rpc<{ config?: ExtensionConfig }>('extension.getState').catch(() => null)
      if (st?.config) {
        this.cachedConfig = st.config
        return st.config
      }
    }
    return null
  }

  onDownloadEvent(listener: (entry: DownloadEntry) => void): () => void {
    this.events.on('download-event', listener)
    return () => this.events.off('download-event', listener)
  }

  async listDownloads(): Promise<DownloadEntry[]> {
    const res = await this.rpc<{ downloads: DownloadEntry[] }>('downloads.list')
    return res.downloads ?? []
  }

  onClose(listener: () => void): () => void {
    this.events.on('closed', listener)
    return () => this.events.off('closed', listener)
  }

  async listTabs(): Promise<TabInfo[]> {
    const res = await this.rpc<{ tabs: TabInfo[] }>('tabs.list')
    return res.tabs ?? []
  }

  async createTab(options?: CreateTabOptions): Promise<CreateTabResult> {
    return await this.rpc<CreateTabResult>('tabs.create', options as Record<string, unknown>)
  }

  async closeTab(tabId: number): Promise<void> {
    await this.rpc('tabs.close', { tabId })
    this.attachedTargets.delete(tabId)
  }

  async activateTab(tabId: number): Promise<void> {
    await this.rpc('tabs.activate', { tabId })
  }

  async attachTab(tabId: number, options?: AttachTabOptions): Promise<TabInfo> {
    return await this.rpc<TabInfo>('tabs.attach', { tabId, ...options })
  }

  async detachTab(tabId: number): Promise<void> {
    await this.rpc('tabs.detach', { tabId })
    this.attachedTargets.delete(tabId)
  }

  async groupTabs(options: {
    tabIds: number[]
    title?: string
    color?: TabGroupColor
    collapsed?: boolean
  }): Promise<{ groupId: number; title?: string; color?: TabGroupColor; tabIds: number[] }> {
    return await this.rpc('tabs.group', options as Record<string, unknown>)
  }

  async ungroupTabs(tabIds: number[]): Promise<{ ungrouped: number[] }> {
    return await this.rpc('tabs.ungroup', { tabIds })
  }

  async organizeTabs(options?: {
    tabIds?: number[]
    strategy?: 'domain' | 'topic'
    minGroupSize?: number
    collapseOthers?: boolean
  }): Promise<{
    groups: Array<{ groupId: number; title: string; color: TabGroupColor; tabIds: number[] }>
    ungroupedCount: number
  }> {
    return await this.rpc('tabs.organize', (options ?? {}) as Record<string, unknown>)
  }

  async highlightElement(tabId: number, box: BoundingBox, label?: string): Promise<void> {
    await this.rpc('extension.highlight', { tabId, box, label }).catch(() => {})
  }

  async showActivity(tabId: number, activity: PageActivity): Promise<void> {
    // Older extensions still render the target outline using box and label.
    await this.rpc('extension.highlight', { tabId, ...activity, label: activity.action })
  }

  async moveGhostCursor(tabId: number, x: number, y: number, clicking?: boolean): Promise<void> {
    await this.rpc('extension.ghostCursor', { tabId, x, y, clicking }).catch(() => {})
  }

  async setOverlayVisible(tabId: number, visible: boolean): Promise<void> {
    await this.rpc('extension.setOverlayVisible', { tabId, visible }).catch(() => {})
  }

  async setControlBanner(
    tabId: number,
    banner: { active: boolean; status?: string; paused?: boolean; mode?: 'working' | 'handoff' },
  ): Promise<void> {
    await this.rpc('extension.setControlBanner', { tabId, ...banner }).catch(() => {})
  }

  async getPinnedElement(tabId: number): Promise<{ globalVar?: string; url?: string } | null> {
    return await this.rpc<{ globalVar?: string; url?: string } | null>('extension.getPinnedElement', { tabId })
  }

  async reloadExtension(
    options: { force?: boolean } = {},
  ): Promise<{ reloaded: boolean; reason?: string; attachedTabCount?: number }> {
    return await this.rpc<{ reloaded: boolean; reason?: string; attachedTabCount?: number }>(
      'extension.reload',
      { force: Boolean(options.force) },
      5_000,
    )
  }

  async close(): Promise<void> {
    this.attachedTargets.clear()
    this.unsubMsg()
    this.unsubClose()
    this.channel.close()
    this.events.removeAllListeners()
  }
}
