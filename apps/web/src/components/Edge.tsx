'use client'

import Box from '@mui/material/Box'
import Tooltip from '@mui/material/Tooltip'
import { useRouter } from 'next/navigation'
import { useEffect, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useConsole } from '../store/console'
import { C, TIME_RANGES, latencyColor } from '../lib/tokens'
import type { SearchResponse } from '../lib/types'
import { SEARCH_LIMIT, edgeSummary } from '../lib/edge'
import { TimeRangeSelector } from './TimeRangeSelector'
import { Panel, RankedBars } from './Panel'
import { Cell, EmptyRow, TableHead } from './LogExplorer'
import { useStatusFacts } from './status-context'
import { EdgeMap } from './EdgeMap'
import { AttackList } from './AttackList'
import { EdgeSites, EdgeTopCountries } from './EdgePanels'
import type { EdgeOverview } from '../lib/edge-queries'
import type { Attack } from '../lib/attacks'
import { TONE, siteQuery, staleNotice, totalValue } from '../lib/edge-map'

/** What the reverse proxies in front of the services saw, from the edge agent's
 *  `kind: 'proxy'` lines: traffic per host, the status mix, and who is calling. */
export function Edge() {
  const { range, patchFilters, setRange } = useConsole()
  const [highlight, setHighlight] = useState<string | undefined>()

  // The live sections: attacks, map, countries and sites, every 10 s.
  const { data: overview, dataUpdatedAt, isError, errorUpdatedAt } = useQuery<EdgeOverview>({
    queryKey: ['edge', range],
    queryFn: async () => {
      const res = await fetch('/api/edge?range=' + range)
      if (!res.ok) throw new Error(String(res.status))
      return res.json()
    },
    refetchInterval: 10_000,
  })
  const router = useRouter()
  const publish = useStatusFacts()

  const { data, isFetching } = useQuery<SearchResponse>({
    queryKey: ['edge-lines', range],
    queryFn: async () => {
      const res = await fetch('/api/search?range=' + range + '&limit=' + SEARCH_LIMIT + '&q=' + encodeURIComponent('kind:proxy'))
      if (!res.ok) throw new Error(String(res.status))
      return res.json()
    },
    refetchInterval: 30_000,
  })

  const rows = data?.rows ?? []
  const s = useMemo(() => edgeSummary(rows), [rows])

  useEffect(() => {
    publish({ matching: rows.length, tookMs: data?.tookMs, connection: 'live' })
  }, [publish, rows.length, data?.tookMs])

  const explore = (query: string) => {
    patchFilters({ query })
    router.push('/explorer')
  }

  // An attack opens its source's lines over a range that reaches back to its start.
  const openAttack = (a: Attack) => {
    const query = a.network
      ? 'kind:proxy ip:' + (a.source.includes(':') ? a.source.replace(/::\/64$/, ':*') : a.source.replace(/0\/24$/, '*'))
      : 'ip:' + a.source
    const needed = (Date.now() - a.startMs) / 60_000 + 1
    const fit = TIME_RANGES.find((r) => r.minutes >= needed) ?? TIME_RANGES[TIME_RANGES.length - 1]
    if (fit.minutes > (TIME_RANGES.find((r) => r.key === range)?.minutes ?? 0)) setRange(fit.key)
    explore(query)
  }

  return (
    <Box sx={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
      <Box sx={{ flex: 'none', display: 'flex', alignItems: 'center', gap: 2, px: 2, py: 1, borderBottom: '1px solid ' + C.border, background: C.panel }}>
        <Box sx={{ fontSize: 13, fontWeight: 600 }}>Edge</Box>
        <Box sx={{ fontSize: 11, color: C.muted }}>
          {rows.length >= SEARCH_LIMIT ? 'the newest ' : ''}
          {rows.length.toLocaleString()} proxy lines in this range{isFetching ? ' — loading' : ''}
        </Box>
        <Box sx={{ flex: 1 }} />
        <TimeRangeSelector />
      </Box>

      <Box sx={{ flex: 1, overflow: 'auto', p: 2, display: 'flex', flexDirection: 'column', gap: 2 }}>
        {!overview && isError && (
          <Box role="status" sx={{ border: '1px solid ' + C.warning, color: C.warning, borderRadius: '6px', px: 1.5, py: 1, fontSize: 12, flex: 'none' }}>
            Could not load the attacks and the map. The tables below come from a separate search.
          </Box>
        )}
        {overview && (
          // flex: none — the column scrolls, so these keep their own height instead of
          // being squeezed to fit, which crushed the map to a strip.
          <Box sx={{ flex: 'none', display: 'flex', flexDirection: 'column', gap: 2, '& > :not([role=status])': { opacity: staleNotice({ isError, errorUpdatedAt, dataUpdatedAt }) ? 0.55 : 1 } }}>
            {staleNotice({ isError, errorUpdatedAt, dataUpdatedAt }) && (
              <Box role="status" sx={{ border: '1px solid ' + C.warning, color: C.warning, borderRadius: '6px', px: 1.5, py: 1, fontSize: 12 }}>
                {staleNotice({ isError, errorUpdatedAt, dataUpdatedAt })}
              </Box>
            )}
            <Box sx={{ display: 'flex', gap: 3.5, flexWrap: 'wrap', alignItems: 'flex-end' }}>
              <Stat value={totalValue(overview, 'requests')} label="requests" />
              <Stat value={totalValue(overview, 'visitors')} label="visitor addresses" />
              <Stat value={totalValue(overview, 'countries')} label="countries" />
              <Stat value={totalValue(overview, 'ongoing')} label="attacks going on" tone={overview.totals.ongoing ? TONE.ongoing : undefined} />
              <Stat value={totalValue(overview, 'bannedNow')} label="banned now" tone={overview.totals.bannedNow ? TONE.banned : undefined} />
              <Box sx={{ flex: 1 }} />
              <Box sx={{ fontSize: 11, color: C.muted }}>
                Live · updated {new Date(dataUpdatedAt).toLocaleTimeString()}
                {overview.unlocatedRequests ? ' · ' + overview.unlocatedRequests.toLocaleString() + ' requests without a location' : ''}
                {overview.omittedLocations ? ' · ' + overview.omittedLocations + ' quieter places not drawn' : ''}
              </Box>
            </Box>

            <AttackList
              attacks={overview.attacks}
              locations={overview.locations}
              nowMs={dataUpdatedAt || Date.now()}
              windowNote={overview.attacksWindowMinutes < (TIME_RANGES.find((r) => r.key === range)?.minutes ?? 0) ? 'Attacks from the last 24 h' : undefined}
              partial={overview.partial.includes('attacks')}
              highlight={highlight}
              onHover={setHighlight}
              onPick={openAttack}
            />

            <EdgeMap data={overview} highlight={highlight} onHover={setHighlight} />

            <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', lg: '1fr 1.45fr' }, gap: 2 }}>
              <EdgeTopCountries rows={overview.countries} partial={overview.partial.includes('countries')} onPick={(c) => explore('kind:proxy country:' + c)} />
              <EdgeSites
                rows={overview.sites}
                partial={overview.partial.includes('sites')}
                onPick={(r) => explore(siteQuery(r))}
              />
            </Box>
          </Box>
        )}

        <Panel title="By host" hint={s.byHost.length + ' proxies'} flush minHeight={0}>
          <Box component="table" sx={{ width: '100%', borderCollapse: 'collapse' }}>
            <TableHead cols={['Host', 'Service', 'Requests', '2xx', '3xx', '4xx', '5xx', 'p50', 'p95']} rightFrom={2} />
            <Box component="tbody">
              {s.byHost.length === 0 ? (
                <EmptyRow cols={9}>
                  No proxy lines in this range. Run <code>logerhub-agent sink</code> with an nginx or Apache source and{' '}
                  <code>logerhub-agent ship</code> beside it; packages/agent/README.md has the setup.
                </EmptyRow>
              ) : (
                s.byHost.map((h) => (
                  <Box
                    component="tr"
                    key={h.instance + h.service}
                    onClick={() => explore('kind:proxy instance:' + h.instance)}
                    sx={{ cursor: 'pointer', '&:hover': { background: C.raised } }}
                  >
                    <Cell color={C.text}>{h.instance}</Cell>
                    <Cell color={C.text2}>{h.service}</Cell>
                    <Cell right>{h.requests.toLocaleString()}</Cell>
                    <Cell right color={C.text2}>{h.s2xx.toLocaleString()}</Cell>
                    <Cell right color={C.text2}>{h.s3xx.toLocaleString()}</Cell>
                    <Cell right color={h.s4xx ? C.warning : C.text2}>{h.s4xx.toLocaleString()}</Cell>
                    {/* A 5xx at the proxy is the upstream failing as seen from outside it,
                        which includes the app being down and logging nothing at all. */}
                    <Cell right color={h.s5xx ? C.error : C.text2}>{h.s5xx.toLocaleString()}</Cell>
                    {h.latencyReported ? (
                      <>
                        <Cell right color={latencyColor(h.p50 ?? 0)}>{h.p50}ms</Cell>
                        <Cell right color={latencyColor(h.p95 ?? 0)}>{h.p95}ms</Cell>
                      </>
                    ) : (
                      <Box component="td" colSpan={2} sx={{ px: 1.5, fontSize: 11, color: C.muted, textAlign: 'right' }}>
                        <Tooltip title="The default combined log format has no request time. The JSON log_format in packages/agent/README.md adds it.">
                          <Box component="span" sx={{ cursor: 'help' }}>not reported</Box>
                        </Tooltip>
                      </Box>
                    )}
                  </Box>
                ))
              )}
            </Box>
          </Box>
        </Panel>

        <Box sx={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 2 }}>
          <Panel title="Top client addresses" hint="click for everything one address did" minHeight={0}>
            <RankedBars rows={s.topIps.map((r) => ({ name: r.ip, value: r.count }))} tone={C.info} onPick={(ip) => explore('ip:' + ip)} />
          </Panel>
          <Panel title="Top user agents" minHeight={0}>
            <RankedBars rows={s.topAgents.map((r) => ({ name: r.ua, value: r.count }))} tone={C.purple} />
          </Panel>
        </Box>

        <Box sx={{ fontSize: 11, color: C.muted, lineHeight: 1.7, maxWidth: 640 }}>
          From the newest {rows.length.toLocaleString()} proxy lines in this range. Proxy lines are never counted as
          requests, so a service that also logs through the HTTP middleware is not counted twice.
        </Box>
      </Box>
    </Box>
  )
}

function Stat({ value, label, tone }: { value: string; label: string; tone?: string }) {
  return (
    <Box>
      <Box sx={{ fontSize: 22, fontWeight: 600, fontVariantNumeric: 'tabular-nums', letterSpacing: '-0.02em', color: tone ?? C.text }}>
        {value}
      </Box>
      <Box sx={{ fontSize: 12, color: C.text2 }}>{label}</Box>
    </Box>
  )
}
