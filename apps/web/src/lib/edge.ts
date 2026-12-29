import type { LogRow } from './types'

/**
 * The Edge and Bans pages' arithmetic, over rows from `/api/search`.
 *
 * Kept apart from the components so the rules that matter — what "currently banned" means,
 * when an address counts as a repeat offender — are pinned by tests rather than read out
 * of JSX.
 */

export interface HostEdge {
  instance: string
  service: string
  requests: number
  s2xx: number
  s3xx: number
  s4xx: number
  s5xx: number
  /** Median and 95th percentile of the proxy's request time, in ms. Absent when no line
   *  carried one, which is what the default `combined` format does. */
  p50?: number
  p95?: number
  latencyReported: boolean
}

export interface EdgeSummary {
  byHost: HostEdge[]
  topIps: { ip: string; count: number }[]
  topAgents: { ua: string; count: number }[]
}

/** Nearest-rank percentile of an ascending list. */
function percentile(sorted: number[], p: number): number | undefined {
  if (!sorted.length) return undefined
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))]
}

function top<K extends string>(counts: Map<string, number>, key: K, limit: number): ({ count: number } & Record<K, string>)[] {
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([name, count]) => ({ [key]: name, count }) as { count: number } & Record<K, string>)
}

export function edgeSummary(rows: LogRow[]): EdgeSummary {
  const hosts = new Map<string, HostEdge & { durations: number[] }>()
  const ips = new Map<string, number>()
  const agents = new Map<string, number>()
  for (const r of rows) {
    if (r.kind !== 'proxy') continue
    const instance = r.instance ?? 'unknown'
    const k = instance + '\u0000' + r.service
    let h = hosts.get(k)
    if (!h) {
      h = { instance, service: r.service, requests: 0, s2xx: 0, s3xx: 0, s4xx: 0, s5xx: 0, latencyReported: false, durations: [] }
      hosts.set(k, h)
    }
    h.requests++
    const s = r.status ?? 0
    if (s >= 500) h.s5xx++
    else if (s >= 400) h.s4xx++
    else if (s >= 300) h.s3xx++
    else if (s >= 200) h.s2xx++
    if (r.duration != null) h.durations.push(r.duration)
    if (r.ip) ips.set(r.ip, (ips.get(r.ip) ?? 0) + 1)
    if (r.ua) agents.set(r.ua, (agents.get(r.ua) ?? 0) + 1)
  }
  const byHost = [...hosts.values()]
    .map(({ durations, ...h }) => {
      const sorted = durations.sort((a, b) => a - b)
      return sorted.length ? { ...h, latencyReported: true, p50: percentile(sorted, 50), p95: percentile(sorted, 95) } : h
    })
    .sort((a, b) => b.requests - a.requests)
  return { byHost, topIps: top(ips, 'ip', 10), topAgents: top(agents, 'ua', 10) }
}

export interface CurrentBan {
  instance: string
  jail: string
  ip: string
  /** When the ban that is still in force was made. */
  since: number
}

export interface BanSummary {
  current: CurrentBan[]
  perJail: { jail: string; total: number; buckets: number[] }[]
  /** One address banned on more than one host: the fleet-wide view no single fail2ban has. */
  repeat: { ip: string; instances: string[]; bans: number }[]
}

/**
 * "Currently banned" is per host, jail and address: the newest ban or unban for that
 * triple is a ban. Per host because each fail2ban keeps its own list, and per jail because
 * one jail letting an address go says nothing about another still holding it. Attempts
 * (`found`) are not bans and never enter it.
 */
export function banSummary(rows: LogRow[], window: { startMs: number; endMs: number; buckets: number }): BanSummary {
  const bans = rows.filter((r) => r.kind === 'ban' && r.ip && r.jail && (r.banAction === 'ban' || r.banAction === 'unban'))
  const ordered = [...bans].sort((a, b) => a.ts - b.ts)

  const latest = new Map<string, LogRow>()
  for (const r of ordered) latest.set([r.instance ?? 'unknown', r.jail, r.ip].join('\u0000'), r)
  const current = [...latest.values()]
    .filter((r) => r.banAction === 'ban')
    .map((r) => ({ instance: r.instance ?? 'unknown', jail: r.jail!, ip: r.ip!, since: r.ts }))
    .sort((a, b) => b.since - a.since)

  const span = Math.max(1, window.endMs - window.startMs)
  const jails = new Map<string, number[]>()
  const byIp = new Map<string, { instances: Set<string>; bans: number }>()
  for (const r of ordered) {
    if (r.banAction !== 'ban') continue
    const b = jails.get(r.jail!) ?? new Array<number>(window.buckets).fill(0)
    const i = Math.floor(((r.ts - window.startMs) / span) * window.buckets)
    if (i >= 0 && i < window.buckets) b[i]++
    jails.set(r.jail!, b)
    const o = byIp.get(r.ip!) ?? { instances: new Set<string>(), bans: 0 }
    o.instances.add(r.instance ?? 'unknown')
    o.bans++
    byIp.set(r.ip!, o)
  }
  const perJail = [...jails.entries()]
    .map(([jail, buckets]) => ({ jail, buckets, total: buckets.reduce((a, b) => a + b, 0) }))
    .sort((a, b) => b.total - a.total || a.jail.localeCompare(b.jail))
  const repeat = [...byIp.entries()]
    .filter(([, o]) => o.instances.size > 1)
    .map(([ip, o]) => ({ ip, instances: [...o.instances].sort(), bans: o.bans }))
    .sort((a, b) => b.instances.length - a.instances.length || b.bans - a.bans)
  return { current, perJail, repeat }
}

/**
 * What the Bans page asks for. Attempts (`action:found`) are left out: on a public host
 * with `attempts = true` they outnumber bans by thousands, and the search returns only
 * the newest rows, so they would push the bans the page is about out of the sample.
 */
export const BAN_QUERY = 'kind:ban NOT action:found'

/** The most rows `/api/search` returns, whatever is asked for. */
export const SEARCH_LIMIT = 2000
