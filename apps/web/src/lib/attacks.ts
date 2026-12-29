import { inCidr, ipBytes, isPublicAddress } from '@logguber/shared'
import type { AttackConfig } from './attack-config'

/**
 * Attack detection for the Edge page, from per-minute counts Loki computes over proxy and
 * ban lines. Pure: the counts come in, the attacks go out, and every rule that decides
 * what the operator is told lives here where the tests can pin it.
 *
 * The vocabulary: a *held minute* is one where a signal crosses its threshold; held
 * minutes close together make an *episode*; the episodes of one source that overlap in
 * time make one *attack*, which is one line on the page.
 */

/** In order of strength: an address that floods and scans is listed as a flood. */
export const KIND_ORDER = ['flood', 'network', 'guessing', 'scanning', 'throttled', 'attempts', 'fleet'] as const
export type AttackKind = (typeof KIND_ORDER)[number]
export type Status = 'ongoing' | 'banned' | 'stopped'

/** One Loki series at 60 s steps: `[minuteMs, value]`. */
export interface Series {
  labels: Record<string, string>
  points: [number, number][]
}

export interface Signals {
  /** Requests per address per proxy in the last minute. Labels `ip`, `instance`. */
  perIp1m: Series[]
  /** That address's average requests per minute over the hour before. */
  baselinePerMin: Series[]
  /** Requests per network (`net`) per proxy in the last minute. */
  perNet1m: Series[]
  /** Distinct addresses seen in that network that minute. */
  netAddresses: Series[]
  notFound5m: Series[]
  probe5m: Series[]
  /** `401`/`403` per address, proxy and `path`. */
  auth5m: Series[]
  throttled5m: Series[]
  /** All requests per address per proxy over 5 minutes, for "across the fleet". */
  perIp5m: Series[]
  /** fail2ban `Found` lines per address, `instance` and `jail`. */
  attempts15m: Series[]
  /** Signals Loki could not answer. A missing baseline must not read as a baseline of 0,
   *  which would make every busy client a flood. */
  unavailable?: SignalName[]
}

/** The names of the count series, without the bookkeeping field. */
export type SignalName = Exclude<keyof Signals, 'unavailable'>

export interface BanEvent {
  ts: number
  instance: string
  ip: string
  jail: string
  action: 'ban' | 'unban'
}

export interface AttackTarget {
  instance: string
  status: Status
  ban?: { jail: string; ts: number }
}

export interface Attack {
  id: string
  kind: AttackKind
  also: AttackKind[]
  /** An address, or a network such as `198.51.100.0/24`. */
  source: string
  network: boolean
  addresses: number
  startMs: number
  lastMs: number
  status: Status
  targets: AttackTarget[]
  /** The signal's value at its last held minute, over `window`. */
  rate: number
  window: '1m' | '5m' | '15m'
  peak: number
  path?: string
  jail?: string
  acrossFleet: boolean
  /** Set when a ban exists but requests keep coming: the page must not look calm. */
  note?: string
}

const WINDOW: Record<AttackKind, Attack['window']> = {
  flood: '1m', network: '1m', guessing: '5m', scanning: '5m', throttled: '5m', attempts: '15m', fleet: '5m',
}

const WINDOW_MS: Record<Attack['window'], number> = { '1m': 60_000, '5m': 300_000, '15m': 900_000 }

/** IPv4 → its /24, IPv6 → its /64. An IPv4-mapped IPv6 address counts as IPv4. */
export function networkOf(ip: string): string {
  const b = ipBytes(ip)
  if (!b) return ip
  if (b.length === 4) return `${b[0]}.${b[1]}.${b[2]}.0/24`
  const groups = [0, 2, 4, 6].map((i) => ((b[i] << 8) | b[i + 1]).toString(16))
  return groups.join(':') + '::/64'
}

interface Episode {
  kind: AttackKind
  source: string
  network: boolean
  instance: string
  path?: string
  jail?: string
  startMs: number
  lastMs: number
  rate: number
  peak: number
  addresses: number
}

type Held = Map<string, { kind: AttackKind; source: string; network: boolean; instance: string; path?: string; jail?: string; points: Map<number, number>; addresses: Map<number, number> }>

function index(series: Series[], key: (l: Record<string, string>) => string): Map<string, Map<number, number>> {
  const out = new Map<string, Map<number, number>>()
  for (const s of series) {
    const k = key(s.labels)
    const m = out.get(k) ?? new Map<number, number>()
    for (const [t, v] of s.points) m.set(t, (m.get(t) ?? 0) + v)
    out.set(k, m)
  }
  return out
}

export function detectAttacks(s: Signals, bans: BanEvent[], cfg: AttackConfig, nowMs: number): Attack[] {
  const quietMs = cfg.quietMin * 60_000
  const usable = (source: string, network: boolean): boolean => {
    // Address characters only: a source ends up inside LogQL (the attacker-location query)
    // and in the explorer's search box.
    if (!(network ? /^[0-9a-fA-F:.]+\/\d{1,3}$/ : /^[0-9a-fA-F:.]+$/).test(source)) return false
    const base = network ? source.slice(0, source.indexOf('/')) : source
    if (!isPublicAddress(base)) return false
    // A network is ignored only by an entry that covers all of it. A narrower entry (your
    // monitor's /28 inside a /24) must not hide everyone else in that network.
    const netBits = network ? Number(source.slice(source.indexOf('/') + 1)) : 0
    return !cfg.ignore.some((c) => {
      if (!network) return inCidr(source, c)
      const slash = c.indexOf('/')
      const bits = slash === -1 ? Infinity : Number(c.slice(slash + 1))
      return bits <= netBits && inCidr(base, c)
    })
  }

  const held: Held = new Map()
  const hold = (kind: AttackKind, labels: Record<string, string>, t: number, v: number, extra: { network?: boolean; addresses?: number } = {}) => {
    const network = !!extra.network
    const source = network ? labels.net : labels.ip
    const instance = labels.instance ?? ''
    if (!source || !usable(source, network)) return
    const path = kind === 'guessing' ? labels.path : undefined
    const jail = kind === 'attempts' ? labels.jail : undefined
    const key = [kind, source, instance, path ?? '', jail ?? ''].join('\u0000')
    let h = held.get(key)
    if (!h) {
      h = { kind, source, network, instance, path, jail, points: new Map(), addresses: new Map() }
      held.set(key, h)
    }
    h.points.set(t, Math.max(h.points.get(t) ?? 0, v))
    if (extra.addresses !== undefined) h.addresses.set(t, extra.addresses)
  }
  const ipKey = (l: Record<string, string>) => (l.ip ?? '') + '\u0000' + (l.instance ?? '')
  const netKey = (l: Record<string, string>) => (l.net ?? '') + '\u0000' + (l.instance ?? '')

  // Flood: over the floor and over its own usual rate. No baseline means a new address,
  // which counts as an average of 0 — new and loud is exactly what a flood looks like.
  //
  // Once held, a flood stays held while it stays over the floor: its own earlier minutes
  // raise the trailing hour's average, and without this a steady flood stopped counting
  // after about seven minutes — and could then read as banned while still sending.
  const baseline = index(s.baselinePerMin, ipKey)
  // Without a baseline (Loki refused it) a flood needs floor x factor on its own: high
  // enough that an ordinary busy client is not listed, low enough that refusing the
  // baseline cannot hide a real flood.
  const noBaseline = !!s.unavailable?.includes('baselinePerMin')
  for (const x of s.perIp1m) {
    const b = baseline.get(ipKey(x.labels))
    let prevHeld = -Infinity
    for (const [t, v] of [...x.points].sort((p, q) => p[0] - q[0])) {
      // Over floor x factor is a flood whatever its history: a flood older than the hour
      // of lead-in has raised its own baseline to match, and the ratio alone would miss it.
      const ceiling = v > cfg.floodPerMin * cfg.floodFactor
      const fresh = ceiling || (!noBaseline && v > cfg.floodPerMin && v > cfg.floodFactor * (b?.get(t) ?? 0))
      // A dip shorter than the quiet period is the same flood, as for every other signal.
      const sustained = v > cfg.floodPerMin && t - prevHeld < quietMs
      if (fresh || sustained) {
        hold('flood', x.labels, t, v)
        prevHeld = t
      }
    }
  }
  const netAddr = index(s.netAddresses, netKey)
  for (const x of s.perNet1m) {
    const a = netAddr.get(netKey(x.labels))
    for (const [t, v] of x.points) {
      const n = a?.get(t) ?? 0
      if (v > cfg.floodPerMin && n >= cfg.networkMinAddresses) hold('network', x.labels, t, v, { network: true, addresses: n })
    }
  }
  for (const x of s.notFound5m) for (const [t, v] of x.points) if (v >= cfg.scan404) hold('scanning', x.labels, t, v)
  for (const x of s.probe5m) for (const [t, v] of x.points) if (v >= 3) hold('scanning', x.labels, t, v)
  for (const x of s.auth5m) for (const [t, v] of x.points) if (v >= cfg.guessAuth) hold('guessing', x.labels, t, v)
  for (const x of s.throttled5m) for (const [t, v] of x.points) if (v >= cfg.throttled) hold('throttled', x.labels, t, v)
  for (const x of s.attempts15m) for (const [t, v] of x.points) if (v >= cfg.attempts) hold('attempts', x.labels, t, v)

  // Across the fleet on its own: at least fleetMin on each of two or more proxies in the
  // same 5 minutes. A total spread thinly over proxies is ordinary traffic.
  const perIp5m = new Map<string, Map<string, Map<number, number>>>() // ip -> instance -> t -> v
  for (const x of s.perIp5m) {
    const ip = x.labels.ip
    if (!ip) continue
    const byInst = perIp5m.get(ip) ?? new Map()
    const m = byInst.get(x.labels.instance ?? '') ?? new Map<number, number>()
    for (const [t, v] of x.points) m.set(t, (m.get(t) ?? 0) + v)
    byInst.set(x.labels.instance ?? '', m)
    perIp5m.set(ip, byInst)
  }
  for (const [ip, byInst] of perIp5m) {
    const times = new Set<number>()
    for (const m of byInst.values()) for (const t of m.keys()) times.add(t)
    for (const t of times) {
      const over = [...byInst].filter(([, m]) => (m.get(t) ?? 0) >= cfg.fleetMin)
      if (over.length >= 2) for (const [instance, m] of over) hold('fleet', { ip, instance }, t, m.get(t)!)
    }
  }

  // Held minutes → episodes. A gap shorter than the quiet period does not end one.
  const episodes: Episode[] = []
  for (const h of held.values()) {
    const ts = [...h.points.keys()].sort((a, b) => a - b)
    let cur: Episode | undefined
    for (const t of ts) {
      const v = h.points.get(t)!
      if (cur && t - cur.lastMs < quietMs) {
        cur.lastMs = t
        cur.rate = v
        cur.peak = Math.max(cur.peak, v)
        cur.addresses = Math.max(cur.addresses, h.addresses.get(t) ?? 0)
        continue
      }
      cur = {
        kind: h.kind, source: h.source, network: h.network, instance: h.instance, path: h.path, jail: h.jail,
        startMs: t, lastMs: t, rate: v, peak: v, addresses: h.addresses.get(t) ?? 0,
      }
      episodes.push(cur)
    }
  }

  // Episodes of one source that overlap (allowing the quiet period) → one attack.
  const bySource = new Map<string, Episode[]>()
  for (const e of episodes) {
    const list = bySource.get(e.source) ?? []
    list.push(e)
    bySource.set(e.source, list)
  }
  const clusters: Episode[][] = []
  for (const list of bySource.values()) {
    list.sort((a, b) => a.startMs - b.startMs)
    let cur: Episode[] = []
    let end = -Infinity
    for (const e of list) {
      if (cur.length && e.startMs - end < quietMs) {
        cur.push(e)
        end = Math.max(end, e.lastMs)
      } else {
        if (cur.length) clusters.push(cur)
        cur = [e]
        end = e.lastMs
      }
    }
    if (cur.length) clusters.push(cur)
  }

  // An address that is only part of its network's flood is listed once, as the network.
  // Only that: a member that also does something else, hits another proxy, or keeps going
  // after the network stops is its own line, or the network's line would hide it.
  const netEpisodes = episodes.filter((e) => e.network && e.kind === 'network')
  const partOfNetworkFlood = (e: Episode) =>
    e.kind === 'flood' &&
    netEpisodes.some((n) => n.source === networkOf(e.source) && n.instance === e.instance &&
      e.startMs >= n.startMs - quietMs && e.lastMs <= n.lastMs)
  const kept = clusters.filter((c) => c[0].network || !c.every(partOfNetworkFlood))

  const attacks = kept.map((c) => toAttack(c, bans, perIp5m, nowMs, quietMs))
  // What needs attention first: going on, then banned, then stopped; newest within each.
  const rank = { ongoing: 0, banned: 1, stopped: 2 } as const
  return attacks.sort((a, b) => rank[a.status] - rank[b.status] || b.startMs - a.startMs || a.source.localeCompare(b.source))
}

function toAttack(c: Episode[], bans: BanEvent[], perIp5m: Map<string, Map<string, Map<number, number>>>, nowMs: number, quietMs: number): Attack {
  const rank = (k: AttackKind) => KIND_ORDER.indexOf(k)
  const kinds = [...new Set(c.map((e) => e.kind))].sort((a, b) => rank(a) - rank(b))
  const kind = kinds[0]
  const strongest = c.filter((e) => e.kind === kind).sort((a, b) => b.lastMs - a.lastMs)
  const first = c[0]
  const startMs = Math.min(...c.map((e) => e.startMs))
  const lastMs = Math.max(...c.map((e) => e.lastMs))

  const covers = (ip: string) => (first.network ? inCidr(ip, first.source) : ip === first.source)
  const instances = [...new Set(c.map((e) => e.instance))].sort()
  let note: string | undefined
  const targets: AttackTarget[] = instances.map((instance) => {
    const mine = c.filter((e) => e.instance === instance)
    const last = Math.max(...mine.map((e) => e.lastMs))
    const going = nowMs - last < quietMs
    // Loki reports a window's count at its end, so an episode's first held point comes up
    // to one window after the attack began. A ban inside that window came after it too.
    const began = Math.min(...mine.map((e) => e.startMs - WINDOW_MS[WINDOW[e.kind]]))
    const ban = currentBan(bans, instance, covers, began)
    if (!ban) return { instance, status: going ? 'ongoing' : 'stopped' }
    if (going) {
      note ??= 'banned in ' + ban.jail + ' at ' + hhmm(ban.ts) + ', still sending requests'
      return { instance, status: 'ongoing', ban }
    }
    return { instance, status: 'banned', ban }
  })
  const status: Status = targets.some((t) => t.status === 'ongoing') ? 'ongoing' : targets.some((t) => t.status === 'banned') ? 'banned' : 'stopped'

  let acrossFleet = instances.length >= 2
  if (!acrossFleet && !first.network) {
    const other = perIp5m.get(first.source)
    if (other) {
      for (const [inst, m] of other) {
        if (inst === instances[0]) continue
        for (const [t, v] of m) if (v > 0 && t >= startMs && t <= lastMs + quietMs) acrossFleet = true
      }
    }
  }

  const a: Attack = {
    id: first.source + '@' + startMs,
    kind,
    also: kinds.slice(1),
    source: first.source,
    network: first.network,
    addresses: first.network ? Math.max(...c.map((e) => e.addresses)) : 1,
    startMs,
    lastMs,
    status,
    targets,
    rate: strongest[0].rate,
    window: WINDOW[kind],
    peak: Math.max(...strongest.map((e) => e.peak)),
    acrossFleet,
  }
  if (strongest[0].path) a.path = strongest[0].path
  if (strongest[0].jail) a.jail = strongest[0].jail
  if (note) a.note = note
  return a
}

/** The newest ban on `instance` covering the source, made since the attack began and not
 *  lifted by a later unban of the same address in the same jail. */
function currentBan(bans: BanEvent[], instance: string, covers: (ip: string) => boolean, sinceMs: number): { jail: string; ts: number } | undefined {
  const mine = bans.filter((b) => b.instance === instance && covers(b.ip)).sort((a, b) => a.ts - b.ts)
  let found: BanEvent | undefined
  for (const b of mine) {
    if (b.action === 'ban' && b.ts >= sinceMs) found = b
    else if (b.action === 'unban' && found && b.ip === found.ip && b.jail === found.jail && b.ts >= found.ts) found = undefined
  }
  return found ? { jail: found.jail, ts: found.ts } : undefined
}

function hhmm(ms: number): string {
  const d = new Date(ms)
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')
}
