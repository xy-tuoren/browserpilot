import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { AgentStreamEvent } from '@browserpilot/protocol'
import { runCli } from './helpers/cli.js'
import { writeDaemonRuntimeInfo } from '../src/config.js'
import {
  AcpAgentClient,
  AgentRunner,
  BUILTIN_AGENT_ADAPTERS,
  buildContextualPrompt,
  buildJsonlSpawnArgs,
  getAugmentedSearchPaths,
  JsonlAgentStreamParser,
  listDetectedAgents,
  removeCustomAgentAdapter,
  resolveExecutable,
  saveCustomAgentAdapter,
} from '../src/agent/index.js'
import { resolveTaskTabGroup } from '../src/agent/spawn-args.js'
import { BrowserPilotDaemon } from '../src/daemon.js'
import { isAllowedCorsOrigin } from '../src/http-utils.js'
import { startMcpHttpServer } from '../src/mcp.js'
import { addSchedule, listSchedules, toggleSchedule } from '../src/scheduler.js'
import {
  addTrustedDomain,
  getSiteMemory,
  listTrustedDomains,
  setSiteMemory,
} from '../src/shortcuts-memory.js'

async function collectSseEvents(res: Response): Promise<AgentStreamEvent[]> {
  expect(res.ok).toBe(true)
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  const events: AgentStreamEvent[] = []
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    buf += decoder.decode(value, { stream: true })
    const parts = buf.split('\n\n')
    buf = parts.pop() ?? ''
    for (const part of parts) {
      const line = part.split('\n').find((l) => l.startsWith('data:'))
      if (!line) continue
      events.push(JSON.parse(line.slice(5).trim()) as AgentStreamEvent)
    }
  }
  return events
}

describe('Unified Local CLI Agent Bridge (ACP / JSONL / Stdio + Daemon /mcp)', () => {
  let prevHome: string | undefined
  let tempHome = ''
  let mockDir = ''
  let daemon: BrowserPilotDaemon
  let baseUrl = ''
  let token = ''

  beforeAll(async () => {
    prevHome = process.env.BROWSERPILOT_HOME
    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-agent-bridge-home-'))
    mockDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-agent-mocks-'))
    process.env.BROWSERPILOT_HOME = tempHome

    // 1. Mock ACP v1 server script (supports initialize, session/new, session/prompt,
    //    session/update streaming, bidirectional session/request_permission, and session/cancel)
    const mockAcpPath = path.join(mockDir, 'mock-acp.mjs')
    await fs.writeFile(
      mockAcpPath,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
let mcpCount = 0;
let turnCount = 0;
let loadedFrom = '';
let permSeq = 100;
const pendingPerms = new Map();
let activeCancel = null;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.id && !msg.method && pendingPerms.has(msg.id)) {
    const fn = pendingPerms.get(msg.id);
    pendingPerms.delete(msg.id);
    fn(msg.result);
    return;
  }
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
        agentInfo: { name: 'Mock ACP Agent', version: '1.0.0' },
      },
    });
  } else if (msg.method === 'session/load') {
    mcpCount = Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers.length : 0;
    loadedFrom = String(msg.params?.sessionId || '');
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { sessionId: loadedFrom, models: { currentModelId: 'mock-acp-v1' } },
    });
  } else if (msg.method === 'session/new') {
    mcpCount = Array.isArray(msg.params?.mcpServers) ? msg.params.mcpServers.length : 0;
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { sessionId: 'acp_sess_1', models: { currentModelId: 'mock-acp-v1' } },
    });
  } else if (msg.method === 'session/cancel') {
    if (activeCancel) activeCancel();
  } else if (msg.method === 'session/prompt') {
    turnCount++;
    const text = msg.params?.prompt?.[0]?.text || '';
    if (text.includes('NEED_PERM')) {
      const pid = permSeq++;
      pendingPerms.set(pid, (res) => {
        const chosen = res?.outcome?.optionId || res?.outcome?.outcome || 'none';
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'acp_sess_1',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PERM:' + chosen } },
          },
        });
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      });
      send({
        jsonrpc: '2.0',
        id: pid,
        method: 'session/request_permission',
        params: {
          sessionId: 'acp_sess_1',
          toolCall: { title: 'Write local file', kind: 'edit', rawInput: { path: '/tmp/a.txt' } },
          options: [
            { optionId: 'allow_once', name: 'Allow Once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Deny', kind: 'reject_once' },
          ],
        },
      });
      return;
    }
    if (text.includes('ASK_FORMAT')) {
      const update = (fields) => send({ jsonrpc: '2.0', method: 'session/update',
        params: { sessionId: loadedFrom || 'acp_sess_1', update: { toolCallId: 'choose_1', ...fields } } });
      update({sessionUpdate: 'tool_call', title: 'AskUserQuestion', rawInput: {}});
      update({sessionUpdate: 'tool_call_update', status: 'pending', rawInput: { questions: [
        { question: 'Which format?', options: ['CSV (Recommended)', 'Printable PDF'] },
        { question: 'What columns?', multiSelect: true, options: ['Title', 'Quantity'] },
      ] }});
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (text.includes('REPLY_FORMAT')) {
      send({ jsonrpc: '2.0', method: 'session/update', params: {
        sessionId: loadedFrom || 'acp_sess_1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Continued ' + loadedFrom + ' turn ' + turnCount } }
      }});
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }
    if (text.includes('SLOW_CANCEL')) {
      const t = setTimeout(() => {
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }, 10000);
      activeCancel = () => {
        clearTimeout(t);
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'cancelled' } });
      };
      return;
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: loadedFrom || 'acp_sess_1',
        update: { sessionUpdate: 'tool_call', toolCallId: 'tc_1', title: 'browser_snapshot', rawInput: { viewportOnly: true } },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: loadedFrom || 'acp_sess_1',
        update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc_1', status: 'completed', rawOutput: 'ok-snap' },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: loadedFrom || 'acp_sess_1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text:
              'ACP_TURN=' +
              turnCount +
              ';MCP=' +
              mcpCount +
              (loadedFrom ? ';LOADED=' + loadedFrom : '') +
              ';PROMPT=' +
              text.slice(0, 60),
          },
        },
      },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
      'utf8',
    )

    // 2. Mock Stdio CLI script verifying env vars & prompt passing
    const mockStdioPath = path.join(mockDir, 'mock-stdio.mjs')
    await fs.writeFile(
      mockStdioPath,
      `
const prompt = process.argv[2] || '';
process.stdout.write('STDIO_OK:' + Boolean(process.env.BROWSERPILOT_MCP_URL) + ':TAB=' + (process.env.BROWSERPILOT_ACTIVE_TAB || 'none') + ':');
process.stdout.write(prompt.includes('remembered_selector') ? 'HAS_MEMORY' : 'NO_MEMORY');
`,
      'utf8',
    )

    await saveCustomAgentAdapter({
      id: 'test-acp',
      name: 'Mock ACP',
      protocol: 'acp',
      command: process.execPath,
      args: [mockAcpPath],
      mcpInjection: 'acp-native',
    })

    await saveCustomAgentAdapter({
      id: 'test-stdio',
      name: 'Mock Stdio',
      protocol: 'stdio',
      command: process.execPath,
      args: [mockStdioPath, '{{prompt}}'],
      mcpInjection: 'env-only',
    })

    daemon = new BrowserPilotDaemon()
    const cfg = await daemon.start({ port: 0, persistRuntime: false })
    baseUrl = `http://${cfg.host}:${cfg.port}`
    token = cfg.token
  })

  afterAll(async () => {
    await daemon.stop()
    if (prevHome === undefined) delete process.env.BROWSERPILOT_HOME
    else process.env.BROWSERPILOT_HOME = prevHome
    await fs.rm(tempHome, { recursive: true, force: true }).catch(() => {})
    await fs.rm(mockDir, { recursive: true, force: true }).catch(() => {})
  })

  it('normalizes Claude, Codex, Gemini, and Generic JSONL streams into unified AgentStreamEvents', () => {
    const claude = new JsonlAgentStreamParser({ format: 'claude', runId: 'r1', agentId: 'claude-code' })
    const c1 = claude.feedLine(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cs1', model: 'claude-opus' }))
    const c2 = claude.feedLine(
      JSON.stringify({
        type: 'stream_event',
        event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hello ' } },
      }),
    )
    const c3 = claude.feedLine(
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            { type: 'tool_use', id: 'tu1', name: 'mcp__browserpilot__browser_find', input: { query: 'submit' } },
            { type: 'text', text: 'Hello world' },
          ],
        },
      }),
    )
    const c4 = claude.feedLine(
      JSON.stringify({
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'Found [e1]', is_error: false }] },
      }),
    )
    const c5 = claude.feedLine(JSON.stringify({ type: 'result', subtype: 'success', result: 'Hello world', duration_ms: 420 }))

    expect(c1[0]).toMatchObject({ type: 'session', sessionId: 'cs1', model: 'claude-opus' })
    expect(c2[0]).toMatchObject({ type: 'delta', text: 'Hello ' })
    expect(c3).toEqual([
      expect.objectContaining({ type: 'tool_call', callId: 'tu1', name: 'mcp__browserpilot__browser_find' }),
      expect.objectContaining({ type: 'delta', text: 'world' }),
    ])
    expect(c4[0]).toMatchObject({ type: 'tool_result', callId: 'tu1', output: 'Found [e1]', isError: false })
    expect(c5[0]).toMatchObject({ type: 'done', text: 'Hello world', durationMs: 420 })

    const codex = new JsonlAgentStreamParser({ format: 'codex', runId: 'r2', agentId: 'codex-cli' })
    expect(codex.feedLine(JSON.stringify({ type: 'thread.started', thread_id: 'th_9' }))[0]).toMatchObject({
      type: 'session',
      sessionId: 'th_9',
    })
    expect(
      codex.feedLine(
        JSON.stringify({ type: 'item.started', item: { id: 'm1', type: 'mcp_tool_call', tool: 'browser_click' } }),
      )[0],
    ).toMatchObject({ type: 'tool_call', callId: 'm1', name: 'browser_click' })
    expect(
      codex.feedLine(
        JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'mcp_tool_call', tool: 'browser_click', result: 'ok' } }),
      )[0],
    ).toMatchObject({ type: 'tool_result', callId: 'm1', output: 'ok', isError: false })
    expect(
      codex.feedLine(
        JSON.stringify({ type: 'item.completed', item: { id: 'a1', type: 'agent_message', text: 'Codex done' } }),
      )[0],
    ).toMatchObject({ type: 'delta', text: 'Codex done' })
    expect(codex.feedLine(JSON.stringify({ type: 'turn.completed' }))[0]).toMatchObject({ type: 'done', text: 'Codex done' })

    const generic = new JsonlAgentStreamParser({ format: 'generic', runId: 'r3', agentId: 'custom' })
    expect(generic.feedLine(JSON.stringify({ type: 'delta', text: 'hi' }))[0]).toMatchObject({ type: 'delta', text: 'hi' })
    expect(generic.feedLine(JSON.stringify({ type: 'done' }))[0]).toMatchObject({ type: 'done', text: 'hi' })
  })

  it('serves built-in Streamable HTTP /mcp directly on the Daemon port', async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test-client', version: '1.0.0' },
        },
      }),
    })
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).toContain('browserpilot')
  })

  it('retires idle ACP processes with reused IDs and preserves a live pending turn', async () => {
    const runner = new AgentRunner(() => ({
      daemonHttpUrl: baseUrl, mcpHttpUrl: baseUrl + '/mcp', daemonToken: token,
    }))
    const started = vi.spyOn(AcpAgentClient.prototype, 'start')
    const clients = () => started.mock.contexts.filter((item): item is AcpAgentClient => item instanceof AcpAgentClient)
    const ask = (prompt: string, runId?: string) => runner.runChat({
      prompt, runId, agentId: 'test-acp', permissionMode: 'ask', includePageContext: false,
    }, () => {})
    try {
      expect((await ask('First')).ok).toBe(true)
      expect((await ask('Next')).ok).toBe(true)
      expect(clients()[0].isAlive).toBe(false)
      let ready!: () => void
      const waiting = new Promise<void>(resolve => { ready = resolve })
      const original = runner.runChat({
        prompt: 'NEED_PERM', runId: 'keep-me', agentId: 'test-acp', permissionMode: 'ask',
        sessionId: 'acp_sess_1', includePageContext: false,
      }, ev => { if (ev.type === 'permission') ready() })
      await waiting
      expect(await ask('Conflicting session')).toMatchObject({ ok: false, error: expect.stringContaining('already running') })
      expect(clients()[1].isAlive).toBe(true)
      expect(clients()[2].isAlive).toBe(false)
      expect(runner.cancelRun('keep-me')).toBe(true)
      expect((await original).ok).toBe(false)
    } finally {
      await runner.dispose()
      await Promise.all(clients().map(client => client.close()))
      started.mockRestore()
    }
  })

  it('lists detected agents, streams ACP turns with live session reuse, MCP injection, and interactive permission approval', async () => {
    const agents = await listDetectedAgents()
    expect(agents.some((a) => a.id === 'test-acp' && a.available)).toBe(true)

    // Turn 1 over SSE
    const res1 = await fetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'test-acp', prompt: 'Hello ACP', includePageContext: false }),
    })
    const evs1 = await collectSseEvents(res1)
    expect(evs1.some((e) => e.type === 'session' && e.sessionId === 'acp_sess_1')).toBe(true)
    expect(evs1.some((e) => e.type === 'tool_call' && e.name === 'browser_snapshot')).toBe(true)
    expect(evs1.some((e) => e.type === 'tool_result' && e.output === 'ok-snap')).toBe(true)
    const delta1 = evs1.filter((e) => e.type === 'delta').map((e) => e.text).join('')
    expect(delta1).toContain('ACP_TURN=1;MCP=1;')

    // Turn 2 reusing live pooled ACP session (turnCount increments to 2!)
    const res2 = await fetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agentId: 'test-acp',
        sessionId: 'acp_sess_1',
        prompt: 'Second turn',
        includePageContext: false,
      }),
    })
    const evs2 = await collectSseEvents(res2)
    const delta2 = evs2.filter((e) => e.type === 'delta').map((e) => e.text).join('')
    expect(delta2).toContain('ACP_TURN=2;MCP=1;')

    // Interactive permission request callback -> approve via POST /api/agent/permission
    const res3 = await fetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agentId: 'test-acp',
        sessionId: 'acp_sess_1',
        prompt: 'NEED_PERM',
        includePageContext: false,
        allowLocalTools: false,
      }),
    })
    const reader = res3.body!.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    const evs3: AgentStreamEvent[] = []
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      const parts = buf.split('\n\n')
      buf = parts.pop() ?? ''
      for (const part of parts) {
        const line = part.split('\n').find((l) => l.startsWith('data:'))
        if (!line) continue
        const ev = JSON.parse(line.slice(5).trim()) as AgentStreamEvent
        evs3.push(ev)
        if (ev.type === 'permission') {
          await fetch(`${baseUrl}/api/agent/permission`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ requestId: ev.requestId, optionId: 'allow_once' }),
          })
        }
      }
    }
    expect(evs3.some((e) => e.type === 'permission' && e.title === 'Write local file')).toBe(true)
    const delta3 = evs3.filter((e) => e.type === 'delta').map((e) => e.text).join('')
    expect(delta3).toBe('PERM:allow_once')

    // Turn 4 with a persisted sessionId not in acpPool -> invokes ACP session/load
    const res4 = await fetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agentId: 'test-acp',
        sessionId: 'persisted_acp_99',
        prompt: 'Resume from storage',
        includePageContext: false,
      }),
    })
    const evs4 = await collectSseEvents(res4)
    const delta4 = evs4.filter((e) => e.type === 'delta').map((e) => e.text).join('')
    expect(delta4).toContain('LOADED=persisted_acp_99')
  })

  it('returns needs_input and continues an ACP question exactly once using the original session', async () => {
    await writeDaemonRuntimeInfo(daemon.getConfig())
    const pending = await runCli(tempHome, ['ask', 'ASK_FORMAT', '--agent', 'test-acp', '-s', 'format_session', '--json'],
      5000, undefined, '1\n')
    expect(pending.code).toBe(2)
    const result = JSON.parse(pending.stdout)
    expect(result).toMatchObject({
      status: 'needs_input', next: 'reply', agentId: 'test-acp', sessionId: 'format_session',
      questions: [
        { question: 'Which format?', multiSelect: false, options: [
          { index: 1, label: 'CSV', recommended: true }, { index: 2, label: 'Printable PDF' },
        ] },
        { question: 'What columns?', multiSelect: true },
      ],
    })
    expect(result.replyId).toMatch(/^[a-f0-9]{24}$/)
    expect(result.expiresAt).toBeGreaterThan(Date.now())
    const reply = ['ask', 'REPLY_FORMAT', '--reply', result.replyId, '--json']
    const wrong = await runCli(tempHome, [...reply, '--permission-mode', 'auto'])
    expect(wrong.code).toBe(1)
    expect(JSON.parse(wrong.stdout).error).toMatch(/permission/i)
    const [first, second] = await Promise.all([runCli(tempHome, reply), runCli(tempHome, reply)])
    const [good, duplicate] = [first, second].sort((a,b) => a.code - b.code)
    expect(good.code).toBe(0)
    expect(JSON.parse(good.stdout)).toMatchObject({
      status: 'completed', sessionId: 'format_session', text: 'Continued format_session turn 2',
    })
    expect(duplicate.code).toBe(1)
    expect(JSON.parse(duplicate.stdout).error).toMatch(/expired|answered/i)
  }, 15_000)

  it('normalizes choice titles and free text from a request_user_input_async JSONL adapter', async () => {
    await writeDaemonRuntimeInfo(daemon.getConfig())
    const script = path.join(mockDir, 'question-titles.mjs')
    await fs.writeFile(script, [
      { type: 'tool_call', name: 'functions.request_user_input_async', callId: 'ask', input: { questions: [
        { title: 'Fields?', options: ['Order ID', 'Price'], multiple: true },
        { title: 'Additional instructions?' },
      ] } },
      { type: 'done', text: 'Choose fields.' },
    ].map(event => 'console.log(JSON.stringify(' + JSON.stringify(event) + '))').join('\n'))
    await saveCustomAgentAdapter({ id: 'fields', name: 'Questions', protocol: 'jsonl', command: process.execPath, args: [script] })
    try {
      const run = await runCli(tempHome, ['ask', 'Export', '--agent', 'fields', '--json'])
      expect(run.code).toBe(2)
      expect(JSON.parse(run.stdout)).toMatchObject({
        status: 'needs_input', next: 'new_prompt',
        questions: [{ question: 'Fields?', multiSelect: true }, { question: 'Additional instructions?', options: [] }],
      })
    } finally { await removeCustomAgentAdapter('fields') }
  })

  it('does not offer a reply token when the adapter emits a session ID it cannot resume', async () => {
    await writeDaemonRuntimeInfo(daemon.getConfig())
    const script = path.join(mockDir, 'once.mjs')
    await fs.writeFile(script, [
      { type: 'session', sessionId: 'once' },
      { type: 'tool_call', name: 'ask_question', callId: 'q', input: { questions: [{ question: 'Your format?' }] } },
      { type: 'done', text: 'Choose a format.' },
    ].map(event => 'console.log(JSON.stringify(' + JSON.stringify(event) + '))').join('\n'))
    await saveCustomAgentAdapter({ id: 'once', name: 'One turn', protocol: 'jsonl', command: process.execPath, args: [script] })
    try {
      const run = await runCli(tempHome, ['ask', 'Export', '--agent', 'once', '--json'])
      expect(run.code).toBe(2)
      const response = JSON.parse(run.stdout)
      expect(response).toMatchObject({ status: 'needs_input', next: 'new_prompt', questions: [{ question: 'Your format?' }] })
      expect(response.replyId).toBeUndefined()
    } finally { await removeCustomAgentAdapter('once') }
  })

  it('requires a connected browser for an explicit CLI tab, even for a text-only agent', async () => {
    await writeDaemonRuntimeInfo(daemon.getConfig())
    const result = await runCli(tempHome, ['ask', 'Check status', '--agent', 'test-stdio', '--tab', '42', '--json'])
    expect(result.code).toBe(1)
    expect(result.stdout).not.toContain('STDIO_OK')
    expect(JSON.parse(result.stdout).error).toMatch(/no browser connected/i)
  })

  it('prints questions and a usable continuation in a non-interactive terminal and ignores piped choices', async () => {
    await writeDaemonRuntimeInfo(daemon.getConfig())
    const pending = await runCli(tempHome, ['ask', 'ASK_FORMAT', '--agent', 'test-acp', '-s', 'format_plain', '--lang', 'zh'],
      5000, undefined, '2\n')
    expect(pending.code).toBe(2)
    const text = pending.stdout + pending.stderr
    expect(text).toMatch(/Which format\?[\s\S]*CSV[\s\S]*What columns\?[\s\S]*Quantity/)
    expect(text).toMatch(/browserpilot ask --reply [a-f0-9]{24}/)
    expect(text).toContain('多选')
    expect(text).not.toContain('[tool] AskUserQuestion')
  })

  it('reports and denies an unattended CLI permission immediately, even if stdin contains an answer', async () => {
    await writeDaemonRuntimeInfo(daemon.getConfig())
    const result = await runCli(tempHome, ['ask', 'NEED_PERM', '--agent', 'test-acp',
      '--permission-mode', 'ask', '--json', '--lang', 'en'], 3500, undefined, '1\n')
    expect(result.code).toBe(1)
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: 'rejected', reason: 'permission_required', next: 'interactive', text: 'PERM:reject_once',
    })
    expect(result.stderr).toMatch(/permission.*interactive/i)
    expect(result.stderr).not.toContain('/tmp/a.txt')
  })

  it('keeps follow-up tasks on the same page without suggesting a group per task', async () => {
    const req = { prompt: '查看最近的订单并核对金额', activeTab: { tabId: 9, title: 'Dashboard' } }
    expect(resolveTaskTabGroup(req)).toBeUndefined()
    expect(resolveTaskTabGroup({ ...req, tabGroup: '  ' })).toBeUndefined()
    expect(resolveTaskTabGroup({ ...req, tabGroup: '  Orders  ' })).toBe('Orders')
    const enriched = await buildContextualPrompt(req.prompt, req.activeTab)
    expect(enriched).toContain('Active tabId: 9')
    expect(enriched).toMatch(/reuse this tab/i)
    expect(enriched).toMatch(/omit `tabGroup` unless the user/i)
    expect(enriched).not.toMatch(/pass a concise task name/i)
  })

  it('injects active tab context & local Site Memory into Stdio agents and supports scheduled agentPrompt runs', async () => {
    await setSiteMemory('https://app.example.com/dashboard', 'remembered_selector', '#submit-btn')
    const enriched = await buildContextualPrompt('Click submit', {
      tabId: 42,
      title: 'Dashboard',
      url: 'https://app.example.com/dashboard',
    })
    expect(enriched).toContain('Active tabId: 42')
    expect(enriched).toContain('remembered_selector: #submit-btn')

    const res = await fetch(`${baseUrl}/api/agent/chat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agentId: 'test-stdio',
        prompt: 'Check status',
        activeTab: { tabId: 42, title: 'Dashboard', url: 'https://app.example.com/dashboard' },
      }),
    })
    const events = await collectSseEvents(res)
    const out = events.filter((e) => e.type === 'delta').map((e) => e.text).join('')
    expect(out).toBe('STDIO_OK:true:TAB=42:HAS_MEMORY')

    // Test recurring schedule with agentPrompt + toggle + run_now via Daemon HTTP API
    const addRes = await fetch(`${baseUrl}/api/schedules`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'daily-agent-check',
        every: '1h',
        agentId: 'test-stdio',
        agentPrompt: 'Daily check',
      }),
    })
    const added = (await addRes.json()) as { ok: boolean; task: { id: string; enabled: boolean } }
    expect(added.ok).toBe(true)
    expect(added.task.enabled).toBe(true)

    const toggleRes = await fetch(`${baseUrl}/api/schedules`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: added.task.id, enabled: false }),
    })
    const toggled = (await toggleRes.json()) as { ok: boolean; task: { enabled: boolean } }
    expect(toggled.ok).toBe(true)
    expect(toggled.task.enabled).toBe(false)

    const runRes = await fetch(`${baseUrl}/api/schedules/run`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: added.task.id }),
    })
    const runData = (await runRes.json()) as { ok: boolean; report: { ok: boolean; output?: string } }
    expect(runData.ok).toBe(true)
    expect(runData.report.output).toContain('STDIO_OK:true')

    // Verify lastOutput and recentRuns history were persisted to schedules.json
    const afterRunList = await listSchedules()
    const ranTask = afterRunList.find((s) => s.id === added.task.id)
    expect(ranTask?.lastOutput).toContain('STDIO_OK:true')
    expect(ranTask?.recentRuns?.length).toBeGreaterThanOrEqual(1)
    expect(ranTask?.recentRuns?.[ranTask.recentRuns.length - 1]?.status).toBe('ok')

    // Verify ACP and Stdio connectivity testing via POST /api/agents/test
    const testAcpRes = await fetch(`${baseUrl}/api/agents/test`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'test-acp' }),
    })
    expect(testAcpRes.status).toBe(200)
    const testAcp = (await testAcpRes.json()) as {
      ok: boolean
      agentInfo?: { name?: string }
      capabilities?: { loadSession?: boolean; mcpHttp?: boolean }
    }
    expect(testAcp.ok).toBe(true)
    expect(testAcp.agentInfo?.name).toBe('Mock ACP Agent')
    expect(testAcp.capabilities).toEqual({ loadSession: true, mcpHttp: true })

    const testStdioRes = await fetch(`${baseUrl}/api/agents/test`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'test-stdio' }),
    })
    const testStdio = (await testStdioRes.json()) as { ok: boolean; resolvedPath?: string }
    expect(testStdio.ok).toBe(true)
    expect(testStdio.resolvedPath).toBeTruthy()

    const testUnknownRes = await fetch(`${baseUrl}/api/agents/test`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agentId: 'nonexistent-agent' }),
    })
    const testUnknown = (await testUnknownRes.json()) as { ok: boolean; error?: string }
    expect(testUnknown.ok).toBe(false)
    expect(testUnknown.error).toContain('Unknown agent adapter')

    const testMissingRes = await fetch(`${baseUrl}/api/agents/test`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    expect(testMissingRes.status).toBe(400)

    // Custom agent cleanup
    expect(await removeCustomAgentAdapter('test-stdio')).toBe(true)
  })

  it('discovers user-installed CLIs in ~/.local/bin and NVM bins even under minimal GUI/LaunchAgent PATH', async () => {
    if (process.platform === 'win32') return
    const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-gui-path-home-'))
    try {
      const localBin = path.join(fakeHome, '.local', 'bin')
      const nvmOld = path.join(fakeHome, '.nvm', 'versions', 'node', 'v20.10.0', 'bin')
      const nvmNew = path.join(fakeHome, '.nvm', 'versions', 'node', 'v24.21.0', 'bin')
      await fs.mkdir(localBin, { recursive: true })
      await fs.mkdir(nvmOld, { recursive: true })
      await fs.mkdir(nvmNew, { recursive: true })

      const fakeAgy = path.join(localBin, 'mock-agy-cli')
      const fakeClaudeOld = path.join(nvmOld, 'mock-claude-cli')
      const fakeClaudeNew = path.join(nvmNew, 'mock-claude-cli')
      await fs.writeFile(fakeAgy, '#!/bin/sh\necho agy\n', { mode: 0o755 })
      await fs.writeFile(fakeClaudeOld, '#!/bin/sh\necho old\n', { mode: 0o755 })
      await fs.writeFile(fakeClaudeNew, '#!/bin/sh\necho new\n', { mode: 0o755 })

      const searchDirs = await getAugmentedSearchPaths({
        envPath: '/usr/bin:/bin',
        homeDir: fakeHome,
      })
      expect(searchDirs).toContain(localBin)
      expect(searchDirs.indexOf(nvmNew)).toBeGreaterThanOrEqual(0)
      expect(searchDirs.indexOf(nvmNew)).toBeLessThan(searchDirs.indexOf(nvmOld))

      expect(await resolveExecutable('mock-agy-cli', { envPath: '/usr/bin:/bin', homeDir: fakeHome })).toBe(fakeAgy)
      expect(await resolveExecutable('mock-claude-cli', { envPath: '/usr/bin:/bin', homeDir: fakeHome })).toBe(
        fakeClaudeNew,
      )
    } finally {
      await fs.rm(fakeHome, { recursive: true, force: true }).catch(() => {})
    }
  })

  it('enforces strict CORS origin allowlisting, HTTP 413 body limits, HTTP 400 validation, and Codex/Claude sandbox parity', async () => {
    const allowedExtId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const strangerExtId = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    const allowSet = new Set([allowedExtId])

    // 1. Pure CORS origin parser rejects prefix spoofs and unknown extensions
    expect(isAllowedCorsOrigin('http://127.0.0.1:19888', allowSet)).toBe(true)
    expect(isAllowedCorsOrigin('http://localhost:3000', allowSet)).toBe(true)
    expect(isAllowedCorsOrigin('http://[::1]:8080', allowSet)).toBe(true)
    expect(isAllowedCorsOrigin(`chrome-extension://${allowedExtId}`, allowSet)).toBe(true)

    expect(isAllowedCorsOrigin('http://localhost.evil.com', allowSet)).toBe(false)
    expect(isAllowedCorsOrigin('http://127.0.0.1.attacker.io', allowSet)).toBe(false)
    expect(isAllowedCorsOrigin('https://evil.example.com', allowSet)).toBe(false)
    expect(isAllowedCorsOrigin(`chrome-extension://${strangerExtId}`, allowSet)).toBe(false)
    expect(isAllowedCorsOrigin('chrome-extension://not-a-valid-ext-id', allowSet)).toBe(false)
    expect(isAllowedCorsOrigin('javascript:alert(1)', allowSet)).toBe(false)

    // 2. Live Daemon HTTP enforcement: strict CORS + 413 Payload Too Large + 400 Invalid JSON / Adapter
    const boundedDaemon = new BrowserPilotDaemon()
    const boundedCfg = await boundedDaemon.start({
      port: 0,
      persistRuntime: false,
      maxBodyBytes: 512,
      allowedExtensionIds: [allowedExtId],
    })
    const boundedUrl = `http://${boundedCfg.host}:${boundedCfg.port}`
    try {
      const spoofCors = await fetch(`${boundedUrl}/api/health`, {
        headers: {
          Authorization: `Bearer ${boundedCfg.token}`,
          Origin: 'http://localhost.evil.com',
        },
      })
      expect(spoofCors.status).toBe(200)
      expect(spoofCors.headers.get('access-control-allow-origin')).toBeNull()

      const strangerExtCors = await fetch(`${boundedUrl}/api/health`, {
        headers: {
          Authorization: `Bearer ${boundedCfg.token}`,
          Origin: `chrome-extension://${strangerExtId}`,
        },
      })
      expect(strangerExtCors.headers.get('access-control-allow-origin')).toBeNull()

      const validExtCors = await fetch(`${boundedUrl}/api/health`, {
        headers: {
          Authorization: `Bearer ${boundedCfg.token}`,
          Origin: `chrome-extension://${allowedExtId}`,
        },
      })
      expect(validExtCors.headers.get('access-control-allow-origin')).toBe(`chrome-extension://${allowedExtId}`)
      expect(validExtCors.headers.get('vary')).toBe('Origin')

      // Oversized payload hits 413 on both Daemon REST API and mounted /mcp
      const bigBody = JSON.stringify({ domain: 'example.com', key: 'k', value: 'x'.repeat(1024) })
      const tooBigApi = await fetch(`${boundedUrl}/api/memory`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${boundedCfg.token}`, 'Content-Type': 'application/json' },
        body: bigBody,
      })
      expect(tooBigApi.status).toBe(413)

      const tooBigMcp = await fetch(`${boundedUrl}/mcp`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${boundedCfg.token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: bigBody,
      })
      expect(tooBigMcp.status).toBe(413)

      // Malformed JSON returns 400 (not 500)
      const badJson = await fetch(`${boundedUrl}/api/memory`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${boundedCfg.token}`, 'Content-Type': 'application/json' },
        body: '{invalid-json',
      })
      expect(badJson.status).toBe(400)

      // Invalid adapter spec returns 400
      const badAdapter = await fetch(`${boundedUrl}/api/agents`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${boundedCfg.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: '../bad id', protocol: 'stdio', command: 'echo' }),
      })
      expect(badAdapter.status).toBe(400)

      const badCmdAdapter = await fetch(`${boundedUrl}/api/agents`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${boundedCfg.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'bad-cmd', protocol: 'stdio', command: 'echo\nrm -rf /' }),
      })
      expect(badCmdAdapter.status).toBe(400)
    } finally {
      await boundedDaemon.stop()
    }

    // 3. Standalone Streamable HTTP MCP server also enforces maxBodyBytes with 413
    const boundedMcp = await startMcpHttpServer({
      httpHost: '127.0.0.1',
      httpPort: 0,
      httpToken: 'mcp-limit-tok',
      maxBodyBytes: 256,
    })
    try {
      const overRes = await fetch(boundedMcp.url, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer mcp-limit-tok',
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { pad: 'y'.repeat(512) } }),
      })
      expect(overRes.status).toBe(413)
    } finally {
      await boundedMcp.close()
    }

    // 4. Codex & Claude JSONL argument builder enforces browser-only sandbox parity
    const daemonInfo = {
      daemonHttpUrl: 'http://127.0.0.1:19888',
      daemonToken: 'tok_test',
      mcpHttpUrl: 'http://127.0.0.1:19888/mcp',
    }
    const codexSpec = BUILTIN_AGENT_ADAPTERS.find((a) => a.id === 'codex-cli')!
    const claudeSpec = BUILTIN_AGENT_ADAPTERS.find((a) => a.id === 'claude-code')!

    const codexSafeArgs = buildJsonlSpawnArgs({
      spec: codexSpec,
      req: { prompt: 'Inspect page', allowLocalTools: false },
      prompt: 'Inspect page',
      cwd: '/tmp',
      daemonInfo,
    })
    expect(codexSafeArgs).toContain('sandbox_mode="read-only"')
    expect(codexSafeArgs).toContain('approval_policy="never"')
    expect(codexSafeArgs).toContain('mcp_servers.browserpilot.url="http://127.0.0.1:19888/mcp"')
    expect(codexSafeArgs.indexOf('sandbox_mode="read-only"')).toBeLessThan(codexSafeArgs.indexOf('exec'))

    const codexResumeArgs = buildJsonlSpawnArgs({
      spec: codexSpec,
      req: { prompt: 'Follow up', sessionId: 'th_123', allowLocalTools: false, model: 'gpt-5' },
      prompt: 'Follow up',
      cwd: '/tmp',
      daemonInfo,
    })
    expect(codexResumeArgs).toContain('sandbox_mode="read-only"')
    expect(codexResumeArgs).toContain('model="gpt-5"')
    expect(codexResumeArgs.slice(-5)).toEqual(['exec', 'resume', 'th_123', '--json', 'Follow up'])

    const codexLocalArgs = buildJsonlSpawnArgs({
      spec: codexSpec,
      req: { prompt: 'Edit workspace', allowLocalTools: true },
      prompt: 'Edit workspace',
      cwd: '/tmp',
      daemonInfo,
    })
    expect(codexLocalArgs).not.toContain('sandbox_mode="read-only"')
    expect(codexLocalArgs).toContain('sandbox_mode="danger-full-access"')

    const codexAskArgs = buildJsonlSpawnArgs({
      spec: codexSpec,
      req: { prompt: 'Edit workspace safely', permissionMode: 'ask' },
      prompt: 'Edit workspace safely',
      cwd: '/tmp',
      daemonInfo,
    })
    expect(codexAskArgs).toContain('sandbox_mode="workspace-write"')
    expect(codexAskArgs).toContain('approval_policy="never"')

    const claudeSafeArgs = buildJsonlSpawnArgs({
      spec: claudeSpec,
      req: { prompt: 'Inspect page', allowLocalTools: false },
      prompt: 'Inspect page',
      cwd: '/tmp',
      daemonInfo,
      tempMcpPath: '/tmp/bp-mcp.json',
    })
    expect(claudeSafeArgs).toContain('--strict-mcp-config')
    expect(claudeSafeArgs).toContain('--allowedTools')
    expect(claudeSafeArgs).toContain('mcp__browserpilot__*')
    expect(claudeSafeArgs).toContain('--disallowedTools')

    const claudeAskArgs = buildJsonlSpawnArgs({
      spec: claudeSpec,
      req: { prompt: 'Edit workspace', permissionMode: 'ask' },
      prompt: 'Edit workspace',
      cwd: '/tmp',
      daemonInfo,
      tempMcpPath: '/tmp/bp-mcp.json',
    })
    expect(claudeAskArgs).not.toContain('--strict-mcp-config')
    expect(claudeAskArgs).toContain('--permission-mode')
    expect(claudeAskArgs).toContain('acceptEdits')

    const claudeAutoArgs = buildJsonlSpawnArgs({
      spec: claudeSpec,
      req: { prompt: 'Run full auto', permissionMode: 'auto' },
      prompt: 'Run full auto',
      cwd: '/tmp',
      daemonInfo,
      tempMcpPath: '/tmp/bp-mcp.json',
    })
    expect(claudeAutoArgs).toContain('--permission-mode')
    expect(claudeAutoArgs).toContain('bypassPermissions')
  })

  it('serializes concurrent JSON persistence writes (site memory, schedules, trusted domains) with zero lost updates', async () => {
    // 1. Concurrent setSiteMemory writes
    await Promise.all(
      Array.from({ length: 25 }, (_, i) => setSiteMemory('concurrent.example.com', `k_${i}`, `val_${i}`)),
    )
    const mem = await getSiteMemory('concurrent.example.com')
    expect(Object.keys(mem)).toHaveLength(25)
    for (let i = 0; i < 25; i++) {
      expect(mem[`k_${i}`]?.value).toBe(`val_${i}`)
    }

    // 2. Concurrent schedule additions & toggles
    const addedTasks = await Promise.all(
      Array.from({ length: 15 }, (_, i) =>
        addSchedule({ name: `concurrent-job-${i}`, every: '1h', code: `return ${i}` }),
      ),
    )
    await Promise.all(addedTasks.slice(0, 5).map((t) => toggleSchedule(t.id, false)))
    const allSchedules = await listSchedules()
    for (let i = 0; i < 15; i++) {
      const found = allSchedules.find((s) => s.name === `concurrent-job-${i}`)
      expect(found).toBeTruthy()
      expect(found?.enabled).toBe(i >= 5)
    }

    // 3. Concurrent trusted domain additions
    await Promise.all(
      Array.from({ length: 15 }, (_, i) => addTrustedDomain(`sub${i}.trusted.example.com`)),
    )
    const trusted = await listTrustedDomains()
    for (let i = 0; i < 15; i++) {
      expect(trusted).toContain(`sub${i}.trusted.example.com`)
    }

    // 4. Atomic writes leave zero leftover *.tmp files in BROWSERPILOT_HOME
    const homeEntries = await fs.readdir(tempHome)
    expect(homeEntries.filter((f) => f.endsWith('.tmp'))).toEqual([])
  })
})
