import { afterEach, describe, expect, it, vi } from 'vitest'
import { validate } from '../src/validate.ts'
import { rollupRows } from '../src/rollup.ts'
import { pushToLoki } from '../src/loki.ts'

/** The gateway's half of `kind: 'proxy'` and `kind: 'ban'`, which the edge agent sends:
 *  what is promoted so `ip:`, `jail:` and `status:` filter stored lines, and that neither
 *  kind moves the request counter a service's own middleware already moves. */

afterEach(() => vi.unstubAllGlobals())

function captureFetch(): () => [string, string, Record<string, string>][] {
  const seen: [string, string, Record<string, string>][] = []
  vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
    for (const s of (JSON.parse(init.body) as { streams: { values: typeof seen }[] }).streams) seen.push(...s.values)
    return { ok: true, status: 200, text: async () => '' } as Response
  })
  return () => seen
}

const ts = '2026-12-29T10:00:00.000Z'
const proxy = {
  ts,
  level: 'error',
  kind: 'proxy',
  msg: 'GET /x 502',
  meta: {
    proxy: {
      server: 'nginx', method: 'GET', path: '/x', status: 502, duration_ms: 12,
      upstream: '10.0.0.2:8080', ip: '203.0.113.7', ua: 'curl', referer: 'https://ref.io/p',
    },
  },
}
const ban = {
  ts,
  level: 'warn',
  kind: 'ban',
  msg: 'Ban 203.0.113.7 [sshd]',
  meta: { ban: { action: 'ban', jail: 'sshd', ip: '203.0.113.7', restored: false } },
}

describe('proxy and ban kinds', () => {
  it('keeps both kinds', () => {
    expect(validate([proxy, ban]).ok.map((e) => e.kind)).toEqual(['proxy', 'ban'])
  })

  it('promotes the proxy fields, but not the user agent', async () => {
    const seen = captureFetch()
    await pushToLoki(validate([proxy]).ok, 'edge-nginx', 'prod', { url: 'http://loki', metadataKeys: [] })
    const meta = seen()[0][2]
    expect(meta).toMatchObject({
      kind: 'proxy', server: 'nginx', method: 'GET', path: '/x', status: '502',
      duration_ms: '12', upstream: '10.0.0.2:8080', ip: '203.0.113.7',
    })
    expect(meta).not.toHaveProperty('ua')
    expect(meta).not.toHaveProperty('referer')
  })

  it('promotes action, jail and ip for a ban', async () => {
    const seen = captureFetch()
    await pushToLoki(validate([ban]).ok, 'fail2ban', 'prod', { url: 'http://loki', metadataKeys: [] })
    expect(seen()[0][2]).toMatchObject({ kind: 'ban', action: 'ban', jail: 'sshd', ip: '203.0.113.7' })
  })

  it('never counts a proxy line as a request, even a 500', () => {
    const [row] = rollupRows(validate([proxy]).ok, 'edge-nginx', ['service'])
    expect(row).toMatchObject({ requests: 0, lines: 1 })
  })
})
