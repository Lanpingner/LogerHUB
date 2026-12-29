'use client'

import Box from '@mui/material/Box'
import { C, MONO } from '../lib/tokens'
import type { Attack } from '../lib/attacks'
import type { MapLocation } from '../lib/edge-queries'
import { TONE, attackLabel, countryName, kindLabel, visibleAttacks } from '../lib/edge-map'

/** The attacks the detector found, newest first: what, from where, at which proxy, how
 *  hard, and whether fail2ban has dealt with it. */

const UNIT: Record<Attack['window'], string> = { '1m': '/ min', '5m': '/ 5 min', '15m': '/ 15 min' }

function detail(a: Attack): string {
  switch (a.kind) {
    case 'flood': return a.rate.toLocaleString() + ' requests a minute'
    case 'network': return a.rate.toLocaleString() + ' requests a minute from ' + a.addresses + ' addresses'
    case 'guessing': return a.rate + ' × 401/403' + (a.path ? ' on ' + a.path : '')
    case 'scanning': return a.rate + ' not found, or probe paths, in 5 min'
    case 'throttled': return 'nginx answered ' + a.rate + ' × 429/503'
    case 'attempts': return a.rate + ' failed attempts matched' + (a.jail ? ' in ' + a.jail : '')
    case 'fleet': return a.rate + ' requests in 5 min on each of ' + a.targets.length + ' proxies'
  }
}

function since(a: Attack, nowMs: number): string {
  const m = Math.max(1, Math.round((Math.min(nowMs, a.lastMs + 60_000) - a.startMs) / 60_000))
  return (a.status === 'ongoing' ? 'for ' : 'lasted ') + m + ' min'
}

const hhmm = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

export function AttackList({
  attacks,
  locations,
  nowMs,
  windowNote,
  partial,
  highlight,
  onHover,
  onPick,
}: {
  attacks: Attack[]
  locations: MapLocation[]
  nowMs: number
  windowNote?: string
  partial: boolean
  highlight?: string
  onHover: (id: string | undefined) => void
  onPick: (a: Attack) => void
}) {
  const count = (s: Attack['status']) => attacks.filter((a) => a.status === s).length
  const where = new Map(locations.filter((l) => l.attackId).map((l) => [l.attackId!, l]))
  const { shown, hiddenStopped } = visibleAttacks(attacks)

  return (
    <Box sx={{ background: C.panel, border: '1px solid ' + C.border, borderRadius: '8px', overflow: 'hidden' }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.25, px: 1.75, py: 1.25, borderBottom: '1px solid ' + C.border, flexWrap: 'wrap' }}>
        <Box sx={{ fontSize: 13, fontWeight: 600 }}>Attacks</Box>
        <Pill tone={count('ongoing') ? TONE.ongoing : C.text2} label={count('ongoing') + ' going on'} />
        <Pill tone={count('banned') ? TONE.banned : C.text2} label={count('banned') + ' banned'} />
        <Pill tone={C.text2} label={count('stopped') + ' stopped'} />
        <Box sx={{ flex: 1 }} />
        <Box sx={{ fontSize: 12, color: C.muted }}>
          {windowNote ? windowNote + ' · ' : ''}click one to open its lines in the explorer
        </Box>
      </Box>
      {partial && (
        <Box sx={{ px: 1.75, py: 0.75, fontSize: 12, color: C.warning, borderBottom: '1px solid ' + C.border }}>
          Too many addresses to count exactly — some attacks may be missing from this list.
        </Box>
      )}
      {attacks.length === 0 ? (
        <Box sx={{ px: 1.75, py: 2, fontSize: 12, color: C.muted }}>No attacks in this range</Box>
      ) : (
        shown.map((a) => {
          const label = attackLabel(a, nowMs)
          const tone = TONE[a.status]
          const loc = where.get(a.id)
          const split = a.targets.some((t) => t.status !== a.status)
          return (
            <Box
              key={a.id}
              role="button"
              tabIndex={0}
              onClick={() => onPick(a)}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onPick(a) } }}
              onMouseEnter={() => onHover(a.id)}
              onMouseLeave={() => onHover(undefined)}
              onFocus={() => onHover(a.id)}
              onBlur={() => onHover(undefined)}
              sx={{
                display: 'grid',
                gridTemplateColumns: '14px minmax(130px, 160px) minmax(140px, 1fr) minmax(180px, 1.3fr) minmax(160px, 260px)',
                gap: 1.5,
                alignItems: 'center',
                px: 1.75,
                py: 1.1,
                borderTop: '1px solid ' + C.border + '80',
                cursor: 'pointer',
                opacity: a.status === 'stopped' ? 0.6 : 1,
                background: highlight === a.id ? C.raised : 'transparent',
                '&:hover, &:focus-visible': { background: C.raised, outline: 'none' },
              }}
            >
              <Box sx={{
                width: 10, height: 10, borderRadius: '50%', background: tone,
                '@keyframes attackPulse': { '0%': { boxShadow: `0 0 0 0 ${tone}88` }, '70%': { boxShadow: `0 0 0 7px ${tone}00` }, '100%': { boxShadow: `0 0 0 0 ${tone}00` } },
                animation: a.status === 'ongoing' ? 'attackPulse 1.6s infinite' : 'none',
                '@media (prefers-reduced-motion: reduce)': { animation: 'none' },
              }} />
              <Box>
                <Box sx={{ fontWeight: 600, fontSize: 13 }}>{label.kind}</Box>
                <Box sx={{ fontSize: 12, color: C.text2 }}>
                  {since(a, nowMs)}
                  {a.also.length ? ' · also ' + a.also.map(kindLabel).join(', ').toLowerCase() : ''}
                </Box>
              </Box>
              <Box sx={{ minWidth: 0 }}>
                <Box sx={{ fontFamily: MONO, fontSize: 12, overflow: 'hidden', textOverflow: 'ellipsis' }}>{a.source}</Box>
                <Box sx={{ fontSize: 12, color: C.text2 }}>
                  {[loc?.city, loc?.country ? countryName(loc.country) : undefined].filter(Boolean).join(', ') || 'location unknown'}
                  {a.network ? ' · ' + a.addresses + ' addresses' : ''}
                </Box>
              </Box>
              <Box sx={{ minWidth: 0 }}>
                <Box sx={{ fontSize: 13 }}>
                  {a.targets.map((t) => t.instance).join(', ')}
                  {a.acrossFleet && a.kind !== 'fleet' ? <Box component="span" sx={{ color: C.text2 }}> · across the fleet</Box> : null}
                </Box>
                <Box sx={{ fontSize: 12, color: C.text2 }}>{detail(a)} <Box component="span" sx={{ color: C.muted }}>{UNIT[a.window]}</Box></Box>
              </Box>
              <Box sx={{ fontSize: 12 }}>
                {split ? (
                  a.targets.map((t) => (
                    <Box key={t.instance} sx={{ color: TONE[t.status] }}>
                      {t.status === 'banned' ? 'Banned' : t.status === 'ongoing' ? 'Going on' : 'Stopped'} at {t.instance}
                    </Box>
                  ))
                ) : (
                  <Box sx={{ color: tone }}>{label.status}</Box>
                )}
                {/* Banned but still sending: say so, in the operator's own time. */}
                {a.status === 'ongoing' && a.targets.some((t) => t.ban) && (
                  <Box sx={{ color: C.text2 }}>
                    {a.targets.filter((t) => t.ban && t.status === 'ongoing').map((t) => 'banned in ' + t.ban!.jail + ' at ' + hhmm(t.ban!.ts)).join('; ')}
                    {a.targets.some((t) => t.ban && t.status === 'ongoing') ? ', still sending requests' : ''}
                  </Box>
                )}
                {a.status === 'banned' && !split && a.targets.find((t) => t.ban) && (
                  <Box sx={{ color: C.text2 }}>jail {a.targets.find((t) => t.ban)!.ban!.jail}</Box>
                )}
              </Box>
            </Box>
          )
        })
      )}
      {hiddenStopped > 0 && (
        <Box sx={{ px: 1.75, py: 1, fontSize: 12, color: C.muted, borderTop: '1px solid ' + C.border + '80' }}>
          {hiddenStopped} older stopped {hiddenStopped === 1 ? 'attack' : 'attacks'} not shown
        </Box>
      )}
    </Box>
  )
}

function Pill({ tone, label }: { tone: string; label: string }) {
  return (
    <Box component="span" sx={{ fontSize: 11, fontWeight: 600, px: 1, py: 0.25, borderRadius: '10px', background: tone + '22', color: tone }}>
      {label}
    </Box>
  )
}
