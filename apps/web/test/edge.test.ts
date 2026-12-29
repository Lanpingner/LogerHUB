import { describe, expect, it } from 'vitest'
import { banSummary, edgeSummary } from '../src/lib/edge.ts'
import type { LogRow } from '../src/lib/types.ts'

/** The two pages' arithmetic, kept out of the components so it can be pinned here. */

let n = 0
function row(over: Partial<LogRow>): LogRow {
  n++
  return {
    id: String(n),
    ts: 1_000_000 + n,
    level: 'info',
    application: 'edge-nginx',
    service: 'edge-nginx',
    env: 'prod',
    msg: '',
    payload: null,
    ...over,
  }
}

const ban = (ip: string, jail: string, instance: string, ts: number, action = 'ban') =>
  row({ kind: 'ban', service: 'fail2ban', ip, jail, instance, ts, banAction: action })

const window = { startMs: 0, endMs: 10_000_000, buckets: 10 }

describe('banSummary', () => {
  it('lists an address under the jail that still bans it, not the one that let it go', () => {
    const s = banSummary(
      [
        ban('203.0.113.7', 'sshd', 'web-01', 1000),
        ban('203.0.113.7', 'nginx-botsearch', 'web-01', 2000),
        ban('203.0.113.7', 'sshd', 'web-01', 3000, 'unban'),
      ],
      window,
    )
    expect(s.current).toEqual([{ instance: 'web-01', jail: 'nginx-botsearch', ip: '203.0.113.7', since: 2000 }])
  })

  it('does not care what order the rows arrive in', () => {
    const s = banSummary(
      [ban('198.51.100.4', 'sshd', 'web-01', 3000, 'unban'), ban('198.51.100.4', 'sshd', 'web-01', 1000)],
      window,
    )
    expect(s.current).toEqual([])
  })

  it('finds one address banned on several hosts', () => {
    const s = banSummary(
      [ban('203.0.113.7', 'sshd', 'web-01', 1000), ban('203.0.113.7', 'sshd', 'web-02', 2000), ban('192.0.2.1', 'sshd', 'web-01', 1500)],
      window,
    )
    expect(s.repeat).toEqual([{ ip: '203.0.113.7', instances: ['web-01', 'web-02'], bans: 2 }])
  })

  it('never counts an attempt as a ban', () => {
    const s = banSummary([ban('203.0.113.7', 'sshd', 'web-01', 1000, 'found')], window)
    expect(s.current).toEqual([])
    expect(s.perJail).toEqual([])
  })

  it('counts bans per jail into time buckets', () => {
    const s = banSummary(
      [ban('a', 'sshd', 'h', 500_000), ban('b', 'sshd', 'h', 600_000), ban('c', 'sshd', 'h', 9_500_000), ban('d', 'nginx', 'h', 500_000)],
      window,
    )
    const sshd = s.perJail.find((j) => j.jail === 'sshd')!
    expect(sshd.buckets).toHaveLength(10)
    expect(sshd.buckets[0]).toBe(2)
    expect(sshd.buckets[9]).toBe(1)
    expect(sshd.total).toBe(3)
    expect(s.perJail[0].jail).toBe('sshd') // busiest first
  })
})

describe('edgeSummary', () => {
  const proxy = (status: number, over: Partial<LogRow> = {}) =>
    row({ kind: 'proxy', status, instance: 'web-01', ip: '203.0.113.7', ua: 'curl/8', ...over })

  it('splits status by class per host and service', () => {
    const s = edgeSummary([proxy(200), proxy(204), proxy(301), proxy(404), proxy(502), proxy(200, { instance: 'web-02' })])
    const web1 = s.byHost.find((h) => h.instance === 'web-01')!
    expect(web1).toMatchObject({ service: 'edge-nginx', requests: 5, s2xx: 2, s3xx: 1, s4xx: 1, s5xx: 1 })
    expect(s.byHost).toHaveLength(2)
  })

  it('says latency is not reported when the format has none', () => {
    const s = edgeSummary([proxy(200), proxy(200)])
    expect(s.byHost[0].latencyReported).toBe(false)
    expect(s.byHost[0].p50).toBeUndefined()
  })

  it('computes latency percentiles when lines carry a duration', () => {
    const s = edgeSummary(Array.from({ length: 100 }, (_, i) => proxy(200, { duration: i + 1 })))
    expect(s.byHost[0]).toMatchObject({ latencyReported: true, p50: 50, p95: 95 })
  })

  it('ranks client addresses and user agents', () => {
    const s = edgeSummary([proxy(200, { ip: 'a', ua: 'x' }), proxy(200, { ip: 'b', ua: 'x' }), proxy(200, { ip: 'b', ua: 'y' })])
    expect(s.topIps).toEqual([{ ip: 'b', count: 2 }, { ip: 'a', count: 1 }])
    expect(s.topAgents[0]).toEqual({ ua: 'x', count: 2 })
  })

  it('ignores rows that are not proxy lines', () => {
    expect(edgeSummary([row({ kind: 'request', status: 500 })]).byHost).toEqual([])
  })
})

describe('the Bans page query', () => {
  it('leaves attempts out, so they cannot crowd the bans out of the sample', async () => {
    const { BAN_QUERY } = await import('../src/lib/edge.ts')
    const { parse, compile } = await import('../../../packages/shared/src/query.ts')
    const { query, issues } = parse(BAN_QUERY)
    expect(issues).toEqual([])
    const { logql } = compile(query, {})
    expect(logql).toContain('kind = "ban"')
    expect(logql).toContain('action != "found"')
  })
})
