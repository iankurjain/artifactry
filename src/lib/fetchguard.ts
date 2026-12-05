/**
 * Shared guard for every server-side fetch of a user-supplied URL (save from
 * source_url, link metadata, link health checks).
 */

/**
 * Hosts a server-side fetch must never be pointed at. Workers egress to the
 * public internet only, so this is defence in depth against a URL naming a
 * loopback, link-local or private address, or a bare internal hostname.
 */
export function forbiddenFetchHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '')
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true
  if (!h.includes('.') && !h.includes(':')) return true
  if (/^(127\.|10\.|0\.|169\.254\.|192\.168\.)/.test(h)) return true
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h)) return true
  // IPv6 literals only: a hostname such as fcc.gov or fdic.gov is public.
  if (h.includes(':')) {
    if (h === '::' || h === '::1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80')) return true
    if (h.startsWith('::ffff:')) return forbiddenFetchHost(h.slice(7))
  }
  return false
}

