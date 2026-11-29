import { once } from 'node:events'
import { WebSocket } from 'ws'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SessionInfo } from '@browserpilot/protocol'
import { DaemonClient } from '../src/client.js'
import { BrowserPilotDaemon } from '../src/daemon.js'
import { parseFlags } from '../src/cli/args.js'
import { runSessionCommand } from '../src/cli/daemon-browser.js'

describe('CLI session target routing over the daemon protocol', () => {
  let daemon: BrowserPilotDaemon
  let client: DaemonClient
  let sockets: WebSocket[]
  let clientA: string
  let clientB: string
  const browserA = 'Fixture Browser A'
  const browserB = 'Fixture Browser B'
  const profileA = 'Work A'
  // Reserved URL characters exercise GET /api/sessions query encoding.
  const profileB = 'Work B & QA/?#'

  async function connectBrowser(browser: string, profileLabel: string): Promise<string> {
    const { host, port, token } = client.config
    const socket = new WebSocket(`ws://${host}:${port}/extension?token=${encodeURIComponent(token)}`)
    sockets.push(socket)
    const ready = new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Browser fixture handshake timed out')), 2000)
      socket.on('error', (error) => { clearTimeout(timeout); reject(error) })
      socket.on('message', (raw) => {
        const message = JSON.parse(raw.toString())
        if (message.event === 'bridge.ready') {
          clearTimeout(timeout)
          resolve(message.params.clientId)
        }
      })
    })
    await once(socket, 'open')
    socket.send(JSON.stringify({ type: 'hello', browser, profileLabel }))
    return await ready
  }

  // Verify server responses independently of the client methods being changed.
  async function readSessions(clientId: string): Promise<SessionInfo[]> {
    const { host, port, token } = client.config
    const response = await fetch(`http://${host}:${port}/api/sessions?${new URLSearchParams({ clientId })}`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    expect(response.status).toBe(200)
    return (await response.json() as { sessions: SessionInfo[] }).sessions
  }

  async function run(argv: string[]): Promise<string> {
    const output = vi.spyOn(console, 'log').mockImplementation(() => {})
    output.mockClear()
    const { positional, flags } = parseFlags(argv)
    await runSessionCommand(client, positional, flags)
    return output.mock.calls.map((args) => args.join(' ')).join('\n')
  }

  beforeEach(async () => {
    sockets = []
    daemon = new BrowserPilotDaemon()
    client = new DaemonClient(await daemon.start({
      host: '127.0.0.1', port: 0, token: 'session-target-routing-test', persistRuntime: false,
    }))
    clientA = await connectBrowser(browserA, profileA)
    clientB = await connectBrowser(browserB, profileB)
    await client.selectClient(clientA)
    for (const [id, label] of [[clientA, 'A'], [clientB, 'B']]) {
      const manager = daemon.getManager(id)
      manager.createSession({ id: 'shared', tabGroup: `Original ${label}`, tabGroupColor: 'blue' })
      manager.getOrCreateSession('shared').state[`state${label}`] = label
      manager.createSession({ id: `only-${label}`, tabGroup: `Only ${label}` })
    }
  })

  afterEach(async () => {
    for (const socket of sockets) socket.terminate()
    await daemon?.stop()
    vi.restoreAllMocks()
  })

  it.each(['client', 'browser', 'profile'])('routes all five session operations using --%s while A stays active', async (selector) => {
    const selected = selector === 'client' ? clientB : selector === 'browser' ? browserB : profileB
    const target = [`--${selector}`, selected]
    const originalA = await readSessions(clientA)
    const checkA = async () => {
      expect(await readSessions(clientA)).toEqual(originalA)
      expect((await client.health()).primaryClientId).toBe(clientA)
    }

    const listed = await run(['session', 'list', ...target])
    expect(listed).toContain('only-B')
    expect(listed).toContain('stateB')
    expect(listed).not.toContain('only-A')
    expect(listed).not.toContain('stateA')
    await checkA()

    expect(await run(['session', 'new', '--id', 'shared', '--tab-group', 'Created B', ...target])).toBe('shared')
    expect((await readSessions(clientB)).find((session) => session.id === 'shared')).toMatchObject({
      tabGroup: 'Created B', stateKeys: [],
    })
    await checkA()

    daemon.getManager(clientB).getOrCreateSession('shared').state.beforeReset = true
    expect(await run(['session', 'reset', 'shared', ...target])).toBe('Reset session shared')
    expect((await readSessions(clientB)).find((session) => session.id === 'shared')).toMatchObject({
      tabGroup: 'Created B', stateKeys: [],
    })
    await checkA()

    expect(await run(['session', 'update', 'shared', '--tab-group', 'Updated B', '--tab-group-color', 'red', ...target]))
      .toBe('Updated session shared: group=Updated B (red)')
    expect((await readSessions(clientB)).find((session) => session.id === 'shared')).toMatchObject({
      tabGroup: 'Updated B', tabGroupColor: 'red',
    })
    await checkA()

    expect(await run(['session', 'close', 'shared', ...target])).toBe('Closed session shared')
    expect((await readSessions(clientB)).map((session) => session.id)).toEqual(['only-B'])
    await checkA()
  })

  it.each(['client', 'browser'])('retains --%s precedence over lower-priority selectors', async (selector) => {
    const originalA = await readSessions(clientA)
    const target = selector === 'client'
      ? ['--client', clientB, '--browser', browserA, '--profile', profileA]
      : ['--browser', browserB, '--profile', profileA]
    await run(['session', 'update', 'shared', '--tab-group', 'Selected B', ...target])
    expect((await readSessions(clientB)).find((session) => session.id === 'shared')?.tabGroup).toBe('Selected B')
    expect(await readSessions(clientA)).toEqual(originalA)
  })

  it('keeps the existing helper signatures and CLI default on the active browser', async () => {
    const originalB = await readSessions(clientB)
    expect(await run(['session'])).toContain('only-A')
    expect((await client.listSessions()).map((session) => session.id)).toContain('only-A')
    expect(await client.createSession({ id: 'legacy', tabGroup: 'Legacy' })).toMatchObject({ id: 'legacy', tabGroup: 'Legacy' })
    daemon.getManager(clientA).getOrCreateSession('legacy').state.legacy = true
    expect(await client.resetSession('legacy')).toMatchObject({ id: 'legacy', stateKeys: [] })
    expect(await client.updateSession('legacy', { tabGroup: 'Updated legacy' })).toMatchObject({ tabGroup: 'Updated legacy' })
    expect(await client.closeSession('legacy')).toBe(true)
    expect(await readSessions(clientB)).toEqual(originalB)
  })
})
