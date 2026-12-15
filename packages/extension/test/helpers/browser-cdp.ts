import { once } from 'node:events'
import { WebSocket } from 'ws'

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export async function poll<T>(read: () => Promise<T | undefined>, description: string, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs
  do {
    const value = await read()
    if (value !== undefined) return value
    await delay(100)
  } while (Date.now() < deadline)
  throw new Error(`Timed out waiting for ${description}`)
}

interface CdpEvent {
  method: string
  params: Record<string, unknown>
  sessionId?: string
}

export interface TargetInfo { targetId: string; type: string; url: string }

export class BrowserCDP {
  readonly events: CdpEvent[] = []
  private nextId = 1
  private pending = new Map<number, {
    resolve: (result: unknown) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
  }>()

  private constructor(private socket: WebSocket) {
    socket.on('message', (raw) => {
      const message = JSON.parse(String(raw))
      if (message.id) {
        const pending = this.pending.get(message.id)
        if (!pending) return
        this.pending.delete(message.id)
        clearTimeout(pending.timer)
        if (message.error) pending.reject(new Error(message.error.message))
        else pending.resolve(message.result)
      } else this.events.push(message as CdpEvent)
    })
  }

  static async connect(port: number): Promise<BrowserCDP> {
    const endpoint = await poll(async () => {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/json/version`)
        return (await response.json() as { webSocketDebuggerUrl: string }).webSocketDebuggerUrl
      } catch { return undefined }
    }, 'isolated Chrome CDP endpoint')
    const socket = new WebSocket(endpoint)
    await once(socket, 'open')
    return new BrowserCDP(socket)
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`CDP timeout: ${method}`))
      }, 10_000)
      this.pending.set(id, { resolve: resolve as (result: unknown) => void, reject, timer })
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
    })
  }

  async targets(): Promise<TargetInfo[]> {
    return (await this.send<{ targetInfos: TargetInfo[] }>('Target.getTargets')).targetInfos
  }

  close(): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error('Test CDP connection closed'))
    }
    this.pending.clear()
    this.socket.terminate()
  }
}
