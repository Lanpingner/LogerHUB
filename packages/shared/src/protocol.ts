export const LEVELS = ['debug', 'info', 'warn', 'error', 'fatal'] as const

export type Level = (typeof LEVELS)[number]

/** The structured entry kinds. A closed set: the client's union, the gateway's
 *  validation and the console's renderers are all derived from it, so none of
 *  them can drift from the others. Anything else an entry claims is dropped. */
export const KINDS = ['request', 'mcp', 'ws', 'proxy', 'ban'] as const

export type Kind = (typeof KINDS)[number]

/**
 * The `meta` section each kind's structured fields live under.
 *
 * `request` is the odd one: its section is `http`, which predates kinds and reads better on
 * the wire than `meta.request.method` would. The rest match their kind name. This table is
 * the single place that mapping is written down — the gateway's promotion table and the
 * query language's field reader both derive from it, and before it existed each of them
 * carried its own hard-coded pair of section names to forget to update.
 */
export const META_SECTION: Record<Kind, string> = {
  request: 'http',
  mcp: 'mcp',
  ws: 'ws',
  // Written by the edge agent, never by an application: a reverse proxy's access line, and
  // a fail2ban ban, unban or attempt. Their own kinds so a proxy line in front of a service
  // that also logs its requests is never counted as a second request.
  proxy: 'proxy',
  ban: 'ban',
}

/**
 * Sections that hold structured fields without being a kind of their own.
 *
 * `task` is one: a worker's lines are ordinary log lines — they declare no kind — but the
 * finish line can carry `meta.task = { ok, status, result, duration_ms }` to say how the
 * job ended. That is a fact worth promoting and filtering on, and inventing a `task` kind
 * to hold it would mean every line of a job had to claim one.
 */
export const EXTRA_META_SECTIONS: string[] = ['task']

/** Every `meta` section that holds structured fields, for code that must look in all. */
export const META_SECTIONS: string[] = [
  ...new Set([...Object.values(META_SECTION), ...EXTRA_META_SECTIONS]),
]

export const HELLO_DEFAULTS = {
  maxEntriesPerBatch: 500,
  maxBatchBytes: 1048576,
  ackWindow: 8,
} as const

export const LOKI_LIMITS = {
  maxLineBytes: 262144,
  maxMetadataEntries: 128,
  maxMetadataBytes: 65536,
} as const

export interface LogEntry {
  ts: string
  level: Level
  kind?: Kind
  msg: string
  dims?: Record<string, string>
  meta?: Record<string, unknown>
}

export interface BatchFrame {
  t: 'batch'
  id: string
  entries: LogEntry[]
  /** Entries the client dropped from its in-memory queue since the last batch it sent. */
  droppedSinceLast?: number
  /** Whole batches the client's spool pruned since the last batch it sent. A different unit
   *  from `droppedSinceLast`, so the two are reported separately and never summed. */
  prunedBatchesSinceLast?: number
}

export interface AckFrame {
  t: 'ack'
  id: string
}

export interface NackFrame {
  t: 'nack'
  id: string
  reason: string
  retryable: boolean
}

/** Levels the console sets for a service. An absent level is the host's to decide. */
export interface ServiceLevels {
  /** Entries below this are not sent. */
  send?: Level
  /** Entries below this are not printed by the process. */
  print?: Level
}

export interface HelloFrame {
  t: 'hello'
  maxEntriesPerBatch: number
  maxBatchBytes: number
  ackWindow: number
  /** The console's levels for this connection's service; `{}` when it sets none. Absent
   *  from gateways that predate central levels. */
  levels?: ServiceLevels
}

/** Sent when the console changes a service's levels, to its open connections. */
export interface ConfigFrame {
  t: 'config'
  levels: ServiceLevels
}

export type ServerFrame = HelloFrame | AckFrame | NackFrame | ConfigFrame

/** A `levels` value as received, or null when it is malformed in any way, so it is ignored
 *  whole rather than half-applied. `{}` is valid and means "the console sets nothing". */
export function parseServiceLevels(v: unknown): ServiceLevels | null {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return null
  const out: ServiceLevels = {}
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (k !== 'send' && k !== 'print') continue
    if (val === undefined || val === null) continue
    if (typeof val !== 'string' || !(LEVELS as readonly string[]).includes(val)) return null
    out[k] = val as Level
  }
  return out
}
