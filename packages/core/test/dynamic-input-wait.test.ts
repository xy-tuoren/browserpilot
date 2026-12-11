import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { TabCDPSession } from '../src/cdp-client.js'
import { PageController } from '../src/page-controller.js'
import { SnapshotEngine } from '../src/snapshot.js'
import { DirectCDPTransport } from '../src/transport.js'
import { waitForFunction, waitForSelector, waitForText } from '../src/wait.js'

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const candidates = [
  process.env.BROWSERPILOT_CHROME_BIN,
  path.join(os.homedir(), 'Library/Caches/ms-playwright/chromium-1248/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'),
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean) as string[]

describe('dynamic input and frame waits (isolated Chromium)', () => {
  let chrome: ChildProcess | undefined
  let profile: string | undefined
  let server: http.Server | undefined
  let transport: DirectCDPTransport | undefined
  let session: TabCDPSession
  let page: PageController
  let origin: string
  let frameOrigin: string

  beforeAll(async () => {
    let executable: string | undefined
    for (const candidate of candidates) {
      if (await fs.access(candidate).then(() => true, () => false)) {
        executable = candidate
        break
      }
    }
    if (!executable) throw new Error('A Chrome executable is required for this regression suite')
    server = http.createServer((req, res) => {
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      if (req.url === '/ready') {
        res.end('<button id="ready">Ready</button><script>window.ready = true</script>')
      } else if (req.url === '/pending') {
        res.end('<p>Pending</p><script>window.ready = false</script>')
      } else if (req.url === '/frames') {
        // Main-document matches must never satisfy a wait scoped to the child.
        res.end(`<button id="ready">Ready</button><script>window.ready = true</script><iframe id="child" src="${frameOrigin}/pending"></iframe>`)
      } else {
        res.end(`<!doctype html><html><body>
          <input id="remount"><input id="forever"><input id="append" value="Ada">
          <input id="append-lost" value="Ada"><input id="preserved"><input id="clear-remount" value="Old"><input id="decoy" value="Untouched">
          <input id="focus"><input id="reject"><input id="plain" value="Ada">
          <input id="phone"><input id="upper"><input id="date" type="date">
          <input id="number" type="number"><div id="editor" contenteditable="true">Old text</div>
          <script>
            window.inputEvents = {}; window.remounts = 0;
            document.addEventListener('input', event => {
              const input = event.target;
              window.inputEvents[input.id] = (window.inputEvents[input.id] || 0) + 1;
              if ((input.id === 'remount' && window.remounts++ === 0) || input.id === 'forever' || input.id === 'append' || input.id === 'append-lost' || input.id === 'preserved') {
                const replacement = input.cloneNode(true);
                replacement.value = input.id === 'append' || input.id === 'preserved' ? input.value : input.id === 'append-lost' ? 'Ada' : '';
                input.replaceWith(replacement); replacement.focus();
              }
              if (input.id === 'clear-remount' && window.inputEvents[input.id] === 1) {
                const replacement = input.cloneNode(true); replacement.value = '';
                input.replaceWith(replacement); document.querySelector('#decoy').focus();
              }
              if (input.id === 'reject') input.value = '';
              if (input.id === 'phone') input.value = input.value.replace(/\\D/g, '').replace(/(\\d{3})(?=\\d)/, '$1-');
              if (input.id === 'upper') input.value = input.value.toUpperCase();
            });
            document.querySelector('#focus').addEventListener('focus', function () {
              const replacement = this.cloneNode(true); this.replaceWith(replacement); replacement.focus();
            }, { once: true });
          </script></body></html>`)
      }
    })
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve))
    const port = (server.address() as { port: number }).port
    origin = `http://127.0.0.1:${port}`
    frameOrigin = `http://localhost:${port}`
    profile = await fs.mkdtemp(path.join(os.tmpdir(), 'browserpilot-dynamic-input-wait-'))
    chrome = spawn(executable, [
      '--headless=new', '--no-sandbox', '--no-first-run', '--no-default-browser-check',
      '--disable-background-networking', '--site-per-process', '--window-size=1200,800',
      '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
    ], { stdio: 'ignore' })
    let debugPort: string | undefined
    for (let i = 0; i < 100; i++) {
      debugPort = await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')
        .then((text) => text.split('\n')[0], () => undefined)
      if (debugPort) break
      await delay(100)
    }
    if (!debugPort) throw new Error('Isolated Chrome did not expose a debugging port')
    transport = await DirectCDPTransport.connect(`http://127.0.0.1:${debugPort}`)
    const tab = await transport.createTab({ url: 'about:blank' })
    await transport.attachTab(tab.tabId)
    session = new TabCDPSession(transport, tab.tabId)
    await session.ensureBaseDomains()
    page = new PageController(session, new SnapshotEngine())
  }, 20_000)

  beforeEach(async () => {
    await page.navigate(`${origin}/inputs`, { waitUntil: 'load' })
  })

  afterAll(async () => {
    session?.dispose()
    await transport?.close()
    if (chrome && chrome.exitCode === null) {
      const exited = new Promise<void>((resolve) => chrome!.once('exit', () => resolve()))
      chrome.kill('SIGTERM')
      await Promise.race([exited, delay(2_000)])
      if (chrome.exitCode === null && chrome.signalCode === null) {
        chrome.kill('SIGKILL')
        await exited
      }
    }
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()))
    if (profile) await fs.rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {})
  })

  it('refills a control remounted by its input handler', async () => {
    await page.fill('#remount', 'expected', { timeoutMs: 1_500 })
    expect(await page.evaluate('document.querySelector("#remount").value')).toBe('expected')
  })

  it('fails after bounded remounts instead of reporting an empty field as filled', async () => {
    await expect(page.fill('#forever', 'expected', { timeoutMs: 1_000 })).rejects.toThrow(/changed|detached|remount/i)
    expect(await page.evaluate('document.querySelector("#forever").value')).toBe('')
    expect(await page.evaluate<number>('window.inputEvents.forever')).toBeLessThanOrEqual(3)
  })

  it('accepts an edit preserved by a remount without sending it twice', async () => {
    await page.fill('#append', ' Lovelace', { clear: false })
    expect(await page.evaluate('document.querySelector("#append").value')).toBe('Ada Lovelace')
    expect(await page.evaluate('window.inputEvents.append')).toBe(1)
    await page.fill('#preserved', 'expected')
    expect(await page.evaluate('document.querySelector("#preserved").value')).toBe('expected')
    expect(await page.evaluate('window.inputEvents.preserved')).toBe(1)
  })

  it('does not replay an append when a remount loses the inserted text', async () => {
    await expect(page.fill('#append-lost', ' Lovelace', { clear: false })).rejects.toThrow(/append|changed/i)
    expect(await page.evaluate('document.querySelector("#append-lost").value')).toBe('Ada')
    expect(await page.evaluate('window.inputEvents["append-lost"]')).toBe(1)
  })

  it('does not type into a different field when clearing remounts the target and transfers focus', async () => {
    await page.fill('#clear-remount', 'expected')
    expect(await page.evaluate('document.querySelector("#clear-remount").value')).toBe('expected')
    expect(await page.evaluate('document.querySelector("#decoy").value')).toBe('Untouched')
  })

  it('recovers a focus remount and rejects an input handler that discards the requested value', async () => {
    await page.fill('#focus', 'focused')
    expect(await page.evaluate('document.querySelector("#focus").value')).toBe('focused')
    await expect(page.fill('#reject', 'discarded')).rejects.toThrow(/verify|accept|value/i)
    await expect(page.fill('#reject', '---')).rejects.toThrow(/verify|accept|value/i)
    await page.evaluate(`document.getElementById('upper').type = 'password'`)
    await expect(page.fill('#upper', 'MixedCase')).rejects.toThrow(/verify|accept|value/i)
  })

  it('preserves masks, case formatters, ordinary append, and native input types', async () => {
    await page.fill('#plain', ' Lovelace', { clear: false })
    await page.fill('#phone', '1234567')
    await page.fill('#phone', '89', { clear: false })
    await page.fill('#upper', 'mixedCase')
    await page.fill('#date', '2026-11-29')
    await page.fill('#number', '42.5')
    expect(await page.evaluate('Object.fromEntries(["plain","phone","upper","date","number"].map(id => [id, document.getElementById(id).value]))')).toEqual({
      plain: 'Ada Lovelace', phone: '123-456789', upper: 'MIXEDCASE', date: '2026-11-29', number: '42.5',
    })
  })

  it('preserves contenteditable replacement, append, and empty clearing', async () => {
    await page.fill('#editor', 'New text')
    await page.fill('#editor', ' plus', { clear: false })
    expect(await page.evaluate('document.querySelector("#editor").innerText')).toBe('New text plus')
    await page.fill('#editor', '')
    expect(await page.evaluate('document.querySelector("#editor").innerText.trim()')).toBe('')
    await page.evaluate(`document.getElementById('editor').oninput = function () { this.textContent = '' }`)
    await expect(page.fill('#editor', '  ')).rejects.toThrow(/verify|accept|value/i)
  })

  it.each(['text', 'selector', 'function'] as const)('re-resolves the frame while waiting for %s across navigation', async (kind) => {
    await page.navigate(`${origin}/frames`, { waitUntil: 'load' })
    const oldFrame = await session.resolveFrame('#child')
    expect(oldFrame?.contextId).toBeDefined()
    await page.evaluate(`setTimeout(() => { document.querySelector('#child').src = ${JSON.stringify(frameOrigin + '/ready')}; }, 180)`)
    if (kind === 'text') await waitForText(session, 'Ready', { frame: '#child', timeoutMs: 4_000 })
    if (kind === 'selector') await waitForSelector(session, '#ready', { frame: '#child', timeoutMs: 4_000 })
    if (kind === 'function') await waitForFunction(session, 'window.ready === true', { frame: '#child', timeoutMs: 4_000 })
    expect((await session.resolveFrame('#child'))?.url).toBe(`${frameOrigin}/ready`)
  }, 15_000)

  it('waits for a frame that is not present yet without matching the parent document', async () => {
    await page.navigate(`${origin}/frames`, { waitUntil: 'load' })
    await page.evaluate(`document.querySelector('#child').remove(); setTimeout(() => { const frame = document.createElement('iframe'); frame.id = 'child'; frame.src = ${JSON.stringify(frameOrigin + '/ready')}; document.body.append(frame); }, 180)`)
    await waitForText(session, 'Ready', { frame: '#child', timeoutMs: 4_000 })
    expect((await session.resolveFrame('#child'))?.url).toBe(`${frameOrigin}/ready`)
  }, 15_000)

  it('follows an iframe owner that is removed and replaced during the wait', async () => {
    await page.navigate(`${origin}/frames`, { waitUntil: 'load' })
    const before = await session.resolveFrame('#child')
    await page.evaluate(`setTimeout(() => { document.querySelector('#child').remove(); setTimeout(() => { const frame = document.createElement('iframe'); frame.id = 'child'; frame.src = ${JSON.stringify(frameOrigin + '/ready')}; document.body.append(frame); }, 150); }, 120)`)
    await waitForFunction(session, 'window.ready === true', { frame: '#child', timeoutMs: 4_000 })
    expect((await session.resolveFrame('#child'))?.frameId).not.toBe(before?.frameId)
  }, 15_000)

  it('uses the requested timeout for a missing frame instead of failing immediately', async () => {
    const started = Date.now()
    await expect(waitForSelector(session, '#ready', { frame: '#missing', timeoutMs: 250 })).rejects.toThrow(/Timed out after 250ms/)
    expect(Date.now() - started).toBeGreaterThanOrEqual(230)
    expect(Date.now() - started).toBeLessThan(3_000)
  }, 15_000)
})
