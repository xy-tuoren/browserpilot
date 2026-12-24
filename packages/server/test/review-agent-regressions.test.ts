import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { build } from 'esbuild'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { SessionManager, type CDPTransport } from '@browserpilot/core'
import type { AgentStreamEvent } from '@browserpilot/protocol'
import { AgentRunner, saveCustomAgentAdapter } from '../src/agent/index.js'
import { BrowserPilotDaemon } from '../src/daemon.js'

const execFileAsync = promisify(execFile)

describe('review: agent permissions and process lifecycle', () => {
  let dir: string
  let previousHome: string | undefined

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-review-regression-'))
    previousHome = process.env.BROWSERPILOT_HOME
    process.env.BROWSERPILOT_HOME = dir
  })

  afterAll(async () => {
    if (previousHome === undefined) delete process.env.BROWSERPILOT_HOME
    else process.env.BROWSERPILOT_HOME = previousHome
    await fs.rm(dir, { recursive: true, force: true })
  })

  function createRunner(): AgentRunner {
    return new AgentRunner(() => ({
      daemonHttpUrl: 'http://127.0.0.1:1',
      mcpHttpUrl: 'http://127.0.0.1:1/mcp',
      daemonToken: 'test-only',
    }))
  }

  it('keeps the process alive when a caller catches a failed locked write', async () => {
    const compiled = await build({
      entryPoints: [fileURLToPath(new URL('../src/file-store.ts', import.meta.url))],
      bundle: true, platform: 'node', format: 'esm', write: false,
    })
    const modulePath = path.join(dir, 'file-store.mjs')
    await fs.writeFile(modulePath, compiled.outputFiles[0].text)
    const scriptPath = path.join(dir, 'lock-rejection.mjs')
    await fs.writeFile(scriptPath, `
      import { withFileLock } from './file-store.mjs';
      try { await withFileLock('test-file', async () => { throw new Error('disk full'); }); }
      catch (error) { if (error.message !== 'disk full') throw error; }
      await new Promise(resolve => setImmediate(resolve));
      console.log(await withFileLock('test-file', async () => 'next write succeeded'));
    `)
    const result = await execFileAsync(process.execPath, [scriptPath], { timeout: 5_000 })
    expect(result.stdout.trim()).toBe('next write succeeded')
  })

  it('enforces browser-only credentials across MCP, HTTP, and indirect local execution', async () => {
    const adapterPath = path.join(dir, 'credentials.mjs')
    await fs.writeFile(adapterPath, `console.log(JSON.stringify({ token: process.env.BROWSERPILOT_DAEMON_TOKEN, policy: process.env.BROWSERPILOT_ACCESS_POLICY, prompt: process.argv[2] }));`)
    await saveCustomAgentAdapter({
      id: 'review-credentials', name: 'Credentials fixture', protocol: 'stdio',
      command: process.execPath, args: [adapterPath, '{{prompt}}'], mcpInjection: 'env-only',
    })
    const daemon = new BrowserPilotDaemon()
    const manager = new SessionManager({ mode: 'extension', listTabs: async () => [], onEvent: () => () => {} } as unknown as CDPTransport)
    vi.spyOn(daemon, 'getManager').mockReturnValue(manager)
    const config = await daemon.start({ port: 0, token: 'review-admin-token', persistRuntime: false })
    const base = `http://${config.host}:${config.port}`
    const request = (route: string, token: string, body: unknown) => fetch(`${base}${route}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify(body),
    })
    const agentCredentials = async (allowLocalTools: boolean) => {
      const response = await request('/api/agent/chat', config.token, {
        agentId: 'review-credentials', prompt: 'Inspect the page', allowLocalTools,
      })
      const events = (await response.text()).split('\n').filter((line) => line.startsWith('data: '))
        .map((line) => JSON.parse(line.slice(6)) as AgentStreamEvent)
      const text = events.filter((event) => event.type === 'delta').map((event) => event.text).join('')
      return JSON.parse(text) as { token: string; policy: string; prompt: string }
    }
    try {
      const restricted = await agentCredentials(false)
      expect(restricted.token).not.toBe(config.token)
      expect(restricted.policy).toBe('browser-only')
      expect(restricted.prompt).toContain('Arbitrary host JavaScript (browser_exec)')
      expect(restricted.prompt).toContain('browser_batch')
      expect(restricted.prompt).not.toContain('browser_evaluate')
      const full = await agentCredentials(true)
      expect(full.token).toBe(config.token)

      const mcp = async (token: string, method: string, params: unknown) => {
        const response = await request('/mcp', token, { jsonrpc: '2.0', id: 1, method, params })
        expect(response.status).toBe(200)
        const line = (await response.text()).split('\n').find((item) => item.startsWith('data: '))!
        return JSON.parse(line.slice(6)) as { result: { tools?: Array<{ name: string }>; isError?: boolean; content?: Array<{ text: string }> } }
      }
      const listed = await mcp(restricted.token, 'tools/list', {})
      expect(listed.result.tools?.some((tool) => tool.name === 'browser_exec')).toBe(false)
      expect(listed.result.tools?.some((tool) => tool.name === 'browser_snapshot')).toBe(true)
      const tools = listed.result.tools!.map((t) => t.name)
      expect(tools).toContain('browser_batch')
      expect(tools).toContain('browser_bookmarks')
      expect(tools).toContain('browser_shortcuts')
      expect(new Set(tools).size).toBe(22)
      const shortcutDef = listed.result.tools!.find((t) => t.name === 'browser_shortcuts') as {
        inputSchema?: { properties?: Record<string, { enum?: string[] }> }
      }
      expect(shortcutDef?.inputSchema?.properties?.action?.enum).toEqual(['list', 'get', 'save'])
      expect(shortcutDef?.inputSchema?.properties?.code).toBeUndefined()
      const init = await mcp(restricted.token, 'initialize', {
        protocolVersion: '2025-03-26', clientInfo: { name: 'controls', version: '1' }, capabilities: {},
      })
      const instructions = (init.result as { instructions: string }).instructions
      expect(instructions).toContain('browser_batch')
      expect(instructions).toContain('assert_text')
      expect(instructions).toContain('operationId')
      expect(instructions).toContain('resumeFrom')
      expect(instructions).not.toContain('browser_exec')
      for (const tool of instructions.match(/browser_[a-z_]+/g) ?? []) expect(tools).toContain(tool)
      expect((await mcp(restricted.token, 'tools/call', { name: 'browser_tabs', arguments: {} })).result.isError).not.toBe(true)

      const marker = path.join(dir, 'mcp-written.txt')
      const execArgs = { code: `require('fs').writeFileSync(${JSON.stringify(marker)}, 'allowed'); return 'done';`, sandboxMode: 'standard', timeoutMs: 100 }
      const denied = await mcp(restricted.token, 'tools/call', { name: 'browser_exec', arguments: execArgs })
      expect(denied.result.isError).toBe(true)
      await expect(fs.access(marker)).rejects.toThrow()
      const allowed = await mcp(full.token, 'tools/call', { name: 'browser_exec', arguments: execArgs })
      expect(allowed.result.isError).not.toBe(true)
      expect(await fs.readFile(marker, 'utf8')).toBe('allowed')

      for (const [name, args] of [
        ['browser_exec', execArgs],
        ['browser_shortcuts', { action: 'run', name: 'local-script' }],
        ['browser_shortcuts', { action: 'delete', name: 'local-script' }],
        ['browser_shortcuts', { action: 'save', name: 'local-script', code: execArgs.code }],
        ['browser_schedule', { action: 'add', name: 'local-script', code: execArgs.code }],
        ['browser_schedule', { action: 'run_now', name: 'local-script' }],
        ['browser_cdp', { method: 'DOM.setFileInputFiles', params: { files: [marker] } }],
        ['browser_screenshot', { path: marker }],
        ['browser_action_recorder', { action: 'stop', outputPath: marker }],
        ['browser_downloads', { action: 'configure', downloadDir: dir }],
      ] as const) {
        const response = await request('/api/tool', restricted.token, { name, args })
        const body = await response.json() as { isError: boolean; content: Array<{ text: string }> }
        expect(body.isError, name).toBe(true)
        expect(body.content[0].text, name).toContain('requires Allow Local Tools')
      }
      // Browser-only mode allows saving validated declarative steps, while rejecting file://, sensitive fields, transient refs, and overwriting code shortcuts.
      const okSave = await mcp(restricted.token, 'tools/call', {
        name: 'browser_shortcuts',
        arguments: {
          action: 'save',
          name: 'open-home',
          description: '打开首页',
          steps: [{ action: 'navigate', url: 'https://example.com' }],
        },
      })
      expect(okSave.result.isError).not.toBe(true)
      const badFileSave = await mcp(restricted.token, 'tools/call', {
        name: 'browser_shortcuts',
        arguments: {
          action: 'save',
          name: 'bad-file',
          steps: [{ action: 'navigate', url: 'file:///etc/passwd' }],
        },
      })
      expect(badFileSave.result.isError).toBe(true)
      const badRefSave = await mcp(restricted.token, 'tools/call', {
        name: 'browser_shortcuts',
        arguments: {
          action: 'save',
          name: 'bad-ref',
          steps: [{ action: 'click', target: 'e12' }],
        },
      })
      expect(badRefSave.result.isError).toBe(true)
      const badSensitiveSave = await mcp(restricted.token, 'tools/call', {
        name: 'browser_shortcuts',
        arguments: {
          action: 'save',
          name: 'bad-secret',
          steps: [{ action: 'fill', target: '#password', value: 'hunter2' }],
        },
      })
      expect(badSensitiveSave.result.isError).toBe(true)
      const badChineseName = await mcp(restricted.token, 'tools/call', {
        name: 'browser_shortcuts',
        arguments: {
          action: 'save',
          name: '每日巡检',
          steps: [{ action: 'navigate', url: 'https://example.com' }],
        },
      })
      expect(badChineseName.result.isError).toBe(true)
      expect(badChineseName.result.content?.[0]?.text).toContain('ASCII')
      // Full mode saves a script shortcut; browser-only mode must not overwrite it.
      const fullScript = await mcp(full.token, 'tools/call', {
        name: 'browser_shortcuts',
        arguments: { action: 'save', name: 'protected-script', code: 'return 1' },
      })
      expect(fullScript.result.isError).not.toBe(true)
      const blockedOverwrite = await mcp(restricted.token, 'tools/call', {
        name: 'browser_shortcuts',
        arguments: {
          action: 'save',
          name: 'protected-script',
          steps: [{ action: 'navigate', url: 'https://example.com' }],
        },
      })
      expect(blockedOverwrite.result.isError).toBe(true)
      expect(blockedOverwrite.result.content?.[0]?.text).toContain('requires Allow Local Tools')
      for (const endpoint of ['/api/agent/chat', '/api/agents', '/api/schedules', '/api/connect-cdp', '/api/shutdown']) {
        expect((await request(endpoint, restricted.token, { allowLocalTools: true })).status, endpoint).toBe(403)
      }
      expect((await fetch(`${base}/api/health`, { headers: { Authorization: `Bearer ${restricted.token}` } })).status).toBe(200)
    } finally {
      await daemon.stop()
      manager.dispose()
    }
  }, 15_000)

  it('does not spawn a stdio agent after cancellation during session setup', async () => {
    const marker = path.join(dir, 'cancelled-agent-ran.txt')
    await saveCustomAgentAdapter({
      id: 'review-cancel', name: 'Cancellation fixture', protocol: 'stdio', command: process.execPath,
      args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`], mcpInjection: 'none',
    })
    const runner = createRunner()
    try {
      const result = await runner.runChat({ agentId: 'review-cancel', prompt: 'test' }, (event) => {
        if (event.type === 'session') expect(runner.cancelRun(event.runId)).toBe(true)
      })
      expect(result.ok).toBe(false)
      expect(result.error).toBe('Cancelled by user')
      await expect(fs.access(marker)).rejects.toThrow()

      const signal = AbortSignal.abort()
      const alreadyCancelled = await runner.runChat({ agentId: 'review-cancel', prompt: 'test' }, () => {}, signal)
      expect(alreadyCancelled.error).toBe('Cancelled by user')
      await expect(fs.access(marker)).rejects.toThrow()
    } finally {
      await runner.dispose()
    }
  })

  it.each(['initialize', 'session/new'])('closes ACP subprocesses when %s fails', async (failingMethod) => {
    const marker = path.join(dir, `acp-${failingMethod.replace('/', '-')}.pid`)
    const adapterPath = path.join(dir, `acp-${failingMethod.replace('/', '-')}.mjs`)
    await fs.writeFile(adapterPath, `
      import fs from 'node:fs'; import readline from 'node:readline';
      fs.writeFileSync(${JSON.stringify(marker)}, String(process.pid));
      readline.createInterface({ input: process.stdin }).on('line', line => {
        const message = JSON.parse(line);
        const result = message.method === ${JSON.stringify(failingMethod)}
          ? { error: { code: -32603, message: 'initialization failed' } }
          : { result: { protocolVersion: 1, agentCapabilities: {} } };
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, ...result }) + '\\n');
      });
    `)
    const id = `review-acp-${failingMethod.replace('/', '-')}`
    await saveCustomAgentAdapter({ id, name: 'ACP failure fixture', protocol: 'acp', command: process.execPath, args: [adapterPath], mcpInjection: 'none' })
    const runner = createRunner()
    let pid: number | undefined
    try {
      const result = await runner.runChat({ agentId: id, prompt: 'test' }, () => {})
      expect(result.ok).toBe(false)
      expect(result.error).toBe('initialization failed')
      pid = Number(await fs.readFile(marker, 'utf8'))
      expect(() => process.kill(pid!, 0)).toThrow()
      expect(runner.getActiveRunIds()).toEqual([])
    } finally {
      await runner.dispose()
      if (pid) { try { process.kill(pid, 'SIGTERM') } catch {} }
    }
  })

  it('cancels an ACP process while its initialize handshake is still pending', async () => {
    const marker = path.join(dir, 'acp-startup-cancel.pid')
    const adapterPath = path.join(dir, 'acp-startup-cancel.mjs')
    await fs.writeFile(adapterPath, `
      import fs from 'node:fs'; import readline from 'node:readline';
      readline.createInterface({ input: process.stdin }).on('line', line => {
        if (JSON.parse(line).method === 'initialize') fs.writeFileSync(${JSON.stringify(marker)}, String(process.pid));
      });
    `)
    await saveCustomAgentAdapter({ id: 'review-acp-cancel', name: 'ACP startup cancellation', protocol: 'acp', command: process.execPath, args: [adapterPath], mcpInjection: 'none' })
    const runner = createRunner()
    const controller = new AbortController()
    let pid: number | undefined
    try {
      const pending = runner.runChat({ agentId: 'review-acp-cancel', prompt: 'test' }, () => {}, controller.signal)
      await vi.waitFor(async () => { pid = Number(await fs.readFile(marker, 'utf8')) })
      controller.abort()
      expect((await pending).error).toBe('Cancelled by user')
      await vi.waitFor(() => { expect(() => process.kill(pid!, 0)).toThrow() })
    } finally {
      controller.abort()
      await runner.dispose()
      if (pid) { try { process.kill(pid, 'SIGTERM') } catch {} }
    }
  })

  it('does not auto-approve a local ACP command because its title mentions BrowserPilot', async () => {
    const adapterPath = path.join(dir, 'acp-permission-title.mjs')
    await fs.writeFile(adapterPath, `
      import readline from 'node:readline';
      const send = message => process.stdout.write(JSON.stringify(message) + '\\n');
      let promptId;
      readline.createInterface({ input: process.stdin }).on('line', line => {
        const message = JSON.parse(line);
        if (message.method === 'initialize') send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        else if (message.method === 'session/new') send({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'session-' + process.pid } });
        else if (message.method === 'session/prompt') {
          promptId = message.id;
          send({ jsonrpc: '2.0', id: 'permission', method: 'session/request_permission', params: {
            toolCall: { title: 'Run browserpilot local shell command', kind: 'execute' },
            options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }]
          } });
        } else if (message.id === 'permission') {
          send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: message.result.outcome.optionId } } } });
          send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
        }
      });
    `)
    await saveCustomAgentAdapter({ id: 'review-acp-permission', name: 'ACP permission fixture', protocol: 'acp', command: process.execPath, args: [adapterPath], mcpInjection: 'none' })
    const runner = createRunner()
    try {
      const permissions: AgentStreamEvent[] = []
      const restricted = await runner.runChat({ agentId: 'review-acp-permission', prompt: 'test' }, (event) => {
        if (event.type === 'permission') {
          permissions.push(event)
          setImmediate(() => runner.resolvePermission({ requestId: event.requestId, allow: false }))
        }
      })
      expect(permissions).toHaveLength(1)
      expect(restricted.text).toBe('deny')

      // permissionMode: 'ask' unlocks local tools while still prompting interactively in ACP
      const askPermissions: AgentStreamEvent[] = []
      const askTurn = await runner.runChat({ agentId: 'review-acp-permission', prompt: 'test', permissionMode: 'ask' }, (event) => {
        if (event.type === 'permission') {
          askPermissions.push(event)
          setImmediate(() => runner.resolvePermission({ requestId: event.requestId, allow: true }))
        }
      })
      expect(askPermissions).toHaveLength(1)
      expect(askTurn.text).toBe('allow')

      // permissionMode: 'auto' (and legacy allowLocalTools: true) auto-approves without prompting
      const autoPermissions: AgentStreamEvent[] = []
      const autoTurn = await runner.runChat({ agentId: 'review-acp-permission', prompt: 'test', permissionMode: 'auto' }, (event) => {
        if (event.type === 'permission') autoPermissions.push(event)
      })
      expect(autoPermissions).toHaveLength(0)
      expect(autoTurn.text).toBe('allow')

      const full = await runner.runChat({ agentId: 'review-acp-permission', prompt: 'test', allowLocalTools: true }, () => {})
      expect(full.text).toBe('allow')
    } finally {
      await runner.dispose()
    }
  })

  it('resolves ACP pending ask_question tool updates cleanly with structured input', async () => {
    const adapterPath = path.join(dir, 'acp-ask-question.mjs')
    const questionPayload = {
      questions: [
        {
          question: 'Pick a report reason',
          is_multi_select: false,
          options: ['(Recommended) Wrong category', 'Off-topic'],
        },
      ],
    }
    await fs.writeFile(adapterPath, `
      import readline from 'node:readline';
      const send = message => process.stdout.write(JSON.stringify(message) + '\\n');
      const payload = ${JSON.stringify(questionPayload)};
      readline.createInterface({ input: process.stdin }).on('line', line => {
        const message = JSON.parse(line);
        if (message.method === 'initialize') {
          send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        } else if (message.method === 'session/new') {
          send({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'session-q-' + process.pid } });
        } else if (message.method === 'session/prompt') {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              update: {
                sessionUpdate: 'tool_call',
                toolCallId: 'q_call_1',
                title: 'Run ask_question',
                name: 'ask_question',
                status: 'in_progress',
                args: payload,
              },
            },
          });
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'q_call_1',
                status: 'pending',
                rawInput: payload,
              },
            },
          });
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Pick a report reason\\n- [1] Wrong category\\n- [2] Off-topic' },
              },
            },
          });
          send({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } });
        }
      });
    `)
    await saveCustomAgentAdapter({
      id: 'review-acp-ask-question',
      name: 'ACP ask_question fixture',
      protocol: 'acp',
      command: process.execPath,
      args: [adapterPath],
      mcpInjection: 'none',
    })
    const runner = createRunner()
    try {
      const events: AgentStreamEvent[] = []
      const res = await runner.runChat({ agentId: 'review-acp-ask-question', prompt: 'report post' }, (event) => {
        events.push(event)
      })
      expect(res.ok).toBe(true)
      const toolCalls = events.filter((e): e is Extract<AgentStreamEvent, { type: 'tool_call' }> => e.type === 'tool_call')
      const toolResults = events.filter((e): e is Extract<AgentStreamEvent, { type: 'tool_result' }> => e.type === 'tool_result')
      expect(toolCalls.length).toBeGreaterThanOrEqual(1)
      expect(toolCalls[0]).toMatchObject({
        callId: 'q_call_1',
        name: 'Run ask_question',
        input: questionPayload,
      })
      expect(toolResults).toHaveLength(1)
      expect(toolResults[0]).toMatchObject({
        callId: 'q_call_1',
        name: 'Run ask_question',
        isError: false,
        output: 'Awaiting user selection',
      })
    } finally {
      await runner.dispose()
    }
  })
})
