import { findTestChrome } from '../../../scripts/test-chrome.js'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { launchManagedBrowser } from '../src/cli/launch.js'

describe('managed browser profile ownership', () => {
  it('does not let temporary cleanup delete caller-owned profiles after a failed launch', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-owned-profile-'))
    try {
      const marker = path.join(dir, 'owned.txt')
      await fs.writeFile(marker, 'keep')
      const result = launchManagedBrowser({ chromePath: process.execPath, headless: true, profileDir: dir, ephemeral: true })
      await expect(result).rejects.toThrow(/ephemeral.*profile/i)
      expect(await fs.readFile(marker, 'utf8')).toBe('keep')
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })

  it.skipIf(!findTestChrome())('isolates macOS keychain access and waits for ephemeral Chrome to exit before cleanup', async () => {
    const browser = await launchManagedBrowser({ headless: true, ephemeral: true })
    try {
      expect(browser.process.spawnargs.includes('--use-mock-keychain')).toBe(process.platform === 'darwin')
    } finally {
      await browser.close()
    }
    expect(browser.process.exitCode !== null || browser.process.signalCode !== null).toBe(true)
    await expect(fs.stat(browser.profileDir)).rejects.toMatchObject({ code: 'ENOENT' })
    await browser.close()
  }, 15_000)
})
