/** Shared between the server query layer and the client console. */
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
  /** Edge fields, from the agent's `kind: 'proxy'` and `kind: 'ban'` lines. `ip` is shared:
   *  the client address the proxy saw, or the address fail2ban acted on. `method`, `path`,
   *  `status`, `duration` and `bytes` above are filled from a proxy line too. */
  ip?: string
  /** Which proxy wrote the line: `nginx` or `apache`. */
  proxyServer?: string
  upstream?: string
  upstreamMs?: number
  host?: string
  ua?: string
  referer?: string
  jail?: string
  /** `ban`, `unban` or `found`. */
  banAction?: string
  /** A ban fail2ban restored after a restart, or one `ban sync` found already in force. */
  banRestored?: boolean
  /** The visitor's (or banned address's) location, from the gateway's lookup. `loc` is the
   *  map's rounded `"lat,lon"` key. */
  country?: string
  city?: string
  loc?: string
  msg: string
  payload: Record<string, unknown> | null
}

export interface Bucket {
  t: number
  total: number
  errors: number
}

export interface SearchResponse {
  rows: LogRow[]
  logql: string
  issues: { message: string }[]
  error?: string
  tookMs: number
  buckets: Bucket[]
}

export interface OverviewResponse {
  requests: number
  perSecond: number
  successRate: number
  clientErrorRate: number
  serverErrorRate: number
  lines: number
  errors: number
  bytes: number
  applications: number
  buckets: Bucket[]
  byApplication: { name: string; requests: number; errors: number }[]
  topClients: { name: string; requests: number; errors: number }[]
}
