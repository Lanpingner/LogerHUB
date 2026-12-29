import type { LogEntry } from '@logguber/shared'
import { LOKI_LIMITS, locKey } from '@logguber/shared'

/**
 * A refused push, carrying whether retrying it could ever work.
 *
 * This distinction is not cosmetic. Loki refuses a batch outright for reasons
 * that will never change on their own: an entry older than
 * reject_old_samples_max_age, or — the one that actually bites — an entry older
 * than what the same stream has already accepted, which happens whenever one
 * replica's spool replays a backlog while another replica keeps that stream's
 * head current. Retrying those forever means the client never drains its spool
 * and every later entry queues behind entries that cannot land.
 */
export class LokiPushError extends Error {
  readonly status: number
  /** 429 and 5xx are worth retrying. Any other 4xx is a verdict, not a hiccup. */
  readonly retryable: boolean
  constructor(status: number, detail: string) {
    super('loki push ' + status + ': ' + detail)
    this.name = 'LokiPushError'
    this.status = status
    this.retryable = status === 429 || status >= 500
  }
}

export interface LokiPushOptions {
  url: string
  /** Fields promoted from an entry's dims/meta into structured metadata. */
  metadataKeys: string[]
  /** The address the batch arrived from, as the gateway resolved it. Stamped on
   *  every entry: the sender cannot set it, and it is the only record of where a
   *  line actually came from once the connection is gone. */
  sourceIp?: string
  /** Where that address is, as the map's `"lat,lon"` key: how the Edge map places a proxy.
   *  Gateway-stamped like `sourceIp`, so equally unforgeable. */
  sourceLoc?: string
}

/** Per entry kind, the `meta.<section>` fields promoted into Loki's structured
 *  metadata. Promotion is what makes a field server-side filterable, so this
 *  table is the other half of `FIELDS` in the query language: `tool:` works
 *  because `tool` is here. The sections are the ones `META_SECTION` names, and a
 *  test asserts every kind has an entry — a kind promoted nowhere is a kind whose
 *  fields are findable in the live view and nowhere else. */
export { ALWAYS_PROMOTED_DIMS }

export const METADATA_FROM_META = {
  // `path` was missing here until the ws work added the coverage test below, which means
  // `path:/orders` compiled to a metadata filter on a field no request line carried and
  // therefore matched nothing at all in the explorer. High cardinality is fine in
  // structured metadata — unlike a stream label, it creates no streams — so the only cost
  // is bytes per line. `route` stays the one to group by.
  http: ['method', 'route', 'path', 'status', 'duration_ms', 'request_id'],
  mcp: ['tool', 'role', 'call_id', 'duration_ms', 'ok'],
  // `path`, `role` and `duration_ms` repeat names used above, deliberately and for the
  // same reason: one `path:`, `role:` or `duration:` term should reach a request, a tool
  // call and a socket rather than three near-identical field names doing it separately.
  // `payload` and `reason` are absent — free text, unbounded, and no use as a filter.
  ws: ['event', 'role', 'connection_id', 'path', 'direction', 'code', 'duration_ms'],
  // `task` is a section without a kind: a worker's lines are ordinary log lines, and only
  // its finish line declares how the job ended. Promoted so `ok:false` finds the jobs that
  // *reported* failing — which is a different and better question than `level:error`,
  // which finds the ones that happened to be logged loudly. A worker that logs its outcome
  // at info level, as most do, is invisible to the second and obvious to the first.
  task: ['ok', 'status', 'result', 'duration_ms'],
  // From the edge agent. `method`, `path`, `status` and `duration_ms` repeat the request
  // names so `status:>=500` and `duration:>1000` reach proxy lines with no new terms. `ua`,
  // `referer` and `query` stay in the line: free text, unbounded, no use as a filter.
  proxy: ['server', 'method', 'path', 'status', 'duration_ms', 'upstream', 'ip', 'host'],
  ban: ['action', 'jail', 'ip'],
  // Written by the gateway, never by a sender (`enrichGeo` drops theirs). `loc` is not a
  // field of the section: it is computed from `lat`/`lon` below, rounded, as the map's
  // grouping key. `lat`/`lon` themselves stay in the line.
  geo: ['country', 'city'],
} as const

/**
 * Dimensions promoted for every entry, whatever the operator configured.
 *
 * `metadataKeys` comes from the settings' dimension *levels* — the billing hierarchy, so
 * `company_id` and `user_id` by default. These five are not that: they identify a line
 * rather than attribute it, and the query language offers a term for each.
 *
 * Which is why they are here now. Promotion is what makes a term filter server-side, and
 * a meta term compiles to a LogQL label filter that the explorer sends with no parser
 * stage — so an unpromoted field does not filter slowly, it matches *nothing*. Until this
 * list existed, `trace:`, `task:`, `instance:` and `key:` all silently returned empty on
 * stored data while looking like perfectly good queries. The Instances page works only
 * because it writes its own `| json instance="dims.instance"` by hand.
 */
const ALWAYS_PROMOTED_DIMS = ['trace_id', 'task_id', 'request_id', 'instance', 'api_key_id'] as const

const GEO_KEYS = ['country', 'city', 'loc'] as const

function structuredMetadata(e: LogEntry, extra: string[], sourceIp?: string, sourceLoc?: string): Record<string, string> {
  const out: Record<string, string> = {}
  // First, so it survives the metadata ceilings below: a sender can push the
  // count over the limit with its own dims, and the gateway's own observation is
  // the one entry that must not be the casualty.
  if (sourceIp) out.source_ip = sourceIp
  if (sourceLoc) out.source_loc = sourceLoc
  for (const k of [...extra, ...ALWAYS_PROMOTED_DIMS]) {
    const v = e.dims?.[k]
    if (typeof v === 'string' && v) out[k] = v
  }
  if (e.kind) out.kind = e.kind
  // Location is the gateway's own lookup and nothing else: a dimension an operator
  // happened to name `country` would otherwise let a sender place its lines anywhere.
  for (const k of GEO_KEYS) delete out[k]
  for (const [section, keys] of Object.entries(METADATA_FROM_META)) {
    const from = (e.meta as Record<string, unknown> | undefined)?.[section]
    if (from === null || typeof from !== 'object') continue
    for (const k of keys) {
      const v = (from as Record<string, unknown>)[k]
      if (v != null && typeof v !== 'object') out[k] = String(v)
    }
  }
  const geo = (e.meta as Record<string, unknown> | undefined)?.geo as { lat?: unknown; lon?: unknown } | undefined
  if (geo && typeof geo.lat === 'number' && typeof geo.lon === 'number') out.loc = locKey(geo.lat, geo.lon)
  // Respect Loki's ceilings rather than letting the distributor reject the batch.
  const keys = Object.keys(out)
  if (keys.length > LOKI_LIMITS.maxMetadataEntries) {
    for (const k of keys.slice(LOKI_LIMITS.maxMetadataEntries)) delete out[k]
  }
  let bytes = 0
  for (const [k, v] of Object.entries(out)) {
    bytes += Buffer.byteLength(k) + Buffer.byteLength(v)
    if (bytes > LOKI_LIMITS.maxMetadataBytes) delete out[k]
  }
  return out
}

function line(e: LogEntry, sourceIp?: string, sourceLoc?: string): string {
  const body: Record<string, unknown> = {}
  // The sender's payload is spread FIRST, then the validated fields are written
  // over it. The other order let a sender's `meta.msg` or `meta.dims` replace the
  // real ones, so the line a human reads disagreed with the usage counters — a
  // way to attribute an action to another company.
  if (e.meta) {
    for (const [k, v] of Object.entries(e.meta)) {
      // Keys we generate ourselves, such as truncation markers, cannot be forged.
      if (k.startsWith('_')) continue
      body[k] = v
    }
  }
  body.msg = e.msg
  // Underscored, so the loop above cannot carry a forged one: the sender's keys
  // beginning with `_` are dropped. In the line as well as in metadata because
  // Loki does not return structured metadata from query_range by default.
  if (sourceIp) body._source_ip = sourceIp
  if (sourceLoc) body._source_loc = sourceLoc
  // Dimensions go in the line as well as in structured metadata: Loki does not
  // return metadata in query_range values by default, so a reader would
  // otherwise see rows with no company or user.
  if (e.dims && Object.keys(e.dims).length) body.dims = e.dims
  if (e.kind) body.kind = e.kind
  let s = JSON.stringify(body)
  if (Buffer.byteLength(s) > LOKI_LIMITS.maxLineBytes) {
    s = JSON.stringify({
      msg: e.msg,
      _line_truncated: true,
      _bytes: Buffer.byteLength(s),
      ...(sourceIp ? { _source_ip: sourceIp } : {}),
      ...(sourceLoc ? { _source_loc: sourceLoc } : {}),
    })
  }
  return s
}

/** Groups entries into streams by the three indexed labels, then pushes. */
export async function pushToLoki(
  entries: LogEntry[],
  service: string,
  env: string,
  opts: LokiPushOptions,
): Promise<void> {
  const streams = new Map<string, { stream: Record<string, string>; values: unknown[][] }>()
  for (const e of entries) {
    const labels = { service, env, level: e.level }
    const key = `${service}\u0000${env}\u0000${e.level}`
    let s = streams.get(key)
    if (!s) {
      s = { stream: labels, values: [] }
      streams.set(key, s)
    }
    const ns = String(BigInt(Date.parse(e.ts) || Date.now()) * 1000000n)
    s.values.push([ns, line(e, opts.sourceIp, opts.sourceLoc), structuredMetadata(e, opts.metadataKeys, opts.sourceIp, opts.sourceLoc)])
  }

  const res = await fetch(`${opts.url.replace(/\/$/, '')}/loki/api/v1/push`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ streams: [...streams.values()] }),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new LokiPushError(res.status, text.slice(0, 300))
  }
}
