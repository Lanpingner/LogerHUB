'use client'

import Box from '@mui/material/Box'
import Tooltip from '@mui/material/Tooltip'
import { useEffect, useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useConsole } from '../store/console'
import { C, MONO } from '../lib/tokens'
import type { LogRow, SearchResponse } from '../lib/types'
import { closeCode, type CodeTone } from '../lib/ws-codes'
import { TimeRangeSelector } from './TimeRangeSelector'
import { Panel } from './Panel'
import { Cell, EmptyRow, TableHead } from './LogExplorer'
import { useStatusFacts } from './status-context'

/** A connection, folded from the entries that belong to it.
 *
 *  A socket is not one line: it is an open, a close, an optional error and optionally one
 *  entry per frame, tied together by `connection_id`. The thing an operator wants to see
 *  is the connection, so this page reassembles it. */
interface Connection {
  id: string
  path: string
  role: string
  service: string
  openedAt?: number
  closedAt?: number
  /** Milliseconds the socket was open, as the close entry measured it. Absent while the
   *  socket is still open: the duration of an open connection is a moving number and the
   *  close entry is the only place it is actually recorded. */
  openMs?: number
  closeCode?: number
  closeReason?: string
  /** What the close entry reported, which is authoritative: the socket counted every
   *  frame that crossed it, including the ones never logged as entries (frame logging is
   *  off by default, and `meta` logs sizes without bodies — both still count). */
  reportedIn?: number
  reportedOut?: number
  /** Frames seen as their own entries, which is all there is to go on until the close
   *  arrives — and an undercount whenever frame logging is off. */
  seenIn: number
  seenOut: number
  bytesIn: number
  bytesOut: number
  errored: boolean
  /** True when no close entry was seen. In a sampled window that is not the same as
   *  "still open" — the close may simply be outside it — so the column says "no close
   *  seen" rather than claiming the socket is live. */
  openEnded: boolean
  lastAt: number
}

const TONE: Record<CodeTone, string> = { ok: C.success, warn: C.warning, bad: C.error, app: C.info, unknown: C.muted }

function duration(ms: number): string {
  if (ms < 1000) return Math.round(ms) + 'ms'
  if (ms < 60_000) return (ms / 1000).toFixed(1) + 's'
  if (ms < 3_600_000) return Math.round(ms / 60_000) + 'm'
  if (ms < 86_400_000) return (ms / 3_600_000).toFixed(1) + 'h'
  return (ms / 86_400_000).toFixed(1) + 'd'
}

function bytes(n: number): string {
  if (n === 0) return '—'
  if (n < 1024) return n + ' B'
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' kB'
  return (n / (1024 * 1024)).toFixed(2) + ' MB'
}

function fold(rows: LogRow[]): Connection[] {
  const byId = new Map<string, Connection>()
  for (const r of rows) {
    if (r.kind !== 'ws') continue
    // Without an id the entry cannot be attributed to a connection, and bucketing the
    // unattributable together would invent one meaningless row.
    const id = r.connectionId
    if (!id) continue
    const c =
      byId.get(id) ??
      ({
        id,
        path: r.path ?? '—',
        role: r.wsRole ?? 'server',
        service: r.service,
        seenIn: 0,
        seenOut: 0,
        bytesIn: 0,
        bytesOut: 0,
        errored: false,
        openEnded: true,
        lastAt: 0,
      } satisfies Connection)
    c.lastAt = Math.max(c.lastAt, r.ts)
    if (r.path) c.path = r.path
    if (r.wsRole) c.role = r.wsRole
    if (r.wsEvent === 'open') c.openedAt = r.ts
    if (r.wsEvent === 'error') c.errored = true
    if (r.wsEvent === 'close') {
      c.openEnded = false
      c.closedAt = r.ts
      c.openMs = r.duration
      c.closeCode = r.closeCode
      c.closeReason = r.closeReason
      // Recorded, never merged with the seen count. The two are different measurements —
      // "what the socket counted" and "what was logged" — and the first supersedes the
      // second rather than combining with it.
      if (r.messagesIn != null) c.reportedIn = r.messagesIn
      if (r.messagesOut != null) c.reportedOut = r.messagesOut
    }
    if (r.wsEvent === 'message') {
      const out = r.direction === 'out'
      if (out) c.seenOut++
      else c.seenIn++
      if (r.bytes != null) {
        if (out) c.bytesOut += r.bytes
        else c.bytesIn += r.bytes
      }
    }
    byId.set(id, c)
  }
  return [...byId.values()].sort((a, b) => b.lastAt - a.lastAt)
}

/** The close entry's count where there is one, else what was logged. Which of the two it
 *  is matters: with frame logging off, the seen count is 0 for a live socket carrying
 *  thousands of frames, and the close is where the real number finally appears. */
const framesInOf = (c: Connection): number => c.reportedIn ?? c.seenIn
const framesOutOf = (c: Connection): number => c.reportedOut ?? c.seenOut

export function WebSockets() {
  const { range, patchFilters } = useConsole()
  const publish = useStatusFacts()

  const { data, isFetching } = useQuery<SearchResponse>({
    // `kind:ws` is a promoted structured-metadata term, so this is a server-side filter
    // rather than a scan of every line in the range.
    queryKey: ['ws-lines', range],
    queryFn: async () => {
      const res = await fetch('/api/search?range=' + range + '&limit=2000&q=' + encodeURIComponent('kind:ws'))
      if (!res.ok) throw new Error(String(res.status))
      return res.json()
    },
    refetchInterval: 30_000,
  })

  // The exact number, from the ingest counters. The table below is built from a sample of
  // lines; this is every connection opened in the range, including ones whose lines have
  // aged out of it. When the two disagree, this one is right.
  const { data: counted } = useQuery<{ wsConnections: number }>({
    queryKey: ['ws-count', range],
    queryFn: async () => {
      const res = await fetch('/api/overview?range=' + range)
      if (!res.ok) throw new Error(String(res.status))
      return res.json()
    },
    refetchInterval: 30_000,
  })

  const rows = data?.rows ?? []
  const connections = useMemo(() => fold(rows), [rows])

  const summary = useMemo(() => {
    let openEnded = 0
    let errored = 0
    let unhealthy = 0
    let framesIn = 0
    let framesOut = 0
    for (const c of connections) {
      if (c.openEnded) openEnded++
      if (c.errored) errored++
      if (closeCode(c.closeCode)?.tone === 'bad') unhealthy++
      framesIn += framesInOf(c)
      framesOut += framesOutOf(c)
    }
    return { openEnded, errored, unhealthy, framesIn, framesOut }
  }, [connections])

  const codes = useMemo(() => {
    const acc = new Map<number, number>()
    for (const c of connections) {
      if (c.closeCode == null) continue
      acc.set(c.closeCode, (acc.get(c.closeCode) ?? 0) + 1)
    }
    const total = [...acc.values()].reduce((a, b) => a + b, 0)
    return {
      total,
      rows: [...acc.entries()]
        .map(([code, n]) => ({ info: closeCode(code), code, n }))
        .sort((a, b) => b.n - a.n),
    }
  }, [connections])

  const paths = useMemo(() => {
    const acc = new Map<string, { path: string; connections: number; frames: number; errored: number; unhealthy: number }>()
    for (const c of connections) {
      const row = acc.get(c.path) ?? { path: c.path, connections: 0, frames: 0, errored: 0, unhealthy: 0 }
      row.connections++
      row.frames += framesInOf(c) + framesOutOf(c)
      if (c.errored) row.errored++
      if (closeCode(c.closeCode)?.tone === 'bad') row.unhealthy++
      acc.set(c.path, row)
    }
    return [...acc.values()].sort((a, b) => b.connections - a.connections)
  }, [connections])

  useEffect(() => {
    publish({ matching: connections.length, tookMs: data?.tookMs, connection: 'live' })
  }, [publish, connections.length, data?.tookMs])

  return (
    <Box sx={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
      <Box
        sx={{
          flex: 'none',
          display: 'flex',
          alignItems: 'center',
          gap: 2,
          px: 2,
          py: 1,
          borderBottom: '1px solid ' + C.border,
          background: C.panel,
        }}
      >
        <Box sx={{ fontSize: 13, fontWeight: 600 }}>WebSockets</Box>
        <Box sx={{ fontSize: 11, color: C.muted }}>
          {(counted?.wsConnections ?? 0).toLocaleString()} connections opened — counted at ingest;{' '}
          {connections.length.toLocaleString()} reassembled from {rows.length.toLocaleString()} sampled lines
        </Box>
        <Box sx={{ flex: 1 }} />
        <TimeRangeSelector />
      </Box>

      <Box sx={{ flex: 1, overflow: 'auto', p: 2, display: 'flex', flexDirection: 'column', gap: 2 }}>
        <Panel title="Summary" hint={isFetching ? 'loading' : 'from the sampled lines'} minHeight={0}>
          <Box sx={{ display: 'flex', gap: 4, flexWrap: 'wrap', fontSize: 11.5 }}>
            {[
              { label: 'Connections opened', text: (counted?.wsConnections ?? 0).toLocaleString(), tone: C.text, hint: 'Exact, from the ingest counters: every socket opened in this range.' },
              { label: 'No close seen', text: summary.openEnded.toLocaleString(), tone: summary.openEnded > 0 ? C.info : C.text2, hint: 'Either still open, or its close is outside the sampled lines. This page cannot tell those apart.' },
              { label: 'Died abnormally', text: summary.unhealthy.toLocaleString(), tone: summary.unhealthy > 0 ? C.error : C.text2, hint: 'Closed with a code meaning nobody chose to close it — 1006, 1011, 1014, 1015.' },
              { label: 'Errored', text: summary.errored.toLocaleString(), tone: summary.errored > 0 ? C.error : C.text2, hint: 'An error entry was recorded on the socket.' },
              { label: 'Frames in · out', text: summary.framesIn.toLocaleString() + ' · ' + summary.framesOut.toLocaleString(), tone: C.text2, hint: 'From each connection’s close entry where there is one, which counts frames even when frame logging is off.' },
            ].map((m) => (
              <Tooltip key={m.label} title={m.hint} placement="top">
                <Box sx={{ cursor: 'help' }}>
                  <Box sx={{ fontSize: 10.5, color: C.muted }}>{m.label}</Box>
                  <Box sx={{ fontSize: 15, color: m.tone }}>{m.text}</Box>
                </Box>
              </Tooltip>
            ))}
          </Box>
        </Panel>

        {codes.rows.length > 0 ? (
          <Panel title="Close codes" hint={codes.total.toLocaleString() + ' closed connections'} flush minHeight={0}>
            <Box component="table" sx={{ width: '100%', borderCollapse: 'collapse' }}>
              <TableHead cols={['Code', 'Meaning', 'Connections', 'Share']} rightFrom={2} />
              <Box component="tbody">
                {codes.rows.map((r) => (
                  <Box
                    component="tr"
                    key={r.code}
                    onClick={() => patchFilters({ query: 'kind:ws code:' + r.code })}
                    sx={{ cursor: 'pointer', '&:hover': { background: C.raised } }}
                  >
                    <Cell color={r.info ? TONE[r.info.tone] : C.text}>
                      {r.code} {r.info?.name}
                    </Cell>
                    <Cell color={C.text2}>{r.info?.detail}</Cell>
                    <Cell right>{r.n.toLocaleString()}</Cell>
                    <Cell right>{codes.total ? ((r.n / codes.total) * 100).toFixed(1) + '%' : '—'}</Cell>
                  </Box>
                ))}
              </Box>
            </Box>
          </Panel>
        ) : null}

        <Panel title="By path" hint={paths.length + ' paths'} flush minHeight={0}>
          <Box component="table" sx={{ width: '100%', borderCollapse: 'collapse' }}>
            <TableHead cols={['Path', 'Connections', 'Frames', 'Died abnormally', 'Errored']} rightFrom={1} />
            <Box component="tbody">
              {paths.length === 0 ? (
                <EmptyRow cols={5}>No WebSocket connection in this range.</EmptyRow>
              ) : (
                paths.map((p) => (
                  <Box
                    component="tr"
                    key={p.path}
                    onClick={() => patchFilters({ query: 'kind:ws path:' + p.path })}
                    sx={{ cursor: 'pointer', '&:hover': { background: C.raised } }}
                  >
                    <Cell color={C.text}>{p.path}</Cell>
                    <Cell right>{p.connections.toLocaleString()}</Cell>
                    <Cell right>{p.frames.toLocaleString()}</Cell>
                    <Cell right color={p.unhealthy > 0 ? C.error : C.text2}>
                      {p.unhealthy.toLocaleString()}
                    </Cell>
                    <Cell right color={p.errored > 0 ? C.error : C.text2}>
                      {p.errored.toLocaleString()}
                    </Cell>
                  </Box>
                ))
              )}
            </Box>
          </Box>
        </Panel>

        <Panel title="Connections" hint={connections.length + ' reassembled'} flush minHeight={320}>
          <Box component="table" sx={{ width: '100%', borderCollapse: 'collapse' }}>
            <TableHead
              cols={['Connection', 'Path', 'Role', 'Open for', 'Frames in', 'Frames out', 'Bytes', 'Closed']}
              rightFrom={3}
            />
            <Box component="tbody">
              {connections.length === 0 ? (
                <EmptyRow cols={8}>
                  No WebSocket lines in this range. Call <code>log.instrumentWs(wss)</code> on a server, or{' '}
                  <code>log.instrumentWsClient(socket)</code> on a connection your service dials, and they appear
                  here.
                </EmptyRow>
              ) : (
                connections.map((c) => {
                  const info = closeCode(c.closeCode)
                  return (
                    <Box
                      component="tr"
                      key={c.id}
                      // Every entry of this connection: the open, the frames and the close.
                      onClick={() => patchFilters({ query: 'connection:' + c.id })}
                      sx={{ cursor: 'pointer', '&:hover': { background: C.raised } }}
                    >
                      <Cell color={c.errored ? C.error : C.text}>
                        <Box component="span" sx={{ fontFamily: MONO }}>
                          {c.id}
                        </Box>
                      </Cell>
                      <Cell>{c.path}</Cell>
                      <Cell color={c.role === 'client' ? C.info : C.accent}>{c.role === 'client' ? 'CALL' : 'SERVE'}</Cell>
                      <Cell right color={C.text2}>
                        {c.openMs != null ? duration(c.openMs) : '—'}
                      </Cell>
                      <Cell right color={c.reportedIn == null ? C.text2 : C.text}>{framesInOf(c).toLocaleString()}</Cell>
                      <Cell right color={c.reportedOut == null ? C.text2 : C.text}>{framesOutOf(c).toLocaleString()}</Cell>
                      <Cell right color={C.text2}>
                        {bytes(c.bytesIn + c.bytesOut)}
                      </Cell>
                      <Cell right color={info ? TONE[info.tone] : C.muted}>
                        {info ? (
                          <Tooltip title={info.detail}>
                            <Box component="span" sx={{ cursor: 'help' }}>
                              {info.code} {info.name}
                            </Box>
                          </Tooltip>
                        ) : (
                          'no close seen'
                        )}
                      </Cell>
                    </Box>
                  )
                })
              )}
            </Box>
          </Box>
          <Box sx={{ px: 2, py: 1.5, fontSize: 11, color: C.muted, lineHeight: 1.7, maxWidth: 640 }}>
            Reassembled from the newest {rows.length.toLocaleString()} WebSocket lines in this range, so a
            connection whose open fell outside that window shows without one, and a row reading “no close seen”
            is either still open or closed before the window. The connection count in the header does not have
            that limit — it is counted at ingest. A frame count in full white comes from the close entry, which
            is what the socket itself counted; a dimmed one counts only the frames that were logged, and is an
            undercount unless the service runs with frame logging on. Bytes are logged frames only.
          </Box>
        </Panel>
      </Box>
    </Box>
  )
}
