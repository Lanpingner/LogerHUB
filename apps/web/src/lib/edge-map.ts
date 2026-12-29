import type { Attack, AttackKind } from './attacks'
import type { MapLocation } from './edge-queries'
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
