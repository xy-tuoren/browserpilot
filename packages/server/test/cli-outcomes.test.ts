import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { BrowserPilotDaemon } from '../src/daemon.js'
import { TOOL_DEFINITIONS } from '../src/tools.js'
import { checkDemoPage } from '../src/cli/demo.js'
import { startDemoSite } from '../src/demo-page.js'
import { runCli } from './helpers/cli.js'

// Multi-command cases launch several fresh Node processes. Keep the helper's
// per-command deadline, but allow for their combined startup time on Windows CI.
describe('CLI outcomes with a running daemon and no connected browser', { timeout: 15_000 }, () => {
  const daemon = new BrowserPilotDaemon()
  let home: string
  beforeAll(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-cli-outcomes-'))
    vi.stubEnv('BROWSERPILOT_HOME', home)
    vi.stubEnv('HOME', home)
    vi.stubEnv('USERPROFILE', home)
    await daemon.start({ port: 0 })
  })
  afterAll(async () => {
    await daemon.stop()
    vi.unstubAllEnvs()
    if (home) await fs.rm(home, { recursive: true, force: true })
  })

  it('provides focused command help and a short starting path without connecting', async () => {
    const fresh = path.join(home, 'help-only')
    const overview = await runCli(fresh, ['--help'])
    expect(overview.stdout.trim().split('\n').length).toBeLessThan(26)
    expect(overview.stdout).toContain('doctor --smoke')
    const details = await runCli(fresh, ['click', '--help', '--lang', 'zh'])
    expect(details.stdout).toContain('browserpilot click')
    expect(details.stdout).toContain('--json')
    expect(details.stdout).toContain('--strict')
    expect(details.stdout).toContain('示例')
    expect(details.stdout).not.toContain('browserpilot setup')
    expect((await runCli(fresh, ['help', 'click', '--lang', 'zh'])).stdout).toBe(details.stdout)
    expect((await runCli(fresh, ['help', 'batch'])).stdout).toContain('--resume-from')
    expect((await runCli(fresh, ['--help', '--all'])).stdout).toContain('browserpilot record-actions')
    await expect(fs.stat(fresh)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('keeps machine output parseable on invalid input and private shortcut listings', async () => {
    for (const args of [['snapshot', '--tab', 'bad'], ['clik'], ['ask', 'example', '--permission-mode', 'invalid'],
      ['codegen', '--duration', '1']]) {
      const result = await runCli(home, [...args, '--json'])
      expect(result.code).toBe(1)
      expect(JSON.parse(result.stdout)).toMatchObject({ status: 'rejected', next: 'fix_request' })
    }
    const stored = await runCli(home, ['shortcut', 'save', 'preview', '--code', 'return "private-script"', '--json'])
    expect(JSON.parse(stored.stdout)).toMatchObject({ status: 'completed', shortcut: { name: 'preview' } })
    const list = await runCli(home, ['shortcut', 'list', '--json'])
    expect(JSON.parse(list.stdout)).toMatchObject({ status: 'observed', shortcuts: [{ name: 'preview' }] })
    expect(stored.stdout + list.stdout).not.toContain('private-script')
  })

  it('reports the same next step for offline observation, navigation and actions in machine mode', async () => {
    for (const args of [['tabs'], ['snapshot'], ['click', '#submit'], ['wait', '--selector', '#status'],
      ['open', 'https://example.test'], ['activate', '6'], ['bookmarks', 'tree']]) {
      const result = await runCli(home, [...args, '--json'])
      expect(result.code).toBe(1)
      expect(JSON.parse(result.stdout)).toMatchObject({
        status: 'rejected', reason: 'browser_not_connected', next: 'connect_browser',
      })
    }
  })

  it('reports a failed agent probe consistently in text and JSON output', async () => {
    const args = ['agents', 'test', 'missing-test-adapter']
    const plain = await runCli(home, args)
    const json = await runCli(home, [...args, '--json'])
    expect(plain.code).toBe(1)
    expect(JSON.parse(json.stdout)).toMatchObject({ ok: false, error: expect.stringContaining('Unknown agent') })
    expect(json.code).toBe(plain.code)
  })

  it('exits unsuccessfully when the agent stream reports an error after HTTP 200', async () => {
    const result = await runCli(home, ['ask', 'local test', '--agent', 'missing-test-adapter'])
    expect(result.stderr).toContain('Unknown agent')
    expect(result.code).toBe(1)
  })

  it('does not announce recording when the recorder could not start', async () => {
    const result = await runCli(home, ['codegen', '--duration', '0.2'])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('No browser connected')
    expect(result.stderr).not.toContain('Recording browser interactions')
  })

  it('previews setup without creating files or changing an existing config or printing credentials', async () => {
    const fresh = path.join(home, 'new-home')
    const first = await runCli(fresh, ['setup', '--dry-run', '--lang', 'zh'])
    expect(first.code, first.stderr).toBe(0)
    await expect(fs.stat(fresh)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(first.stdout).toMatch(/预览|预演/)
    expect(first.stdout).toContain('Chrome 应用商店')
    expect(first.stdout).not.toContain('开启开发者模式')
    const manualPreview = await runCli(fresh, ['setup', '--dry-run', '--unpacked', '--lang', 'zh'])
    expect(manualPreview.stdout).toContain('加载已解压的扩展程序')
    const asJson = await runCli(fresh, ['setup', '--dry-run', '--json'])
    expect(JSON.parse(asJson.stdout)).toMatchObject({ dryRun: true, extension: { channel: 'store' }, nextStep: 'browserpilot setup' })
    await expect(fs.stat(fresh)).rejects.toMatchObject({ code: 'ENOENT' })
    const file = path.join(home, 'daemon.json')
    const original = await fs.readFile(file, 'utf8')
    const token = JSON.parse(original).token
    const before = (await fs.stat(file)).mtimeMs
    for (const lang of ['zh', 'en']) {
      const preview = await runCli(home, ['setup', '--dry-run', '--lang', lang])
      expect(preview.stdout.includes(token)).toBe(false)
      expect(preview.stdout).toContain('browserpilot doctor --smoke')
      expect(preview.stdout).toContain(lang === 'zh' ? '运行本地示例' : 'Run local demo')
      expect(preview.stdout.trim().split('\n').length).toBeLessThan(20)
    }
    expect((await fs.stat(file)).mtimeMs).toBe(before)
    expect(await fs.readFile(file, 'utf8')).toEqual(original)
    const manual = await runCli(home, ['setup', '--dry-run', '--show-token'])
    expect(manual.stdout.includes(token)).toBe(true)
    expect((await fs.stat(file)).mtimeMs).toBe(before)
  })

  it('opts the local demo out of automatic translation so the smoke check can read the exact labels', async () => {
    const site = await startDemoSite('en', 'smoke')
    try {
      const html = await (await fetch(site.url)).text()
      expect(html).toMatch(/<html [^>]*translate="no"/)
      expect(html).toContain('<meta name="google" content="notranslate">')
      expect(html).toContain(`<title>${site.title}</title>`)
      expect(html).toContain(site.pendingLabel)
    } finally {
      site.close()
    }
  })

  it('rejects a stale snapshot even when the demo tab has the correct URL and title', async () => {
    const calls: string[] = []
    const result = await checkDemoPage({
      async callTool(name, args) {
        calls.push(name)
        expect(args?.clientId).toBe('selected')
        if (name === 'browser_open_tab') return {
          meta: { tabId: 45, title: 'BrowserPilot Demo', url: args?.url }, content: [],
        }
        expect(args?.tabId).toBe(45)
        return { content: [{ type: 'text', text: 'Pending orders · old' }] }
      },
    }, 'selected')
    expect(calls).toEqual(['browser_open_tab', 'browser_snapshot', 'browser_close_tab'])
    expect(result.status).toBe('failed')
  })

  it('keeps doctor diagnostic mode and provides a failing readiness check without a browser', async () => {
    const basic = await runCli(home, ['doctor', '--json'])
    expect(basic.code).toBe(0)
    expect(JSON.parse(basic.stdout)).toMatchObject({ ready: false, stage: 'connect-browser', connectedBrowsers: 0 })
    const check = await runCli(home, ['doctor', '--check', '--json', '--lang', 'zh'])
    expect(check.code).toBe(1)
    expect(JSON.parse(check.stdout)).toMatchObject({ daemonRunning: true, nextStep: expect.stringMatching(/扩展|setup/) })
    const fresh = path.join(home, 'missing')
    const info = await runCli(fresh, ['doctor', '--smoke', '--json'])
    expect(info.code).toBe(1)
    expect(JSON.parse(info.stdout)).toMatchObject({ ready: false, stage: 'setup', nextStep: expect.stringContaining('browserpilot setup') })
    await expect(fs.stat(fresh)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('ships both local quickstarts with working package-relative links', async () => {
    const root = path.resolve(import.meta.dirname, '..')
    const manifest = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'))
    for (const name of ['README.md', 'README.zh-CN.md', 'CHANGELOG.md', 'LICENSE']) {
      expect(manifest.files).toContain(name)
      await fs.access(path.join(root, name))
    }
    for (const name of ['README.md', 'README.zh-CN.md']) {
      const doc = await fs.readFile(path.join(root, name), 'utf8')
      expect(doc).toContain(name === 'README.md' ? 'Run local demo' : '运行本地示例')
      for (const [, link] of doc.matchAll(/\]\((?!https?:\/\/|#)([^)]+)\)/g)) {
        await fs.access(path.join(root, link))
      }
    }
  })

  it('ships the installable skill beside its complete reference and keeps a readable CLI version', async () => {
    const doc = await runCli(home, ['skill'])
    const directory = (await runCli(home, ['skill', '--path'])).stdout.trim()
    expect(path.isAbsolute(directory)).toBe(true)
    const skill = await fs.readFile(path.join(directory, 'SKILL.md'), 'utf8')
    const reference = await fs.readFile(path.join(directory, 'REFERENCE.md'), 'utf8')
    expect(skill).toMatch(/^---\r?\nname: browserpilot/)
    expect(skill).toContain('REFERENCE.md')
    expect(doc.stdout).toMatch(/^# BrowserPilot/)
    expect((await runCli(home, ['skill', '--raw'])).stdout).toBe(skill)
    expect((await runCli(home, ['skill', '--reference'])).stdout).toBe(reference)
    for (const tool of TOOL_DEFINITIONS) expect(reference).toContain('`' + tool.name + '`')
  })

  it('marks an interrupted action or agent stream as unknown and never repeats the write', async () => {
    const isolated = await fs.mkdtemp(path.join(home, 'interrupted-'))
    let calls = 0
    const server = http.createServer((req, res) => {
      if (req.url === '/api/health') res.end(JSON.stringify({ ok: true }))
      else if (req.url === '/api/targets/resolve') res.end(JSON.stringify({ clientId: 'ext_01010101', tabId: 7 }))
      else if (req.url === '/api/agent/chat') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.end('data: {"type":"delta","text":"partial","runId":"r1"}\n\n')
      } else if (req.url === '/api/tool') {
        calls++
        res.end('{"content":')
      } else res.writeHead(404).end()
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const cfg = { port: (server.address() as { port: number }).port, host: '127.0.0.1', token: 'test' }
      await fs.writeFile(path.join(isolated, 'daemon.json'), JSON.stringify(cfg))
      const file = path.join(isolated, 'steps.json')
      await fs.writeFile(file, JSON.stringify([{ action: 'click', target: '#save' }, { action: 'click', target: '#next' }]))
      const ask = await runCli(isolated, ['ask', 'local test'])
      expect(ask).toMatchObject({ code: 1, stdout: 'partial', stderr: expect.stringMatching(/unknown.*check the page/i) })
      const flow = await runCli(isolated, ['run', file])
      expect(flow).toMatchObject({ code: 1, stderr: expect.stringMatching(/step 1\/2.*unknown.*check the page/i) })
      expect(flow.stdout).not.toContain('passed')
      expect(calls).toBe(1)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
