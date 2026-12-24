import { describe, expect, it } from 'vitest'
import { isUrlAllowedByDomainRules, type DomainRules } from '@browserpilot/protocol'
import { getSitePolicy, normalizeDomainPattern, setSiteAccess } from '../src/site-rules.js'

const site = new URL('https://shop.example.com:8443/orders?private')
const rules: DomainRules = { blockedDomains: [], allowedDomains: [], trustedDomains: ['*.example.com'] }

describe('current website settings', () => {
  it('blocks exactly the current host and preserves its independent trust setting', () => {
    const blocked = setSiteAccess(site, rules, false)!
    expect(blocked.blockedDomains).toEqual(['shop.example.com'])
    expect(getSitePolicy(site, blocked)).toMatchObject({ allowed: false, trusted: true })
    expect(isUrlAllowedByDomainRules('https://docs.example.com', blocked)).toBe(true)
    expect(setSiteAccess(site, blocked, true)).toEqual(rules)
    expect(setSiteAccess(site, { ...rules, blockedDomains: [' SHOP.Example.COM '] }, true)).toEqual(rules)
  })

  it('never relaxes a wildcard block for other sites', () => {
    const blocked = { ...rules, blockedDomains: [site.hostname, '*.example.com'], allowedDomains: [site.hostname] }
    expect(getSitePolicy(site, blocked)).toMatchObject({ allowed: false, wildcardBlock: '*.example.com' })
    expect(setSiteAccess(site, blocked, true)).toBeNull()
    expect(setSiteAccess(new URL('https://example.com'), blocked, true)).toBeNull()
  })

  it('can grant an exact exception without changing the scope of other allowed sites', () => {
    const limited = { ...rules, allowedDomains: ['billing.test'] }
    expect(getSitePolicy(site, limited)).toMatchObject({ allowed: false, outsideAllowlist: true })
    const enabled = setSiteAccess(site, limited, true)!
    expect(enabled.allowedDomains).toEqual(['billing.test', site.hostname])
    expect(isUrlAllowedByDomainRules('https://docs.example.com', enabled)).toBe(false)
    expect(setSiteAccess(site, { ...limited, allowedDomains: ['*.example.com'], blockedDomains: [site.hostname] }, true)?.allowedDomains)
      .toEqual(['*.example.com'])
    const single = setSiteAccess(site, { ...rules, allowedDomains: [site.hostname] }, false)!
    expect(isUrlAllowedByDomainRules('https://unrelated.test', single)).toBe(false)
  })

  it.each([
    [' SHOP.example.com:8443/path ', 'shop.example.com'],
    ['https://EXAMPLE.com?q=secret', 'example.com'],
    ['*.Shop.Example.com', '*.shop.example.com'],
    ['localhost:7777', 'localhost'],
    ['https://[::1]:8080/', '[::1]'],
    ['例子.测试', 'xn--fsqu00a.xn--0zwm56d'],
  ])('normalizes %s as a hostname only', (input, expected) => {
    expect(normalizeDomainPattern(input)).toBe(expected)
  })

  it.each(['', '*', '*example.com', 'a.*.example.com', 'chrome://settings', 'https://a@b.com',
    'https://', 'bad input', 'a..b.com', 'a,b.com', 'https://user:pass@test.com', 'file:///tmp'])('rejects %s', input => {
    expect(normalizeDomainPattern(input)).toBeNull()
  })
})
