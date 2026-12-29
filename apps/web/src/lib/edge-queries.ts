import { locKey, type GeoStatus } from '@logguber/shared'
import { attackConfig, type AttackConfig } from './attack-config'
import { detectAttacks, networkOf, type Attack, type BanEvent, type Series, type SignalName, type Signals, type Status } from './attacks'
import { BAN_QUERY, banSummary } from './edge'
import { searchLogs } from './server-queries'
import type { LogRow } from './types'

/**
 * Everything the Edge page's live sections need, from Loki: the attacks (range queries at
 * one-minute steps, fed to the detector), and the map, countries, sites and totals
 * (instant queries over the page's range).
 *
 * Each section stands alone. A query Loki refuses — the series limit during a big
 * attack is the likely one — empties its section and names it in `partial`; the rest of
 * the page still arrives.
 */

const LOKI = (process.env.LOKI_URL ?? 'http://localhost:3100').replace(/\/$/, '')
const PROXY = '{service=~".+"} | kind="proxy"'
const BAN = '{service=~".+"} | kind="ban"'
const TOP = 2000
const MAX_LOCATIONS = 300
const FLOOD_LEAD_MS = 60 * 60_000
/** Sites kept per query. `host` is the visitor's Host header, so a scanner sending random
 *  ones must not be able to push the sites queries past Loki's series limit. */
const SITES = 200
const ATTACK_WINDOW_MAX = 1440
/** One Loki query; a slow one costs its section, not the page. */
const LOKI_TIMEOUT_MS = 20_000

export interface MapLocation {
  loc: string
  lat: number
  lon: number
  country?: string
  city?: string
  requests: number
  byInstance: Record<string, number>
  attackId?: string
  status?: Status
  bannedNow: boolean
}
export interface ProxyPoint { instance: string; lat?: number; lon?: number }
export interface CountryRow { country: string; requests: number; banned: number }
export interface SiteRow { instance: string; host: string | null; upstream: string | null; requests: number; s5xx?: number; p95?: number }
export type Section = 'attacks' | 'map' | 'countries' | 'sites' | 'totals'

export interface EdgeOverview {
  geo: GeoStatus | { mode: 'unknown' }
  totals: { requests: number; visitors: number; countries: number; ongoing: number; bannedNow: number }
  attacks: Attack[]
  attacksWindowMinutes: number
  locations: MapLocation[]
  omittedLocations: number
  unlocatedRequests: number
  proxies: ProxyPoint[]
  countries: CountryRow[]
  sites: SiteRow[]
  partial: Section[]
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The per-minute counts the detector reads, as LogQL. Exported so tests can pin them. */
export function signalQueries(cfg: AttackConfig): Record<SignalName, string> {
  const ip = PROXY + ' | ip!=""'
  // IPv4 to its /24 and an uncompressed IPv6 address to its /64, inside Loki, so networks
  // are grouped before `topk` ranks them: a network spread over many quiet addresses
  // cannot fall out of the top N. A compressed IPv6 address (`2001:db8::5`) keeps its full
  // address as its network, which only makes the network signal miss it.
  const net = ip + ' | label_format net=`{{ regexReplaceAll "^([0-9a-fA-F]*:[0-9a-fA-F]*:[0-9a-fA-F]*:[0-9a-fA-F]*):.*$" '
    + '(regexReplaceAll "^([0-9]+[.][0-9]+[.][0-9]+)[.][0-9]+$" .ip "${1}.0/24") "${1}::/64" }}`'
  const probe = '(?i)(' + cfg.probePaths.map(escapeRe).join('|') + ').*'
  const top = (q: string) => 'topk(' + TOP + ', ' + q + ')'
  // Thresholds are applied inside Loki where the detector would drop the point anyway, so
  // only offending series come back: an attacker rotating through paths or addresses
  // cannot push the answer past the series limit and blank the signal. The baseline and the
  // fleet count need quiet addresses too, so they are not filtered.
  const n = (v: number) => String(v)
  return {
    perIp1m: top('sum by (ip, instance) (count_over_time(' + ip + ' [1m])) > ' + n(cfg.floodPerMin)),
    // Only for addresses over the floor this minute: the baseline exists to judge those,
    // and unfiltered it is every visitor of the day, which a busy site's 24 h window
    // pushes past the series limit.
    baselinePerMin: top('sum by (ip, instance) (count_over_time(' + ip + ' [1h] offset 1m))') + ' / 60 and on (ip, instance) (sum by (ip, instance) (count_over_time(' + ip + ' [1m])) > ' + n(cfg.floodPerMin) + ')',
    perNet1m: top('sum by (net, instance) (count_over_time(' + net + ' [1m])) > ' + n(cfg.floodPerMin)),
    netAddresses: top('count by (net, instance) (sum by (net, ip, instance) (count_over_time(' + net + ' [1m]))) >= ' + n(cfg.networkMinAddresses)),
    notFound5m: top('sum by (ip, instance) (count_over_time(' + ip + ' | status="404" [5m])) >= ' + n(cfg.scan404)),
    probe5m: top('sum by (ip, instance) (count_over_time(' + ip + ' | path=~`' + probe + '` [5m])) >= 3'),
    auth5m: top('sum by (ip, instance, path) (count_over_time(' + ip + ' | status=~"401|403" [5m])) >= ' + n(cfg.guessAuth)),
    throttled5m: top('sum by (ip, instance) (count_over_time(' + ip + ' | status="429" or (status="503" and upstream="") [5m])) >= ' + n(cfg.throttled)),
    // Only for addresses seen on two or more proxies: that is all "across the fleet" asks.
    perIp5m: top('sum by (ip, instance) (count_over_time(' + ip + ' [5m])) and on (ip) (count by (ip) (sum by (ip, instance) (count_over_time(' + ip + ' [5m]))) >= 2)'),
    attempts15m: top('sum by (ip, instance, jail) (count_over_time(' + BAN + ' | action="found" | ip!="" [15m])) >= ' + n(cfg.attempts)),
  }
}

type Vector = { metric: Record<string, string>; value: [number, string] }[]
type Matrix = { metric: Record<string, string>; values: [number, string][] }[]

async function loki<T>(path: string, params: Record<string, string>): Promise<T> {
  const url = LOKI + path + '?' + new URLSearchParams(params).toString()
  const res = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(LOKI_TIMEOUT_MS) })
  if (!res.ok) throw new Error('Loki ' + res.status + ': ' + (await res.text().catch(() => '')).slice(0, 200))
  const body = (await res.json()) as { status?: string; data?: { result?: T } }
  if (body.status && body.status !== 'success') throw new Error('Loki answered ' + body.status)
  return (body.data?.result ?? []) as T
}
// Times go to Loki in nanoseconds, as the rest of the console sends them: Loki reads a
// whole number as nanoseconds, so whole seconds would ask about 1970.
const ns = (ms: number) => String(ms * 1e6)
const instant = (query: string, nowMs: number) => loki<Vector>('/loki/api/v1/query', { query, time: ns(nowMs) })
const range = (query: string, startMs: number, endMs: number) =>
  loki<Matrix>('/loki/api/v1/query_range', { query, start: ns(startMs), end: ns(endMs), step: '60' })

const toSeries = (m: Matrix): Series[] =>
  m.map((s) => ({ labels: s.metric, points: s.values.map(([t, v]) => [Math.round(Number(t) * 1000), Number(v)] as [number, number]) }))
const val = (v: [number, string]) => Number(v[1]) || 0

function parseLoc(loc: string | undefined): { lat: number; lon: number } | undefined {
  if (!loc) return undefined
  const [a, b] = loc.split(',').map(Number)
  return Number.isFinite(a) && Number.isFinite(b) ? { lat: a, lon: b } : undefined
}

async function geoStatus(env: Record<string, string | undefined>): Promise<EdgeOverview['geo']> {
  const base = (env.INGEST_INTERNAL_URL ?? 'http://localhost:8080').replace(/\/$/, '')
  try {
    const res = await fetch(base + '/internal/geo', { headers: { 'x-console-secret': env.CONSOLE_SECRET ?? '' }, cache: 'no-store', signal: AbortSignal.timeout(5_000) })
    if (!res.ok) return { mode: 'unknown' }
    return (await res.json()) as GeoStatus
  } catch {
    return { mode: 'unknown' }
  }
}

function banEvents(rows: LogRow[]): BanEvent[] {
  const out: BanEvent[] = []
  for (const r of rows) {
    if (r.kind !== 'ban' || !r.ip || !r.jail) continue
    if (r.banAction !== 'ban' && r.banAction !== 'unban') continue
    out.push({ ts: r.ts, instance: r.instance ?? 'unknown', ip: r.ip, jail: r.jail, action: r.banAction })
  }
  return out
}

/** A regex matching every source's addresses: the address itself, or a network's prefix. */
function sourcesRegex(attacks: Attack[]): string {
  // The detector only lets address characters through; this is the second lock on the
  // door, since the result goes inside a backquoted LogQL string.
  const parts = attacks.filter((a) => /^[0-9a-fA-F:.]+(\/\d{1,3})?$/.test(a.source)).map((a) => {
    if (!a.network) return escapeRe(a.source)
    const base = a.source.slice(0, a.source.indexOf('/'))
    return base.includes(':') ? escapeRe(base.replace(/::$/, ':')) + '.*' : escapeRe(base.replace(/0$/, '')) + '[0-9]+'
  })
  return '(?i)(' + parts.join('|') + ')'
}

export async function edgeOverview(
  minutes: number,
  opts: { nowMs?: number; env?: Record<string, string | undefined> } = {},
): Promise<EdgeOverview> {
  const env = opts.env ?? process.env
  const cfg = attackConfig(env)
  // The end of the minute in progress, so its lines count now. Loki puts each step's count
  // at the step's end; ending at the last whole minute left a flood unseen for up to a
  // minute after it began.
  const nowMs = Math.ceil((opts.nowMs ?? Date.now()) / 60_000) * 60_000
  const attackMinutes = Math.min(minutes, ATTACK_WINDOW_MAX)
  const startMs = nowMs - attackMinutes * 60_000
  const partial = new Set<Section>()
  const R = '[' + minutes + 'm]'
  const safe = async <T>(section: Section, fallback: T, fn: () => Promise<T>): Promise<T> => {
    try { return await fn() } catch { partial.add(section); return fallback }
  }

  const q = signalQueries(cfg)
  const names = Object.keys(q) as SignalName[]

  const [signals, bansOutcome, geo, locRows, unlocated, countryRows, siteRows, site5xx, siteP95, proxyRows, reqTotal, visitorCount] = await Promise.all([
    // Each signal on its own: one Loki refuses leaves the other kinds working, and the
    // detector is told which are missing rather than handed an empty answer.
    Promise.all(names.map(async (n) => {
      // Floods are judged against their own history, so their signals start an hour early:
      // a flood already under way when the window opens has a high baseline by its first
      // minute shown, and would never be found.
      const from = n === 'perIp1m' || n === 'baselinePerMin' ? startMs - FLOOD_LEAD_MS : startMs
      try { return { n, series: toSeries(await range(q[n], from, nowMs)), ok: true } }
      catch { partial.add('attacks'); return { n, series: [] as Series[], ok: false } }
    })).then((results) => ({
      ...(Object.fromEntries(results.map((r) => [r.n, r.series])) as unknown as Signals),
      unavailable: results.filter((r) => !r.ok).map((r) => r.n),
    })),
    // An hour before the window too, so a ban made just before an attack began is seen.
    searchLogs({ q: BAN_QUERY, minutes: attackMinutes + 60, limit: 2000, startMs: startMs - 3_600_000, endMs: nowMs + 60_000 }),
    geoStatus(env),
    safe('map', [] as Vector, () => instant('sum by (loc, country, city, instance) (count_over_time(' + PROXY + ' | loc!="" ' + R + '))', nowMs)),
    safe('map', [] as Vector, () => instant('sum(count_over_time(' + PROXY + ' | loc="" ' + R + '))', nowMs)),
    safe('countries', [] as Vector, () => instant('sum by (country) (count_over_time(' + PROXY + ' | country!="" ' + R + '))', nowMs)),
    safe('sites', [] as Vector, () => instant('topk(' + SITES + ', sum by (instance, host, upstream) (count_over_time(' + PROXY + ' ' + R + ')))', nowMs)),
    safe('sites', [] as Vector, () => instant('topk(' + SITES + ', sum by (instance, host, upstream) (count_over_time(' + PROXY + ' | status=~"5.." ' + R + ')))', nowMs)),
    safe('sites', [] as Vector, () => instant('topk(' + SITES + ', quantile_over_time(0.95, ' + PROXY + ' | duration_ms!="" | unwrap duration_ms ' + R + ') by (instance, host, upstream))', nowMs)),
    safe('map', [] as Vector, () => instant('sum by (instance, source_loc) (count_over_time(' + PROXY + ' ' + R + '))', nowMs)),
    safe('totals', [] as Vector, () => instant('sum(count_over_time(' + PROXY + ' ' + R + '))', nowMs)),
    safe('totals', [] as Vector, () => instant('count(sum by (ip) (count_over_time(' + PROXY + ' | ip!="" ' + R + ')))', nowMs)),
  ])

  // Bans: the newest state per host, jail and address, and where each banned address is.
  if (bansOutcome.error) partial.add('attacks')
  const banRows = bansOutcome.rows
  const current = banSummary(banRows, { startMs, endMs: nowMs, buckets: 1 }).current
  const banRowByIp = new Map<string, LogRow>()
  for (const r of banRows) if (r.ip && !banRowByIp.has(r.ip)) banRowByIp.set(r.ip, r)
  const bannedIps = new Set(current.map((c) => c.ip))
  const bannedLocs = new Set<string>()
  const bannedByCountry = new Map<string, number>()
  for (const ip of bannedIps) {
    const r = banRowByIp.get(ip)
    if (r?.loc) bannedLocs.add(r.loc)
    if (r?.country) bannedByCountry.set(r.country, (bannedByCountry.get(r.country) ?? 0) + 1)
  }

  // The lead-in hour finds floods already under way; one that ended before the window is
  // not part of it.
  const attacks = detectAttacks(signals, banEvents(banRows), cfg, nowMs).filter((a) => a.lastMs >= startMs)

  // Where each attacker is: its busiest location over the range.
  const attackerLoc = new Map<string, { loc: string; country?: string; city?: string }>()
  if (attacks.length) {
    const rows = await safe('map', [] as Vector, () =>
      instant('sum by (ip, loc, country, city) (count_over_time(' + PROXY + ' | ip=~`' + sourcesRegex(attacks) + '` | loc!="" ' + R + '))', nowMs))
    const best = new Map<string, number>()
    for (const r of rows) {
      const owner = attacks.find((a) => (a.network ? networkOf(r.metric.ip ?? '') === a.source : a.source === r.metric.ip))
      if (!owner || !r.metric.loc) continue
      const n = val(r.value)
      if (n > (best.get(owner.id) ?? -1)) {
        best.set(owner.id, n)
        attackerLoc.set(owner.id, { loc: r.metric.loc, country: r.metric.country, city: r.metric.city })
      }
    }
  }

  // Locations: summed over proxies, the busiest kept, every attacker's kept.
  const byLoc = new Map<string, MapLocation>()
  for (const r of locRows) {
    const p = parseLoc(r.metric.loc)
    if (!p) continue
    const k = locKey(p.lat, p.lon)
    const l = byLoc.get(k) ?? { loc: k, lat: p.lat, lon: p.lon, requests: 0, byInstance: {}, bannedNow: false }
    const n = val(r.value)
    l.requests += n
    const inst = r.metric.instance ?? 'unknown'
    l.byInstance[inst] = (l.byInstance[inst] ?? 0) + n
    if (r.metric.country) l.country ??= r.metric.country
    if (r.metric.city) l.city ??= r.metric.city
    byLoc.set(k, l)
  }
  const rankStatus = (s: Status) => (s === 'ongoing' ? 0 : s === 'banned' ? 1 : 2)
  for (const a of [...attacks].sort((x, y) => rankStatus(x.status) - rankStatus(y.status))) {
    const where = attackerLoc.get(a.id)
    const l = where && byLoc.get(where.loc)
    if (l && !l.attackId) { l.attackId = a.id; l.status = a.status }
  }
  for (const l of byLoc.values()) l.bannedNow = bannedLocs.has(l.loc)
  const all = [...byLoc.values()].sort((a, b) => b.requests - a.requests)
  // Past the cap, only attackers that still matter: a stopped scanner is not worth a dot.
  const locations = all.filter((l, i) => i < MAX_LOCATIONS || (l.attackId && l.status !== 'stopped'))

  // Proxies: each at the place its agent most often connects from.
  const proxyBest = new Map<string, { n: number; loc?: string }>()
  for (const r of proxyRows) {
    const inst = r.metric.instance
    if (!inst) continue
    const n = val(r.value)
    const cur = proxyBest.get(inst) ?? { n: -1 }
    if (r.metric.source_loc && n > cur.n) proxyBest.set(inst, { n, loc: r.metric.source_loc })
    else if (!proxyBest.has(inst)) proxyBest.set(inst, { n: -1 })
  }
  for (const a of attacks) for (const t of a.targets) if (!proxyBest.has(t.instance)) proxyBest.set(t.instance, { n: -1 })
  const proxies: ProxyPoint[] = [...proxyBest.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([instance, b]) => {
    const p = parseLoc(b.loc)
    return p ? { instance, lat: p.lat, lon: p.lon } : { instance }
  })

  const countries: CountryRow[] = countryRows
    .filter((r) => r.metric.country)
    .map((r) => ({ country: r.metric.country, requests: val(r.value), banned: bannedByCountry.get(r.metric.country) ?? 0 }))
    .sort((a, b) => b.requests - a.requests)

  const siteKey = (m: Record<string, string>) => [m.instance ?? '', m.host ?? '', m.upstream ?? ''].join('\u0000')
  const s5 = new Map(site5xx.map((r) => [siteKey(r.metric), val(r.value)]))
  const p95 = new Map(siteP95.map((r) => [siteKey(r.metric), val(r.value)]))
  const sites: SiteRow[] = siteRows
    .map((r) => {
      const k = siteKey(r.metric)
      const row: SiteRow = {
        instance: r.metric.instance ?? 'unknown', host: r.metric.host || null, upstream: r.metric.upstream || null,
        requests: val(r.value),
      }
      // A site missing from a 5xx answer that hit its cap may have errors that were not
      // returned: unknown, never a confident 0%.
      const s5xx = s5.get(k) ?? (site5xx.length >= SITES ? undefined : 0)
      if (s5xx !== undefined) row.s5xx = s5xx
      if (p95.has(k)) row.p95 = p95.get(k)
      return row
    })
    .sort((a, b) => b.requests - a.requests)

  return {
    geo,
    totals: {
      requests: reqTotal[0] ? val(reqTotal[0].value) : 0,
      visitors: visitorCount[0] ? val(visitorCount[0].value) : 0,
      countries: countries.length,
      ongoing: attacks.filter((a) => a.status === 'ongoing').length,
      bannedNow: bannedIps.size,
    },
    attacks,
    attacksWindowMinutes: attackMinutes,
    locations,
    omittedLocations: all.length - locations.length,
    unlocatedRequests: unlocated[0] ? val(unlocated[0].value) : 0,
    proxies,
    countries,
    sites,
    partial: [...partial],
  }
}
