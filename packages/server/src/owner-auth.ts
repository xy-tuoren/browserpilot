import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { ensureBrowserPilotHome, getBrowserPilotHomeDir } from './config.js'
import { withFileLock, writeFileAtomic } from './file-store.js'

const execFileAsync = promisify(execFile)

export const OWNER_AUTH_SWIFT_SOURCE = `import CoreGraphics
import Foundation
import LocalAuthentication

func eprint(_ message: String) {
  if let data = (message + "\\n").data(using: .utf8) {
    FileHandle.standardError.write(data)
  }
}

func isOnConsoleSession() -> Bool {
  guard let dict = CGSessionCopyCurrentDictionary() as? [String: Any],
        let onConsole = dict["kCGSSessionOnConsoleKey"] as? Bool else {
    return false
  }
  return onConsole
}

let args = Array(CommandLine.arguments.dropFirst())
if args.isEmpty || args[0] == "--help" || args[0] == "-h" {
  eprint("Usage: browserpilot-owner-auth <reason> | --check-console")
  exit(64)
}

if args[0] == "--check-console" {
  if isOnConsoleSession() {
    exit(0)
  } else {
    eprint("No active interactive macOS GUI console session.")
    exit(2)
  }
}

let reason = args.joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
if reason.isEmpty {
  eprint("Usage: browserpilot-owner-auth <reason>")
  exit(64)
}

if !isOnConsoleSession() {
  eprint("Owner verification unavailable: no active interactive macOS GUI console session (SSH or headless).")
  exit(2)
}

let context = LAContext()
var evalError: NSError?
guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &evalError) else {
  eprint("Owner verification unavailable: \\(evalError?.localizedDescription ?? "LocalAuthentication not available")")
  exit(2)
}

let semaphore = DispatchSemaphore(value: 0)
var authenticated = false
var authFailureMessage = "Authentication denied."

context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { success, error in
  authenticated = success
  if let error = error {
    authFailureMessage = error.localizedDescription
  }
  semaphore.signal()
}

semaphore.wait()
if authenticated {
  exit(0)
} else {
  eprint(authFailureMessage)
  exit(1)
}
`

export const OWNER_AUTH_SOURCE_HASH = crypto
  .createHash('sha256')
  .update(OWNER_AUTH_SWIFT_SOURCE)
  .digest('hex')

export interface SecurityConfigFile {
  requireOwnerAuth?: boolean
  updatedAt?: number
}

export interface EnsureOwnerAuthBinaryResult {
  ok: boolean
  binaryPath?: string
  compiled?: boolean
  status: 'ready' | 'unavailable' | 'error'
  message?: string
}

export interface OwnerAuthResult {
  approved: boolean
  status: 'approved' | 'denied' | 'unavailable'
  method: 'touch-id' | 'custom-binary' | 'none'
  message?: string
}

export interface OwnerAuthGateResult {
  required: boolean
  approved: boolean
  status: 'skipped' | 'approved'
  method: 'touch-id' | 'custom-binary' | 'none'
}

export class OwnerAuthError extends Error {
  readonly status: 'denied' | 'unavailable'
  constructor(status: 'denied' | 'unavailable', message: string) {
    super(message)
    this.name = 'OwnerAuthError'
    this.status = status
  }
}

export function getSecurityConfigPath(): string {
  return path.join(getBrowserPilotHomeDir(), 'security.json')
}

export function getOwnerAuthBinaryPath(): string {
  return path.join(getBrowserPilotHomeDir(), 'bin', 'browserpilot-owner-auth')
}

export async function readSecurityConfig(): Promise<SecurityConfigFile> {
  try {
    const raw = await fs.readFile(getSecurityConfigPath(), 'utf8')
    const parsed = JSON.parse(raw) as SecurityConfigFile
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

export async function writeSecurityConfig(patch: Partial<SecurityConfigFile>): Promise<SecurityConfigFile> {
  await ensureBrowserPilotHome()
  const filePath = getSecurityConfigPath()
  return await withFileLock(filePath, async () => {
    const existing = await readSecurityConfig()
    const next: SecurityConfigFile = {
      ...existing,
      ...patch,
      updatedAt: Date.now(),
    }
    await writeFileAtomic(filePath, JSON.stringify(next, null, 2) + '\n', 0o600)
    return next
  })
}

function parseOptionalEnvBool(raw: string | undefined): boolean | undefined {
  if (raw === undefined) return undefined
  const v = raw.trim().toLowerCase()
  if (v === '1' || v === 'true' || v === 'yes' || v === 'on') return true
  if (v === '0' || v === 'false' || v === 'no' || v === 'off') return false
  return undefined
}

/**
 * Resolves whether macOS Touch ID / device-owner authentication is currently required
 * for sensitive trust-policy mutations.
 * Precedence: `BROWSERPILOT_REQUIRE_OWNER_AUTH` env var -> `~/.browserpilot/security.json`.
 */
export async function isOwnerAuthRequired(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const fromEnv = parseOptionalEnvBool(env.BROWSERPILOT_REQUIRE_OWNER_AUTH)
  if (fromEnv !== undefined) return fromEnv
  const cfg = await readSecurityConfig()
  return Boolean(cfg.requireOwnerAuth)
}

/**
 * Lazily compiles the ~55-line zero-dependency macOS LocalAuthentication Swift helper
 * into `~/.browserpilot/bin/browserpilot-owner-auth` (mode 0700), cached by SHA-256 of source.
 */
export async function ensureOwnerAuthBinary(options: {
  binaryPath?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  swiftcPath?: string
} = {}): Promise<EnsureOwnerAuthBinaryResult> {
  const env = options.env ?? process.env
  const customBin = options.binaryPath || env.BROWSERPILOT_OWNER_AUTH_BIN
  if (customBin) {
    try {
      await fs.access(customBin)
      return { ok: true, binaryPath: customBin, compiled: false, status: 'ready' }
    } catch {
      return {
        ok: false,
        status: 'unavailable',
        message: `Configured owner-auth binary not found: ${customBin}`,
      }
    }
  }

  const platform = options.platform ?? process.platform
  if (platform !== 'darwin') {
    return {
      ok: false,
      status: 'unavailable',
      message: `Touch ID / LocalAuthentication owner verification is only supported on macOS (current platform: ${platform}).`,
    }
  }

  const binPath = getOwnerAuthBinaryPath()
  const hashPath = `${binPath}.sha256`
  const binDir = path.dirname(binPath)
  await ensureBrowserPilotHome()
  await fs.mkdir(binDir, { recursive: true, mode: 0o700 })

  return await withFileLock(binPath, async () => {
    try {
      const [storedHash] = await Promise.all([
        fs.readFile(hashPath, 'utf8'),
        fs.access(binPath),
      ])
      if (storedHash.trim() === OWNER_AUTH_SOURCE_HASH) {
        return { ok: true, binaryPath: binPath, compiled: false, status: 'ready' }
      }
    } catch {
      // Not compiled yet or hash mismatch
    }

    const swiftc = options.swiftcPath ?? '/usr/bin/swiftc'
    try {
      await fs.access(swiftc)
    } catch {
      return {
        ok: false,
        status: 'unavailable',
        message: `macOS Swift compiler not found at ${swiftc}. Install Xcode Command Line Tools (xcode-select --install).`,
      }
    }

    const nonce = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`
    const tmpSrc = path.join(binDir, `.owner-auth-${nonce}.swift`)
    const tmpBin = path.join(binDir, `.owner-auth-${nonce}.bin`)
    try {
      await fs.writeFile(tmpSrc, OWNER_AUTH_SWIFT_SOURCE, { mode: 0o600 })
      await execFileAsync(
        swiftc,
        ['-O', '-framework', 'LocalAuthentication', '-framework', 'CoreGraphics', tmpSrc, '-o', tmpBin],
        { timeout: 60_000 },
      )
      await fs.chmod(tmpBin, 0o700)
      await fs.rename(tmpBin, binPath)
      await writeFileAtomic(hashPath, `${OWNER_AUTH_SOURCE_HASH}\n`, 0o600)
      return { ok: true, binaryPath: binPath, compiled: true, status: 'ready' }
    } catch (err) {
      await fs.unlink(tmpBin).catch(() => {})
      const stderr = (err as { stderr?: string }).stderr?.trim()
      const msg = stderr || (err instanceof Error ? err.message : String(err))
      return {
        ok: false,
        status: 'error',
        message: `Failed to compile macOS owner-auth helper: ${msg}`,
      }
    } finally {
      await fs.unlink(tmpSrc).catch(() => {})
    }
  })
}

async function execOwnerAuthBinary(binaryPath: string, args: string[], timeout: number) {
  if (/\.(?:mjs|cjs|js)$/i.test(binaryPath)) {
    return await execFileAsync(process.execPath, [binaryPath, ...args], { timeout })
  }
  return await execFileAsync(binaryPath, args, { timeout })
}

/**
 * Non-interactive check: verifies whether the compiled owner-auth helper sees an active
 * macOS GUI console session (returns false over SSH/headless/CI without showing any dialog).
 */
export async function checkOwnerAuthConsoleSession(options: {
  binaryPath?: string
  env?: NodeJS.ProcessEnv
} = {}): Promise<{ available: boolean; message?: string }> {
  const ready = await ensureOwnerAuthBinary(options)
  if (!ready.ok || !ready.binaryPath) {
    return { available: false, message: ready.message }
  }
  try {
    await execOwnerAuthBinary(ready.binaryPath, ['--check-console'], 5_000)
    return { available: true }
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr?.trim()
    return { available: false, message: stderr || 'No active interactive GUI console session.' }
  }
}

/**
 * Prompts the local macOS device owner via Touch ID / system password (or a configured
 * test binary via `BROWSERPILOT_OWNER_AUTH_BIN`). Fail-closed on deny, timeout, or headless.
 */
export async function verifyDeviceOwner(options: {
  reason: string
  binaryPath?: string
  timeoutMs?: number
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
}): Promise<OwnerAuthResult> {
  const env = options.env ?? process.env
  const isCustom = Boolean(options.binaryPath || env.BROWSERPILOT_OWNER_AUTH_BIN)
  const method: OwnerAuthResult['method'] = isCustom ? 'custom-binary' : 'touch-id'

  const ready = await ensureOwnerAuthBinary({
    binaryPath: options.binaryPath,
    env,
    platform: options.platform,
  })
  if (!ready.ok || !ready.binaryPath) {
    return {
      approved: false,
      status: 'unavailable',
      method: 'none',
      message: ready.message,
    }
  }

  try {
    await execOwnerAuthBinary(ready.binaryPath, [options.reason], options.timeoutMs ?? 60_000)
    return { approved: true, status: 'approved', method }
  } catch (err) {
    const e = err as { code?: number | string; killed?: boolean; stderr?: string; message?: string }
    const stderr = e.stderr?.trim()
    if (e.code === 2) {
      return {
        approved: false,
        status: 'unavailable',
        method,
        message: stderr || 'Device owner verification is unavailable in this session.',
      }
    }
    if (e.killed) {
      return {
        approved: false,
        status: 'denied',
        method,
        message: 'Device owner verification timed out.',
      }
    }
    return {
      approved: false,
      status: 'denied',
      method,
      message: stderr || e.message || 'Device owner authentication was denied.',
    }
  }
}

/**
 * Enforces macOS Touch ID / device-owner authentication whenever enabled via env,
 * `~/.browserpilot/security.json`, or explicit `forceRequire: true`.
 */
export async function requireDeviceOwnerIfEnabled(options: {
  reason: string
  forceRequire?: boolean
  env?: NodeJS.ProcessEnv
  binaryPath?: string
}): Promise<OwnerAuthGateResult> {
  const required = Boolean(options.forceRequire) || (await isOwnerAuthRequired(options.env))
  if (!required) {
    return { required: false, approved: true, status: 'skipped', method: 'none' }
  }
  const result = await verifyDeviceOwner({
    reason: options.reason,
    env: options.env,
    binaryPath: options.binaryPath,
  })
  if (!result.approved) {
    const status = result.status === 'unavailable' ? 'unavailable' : 'denied'
    throw new OwnerAuthError(
      status,
      `Owner verification ${status}: ${result.message || 'Touch ID / macOS authentication is required.'}`,
    )
  }
  return {
    required: true,
    approved: true,
    status: 'approved',
    method: result.method,
  }
}
