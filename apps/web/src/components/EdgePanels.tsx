'use client'

import Box from '@mui/material/Box'
import { C, MONO, latencyColor } from '../lib/tokens'
import type { CountryRow, SiteRow } from '../lib/edge-queries'
import { TONE, countryName } from '../lib/edge-map'
import { Panel } from './Panel'
import { Cell, EmptyRow, TableHead } from './LogExplorer'

/** The two panels under the Edge map: where traffic comes from, and where it goes. */

const PARTIAL = 'Too many addresses to count exactly'

export function EdgeTopCountries({ rows, partial, onPick }: { rows: CountryRow[]; partial: boolean; onPick: (country: string) => void }) {
  const top = rows.slice(0, 8)
  const max = Math.max(1, ...top.map((r) => r.requests))
  return (
    <Panel title="Top countries" hint={partial ? PARTIAL : undefined} minHeight={0}>
      {top.length === 0 ? (
        <Box sx={{ fontSize: 12, color: C.muted, py: 1 }}>No located requests in this range</Box>
      ) : (
        top.map((r) => (
          <Box
            key={r.country}
            onClick={() => onPick(r.country)}
            sx={{ display: 'grid', gridTemplateColumns: '30px 1fr 64px 76px', gap: 1, alignItems: 'center', py: 0.6, cursor: 'pointer', fontVariantNumeric: 'tabular-nums', '&:hover': { background: C.raised } }}
          >
            <Box sx={{ fontSize: 11, fontWeight: 600, color: C.text2, background: C.raised, borderRadius: '4px', textAlign: 'center', py: '1px' }}>{r.country}</Box>
            <Box>
              <Box sx={{ fontSize: 13, mb: '3px' }}>{countryName(r.country)}</Box>
              <Box sx={{ height: 6, borderRadius: '3px', background: C.raised, position: 'relative' }}>
                <Box sx={{ position: 'absolute', inset: 0, right: 'auto', width: (r.requests / max) * 100 + '%', borderRadius: '3px', background: TONE.visitor }} />
              </Box>
            </Box>
            <Box sx={{ textAlign: 'right', fontSize: 13 }}>{r.requests.toLocaleString()}</Box>
            <Box sx={{ textAlign: 'right', fontSize: 12, color: r.banned ? TONE.banned : C.muted }}>{r.banned ? r.banned + ' banned' : '—'}</Box>
          </Box>
        ))
      )}
    </Panel>
  )
}

export function EdgeSites({ rows, partial, onPick }: { rows: SiteRow[]; partial: boolean; onPick: (r: SiteRow) => void }) {
  return (
    <Panel title="Sites and backends" hint={partial ? PARTIAL : rows.length + ' routes'} flush minHeight={0}>
      <Box component="table" sx={{ width: '100%', borderCollapse: 'collapse' }}>
        <TableHead cols={['Proxy', 'Site', 'Backend', 'Requests', '5xx', 'p95']} rightFrom={3} />
        <Box component="tbody">
          {rows.length === 0 ? (
            <EmptyRow cols={6}>No proxy lines in this range</EmptyRow>
          ) : (
            rows.slice(0, 50).map((r) => {
              const share = r.requests && r.s5xx !== undefined ? r.s5xx / r.requests : 0
              return (
                <Box component="tr" key={r.instance + (r.host ?? '') + (r.upstream ?? '')} onClick={() => onPick(r)} sx={{ cursor: 'pointer', '&:hover': { background: C.raised } }}>
                  <Cell color={C.text}>{r.instance}</Cell>
                  <Cell color={r.host ? C.text : C.muted}>{r.host ?? 'no site'}</Cell>
                  <Box component="td" sx={{ px: 1.5, py: 0.75, fontFamily: MONO, fontSize: 12, color: r.upstream ? C.text2 : C.muted }}>
                    {r.upstream ?? 'static / not proxied'}
                  </Box>
                  <Cell right>{r.requests.toLocaleString()}</Cell>
                  <Cell right color={r.s5xx === undefined ? C.muted : share >= 0.01 ? C.error : share > 0 ? C.warning : C.text2}>
                    {r.s5xx === undefined ? '—' : (share * 100).toFixed(1) + '%'}
                  </Cell>
                  <Cell right color={r.p95 !== undefined ? latencyColor(r.p95) : C.muted}>{r.p95 !== undefined ? Math.round(r.p95) + ' ms' : '—'}</Cell>
                </Box>
              )
            })
          )}
        </Box>
      </Box>
    </Panel>
  )
}
