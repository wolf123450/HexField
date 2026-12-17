/**
 * Helpers for rendezvous server URLs (network-compatibility-plan step 1).
 * A rendezvous URL is the server's HTTP base, e.g. `https://rdv.example`;
 * its signaling WebSocket is at `/ws` on the same host.
 */

/**
 * Canonical form for comparing two rendezvous URLs: lowercase scheme and
 * host, no default port, no trailing slash. Unparseable input is only
 * trimmed, so it still compares equal to itself.
 */
export function normalizeRendezvousUrl(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, '')
  try {
    const u = new URL(trimmed)
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`
  } catch {
    return trimmed
  }
}

/** True when both URLs name the same rendezvous server. */
export function sameRendezvous(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false
  return normalizeRendezvousUrl(a) === normalizeRendezvousUrl(b)
}

/** The signaling WebSocket URL for a rendezvous base URL (`https://h` → `wss://h/ws`). */
export function rendezvousWsUrl(url: string): string {
  const base = normalizeRendezvousUrl(url)
  const ws = base.replace(/^https:/, 'wss:').replace(/^http:/, 'ws:')
  return ws.endsWith('/ws') ? ws : `${ws}/ws`
}
