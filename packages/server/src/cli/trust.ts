import {
  checkOwnerAuthConsoleSession,
  ensureOwnerAuthBinary,
  getOwnerAuthBinaryPath,
  isOwnerAuthRequired,
  readSecurityConfig,
  requireDeviceOwnerIfEnabled,
  writeSecurityConfig,
} from '../owner-auth.js'
import {
  addTrustedDomain,
  listTrustedDomains,
  normalizeMemoryDomain,
  removeTrustedDomain,
} from '../shortcuts-memory.js'
import type { CliFlags } from './args.js'

export async function runTrustCommand(positional: string[], flags: CliFlags): Promise<void> {
  const sub = (positional[1] || 'list').toLowerCase()
  const forceOwnerAuth = Boolean(flags['owner-auth'] || flags['require-owner-auth'])

  if (sub === 'list') {
    const [domains, required, secCfg] = await Promise.all([
      listTrustedDomains(),
      isOwnerAuthRequired(),
      readSecurityConfig(),
    ])
    if (flags.json) {
      console.log(
        JSON.stringify(
          {
            trustedDomains: domains,
            requireOwnerAuth: required,
            securityConfig: secCfg,
            platformSupported: process.platform === 'darwin',
          },
          null,
          2,
        ),
      )
      return
    }
    console.log(
      `Owner Auth (Touch ID): ${required ? 'ENABLED' : 'disabled (enable via: browserpilot trust auth on)'}`,
    )
    if (!domains.length) {
      console.log('Trusted domains (local / Direct CDP): (none)')
      return
    }
    console.log(`Trusted domains (local / Direct CDP, ${domains.length}):`)
    for (const d of domains) console.log(`  - ${d}`)
    return
  }

  if (sub === 'add') {
    const rawDomain = positional[2]?.trim()
    if (!rawDomain) throw new Error('Usage: browserpilot trust add <domain> [--owner-auth]')
    const normalized = normalizeMemoryDomain(rawDomain)
    const gate = await requireDeviceOwnerIfEnabled({
      reason: `Allow BrowserPilot to trust domain "${normalized}" for high-risk actions`,
      forceRequire: forceOwnerAuth,
    })
    const trustedDomains = await addTrustedDomain(normalized)
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, domain: normalized, trustedDomains, ownerAuth: gate }, null, 2))
      return
    }
    console.log(
      `✓ Added "${normalized}" to trusted domains${gate.required ? ` (verified via ${gate.method})` : ''}.`,
    )
    return
  }

  if (sub === 'remove' || sub === 'rm' || sub === 'delete') {
    const rawDomain = positional[2]?.trim()
    if (!rawDomain) throw new Error('Usage: browserpilot trust remove <domain> [--owner-auth]')
    const normalized = normalizeMemoryDomain(rawDomain)
    const gate = await requireDeviceOwnerIfEnabled({
      reason: `Allow BrowserPilot to remove trusted domain "${normalized}"`,
      forceRequire: forceOwnerAuth,
    })
    const trustedDomains = await removeTrustedDomain(normalized)
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, domain: normalized, trustedDomains, ownerAuth: gate }, null, 2))
      return
    }
    console.log(
      `✓ Removed "${normalized}" from trusted domains${gate.required ? ` (verified via ${gate.method})` : ''}.`,
    )
    return
  }

  if (sub === 'init-auth') {
    const compiled = await ensureOwnerAuthBinary()
    if (!compiled.ok) {
      if (flags.json) {
        console.log(JSON.stringify(compiled, null, 2))
        process.exitCode = 1
        return
      }
      throw new Error(compiled.message || 'Owner-auth helper is unavailable on this machine.')
    }
    const consoleCheck = await checkOwnerAuthConsoleSession({ binaryPath: compiled.binaryPath })
    let enabled = await isOwnerAuthRequired()
    if (flags.enable) {
      await writeSecurityConfig({ requireOwnerAuth: true })
      enabled = true
    }
    if (flags.json) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            binaryPath: compiled.binaryPath,
            compiled: compiled.compiled,
            consoleSessionActive: consoleCheck.available,
            requireOwnerAuth: enabled,
          },
          null,
          2,
        ),
      )
      return
    }
    console.log(
      `✓ Owner-auth helper ready (${compiled.compiled ? 'compiled' : 'cached'}): ${compiled.binaryPath}`,
    )
    console.log(
      `  Interactive macOS GUI console: ${consoleCheck.available ? 'active' : `inactive (${consoleCheck.message})`}`,
    )
    console.log(
      `  Enforcement: ${enabled ? 'ENABLED' : 'opt-in (run `browserpilot trust auth on` or set BROWSERPILOT_REQUIRE_OWNER_AUTH=1)'}`,
    )
    return
  }

  if (sub === 'auth') {
    const action = (positional[2] || 'status').toLowerCase()
    if (action === 'status') {
      const [required, cfg] = await Promise.all([isOwnerAuthRequired(), readSecurityConfig()])
      const envOverride = process.env.BROWSERPILOT_REQUIRE_OWNER_AUTH
      const report = {
        requireOwnerAuth: required,
        configuredInFile: Boolean(cfg.requireOwnerAuth),
        envOverride: envOverride ?? null,
        platformSupported: process.platform === 'darwin',
        binaryPath: process.env.BROWSERPILOT_OWNER_AUTH_BIN || getOwnerAuthBinaryPath(),
      }
      if (flags.json) {
        console.log(JSON.stringify(report, null, 2))
        return
      }
      console.log(`Owner Auth (Touch ID): ${required ? 'ENABLED' : 'disabled'}`)
      if (envOverride !== undefined) console.log(`  Env override: BROWSERPILOT_REQUIRE_OWNER_AUTH=${envOverride}`)
      console.log(`  Helper path : ${report.binaryPath}`)
      return
    }

    if (action === 'on' || action === 'enable') {
      const ready = await ensureOwnerAuthBinary()
      if (!ready.ok) {
        throw new Error(ready.message || 'Cannot enable owner auth: helper unavailable.')
      }
      await writeSecurityConfig({ requireOwnerAuth: true })
      if (flags.json) {
        console.log(JSON.stringify({ ok: true, requireOwnerAuth: true, binaryPath: ready.binaryPath }, null, 2))
        return
      }
      console.log(`✓ Enabled Touch ID / owner verification for trust mutations (${ready.binaryPath}).`)
      return
    }

    if (action === 'off' || action === 'disable') {
      const currentlyRequired = await isOwnerAuthRequired()
      if (currentlyRequired) {
        // Require device owner approval before disabling owner-auth so an AI agent cannot silently turn it off
        await requireDeviceOwnerIfEnabled({
          reason: 'Disable BrowserPilot Touch ID owner verification for trust rules',
          forceRequire: true,
        })
      }
      await writeSecurityConfig({ requireOwnerAuth: false })
      if (flags.json) {
        console.log(JSON.stringify({ ok: true, requireOwnerAuth: false }, null, 2))
        return
      }
      console.log('✓ Disabled owner verification in ~/.browserpilot/security.json.')
      return
    }

    throw new Error('Usage: browserpilot trust auth <status|on|off>')
  }

  throw new Error(
    'Usage:\n' +
      '  browserpilot trust list [--json]\n' +
      '  browserpilot trust add <domain> [--owner-auth]\n' +
      '  browserpilot trust remove <domain> [--owner-auth]\n' +
      '  browserpilot trust init-auth [--enable]\n' +
      '  browserpilot trust auth <status|on|off>',
  )
}
