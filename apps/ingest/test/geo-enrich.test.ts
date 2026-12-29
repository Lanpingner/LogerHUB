import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { locKey, type LogEntry } from '@logguber/shared'
import { enrichGeo, sourceLoc } from '../src/geo-enrich.ts'
import { pushToLoki } from '../src/loki.ts'

/** What the gateway writes about where a line came from. The sender cannot shape any of
 *  it: a `meta.geo` it supplies is dropped on every kind, and only the gateway's own
 *  lookup is stored. */

afterEach(() => vi.unstubAllGlobals())

const LONDON = { country: 'GB', city: 'London', lat: 51.5142, lon: -0.0931 }
const lookup = (ip: string) => (ip === '81.2.69.142' ? { ...LONDON } : undefined)
const ts = '2026-12-29T10:00:00.000Z'

const proxy = (ip: string, extra: Record<string, unknown> = {}): LogEntry => ({
  ts, level: 'info', kind: 'proxy', msg: 'GET / 200',
  meta: { proxy: { server: 'nginx', method: 'GET', path: '/', status: 200, ip, host: 'shop.example' }, ...extra },
}) as LogEntry
const ban = (ip: string): LogEntry => ({
  ts, level: 'warn', kind: 'ban', msg: 'Ban ' + ip,
  meta: { ban: { action: 'ban', jail: 'sshd', ip, restored: false } },
}) as LogEntry

describe('enrichGeo', () => {
  it('stamps meta.geo on proxy and ban entries', () => {
    const [p, b] = enrichGeo([proxy('81.2.69.142'), ban('81.2.69.142')], lookup)
    expect(p.meta!.geo).toEqual(LONDON)
    expect(b.meta!.geo).toEqual(LONDON)
  })

  it('drops a sender-supplied meta.geo on every kind', () => {
    const forged: LogEntry[] = [
      proxy('10.0.0.1', { geo: { country: 'XX', city: 'Forged' } }),
      proxy('81.2.69.142', { geo: { country: 'XX' } }),
      { ts, level: 'info', msg: 'plain', meta: { geo: { country: 'XX' } } } as LogEntry,
      { ts, level: 'info', kind: 'request', msg: 'GET', meta: { geo: { country: 'XX' }, http: { method: 'GET' } } } as LogEntry,
    ]
    const out = enrichGeo(forged, lookup)
    expect(out[0].meta!.geo).toBeUndefined()
    expect(out[1].meta!.geo).toEqual(LONDON)
    expect(out[2].meta?.geo).toBeUndefined()
    expect(out[3].meta?.geo).toBeUndefined()
  })

  it('gives private and unknown addresses no geo section, without asking the database', () => {
    const asked: string[] = []
    const spy = (ip: string) => { asked.push(ip); return lookup(ip) }
    const out = enrichGeo([proxy('192.168.1.5'), proxy('8.8.8.8'), proxy('')], spy)
    for (const e of out) expect(e.meta!.geo).toBeUndefined()
    expect(asked).toEqual(['8.8.8.8'])
  })

  it('leaves out fields the database does not have', () => {
    const out = enrichGeo([proxy('81.2.69.142')], () => ({ country: 'GB' }))
    expect(out[0].meta!.geo).toEqual({ country: 'GB' })
  })

  it('locKey rounds to one decimal place', () => {
    expect(locKey(51.5142, -0.0931)).toBe('51.5,-0.1')
    expect(locKey(-0.04, 0.04)).toBe('0.0,0.0')
  })

  it('sourceLoc is the rounded location of a public sender, else undefined', () => {
    expect(sourceLoc('81.2.69.142', lookup)).toBe('51.5,-0.1')
    expect(sourceLoc('10.0.0.1', lookup)).toBeUndefined()
    expect(sourceLoc('8.8.8.8', lookup)).toBeUndefined()
  })
})

describe('promotion', () => {
  function captureFetch() {
    const seen: [string, string, Record<string, string>][] = []
    vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
      for (const s of (JSON.parse(init.body) as { streams: { values: typeof seen }[] }).streams) seen.push(...s.values)
      return { ok: true, status: 200, text: async () => '' } as Response
    })
    return seen
  }

  it('proxy lines promote country, city, loc and host', async () => {
    const seen = captureFetch()
    await pushToLoki(enrichGeo([proxy('81.2.69.142')], lookup), 'edge-nginx', 'prod', { url: 'http://loki', metadataKeys: [] })
    expect(seen[0][2]).toMatchObject({ country: 'GB', city: 'London', loc: '51.5,-0.1', host: 'shop.example', ip: '81.2.69.142' })
  })

  it('ban lines promote country, city and loc', async () => {
    const seen = captureFetch()
    await pushToLoki(enrichGeo([ban('81.2.69.142')], lookup), 'fail2ban', 'prod', { url: 'http://loki', metadataKeys: [] })
    expect(seen[0][2]).toMatchObject({ country: 'GB', city: 'London', loc: '51.5,-0.1', jail: 'sshd' })
  })

  it('lat and lon are not metadata of their own', async () => {
    const seen = captureFetch()
    await pushToLoki(enrichGeo([proxy('81.2.69.142')], lookup), 'edge-nginx', 'prod', { url: 'http://loki', metadataKeys: [] })
    expect(seen[0][2].lat).toBeUndefined()
    expect(seen[0][2].lon).toBeUndefined()
  })

  it('the sender location is metadata and in the line as _source_loc', async () => {
    const seen = captureFetch()
    await pushToLoki([proxy('81.2.69.142')], 'edge-nginx', 'prod', { url: 'http://loki', metadataKeys: [], sourceIp: '81.2.69.142', sourceLoc: '51.5,-0.1' })
    expect(seen[0][2].source_loc).toBe('51.5,-0.1')
    expect(JSON.parse(seen[0][1])._source_loc).toBe('51.5,-0.1')
  })

  it('a dimension named country cannot stand in for the location', async () => {
    const seen = captureFetch()
    const e = { ...proxy('10.0.0.1'), dims: { country: 'XX', city: 'Forged', loc: '1.0,1.0' } } as LogEntry
    await pushToLoki(enrichGeo([e], lookup), 'edge-nginx', 'prod', { url: 'http://loki', metadataKeys: ['country', 'city', 'loc'] })
    expect(seen[0][2].country).toBeUndefined()
    expect(seen[0][2].city).toBeUndefined()
    expect(seen[0][2].loc).toBeUndefined()
  })

  it('a sender cannot forge _source_loc in the line', async () => {
    const seen = captureFetch()
    await pushToLoki([proxy('81.2.69.142', { _source_loc: '1.0,1.0' })], 'edge-nginx', 'prod', { url: 'http://loki', metadataKeys: [] })
    expect(JSON.parse(seen[0][1])._source_loc).toBeUndefined()
    expect(seen[0][2].source_loc).toBeUndefined()
  })
})

describe('/internal/geo', () => {
  let child: ChildProcess | undefined
  let dir: string | undefined
  afterEach(() => {
    child?.kill()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  async function start(env: Record<string, string>): Promise<string> {
    dir = mkdtempSync(join(tmpdir(), 'geo-srv-'))
    const port = 20000 + Math.floor(Math.random() * 20000)
    child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', join(import.meta.dirname, '..', 'src', 'server.ts')], {
      env: { ...process.env, PORT: String(port), LOGGUBER_DB: join(dir, 'db.sqlite'), CONSOLE_SECRET: 's3cret-console', BOOTSTRAP_ADMIN: 'off', ...env },
      stdio: 'ignore',
    })
    const base = 'http://127.0.0.1:' + port
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(base + '/health')).ok) return base } catch {}
      await new Promise((r) => setTimeout(r, 100))
    }
    throw new Error('gateway did not start')
  }

  it('needs the console secret', async () => {
    const base = await start({ GEOIP: 'off' })
    expect((await fetch(base + '/internal/geo')).status).toBe(401)
    expect((await fetch(base + '/internal/geo', { headers: { 'x-console-secret': 'wrong' } })).status).toBe(401)
  }, 20_000)

  it('reports off', async () => {
    const base = await start({ GEOIP: 'off' })
    const res = await fetch(base + '/internal/geo', { headers: { 'x-console-secret': 's3cret-console' } })
    expect(await res.json()).toEqual({ mode: 'off', loaded: false })
  }, 20_000)

  it('reports a loaded file', async () => {
    const base = await start({ GEOIP: 'file:' + join(import.meta.dirname, 'fixtures', 'GeoIP2-City-Test.mmdb') })
    let body: unknown
    for (let i = 0; i < 50; i++) {
      body = await (await fetch(base + '/internal/geo', { headers: { 'x-console-secret': 's3cret-console' } })).json()
      if ((body as { loaded: boolean }).loaded) break
      await new Promise((r) => setTimeout(r, 100))
    }
    expect(body).toMatchObject({ mode: 'file', loaded: true })
  }, 20_000)
})
