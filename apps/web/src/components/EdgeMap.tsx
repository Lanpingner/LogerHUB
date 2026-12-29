'use client'

import Box from '@mui/material/Box'
import { useMemo, useState } from 'react'
import { geoGraticule10, geoInterpolate, geoNaturalEarth1, geoPath } from 'd3-geo'
import { feature } from 'topojson-client'
import world from 'world-atlas/countries-110m.json'
import { C, SANS } from '../lib/tokens'
import type { EdgeOverview, MapLocation } from '../lib/edge-queries'
import type { Attack } from '../lib/attacks'
import { ISO_NUMERIC_TO_ALPHA2 } from '../lib/iso-numeric'
import { TONE, countryName, countryShade, dotColour, dotRadius, kindLabel, lineWidth } from '../lib/edge-map'

/**
 * The Edge page's world map: a dot per place visitors come from, lines to the proxies that
 * served them, attackers in amber and banned addresses in red. Drawn from the bundled
 * Natural Earth outline; the browser fetches nothing to draw it.
 */

const W = 960
const H = 470
/** Lines are drawn for the busiest places and every attacker; the rest are dots only. */
const MAX_LINES = 120

// The outline's shapes, declared here rather than through @types/geojson and
// topojson-specification, which pnpm does not hoist for this package.
interface CountryFeature { type: 'Feature'; id?: string | number; properties: { name: string }; geometry: unknown }
interface CountryCollection { type: 'FeatureCollection'; features: CountryFeature[] }

const atlas = world as unknown as { objects: { countries: unknown } }
const COUNTRIES: CountryCollection = (() => {
  const fc = feature(atlas as never, atlas.objects.countries as never) as unknown as CountryCollection
  return { ...fc, features: fc.features.filter((f) => f.properties.name !== 'Antarctica') }
})()
const projection = geoNaturalEarth1().fitExtent([[8, 8], [W - 8, H - 8]], COUNTRIES as never)
const path = geoPath(projection)
const SPHERE = path({ type: 'Sphere' }) ?? ''
const GRATICULE = path(geoGraticule10()) ?? ''
const COUNTRY_PATHS = COUNTRIES.features.map((f) => ({ id: String(f.id ?? ''), d: path(f as never) ?? '' }))

function arc(from: [number, number], to: [number, number]): string {
  const interp = geoInterpolate(from, to)
  const a = projection(from)
  const b = projection(to)
  if (!a || !b) return ''
  const lift = Math.min(60, 12 + Math.hypot(b[0] - a[0], b[1] - a[1]) * 0.18)
  const pts: string[] = []
  for (let i = 0; i <= 32; i++) {
    const p = projection(interp(i / 32))
    if (!p) continue
    pts.push(p[0].toFixed(1) + ',' + (p[1] - Math.sin((Math.PI * i) / 32) * lift).toFixed(1))
  }
  return 'M' + pts.join('L')
}

function chipArc(from: [number, number], to: [number, number]): string {
  const a = projection(from)
  if (!a) return ''
  const mx = (a[0] + to[0]) / 2
  const my = Math.min(a[1], to[1]) - 40
  return `M${a[0].toFixed(1)},${a[1].toFixed(1)} Q${mx.toFixed(1)},${my.toFixed(1)} ${to[0]},${to[1]}`
}

const STYLE = `
.edgemap-flow { stroke-dasharray: 2 14; animation: edgemap-flow 1.6s linear infinite; }
.edgemap-attack { stroke-dasharray: 3 9; animation: edgemap-flow 0.7s linear infinite; }
.edgemap-halo { animation: edgemap-halo 2.4s ease-out infinite; transform-box: fill-box; transform-origin: center; }
@keyframes edgemap-flow { to { stroke-dashoffset: -16; } }
@keyframes edgemap-halo { 0% { opacity: .6; transform: scale(1); } 100% { opacity: 0; transform: scale(2.6); } }
@media (prefers-reduced-motion: reduce) { .edgemap-flow, .edgemap-attack, .edgemap-halo { animation: none; } }
`

export function EdgeMap({
  data,
  highlight,
  onHover,
}: {
  data: EdgeOverview
  highlight?: string
  onHover: (attackId: string | undefined) => void
}) {
  const [tip, setTip] = useState<{ l: MapLocation; x: number; y: number } | null>(null)
  const attacksById = useMemo(() => new Map<string, Attack>(data.attacks.map((a) => [a.id, a])), [data.attacks])

  const shade = useMemo(() => {
    const byCode = new Map(data.countries.map((c) => [c.country, c.requests]))
    const max = Math.max(0, ...data.countries.map((c) => c.requests))
    return (id: string) => countryShade(byCode.get(ISO_NUMERIC_TO_ALPHA2[id] ?? '') ?? 0, max)
  }, [data.countries])

  // Proxies: at their place, or as chips in the top-right corner when it is unknown.
  const proxyAt = useMemo(() => {
    const out = new Map<string, { xy: [number, number]; geo?: [number, number]; chip: boolean }>()
    let chips = 0
    for (const p of data.proxies) {
      if (p.lat !== undefined && p.lon !== undefined) {
        const xy = projection([p.lon, p.lat])
        if (xy) { out.set(p.instance, { xy: [xy[0], xy[1]], geo: [p.lon, p.lat], chip: false }); continue }
      }
      out.set(p.instance, { xy: [W - 70, 22 + chips++ * 26], chip: true })
    }
    return out
  }, [data.proxies])

  const maxReq = Math.max(0, ...data.locations.map((l) => l.requests))
  const lined = useMemo(() => {
    const busiest = [...data.locations].sort((a, b) => b.requests - a.requests).slice(0, MAX_LINES)
    const set = new Set(busiest)
    for (const l of data.locations) if (l.attackId) set.add(l)
    return [...set]
  }, [data.locations])

  const geoMessage =
    data.geo.mode === 'off'
      ? 'Location lookup is turned off'
      : data.geo.mode !== 'unknown' && !data.geo.loaded
        ? 'Locations appear once the IP database has downloaded — it is fetched by the gateway at startup'
        : undefined

  return (
    <Box sx={{ position: 'relative', border: '1px solid ' + C.border, borderRadius: '8px', overflow: 'hidden', background: `radial-gradient(ellipse at 50% 40%, ${C.raised} 0%, ${C.bg} 75%)` }}>
      <style>{STYLE}</style>
      <Box component="svg" viewBox={`0 0 ${W} ${H}`} sx={{ display: 'block', width: '100%', height: 'auto' }} role="img" aria-label="World map of visitors, attacks and bans">
        <path d={SPHERE} fill={C.panel} stroke={C.border} strokeWidth={1} />
        <path d={GRATICULE} fill="none" stroke={C.border} strokeOpacity={0.35} strokeWidth={0.5} />
        <g>
          {COUNTRY_PATHS.map((c, i) => {
            const s = shade(c.id)
            return (
              <path
                key={c.id + i}
                d={c.d}
                fill={s ? C.info : C.raised}
                fillOpacity={s ? 0.22 + 0.48 * s : 1}
                stroke={C.bg}
                strokeWidth={0.6}
              />
            )
          })}
        </g>

        <g>
          {lined.flatMap((l) => {
            const tone = dotColour(l)
            const a = l.attackId ? attacksById.get(l.attackId) : undefined
            return Object.entries(l.byInstance).map(([inst, n]) => {
              const p = proxyAt.get(inst)
              if (!p) return null
              const d = p.chip ? chipArc([l.lon, l.lat], p.xy) : arc([l.lon, l.lat], p.geo!)
              if (!d) return null
              const w = lineWidth(n, maxReq)
              const key = l.loc + '>' + inst
              const target = a?.targets.find((t) => t.instance === inst)
              const status = target?.status ?? (tone === 'banned' ? 'banned' : undefined)
              if (status === 'ongoing') {
                return (
                  <g key={key}>
                    <path d={d} fill="none" stroke={TONE.ongoing} strokeOpacity={0.35} strokeWidth={w * 1.6} strokeLinecap="round" />
                    <path d={d} fill="none" stroke={TONE.ongoing} strokeWidth={Math.max(1.6, w * 1.2)} strokeLinecap="round" className="edgemap-attack" />
                  </g>
                )
              }
              if (status === 'banned') return <path key={key} d={d} fill="none" stroke={TONE.banned} strokeOpacity={0.6} strokeWidth={1.3} strokeDasharray="3 4" />
              if (status === 'stopped') return <path key={key} d={d} fill="none" stroke={TONE.stopped} strokeOpacity={0.6} strokeWidth={1} strokeDasharray="1 4" />
              return (
                <g key={key}>
                  <path d={d} fill="none" stroke={TONE.visitor} strokeOpacity={0.2} strokeWidth={w} strokeLinecap="round" />
                  <path d={d} fill="none" stroke={C.text} strokeOpacity={0.55} strokeWidth={Math.max(1.2, w * 0.8)} strokeLinecap="round" className="edgemap-flow" />
                </g>
              )
            })
          })}
        </g>

        <g>
          {[...data.locations].sort((a, b) => b.requests - a.requests).map((l) => {
            const xy = projection([l.lon, l.lat])
            if (!xy) return null
            const tone = dotColour(l)
            const r = dotRadius(l.requests, maxReq)
            const lit = !!l.attackId && l.attackId === highlight
            return (
              <g key={l.loc}>
                {(tone === 'ongoing' || tone === 'banned') && (
                  <circle cx={xy[0]} cy={xy[1]} r={r} fill="none" stroke={TONE[tone]} strokeWidth={1.5} className="edgemap-halo" />
                )}
                <circle cx={xy[0]} cy={xy[1]} r={r + 1.8} fill={C.bg} />
                <circle
                  cx={xy[0]}
                  cy={xy[1]}
                  r={lit ? r + 5 : r}
                  fill={TONE[tone]}
                  fillOpacity={0.9}
                  stroke={lit ? C.text : 'none'}
                  strokeWidth={2}
                  style={{ cursor: 'pointer', transition: 'r .15s' }}
                  onMouseMove={(e) => {
                    const box = (e.currentTarget.ownerSVGElement?.parentElement ?? e.currentTarget).getBoundingClientRect()
                    setTip({ l, x: e.clientX - box.left, y: e.clientY - box.top })
                    onHover(l.attackId)
                  }}
                  onMouseLeave={() => { setTip(null); onHover(undefined) }}
                />
              </g>
            )
          })}
        </g>

        <g>
          {[...proxyAt.entries()].map(([inst, p], i) => {
            const w = Math.max(48, inst.length * 7 + 16)
            if (p.chip) {
              return (
                <g key={inst}>
                  <rect x={p.xy[0] - 4} y={p.xy[1] - 10} width={w} height={20} rx={10} fill={C.text} fillOpacity={0.9} />
                  <text x={p.xy[0] - 4 + w / 2} y={p.xy[1] + 4} textAnchor="middle" fontSize={11} fontWeight={600} fill={C.bg} fontFamily={SANS}>{inst}</text>
                </g>
              )
            }
            const left = i % 2 === 1
            const x = left ? p.xy[0] - w - 10 : p.xy[0] + 10
            const y = left ? p.xy[1] + 6 : p.xy[1] - 24
            return (
              <g key={inst}>
                <circle cx={p.xy[0]} cy={p.xy[1]} r={4.5} fill={C.text} stroke={C.bg} strokeWidth={2} />
                <rect x={x} y={y} width={w} height={18} rx={9} fill={C.text} />
                <text x={x + w / 2} y={y + 12.5} textAnchor="middle" fontSize={11} fontWeight={600} fill={C.bg} fontFamily={SANS}>{inst}</text>
              </g>
            )
          })}
        </g>
      </Box>

      {geoMessage && (
        <Box sx={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', pointerEvents: 'none' }}>
          <Box sx={{ background: C.panel + 'ee', border: '1px solid ' + C.border, borderRadius: '6px', px: 2, py: 1, fontSize: 12, color: C.text2, maxWidth: 420, textAlign: 'center' }}>
            {geoMessage}
          </Box>
        </Box>
      )}

      {tip && (
        <Box sx={{ position: 'absolute', left: Math.min(tip.x + 14, 9999), top: tip.y + 14, pointerEvents: 'none', background: C.bg + 'f2', border: '1px solid ' + C.border, borderRadius: '7px', px: 1.25, py: 1, fontSize: 12, minWidth: 180, boxShadow: '0 6px 24px #0008', zIndex: 2 }}>
          <Box sx={{ fontWeight: 600, mb: 0.5 }}>
            {[tip.l.city, tip.l.country ? countryName(tip.l.country) : undefined].filter(Boolean).join(', ') || tip.l.loc}
          </Box>
          <TipLine k="Requests" v={tip.l.requests.toLocaleString()} />
          <TipLine k="Served by" v={Object.keys(tip.l.byInstance).join(', ')} />
          {tip.l.attackId && attacksById.get(tip.l.attackId) && (
            <TipLine k="Attack" v={kindLabel(attacksById.get(tip.l.attackId)!.kind) + ' · ' + attacksById.get(tip.l.attackId)!.source} tone={TONE[dotColour(tip.l)]} />
          )}
          {tip.l.bannedNow && <TipLine k="Banned now" v="yes" tone={TONE.banned} />}
        </Box>
      )}

      <Box sx={{ position: 'absolute', left: 12, bottom: 10, display: 'flex', gap: 1.75, fontSize: 11.5, color: C.text2, background: C.bg + 'cc', px: 1.1, py: 0.6, borderRadius: '6px', flexWrap: 'wrap' }}>
        <Legend colour={TONE.visitor} label="visitors, sized by requests" />
        <Legend colour={TONE.ongoing} label="attack going on" />
        <Legend colour={TONE.banned} label="banned now" />
        <Legend colour={C.text} label="your proxies" square />
      </Box>
      <Box component="a" href="https://db-ip.com" target="_blank" rel="noopener noreferrer" sx={{ position: 'absolute', right: 10, bottom: 8, fontSize: 10.5, color: C.muted, textDecoration: 'none', '&:hover': { color: C.text2 } }}>
        IP geolocation by DB-IP
      </Box>
    </Box>
  )
}

function TipLine({ k, v, tone }: { k: string; v: string; tone?: string }) {
  return (
    <Box sx={{ display: 'flex', justifyContent: 'space-between', gap: 1.75, color: C.text2 }}>
      <span>{k}</span>
      <Box component="span" sx={{ color: tone ?? C.text, fontVariantNumeric: 'tabular-nums' }}>{v}</Box>
    </Box>
  )
}

function Legend({ colour, label, square }: { colour: string; label: string; square?: boolean }) {
  return (
    <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.6 }}>
      <Box component="i" sx={{ width: 8, height: 8, borderRadius: square ? '2px' : '50%', background: colour, display: 'inline-block' }} />
      {label}
    </Box>
  )
}
