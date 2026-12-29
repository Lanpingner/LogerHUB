import { beforeAll, describe, expect, test } from 'vitest'
import { detectAttacks, networkOf, type BanEvent, type Series, type Signals } from '../src/lib/attacks'
import { attackConfig } from '../src/lib/attack-config'

/** The six kinds of attack the Edge page lists, from per-minute counts Loki returns.
 *  Time is in whole minutes from the epoch so the cases read as a timeline. */

beforeAll(() => { process.env.TZ = 'UTC' })

const minute = (n: number) => n * 60_000
const NOW = minute(100)
const CFG = attackConfig({})

const series = (labels: Record<string, string>, points: [number, number][]): Series => ({
  labels,
  points: points.map(([m, v]) => [minute(m), v]),
})
const EMPTY: Signals = {
  perIp1m: [], baselinePerMin: [], perNet1m: [], netAddresses: [], notFound5m: [], probe5m: [],
  auth5m: [], throttled5m: [], perIp5m: [], attempts15m: [],
}
const sig = (s: Partial<Signals>): Signals => ({ ...EMPTY, ...s })
const run = (s: Partial<Signals>, bans: BanEvent[] = [], now = NOW, cfg = CFG) => detectAttacks(sig(s), bans, cfg, now)
const range = (from: number, to: number, v: number): [number, number][] =>
  Array.from({ length: to - from + 1 }, (_, i) => [from + i, v])

const IP = '203.0.113.9'
const at = (labels: Record<string, string>) => ({ ip: IP, instance: 'web-01', ...labels })
const flood = (from: number, to: number, instance = 'web-01', v = 400) => series({ ip: IP, instance }, range(from, to, v))
const ban = (m: number, instance = 'web-01', jail = 'nginx-limit', action: 'ban' | 'unban' = 'ban', ip = IP): BanEvent =>
  ({ ts: minute(m), instance, ip, jail, action })

describe('flood', () => {
  test('over 300/min and 10x the baseline is one ongoing attack', () => {
    const a = run({
      perIp1m: [series(at({}), [[98, 2410], [99, 2400], [100, 2380]])],
      baselinePerMin: [series(at({}), [[98, 60], [99, 60], [100, 60]])],
    })
    expect(a).toHaveLength(1)
    expect(a[0]).toMatchObject({
      kind: 'flood', source: IP, network: false, addresses: 1, status: 'ongoing',
      rate: 2380, peak: 2410, window: '1m', startMs: minute(98), lastMs: minute(100), acrossFleet: false,
    })
    expect(a[0].targets).toEqual([{ instance: 'web-01', status: 'ongoing' }])
  })

  test('a busy address at its usual rate is not a flood', () => {
    expect(run({ perIp1m: [flood(98, 100, 'web-01', 400)], baselinePerMin: [series(at({}), range(98, 100, 100))] })).toEqual([])
  })

  test('a new address counts as baseline 0', () => {
    expect(run({ perIp1m: [flood(99, 100, 'web-01', 301)] })[0]?.kind).toBe('flood')
  })

  test('exactly 300 is not over the threshold', () => {
    expect(run({ perIp1m: [flood(99, 100, 'web-01', 300)] })).toEqual([])
  })
})

describe('a long flood', () => {
  test('keeps counting once its own earlier minutes raise the baseline', () => {
    // 400/min from minute 80 to 100: by minute 87 the trailing hour's average passes 40,
    // so 400 is no longer 10x the baseline. Once held, a flood stays held while it stays
    // over the floor.
    const pts = range(80, 100, 400)
    const base = pts.map(([m]) => [m, ((m - 80) * 400) / 60] as [number, number])
    const a = run({ perIp1m: [series(at({}), pts)], baselinePerMin: [series(at({}), base)] }, [ban(84, 'web-01', 'sshd')])
    expect(a).toHaveLength(1)
    expect(a[0]).toMatchObject({ kind: 'flood', status: 'ongoing', startMs: minute(80), lastMs: minute(100) })
  })

  test('a dip shorter than the quiet period does not end it', () => {
    // Held 80..90, one minute at the floor (no point), then 92..100 with a baseline that has
    // caught up: still the same flood.
    const pts: [number, number][] = [...range(80, 90, 400), ...range(92, 100, 400)]
    const base = pts.map(([m]) => [m, m < 85 ? 0 : 100] as [number, number])
    const a = run({ perIp1m: [series(at({}), pts)], baselinePerMin: [series(at({}), base)] })
    expect(a).toHaveLength(1)
    expect(a[0]).toMatchObject({ startMs: minute(80), lastMs: minute(100), status: 'ongoing' })
  })

  test('a flood hours old, whose baseline has fully caught up, is still a flood over the ceiling', () => {
    const pts = range(30, 100, 3500)
    const base = pts.map(([m]) => [m, 3500] as [number, number])
    const a = run({ perIp1m: [series(at({}), pts)], baselinePerMin: [series(at({}), base)] })
    expect(a[0]).toMatchObject({ kind: 'flood', status: 'ongoing' })
  })

  test('a busy address that was never a flood does not become one by staying busy', () => {
    const pts = range(80, 100, 400)
    expect(run({ perIp1m: [series(at({}), pts)], baselinePerMin: [series(at({}), pts.map(([m]) => [m, 100] as [number, number]))] })).toEqual([])
  })
})

describe('a signal Loki could not answer', () => {
  test('no baseline: an ordinary busy client is not a flood', () => {
    const a = detectAttacks({ ...sig({ perIp1m: [flood(98, 100)] }), unavailable: ['baselinePerMin'] }, [], CFG, NOW)
    expect(a).toEqual([])
  })

  test('no baseline: a flood over factor x floor is still a flood, so a refused baseline cannot hide one', () => {
    const a = detectAttacks({ ...sig({ perIp1m: [flood(98, 100, 'web-01', 3001)] }), unavailable: ['baselinePerMin'] }, [], CFG, NOW)
    expect(a[0]?.kind).toBe('flood')
  })
  test('other kinds still work without the baseline', () => {
    const a = detectAttacks({ ...sig({ perIp1m: [flood(98, 100)], notFound5m: [series(at({}), [[100, 60]])] }), unavailable: ['baselinePerMin'] }, [], CFG, NOW)
    expect(a.map((x) => x.kind)).toEqual(['scanning'])
  })
})

describe('episodes', () => {
  test('quiet boundary: exactly quietMin since the last held minute is stopped, one less is going on', () => {
    expect(run({ perIp1m: [flood(90, 95)] })[0].status).toBe('stopped')
    expect(run({ perIp1m: [flood(90, 96)] })[0].status).toBe('ongoing')
  })

  test('gaps shorter than quietMin join one episode, longer gaps split it', () => {
    const joined = run({ perIp1m: [series(at({}), [[80, 400], [83, 400]])] })
    expect(joined).toHaveLength(1)
    expect(joined[0]).toMatchObject({ startMs: minute(80), lastMs: minute(83) })
    const split = run({ perIp1m: [series(at({}), [[80, 400], [86, 400]])] })
    expect(split.map((x) => x.startMs)).toEqual([minute(86), minute(80)])
  })

  test('a stopped flood reports its peak and its last rate', () => {
    const a = run({ perIp1m: [series(at({}), [[80, 900], [81, 500]])] })[0]
    expect(a).toMatchObject({ status: 'stopped', peak: 900, rate: 500 })
  })
})

describe('network', () => {
  const NET = '198.51.100.0/24'
  test('10+ addresses over 300/min is one line, and its members are not listed', () => {
    const a = run({
      perNet1m: [series({ net: NET, instance: 'web-02' }, range(95, 100, 400))],
      netAddresses: [series({ net: NET, instance: 'web-02' }, range(95, 100, 38))],
      perIp1m: [series({ ip: '198.51.100.7', instance: 'web-02' }, range(96, 100, 350))],
    })
    expect(a.map((x) => x.source)).toEqual([NET])
    expect(a[0]).toMatchObject({ kind: 'network', network: true, addresses: 38, status: 'ongoing' })
  })

  const netFlood = (from: number, to: number, instance = 'web-02') => ({
    perNet1m: [series({ net: NET, instance }, range(from, to, 400))],
    netAddresses: [series({ net: NET, instance }, range(from, to, 38))],
  })
  const MEMBER = '198.51.100.7'

  test('a member doing something else is still listed', () => {
    const a = run({ ...netFlood(95, 100), auth5m: [series({ ip: MEMBER, instance: 'web-02', path: '/login' }, [[99, 40]])] })
    expect(a.map((x) => x.source).sort()).toEqual([NET, MEMBER].sort())
  })

  test('a member flooding another proxy is still listed', () => {
    const a = run({ ...netFlood(95, 100, 'web-02'), perIp1m: [series({ ip: MEMBER, instance: 'web-01' }, range(96, 100, 350))] })
    expect(a.map((x) => x.source).sort()).toEqual([NET, MEMBER].sort())
  })

  test('a member that outlasts the network flood is still listed', () => {
    const a = run({ ...netFlood(80, 85), perIp1m: [series({ ip: MEMBER, instance: 'web-02' }, range(82, 100, 350))] })
    const member = a.find((x) => x.source === MEMBER)
    expect(member?.status).toBe('ongoing')
  })

  test('an ignore entry narrower than the network does not hide the network', () => {
    const cfg = attackConfig({ EDGE_IGNORE_CIDRS: '198.51.100.0/28' })
    expect(detectAttacks(sig(netFlood(95, 100)), [], cfg, NOW).map((x) => x.source)).toEqual([NET])
  })

  test('an ignore entry covering the whole network hides it', () => {
    const cfg = attackConfig({ EDGE_IGNORE_CIDRS: '198.51.0.0/16' })
    expect(detectAttacks(sig(netFlood(95, 100)), [], cfg, NOW)).toEqual([])
  })

  test('fewer than 10 addresses is not a network flood', () => {
    expect(run({
      perNet1m: [series({ net: NET, instance: 'web-02' }, range(95, 100, 400))],
      netAddresses: [series({ net: NET, instance: 'web-02' }, range(95, 100, 9))],
    })).toEqual([])
  })

  test('networkOf groups IPv4 by /24 and IPv6 by /64', () => {
    expect(networkOf('198.51.100.7')).toBe('198.51.100.0/24')
    expect(networkOf('2001:db8:1:2:aa::5')).toBe('2001:db8:1:2::/64')
    expect(networkOf('2001:db8::5')).toBe('2001:db8:0:0::/64')
    expect(networkOf('::ffff:198.51.100.7')).toBe('198.51.100.0/24')
  })
})

describe('the other kinds', () => {
  test('scanning: 50 not-founds in 5 min', () => {
    const a = run({ notFound5m: [series(at({}), [[100, 50]])] })
    expect(a[0]).toMatchObject({ kind: 'scanning', rate: 50, window: '5m' })
  })

  test('scanning: 3 probe-path hits in 5 min', () => {
    expect(run({ probe5m: [series(at({}), [[100, 3]])] })[0]?.kind).toBe('scanning')
    expect(run({ probe5m: [series(at({}), [[100, 2]])] })).toEqual([])
  })

  test('guessing is per path', () => {
    const one = run({ auth5m: [series(at({ path: '/login' }), [[100, 20]])] })
    expect(one[0]).toMatchObject({ kind: 'guessing', path: '/login', rate: 20 })
    const spread = run({ auth5m: ['/a', '/b', '/c'].map((path) => series(at({ path }), [[100, 10]])) })
    expect(spread).toEqual([])
  })

  test('throttled', () => {
    expect(run({ throttled5m: [series(at({}), [[100, 50]])] })[0]).toMatchObject({ kind: 'throttled', window: '5m' })
  })

  test('attempts carry the jail', () => {
    const a = run({ attempts15m: [series(at({ jail: 'sshd' }), [[100, 23]])] })
    expect(a[0]).toMatchObject({ kind: 'attempts', jail: 'sshd', rate: 23, window: '15m' })
  })

  test('one address firing several signals is one line with the strongest kind', () => {
    const a = run({ perIp1m: [flood(96, 100)], notFound5m: [series(at({}), [[100, 80]])] })
    expect(a).toHaveLength(1)
    expect(a[0]).toMatchObject({ kind: 'flood', also: ['scanning'] })
  })
})

describe('bans', () => {
  test('banned after the attack stopped turns red', () => {
    const a = run({ perIp1m: [flood(80, 85)] }, [ban(85)])
    expect(a[0].status).toBe('banned')
    expect(a[0].targets[0]).toEqual({ instance: 'web-01', status: 'banned', ban: { jail: 'nginx-limit', ts: minute(85) } })
    expect(a[0].note).toBeUndefined()
  })

  test('banned but still sending stays going on, with the note', () => {
    const a = run({ perIp1m: [flood(90, 100)] }, [ban(92, 'web-01', 'sshd')])
    expect(a[0].status).toBe('ongoing')
    expect(a[0].targets[0]).toMatchObject({ status: 'ongoing', ban: { jail: 'sshd', ts: minute(92) } })
    expect(a[0].note).toBe('banned in sshd at 01:32, still sending requests')
  })

  test('an unban after the ban means not banned', () => {
    expect(run({ perIp1m: [flood(80, 85)] }, [ban(85), ban(86, 'web-01', 'nginx-limit', 'unban')])[0].status).toBe('stopped')
  })

  test('a ban inside the first window counts: Loki reports a minute at its end', () => {
    // The first held point is minute 80, which counts lines from 79:00 to 80:00. A ban at
    // 79:30 came after the flood began.
    const a = run({ perIp1m: [flood(80, 85)] }, [{ ...ban(85), ts: minute(79) + 30_000 }])
    expect(a[0].status).toBe('banned')
  })

  test('for a 5-minute signal the first window is 5 minutes', () => {
    const a = run({ notFound5m: [series(at({}), [[80, 60]])] }, [{ ...ban(0), ts: minute(76) }])
    expect(a[0].status).toBe('banned')
  })

  test('a ban older than the attack does not count', () => {
    expect(run({ perIp1m: [flood(80, 85)] }, [ban(70)])[0].status).toBe('stopped')
  })

  test('a ban on another proxy does not count for this one', () => {
    expect(run({ perIp1m: [flood(80, 85)] }, [ban(85, 'web-02')])[0].status).toBe('stopped')
  })

  test('a ban of any address in a network counts for the network', () => {
    const NET = '198.51.100.0/24'
    const a = run({
      perNet1m: [series({ net: NET, instance: 'web-02' }, range(80, 85, 400))],
      netAddresses: [series({ net: NET, instance: 'web-02' }, range(80, 85, 20))],
    }, [ban(84, 'web-02', 'recidive', 'ban', '198.51.100.44')])
    expect(a[0].status).toBe('banned')
  })
})

describe('across the fleet', () => {
  test('banned on one proxy, going on at the other', () => {
    const a = run({ perIp1m: [flood(90, 100, 'web-01'), flood(90, 95, 'web-02')] }, [ban(95, 'web-02')])
    expect(a).toHaveLength(1)
    expect(a[0].acrossFleet).toBe(true)
    expect(a[0].status).toBe('ongoing')
    expect(a[0].targets).toEqual([
      { instance: 'web-01', status: 'ongoing' },
      { instance: 'web-02', status: 'banned', ban: { jail: 'nginx-limit', ts: minute(95) } },
    ])
  })

  test('an attack on one proxy and any traffic to another is across the fleet', () => {
    const a = run({ perIp1m: [flood(96, 100, 'web-01')], perIp5m: [series({ ip: IP, instance: 'web-02' }, [[98, 3]])] })
    expect(a[0]).toMatchObject({ kind: 'flood', acrossFleet: true })
  })

  test('100 in 5 min on each of two proxies, with no other signal, is kind fleet', () => {
    const a = run({ perIp5m: [series({ ip: IP, instance: 'web-01' }, [[100, 100]]), series({ ip: IP, instance: 'web-02' }, [[100, 120]])] })
    expect(a[0]).toMatchObject({ kind: 'fleet', acrossFleet: true, window: '5m' })
    expect(a[0].targets.map((t) => t.instance)).toEqual(['web-01', 'web-02'])
  })

  test('a thin spread does not count', () => {
    expect(run({ perIp5m: [series({ ip: IP, instance: 'web-01' }, [[100, 150]]), series({ ip: IP, instance: 'web-02' }, [[100, 20]])] })).toEqual([])
  })
})

describe('never a source', () => {
  test('an address with anything but address characters', () => {
    for (const ip of ['2001:db8::1%`) | x', '2001:db8::1%eth0', '203.0.113.9`', '203.0.113.9 '])
      expect(run({ perIp1m: [series({ ip, instance: 'web-01' }, range(98, 100, 900))] }), ip).toEqual([])
  })
  test('private addresses', () => {
    expect(run({ perIp1m: [series({ ip: '10.0.0.5', instance: 'web-01' }, range(98, 100, 900))] })).toEqual([])
  })
  test('addresses the operator ignores', () => {
    const cfg = attackConfig({ EDGE_IGNORE_CIDRS: '203.0.113.0/24' })
    expect(detectAttacks(sig({ perIp1m: [flood(98, 100)] }), [], cfg, NOW)).toEqual([])
  })
})

test('newest start first within a status', () => {
  const a = run({
    perIp1m: [flood(80, 82), series({ ip: '198.51.100.1', instance: 'web-01' }, range(90, 92, 400))],
  })
  expect(a.map((x) => x.source)).toEqual(['198.51.100.1', IP])
})

test('going on first, then banned, then stopped, whatever their start', () => {
  const a = run({
    perIp1m: [
      flood(40, 100), // going on, oldest start
      series({ ip: '198.51.100.1', instance: 'web-01' }, range(90, 92, 400)), // stopped, newest
      series({ ip: '198.51.100.2', instance: 'web-01' }, range(70, 75, 400)), // banned
    ],
  }, [ban(75, 'web-01', 'nginx-limit', 'ban', '198.51.100.2')])
  expect(a.map((x) => x.status)).toEqual(['ongoing', 'banned', 'stopped'])
})

describe('attackConfig', () => {
  test('defaults', () => {
    expect(attackConfig({})).toMatchObject({
      floodPerMin: 300, floodFactor: 10, networkMinAddresses: 10, scan404: 50, guessAuth: 20,
      throttled: 50, fleetMin: 100, attempts: 5, quietMin: 5, ignore: [],
    })
    expect(attackConfig({}).probePaths).toEqual([
      '/.env', '/.git/', '/wp-login.php', '/wp-admin', '/xmlrpc.php', '/phpmyadmin', '/pma', '/cgi-bin/',
      '/vendor/phpunit', '/.aws/', '/server-status', '/actuator', '/boaform',
    ])
  })
  test('overrides and lists', () => {
    const c = attackConfig({ EDGE_FLOOD_PER_MIN: '50', EDGE_PROBE_PATHS: '/a, /b', EDGE_IGNORE_CIDRS: '10.0.0.0/8,192.0.2.1' })
    expect(c.floodPerMin).toBe(50)
    expect(c.probePaths).toEqual(['/a', '/b'])
    expect(c.ignore).toEqual(['10.0.0.0/8', '192.0.2.1'])
  })
  test('a bad number names the variable', () => {
    expect(() => attackConfig({ EDGE_SCAN_404: 'lots' })).toThrow(/EDGE_SCAN_404/)
    expect(() => attackConfig({ EDGE_QUIET_MIN: '0' })).toThrow(/EDGE_QUIET_MIN/)
  })
})
