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
}: {
  taskId: string
  onBack: () => void
  summary?: React.ReactNode
}) {
  const { range, patchFilters } = useConsole()
  const [selected, setSelected] = useState<LogRow | null>(null)

  const { data, isFetching } = useQuery<SearchResponse>({
    queryKey: ['task-lines', taskId, range],
    queryFn: async () => {
      // `task:` is a promoted metadata term, so this is a server-side filter rather than
      // a scan — see ALWAYS_PROMOTED_DIMS in the gateway.
      const res = await fetch(
        '/api/search?range=' + range + '&limit=1000&q=' + encodeURIComponent('task:' + taskId),
      )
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
        </Box>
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
            <Box sx={{ p: 3, fontSize: 11.5, color: C.muted, lineHeight: 1.7, maxWidth: 520 }}>
              No line in this range carries <code>task_id={taskId}</code> any more. The task row was built
              from a sample of lines, so one whose lines have aged out of the selected range can outlive
              them here — widen the range, or open it in the Explorer.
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
