import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, openSync, writeSync, closeSync, fsyncSync } from 'node:fs'
import { join } from 'node:path'
import { createGunzip } from 'node:zlib'
import { Readable } from 'node:stream'
import { Reader } from 'mmdb-lib'
import type { CityResponse } from 'mmdb-lib'
import type { Geo, GeoStatus } from '@logguber/shared'

/**
 * The gateway's IP location database: DB-IP's free "IP to City Lite", fetched once a day
 * (a new one appears monthly), or a file the operator supplies, or nothing.
 *
 * Only the database comes in. No visitor address ever leaves the server: lookups are a
 * walk through a file held in memory.
 */

export type GeoMode = { kind: 'dbip' } | { kind: 'off' } | { kind: 'file'; path: string }

/** Ceiling on the decompressed database. The real file is ~130 MB; the cap is on what
 *  comes out of gunzip because a compressed body says nothing about its unpacked size. */
export const MAX_DB_BYTES = 512 * 1024 * 1024
export const DOWNLOAD_TIMEOUT_MS = 600_000
/** A database is accepted only if at least one of these resolves to a country. The
 *  public ones cover DB-IP; the last two are records in MaxMind's test database, so the
 *  fixture passes the same check. */
export const PROBE_IPS = ['8.8.8.8', '1.1.1.1', '81.2.69.142', '2001:218::1']
const CHECK_EVERY_MS = 24 * 60 * 60 * 1000
const FILE = 'dbip-city-lite.mmdb'
const META = 'dbip-city-lite.json'

export function parseGeoMode(raw: string | undefined): GeoMode {
  const v = (raw ?? '').trim()
  if (v === '' || v === 'dbip') return { kind: 'dbip' }
  if (v === 'off') return { kind: 'off' }
  if (v.startsWith('file:') && v.length > 'file:'.length) return { kind: 'file', path: v.slice('file:'.length) }
  throw new Error('GEOIP must be dbip, off or file:/path/to.mmdb (got ' + JSON.stringify(v.slice(0, 80)) + ')')
}

export interface GeoDb {
  lookup(ip: string): Geo | undefined
}

/** Opens an MMDB file (DB-IP or MaxMind City layout). Throws unless it parses and a probe
 *  address resolves, so a truncated or wrong file is refused before it replaces a good one. */
export function openGeoDb(buf: Buffer): GeoDb {
  const reader = new Reader<CityResponse>(buf)
  const lookup = (ip: string): Geo | undefined => {
    let r: CityResponse | null
    try { r = reader.get(ip) } catch { return undefined }
    if (!r) return undefined
    const g: Geo = {}
    const country = r.country?.iso_code ?? r.registered_country?.iso_code
    if (country) g.country = country
    const city = r.city?.names?.en
    if (city) g.city = city
    const lat = r.location?.latitude
    const lon = r.location?.longitude
    if (typeof lat === 'number' && typeof lon === 'number') { g.lat = lat; g.lon = lon }
    return Object.keys(g).length ? g : undefined
  }
  if (!PROBE_IPS.some((ip) => lookup(ip)?.country)) throw new Error('database resolves none of the probe addresses')
  return { lookup }
}

function monthOf(d: Date): string {
  return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0')
}
function previousMonth(d: Date): string {
  return monthOf(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1)))
}
const dbipUrl = (month: string) => `https://download.db-ip.com/free/dbip-city-lite-${month}.mmdb.gz`

class NotPublished extends Error {}

export class GeoUpdater {
  private db: GeoDb | undefined
  private version: string | undefined
  private updatedAt: number | undefined
  private timer: NodeJS.Timeout | undefined
  private running: Promise<void> | undefined
  private readonly mode: GeoMode
  private readonly dir: string
  private readonly fetch: typeof fetch
  private readonly now: () => Date
  private readonly log: (msg: string) => void

  constructor(opts: { mode: GeoMode; dir: string; fetch?: typeof fetch; now?: () => Date; log?: (msg: string) => void }) {
    this.mode = opts.mode
    this.dir = opts.dir
    this.fetch = opts.fetch ?? globalThis.fetch
    this.now = opts.now ?? (() => new Date())
    this.log = opts.log ?? ((m) => console.log(JSON.stringify({ msg: 'geoip: ' + m })))
  }

  lookup(ip: string): Geo | undefined {
    return this.db?.lookup(ip)
  }

  status(): GeoStatus {
    const s: GeoStatus = { mode: this.mode.kind, loaded: !!this.db }
    if (this.version) s.version = this.version
    if (this.updatedAt) s.updatedAt = this.updatedAt
    return s
  }

  /** Loads what is on disk, checks for a newer database once, then once a day. Never
   *  throws: a gateway without locations still stores every line. */
  async start(): Promise<void> {
    if (this.mode.kind === 'off') return
    if (this.mode.kind === 'file') {
      try {
        this.db = openGeoDb(readFileSync(this.mode.path))
        this.updatedAt = this.now().getTime()
      } catch (e) {
        this.log('could not load ' + this.mode.path + ': ' + (e as Error).message)
      }
      return
    }
    this.loadStored()
    await this.checkNow()
    this.timer = setInterval(() => { void this.checkNow() }, CHECK_EVERY_MS)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }

  /** One update check. Concurrent callers share the one in flight. */
  checkNow(): Promise<void> {
    if (this.mode.kind !== 'dbip') return Promise.resolve()
    this.running ??= this.check().finally(() => { this.running = undefined })
    return this.running
  }

  private loadStored(): void {
    try {
      const meta = JSON.parse(readFileSync(join(this.dir, META), 'utf8')) as { version?: string; updatedAt?: number }
      this.db = openGeoDb(readFileSync(join(this.dir, FILE)))
      this.version = typeof meta.version === 'string' ? meta.version : undefined
      this.updatedAt = typeof meta.updatedAt === 'number' ? meta.updatedAt : undefined
    } catch {
      // Nothing stored yet, or a stored file that no longer opens: the check fetches one.
    }
  }

  private async check(): Promise<void> {
    const now = this.now()
    const months = [monthOf(now), previousMonth(now)]
    // The newest month that could exist is already installed: nothing to do. The previous
    // month counts as current until this month's file is published.
    if (this.db && this.version === months[0]) return
    for (const month of months) {
      if (this.db && this.version === month) return
      try {
        await this.install(month)
        return
      } catch (e) {
        if (e instanceof NotPublished) continue
        this.log('update to ' + month + ' failed, keeping ' + (this.version ?? 'no database') + ': ' + (e as Error).message)
        return
      }
    }
    this.log('no database published for ' + months.join(' or '))
  }

  private async install(month: string): Promise<void> {
    const res = await this.fetch(dbipUrl(month), { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) })
    if (res.status === 404) throw new NotPublished()
    if (!res.ok || !res.body) throw new Error('download answered ' + res.status)
    const buf = await gunzipCapped(res.body, MAX_DB_BYTES)
    const db = openGeoDb(buf)
    mkdirSync(this.dir, { recursive: true })
    const tmp = join(this.dir, '.' + FILE + '.tmp')
    try {
      writeDurably(tmp, buf)
      renameSync(tmp, join(this.dir, FILE))
    } finally {
      rmSync(tmp, { force: true })
    }
    const updatedAt = this.now().getTime()
    writeFileSync(join(this.dir, META), JSON.stringify({ version: month, updatedAt }) + '\n')
    this.db = db
    this.version = month
    this.updatedAt = updatedAt
    this.log('installed DB-IP City Lite ' + month)
  }
}

function writeDurably(path: string, buf: Buffer): void {
  const fd = openSync(path, 'w', 0o644)
  try {
    let off = 0
    while (off < buf.length) off += writeSync(fd, buf, off)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

/** Gunzips a response body, failing as soon as the output passes `cap` bytes. */
async function gunzipCapped(body: ReadableStream<Uint8Array>, cap: number): Promise<Buffer> {
  const gunzip = createGunzip()
  const source = Readable.fromWeb(body as import('node:stream/web').ReadableStream<Uint8Array>)
  source.on('error', (e) => gunzip.destroy(e))
  source.pipe(gunzip)
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of gunzip as AsyncIterable<Buffer>) {
    total += chunk.length
    if (total > cap) {
      source.destroy()
      gunzip.destroy()
      throw new Error('database is larger than ' + cap + ' bytes')
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}
