import type { IncomingMessage } from 'node:http'
import { randomBytes } from 'node:crypto'
import { redactBody, truncateJson } from './redact'
import { queryFrom } from './url-query'
import type { ConsoleView } from './console'
import type { Logger, WebSocketLike, WebSocketServerLike, WsClientOptions, WsOptions } from './types'

const DEFAULT_MAX_PAYLOAD_BYTES = 2048

function shortId(): string {
  try {
    return randomBytes(4).toString('hex')
  } catch {
    return Math.random().toString(16).slice(2, 10)
  }
}

/** Same right-to-left rule as the HTTP middleware: only the entries our own proxies
 *  wrote can be trusted, and those are at the end. */
function callerIp(req: IncomingMessage, hops: number): string | undefined {
  const direct = req.socket?.remoteAddress
  if (hops <= 0) return direct ?? undefined
  const raw = req.headers['x-forwarded-for']
  const chain = (Array.isArray(raw) ? raw.join(',') : (raw ?? ''))
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
  if (chain.length === 0) return direct ?? undefined
  const idx = chain.length - hops
  return (idx >= 0 ? chain[idx] : chain[0]) ?? direct ?? undefined
}

/** Byte length of whatever `ws` handed us, without copying it. */
function sizeOf(data: unknown): number {
  if (typeof data === 'string') return Buffer.byteLength(data)
  if (ArrayBuffer.isView(data)) return data.byteLength
  if (data instanceof ArrayBuffer) return data.byteLength
  if (Array.isArray(data)) return data.reduce<number>((n, part) => n + sizeOf(part), 0)
  return 0
}

/**
 * A payload is captured only when it parses as JSON, for the same reason the HTTP
 * middleware only captures JSON bodies: anything else cannot be redacted by key, and
 * a binary frame logged verbatim is both unreadable and a disclosure risk.
 */
function payloadOf(data: unknown, maxBytes: number): unknown {
  let text: string
  if (typeof data === 'string') text = data
  else if (ArrayBuffer.isView(data)) text = Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8')
  else if (data instanceof ArrayBuffer) text = Buffer.from(data).toString('utf8')
  else return undefined
  if (Buffer.byteLength(text) > maxBytes) return { _truncated: true, _bytes: Buffer.byteLength(text) }
  try {
    const parsed: unknown = JSON.parse(text)
    if (parsed === null || typeof parsed !== 'object') return undefined
    return truncateJson(redactBody(parsed), maxBytes)
  } catch {
    return undefined
  }
}

/** What one instrumented socket needs to know about itself, whichever end it is. */
interface SocketContext {
  id: string
  path: string
  /** `server` for a connection this process accepted, `client` for one it dialled. The same
   *  word, meaning the same thing, as `meta.mcp.role`: did we serve it or did we make it. */
  role: 'server' | 'client'
  ip?: string
  dims?: Record<string, string>
  messages: 'none' | 'meta' | 'payload'
  maxBytes: number
  pending: boolean
  /** The handshake url's query string, redacted. Undefined when there was none, or when
   *  the caller turned capture off. */
  query?: unknown
  view?: ConsoleView
  /** Already open when we attached, so there is no `open` event left to hear. */
  alreadyOpen?: boolean
}

/**
 * Every per-socket listener, for both ends.
 *
 * Shared rather than written twice because an inbound and an outbound socket differ in
 * exactly two things — where the identity comes from, and which role they are — and in
 * nothing about what is worth recording. Two copies would have drifted the first time one
 * side gained a field.
 *
 * Nothing here may break the socket: every foreign call is guarded, the application's own
 * listeners are never replaced, and `send` always reaches the original.
 */
function attachSocket(logger: Logger, socket: WebSocketLike, ctx: SocketContext): void {
  const { dims, id, messages, maxBytes, path, role, view } = ctx
  const openedAt = Date.now()
  let sent = 0
  let received = 0
  let closed = false

  const base = (event: string): Record<string, unknown> => {
    const ws: Record<string, unknown> = { event, role, connection_id: id, path }
    if (ctx.ip !== undefined) ws.ip = ctx.ip
    // On the connection's own entries, never on a frame's. The query belongs to the
    // connection, so repeating it on every frame would pay for it per frame — and a
    // chatty socket is where that cost is worst. `open`, `close` and `error` are at most
    // one each per connection, which is also where anyone looks for it.
    if (ctx.query !== undefined && event !== 'message') ws.query = ctx.query
    return ws
  }

  const emit = (level: string, event: string, msg: string, extra?: Record<string, unknown>): void => {
    logger.log(level, msg, { kind: 'ws', dims, meta: { ws: { ...base(event), ...extra } } })
  }

  if (ctx.pending && view !== undefined) {
    try {
      view.pendingAdd({ id, method: 'WS', url: path, ip: ctx.ip, startedAt: openedAt })
    } catch {
      // Only costs the in-flight line.
    }
  }

  const logOpen = (): void => emit('info', 'open', `WS open ${path}`)

  // A socket we dialled may already be open by the time it is handed to us, and `open`
  // does not fire twice. Without this the close entry would have no open to balance it.
  if (ctx.alreadyOpen === true) logOpen()
  else socket.on('open', (() => {
    try {
      logOpen()
    } catch {
      // Never break the application's own open handler.
    }
  }) as (...args: never[]) => void)

  socket.on('message', ((data: unknown, isBinary: unknown) => {
    try {
      received++
      if (messages === 'none') return
      const extra: Record<string, unknown> = { direction: 'in', bytes: sizeOf(data), binary: isBinary === true }
      if (messages === 'payload' && isBinary !== true) {
        const payload = payloadOf(data, maxBytes)
        if (payload !== undefined) extra.payload = payload
      }
      emit('debug', 'message', `WS message ${path}`, extra)
    } catch {
      // Never break the application's own message handler.
    }
  }) as (...args: never[]) => void)

  socket.on('close', ((code: unknown, reason: unknown) => {
    try {
      if (closed) return
      closed = true
      if (ctx.pending && view !== undefined) {
        try {
          view.pendingRemove(id)
        } catch {
          // Leaves a stale in-flight line at worst.
        }
      }
      const extra: Record<string, unknown> = {
        duration_ms: Date.now() - openedAt,
        code: typeof code === 'number' ? code : undefined,
        messages_in: received,
        messages_out: sent,
      }
      const text = reasonText(reason)
      if (text !== undefined) extra.reason = text
      emit('info', 'close', `WS close ${path}`, extra)
    } catch {
      // Nothing left to protect; the socket is gone.
    }
  }) as (...args: never[]) => void)

  socket.on('error', ((err: unknown) => {
    try {
      logger.log('error', `WS error ${path}`, {
        kind: 'ws',
        dims,
        meta: {
          ws: { ...base('error'), duration_ms: Date.now() - openedAt },
          error: err instanceof Error ? (err.stack ?? err.message) : String(err),
        },
      })
    } catch {
      // An error while logging an error stops here.
    }
  }) as (...args: never[]) => void)

  // Outbound frames are counted by wrapping `send`, the only way to see them: `ws` emits
  // no event for a message this process sends. The original is always called, and a
  // failure to count never stops the send.
  if (messages !== 'none' && typeof socket.send === 'function') {
    const original = socket.send as (...a: unknown[]) => unknown
    ;(socket as { send: unknown }).send = function (this: unknown, ...args: unknown[]) {
      try {
        sent++
        const extra: Record<string, unknown> = { direction: 'out', bytes: sizeOf(args[0]) }
        if (messages === 'payload') {
          const payload = payloadOf(args[0], maxBytes)
          if (payload !== undefined) extra.payload = payload
        }
        emit('debug', 'message', `WS message ${path}`, extra)
      } catch {
        // Counting is best effort; the frame still goes out.
      }
      return original.apply(this, args)
    }
  }
}

/** The payload cap, shared by both entry points. */
function resolveMaxBytes(v: unknown): number {
  return typeof v === 'number' && v >= 1 ? Math.floor(v) : DEFAULT_MAX_PAYLOAD_BYTES
}

/**
 * One entry per connection, close and error, and optionally per message. Modelled on the
 * HTTP middleware: nothing here may break the socket, so every foreign call is guarded and
 * the application's own listeners are never replaced — we only add our own.
 *
 * Returns a function that removes the `connection` listener. Sockets already open keep
 * their listeners, because removing them mid-connection would lose the close entry that
 * balances the open one.
 */
export function createWsInstrumentation(
  logger: Logger,
  server: WebSocketServerLike,
  opts: WsOptions = {},
  view?: ConsoleView,
): () => void {
  const messages = opts.messages ?? 'none'
  const maxBytes = resolveMaxBytes(opts.maxPayloadBytes)
  // On by default, as it is for HTTP requests, and for the same reason: the query is
  // often the only thing that distinguishes one connection from another — which room,
  // which symbol, which protocol version — and it is redacted before it leaves.
  const captureQuery = opts.query !== false

  const onConnection = (socket: WebSocketLike, req: IncomingMessage): void => {
    try {
      attach(socket, req)
    } catch {
      // A connection must survive our failure to log it.
    }
  }

  server.on('connection', onConnection)
  return () => {
    try {
      server.off?.('connection', onConnection)
    } catch {
      // Nothing to undo if the server is already gone.
    }
  }

  function attach(socket: WebSocketLike, req: IncomingMessage): void {
    try {
      if (opts.ignore?.(req) === true) return
    } catch {
      // A throwing predicate means "not ignored": an unlogged connection is worse.
    }
    attachSocket(logger, socket, {
      id: resolveId(req),
      // Still stripped from `path`: a path with the query on it is a different string per
      // connection, which is exactly what makes per-path grouping useless. The query goes
      // beside it as data instead, redacted, which is the same split the HTTP middleware
      // makes between `path` and `req.query`.
      path: (req.url ?? '').split('?')[0],
      role: 'server',
      ip: opts.captureIp === true ? callerIp(req, opts.trustProxyHops ?? 0) : undefined,
      dims: resolveDims(req),
      messages,
      maxBytes,
      pending: opts.pending === true,
      view,
      query: captureQuery ? queryFrom(req.url, maxBytes) : undefined,
      // A `connection` event means the handshake is done: there is no `open` to wait for
      // on this end, so the open entry is written now.
      alreadyOpen: true,
    })
  }

  function resolveId(req: IncomingMessage): string {
    try {
      const v = opts.connectionId?.(req)
      if (typeof v === 'string' && v !== '') return v.slice(0, 128)
    } catch {
      // Fall through to a generated id.
    }
    return shortId()
  }

  function resolveDims(req: IncomingMessage): Record<string, string> | undefined {
    if (opts.resolveDims === undefined) return undefined
    try {
      const out: Record<string, string> = {}
      for (const [k, v] of Object.entries(opts.resolveDims(req) ?? {})) if (typeof v === 'string') out[k] = v
      return out
    } catch {
      return undefined // costs the dimensions, not the entry
    }
  }
}

function reasonText(reason: unknown): string | undefined {
  if (typeof reason === 'string') return reason === '' ? undefined : reason
  if (Buffer.isBuffer(reason)) {
    const s = reason.toString('utf8')
    return s === '' ? undefined : s
  }
  return undefined
}

/**
 * One socket this process dialled, rather than a server's worth of sockets it accepted.
 *
 * The other half of the picture: `createWsInstrumentation` sees connections *to* this
 * service, and a service that consumes a WebSocket — a market feed, another service's
 * event stream, a gateway it ships logs to — had no record of that connection at all.
 * The entries are the same shape, down to the field names, with `role: 'client'`
 * distinguishing them; `role:` and `direction:` are what keep the two ends apart in a
 * query.
 *
 * There is no `req` to resolve from on this end, so the dimensions and the id are values
 * rather than functions of a request. Returns a function that removes nothing: a client
 * socket is instrumented for its whole life, and detaching mid-connection would lose the
 * close entry that balances the open one. It exists so both entry points can be called
 * the same way.
 */
export function createWsClientInstrumentation(
  logger: Logger,
  socket: WebSocketLike,
  opts: WsClientOptions = {},
  view?: ConsoleView,
): () => void {
  try {
    attachSocket(logger, socket, {
      id: typeof opts.connectionId === 'string' && opts.connectionId !== '' ? opts.connectionId.slice(0, 128) : shortId(),
      path: resolveClientPath(socket, opts.url),
      role: 'client',
      dims: opts.dims,
      messages: opts.messages ?? 'none',
      maxBytes: resolveMaxBytes(opts.maxPayloadBytes),
      pending: opts.pending === true,
      view,
      // Read from the socket's own url, not from `opts.url`: that one is a label the
      // caller chose and may carry no query at all, while the url actually dialled is
      // what the far end will see.
      query: opts.query === false ? undefined : queryFrom(dialledUrl(socket) ?? opts.url, resolveMaxBytes(opts.maxPayloadBytes)),
      // `open` has already fired if the socket is connected, and it does not fire twice.
      // readyState 1 is OPEN in every WebSocket implementation; anything else (CONNECTING,
      // CLOSING, CLOSED) either still has its open event coming or never will.
      alreadyOpen: (socket as { readyState?: unknown }).readyState === 1,
    })
  } catch {
    // A connection must survive our failure to log it.
  }
  return () => {}
}

/** The url the socket was constructed with, when the implementation exposes one. */
function dialledUrl(socket: WebSocketLike): string | undefined {
  const raw = (socket as { url?: unknown }).url
  return typeof raw === 'string' && raw !== '' ? raw : undefined
}

/** The path, for grouping: the caller's label, else the socket's own url, else unknown. */
function resolveClientPath(socket: WebSocketLike, url?: string): string {
  const raw = typeof url === 'string' && url !== '' ? url : dialledUrl(socket)
  if (raw === undefined) return 'unknown'
  // Host and path, never the query: a WebSocket url is a common place for a token.
  try {
    const u = new URL(raw)
    return u.host + u.pathname
  } catch {
    return raw.split('?')[0]
  }
}
