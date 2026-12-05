'use client'

import Box from '@mui/material/Box'
import Tooltip from '@mui/material/Tooltip'
import { useEffect, useMemo } from 'react'
import { useQuery } from '@tanstack/react-query'
import { useConsole } from '../store/console'
import { C, MONO } from '../lib/tokens'
import { TimeRangeSelector } from './TimeRangeSelector'
import { Panel } from './Panel'
import { Cell, EmptyRow, TableHead } from './LogExplorer'
import { useStatusFacts } from './status-context'

interface TaskRow {
  taskId: string
  services: string[]
  env: string
  startedAt: number
  endedAt: number
  durationMs: number
  lines: number
  errors: number
  warnings: number
  components: string[]
  worstLevel: string
  lastMessage: string
  company?: string
  instance?: string
}

interface TasksResponse {
  rows: TaskRow[]
  lines: number
  tookMs: number
  error?: string
}

const LEVEL_COLOR: Record<string, string> = {
  debug: C.muted,
  info: C.text2,
  warn: C.warning,
  error: C.error,
  fatal: C.error,
}

/** A worker job can run for milliseconds or for hours, so the unit follows the value.
 *  "38.2s" and "1.4h" both read at a glance where "38200ms" does not. */
function duration(ms: number): string {
  if (ms <= 0) return '—'
  if (ms < 1000) return Math.round(ms) + 'ms'
  if (ms < 60_000) return (ms / 1000).toFixed(1) + 's'
  if (ms < 3_600_000) return Math.floor(ms / 60_000) + 'm ' + Math.round((ms % 60_000) / 1000) + 's'
  return (ms / 3_600_000).toFixed(1) + 'h'
}

/** Wall-clock, to the second. A job's lines are seconds apart, not milliseconds, and the
 *  date is noise when every row is from the selected range. */
const clock = (ms: number): string =>
  new Date(ms).toLocaleTimeString(undefined, { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10)

/** A time, with the full date and milliseconds a hover away.
 *
 *  The column shows seconds because a job's lines are seconds apart and the date is the
 *  same for every row in the range; the exact stamp still matters when correlating with
 *  something outside this console. */
function Stamp({ ms }: { ms: number }) {
  return (
    <Tooltip title={day(ms) + ' ' + new Date(ms).toISOString().slice(11, 23) + 'Z'}>
      <Box component="span" sx={{ cursor: 'help' }}>
        {clock(ms)}
      </Box>
    </Tooltip>
  )
}

/** One row per unit of work, reassembled from the lines that carry its `task_id`.
 *
 *  The view a worker fleet needs: a service pulls jobs from a queue, each job writes many
 *  lines from several components that have no idea a job exists, and afterwards somebody
 *  wants one of those jobs back. Grouping by `task_id` is what makes that a row rather
 *  than a search you have to remember how to write. */
export function Tasks() {
  const { range, patchFilters } = useConsole()
  const publish = useStatusFacts()

  const { data, isFetching } = useQuery<TasksResponse>({
    queryKey: ['tasks', range],
    queryFn: async () => {
      const res = await fetch('/api/tasks?range=' + range + '&limit=5000')
      if (!res.ok) throw new Error(String(res.status))
      return res.json()
    },
    refetchInterval: 30_000,
  })

  const rows = data?.rows ?? []

  const summary = useMemo(() => {
    let failed = 0
    let warned = 0
    let lines = 0
    let slowest = 0
    for (const task of rows) {
      if (task.errors > 0) failed++
      else if (task.warnings > 0) warned++
      lines += task.lines
      slowest = Math.max(slowest, task.durationMs)
    }
    return { failed, warned, lines, slowest, clean: rows.length - failed - warned }
  }, [rows])

  const failures = useMemo(() => rows.filter((t) => t.errors > 0), [rows])

  useEffect(() => {
    publish({ matching: rows.length, tookMs: data?.tookMs, connection: 'live' })
  }, [publish, rows.length, data?.tookMs])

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
        <Box sx={{ fontSize: 13, fontWeight: 600 }}>Tasks</Box>
        <Box sx={{ fontSize: 11, color: C.muted }}>
          {rows.length.toLocaleString()} tasks from {(data?.lines ?? 0).toLocaleString()} lines carrying a task id
        </Box>
        <Box sx={{ flex: 1 }} />
        <TimeRangeSelector />
      </Box>

      <Box sx={{ flex: 1, overflow: 'auto', p: 2, display: 'flex', flexDirection: 'column', gap: 2 }}>
        {data?.error ? (
          <Panel title="Could not read tasks" minHeight={0}>
            <Box sx={{ fontSize: 11.5, color: C.error, lineHeight: 1.7 }}>{data.error}</Box>
          </Panel>
        ) : null}

        <Panel title="Summary" hint={isFetching ? 'loading' : 'in this range'} minHeight={0}>
          <Box sx={{ display: 'flex', gap: 4, flexWrap: 'wrap', fontSize: 11.5 }}>
            {[
              { label: 'Tasks', text: rows.length.toLocaleString(), tone: C.text, hint: 'Distinct task ids seen in this range.' },
              { label: 'Failed', text: summary.failed.toLocaleString(), tone: summary.failed ? C.error : C.text2, hint: 'At least one error or fatal line under the task.' },
              { label: 'With warnings', text: summary.warned.toLocaleString(), tone: summary.warned ? C.warning : C.text2, hint: 'No errors, but at least one warning.' },
              { label: 'Clean', text: summary.clean.toLocaleString(), tone: C.success, hint: 'Nothing above info level.' },
              { label: 'Longest', text: duration(summary.slowest), tone: C.text2, hint: 'First to last logged line of a single task.' },
              { label: 'Lines', text: summary.lines.toLocaleString(), tone: C.text2, hint: 'Lines belonging to a task. Lines with no task id are not counted.' },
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

        {failures.length > 0 ? (
          <Panel title="Failed tasks" hint={failures.length + ' with an error'} flush minHeight={0}>
            <Box component="table" sx={{ width: '100%', borderCollapse: 'collapse' }}>
              <TableHead cols={['Task', 'Service', 'Ended', 'Errors', 'Last line']} rightFrom={3} />
              <Box component="tbody">
                {failures.slice(0, 20).map((task) => (
                  <Box
                    component="tr"
                    key={task.taskId}
                    onClick={() => patchFilters({ query: 'task:' + task.taskId })}
                    sx={{ cursor: 'pointer', '&:hover': { background: C.raised } }}
                  >
                    <Cell color={C.error}>
                      <Box component="span" sx={{ fontFamily: MONO }}>
                        {task.taskId}
                      </Box>
                    </Cell>
                    <Cell>{task.services.join(', ')}</Cell>
                    <Cell>
                      <Stamp ms={task.endedAt} />
                    </Cell>
                    <Cell right color={C.error}>
                      {task.errors}
                    </Cell>
                    <Cell color={C.text2}>{task.lastMessage}</Cell>
                  </Box>
                ))}
              </Box>
            </Box>
          </Panel>
        ) : null}

        <Panel title="Tasks" hint={rows.length + ' in this range'} flush minHeight={360}>
          <Box component="table" sx={{ width: '100%', borderCollapse: 'collapse' }}>
            <TableHead
              cols={['Task', 'Service', 'Started', 'Ended', 'Duration', 'Lines', 'Warn', 'Err', 'Components', 'Last line']}
              rightFrom={4}
            />
            <Box component="tbody">
              {rows.length === 0 ? (
                <EmptyRow cols={10}>
                  No line in this range carried a task id. Set one as a dimension —{' '}
                  <code>log.child(dims={'{'}&quot;task_id&quot;: job.id{'}'})</code> in Python, or{' '}
                  <code>log.child({'{'} dims: {'{'} task_id: job.id {'}'} {'}'})</code> in the Node client — and
                  every line of that job appears here as one row.
                </EmptyRow>
              ) : (
                rows.map((task) => (
                  <Box
                    component="tr"
                    key={task.taskId}
                    // Every line of this one job, which is the whole point of the page.
                    onClick={() => patchFilters({ query: 'task:' + task.taskId })}
                    sx={{ cursor: 'pointer', '&:hover': { background: C.raised } }}
                  >
                    <Cell color={task.errors ? C.error : C.text}>
                      <Box component="span" sx={{ fontFamily: MONO }}>
                        {task.taskId}
                      </Box>
                    </Cell>
                    <Cell>
                      {task.services.join(', ')}
                      {task.services.length > 1 ? (
                        <Tooltip title="This task logged from more than one service: the work crossed a process boundary.">
                          <Box component="span" sx={{ color: C.info, ml: 0.5, cursor: 'help' }}>
                            ⇄
                          </Box>
                        </Tooltip>
                      ) : null}
                    </Cell>
                    {/* The first and last line logged, not what the job itself would call
                        its start and end — only it knows that. For a worker that logs a
                        start and a finish they are the same thing.

                        The tooltip goes inside the cell, not around it: `Cell` is a plain
                        function component, so a Tooltip wrapping it would try to attach a
                        ref it cannot take. */}
                    <Cell color={C.text2}>
                      <Stamp ms={task.startedAt} />
                    </Cell>
                    <Cell color={C.text2}>
                      <Stamp ms={task.endedAt} />
                    </Cell>
                    <Cell right color={C.text}>
                      {duration(task.durationMs)}
                    </Cell>
                    <Cell right>{task.lines.toLocaleString()}</Cell>
                    <Cell right color={task.warnings ? C.warning : C.muted}>
                      {task.warnings || '—'}
                    </Cell>
                    <Cell right color={task.errors ? C.error : C.muted}>
                      {task.errors || '—'}
                    </Cell>
                    <Cell color={C.text2}>
                      {task.components.length === 0 ? (
                        <Tooltip title="No component recorded. Send the logger name — logging.getLogger('SLMWebsiteProcessor') with the Python handler — and the parts of the job appear here.">
                          <Box component="span" sx={{ color: C.muted, cursor: 'help' }}>
                            not reported
                          </Box>
                        </Tooltip>
                      ) : task.components.length <= 2 ? (
                        task.components.join(', ')
                      ) : (
                        <Tooltip title={task.components.join(', ')}>
                          <Box component="span" sx={{ cursor: 'help' }}>
                            {task.components.length} components
                          </Box>
                        </Tooltip>
                      )}
                    </Cell>
                    <Cell color={LEVEL_COLOR[task.worstLevel] ?? C.text2}>{task.lastMessage}</Cell>
                  </Box>
                ))
              )}
            </Box>
          </Box>
          <Box sx={{ px: 2, py: 1.5, fontSize: 11, color: C.muted, lineHeight: 1.7, maxWidth: 680 }}>
            Reassembled from the newest {(data?.lines ?? 0).toLocaleString()} lines carrying a task id, so a task
            whose earlier lines fall outside that window shows a later start than it had. <b>Started</b> and{' '}
            <b>Ended</b> are the first and last line <i>logged</i> under the id — for a worker that logs a start
            and a finish those are the job's own bounds, and for one that does not they are bounds on it. A task
            still running shows its latest line as its end. Click any row for every line of that job.
          </Box>
        </Panel>
      </Box>
    </Box>
  )
}
