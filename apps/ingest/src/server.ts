import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { WebSocketServer, type WebSocket } from 'ws'
import { HELLO_DEFAULTS, LOKI_LIMITS, type BatchFrame, type ServiceLevels } from '@logguber/shared'
import { openStore, type Store } from './store.ts'
import { clientIp, ipAllowed, parseKey, secretMatches } from './auth.ts'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { hashPassword } from '@logguber/shared/password'
import { LokiPushError, pushToLoki } from './loki.ts'
import { createBus, type Filter, type LiveEntry } from './bus.ts'
import { rollupRows } from './rollup.ts'
import { validate } from './validate.ts'
import { dirname, join } from 'node:path'
import { GeoUpdater, parseGeoMode } from './geo.ts'
import { enrichGeo, sourceLoc } from './geo-enrich.ts'

const PORT = Number(process.env.PORT ?? 8080)
const DB_FILE = process.env.LOGGUBER_DB ?? './data/logguber.db'
const LOKI_URL = process.env.LOKI_URL ?? 'http://localhost:3100'
const TRUSTED_PROXY_HOPS = Number(process.env.TRUSTED_PROXY_HOPS ?? 0)
// Preferred over the hop count: correct under any number of hops, and a request
// that reaches the gateway directly cannot name its own address.
const TRUSTED_PROXY_CIDRS = (process.env.TRUSTED_PROXY_CIDRS ?? '')
  .split(',')
  .map((c) => c.trim())
  .filter(Boolean)
const CONSOLE_SECRET = process.env.CONSOLE_SECRET ?? ''
/** Concurrent streams one key may hold. One process per host needs very few. */
const MAX_CONNECTIONS_PER_KEY = Number(process.env.MAX_CONNECTIONS_PER_KEY ?? 16)
/** Token bucket per key, so one key cannot monopolise the SQLite writer. */
const BATCH_RATE_PER_SEC = Number(process.env.BATCH_RATE_PER_SEC ?? 20)
const BATCH_BURST = Number(process.env.BATCH_BURST ?? 50)
const ENV_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/i

const store: Store = openStore(DB_FILE)

// Visitor locations. A bad GEOIP value stops the gateway at startup, where the operator
// sees it, rather than silently storing lines without locations.
const geo = new GeoUpdater({ mode: parseGeoMode(process.env.GEOIP), dir: join(dirname(DB_FILE), 'geoip') })
void geo.start()

/**
 * First start with an empty operator table gets `admin` / `admin`, flagged so the
 * console serves nothing but the change-password screen until it is replaced.
 *
 * This is a real exposure while it lasts: anyone who reaches the console before
 * the operator does gets in. It is logged loudly for that reason, and the flag is
 * what bounds the window — the default credentials cannot be used to read logs,
 * only to set a password. Set BOOTSTRAP_ADMIN=off to disable it and use
 * `seed.ts operator` instead.
 */
function bootstrapOperator(): void {
  if (process.env.BOOTSTRAP_ADMIN === 'off') return
  try {
    if (store.operatorCount() > 0) return
    store.insertOperator(randomUUID(), 'admin', hashPassword('admin'), true)
    // The password is not logged. It is a documented constant, so printing it
    // buys nothing and these lines are shipped to journald, Docker's log driver
    // and whatever collects from there.
    log('bootstrapped the first operator', {
      user: 'admin',
      password: 'see the README: it is the documented default, and must be changed at first login',
      warning: 'the console serves nothing but the change-password screen until it is replaced',
    })
  } catch (e) {
    log('could not bootstrap the first operator', { error: String(e) })
  }
}
bootstrapOperator()
const bus = createBus()

// Live connections per key, so revoking a key can close its open sockets.
const liveByKeyId = new Map<string, Set<WebSocket>>()
/** What each live socket was authorised for, so a scope edited in the console can close
 *  exactly the connections it no longer covers. */
const connOf = new WeakMap<WebSocket, Conn>()
/** The levels each socket was last told, as JSON, so a reload sends `config` only where
 *  they changed. */
const levelsSent = new WeakMap<WebSocket, string>()

/**
 * Sends `config` to each open connection whose service's levels differ from what it was
 * last told, reading each service's levels once. Run on every reload, and on a timer too:
 * a reload the console could not deliver (the gateway restarting, say) must not leave
 * long-lived hosts on old levels until they happen to reconnect. Returns how many got one.
 */
function pushLevels(): number {
  let configured = 0
  const byService = new Map<string, string>()
  for (const sockets of liveByKeyId.values()) {
    for (const ws of sockets) {
      const c = connOf.get(ws)
      if (!c || ws.readyState !== ws.OPEN) continue
      let now = byService.get(c.service)
      if (now === undefined) {
        try { now = JSON.stringify(store.serviceLevels(c.service)) } catch (e) {
          store.logError(c.keyId, 'levels_read_failed', String(e))
          continue
        }
        byService.set(c.service, now)
      }
      if (levelsSent.get(ws) === now) continue
      try { ws.send('{"t":"config","levels":' + now + '}') } catch { continue }
      levelsSent.set(ws, now)
      configured++
    }
  }
  return configured
}
const LEVELS_RECHECK_MS = Number(process.env.LEVELS_RECHECK_MS ?? 15_000)
const levelsTimer = setInterval(() => { try { pushLevels() } catch {} }, LEVELS_RECHECK_MS > 0 ? LEVELS_RECHECK_MS : 15_000)
levelsTimer.unref?.()

/** Constant-time compare for the console's shared secret. Never accepted from a
 *  query string: URLs land in proxy and access logs. */
function consoleSecretOk(header: string | string[] | undefined): boolean {
  if (!CONSOLE_SECRET || typeof header !== 'string') return false
  const a = Buffer.from(header)
  const b = Buffer.from(CONSOLE_SECRET)
  return a.length === b.length && timingSafeEqual(a, b)
}

function log(msg: string, extra?: Record<string, unknown>) {
  // The gateway never logs into itself — stdout only, no feedback loop.
  process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), msg, ...extra }) + '\n')
}

interface Conn { keyId: string; service: string; env: string; ip: string }

/**
 * Whether a live connection's key still allows it, as the handshake would decide now:
 * not revoked, the service and environment still in scope, the sender's address still
 * allowed. One function for the reload and for every batch, so the two cannot drift.
 */
function stillAllowed(conn: Conn): 'ok' | 'revoked' | 'forbidden' {
  const key = store.keyByKeyId(conn.keyId)
  if (!key || key.disabled_at) return 'revoked'
  if (!key.service_scope.includes(conn.service)) return 'forbidden'
  if (key.env_scope && !key.env_scope.includes(conn.env)) return 'forbidden'
  if (!ipAllowed(conn.ip, key.ip_allowlist, store.settings().globalIpAllowlist)) return 'forbidden'
  return 'ok'
}

async function handleBatch(conn: Conn, frame: BatchFrame): Promise<{ ok: true } | { ok: false; reason: string; retryable: boolean }> {
  if (!frame.id || typeof frame.id !== 'string') return { ok: false, reason: 'missing batch id', retryable: false }
  if (!Array.isArray(frame.entries) || frame.entries.length === 0) {
    return { ok: false, reason: 'empty batch', retryable: false }
  }
  if (frame.entries.length > HELLO_DEFAULTS.maxEntriesPerBatch) {
    return { ok: false, reason: 'too many entries', retryable: false }
  }

  const { ok: valid, rejected } = validate(frame.entries)
  if (rejected) store.logError(conn.keyId, 'entries_rejected', `${rejected} of ${frame.entries.length}`)
  if (!valid.length) return { ok: false, reason: 'no valid entries', retryable: false }
  // Before the live tail and storage both, so the two show the same location.
  const entries = enrichGeo(valid, (ip) => geo.lookup(ip))

  // Dedupe, per key. A claim is provisional until the batch is actually stored:
  // only a *completed* claim makes a retry a duplicate. Acking an incomplete
  // claim is what silently destroyed batches whenever Loki hiccuped, because the
  // client deletes its spooled copy the moment it sees an ack.
  const claim = store.claimBatch(frame.id, conn.keyId)
  if (claim === 'duplicate') {
    log('duplicate batch', { id: frame.id, key: conn.keyId })
    return { ok: true }
  }

  const levels = store.settings().levels.map((l) => l.key)

  // Fan out before storage: live tail must not wait on Loki. This is the one
  // step that is allowed to happen for a batch that later fails to store —
  // the tail is best-effort by design, and Loki holds the durable copy.
  bus.publish(entries.map((e) => ({ ...e, service: conn.service, env: conn.env, source_ip: conn.ip })) as LiveEntry[])

  try {
    await pushToLoki(entries, conn.service, conn.env, {
      url: LOKI_URL,
      metadataKeys: levels.filter((l) => l !== 'service'),
      sourceIp: conn.ip,
      // Looked up per batch rather than kept from the handshake: a long-lived stream
      // opened before the first database download would otherwise never get one.
      sourceLoc: sourceLoc(conn.ip, (ip) => geo.lookup(ip)),
    })
  } catch (e) {
    // A refusal Loki will repeat is not worth retrying: the client would hold
    // the batch and every entry behind it forever. The claim is COMPLETED in
    // that case, so a retry is treated as a duplicate and the client drops its
    // copy — the entries are lost, which is the point of recording it loudly.
    const refused = e instanceof LokiPushError && !e.retryable
    if (refused) {
      store.completeBatch(frame.id, conn.keyId)
      store.logError(conn.keyId, 'loki_refused_batch', String(e))
      return { ok: false, reason: 'loki refused the batch', retryable: false }
    }
    // Hand the id back so the client's retry is treated as a retry.
    store.releaseBatch(frame.id, conn.keyId)
    store.logError(conn.keyId, 'loki_push_failed', String(e))
    return { ok: false, reason: 'loki unavailable', retryable: true }
  }

  // Counters move only once Loki has the lines, so usage never claims traffic
  // that was never stored.
  try {
    store.rollup(rollupRows(entries, conn.service, levels))
    const folded = store.takeOverflowCount()
    // Worth a record: it means a client is sending high-cardinality dimension
    // values, and the operator's breakdown for that hour is incomplete.
    if (folded > 0) store.logError(conn.keyId, 'usage_cardinality_capped', folded + ' combinations folded')
  } catch (e) {
    store.logError(conn.keyId, 'rollup_failed', String(e))
    // The lines are in Loki; completing the claim keeps a retry from writing
    // them twice. The counters are short by this batch, which is the lesser
    // wrong and is recorded above.
  }
  store.completeBatch(frame.id, conn.keyId)

  // These arrive from the client, so they are clamped before they are stored:
  // unvalidated they are an unbounded write primitive into ingest_errors.
  const count = (v: unknown): number => {
    const n = Number(v)
    return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), 1e9) : 0
  }
  const droppedEntries = count(frame.droppedSinceLast)
  const prunedBatches = count(frame.prunedBatchesSinceLast)
  if (droppedEntries || prunedBatches) {
    store.logError(conn.keyId, 'client_reported_loss', 'entries=' + droppedEntries + ' batches=' + prunedBatches)
  }
  return { ok: true }
}

/** Handshake: everything security-related happens once, here. */
function authorise(req: IncomingMessage, url: URL): { conn: Conn } | { close: number; why: string } {
  const parsed = parseKey(req.headers.authorization)
  if (!parsed) return { close: 4401, why: 'malformed key' }

  const key = store.keyByKeyId(parsed.keyId)
  if (!key || key.disabled_at) return { close: 4401, why: 'unknown or disabled key' }
  if (!secretMatches(parsed.secret, key.secret_hash)) return { close: 4401, why: 'bad secret' }

  const ip = clientIp(
    req.socket.remoteAddress ?? '',
    req.headers['x-forwarded-for'] as string | undefined,
    TRUSTED_PROXY_HOPS,
    TRUSTED_PROXY_CIDRS,
  )
  if (!ipAllowed(ip, key.ip_allowlist, store.settings().globalIpAllowlist)) {
    // The address is recorded for the operator but never echoed to the caller:
    // telling them which address we resolved confirms whether their spoofed
    // X-Forwarded-For was believed.
    store.logError(key.key_id, 'ip_rejected', ip)
    return { close: 4403, why: 'ip not allowed (' + ip + ')' }
  }

  const service = url.searchParams.get('service') ?? ''
  const env = url.searchParams.get('env') ?? ''
  if (!service || !key.service_scope.includes(service)) return { close: 4403, why: 'service out of scope' }
  // `env` becomes a Loki stream label. Unbounded values mean unbounded streams,
  // so it is shape-checked even when the key's scope allows any environment.
  if (!ENV_PATTERN.test(env)) {
    store.logError(key.key_id, 'env_rejected', env.slice(0, 64))
    return { close: 4403, why: 'env not acceptable' }
  }
  if (key.env_scope && !key.env_scope.includes(env)) return { close: 4403, why: 'env out of scope' }

  store.touchKey(key.id, ip)
  // Carried on the connection, not re-read per batch: the address is resolved
  // once, here, where the allowlist already decided it is trustworthy.
  return { conn: { keyId: key.key_id, service, env, ip } }
}

// Without maxPayload, ws defaults to 100 MB — a hundred times what the hello
// frame advertises, buffered in memory before it is parsed.
const wss = new WebSocketServer({ noServer: true, maxPayload: HELLO_DEFAULTS.maxBatchBytes })

/** Per-key token buckets, refilled on read. */
const buckets = new Map<string, { tokens: number; at: number }>()
function allowBatch(keyId: string): boolean {
  const now = Date.now()
  const b = buckets.get(keyId) ?? { tokens: BATCH_BURST, at: now }
  b.tokens = Math.min(BATCH_BURST, b.tokens + ((now - b.at) / 1000) * BATCH_RATE_PER_SEC)
  b.at = now
  buckets.set(keyId, b)
  if (b.tokens < 1) return false
  b.tokens -= 1
  return true
}

wss.on('connection', (ws: WebSocket, _req: IncomingMessage, conn: Conn) => {
  // The connection is pinned to this (key, service, env) for its lifetime, so
  // individual messages cannot name a service at all.
  let set = liveByKeyId.get(conn.keyId)
  if (!set) { set = new Set(); liveByKeyId.set(conn.keyId, set) }
  connOf.set(ws, conn)

  // One key must not be able to exhaust the proxy's connection table and lock
  // every other key out.
  if (set.size >= MAX_CONNECTIONS_PER_KEY) {
    store.logError(conn.keyId, 'too_many_connections', String(set.size))
    ws.close(4429, 'too many connections')
    return
  }
  set.add(ws)

  // The console's levels for this service ride in hello, so a client that reconnects after
  // a change made while it was away is current from its first entry. A store error must
  // not cost the connection: the client then keeps its own levels.
  let levels: ServiceLevels = {}
  try { levels = store.serviceLevels(conn.service) } catch (e) { store.logError(conn.keyId, 'levels_read_failed', String(e)) }
  levelsSent.set(ws, JSON.stringify(levels))
  ws.send(JSON.stringify({ t: 'hello', ...HELLO_DEFAULTS, levels }))

  // A ping nobody answers proves nothing. Track the pong and drop a socket that
  // misses two, so half-open connections are reaped instead of accumulating.
  let missedPongs = 0
  ws.on('pong', () => { missedPongs = 0 })
  const ping = setInterval(() => {
    if (ws.readyState !== ws.OPEN) return
    if (missedPongs >= 2) {
      ws.terminate()
      return
    }
    missedPongs++
    ws.ping()
  }, 30_000)
  ping.unref?.()

  ws.on('message', (raw) => {
    void (async () => {
      let frame: BatchFrame
      try {
        frame = JSON.parse(raw.toString()) as BatchFrame
      } catch {
        return // malformed JSON: ignore rather than killing the stream
      }
      if (frame?.t !== 'batch') return
      // A socket already closing stores nothing more.
      if (ws.readyState !== ws.OPEN) return
      // The key as it is now, not as it was at the handshake: a revocation or a service
      // removed in the console is enforced here even if the console's reload never
      // arrived. One indexed SQLite read per batch. Nothing is acked, so the sender keeps
      // the batch.
      // Fails closed: if the store cannot answer, the batch is not stored and the socket
      // goes (1011, retry later) rather than the exception escaping the handler.
      let allowed: ReturnType<typeof stillAllowed>
      try { allowed = stillAllowed(conn) } catch (e) {
        store.logError(conn.keyId, 'auth_recheck_failed', String(e))
        try { ws.close(1011, 'try again') } catch {}
        return
      }
      if (allowed === 'revoked') { ws.close(4401, 'unauthorised'); return }
      if (allowed === 'forbidden') { ws.close(4403, 'forbidden'); return }
      if (!allowBatch(conn.keyId)) {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ t: 'nack', id: frame.id, reason: 'rate limited', retryable: true }))
        }
        return
      }
      try {
        const res = await handleBatch(conn, frame)
        if (ws.readyState !== ws.OPEN) return
        ws.send(JSON.stringify(res.ok
          ? { t: 'ack', id: frame.id }
          : { t: 'nack', id: frame.id, reason: res.reason, retryable: res.retryable }))
      } catch (e) {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ t: 'nack', id: frame.id, reason: 'internal error', retryable: true }))
        }
        store.logError(conn.keyId, 'batch_failed', String(e))
      }
    })()
  })

  ws.on('close', () => {
    clearInterval(ping)
    liveByKeyId.get(conn.keyId)?.delete(ws)
  })
  ws.on('error', () => {})
})

function json(res: ServerResponse, code: number, body: unknown) {
  const s = JSON.stringify(body)
  res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(s) })
  res.end(s)
}

function parseFilter(url: URL): Filter {
  const list = (k: string) => url.searchParams.get(k)?.split(',').filter(Boolean)
  let dims: Record<string, string> | undefined
  const rawDims = url.searchParams.get('dims')
  if (rawDims) { try { dims = JSON.parse(rawDims) as Record<string, string> } catch {} }
  return { services: list('services'), envs: list('envs'), levels: list('levels'), dims }
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)

  if (url.pathname === '/health') {
    return json(res, 200, { ok: true, subscribers: bus.subscriberCount() })
  }

  // Live stream for the console: SSE, authenticated with a shared secret.
  if (url.pathname === '/internal/live') {
    if (!consoleSecretOk(req.headers['x-console-secret'])) {
      return json(res, 401, { error: 'unauthorised' })
    }
    const filter = parseFilter(url)
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
    })
    for (const e of bus.backlog(filter)) res.write(`data: ${JSON.stringify(e)}\n\n`)
    const unsubscribe = bus.subscribe(filter, (e) => res.write(`data: ${JSON.stringify(e)}\n\n`))
    const beat = setInterval(() => res.write(': ping\n\n'), 25_000)
    beat.unref?.()
    req.on('close', () => { clearInterval(beat); unsubscribe() })
    return
  }

  // Where the location database stands, for the console's Edge page.
  if (url.pathname === '/internal/geo') {
    if (!consoleSecretOk(req.headers['x-console-secret'])) {
      return json(res, 401, { error: 'unauthorised' })
    }
    return json(res, 200, geo.status())
  }

  // Tell the gateway a key changed, so a revoked key's open sockets close now
  // rather than at the next handshake.
  if (url.pathname === '/internal/reload' && req.method === 'POST') {
    if (!consoleSecretOk(req.headers['x-console-secret'])) {
      return json(res, 401, { error: 'unauthorised' })
    }
    let closed = 0
    for (const [keyId, sockets] of liveByKeyId) {
      let key: ReturnType<typeof store.keyByKeyId>
      try { key = store.keyByKeyId(keyId) } catch (e) {
        store.logError(keyId, 'auth_recheck_failed', String(e))
        continue // the per-batch check still refuses this key's next batch if it must
      }
      if (!key || key.disabled_at) {
        for (const ws of sockets) { try { ws.close(4401, 'revoked') } catch {}; closed++ }
        liveByKeyId.delete(keyId)
        continue
      }
      // The key still exists, but its services, environments or allowed addresses may have
      // been edited: a socket it no longer covers goes, the same way the handshake would
      // refuse it now. 4403, so the client waits rather than retrying in a loop.
      for (const ws of sockets) {
        const c = connOf.get(ws)
        let verdict: ReturnType<typeof stillAllowed> = 'ok'
        try { verdict = c ? stillAllowed(c) : 'ok' } catch (e) {
          // Fail closed here too, without letting the exception reach the HTTP server.
          store.logError(keyId, 'auth_recheck_failed', String(e))
          verdict = 'forbidden'
        }
        if (verdict === 'ok') continue
        try { ws.close(4403, 'forbidden') } catch {}
        sockets.delete(ws)
        closed++
      }
    }
    const configured = pushLevels()
    return json(res, 200, { closed, configured })
  }

  // HTTP fallback: same validation, dedupe and rollup path as the stream.
  // For curl debugging and environments where outbound WebSocket is blocked.
  if (url.pathname === '/v1/logs' && req.method === 'POST') {
    // Check the key before reading the body: otherwise anyone who can reach the
    // proxy can make the gateway buffer and parse a megabyte per request with no
    // credential at all. `service`/`env` come from the query string here, the way
    // the stream does; the body is only consulted once the key is known.
    const early = parseKey(req.headers.authorization)
    if (!early || !store.keyByKeyId(early.keyId)) {
      return json(res, 401, { error: 'unauthorised' })
    }
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > HELLO_DEFAULTS.maxBatchBytes) { req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => {
      void (async () => {
        let body: BatchFrame & { service?: string; env?: string }
        try {
          body = JSON.parse(Buffer.concat(chunks).toString()) as BatchFrame & { service?: string; env?: string }
        } catch {
          return json(res, 400, { error: 'invalid json' })
        }
        // The documented HTTP payload names the field `batch_id`, while the
        // WebSocket frame uses `id`. Accept either so the documented example works.
        const withId = body as BatchFrame & { service?: string; env?: string; batch_id?: string }
        if (!withId.id && withId.batch_id) withId.id = withId.batch_id
        const fakeUrl = new URL('http://x/?service=' + encodeURIComponent(body.service ?? '') + '&env=' + encodeURIComponent(body.env ?? ''))
        const auth = authorise(req, fakeUrl)
        if ('close' in auth) {
          log('request rejected', { why: auth.why })
          return json(res, auth.close === 4401 ? 401 : 403, {
            error: auth.close === 4401 ? 'unauthorised' : 'forbidden',
          })
        }
        const result = await handleBatch(auth.conn, body)
        return result.ok
          ? json(res, 202, { accepted: body.entries?.length ?? 0 })
          : json(res, result.retryable ? 503 : 400, { error: result.reason })
      })()
    })
    return
  }

  json(res, 404, { error: 'not found' })
})

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
  if (url.pathname !== '/v1/stream') {
    socket.destroy()
    return
  }
  const auth = authorise(req, url)
  if ('close' in auth) {
    log('handshake rejected', { why: auth.why })
    // Upgrade first, then close with our code, so the client can tell permanent
    // from transient. The reason is deliberately opaque: the close code already
    // says what the client needs, and the detail is an oracle.
    const opaque = auth.close === 4401 ? 'unauthorised' : 'forbidden'
    wss.handleUpgrade(req, socket, head, (ws) => ws.close(auth.close, opaque))
    return
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req, auth.conn))
})

const pruner = setInterval(() => store.prune(), 60 * 60 * 1000)
pruner.unref?.()

server.on('error', (err) => {
  // Fail loudly and exit rather than throwing an unhandled 'error' event: a half-started
  // gateway that looks alive is worse than one that is plainly dead.
  const e = err as NodeJS.ErrnoException
  log('server error', { code: e.code, message: e.message })
  try { store.close() } catch {}
  process.exit(1)
})

server.listen(PORT, () => log('ingest listening', { port: PORT, loki: LOKI_URL, db: DB_FILE }))

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.on(sig, () => {
    log('shutting down')
    server.close(() => { store.close(); process.exit(0) })
    setTimeout(() => process.exit(0), 3000).unref?.()
  })
}
