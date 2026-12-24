import { isUrlAllowedByDomainRules, matchesDomainPattern, type DomainRules } from '@browserpilot/protocol'

/** Accept a pasted web URL, but store only the hostname used by domain matching. */
export function normalizeDomainPattern(input: string): string | null {
  const raw = input.trim()
  if (!raw || /[\s\\]/.test(raw) || (/^[\w+.-]+:\/\//.test(raw) && !/^https?:\/\//i.test(raw))) return null
  const bare = raw.replace(/^https?:\/\//i, '')
  const wildcard = bare.startsWith('*.')
  const rest = wildcard ? bare.slice(2) : bare
  if (!rest || /^[/?#]/.test(rest) || /[*@]/.test(rest.split(/[/?#]/)[0])) return null
  try {
    const { hostname } = new URL('https://' + rest)
    if (!hostname.startsWith('[') && !hostname.split('.').every(label => /^[\w-]{1,63}$/.test(label))) return null
    return wildcard ? '*.' + hostname : hostname
  } catch {
    return null
  }
}

export function getSitePolicy(site: URL, rules: DomainRules) {
  const matches = (pattern: string) => matchesDomainPattern(site.href, pattern)
  return {
    allowed: isUrlAllowedByDomainRules(site.href, rules),
    trusted: !!rules.trustedDomains?.some(matches),
    wildcardBlock: rules.blockedDomains.find(p => p.trim().startsWith('*.') && matches(p)),
    outsideAllowlist: rules.allowedDomains.length > 0 && !rules.allowedDomains.some(matches),
  }
}

/** A single-site toggle may never change access for a different hostname. */
export function setSiteAccess(site: URL, rules: DomainRules, enabled: boolean): DomainRules | null {
  const { allowed, wildcardBlock, outsideAllowlist } = getSitePolicy(site, rules)
  if (enabled === allowed) return rules
  if (wildcardBlock) return null
  // Removing the last allowed domain would grant access everywhere else.
  if (!enabled) return { ...rules, blockedDomains: [...rules.blockedDomains, site.hostname] }
  return {
    ...rules,
    blockedDomains: rules.blockedDomains.filter(p => !matchesDomainPattern(site.href, p)),
    allowedDomains: outsideAllowlist ? [...rules.allowedDomains, site.hostname] : rules.allowedDomains,
  }
}
