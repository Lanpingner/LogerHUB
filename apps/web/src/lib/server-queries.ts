import { compile, locKey, parse } from '@logguber/shared'
import { keys, settings, totals, usage } from './store'

const LOKI = (process.env.LOKI_URL ?? 'http://localhost:3100').replace(/\/$/, '')

export interface LogRow {
  id: string
  ts: number
  level: string
  application: string
  service: string
  env: string
  /** Which structured kind this entry declared, when it declared one: `request`,
   *  `mcp` or `ws`. The inspector reads it to decide what it is looking at. */
  kind?: string
  method?: string
  path?: string
  route?: string
  status?: number
  duration?: number
  company?: string
  user?: string
  apiKey?: string
  requestId?: string
  traceId?: string
  /** One unit of work that produced several lines: an import run, a nightly job, a
   *  queue message. Treated exactly as `traceId` is — shown, and clickable to select
   *  every line that shares it. A trace spans services; a task is one job's lines. */
  taskId?: string
  instance?: string
  /** The address the gateway saw the batch arrive from. Observed server-side,
   *  never sent by the client, so it is the one field a sender cannot shape. */
  sourceIp?: string
  /**
   * Who made the request, as the service reported it — `meta.http.ip` from the Express
   * middleware's `captureIp`, or `meta.ws.ip` for a socket.
   *
   * A different thing from `sourceIp`, and less trustworthy by nature: this is the end
   * user, resolved from `x-forwarded-for` honouring the service's `trustProxyHops`, which
   * means it rests on that service being configured correctly. `sourceIp` is where the
   * batch came from and cannot be forged. Present only when the service opted in, because
   * an IP is personal data.
   */
  callerIp?: string
  /** MCP tool call fields. Present only on a `kind: 'mcp'` row; `duration`
   *  above is shared with HTTP, which is why `duration:` spans both. */
  tool?: string
  mcpRole?: string
  mcpServer?: string
  callId?: string
  ok?: boolean
  /** WebSocket fields. Present only on a `kind: 'ws'` row. `duration` above is
   *  shared with HTTP and MCP, and on a `close` entry it is how long the socket
   *  was open; `path` and `role` are shared too, which is what lets one `path:`
   *  or `role:` term reach every kind. */
  wsEvent?: string
  wsRole?: string
  connectionId?: string
  direction?: string
  closeCode?: number
  closeReason?: string
  messagesIn?: number
  messagesOut?: number
  bytes?: number
  /** Edge fields — see the same names in `types.ts`. */
  ip?: string
  proxyServer?: string
  upstream?: string
  upstreamMs?: number
  host?: string
  ua?: string
  referer?: string
  jail?: string
  banAction?: string
  banRestored?: boolean
  /** The visitor's (or banned address's) location, from the gateway's lookup. `loc` is the
   *  map's rounded `"lat,lon"` key. */
  country?: string
  city?: string
  loc?: string
  msg: string
  payload: Record<string, unknown> | null
}

interface LokiStream {
  stream: Record<string, string>
  values: [string, string, Record<string, string>?][]
}

function num(v: unknown): number | undefined {
  if (v == null || v === '') return undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}

function toRow(stream: Record<string, string>, ns: string, line: string, meta: Record<string, string> = {}): LogRow {
  let payload: Record<string, unknown> | null = null
  let msg = line
  try {
    const parsed = JSON.parse(line)
    if (parsed && typeof parsed === 'object') {
      payload = parsed as Record<string, unknown>
      if (typeof payload.msg === 'string') msg = payload.msg
    }
  } catch {
    // A non-JSON line is shown raw.
  }
  const http = (payload?.http ?? {}) as Record<string, unknown>
  const mcp = (payload?.mcp ?? {}) as Record<string, unknown>
  const ws = (payload?.ws ?? {}) as Record<string, unknown>
  const proxy = (payload?.proxy ?? {}) as Record<string, unknown>
  const ban = (payload?.ban ?? {}) as Record<string, unknown>
  const geo = (payload?.geo ?? {}) as Record<string, unknown>
  const dims = (payload?.dims ?? {}) as Record<string, string>
  const pick = (key: string) => meta[key] ?? dims[key]
  return {
    id: ns + ':' + (meta.request_id ?? Math.random().toString(36).slice(2, 8)),
    ts: Number(ns) / 1e6,
    level: stream.level ?? 'info',
    // Structured metadata first, the line copy as the fallback: Loki does not
    // return metadata from every query path.
    kind: meta.kind ?? (payload?.kind as string | undefined),
    application: stream.service ?? 'unknown',
    service: meta.service ?? stream.service ?? 'unknown',
    env: stream.env ?? '',
    method: meta.method ?? (http.method as string | undefined) ?? (proxy.method as string | undefined),
    // `ws.path` last so a socket's path reads in the same column as a request's.
    path: (http.path as string | undefined) ?? meta.path ?? (ws.path as string | undefined) ?? (proxy.path as string | undefined),
    route: meta.route ?? (http.route as string | undefined),
    status: num(meta.status ?? http.status ?? proxy.status),
    duration: num(meta.duration_ms ?? http.duration_ms ?? mcp.duration_ms ?? ws.duration_ms ?? proxy.duration_ms),
    tool: meta.tool ?? (mcp.tool as string | undefined),
    mcpRole: meta.role ?? (mcp.role as string | undefined),
    mcpServer: mcp.server as string | undefined,
    callId: meta.call_id ?? (mcp.call_id as string | undefined),
    // `ok` is a string in metadata and a boolean in the line; neither may be
    // read as "succeeded" when it is simply absent.
    ok: meta.ok !== undefined ? meta.ok === 'true' : typeof mcp.ok === 'boolean' ? mcp.ok : undefined,
    wsEvent: meta.event ?? (ws.event as string | undefined),
    // `role` is promoted under both mcp and ws, so read it from this row's own section
    // rather than from metadata, which cannot say which kind wrote it.
    wsRole: ws.role as string | undefined,
    connectionId: meta.connection_id ?? (ws.connection_id as string | undefined),
    direction: meta.direction ?? (ws.direction as string | undefined),
    closeCode: num(meta.code ?? ws.code),
    closeReason: ws.reason as string | undefined,
    messagesIn: num(ws.messages_in),
    messagesOut: num(ws.messages_out),
    // The frame's size on a ws message, or the response body's on a request: both are
    // "how many bytes did this line move", which is what the column means.
    bytes: num(ws.bytes ?? (http.res as Record<string, unknown> | undefined)?.bytes ?? proxy.bytes),
    ip: meta.ip ?? ((proxy.ip ?? ban.ip) as string | undefined),
    proxyServer: meta.server ?? (proxy.server as string | undefined),
    upstream: meta.upstream ?? (proxy.upstream as string | undefined),
    upstreamMs: num(proxy.upstream_ms),
    host: proxy.host as string | undefined,
    ua: proxy.ua as string | undefined,
    referer: proxy.referer as string | undefined,
    jail: meta.jail ?? (ban.jail as string | undefined),
    banAction: meta.action ?? (ban.action as string | undefined),
    banRestored: typeof ban.restored === 'boolean' ? ban.restored : undefined,
    country: meta.country ?? (typeof geo.country === 'string' ? geo.country : undefined),
    city: meta.city ?? (typeof geo.city === 'string' ? geo.city : undefined),
    loc: meta.loc ?? (typeof geo.lat === 'number' && typeof geo.lon === 'number' ? locKey(geo.lat, geo.lon) : undefined),
    company: pick('company_id'),
    user: pick('user_id'),
    apiKey: pick('api_key_id'),
    requestId: pick('request_id') ?? (http.request_id as string | undefined),
    traceId: pick('trace_id'),
    taskId: pick('task_id'),
    instance: pick('instance'),
    // Structured metadata first; the line copy is the fallback, because Loki
    // does not return metadata from every query path.
    sourceIp: meta.source_ip ?? (payload?._source_ip as string | undefined),
    // The service's own view of its caller. Not promoted to structured metadata — it is
    // unbounded and nothing queries it — so it is read from the line body only.
    callerIp: (http.ip ?? ws.ip) as string | undefined,
    msg,
    payload,
  }
}

export interface SearchOutcome {
  rows: LogRow[]
  logql: string
  issues: { message: string }[]
  error?: string
  tookMs: number
}

/** Runs a LogQL line query and maps the values to rows, newest first.
 *
 *  Shared by `searchLogs` and `tasks` rather than written twice: the query differs, the
 *  Loki plumbing — the window, the direction, the error shapes — does not. */
async function fetchLines(
  logql: string,
  minutes: number,
  limit: number,
  window?: { startMs: number; endMs: number },
): Promise<{ rows: LogRow[]; error?: string }> {
  // An explicit window beats the named range. Loki reads every chunk the selector covers
  // inside it, so the range is not a display preference — it is most of the cost.
  const end = (window ? window.endMs : Date.now()) * 1e6
  const start = (window ? window.startMs : Date.now() - minutes * 60_000) * 1e6
  const url =
    LOKI + '/loki/api/v1/query_range?query=' + encodeURIComponent(logql) +
    '&start=' + start + '&end=' + end +
    '&limit=' + limit + '&direction=backward'

  try {
    const res = await fetch(url, { cache: 'no-store' })
    if (!res.ok) {
      const text = (await res.text().catch(() => '')).slice(0, 240)
      return { rows: [], error: 'Loki returned ' + res.status + '. ' + text }
    }
    const body = (await res.json()) as { data?: { result?: LokiStream[] } }
    const rows: LogRow[] = []
    for (const s of body.data?.result ?? []) {
      for (const [ns, line, meta] of s.values) rows.push(toRow(s.stream, ns, line, meta))
    }
    rows.sort((a, b) => b.ts - a.ts)
    return { rows }
  } catch (e) {
    return { rows: [], error: 'Could not reach Loki at ' + LOKI + '. ' + (e as Error).message }
  }
}

export async function searchLogs(opts: {
  q: string
  minutes: number
  limit?: number
  service?: string
  env?: string
  level?: string
  /** Exact bounds, overriding `minutes`. See `fetchLines`. */
  startMs?: number
  endMs?: number
}): Promise<SearchOutcome> {
  const started = Date.now()
  const { query, issues } = parse(opts.q)
  const { logql } = compile(query, { service: opts.service, env: opts.env, level: opts.level })
  if (issues.length) {
    return { rows: [], logql, issues, error: issues[0].message, tookMs: Date.now() - started }
  }
  const window =
    opts.startMs !== undefined && opts.endMs !== undefined
      ? { startMs: opts.startMs, endMs: opts.endMs }
      : undefined
  const { rows, error } = await fetchLines(logql, opts.minutes, opts.limit ?? 500, window)
  return { rows, logql, issues: [], error, tookMs: Date.now() - started }
}

/* ---------------------------------------------------------------------------
 * Tasks: the lines of one unit of work, reassembled.
 *
 * A worker that pulls jobs from a queue writes many lines per job, from several
 * components that have no idea a job exists. `task_id` is what ties them together, and
 * this is the view that reads them back: one row per job, with when it started, when it
 * ended, and what went wrong.
 * ------------------------------------------------------------------------ */

export interface TaskRow {
  taskId: string
  /** Services that logged under this task. More than one means the work crossed a
   *  process boundary, which is worth seeing rather than flattening. */
  services: string[]
  env: string
  /** The first and last line *logged* under this id — not necessarily when the job
   *  started and stopped, which only the job knows. For a worker that logs a start and
   *  a finish they are the same thing; for one that does not, these are bounds. */
  startedAt: number
  endedAt: number
  /** endedAt - startedAt. Zero for a task that logged exactly one line. */
  durationMs: number
  lines: number
  errors: number
  warnings: number
  /** Distinct `meta.logger` values: which components took part. Empty when the service
   *  does not send one, which the page says rather than showing a silent zero. */
  components: string[]
  /** The worst level any line reached, for one-glance triage. */
  worstLevel: string
  /**
   * How the job ended.
   *
   * `failed` and `ok` mean a line *said so* — `meta.task.ok`, or `status`/`result`. Only
   * the job knows whether it succeeded, and most workers report it at info level, so
   * reading levels instead would call a job that logged "Finished with result 1" a
   * success. That exact substitution was already made and fixed once in this project, for
   * HTTP: the old success rate used log level and counted a 500 logged at info as a win.
   *
   * `errored` is the fallback: nothing was declared, but a line was logged at error or
   * fatal. `unknown` means neither — and stays `unknown` rather than becoming `ok`,
   * because a job that never reported has not succeeded, it has only not complained.
   */
  outcome: 'ok' | 'failed' | 'errored' | 'unknown'
  /** Whatever the job called its result — `0`, `1`, `"skipped"`. Shown verbatim. */
  result?: string
  /** The job's own measure of how long it took, when it reported one. Preferred over the
   *  gap between its first and last line, which is only a bound on it. */
  reportedMs?: number
  /**
   * The exception a line under this task carried, if one did — the newest, since a job
   * that throws twice has usually failed for the second reason.
   *
   * Why it is worth a field of its own: a row that says "failed" sends you to the lines
   * to find out why, and the answer is almost always an exception type and message that
   * would have fitted in the row. Both clients already record it the same way
   * (`meta.error`), so this is reading what is there rather than asking for anything new.
   */
  exception?: { type?: string; message?: string }
  /** Lines under this task that carried an exception. More than one is itself a signal. */
  exceptions: number
  /**
   * When this job is due to run again, from `meta.task.reschedule_at`.
   *
   * A polling worker's job is often not finished-and-done but finished-and-queued-again,
   * and the outcome column cannot express that: *this* run succeeded, and another is
   * coming. Kept separate from the outcome for exactly that reason — they answer
   * different questions, and folding a reschedule into "ok" loses the only part an
   * operator asks about when a queue stops draining.
   */
  rescheduledAt?: number
  /** The delay the job itself reported, in seconds, when it reported one rather than a
   *  timestamp. Shown as given — a worker's `timeout 0` means something to its author. */
  rescheduleSeconds?: number
  /** The newest line's message: for a finished job, usually its outcome. */
  lastMessage: string
  company?: string
  instance?: string
}

/** An epoch-millisecond value from whatever a worker wrote: ISO 8601, epoch ms, or
 *  epoch seconds.
 *
 *  Seconds and milliseconds are told apart by magnitude, which is a heuristic and is
 *  therefore bounded: anything below the year-2001 threshold in milliseconds is read as
 *  seconds. The alternative — demanding one unit — would have the field silently ignored
 *  by every worker that picked the other. */
function parseWhen(value: unknown): number | undefined {
  if (typeof value === 'string' && value !== '') {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  return value < 1e12 ? value * 1000 : value
}

/** Every line carrying a task id. `task_id != ""` and not `task:*`, which compiles to a
 *  regex that matches the empty string and therefore selects every line in the range. */
const WITH_TASK = '{service=~".+"} | task_id != ""'

const LEVEL_ORDER = ['debug', 'info', 'warn', 'error', 'fatal']

export async function tasks(
  minutes: number,
  limit = 5000,
): Promise<{ rows: TaskRow[]; lines: number; tookMs: number; error?: string }> {
  const started = Date.now()
  const { rows: lines, error } = await fetchLines(WITH_TASK, minutes, limit)

  const byTask = new Map<string, TaskRow & { componentSet: Set<string>; serviceSet: Set<string> }>()
  for (const row of lines) {
    const id = row.taskId
    if (!id) continue
    let task = byTask.get(id)
    if (task === undefined) {
      task = {
        taskId: id,
        services: [],
        env: row.env,
        startedAt: row.ts,
        endedAt: row.ts,
        durationMs: 0,
        lines: 0,
        errors: 0,
        warnings: 0,
        components: [],
        worstLevel: 'debug',
        outcome: 'unknown',
        exceptions: 0,
        // Rows arrive newest first, so the first one seen is the last one logged.
        lastMessage: row.msg,
        company: row.company,
        instance: row.instance,
        componentSet: new Set<string>(),
        serviceSet: new Set<string>(),
      }
      byTask.set(id, task)
    }
    task.lines += 1
    task.startedAt = Math.min(task.startedAt, row.ts)
    task.endedAt = Math.max(task.endedAt, row.ts)
    if (row.level === 'error' || row.level === 'fatal') task.errors += 1
    // A declared outcome, from whichever line carried one. Rows arrive newest first, so
    // the first declaration seen is the last one made — which is the one that counts when
    // a job reports twice.
    // Whatever the clients record an exception as. The Python handler and `log.exception`
    // write `meta.error = {type, message, stack}`; the middleware has used `err` and
    // `exception` historically, and the ws instrumentation writes a bare string.
    const thrown = (row.payload?.error ?? row.payload?.err ?? row.payload?.exception) as unknown
    if (thrown !== undefined && thrown !== null) {
      task.exceptions += 1
      if (task.exception === undefined) {
        if (typeof thrown === 'string') {
          // A stack as one string: its first line is the type and message.
          const first = thrown.split('\n', 1)[0] ?? thrown
          task.exception = { message: first.slice(0, 300) }
        } else if (typeof thrown === 'object') {
          const o = thrown as Record<string, unknown>
          const type = o.type ?? o.name
          const message = o.message
          task.exception = {
            type: typeof type === 'string' ? type : undefined,
            message: typeof message === 'string' ? message.slice(0, 300) : undefined,
          }
        }
      }
    }

    const declared = (row.payload?.task ?? undefined) as Record<string, unknown> | undefined
    if (declared !== undefined && task.outcome === 'unknown') {
      const ok = declared.ok
      const status = typeof declared.status === 'string' ? declared.status.toLowerCase() : undefined
      if (typeof ok === 'boolean') task.outcome = ok ? 'ok' : 'failed'
      else if (status === 'ok' || status === 'success' || status === 'succeeded') task.outcome = 'ok'
      else if (status !== undefined) task.outcome = 'failed'
      if (declared.result !== undefined && declared.result !== null && task.result === undefined) {
        task.result = String(declared.result)
      }
      const reported = Number(declared.duration_ms)
      if (Number.isFinite(reported) && reported >= 0 && task.reportedMs === undefined) {
        task.reportedMs = reported
      }
      // A timestamp or a delay, whichever the worker speaks. Both are accepted because
      // both appear in real logs: a scheduler that computes the next run writes the
      // first, one that only knows "in 300 seconds" writes the second.
      const at = parseWhen(declared.reschedule_at)
      if (at !== undefined && task.rescheduledAt === undefined) task.rescheduledAt = at
      const delay = Number(declared.reschedule_s ?? declared.reschedule_seconds)
      if (Number.isFinite(delay) && delay >= 0 && task.rescheduleSeconds === undefined) {
        task.rescheduleSeconds = delay
        // A delay with no timestamp is still a time, measured from the line that said so.
        if (task.rescheduledAt === undefined) task.rescheduledAt = row.ts + delay * 1000
      }
    }
    if (row.level === 'warn') task.warnings += 1
    if (LEVEL_ORDER.indexOf(row.level) > LEVEL_ORDER.indexOf(task.worstLevel)) task.worstLevel = row.level
    if (row.service) task.serviceSet.add(row.service)
    // Which part of the job wrote this line, however the service chose to say it. A
    // `component` dimension is the most deliberate spelling and wins; `meta.logger` is
    // what the Python handler records from the logger's name without being asked.
    //
    // Reading only `meta.logger` was wrong in exactly the way that matters: a worker
    // sending `dims={"component": "RentalsUnitedProcessor"}` — which also makes it
    // queryable and puts it on the terminal line — had this column read "not reported"
    // while the information was right there in the row.
    const dims = (row.payload?.dims ?? {}) as Record<string, unknown>
    const component =
      dims.component ??
      dims.logger ??
      (row.payload?.meta as Record<string, unknown> | undefined)?.logger ??
      row.payload?.logger
    if (typeof component === 'string' && component) task.componentSet.add(component)
    task.company ??= row.company
    task.instance ??= row.instance
  }

  const rows: TaskRow[] = [...byTask.values()]
    .map(({ componentSet, serviceSet, ...task }) => ({
      ...task,
      // The job's own measure wins. The gap between its first and last line is only a
      // bound on the truth: lines outside the window, and work done before the first
      // line, are both invisible to it.
      durationMs: task.reportedMs ?? task.endedAt - task.startedAt,
      // Nothing declared, but something was logged loudly, or something threw. Named apart
      // from `failed` so the page can say which question it answered — a job can log an
      // exception, catch it, retry and finish fine, so this is not a declaration.
      outcome:
        task.outcome === 'unknown' && (task.errors > 0 || task.exceptions > 0)
          ? ('errored' as const)
          : task.outcome,
      components: [...componentSet].sort(),
      services: [...serviceSet].sort(),
    }))
    // Newest first: a worker loop's most recent jobs are the ones being asked about.
    .sort((a, b) => b.endedAt - a.endedAt)

  return { rows, lines: lines.length, tookMs: Date.now() - started, error }
}

export interface Bucket {
  t: number
  total: number
  errors: number
}

/** Volume histogram from the usage counters rather than from Loki: these are
 *  pre-aggregated at ingest, so the histogram stays instant over long ranges. */
export function volume(minutes: number, service?: string): Bucket[] {
  const hours = Math.max(1, Math.ceil(minutes / 60))
  const rows = usage({ depth: 1, sinceHours: hours, prefix: service ? { service } : undefined })
  const perDay = hours > 24 * 8
  // Counters are stored on hour boundaries, so the buckets must align to the
  // same boundaries or nothing ever matches and the chart renders empty.
  const slot = (h: number) => (perDay ? Math.floor(h / 86400) * 86400 : Math.floor(h / 3600) * 3600)
  const acc = new Map<number, Bucket>()
  const now = Math.floor(Date.now() / 1000)
  const step = perDay ? 86400 : 3600
  for (let t = slot(now - hours * 3600); t <= now; t += step) {
    acc.set(slot(t), { t: slot(t) * 1000, total: 0, errors: 0 })
  }
  for (const r of rows) {
    const b = acc.get(slot(r.hour))
    if (!b) continue
    b.total += r.requests || r.lines
    b.errors += r.errors
  }
  return [...acc.values()].sort((a, b) => a.t - b.t)
}

/** For short ranges the hourly counters give one or two columns, which is
 *  useless as a shape. Under six hours, bucket the sampled lines by minute. */
export function bucketsFromRows(rows: LogRow[], minutes: number): Bucket[] {
  const stepMs = minutes <= 15 ? 30_000 : minutes <= 60 ? 60_000 : 300_000
  const now = Date.now()
  const acc = new Map<number, Bucket>()
  const from = Math.floor((now - minutes * 60_000) / stepMs) * stepMs
  for (let t = from; t <= now; t += stepMs) acc.set(t, { t, total: 0, errors: 0 })
  for (const r of rows) {
    const k = Math.floor(r.ts / stepMs) * stepMs
    const b = acc.get(k)
    if (!b) continue
    b.total++
    if (r.level === 'error' || r.level === 'fatal' || (r.status ?? 0) >= 500) b.errors++
  }
  return [...acc.values()].sort((a, b) => a.t - b.t)
}

export interface TreeService {
  name: string
  requests: number
  errors: number
  lastSeen: number | null
  health: 'ok' | 'warn' | 'bad' | 'idle'
}

export interface TreeApp {
  name: string
  services: TreeService[]
  requests: number
  errors: number
  health: 'ok' | 'warn' | 'bad' | 'idle'
}

export interface TreeEnv {
  name: string
  applications: TreeApp[]
}

function healthOf(requests: number, errors: number, lastSeen: number | null): TreeService['health'] {
  if (!requests && !lastSeen) return 'idle'
  const rate = requests ? errors / requests : 0
  if (rate >= 0.05) return 'bad'
  if (rate >= 0.01) return 'warn'
  return 'ok'
}

/** The application tree is derived from what has actually been received, plus
 *  the keys that exist — so a service that has never sent still appears. */
export function tree(minutes: number): TreeEnv[] {
  const hours = Math.max(1, Math.ceil(minutes / 60))
  const rows = totals({ depth: 1, sinceHours: hours, labelKey: 'service' })
  const lastUsed = new Map<string, number | null>()
  const envsByService = new Map<string, Set<string>>()

  for (const k of keys()) {
    for (const s of k.service_scope) {
      lastUsed.set(s, Math.max(lastUsed.get(s) ?? 0, k.last_used_at ?? 0) || null)
      const set = envsByService.get(s) ?? new Set<string>()
      for (const e of k.env_scope ?? ['production']) set.add(e)
      envsByService.set(s, set)
    }
  }
  for (const r of rows) if (!envsByService.has(r.label)) envsByService.set(r.label, new Set(['production']))

  const byEnv = new Map<string, TreeApp[]>()
  for (const [service, envs] of envsByService) {
    const stat = rows.find((r) => r.label === service)
    const requests = stat?.requests || stat?.lines || 0
    const errors = stat?.errors ?? 0
    const seen = lastUsed.get(service) ?? null
    const svc: TreeService = { name: service, requests, errors, lastSeen: seen, health: healthOf(requests, errors, seen) }
    for (const env of envs) {
      const list = byEnv.get(env) ?? []
      list.push({ name: service, services: [svc], requests, errors, health: svc.health })
      byEnv.set(env, list)
    }
  }

  return [...byEnv.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([name, applications]) => ({ name, applications: applications.sort((a, b) => b.requests - a.requests) }))
}

export interface Overview {
  requests: number
  perSecond: number
  /** Null when no request in the range carried a numeric status, which is the
   *  case for every hour recorded before the status columns existed. A rate of
   *  100% would be a claim the data cannot support. */
  successRate: number | null
  clientErrorRate: number | null
  serverErrorRate: number | null
  /** Requests the rates above are computed from. Smaller than `requests` while
   *  the range still contains hours from before the columns were added. */
  classified: number
  lines: number
  errors: number
  bytes: number
  applications: number
  /** WebSocket connections opened in the range, counted at ingest rather than
   *  sampled: a socket that opened and is still open is counted, which a sample
   *  of recent lines cannot do. */
  wsConnections: number
  buckets: Bucket[]
  byApplication: { name: string; requests: number; errors: number }[]
  topClients: { name: string; requests: number; errors: number }[]
}

export function overview(minutes: number): Overview {
  const hours = Math.max(1, Math.ceil(minutes / 60))
  const byApp = totals({ depth: 1, sinceHours: hours, labelKey: 'service' })
  const cfg = settings()
  const clientLevel = cfg.levels[1]?.key
  // Depth 2 holds one row per (service, client), so a client that calls several
  // services appears several times. Sum across services before ranking.
  const clientRows = clientLevel ? totals({ depth: 2, sinceHours: hours, labelKey: clientLevel }) : []
  const clientAcc = new Map<string, { requests: number; lines: number; errors: number }>()
  for (const r of clientRows) {
    const acc = clientAcc.get(r.label) ?? { requests: 0, lines: 0, errors: 0 }
    acc.requests += r.requests
    acc.lines += r.lines
    acc.errors += r.errors
    clientAcc.set(r.label, acc)
  }
  const clients = [...clientAcc.entries()]
    .map(([label, v]) => ({ label, ...v }))
    .sort((a, b) => b.requests - a.requests || b.lines - a.lines)

  const requests = byApp.reduce((a, r) => a + r.requests, 0)
  const lines = byApp.reduce((a, r) => a + r.lines, 0)
  const errors = byApp.reduce((a, r) => a + r.errors, 0)
  const bytes = byApp.reduce((a, r) => a + r.bytes, 0)
  const buckets = volume(minutes)

  // Counted from HTTP status, not from log level. The old proxy — error-level
  // lines over all lines — called a 500 logged at info a success, and could not
  // distinguish a client's bad request from the server failing.
  const classified = byApp.reduce((a, r) => a + r.classified, 0)
  const clientErrors = byApp.reduce((a, r) => a + r.clientErrors, 0)
  const serverErrors = byApp.reduce((a, r) => a + r.serverErrors, 0)

  return {
    requests,
    perSecond: requests / Math.max(1, minutes * 60),
    successRate: classified ? (classified - clientErrors - serverErrors) / classified : null,
    clientErrorRate: classified ? clientErrors / classified : null,
    serverErrorRate: classified ? serverErrors / classified : null,
    classified,
    lines,
    errors,
    bytes,
    applications: byApp.length,
    wsConnections: byApp.reduce((a, r) => a + r.wsConnections, 0),
    buckets,
    byApplication: byApp.map((r) => ({ name: r.label, requests: r.requests || r.lines, errors: r.errors })),
    topClients: clients.slice(0, 12).map((r) => ({ name: r.label, requests: r.requests || r.lines, errors: r.errors })),
  }
}

/* ---------------------------------------------------------------------------
 * Environment comparison.
 *
 * Every other aggregate panel in this console is computed from a capped sample
 * of log lines, which makes it a statement about the newest N lines rather than
 * about the range. These numbers are different: `count_over_time` is evaluated
 * by Loki across the whole range, so they are exact. The cost is one query per
 * figure instead of one shared sample, which is affordable here because the
 * result is a handful of numbers rather than a list of rows.
 *
 * `env` is an indexed Loki label, so this needs nothing recorded that is not
 * already there — unlike the usage rollup, whose dimensions do not include it.
 * ------------------------------------------------------------------------- */

interface LokiVector {
  metric: Record<string, string>
  value: [number, string]
}

/** LogQL duration for a window given in minutes. Loki accepts h/m suffixes; a
 *  fractional hour would be rejected, so minutes are kept below the hour. */
function logqlWindow(minutes: number): string {
  if (minutes % 60 === 0) return minutes / 60 + 'h'
  return Math.max(1, Math.round(minutes)) + 'm'
}

/** One instant metric query. Returns [] on any failure: an environments table
 *  missing a column is better than a page that will not render. */
async function instantMetric(query: string, minutes: number): Promise<LokiVector[]> {
  const url =
    LOKI + '/loki/api/v1/query?query=' + encodeURIComponent(query) +
    '&time=' + Date.now() * 1e6
  try {
    const res = await fetch(url, { cache: 'no-store' })
    if (!res.ok) return []
    const body = (await res.json()) as { data?: { result?: LokiVector[] } }
    return body.data?.result ?? []
  } catch {
    return []
  }
}

export interface EnvRow {
  env: string
  lines: number
  errors: number
  services: { service: string; lines: number }[]
}

export interface EnvOverview {
  rows: EnvRow[]
  /** Environments the gateway knows a key is scoped to but which have sent
   *  nothing in this range. Listed so a silent environment is visible as
   *  silent rather than simply absent. */
  silent: string[]
  tookMs: number
}

export async function environments(minutes: number): Promise<EnvOverview> {
  const started = Date.now()
  const window = logqlWindow(minutes)
  const all = '{service=~".+"}'

  const [totals, errors, perService, known] = await Promise.all([
    instantMetric('sum by (env) (count_over_time(' + all + '[' + window + ']))', minutes),
    instantMetric(
      'sum by (env) (count_over_time({service=~".+", level=~"error|fatal"}[' + window + ']))',
      minutes,
    ),
    instantMetric('sum by (env, service) (count_over_time(' + all + '[' + window + ']))', minutes),
    labelValues('env'),
  ])

  const n = (v: LokiVector | undefined) => (v ? Number(v.value[1]) || 0 : 0)
  const errorByEnv = new Map(errors.map((r) => [r.metric.env, n(r)]))
  const servicesByEnv = new Map<string, { service: string; lines: number }[]>()
  for (const r of perService) {
    const list = servicesByEnv.get(r.metric.env) ?? []
    list.push({ service: r.metric.service, lines: n(r) })
    servicesByEnv.set(r.metric.env, list)
  }

  const rows: EnvRow[] = totals
    .map((r) => ({
      env: r.metric.env || 'unknown',
      lines: n(r),
      errors: errorByEnv.get(r.metric.env) ?? 0,
      services: (servicesByEnv.get(r.metric.env) ?? []).sort((a, b) => b.lines - a.lines),
    }))
    .sort((a, b) => b.lines - a.lines)

  const seen = new Set(rows.map((r) => r.env))
  return { rows, silent: known.filter((e) => !seen.has(e)).sort(), tookMs: Date.now() - started }
}

/** Distinct values Loki holds for a label. Used to tell "no traffic" apart from
 *  "no such environment". */
async function labelValues(label: string): Promise<string[]> {
  try {
    const res = await fetch(LOKI + '/loki/api/v1/label/' + encodeURIComponent(label) + '/values', {
      cache: 'no-store',
    })
    if (!res.ok) return []
    const body = (await res.json()) as { data?: string[] }
    return body.data ?? []
  } catch {
    return []
  }
}

/* ---------------------------------------------------------------------------
 * Instances and services.
 *
 * `service` and `env` are indexed Loki labels, so grouping by them is free.
 * `instance` is not: the client sends it as a dimension, which lives in the
 * line body. LogQL's json parser can lift it out — `| json
 * instance="dims.instance"` — which costs a parse per line but is evaluated
 * across the whole range, so a quiet instance still appears. A sampled count
 * could not do that, and "which replica went quiet?" is the question the page
 * exists to answer.
 * ------------------------------------------------------------------------- */

const ALL_STREAMS = '{service=~".+"}'
const WITH_INSTANCE = ALL_STREAMS + ' | json instance="dims.instance"'
const ERRORS_WITH_INSTANCE = '{service=~".+", level=~"error|fatal"} | json instance="dims.instance"'

interface LokiMatrix {
  metric: Record<string, string>
  values: [number, string][]
}

/** A metric query over the range, bucketed. Used where the shape of time
 *  matters rather than one total — here, to find the last bucket an instance
 *  reported in, which is the only way LogQL will give up a last-seen: there is
 *  no unwrap for an entry's own timestamp. */
async function rangeMetric(query: string, minutes: number, stepSeconds: number): Promise<LokiMatrix[]> {
  const end = Date.now()
  const start = end - minutes * 60_000
  const url =
    LOKI + '/loki/api/v1/query_range?query=' + encodeURIComponent(query) +
    '&start=' + start * 1e6 + '&end=' + end * 1e6 + '&step=' + stepSeconds
  try {
    const res = await fetch(url, { cache: 'no-store' })
    if (!res.ok) return []
    const body = (await res.json()) as { data?: { result?: LokiMatrix[] } }
    return body.data?.result ?? []
  } catch {
    return []
  }
}

export interface InstanceRow {
  instance: string
  service: string
  env: string
  lines: number
  errors: number
  /** Milliseconds since the last bucket this instance reported in, or null when
   *  it could not be determined. The point of the page: a number that keeps
   *  climbing is a replica that stopped reporting. Resolution is the bucket
   *  width, so it is a "quiet for about this long", not a precise last-seen. */
  quietForMs: number | null
  /** The bucket width the figure above is accurate to, in milliseconds. */
  resolutionMs: number
}

export interface InstanceOverview {
  rows: InstanceRow[]
  tookMs: number
}

export async function instances(minutes: number): Promise<InstanceOverview> {
  const started = Date.now()
  const window = logqlWindow(minutes)

  // About two dozen buckets across the range, never finer than a minute. This
  // is the resolution of "quiet for", so it is reported alongside the figure.
  const step = Math.max(60, Math.round((minutes * 60) / 24))

  const [totals, errors, overTime] = await Promise.all([
    instantMetric('sum by (instance, service, env) (count_over_time(' + WITH_INSTANCE + '[' + window + ']))', minutes),
    instantMetric('sum by (instance) (count_over_time(' + ERRORS_WITH_INSTANCE + '[' + window + ']))', minutes),
    rangeMetric(
      'sum by (instance) (count_over_time(' + WITH_INSTANCE + '[' + step + 's]))',
      minutes,
      step,
    ),
  ])

  /** The timestamp of the newest bucket this instance actually reported in. */
  const lastBucket = new Map<string, number>()
  for (const series of overTime) {
    let last = 0
    for (const [t, v] of series.values) if (Number(v) > 0) last = Math.max(last, Number(t))
    if (last > 0) lastBucket.set(series.metric.instance, last)
  }

  const n = (v: { value: [number, string] } | undefined) => (v ? Number(v.value[1]) || 0 : 0)
  const errorByInstance = new Map(errors.map((r) => [r.metric.instance, n(r)]))
  const now = Date.now()

  const rows: InstanceRow[] = totals
    // An entry whose dims carry no instance parses to an empty label. Those are
    // lines from a client with `instance: false`, and grouping them under one
    // blank row would invent a replica that does not exist.
    .filter((r) => (r.metric.instance ?? '') !== '')
    .map((r) => {
      const seenSeconds = lastBucket.get(r.metric.instance) ?? 0
      return {
        instance: r.metric.instance,
        service: r.metric.service ?? 'unknown',
        env: r.metric.env ?? 'unknown',
        lines: n(r),
        errors: errorByInstance.get(r.metric.instance) ?? 0,
        quietForMs: seenSeconds > 0 ? Math.max(0, now - seenSeconds * 1000) : null,
        resolutionMs: step * 1000,
      }
    })
    .sort((a, b) => b.lines - a.lines)

  return { rows, tookMs: Date.now() - started }
}

export interface ServiceRow {
  service: string
  env: string
  lines: number
  errors: number
  instances: number
}

export async function services(minutes: number): Promise<{ rows: ServiceRow[]; tookMs: number }> {
  const started = Date.now()
  const window = logqlWindow(minutes)

  const [totals, errors, withInstance] = await Promise.all([
    instantMetric('sum by (service, env) (count_over_time(' + ALL_STREAMS + '[' + window + ']))', minutes),
    instantMetric(
      'sum by (service, env) (count_over_time({service=~".+", level=~"error|fatal"}[' + window + ']))',
      minutes,
    ),
    instantMetric(
      'sum by (service, env, instance) (count_over_time(' + WITH_INSTANCE + '[' + window + ']))',
      minutes,
    ),
  ])

  const n = (v: { value: [number, string] } | undefined) => (v ? Number(v.value[1]) || 0 : 0)
  const key = (service: string, env: string) => service + '\u0000' + env
  const errorBy = new Map(errors.map((r) => [key(r.metric.service, r.metric.env), n(r)]))
  const instanceCount = new Map<string, Set<string>>()
  for (const r of withInstance) {
    if ((r.metric.instance ?? '') === '') continue
    const k = key(r.metric.service, r.metric.env)
    const set = instanceCount.get(k) ?? new Set<string>()
    set.add(r.metric.instance)
    instanceCount.set(k, set)
  }

  const rows: ServiceRow[] = totals
    .map((r) => ({
      service: r.metric.service ?? 'unknown',
      env: r.metric.env ?? 'unknown',
      lines: n(r),
      errors: errorBy.get(key(r.metric.service, r.metric.env)) ?? 0,
      instances: instanceCount.get(key(r.metric.service, r.metric.env))?.size ?? 0,
    }))
    .sort((a, b) => b.lines - a.lines)

  return { rows, tookMs: Date.now() - started }
}
