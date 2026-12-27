import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { accessSync, constants, realpathSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const testingBuild = path.join(
  os.homedir(),
  'Library/Caches/ms-playwright/chromium-1248/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
)
const desktopBuilds = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/google-chrome', '/usr/bin/chromium-browser', '/usr/bin/chromium',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
]

/** An explicit test binary always wins. A typo must not launch the user's regular browser. */
export function findTestChrome(extensions = false): string | undefined {
  const configured = process.env.BROWSERPILOT_CHROME_BIN
  const candidates = configured ? [configured] : extensions ? [testingBuild] : [testingBuild, ...desktopBuilds]
  for (const bin of candidates) {
    try {
      accessSync(bin, constants.X_OK)
      return bin
    } catch { /* Try the next installed browser. */ }
  }
  if (process.env.CI === 'true' || process.env.BROWSERPILOT_REQUIRE_BROWSER_TESTS === '1' ||
      (extensions && process.env.BROWSERPILOT_REQUIRE_EXTENSION_E2E === '1')) {
    throw new Error('Chrome for Testing is required. Set BROWSERPILOT_CHROME_BIN to its executable.')
  }
  return undefined
}

function canonicalPath(p: string): string {
  const resolved = path.resolve(p)
  const tail: string[] = []
  let cur = resolved
  const realpathFn = realpathSync.native ?? realpathSync
  while (true) {
    try {
      const real = path.join(realpathFn(cur), ...tail.reverse())
      return process.platform === 'win32' ? real.toLowerCase() : real
    } catch {
      const parent = path.dirname(cur)
      if (parent === cur) return process.platform === 'win32' ? resolved.toLowerCase() : resolved
      tail.push(path.basename(cur))
      cur = parent
    }
  }
}

export function spawnTestChrome(binary: string | undefined, args: string[], options: SpawnOptions = {}): ChildProcess {
  if (!binary) throw new Error('Missing Chrome for Testing. Set BROWSERPILOT_CHROME_BIN.')
  const profiles = args.filter((arg) => arg.startsWith('--user-data-dir='))
  const profile = profiles[0]?.slice('--user-data-dir='.length)
  const relative = profile && path.relative(canonicalPath(os.tmpdir()), canonicalPath(profile))
  if (!relative || profiles.length !== 1 || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('Test Chrome requires a dedicated temporary --user-data-dir.')
  }
  return spawn(binary, [
    '--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    ...(process.platform === 'darwin' ? ['--use-mock-keychain'] : []),
    ...args,
  ], { windowsHide: true, ...options })
}

export async function stopTestChrome(proc?: ChildProcess | null): Promise<void> {
  if (!proc?.pid || proc.exitCode !== null || proc.signalCode !== null) return
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => proc.kill('SIGKILL'), 2_000)
    proc.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
    proc.kill('SIGTERM')
  })
}

/** Activate a real, labelled control in a test page, including closed shadow UI.
 * Never short-circuit a BrowserPilot permission prompt through a JavaScript binding. */
export async function clickTestControl(session: {
  tabId: number
  transport: { send(tabId: number, method: string, params: Record<string, unknown>): Promise<unknown> }
  send<T>(method: string, params?: Record<string, unknown>): Promise<T>
}, label: string, timeout = 5000) {
  const until = Date.now() + timeout
  do {
    const { nodes } = await session.send<{
      nodes: Array<{ name?: { value?: string }; ignored?: boolean; backendDOMNodeId?: number }>
    }>('Accessibility.getFullAXTree')
    const backendNodeId = nodes.find(n => n.name?.value === label && !n.ignored && n.backendDOMNodeId)?.backendDOMNodeId
    if (backendNodeId) {
      await session.send('DOM.scrollIntoViewIfNeeded', { backendNodeId })
      const { model } = await session.send<{ model: { border: number[] } }>('DOM.getBoxModel', { backendNodeId })
      const [x0, y0, , , x1, y1] = model.border
      for (const type of ['mousePressed', 'mouseReleased']) {
        // The automation session itself is locked while waiting for the user.
        await session.transport.send(session.tabId, 'Input.dispatchMouseEvent', {
          type, x: (x0 + x1) / 2, y: (y0 + y1) / 2, button: 'left', clickCount: 1,
        })
      }
      return
    }
    await new Promise(resolve => setTimeout(resolve, 40))
  } while (Date.now() < until)
  throw new Error('Expected visible control ' + label)
}
