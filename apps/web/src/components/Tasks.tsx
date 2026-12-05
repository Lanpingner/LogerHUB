'use client'

import Box from '@mui/material/Box'
import Tooltip from '@mui/material/Tooltip'
import { useEffect, useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Search, X } from 'lucide-react'
import { useConsole } from '../store/console'
import { C, MONO } from '../lib/tokens'
import { TimeRangeSelector } from './TimeRangeSelector'
import { Panel } from './Panel'
import { Cell, EmptyRow, TableHead } from './LogExplorer'
import { TaskDetail } from './TaskDetail'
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
  outcome: 'ok' | 'failed' | 'errored' | 'unknown'
  result?: string
  reportedMs?: number
  exception?: { type?: string; message?: string }
  exceptions: number
  rescheduledAt?: number
  rescheduleSeconds?: number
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

/** How the job ended, and how we know.
 *
 *  The distinction the column exists to make. **failed** and **ok** mean a line said so.
 *  **errored** means nothing said so but something was logged at error level — a weaker
 *  claim, because a job can log an error and recover, or fail quietly at info level.
 *  **unknown** stays unknown: a job that never reported has not succeeded, it has only
 *  not complained, and colouring that green would be the page making something up. */
const OUTCOME: Record<TaskRow['outcome'], { label: string; tone: string; why: string }> = {
  failed: {
    label: 'failed',
    tone: C.error,
    why: 'The job reported failing — meta.task.ok was false, or it set a status or result saying so.',
  },
  ok: {
    label: 'ok',
    tone: C.success,
    why: 'The job reported succeeding.',
  },
  errored: {
    label: 'errored',
    tone: C.warning,
    why:
      'The job reported no outcome, but a line was logged at error level or carried an exception. Weaker than ' +
      'a declared failure: a job can throw, catch, retry and finish fine. Send meta.task.ok to say what ' +
      'actually happened.',
  },
  unknown: {
    label: '—',
    tone: C.muted,
    why:
      'The job reported no outcome and logged nothing above a warning. That is not the same as success: it ' +
      'has only not complained. Send meta.task.ok on the finish line to make this definite.',
  },
}

function Outcome({ task }: { task: TaskRow }) {
  const info = OUTCOME[task.outcome]
  return (
    <Tooltip title={info.why} placement="top">
      <Box component="span" sx={{ color: info.tone, cursor: 'help', whiteSpace: 'nowrap' }}>
        {info.label}
        {task.result !== undefined ? (
          <Box component="span" sx={{ color: C.muted }}> ({task.result})</Box>
        ) : null}
      </Box>
    </Tooltip>
  )
}

/** How far off a time is, in words. "in 4m", "2m ago".
 *
 *  The relative gap is the actionable half of a next-run time: whether a queue is keeping
 *  up is a question about *now*, and reading it off two absolute timestamps is arithmetic
 *  the page can do instead. */
function relative(ms: number, now: number): string {
  const delta = ms - now
  const magnitude = Math.abs(delta)
  const unit =
    magnitude < 60_000
      ? Math.round(magnitude / 1000) + 's'
      : magnitude < 3_600_000
        ? Math.round(magnitude / 60_000) + 'm'
        : magnitude < 86_400_000
          ? (magnitude / 3_600_000).toFixed(1) + 'h'
          : (magnitude / 86_400_000).toFixed(1) + 'd'
  return delta >= 0 ? 'in ' + unit : unit + ' ago'
}

/** When the job runs next: the time it named, with how far away that is beside it.
 *
 *  A time in the past is the signal worth having — it means the next run was due and has
 *  not been seen, which is what a stalled scheduler looks like from here. It is not proof
 *  of one: the run may have happened under a new task id, which this page cannot know. So
 *  it is coloured as a question, not an alarm. */
function NextRun({ task, now }: { task: TaskRow; now: number }) {
  if (task.rescheduledAt === undefined) {
    return (
      <Box component="span" sx={{ color: C.muted }}>
        —
      </Box>
    )
  }
  const overdue = task.rescheduledAt < now
  const detail =
    day(task.rescheduledAt) +
    ' ' +
    new Date(task.rescheduledAt).toISOString().slice(11, 19) +
    'Z' +
    (task.rescheduleSeconds !== undefined ? ' · the job reported a ' + task.rescheduleSeconds + 's delay' : '') +
    (overdue
      ? ' · due already and no later run has been seen under this id, which may mean the scheduler is behind — or that the run came back with a different task id.'
      : '')
  return (
    <Tooltip title={detail} placement="top">
      <Box component="span" sx={{ cursor: 'help', whiteSpace: 'nowrap' }}>
        <Box component="span" sx={{ color: overdue ? C.warning : C.text2 }}>
          {clock(task.rescheduledAt)}
        </Box>
        <Box component="span" sx={{ color: C.muted }}> {relative(task.rescheduledAt, now)}</Box>
      </Box>
    </Tooltip>
  )
}

/** The reason, when a line under the task carried one.
 *
 *  A row that says "failed" and nothing else sends you to the lines to find out why, and
 *  the answer is nearly always an exception type and message that would have fitted in
 *  the row. Both clients already record it as `meta.error`, so this reads what is there. */
function Reason({ task }: { task: TaskRow }) {
  if (task.exception === undefined) return <>{task.lastMessage}</>
  const { type, message } = task.exception
  const tail = task.exceptions > 1 ? ` (+${task.exceptions - 1} more)` : ''
  return (
    <Tooltip title={(type ? type + ': ' : '') + (message ?? '') + (tail ? ' — ' + task.exceptions + ' lines threw' : '')}>
      <Box component="span" sx={{ cursor: 'help' }}>
        {type ? (
          <Box component="span" sx={{ color: C.error }}>
            {type}
          </Box>
        ) : null}
        {type && message ? ': ' : ''}
        {message}
        {tail ? (
          <Box component="span" sx={{ color: C.muted }}>
            {tail}
          </Box>
        ) : null}
      </Box>
    </Tooltip>
  )
}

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

/** Free-text filter over the task rows.
 *
 *  Client-side, over the rows already fetched, and deliberately not another query: the
 *  page holds at most a few thousand tasks and filtering them in the browser is instant,
 *  where a round trip per keystroke is not. The explorer is where a *query* belongs; this
 *  is for finding a row you can nearly see. */
function matchesSearch(task: TaskRow, needle: string): boolean {
  if (needle === "") return true
  const haystack = [
    task.taskId,
    task.env,
    task.outcome,
    task.result ?? "",
    task.lastMessage,
    task.exception?.type ?? "",
    task.exception?.message ?? "",
    ...task.services,
    ...task.components,
  ]
    .join(" ")
    .toLowerCase()
  // Every term must match, so "failed upload" narrows rather than widens.
  return needle
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((term) => haystack.includes(term))
}

function SearchBox({ value, onChange, count }: { value: string; onChange: (v: string) => void; count: number }) {
  return (
    <Box
      sx={{
        display: 'flex',
        alignItems: 'center',
        gap: 0.75,
        px: 1,
        height: 24,
        borderRadius: '4px',
        border: '1px solid ' + C.border,
        background: C.bg,
        '&:focus-within': { borderColor: C.accent },
      }}
    >
      <Search size={12} color={C.muted} />
      <Box
        component="input"
        value={value}
        onChange={(e: React.ChangeEvent<HTMLInputElement>) => onChange(e.target.value)}
        placeholder="filter tasks: id, service, component, outcome, message"
        spellCheck={false}
        sx={{
          width: 320,
          border: 'none',
          outline: 'none',
          background: 'transparent',
          color: C.text,
          fontFamily: MONO,
          fontSize: 11,
          '&::placeholder': { color: C.muted },
        }}
      />
      {value ? (
        <>
          <Box sx={{ fontSize: 10.5, color: C.muted, whiteSpace: 'nowrap' }}>{count}</Box>
          <Box
            onClick={() => onChange('')}
            sx={{ display: 'flex', cursor: 'pointer', color: C.muted, '&:hover': { color: C.text } }}
          >
            <X size={12} />
          </Box>
        </>
      ) : null}
    </Box>
  )
}

/** One row per unit of work, reassembled from the lines that carry its `task_id`.
 *
 *  The view a worker fleet needs: a service pulls jobs from a queue, each job writes many
 *  lines from several components that have no idea a job exists, and afterwards somebody
 *  wants one of those jobs back. Grouping by `task_id` is what makes that a row rather
 *  than a search you have to remember how to write. */
export function Tasks() {
  const { range } = useConsole()
  const publish = useStatusFacts()
  const [search, setSearch] = useState('')
  const [openTaskId, setOpenTaskId] = useState<string | null>(null)

  const { data, isFetching } = useQuery<TasksResponse>({
    queryKey: ['tasks', range],
    queryFn: async () => {
      const res = await fetch('/api/tasks?range=' + range + '&limit=5000')
      if (!res.ok) throw new Error(String(res.status))
      return res.json()
    },
    refetchInterval: 30_000,
  })

  const all = data?.rows ?? []
  const rows = useMemo(() => all.filter((task) => matchesSearch(task, search.trim())), [all, search])
  // One instant for the whole table: rows computing their own `Date.now()` would disagree
  // with each other by the render's duration, which is visible on a boundary like "in 0s".
  const now = data ? Date.now() : 0

  const summary = useMemo(() => {
    let failed = 0
    let errored = 0
    let ok = 0
    let unknown = 0
    let lines = 0
    let slowest = 0
    let threw = 0
    let rescheduled = 0
    for (const task of rows) {
      if (task.exceptions > 0) threw++
      if (task.rescheduledAt !== undefined) rescheduled++
      if (task.outcome === 'failed') failed++
      else if (task.outcome === 'errored') errored++
      else if (task.outcome === 'ok') ok++
      else unknown++
      lines += task.lines
      slowest = Math.max(slowest, task.durationMs)
    }
    return { failed, errored, ok, unknown, lines, slowest, threw, rescheduled }
  }, [rows])

  // Declared failures first, then the ones that only logged loudly: the first group is
  // what the job said about itself, which is the stronger claim.
  const failures = useMemo(
    () =>
      rows
        .filter((t) => t.outcome === 'failed' || t.outcome === 'errored')
        .sort((a, b) => (a.outcome === b.outcome ? b.endedAt - a.endedAt : a.outcome === 'failed' ? -1 : 1)),
    [rows],
  )

  useEffect(() => {
    publish({ matching: rows.length, tookMs: data?.tookMs, connection: 'live' })
  }, [publish, rows.length, data?.tookMs])

  const openTask = useMemo(
    () => (openTaskId === null ? undefined : all.find((t) => t.taskId === openTaskId)),
    [all, openTaskId],
  )

  if (openTaskId !== null) {
    return (
      <TaskDetail
        taskId={openTaskId}
        onBack={() => setOpenTaskId(null)}
        // The row's own labels and bounds, which is the difference between querying one
        // stream for a minute and every stream for the whole range.
        service={openTask?.services.length === 1 ? openTask.services[0] : undefined}
        env={openTask?.env}
        startedAt={openTask?.startedAt}
        endedAt={openTask?.endedAt}
        summary={
          openTask ? (
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, fontSize: 11, color: C.muted }}>
              <Box>
                <Outcome task={openTask} />
              </Box>
              <Box>{duration(openTask.durationMs)}</Box>
              <Box>
                <Stamp ms={openTask.startedAt} /> → <Stamp ms={openTask.endedAt} />
              </Box>
              {openTask.rescheduledAt !== undefined ? (
                <Box>
                  next <NextRun task={openTask} now={now} />
                </Box>
              ) : null}
            </Box>
          ) : null
        }
      />
    )
  }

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
          {search.trim() ? rows.length.toLocaleString() + ' of ' + all.length.toLocaleString() : all.length.toLocaleString()}
          {' '}tasks from {(data?.lines ?? 0).toLocaleString()} lines carrying a task id
        </Box>
        <Box sx={{ flex: 1 }} />
        <SearchBox value={search} onChange={setSearch} count={rows.length} />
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
              { label: 'Failed', text: summary.failed.toLocaleString(), tone: summary.failed ? C.error : C.text2, hint: 'The job reported failing. The number worth alerting on, because the job itself said so.' },
              { label: 'Errored', text: summary.errored.toLocaleString(), tone: summary.errored ? C.warning : C.text2, hint: 'No outcome reported, but an error-level line was logged or something threw. A weaker claim: a job can throw, catch, retry and finish fine.' },
              { label: 'Threw', text: summary.threw.toLocaleString(), tone: summary.threw ? C.error : C.text2, hint: 'Tasks with at least one line carrying an exception. The Why column shows its type and message.' },
              { label: 'Rescheduled', text: summary.rescheduled.toLocaleString(), tone: C.info, hint: 'Finished this run and due to run again. Separate from the outcome: this run can have succeeded and another still be coming.' },
              { label: 'Succeeded', text: summary.ok.toLocaleString(), tone: summary.ok ? C.success : C.text2, hint: 'The job reported succeeding.' },
              { label: 'Said nothing', text: summary.unknown.toLocaleString(), tone: C.muted, hint: 'No outcome reported and nothing above a warning. Not the same as success — send meta.task.ok to make it definite.' },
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
          <Panel
            title="Failed tasks"
            hint={summary.failed + ' reported failing, ' + summary.errored + ' logged an error'}
            flush
            minHeight={0}
          >
            <Box component="table" sx={{ width: '100%', borderCollapse: 'collapse' }}>
              <TableHead cols={['Task', 'Service', 'Ended', 'Outcome', 'Why']} rightFrom={3} />
              <Box component="tbody">
                {failures.slice(0, 20).map((task) => (
                  <Box
                    component="tr"
                    key={task.taskId}
                    onClick={() => setOpenTaskId(task.taskId)}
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
                    <Cell right>
                      <Outcome task={task} />
                    </Cell>
                    <Cell color={C.text2}>
                      <Reason task={task} />
                    </Cell>
                  </Box>
                ))}
              </Box>
            </Box>
          </Panel>
        ) : null}

        <Panel title="Tasks" hint={rows.length + ' in this range'} flush minHeight={360}>
          <Box component="table" sx={{ width: '100%', borderCollapse: 'collapse' }}>
            <TableHead
              cols={['Task', 'Service', 'Started', 'Ended', 'Duration', 'Outcome', 'Next run', 'Lines', 'Warn', 'Err', 'Components', 'Why']}
              rightFrom={4}
            />
            <Box component="tbody">
              {rows.length === 0 ? (
                <EmptyRow cols={12}>
                  {search.trim() ? (
                    // Two different situations, and telling someone to configure their
                    // client when they have simply mistyped a filter is worse than useless.
                    <>
                      No task matches <b>{search.trim()}</b>, out of {all.length.toLocaleString()} in this
                      range. The filter wants every term to match, so fewer words find more.
                    </>
                  ) : (
                    <>
                      No line in this range carried a task id. Set one as a dimension —{' '}
                      <code>logerhub.task(job.id)</code> in Python, or{' '}
                      <code>log.task(job.id)</code> in the Node client — and every line of that job appears
                      here as one row.
                    </>
                  )}
                </EmptyRow>
              ) : (
                rows.map((task) => (
                  <Box
                    component="tr"
                    key={task.taskId}
                    // Every line of this one job, in place. Handing the explorer a filter
                    // and navigating away was the old behaviour, and it lost the task:
                    // its summary, its outcome, its next run, and the way back here.
                    onClick={() => setOpenTaskId(task.taskId)}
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
                    <Cell right color={task.reportedMs !== undefined ? C.text : C.text2}>
                      <Tooltip
                        title={
                          task.reportedMs !== undefined
                            ? "The job's own measure, from meta.task.duration_ms."
                            : 'The gap between its first and last logged line — a bound, not a measurement. Send meta.task.duration_ms for the real figure.'
                        }
                      >
                        <Box component="span" sx={{ cursor: 'help' }}>{duration(task.durationMs)}</Box>
                      </Tooltip>
                    </Cell>
                    <Cell right>
                      <Outcome task={task} />
                    </Cell>
                    <Cell right>
                      <NextRun task={task} now={now} />
                    </Cell>
                    <Cell right>{task.lines.toLocaleString()}</Cell>
                    <Cell right color={task.warnings ? C.warning : C.muted}>
                      {task.warnings || '—'}
                    </Cell>
                    <Cell right color={task.errors ? C.error : C.muted}>
                      {task.errors || '—'}
                    </Cell>
                    <Cell color={C.text2} max={200}>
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
                    {/* The widest content on the page by far — a finish line carries the
                        result and the reschedule timestamp — so it is capped tighter than
                        the default and the full text is a hover away. */}
                    <Cell
                      color={LEVEL_COLOR[task.worstLevel] ?? C.text2}
                      max={420}
                      title={task.exception === undefined ? task.lastMessage : undefined}
                    >
                      <Reason task={task} />
                    </Cell>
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
            <br />
            <b>Outcome</b> is what the job said about itself:{' '}
            <Box component="code" sx={{ fontFamily: MONO, color: C.text2 }}>
              meta.task.ok
            </Box>
            , or a{' '}
            <Box component="code" sx={{ fontFamily: MONO, color: C.text2 }}>
              status
            </Box>{' '}
            or{' '}
            <Box component="code" sx={{ fontFamily: MONO, color: C.text2 }}>
              result
            </Box>
            . Without one, a task that logged an error reads <i>errored</i> and everything else reads “said
            nothing” — deliberately not “succeeded”, because a job that never reported has only not complained.
            Most workers log their outcome at info level, where reading log levels instead would call “Finished
            with result 1” a success.
            <br />
            <b>Why</b> is the exception a line under the task carried — its type and message, from{' '}
            <Box component="code" sx={{ fontFamily: MONO, color: C.text2 }}>
              meta.error
            </Box>
            , which both clients already write for a logged exception. Where none was recorded it falls back to
            the task's last line.
            <br />
            <b>Next run</b> is when the job said it would run again —{' '}
            <Box component="code" sx={{ fontFamily: MONO, color: C.text2 }}>
              meta.task.reschedule_at
            </Box>
            , or a{' '}
            <Box component="code" sx={{ fontFamily: MONO, color: C.text2 }}>
              reschedule_s
            </Box>{' '}
            delay. It is kept apart from the outcome because they answer different
            questions: this run can have succeeded and another still be due. A time already
            past is amber rather than red — it may mean the scheduler is behind, or simply
            that the next run came back under a different task id, which this page cannot
            tell apart.
          </Box>
        </Panel>
      </Box>
    </Box>
  )
}
