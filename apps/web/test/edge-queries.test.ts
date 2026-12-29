import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest'
import { attackConfig } from '../src/lib/attack-config'
import { edgeOverview, signalQueries } from '../src/lib/edge-queries'

/** `/api/edge`'s data: the signal queries Loki runs, and how their answers become the
 *  Edge page. Loki is a fake that answers by query text, so each case says exactly what
 *  the store holds. */

beforeAll(() => { process.env.TZ = 'UTC' })
afterEach(() => vi.unstubAllGlobals())

const NOW = Date.UTC(2026, 11, 29, 10, 0, 0)
const sec = (ms: number) => ms / 1000
const minutesAgo = (n: number) => NOW - n * 60_000

type Answer = { metric: Record<string, string | undefined>; values?: [number, string][]; value?: [number, string] }[] | 'refuse'
type Route = (query: string, url: URL) => Answer | undefined

/** Stubs fetch: Loki queries go to `route`; `/internal/geo` answers `geo`. Every URL is
 *  recorded. An unmatched query answers an empty result. */
function fakeLoki(route: Route, geo: unknown = { mode: 'dbip', loaded: true, version: '2026-12' }) {
  const urls: string[] = []
  vi.stubGlobal('fetch', async (input: string | URL) => {
    const u = new URL(String(input))
    urls.push(String(input))
    if (u.pathname === '/internal/geo') {
      return geo === 'down' ? Promise.reject(new Error('ECONNREFUSED')) : new Response(JSON.stringify(geo))
    }
    const q = u.searchParams.get('query') ?? ''
    // The ban search is a log query: answer with no streams unless routed.
    const ans = route(q, u)
    if (ans === 'refuse') return new Response('max series limit', { status: 400 })
    const isRange = u.pathname.endsWith('/query_range')
    if (!ans) return new Response(JSON.stringify({ status: 'success', data: { resultType: isRange ? 'matrix' : 'vector', result: [] } }))
    return new Response(JSON.stringify({ status: 'success', data: { resultType: isRange ? 'matrix' : 'vector', result: ans } }))
  })
  return urls
}

const has = (q: string, ...parts: string[]) => parts.every((p) => q.includes(p))
const isPerIp1m = (q: string) => has(q, 'sum by (ip, instance)', '[1m]') && !q.includes('net') && !q.includes('offset')
const isLocations = (q: string) => has(q, 'sum by (loc, country, city, instance)')
const isCountries = (q: string) => has(q, 'sum by (country)')
const isAttackerLoc = (q: string) => has(q, 'sum by (ip, loc, country, city)')

const ATTACKER = '203.0.113.9'
const floodRange = (from: number, to: number, v: number): [number, string][] => {
  const out: [number, string][] = []
  for (let m = from; m >= to; m--) out.push([sec(minutesAgo(m)), String(v)])
  return out
}

const withFlood: Route = (q) => {
  if (isPerIp1m(q)) return [{ metric: { ip: ATTACKER, instance: 'web-01' }, values: floodRange(4, 0, 2400) }]
  if (isAttackerLoc(q)) return [{ metric: { ip: ATTACKER, loc: '51.5,-0.1', country: 'GB', city: 'London' }, value: [sec(NOW), '9000'] }]
  if (isLocations(q)) return [
    { metric: { loc: '51.5,-0.1', country: 'GB', city: 'London', instance: 'web-01' }, value: [sec(NOW), '9000'] },
    { metric: { loc: '40.7,-74.0', country: 'US', city: 'New York', instance: 'web-01' }, value: [sec(NOW), '120'] },
  ]
  if (isCountries(q)) return [
    { metric: { country: 'GB' }, value: [sec(NOW), '9000'] },
    { metric: { country: 'US' }, value: [sec(NOW), '120'] },
  ]
  return undefined
}

describe('signal queries', () => {
  const q = signalQueries(attackConfig({}))

  test('use the spec windows and filters', () => {
    expect(q.perIp1m).toBe('topk(2000, sum by (ip, instance) (count_over_time({service=~".+"} | kind="proxy" | ip!="" [1m])) > 300)')
    expect(q.baselinePerMin).toContain('[1h] offset 1m')
    expect(q.baselinePerMin).toContain('/ 60')
    expect(q.notFound5m).toContain('status="404"')
    expect(q.notFound5m).toContain('[5m]')
    expect(q.auth5m).toContain('sum by (ip, instance, path)')
    expect(q.auth5m).toContain('status=~"401|403"')
    expect(q.throttled5m).toContain('status="429" or (status="503" and upstream="")')
    expect(q.perIp5m).toContain('[5m]')
    expect(q.attempts15m).toContain('kind="ban"')
    expect(q.attempts15m).toContain('action="found"')
    expect(q.attempts15m).toContain('sum by (ip, instance, jail)')
    expect(q.attempts15m).toContain('[15m]')
  })

  test('threshold signals filter in Loki, so rotating paths cannot crowd the series limit', () => {
    expect(q.auth5m).toMatch(/>= 20\)$/)
    expect(q.notFound5m).toMatch(/>= 50\)$/)
    expect(q.probe5m).toMatch(/>= 3\)$/)
    expect(q.throttled5m).toMatch(/>= 50\)$/)
    expect(q.attempts15m).toMatch(/>= 5\)$/)
  })

  test('the baseline is only for addresses already over the flood floor', () => {
    expect(q.baselinePerMin).toContain('/ 60 and on (ip, instance) (')
    expect(q.baselinePerMin).toContain('[1m])) > 300')
  })

  test('the fleet count is only for addresses seen on two or more proxies', () => {
    expect(q.perIp5m).toContain('and on (ip) (count by (ip) (sum by (ip, instance) (count_over_time(')
    expect(q.perIp5m).toMatch(/>= 2\)\)$/)
  })

  test('networks are grouped before they are ranked', () => {
    expect(q.perNet1m).toMatch(/^topk\(2000, sum by \(net, instance\)/)
    expect(q.perNet1m).toContain('label_format net=')
    expect(q.netAddresses).toContain('count by (net, instance) (sum by (net, ip, instance)')
  })

  test('probe paths are one case-insensitive regex of escaped prefixes', () => {
    expect(q.probe5m).toContain('path=~`(?i)(')
    expect(q.probe5m).toContain('/\\.env')
    expect(q.probe5m).toContain('/wp-login\\.php')
    expect(q.probe5m).toContain(').*`')
  })

  test('every query names only metadata the gateway promotes', () => {
    for (const text of Object.values(q)) expect(text).toContain('{service=~".+"}')
  })
})

describe('edgeOverview', () => {
  test('a flood in Loki becomes an attack with a location', async () => {
    fakeLoki(withFlood)
    const o = await edgeOverview(15, { nowMs: NOW, env: {} })
    expect(o.partial).toEqual([])
    expect(o.attacks).toHaveLength(1)
    expect(o.attacks[0]).toMatchObject({ kind: 'flood', source: ATTACKER, status: 'ongoing' })
    const loc = o.locations.find((l) => l.attackId === o.attacks[0].id)
    expect(loc).toMatchObject({ loc: '51.5,-0.1', lat: 51.5, lon: -0.1, country: 'GB', city: 'London', status: 'ongoing', requests: 9000 })
    expect(loc!.byInstance).toEqual({ 'web-01': 9000 })
    expect(o.totals.ongoing).toBe(1)
    expect(o.countries).toEqual([{ country: 'GB', requests: 9000, banned: 0 }, { country: 'US', requests: 120, banned: 0 }])
    expect(o.geo).toEqual({ mode: 'dbip', loaded: true, version: '2026-12' })
  })

  test('signal queries are range queries at 60 s steps, counting the minute in progress', async () => {
    // 25 s into a minute: the last point is the end of this minute, so lines from the last
    // 25 s count now rather than a minute from now.
    const urls = fakeLoki(withFlood)
    await edgeOverview(15, { nowMs: NOW - 35_000, env: {} })
    const range = urls.map((u) => new URL(u)).filter((u) => u.pathname.endsWith('/query_range') && isPerIp1m(u.searchParams.get('query') ?? ''))
    expect(range).toHaveLength(1)
    expect(range[0].searchParams.get('step')).toBe('60')
    // Nanoseconds, as Loki reads a whole number and as the rest of the console sends: a
    // whole number of seconds would be read as nanoseconds and ask about 1970.
    expect(range[0].searchParams.get('end')).toBe(String(NOW * 1e6))
    // An hour's lead-in before the 15-minute window, for floods already under way.
    expect(range[0].searchParams.get('start')).toBe(String((NOW - 75 * 60_000) * 1e6))
    const inst = urls.map((u) => new URL(u)).find((u) => u.pathname.endsWith('/query') && isCountries(u.searchParams.get('query') ?? ''))!
    expect(inst.searchParams.get('time')).toBe(String(NOW * 1e6))
  })

  test('ranges over 24 h cap the attack window but not the map', async () => {
    const urls = fakeLoki(() => undefined)
    const o = await edgeOverview(10080, { nowMs: NOW, env: {} })
    expect(o.attacksWindowMinutes).toBe(1440)
    const decoded = urls.map((u) => decodeURIComponent(u))
    expect(decoded.some((u) => u.includes('[10080m]'))).toBe(true)
    const signal = urls.map((u) => new URL(u)).find((u) => isPerIp1m(u.searchParams.get('query') ?? ''))!
    expect(signal.searchParams.get('start')).toBe(String((NOW - 1500 * 60_000) * 1e6))
    const notFound = urls.map((u) => new URL(u)).find((u) => (u.searchParams.get('query') ?? '').includes('status="404"'))!
    expect(notFound.searchParams.get('start')).toBe(String((NOW - 1440 * 60_000) * 1e6))
  })

  test('a refused query marks its section partial and the rest still comes back', async () => {
    fakeLoki((q, u) => (isPerIp1m(q) ? 'refuse' : withFlood(q, u)))
    const o = await edgeOverview(15, { nowMs: NOW, env: {} })
    expect(o.partial).toContain('attacks')
    expect(o.partial).not.toContain('countries')
    expect(o.attacks).toEqual([])
    expect(o.countries.length).toBe(2)
  })

  test('one refused signal leaves the others working', async () => {
    fakeLoki((q, u) => {
      if (isPerIp1m(q)) return 'refuse'
      if (has(q, 'sum by (ip, instance, path)')) return [{ metric: { ip: ATTACKER, instance: 'web-01', path: '/login' }, values: floodRange(2, 0, 40) }]
      return withFlood(q, u)
    })
    const o = await edgeOverview(15, { nowMs: NOW, env: {} })
    expect(o.partial).toContain('attacks')
    expect(o.attacks.map((a) => a.kind)).toEqual(['guessing'])
  })

  test('an attacker address is never pasted raw into a query', async () => {
    const urls = fakeLoki((q, u) => (isPerIp1m(q) ? [{ metric: { ip: '2001:db8::1%`) | x', instance: 'web-01' }, values: floodRange(2, 0, 2400) }] : withFlood(q, u)))
    await edgeOverview(15, { nowMs: NOW, env: {} })
    expect(urls.some((u) => decodeURIComponent(u).includes('%`'))).toBe(false)
  })

  test('the flood signals reach an hour before the window, so a flood already under way is found', async () => {
    const urls = fakeLoki(() => undefined)
    await edgeOverview(15, { nowMs: NOW, env: {} })
    const perIp = urls.map((u) => new URL(u)).find((u) => u.pathname.endsWith('/query_range') && isPerIp1m(u.searchParams.get('query') ?? ''))!
    expect(perIp.searchParams.get('start')).toBe(String((NOW - 75 * 60_000) * 1e6))
    const base = urls.map((u) => new URL(u)).find((u) => (u.searchParams.get('query') ?? '').includes('offset 1m'))!
    expect(base.searchParams.get('start')).toBe(String((NOW - 75 * 60_000) * 1e6))
  })

  test('a flood that began before the window is listed; one that ended before it is not', async () => {
    fakeLoki((q) => {
      if (isPerIp1m(q)) return [
        { metric: { ip: ATTACKER, instance: 'web-01' }, values: floodRange(60, 0, 2400) },
        { metric: { ip: '198.51.100.9', instance: 'web-01' }, values: floodRange(70, 40, 2400) },
      ]
      return undefined
    })
    const o = await edgeOverview(15, { nowMs: NOW, env: {} })
    expect(o.attacks.map((a) => a.source)).toEqual([ATTACKER])
  })

  test('when the 5xx query hits its cap, a site missing from it shows unknown, not 0', async () => {
    fakeLoki((q) => {
      const row = (i: number, v: string) => ({ metric: { instance: 'web-01', host: 'h' + i + '.example', upstream: 'u' }, value: [sec(NOW), v] as [number, string] })
      if (has(q, 'by (instance, host, upstream)') && q.includes('5..')) return Array.from({ length: 200 }, (_, i) => row(i, '1'))
      if (has(q, 'sum by (instance, host, upstream)')) return [...Array.from({ length: 200 }, (_, i) => row(i, '10')), row(999, '500')]
      return undefined
    })
    const o = await edgeOverview(15, { nowMs: NOW, env: {} })
    const missing = o.sites.find((s) => s.host === 'h999.example')!
    expect(missing.s5xx).toBeUndefined()
    expect(o.sites.find((s) => s.host === 'h1.example')!.s5xx).toBe(1)
  })

  test('a refused baseline lists no floods and says the list is partial', async () => {
    fakeLoki((q, u) => (q.includes('offset 1m') ? 'refuse' : withFlood(q, u)))
    const o = await edgeOverview(15, { nowMs: NOW, env: {} })
    expect(o.partial).toContain('attacks')
    // 2400/min is under the no-baseline bar of 300 x 10.
    expect(o.attacks.filter((a) => a.kind === 'flood')).toEqual([])
  })

  test('only attackers going on or banned are kept past the 300-place cap', async () => {
    const many = Array.from({ length: 300 }, (_, i) => ({
      metric: { loc: `${(i % 80) - 40}.${i % 10},${i}.0`, country: 'US', city: 'C' + i, instance: 'web-01' },
      value: [sec(NOW), String(10_000 - i)] as [number, string],
    }))
    const STOPPED = '198.51.100.77'
    fakeLoki((q) => {
      if (isPerIp1m(q)) return [{ metric: { ip: STOPPED, instance: 'web-01' }, values: floodRange(30, 28, 2400) }]
      if (isAttackerLoc(q)) return [{ metric: { ip: STOPPED, loc: '-33.9,151.2', country: 'AU', city: 'Sydney' }, value: [sec(NOW), '5'] }]
      if (isLocations(q)) return [...many, { metric: { loc: '-33.9,151.2', country: 'AU', city: 'Sydney', instance: 'web-01' }, value: [sec(NOW), '5'] }]
      return undefined
    })
    const o = await edgeOverview(60, { nowMs: NOW, env: {} })
    expect(o.attacks[0].status).toBe('stopped')
    expect(o.locations).toHaveLength(300)
    expect(o.locations.some((l) => l.loc === '-33.9,151.2')).toBe(false)
  })

  test('sites queries are bounded, so random Host headers cannot blank them', () => {
    const urls = fakeLoki(() => undefined)
    return edgeOverview(15, { nowMs: NOW, env: {} }).then(() => {
      const qs = urls.map((u) => new URL(u).searchParams.get('query') ?? '').filter((x) => x.includes('by (instance, host, upstream)'))
      expect(qs).toHaveLength(3)
      for (const x of qs) expect(x.startsWith('topk(200, ')).toBe(true)
    })
  })

  test('more than 300 locations: the busiest 300 plus every attacker, the rest counted', async () => {
    const many = Array.from({ length: 400 }, (_, i) => ({
      metric: { loc: `${(i % 80) - 40}.${i % 10},${i}.0`, country: 'US', city: 'C' + i, instance: 'web-01' },
      value: [sec(NOW), String(10_000 - i)] as [number, string],
    }))
    fakeLoki((q) => {
      if (isPerIp1m(q)) return [{ metric: { ip: ATTACKER, instance: 'web-01' }, values: floodRange(2, 0, 2400) }]
      if (isAttackerLoc(q)) return [{ metric: { ip: ATTACKER, loc: '-33.9,151.2', country: 'AU', city: 'Sydney' }, value: [sec(NOW), '5'] }]
      if (isLocations(q)) return [...many, { metric: { loc: '-33.9,151.2', country: 'AU', city: 'Sydney', instance: 'web-01' }, value: [sec(NOW), '5'] }]
      return undefined
    })
    const o = await edgeOverview(15, { nowMs: NOW, env: {} })
    expect(o.locations).toHaveLength(301)
    expect(o.omittedLocations).toBe(100)
    expect(o.locations.some((l) => l.loc === '-33.9,151.2' && l.status === 'ongoing')).toBe(true)
  })

  test('requests with no location are counted', async () => {
    fakeLoki((q) => (has(q, 'loc=""') ? [{ metric: {}, value: [sec(NOW), '42'] }] : undefined))
    expect((await edgeOverview(15, { nowMs: NOW, env: {} })).unlocatedRequests).toBe(42)
  })

  test('a proxy is placed at its most frequent source_loc, and unknown when it has none', async () => {
    fakeLoki((q) => has(q, 'sum by (instance, source_loc)')
      ? [
          { metric: { instance: 'web-01', source_loc: '50.1,8.7' }, value: [sec(NOW), '900'] },
          { metric: { instance: 'web-01', source_loc: '48.9,2.4' }, value: [sec(NOW), '3'] },
          { metric: { instance: 'web-02' }, value: [sec(NOW), '50'] },
        ]
      : undefined)
    const o = await edgeOverview(15, { nowMs: NOW, env: {} })
    expect(o.proxies).toEqual([{ instance: 'web-01', lat: 50.1, lon: 8.7 }, { instance: 'web-02' }])
  })

  test('sites carry requests, 5xx and p95; missing host and upstream are null', async () => {
    fakeLoki((q) => {
      if (has(q, 'quantile_over_time(0.95')) return [{ metric: { instance: 'web-01', host: 'api.example.com', upstream: '127.0.0.1:3001' }, value: [sec(NOW), '82'] }]
      if (has(q, 'sum by (instance, host, upstream)') && q.includes('5..')) return [{ metric: { instance: 'web-01', host: 'api.example.com', upstream: '127.0.0.1:3001' }, value: [sec(NOW), '28'] }]
      if (has(q, 'sum by (instance, host, upstream)')) return [
        { metric: { instance: 'web-01', host: 'api.example.com', upstream: '127.0.0.1:3001' }, value: [sec(NOW), '7020'] },
        { metric: { instance: 'web-02' }, value: [sec(NOW), '192'] },
      ]
      return undefined
    })
    const o = await edgeOverview(15, { nowMs: NOW, env: {} })
    expect(o.sites).toEqual([
      { instance: 'web-01', host: 'api.example.com', upstream: '127.0.0.1:3001', requests: 7020, s5xx: 28, p95: 82 },
      { instance: 'web-02', host: null, upstream: null, requests: 192, s5xx: 0 },
    ])
  })

  test('the gateway unreachable gives geo mode unknown', async () => {
    fakeLoki(() => undefined, 'down')
    expect((await edgeOverview(15, { nowMs: NOW, env: {} })).geo).toEqual({ mode: 'unknown' })
  })

  test('a current ban marks its location and its country', async () => {
    fakeLoki((q, u) => {
      // The ban search is a log query over the attack window.
      if (u.pathname.endsWith('/query_range') && /kind\s*=\s*"ban"/.test(q) && !q.includes("count_over_time")) {
        return [{
          stream: { service: 'fail2ban', env: 'prod', level: 'warn' },
          values: [[String(minutesAgo(3) * 1e6), JSON.stringify({ msg: 'Ban', kind: 'ban', ban: { action: 'ban', jail: 'sshd', ip: '81.2.69.142' }, geo: { country: 'GB', city: 'London', lat: 51.5142, lon: -0.0931 }, dims: { instance: 'web-02' } })]],
        }] as unknown as Answer
      }
      return withFlood(q, u)
    })
    const o = await edgeOverview(15, { nowMs: NOW, env: {} })
    expect(o.totals.bannedNow).toBe(1)
    expect(o.countries.find((c) => c.country === 'GB')!.banned).toBe(1)
    expect(o.locations.find((l) => l.loc === '51.5,-0.1')!.bannedNow).toBe(true)
  })
})
