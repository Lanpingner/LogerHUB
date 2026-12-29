'use client'

import Box from '@mui/material/Box'
import Tooltip from '@mui/material/Tooltip'
import { useRouter } from 'next/navigation'
import { useEffect, useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useConsole } from '../store/console'
import { C, MONO, minutesFor } from '../lib/tokens'
import type { SearchResponse } from '../lib/types'
import { BAN_QUERY, SEARCH_LIMIT, banSummary } from '../lib/edge'
import { TimeRangeSelector } from './TimeRangeSelector'
import { Panel } from './Panel'
import { Cell, EmptyRow, TableHead } from './LogExplorer'
import { useStatusFacts } from './status-context'

const BUCKETS = 24

function ago(ms: number): string {
  const s = Math.max(0, (Date.now() - ms) / 1000)
  if (s < 60) return Math.round(s) + 's ago'
  if (s < 3600) return Math.round(s / 60) + 'm ago'
  if (s < 86_400) return (s / 3600).toFixed(1) + 'h ago'
  return (s / 86_400).toFixed(1) + 'd ago'
}

/** One jail's bans across the range, as a row of thin bars with the count on hover. */
function JailBars({ buckets, startMs, stepMs }: { buckets: number[]; startMs: number; stepMs: number }) {
  const peak = Math.max(1, ...buckets)
  return (
    <Box sx={{ display: 'flex', alignItems: 'flex-end', gap: '2px', height: 22 }}>
      {buckets.map((v, i) => (
        <Tooltip key={i} title={v + ' bans from ' + new Date(startMs + i * stepMs).toLocaleString()} placement="top">
          <Box sx={{ flex: 1, minWidth: 3, height: '100%', display: 'flex', alignItems: 'flex-end', cursor: 'default' }}>
            <Box sx={{ width: '100%', height: v ? Math.max(2, Math.round((v / peak) * 22)) : 1, background: v ? C.warning : C.border, borderRadius: '2px 2px 0 0' }} />
          </Box>
        </Tooltip>
      ))}
    </Box>
  )
}

/** Who fail2ban is banning, on which host and by which jail, from the edge agent's
 *  `kind: 'ban'` lines — and the addresses banned on more than one host, which no single
 *  fail2ban can see. */
export function Bans() {
  const { range, patchFilters } = useConsole()
  const router = useRouter()
  const publish = useStatusFacts()

  const { data, isFetching, dataUpdatedAt } = useQuery<SearchResponse>({
    queryKey: ['ban-lines', range],
    queryFn: async () => {
      const res = await fetch('/api/search?range=' + range + '&limit=' + SEARCH_LIMIT + '&q=' + encodeURIComponent(BAN_QUERY))
      if (!res.ok) throw new Error(String(res.status))
      return res.json()
    },
    refetchInterval: 30_000,
  })

  const rows = data?.rows ?? []
  const endMs = dataUpdatedAt || Date.now()
  const startMs = endMs - minutesFor(range) * 60_000
  const stepMs = (endMs - startMs) / BUCKETS
  const s = useMemo(() => banSummary(rows, { startMs, endMs, buckets: BUCKETS }), [rows, startMs, endMs])

  useEffect(() => {
    publish({ matching: rows.length, tookMs: data?.tookMs, connection: 'live' })
  }, [publish, rows.length, data?.tookMs])

  const explore = (query: string) => {
    patchFilters({ query })
    router.push('/explorer')
  }
  const ipLink = (ip: string) => (
    <Box
      component="span"
      role="link"
      tabIndex={0}
      onClick={(e) => {
        e.stopPropagation()
        explore('ip:' + ip)
      }}
      onKeyDown={(e) => (e.key === 'Enter' ? explore('ip:' + ip) : undefined)}
      sx={{ fontFamily: MONO, color: C.info, cursor: 'pointer', '&:hover, &:focus-visible': { textDecoration: 'underline' } }}
    >
      {ip}
    </Box>
  )

  return (
    <Box sx={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
      <Box sx={{ flex: 'none', display: 'flex', alignItems: 'center', gap: 2, px: 2, py: 1, borderBottom: '1px solid ' + C.border, background: C.panel }}>
        <Box sx={{ fontSize: 13, fontWeight: 600 }}>Bans</Box>
        <Box sx={{ fontSize: 11, color: C.muted }}>
          {s.current.length.toLocaleString()} banned now · {s.repeat.length.toLocaleString()} banned on more than one host
          {isFetching ? ' — loading' : ''}
        </Box>
        {rows.length >= SEARCH_LIMIT ? (
          <Tooltip title="Only the newest bans in this range were read, so older ones are missing from every panel. Narrow the range to see all of them.">
            <Box sx={{ fontSize: 11, color: C.warning, cursor: 'help' }}>newest {SEARCH_LIMIT.toLocaleString()} only</Box>
          </Tooltip>
        ) : null}
        <Box sx={{ flex: 1 }} />
        <TimeRangeSelector />
      </Box>

      <Box sx={{ flex: 1, overflow: 'auto', p: 2, display: 'flex', flexDirection: 'column', gap: 2 }}>
        <Panel title="Banned on more than one host" hint="one address working through the fleet" flush minHeight={0}>
          <Box component="table" sx={{ width: '100%', borderCollapse: 'collapse' }}>
            <TableHead cols={['Address', 'Hosts', 'Bans']} rightFrom={2} />
            <Box component="tbody">
              {s.repeat.length === 0 ? (
                <EmptyRow cols={3}>No address was banned on more than one host in this range.</EmptyRow>
              ) : (
                s.repeat.map((r) => (
                  <Box component="tr" key={r.ip}>
                    <Cell>{ipLink(r.ip)}</Cell>
                    <Cell color={C.text2}>{r.instances.join(', ')}</Cell>
                    <Cell right>{r.bans.toLocaleString()}</Cell>
                  </Box>
                ))
              )}
            </Box>
          </Box>
        </Panel>

        <Panel title="Banned now" hint="the newest ban or unban for this host, jail and address is a ban" flush minHeight={0}>
          <Box component="table" sx={{ width: '100%', borderCollapse: 'collapse' }}>
            <TableHead cols={['Address', 'Host', 'Jail', 'Since']} rightFrom={3} />
            <Box component="tbody">
              {s.current.length === 0 ? (
                <EmptyRow cols={4}>
                  No ban in force in this range. Add the fail2ban action from packages/agent/README.md, and run{' '}
                  <code>logerhub-agent ban sync</code> once to bring in bans made before it.
                </EmptyRow>
              ) : (
                s.current.map((b) => (
                  <Box component="tr" key={b.instance + b.jail + b.ip}>
                    <Cell>{ipLink(b.ip)}</Cell>
                    <Cell color={C.text2}>{b.instance}</Cell>
                    <Cell color={C.warning}>{b.jail}</Cell>
                    <Cell right color={C.text2}>
                      <Box component="span" title={new Date(b.since).toLocaleString()}>{ago(b.since)}</Box>
                    </Cell>
                  </Box>
                ))
              )}
            </Box>
          </Box>
          <Box sx={{ px: 2, py: 1.5, fontSize: 11, color: C.muted, lineHeight: 1.7, maxWidth: 640 }}>
            Only bans inside this range are seen: a ban made before it and never lifted is missing here. Widen the
            range, or run <code>ban sync</code>, which records every ban fail2ban holds now.
          </Box>
        </Panel>

        <Panel title="Bans per jail" hint={BUCKETS + ' buckets across the range'} minHeight={0}>
          {s.perJail.length === 0 ? (
            <Box sx={{ fontSize: 11.5, color: C.muted }}>No bans in this range.</Box>
          ) : (
            <Box sx={{ display: 'grid', gridTemplateColumns: 'minmax(100px, 160px) 1fr 56px', alignItems: 'center', gap: 1.5, rowGap: 1 }}>
              {s.perJail.map((j) => (
                <Box key={j.jail} sx={{ display: 'contents' }}>
                  <Box
                    role="button"
                    tabIndex={0}
                    onClick={() => explore('kind:ban jail:' + j.jail)}
                    onKeyDown={(e) => (e.key === 'Enter' ? explore('kind:ban jail:' + j.jail) : undefined)}
                    sx={{ fontSize: 11.5, color: C.text, cursor: 'pointer', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                  >
                    {j.jail}
                  </Box>
                  <JailBars buckets={j.buckets} startMs={startMs} stepMs={stepMs} />
                  <Box sx={{ fontSize: 11.5, color: C.text2, textAlign: 'right' }}>{j.total.toLocaleString()}</Box>
                </Box>
              ))}
            </Box>
          )}
        </Panel>
      </Box>
    </Box>
  )
}
