import { describe, expect, test } from 'vitest'
import { attackLabel, countryName, countryShade, dotColour, dotRadius, lineWidth, mapNotice, siteQuery, staleNotice, totalValue, visibleAttacks } from '../src/lib/edge-map'
import type { EdgeOverview } from '../src/lib/edge-queries'
import type { Attack } from '../src/lib/attacks'
import type { MapLocation } from '../src/lib/edge-queries'

/** The Edge page's drawing rules: what colour a dot is, how big, and what an attack line
 *  says. Kept out of the components so the operator's rule — banned but still sending is
 *  still going on — is pinned here and not only in JSX. */

const NOW = Date.UTC(2026, 11, 29, 10, 0, 0)
const loc = (over: Partial<MapLocation> = {}): MapLocation => ({
  loc: '51.5,-0.1', lat: 51.5, lon: -0.1, requests: 10, byInstance: { 'web-01': 10 }, bannedNow: false, ...over,
})
const attack = (over: Partial<Attack> = {}): Attack => ({
  id: 'x', kind: 'flood', also: [], source: '203.0.113.9', network: false, addresses: 1,
  startMs: NOW - 10 * 60_000, lastMs: NOW, status: 'ongoing', targets: [{ instance: 'web-01', status: 'ongoing' }],
  rate: 2400, window: '1m', peak: 2400, acrossFleet: false, ...over,
})

describe('dotColour', () => {
  test('an attacker going on, banned, stopped; a banned visitor; a visitor', () => {
    expect(dotColour(loc({ attackId: 'a', status: 'ongoing' }))).toBe('ongoing')
    expect(dotColour(loc({ attackId: 'a', status: 'banned' }))).toBe('banned')
    expect(dotColour(loc({ attackId: 'a', status: 'stopped' }))).toBe('stopped')
    expect(dotColour(loc({ bannedNow: true }))).toBe('banned')
    expect(dotColour(loc())).toBe('visitor')
  })
  test("an attack's status wins over a ban at the same place", () => {
    expect(dotColour(loc({ attackId: 'a', status: 'ongoing', bannedNow: true }))).toBe('ongoing')
  })
})

describe('sizes', () => {
  test('dotRadius stays in [3.5, 18] and grows', () => {
    expect(dotRadius(0, 100)).toBe(3.5)
    expect(dotRadius(100, 100)).toBe(18)
    expect(dotRadius(1e9, 100)).toBe(18)
    expect(dotRadius(25, 100)).toBeLessThan(dotRadius(50, 100))
    expect(dotRadius(5, 0)).toBe(3.5)
  })
  test('lineWidth stays in [1, 6] and grows', () => {
    expect(lineWidth(0, 100)).toBe(1)
    expect(lineWidth(100, 100)).toBe(6)
    expect(lineWidth(10, 100)).toBeLessThan(lineWidth(40, 100))
  })
  test('countryShade is 0 with no requests, else in [0.25, 1]', () => {
    expect(countryShade(0, 10)).toBe(0)
    expect(countryShade(1, 10_000)).toBeGreaterThanOrEqual(0.25)
    expect(countryShade(10, 10)).toBe(1)
  })
})

describe('attackLabel', () => {
  test('kinds', () => {
    const kinds: [Attack['kind'], string][] = [
      ['flood', 'Flood'], ['network', 'Flood (network)'], ['guessing', 'Password guessing'], ['scanning', 'Scanning'],
      ['throttled', 'Throttled'], ['attempts', 'fail2ban attempts'], ['fleet', 'Across the fleet'],
    ]
    for (const [kind, label] of kinds) expect(attackLabel(attack({ kind }), NOW).kind).toBe(label)
  })
  test('banned but still sending reads Going on', () => {
    const a = attack({ status: 'ongoing', targets: [{ instance: 'web-01', status: 'ongoing', ban: { jail: 'sshd', ts: NOW - 120_000 } }], note: 'banned in sshd at 09:58, still sending requests' })
    expect(attackLabel(a, NOW).status).toBe('Going on')
  })
  test('banned and stopped counts minutes from the ban', () => {
    const a = attack({ status: 'banned', lastMs: NOW - 5 * 60_000, targets: [{ instance: 'web-01', status: 'banned', ban: { jail: 'sshd', ts: NOW - 2 * 60_000 } }] })
    expect(attackLabel(a, NOW).status).toBe('Banned 2 min ago')
  })
  test('stopped counts minutes from the last held minute', () => {
    expect(attackLabel(attack({ status: 'stopped', lastMs: NOW - 9 * 60_000, targets: [{ instance: 'web-01', status: 'stopped' }] }), NOW).status).toBe('Stopped 9 min ago')
  })
  test('under a minute reads just now', () => {
    expect(attackLabel(attack({ status: 'stopped', lastMs: NOW - 20_000, targets: [{ instance: 'web-01', status: 'stopped' }] }), NOW).status).toBe('Stopped just now')
  })
})

test('countryName', () => {
  expect(countryName('GB')).toBe('United Kingdom')
  expect(countryName('ZZ-not')).toBe('ZZ-not')
})

const overview = (over: Partial<EdgeOverview> = {}): EdgeOverview => ({
  geo: { mode: 'dbip', loaded: true }, totals: { requests: 5, visitors: 1, countries: 1, ongoing: 0, bannedNow: 0 },
  attacks: [], attacksWindowMinutes: 15, locations: [], omittedLocations: 0, unlocatedRequests: 0, proxies: [],
  countries: [], sites: [], partial: [], ...over,
})

describe('notices', () => {
  test('the map says when its query was refused', () => {
    expect(mapNotice(overview({ partial: ['map'] }))).toBe('Too many addresses to count exactly — some places may be missing from the map')
    expect(mapNotice(overview())).toBeUndefined()
  })
  test('the map explains a database that is off or not loaded yet', () => {
    expect(mapNotice(overview({ geo: { mode: 'off', loaded: false } }))).toBe('Location lookup is turned off')
    expect(mapNotice(overview({ geo: { mode: 'dbip', loaded: false } }))).toMatch(/^Locations appear once the IP database has downloaded/)
  })
  test('totals show a dash, not 0, when their query failed', () => {
    expect(totalValue(overview({ partial: ['totals'] }), 'requests')).toBe('—')
    expect(totalValue(overview(), 'requests')).toBe('5')
    expect(totalValue(overview({ partial: ['attacks'], totals: { requests: 5, visitors: 1, countries: 1, ongoing: 3, bannedNow: 2 } }), 'ongoing')).toBe('3')
  })
  test('stale data says since when', () => {
    expect(staleNotice({ isError: true, errorUpdatedAt: NOW, dataUpdatedAt: NOW - 60_000 })).toMatch(/^Live data unavailable since /)
    expect(staleNotice({ isError: false, errorUpdatedAt: 0, dataUpdatedAt: NOW })).toBeUndefined()
  })
})

describe('visibleAttacks', () => {
  const mk = (n: number, status: Attack['status']) => Array.from({ length: n }, (_, i) => attack({ id: status + i, status }))
  test('every attack going on or banned, and at most 20 stopped', () => {
    const v = visibleAttacks([...mk(3, 'ongoing'), ...mk(2, 'banned'), ...mk(50, 'stopped')])
    expect(v.shown).toHaveLength(25)
    expect(v.hiddenStopped).toBe(30)
  })
})

describe('siteQuery', () => {
  test('plain names become terms', () => {
    expect(siteQuery({ instance: 'web-01', host: 'shop.example', upstream: null, requests: 1, s5xx: 0 })).toBe('kind:proxy instance:web-01 host:shop.example')
  })
  test('a host with spaces, wildcards or quotes is left out rather than searched wrongly', () => {
    for (const host of ['evil *.com', 'a b', 'x"y', 'x)y']) {
      expect(siteQuery({ instance: 'web-01', host, upstream: null, requests: 1, s5xx: 0 })).toBe('kind:proxy instance:web-01')
    }
  })
})
