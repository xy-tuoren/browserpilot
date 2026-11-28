import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { BUILTIN_AGENT_ADAPTERS, buildJsonlSpawnArgs, restrictCodexMcpServers } from '../src/agent/index.js'

describe('review: browser-only Codex tool access', () => {
  let dir: string
  let fixture: string
  const spec = BUILTIN_AGENT_ADAPTERS.find((adapter) => adapter.id === 'codex-cli')!
  const daemonInfo = { daemonHttpUrl: 'http://127.0.0.1:1', mcpHttpUrl: 'http://127.0.0.1:1/mcp', daemonToken: 'scoped-test-token' }

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-codex-policy-'))
    fixture = path.join(dir, 'codex.mjs')
    await fs.writeFile(fixture, `
      import fs from 'node:fs';
      const args = process.argv.slice(2);
      if (args.slice(-3).join(' ') !== 'mcp list --json') process.exit(2);
      if (!args.includes('features.shell_tool=false')) process.exit(3);
      if (process.env.BROWSERPILOT_DAEMON_TOKEN !== 'scoped-test-token') process.exit(4);
      if (process.env.MCP_FIXTURE === 'failure') { console.error('private-config-secret'); process.exit(5); }
      console.log(process.env.MCP_FIXTURE || JSON.stringify([
        { name: 'browserpilot', enabled: true },
        { name: 'filesystem', enabled: true },
        { name: 'other-local-tools', enabled: true },
      ]));
    `)
  })

  afterAll(async () => { await fs.rm(dir, { recursive: true, force: true }) })

  const buildArgs = (local = false, sessionId?: string) => buildJsonlSpawnArgs({
    spec, req: { prompt: 'Inspect page', allowLocalTools: local, sessionId },
    prompt: 'Inspect page', cwd: dir, daemonInfo,
  })
  const restrict = (args: string[], output?: string, signal = new AbortController().signal) => restrictCodexMcpServers({
    command: process.execPath, args: [fixture, ...args], cwd: dir,
    env: { ...process.env, BROWSERPILOT_DAEMON_TOKEN: 'scoped-test-token', MCP_FIXTURE: output }, signal,
  })

  it.each([undefined, 'saved-session'])('disables native tools and inherited MCP for session %s', async (sessionId) => {
    const args = buildArgs(false, sessionId)
    for (const feature of ['shell_tool', 'unified_exec', 'view_image', 'apps', 'plugins', 'hooks', 'multi_agent', 'code_mode_host', 'computer_use']) {
      expect(args).toContain(`features.${feature}=false`)
    }
    const restricted = await restrict(args)
    expect(restricted).toContain('mcp_servers.filesystem.enabled=false')
    expect(restricted).toContain('mcp_servers.other-local-tools.enabled=false')
    expect(restricted).not.toContain('mcp_servers.browserpilot.enabled=false')
    expect(restricted.indexOf('mcp_servers.filesystem.enabled=false')).toBeLessThan(restricted.indexOf('exec'))
    expect(restricted.slice(restricted.indexOf('exec'))).toEqual(args.slice(args.indexOf('exec')))
  })

  it('keeps local-tool mode free of browser-only restrictions', () => {
    const args = buildArgs(true)
    expect(args).not.toContain('features.shell_tool=false')
    expect(args).not.toContain('sandbox_mode="read-only"')
    expect(args).toContain('mcp_servers.browserpilot.enabled=true')
  })

  it.each(['failure', '{}', '[{"name":"unsafe.name"}]'])('fails closed for unreadable or unexpected MCP config: %s', async (output) => {
    await expect(restrict(buildArgs(), output)).rejects.toThrow(/Cannot (verify|safely restrict)/)
    try { await restrict(buildArgs(), output) } catch (error) {
      expect(String(error)).not.toContain('private-config-secret')
    }
  })

  it('honors cancellation before MCP discovery', async () => {
    await expect(restrict(buildArgs(), undefined, AbortSignal.abort())).rejects.toThrow()
  })
})
