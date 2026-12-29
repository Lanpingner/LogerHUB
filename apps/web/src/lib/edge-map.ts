import type { Attack, AttackKind } from './attacks'
import type { EdgeOverview, MapLocation, SiteRow } from './edge-queries'
import { C } from './tokens'

/** Drawing rules for the Edge page's map and attacks list. */

export type DotTone = 'visitor' | 'ongoing' | 'banned' | 'stopped'

/** The console's own colours: blue for traffic, amber for an attack going on, red for
 *  banned, grey for an attack that stopped. */
export const TONE: Record<DotTone, string> = {
  visitor: C.info,
  ongoing: C.warning,
  banned: C.error,
  stopped: C.muted,
}

/** An attacker's status wins: an address that is banned and still sending is going on. */
export function dotColour(l: MapLocation): DotTone {
  if (l.attackId && l.status) return l.status
  return l.bannedNow ? 'banned' : 'visitor'
}

const scale = (v: number, max: number) => (max > 0 ? Math.min(1, Math.sqrt(Math.max(0, v) / max)) : 0)

export function dotRadius(requests: number, max: number): number {
  return 3.5 + (18 - 3.5) * scale(requests, max)
}

export function lineWidth(requests: number, max: number): number {
  return 1 + 5 * scale(requests, max)
}

export function countryShade(requests: number, max: number): number {
  if (requests <= 0) return 0
  return 0.25 + 0.75 * scale(requests, max)
}

const KIND_LABEL: Record<AttackKind, string> = {
  flood: 'Flood',
  network: 'Flood (network)',
  guessing: 'Password guessing',
  scanning: 'Scanning',
  throttled: 'Throttled',
  attempts: 'fail2ban attempts',
  fleet: 'Across the fleet',
}

const ago = (ms: number) => {
  const m = Math.floor(ms / 60_000)
  return m < 1 ? 'just now' : m + ' min ago'
}

export function attackLabel(a: Attack, nowMs: number): { kind: string; status: string } {
  const kind = KIND_LABEL[a.kind]
  if (a.status === 'ongoing') return { kind, status: 'Going on' }
  if (a.status === 'banned') {
    const ts = Math.max(...a.targets.map((t) => t.ban?.ts ?? -Infinity))
    return { kind, status: 'Banned ' + ago(nowMs - ts) }
  }
  return { kind, status: 'Stopped ' + ago(nowMs - a.lastMs) }
}

export function kindLabel(k: AttackKind): string {
  return KIND_LABEL[k]
}

let names: Intl.DisplayNames | undefined
export function countryName(code: string): string {
  try {
    names ??= new Intl.DisplayNames(['en'], { type: 'region' })
    const n = names.of(code)
    return n && n !== code ? n : code
  } catch {
    return code
  }
}

/** What the map must say over itself, if anything: no database, or a refused query. */
export function mapNotice(o: EdgeOverview): string | undefined {
  if (o.geo.mode === 'off') return 'Location lookup is turned off'
  if (o.geo.mode !== 'unknown' && !o.geo.loaded) return 'Locations appear once the IP database has downloaded — it is fetched by the gateway at startup'
  if (o.partial.includes('map')) return 'Too many addresses to count exactly — some places may be missing from the map'
  return undefined
}

// Attacks going on and banned now keep their number when a signal fails: an operator under
// attack must see the attacks that were found, and the attacks list says it is partial.
const TOTAL_SECTION: Partial<Record<keyof EdgeOverview['totals'], EdgeOverview['partial'][number]>> = {
  requests: 'totals', visitors: 'totals', countries: 'countries',
}

/** A total as shown: a dash when the query behind it failed, never a confident 0. */
export function totalValue(o: EdgeOverview, key: keyof EdgeOverview['totals']): string {
  const section = TOTAL_SECTION[key]
  return section && o.partial.includes(section) ? '—' : o.totals[key].toLocaleString()
}

/** Shown when the last refresh failed and the page is holding an older answer. */
export function staleNotice(q: { isError: boolean; errorUpdatedAt: number; dataUpdatedAt: number }): string | undefined {
  if (!q.isError || q.errorUpdatedAt < q.dataUpdatedAt) return undefined
  const since = q.dataUpdatedAt ? new Date(q.dataUpdatedAt).toLocaleTimeString() : 'the page opened'
  return 'Live data unavailable since ' + since + ' — what is shown may be out of date'
}

/** Every attack going on or banned, and the newest `stoppedLimit` stopped ones. */
export function visibleAttacks(attacks: Attack[], stoppedLimit = 20): { shown: Attack[]; hiddenStopped: number } {
  const live = attacks.filter((a) => a.status !== 'stopped')
  const stopped = attacks.filter((a) => a.status === 'stopped')
  return { shown: [...live, ...stopped.slice(0, stoppedLimit)], hiddenStopped: Math.max(0, stopped.length - stoppedLimit) }
}

const PLAIN = /^[A-Za-z0-9._:-]+$/

/** The explorer search for one site. `host` comes from the visitor's Host header, so a
 *  value with spaces, wildcards or quotes is left out rather than searched as something
 *  else; the instance alone still narrows it. */
export function siteQuery(r: SiteRow): string {
  let q = 'kind:proxy'
  if (PLAIN.test(r.instance)) q += ' instance:' + r.instance
  if (r.host && PLAIN.test(r.host)) q += ' host:' + r.host
  return q
}
