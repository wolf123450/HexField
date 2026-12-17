import { describe, it, expect } from 'vitest'
import { normalizeRendezvousUrl, rendezvousWsUrl, sameRendezvous } from '../rendezvousUrl'

describe('rendezvousUrl', () => {
  it('normalizes case, default ports and trailing slashes', () => {
    expect(normalizeRendezvousUrl(' HTTPS://Rdv.Example:443/ ')).toBe('https://rdv.example')
    expect(normalizeRendezvousUrl('http://198.51.100.1:7700//')).toBe('http://198.51.100.1:7700')
    expect(normalizeRendezvousUrl('https://h.example/base/')).toBe('https://h.example/base')
  })

  it('leaves unparseable input trimmed', () => {
    expect(normalizeRendezvousUrl('  not a url/ ')).toBe('not a url')
  })

  it('compares servers, not spellings', () => {
    expect(sameRendezvous('https://rdv.example', 'https://RDV.example/')).toBe(true)
    expect(sameRendezvous('https://rdv.example', 'https://other.example')).toBe(false)
    expect(sameRendezvous('http://rdv.example', 'https://rdv.example')).toBe(false)
    expect(sameRendezvous('https://rdv.example:8443', 'https://rdv.example')).toBe(false)
  })

  it('treats a missing URL as different from everything', () => {
    expect(sameRendezvous(null, 'https://rdv.example')).toBe(false)
    expect(sameRendezvous('https://rdv.example', undefined)).toBe(false)
    expect(sameRendezvous('', '')).toBe(false)
  })

  it('builds the /ws URL', () => {
    expect(rendezvousWsUrl('https://rdv.example')).toBe('wss://rdv.example/ws')
    expect(rendezvousWsUrl('http://198.51.100.1:7700/')).toBe('ws://198.51.100.1:7700/ws')
    expect(rendezvousWsUrl('https://h.example/base')).toBe('wss://h.example/base/ws')
  })
})
