import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { BrowserPilotTab } from '@browserpilot/core'
import type { ExtensionConfig } from '@browserpilot/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { addTrustedDomain, listTrustedDomains } from '../src/shortcuts-memory.js'
import { enforceActionApproval } from '../src/tools/guardrails.js'

describe('profile-scoped approval trust', () => {
  let tempHome = ''

  beforeEach(async () => {
    tempHome = await fs.mkdtemp(path.join(os.tmpdir(), 'bp-trust-revoke-'))
    vi.stubEnv('BROWSERPILOT_HOME', tempHome)
    vi.stubEnv('BROWSERPILOT_APPROVAL_MODE', 'strict')
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    await fs.rm(tempHome, { recursive: true, force: true })
  })

  function makeTab(withExtension: boolean) {
    let config = {
      approvalMode: 'strict',
      domainRules: { blockedDomains: [], allowedDomains: [], trustedDomains: [] as string[] },
    } as unknown as ExtensionConfig
    const approve = vi.fn(async () => ({ approved: true, trustSite: true, hostname: 'billing.example' }))
    const transport = withExtension ? {
      getExtensionConfig: async () => config,
      rpc: async (method: string, patch: Partial<ExtensionConfig>) => {
        if (method === 'extension.setConfig') config = { ...config, ...patch }
      },
    } : {}
    const tab = {
      tabId: 7,
      session: { transport },
      snapshots: { getRef: () => undefined },
      page: {
        getUrlAndTitle: async () => ({ url: 'https://billing.example', title: 'Billing' }),
        requestActionApproval: approve,
      },
    } as unknown as BrowserPilotTab
    return { tab, approve, getConfig: () => config }
  }

  it('requires approval after an extension trust is revoked despite a legacy local entry', async () => {
    await addTrustedDomain('billing.example')
    const { tab, approve, getConfig } = makeTab(true)
    await enforceActionApproval(tab, { action: 'click' })
    expect(approve).toHaveBeenCalledOnce()
    expect(getConfig().domainRules.trustedDomains).toEqual(['billing.example'])
    getConfig().domainRules.trustedDomains = []
    await enforceActionApproval(tab, { action: 'click' })
    expect(approve).toHaveBeenCalledTimes(2)
    // Revocation in one extension must not erase trust belonging to direct CDP.
    expect(await listTrustedDomains()).toEqual(['billing.example'])
  })

  it('does not import other locally trusted sites into an extension profile', async () => {
    await addTrustedDomain('other.example')
    const { tab, approve, getConfig } = makeTab(true)
    await enforceActionApproval(tab, { action: 'click' })
    await enforceActionApproval(tab, { action: 'click' })
    expect(approve).toHaveBeenCalledOnce()
    expect(getConfig().domainRules.trustedDomains).toEqual(['billing.example'])
    expect(await listTrustedDomains()).toEqual(['other.example'])
    const otherProfile = makeTab(true)
    await enforceActionApproval(otherProfile.tab, { action: 'click' })
    expect(otherProfile.approve).toHaveBeenCalledOnce()
  })

  it('retains persistent local trust for direct CDP connections', async () => {
    const { tab, approve } = makeTab(false)
    await enforceActionApproval(tab, { action: 'click' })
    await enforceActionApproval(tab, { action: 'click' })
    expect(approve).toHaveBeenCalledOnce()
    expect(await listTrustedDomains()).toEqual(['billing.example'])
  })
})
