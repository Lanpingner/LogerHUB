'use client'

import Box from '@mui/material/Box'
import Tooltip from '@mui/material/Tooltip'
import { useEffect, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ArrowLeft, ExternalLink } from 'lucide-react'
import { useConsole } from '../store/console'
import { C, MONO } from '../lib/tokens'
import type { LogRow, SearchResponse } from '../lib/types'
import { LogDataGrid } from './LogDataGrid'
import { RequestInspector } from './RequestInspector'

/** Every line of one task, in the same grid and inspector the live view uses.
 *
 *  The alternative — and what this page did before — was to hand the explorer a
 *  `task:<id>` filter and send you there. That works, and it loses the task: the summary,
 *  the outcome, the next run, and the way back to the list it came from. A job is the unit
 *  of work, so reading one should not mean leaving the view that found it. */
export function TaskDetail({
  taskId,
  onBack,
  summary,
  service,
  env,
  startedAt,
  endedAt,
}: {
  taskId: string
  onBack: () => void
  summary?: React.ReactNode
  /** The task's own stream labels and bounds, which is what makes this query fast. */
  service?: string
  env?: string
  startedAt?: number
  endedAt?: number
}) {
  const { range, patchFilters } = useConsole()
  const [selected, setSelected] = useState<LogRow | null>(null)

  /* Why this query carries so much baggage.
   *
   * Loki picks chunks from the *stream selector* and nothing else. `{service=~".+"}` over
   * seven days selects every chunk of every service, env and level in the week; the
   * `task_id` filter is structured metadata, applied after those chunks are fetched and
   * decompressed, with no index behind it. So the naive query downloads a week of
   * everything to find five lines from a twelve-second job, and it took seconds.
   *
   * The task row already knows the two things that fix it. `service` and `env` are real
   * stream labels, so naming them narrows the selector from every stream to one. And the
   * job's own start and end narrow the window from seven days to about a minute.
   *
   * Neither is a guess: both come from the row that was clicked. Where they are missing —
   * a task opened before its row arrived — it falls back to the range, slowly but
   * correctly. */
  const window = useMemo(() => {
    if (startedAt === undefined || endedAt === undefined) return undefined
    const now = Date.now()
    // A minute of margin each side, because the bounds are the first and last line that
    // were *sampled*, and the job may have written just outside them.
    const start = startedAt - 60_000
    // A task whose last line is recent is probably still running, so follow it to now
    // rather than cutting the window at a line that is no longer the last.
    const live = now - endedAt < 5 * 60_000
    return { start, end: live ? now + 60_000 : endedAt + 60_000 }
  }, [startedAt, endedAt])

  const { data, isFetching } = useQuery<SearchResponse>({
    queryKey: ['task-lines', taskId, range, window?.start, window?.end, service, env],
    queryFn: async () => {
      const params = new URLSearchParams({ limit: '1000', q: 'task:' + taskId })
      if (window) {
        params.set('start', String(window.start))
        params.set('end', String(window.end))
      } else {
        params.set('range', range)
      }
      if (service) params.set('service', service)
      if (env) params.set('env', env)
      const res = await fetch('/api/search?' + params.toString())
      if (!res.ok) throw new Error(String(res.status))
      return res.json()
    },
    refetchInterval: 15_000,
  })

  // Oldest first. A task is a sequence — started, did things, finished — and reading it
  // newest-first means reading the story backwards. The explorer's default is the other
  // way round because there you are looking for the most recent thing.
  const rows = useMemo(() => [...(data?.rows ?? [])].sort((a, b) => a.ts - b.ts), [data])

  // A line selected in one task must not stay selected when another is opened.
  useEffect(() => setSelected(null), [taskId])

  return (
    <Box sx={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }}>
      <Box
        sx={{
          flex: 'none',
          display: 'flex',
          alignItems: 'center',
          gap: 1.5,
          px: 2,
          py: 1,
          borderBottom: '1px solid ' + C.border,
          background: C.panel,
        }}
      >
        <Box
          onClick={onBack}
          sx={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 0.75,
            fontSize: 11.5,
            color: C.text2,
            cursor: 'pointer',
            '&:hover': { color: C.accent },
          }}
        >
          <ArrowLeft size={13} /> Tasks
        </Box>
        <Box sx={{ color: C.border }}>/</Box>
        <Box sx={{ fontFamily: MONO, fontSize: 12.5, fontWeight: 600 }}>{taskId}</Box>
        <Box sx={{ fontSize: 11, color: C.muted }}>
          {rows.length.toLocaleString()} lines{isFetching ? ' · loading' : ''}
          {data?.tookMs !== undefined ? ' · ' + data.tookMs + 'ms' : ''}
        </Box>
        {window ? (
          <Tooltip
            title={
              'Searched ' +
              new Date(window.start).toLocaleTimeString(undefined, { hour12: false }) +
              ' to ' +
              new Date(window.end).toLocaleTimeString(undefined, { hour12: false }) +
              (service ? ' on ' + service : '') +
              '. Narrowed to the job\u2019s own bounds and stream rather than the whole selected range, ' +
              'because Loki reads every chunk the selector covers in the window.'
            }
          >
            <Box sx={{ fontSize: 10.5, color: C.muted, cursor: 'help' }}>scoped</Box>
          </Tooltip>
        ) : null}
        <Box sx={{ flex: 1 }} />
        {summary}
        <Tooltip title="Open this task in the Log Explorer, where you can widen the query">
          <Box
            onClick={() => patchFilters({ query: 'task:' + taskId })}
            sx={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 0.5,
              fontSize: 11,
              color: C.muted,
              cursor: 'pointer',
              '&:hover': { color: C.accent },
            }}
          >
            <ExternalLink size={12} /> Explorer
          </Box>
        </Tooltip>
      </Box>

      <Box sx={{ flex: 1, display: 'flex', minHeight: 0 }}>
        <Box sx={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
          {rows.length === 0 && !isFetching ? (
            <Box sx={{ p: 3, fontSize: 11.5, color: C.muted, lineHeight: 1.7, maxWidth: 560 }}>
              No line carries <code>task_id={taskId}</code>
              {window ? ' in the minute around when this task ran' : ' in this range'}. The task row is
              built from a sample of lines, so one whose lines have aged out can outlive them here. Open
              it in the Explorer to search the whole range.
            </Box>
          ) : (
            <LogDataGrid
              rows={rows}
              selectedId={selected?.id}
              onSelect={setSelected}
              loading={isFetching && rows.length === 0}
            />
          )}
        </Box>
        {selected ? (
          <Box sx={{ flex: 'none', width: 460, borderLeft: '1px solid ' + C.border, minWidth: 0 }}>
            <RequestInspector row={selected} onClose={() => setSelected(null)} />
          </Box>
        ) : null}
      </Box>
    </Box>
  )
}
