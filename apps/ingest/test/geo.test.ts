import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { isPublicAddress } from '@logguber/shared'
import { GeoUpdater, MAX_DB_BYTES, openGeoDb, parseGeoMode } from '../src/geo.ts'

/** The gateway's location database. MaxMind's public test database stands in for DB-IP:
 *  same format, a handful of made-up records, and no network needed. */

const FIXTURE = join(import.meta.dirname, 'fixtures', 'GeoIP2-City-Test.mmdb')
const GZ = gzipSync(readFileSync(FIXTURE))

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'geo-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

/** A fetch that serves `bodies[url]` (404 when absent) and records what was asked. */
function fakeFetch(bodies: Record<string, Buffer>) {
  const calls: string[] = []
  const f = (async (url: string | URL) => {
    const u = String(url)
    calls.push(u)
    const body = bodies[u]
    if (!body) return new Response('not found', { status: 404 })
    return new Response(body, { status: 200 })
  }) as typeof fetch
  return { f, calls }
}
const url = (month: string) => `https://download.db-ip.com/free/dbip-city-lite-${month}.mmdb.gz`
const at = (iso: string) => () => new Date(iso)
const quiet = () => {}

describe('the database', () => {
  it('resolves a known address', () => {
    const db = openGeoDb(readFileSync(FIXTURE))
    expect(db.lookup('81.2.69.142')).toMatchObject({ country: 'GB', city: 'London' })
    expect(typeof db.lookup('81.2.69.142')!.lat).toBe('number')
    expect(typeof db.lookup('81.2.69.142')!.lon).toBe('number')
  })

  it('looks up IPv6', () => {
    expect(openGeoDb(readFileSync(FIXTURE)).lookup('2001:218::1')?.country).toBe('JP')
  })

  it('answers undefined for an address it does not know, or nonsense', () => {
    const db = openGeoDb(readFileSync(FIXTURE))
    expect(db.lookup('8.8.8.8')).toBeUndefined()
    expect(db.lookup('not an ip')).toBeUndefined()
  })

  it('refuses a buffer that is not a database', () => {
    expect(() => openGeoDb(Buffer.from('not a db'))).toThrow()
  })
})

describe('isPublicAddress', () => {
  it('rejects private, loopback, link-local, CGNAT, ULA and broken input', () => {
    for (const ip of ['2001:db8::1%eth0', '2001:db8::1%`x', '10.1.2.3', '172.16.0.1', '192.168.0.1', '127.0.0.1', '169.254.1.1', '100.64.0.1', '0.0.0.0', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1', 'nope', ''])
      expect(isPublicAddress(ip), ip).toBe(false)
  })
  it('accepts public addresses', () => {
    for (const ip of ['81.2.69.142', '8.8.8.8', '2001:218::1', '::ffff:81.2.69.142']) expect(isPublicAddress(ip), ip).toBe(true)
  })
})

describe('parseGeoMode', () => {
  it('defaults to dbip and reads off and file:', () => {
    expect(parseGeoMode(undefined)).toEqual({ kind: 'dbip' })
    expect(parseGeoMode('')).toEqual({ kind: 'dbip' })
    expect(parseGeoMode('dbip')).toEqual({ kind: 'dbip' })
    expect(parseGeoMode('off')).toEqual({ kind: 'off' })
    expect(parseGeoMode('file:/x/y.mmdb')).toEqual({ kind: 'file', path: '/x/y.mmdb' })
  })
  it('names the setting when the value is unknown', () => {
    expect(() => parseGeoMode('maxmind')).toThrow(/GEOIP/)
    expect(() => parseGeoMode('file:')).toThrow(/GEOIP/)
  })
})

describe('GeoUpdater', () => {
  it('downloads the current month, stores it and records the version', async () => {
    const { f, calls } = fakeFetch({ [url('2026-12')]: GZ })
    const u = new GeoUpdater({ mode: { kind: 'dbip' }, dir, fetch: f, now: at('2026-12-29T10:00:00Z'), log: quiet })
    expect(u.lookup('81.2.69.142')).toBeUndefined()
    await u.start()
    u.stop()
    expect(calls).toEqual([url('2026-12')])
    expect(u.status()).toMatchObject({ mode: 'dbip', loaded: true, version: '2026-12' })
    expect(existsSync(join(dir, 'dbip-city-lite.mmdb'))).toBe(true)
    expect(u.lookup('81.2.69.142')?.country).toBe('GB')
  })

  it('falls back to the previous month when this one is not published yet', async () => {
    const { f, calls } = fakeFetch({ [url('2026-12')]: GZ })
    const u = new GeoUpdater({ mode: { kind: 'dbip' }, dir, fetch: f, now: at('2027-01-01T03:00:00Z'), log: quiet })
    await u.start()
    u.stop()
    expect(calls).toEqual([url('2027-01'), url('2026-12')])
    expect(u.status().version).toBe('2026-12')
  })

  it('restarts offline from the stored file and does not download the same month again', async () => {
    const first = fakeFetch({ [url('2026-12')]: GZ })
    const a = new GeoUpdater({ mode: { kind: 'dbip' }, dir, fetch: first.f, now: at('2026-12-29T10:00:00Z'), log: quiet })
    await a.start()
    a.stop()
    let calls = 0
    const offline = (async () => { calls++; throw new Error('offline') }) as typeof fetch
    const b = new GeoUpdater({ mode: { kind: 'dbip' }, dir, fetch: offline, now: at('2026-12-30T10:00:00Z'), log: quiet })
    await b.start()
    b.stop()
    expect(b.status()).toMatchObject({ loaded: true, version: '2026-12' })
    expect(b.lookup('81.2.69.142')?.country).toBe('GB')
    expect(calls).toBe(0)
  })

  it('keeps the current database when a new download is broken', async () => {
    const bodies: Record<string, Buffer> = { [url('2026-12')]: GZ }
    const { f } = fakeFetch(bodies)
    let now = new Date('2026-12-29T10:00:00Z')
    const logs: string[] = []
    const u = new GeoUpdater({ mode: { kind: 'dbip' }, dir, fetch: f, now: () => now, log: (m) => logs.push(m) })
    await u.start()
    u.stop()
    bodies[url('2027-01')] = gzipSync(Buffer.from('garbage, not a database'))
    now = new Date('2027-01-02T10:00:00Z')
    await u.checkNow()
    expect(u.status().version).toBe('2026-12')
    expect(u.lookup('81.2.69.142')?.country).toBe('GB')
    expect(logs.some((l) => /2027-01/.test(l))).toBe(true)
  })

  it('refuses a download larger than MAX_DB_BYTES', async () => {
    // Zeros compress to almost nothing, so the cap has to be on the decompressed size.
    const huge = gzipSync(Buffer.alloc(MAX_DB_BYTES + 1024))
    const { f } = fakeFetch({ [url('2026-12')]: huge })
    const u = new GeoUpdater({ mode: { kind: 'dbip' }, dir, fetch: f, now: at('2026-12-29T10:00:00Z'), log: quiet })
    await u.start()
    u.stop()
    expect(u.status().loaded).toBe(false)
    expect(existsSync(join(dir, 'dbip-city-lite.mmdb'))).toBe(false)
  }, 60_000)

  it('file mode loads the given file and never fetches', async () => {
    let calls = 0
    const f = (async () => { calls++; throw new Error('no') }) as typeof fetch
    const u = new GeoUpdater({ mode: { kind: 'file', path: FIXTURE }, dir, fetch: f, log: quiet })
    await u.start()
    u.stop()
    expect(calls).toBe(0)
    expect(u.status()).toMatchObject({ mode: 'file', loaded: true })
    expect(u.lookup('81.2.69.142')?.city).toBe('London')
  })

  it('file mode with a broken file loads nothing and says so', async () => {
    const bad = join(dir, 'bad.mmdb')
    writeFileSync(bad, 'nope')
    const logs: string[] = []
    const u = new GeoUpdater({ mode: { kind: 'file', path: bad }, dir, log: (m) => logs.push(m) })
    await u.start()
    u.stop()
    expect(u.status()).toMatchObject({ mode: 'file', loaded: false })
    expect(logs.length).toBeGreaterThan(0)
  })

  it('off mode loads nothing and fetches nothing', async () => {
    let calls = 0
    const f = (async () => { calls++; throw new Error('no') }) as typeof fetch
    const u = new GeoUpdater({ mode: { kind: 'off' }, dir, fetch: f, log: quiet })
    await u.start()
    u.stop()
    expect(calls).toBe(0)
    expect(u.status()).toEqual({ mode: 'off', loaded: false })
    expect(u.lookup('81.2.69.142')).toBeUndefined()
  })
})
