import {
  HELLO_DEFAULTS,
  KINDS,
  LEVELS,
  type BatchFrame,
  type HelloFrame,
  type Kind,
  type Level,
  type LogEntry,
  type NackFrame,
  type ServiceLevels,
} from '@logguber/shared'
import { hostname } from 'node:os'
import { createBatcher } from './batcher'
import { redactBody, truncateJson } from './redact'
import { createSpool, type Spool } from './spool'
import { createTransport, type Transport, type TransportState } from './transport'
import { ulid } from './ulid'
import { createExpressMiddleware } from './middleware'
import { createConsoleView, formatArg, type ConsoleView } from './console'
import { createWsClientInstrumentation, createWsInstrumentation } from './ws'
import { CONSOLE_ENV_VARS, SEND_ENV_VAR, allows, consoleLevelFromEnv, parseLevel, sendLevelFromEnv } from './levels'
import { startPhase, timePhase } from './phases'
import { recordMcpCall, wrapMcpClient, wrapMcpTool } from './mcp'
import type { Logger, LoggerOptions, LogOptions, WebSocketServerLike, WsOptions } from './types'

const DEFAULT_MAX_ENTRIES = 100
const DEFAULT_MAX_MS = 1000
const DEFAULT_MAX_QUEUE = 10_000
/** One report per cause per window, so a permanent failure cannot flood the host's logs. */
const ERROR_INTERVAL_MS = 5000
const ERROR_KEY_LIMIT = 64
const FLUSH_TIMEOUT_MS = 1000
const CLOSE_TIMEOUT_MS = 1000
const SETTLE_POLL_MS = 5
/** A gateway that nacks is overloaded or restarting: wait before offering the batch again. */
const NACK_RETRY_DELAY_MS = 2000
/**
 * `transport.send` also refuses over a duplicate id or a full ack window, but the drain loop
 * excludes both (see the branch that uses this), so the one cause reachable there is a socket in
 * ws's CLOSING state, which lasts until its closing handshake finishes — up to ws 8.23.0's 30s
 * close timeout. Retries start here and back off to `SEND_RETRY_MAX_MS`, so a full 30s window
 * costs about 33 claim-and-release cycles against the spool file rather than about 600.
 */
const SEND_RETRY_DELAY_MS = 50
const SEND_RETRY_MAX_MS = 1000
const toError = (e: unknown): Error => (e instanceof Error ? e : new Error(String(e)))

/** Finite integer >= 1, otherwise the fallback. */
function sane(n: unknown, fallback: number): number {
  return typeof n === 'number' && Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback
}

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

/**
 * Rate-limits reports per distinct cause and swallows anything the hook throws. Both the
 * transport (every failed reconnect) and the spool (while unrecoverable) report continuously,
 * and a hook that logs through this same logger would otherwise feed itself.
 */
function createReporter(hook?: (e: Error) => void): (source: string, e: unknown) => void {
  const lastSeen = new Map<string, number>()
  let lastDefault = 0
  let inside = false
  const emit =
    hook ??
    ((e: Error): void => {
      const now = Date.now()
      if (now - lastDefault < ERROR_INTERVAL_MS) return
      lastDefault = now
      console.warn(`[logguber] ${e.message}`)
    })

  return (source, raw) => {
    if (inside) return // a hook that logs through this logger must not recurse
    const e = toError(raw)
    const key = `${source}:${e.message}`
    const now = Date.now()
    const prev = lastSeen.get(key)
    if (prev !== undefined && now - prev < ERROR_INTERVAL_MS) return
    if (lastSeen.size >= ERROR_KEY_LIMIT) {
      let evicted = 0
      for (const [k, t] of lastSeen) {
        if (now - t < ERROR_INTERVAL_MS) continue
        lastSeen.delete(k)
        evicted++
      }
      // Churning through distinct causes faster than the interval must still not grow the map:
      // a Map iterates in insertion order, so the first key is the oldest one we hold.
      if (evicted === 0) {
        const oldest = lastSeen.keys().next().value
        if (oldest !== undefined) lastSeen.delete(oldest)
      }
    }
    lastSeen.set(key, now)
    inside = true
    try {
      emit(e)
    } catch {
      // Nothing may throw into application code, least of all the error path.
    } finally {
      inside = false
    }
  }
}

/** Undelivered batches, oldest first. Either the SQLite spool or a bounded in-memory stand-in. */
interface Store {
  push(b: BatchFrame): void
  claim(n: number): BatchFrame[]
  /** Delivered or permanently rejected: forget it. */
  ack(id: string): void
  /** Not delivered after all: make it claimable again. */
  release(id: string): void
  /** Cumulative batches lost to the store's own bounds. Never resets. */
  prunedCount(): number
  close(): void
}

function spoolStore(spool: Spool): Store {
  return {
    push: (b) => spool.push(b),
    claim: (n) => spool.claim(n).map((r) => r.batch),
    ack: (id) => spool.ack(id),
    release: (id) => spool.release(id),
    prunedCount: () => spool.prunedCount(),
    close: () => spool.close(),
  }
}

/** Used when no spool is configured, or the configured one is unusable. Dies with the process. */
function memoryStore(maxBatches: number): Store {
  const queue: BatchFrame[] = [] // unclaimed, oldest first: ULID ids sort by mint time
  const claimed = new Map<string, BatchFrame>()
  let pruned = 0

  const insert = (b: BatchFrame): void => {
    let i = queue.length
    while (i > 0 && queue[i - 1].id > b.id) i--
    queue.splice(i, 0, b)
  }

  return {
    push(b) {
      insert(b)
      while (queue.length > 0 && queue.length + claimed.size > maxBatches) {
        queue.shift()
        pruned++
      }
    },
    claim(n) {
      const out = queue.splice(0, n)
      for (const b of out) claimed.set(b.id, b)
      return out
    },
    ack: (id) => void claimed.delete(id),
    release(id) {
      const b = claimed.get(id)
      if (b === undefined) return
      claimed.delete(id)
      insert(b)
    },
    prunedCount: () => pruned,
    close() {
      queue.length = 0
      claimed.clear()
    },
  }
}

const isLevel = (v: unknown): v is Level => typeof v === 'string' && (LEVELS as readonly string[]).includes(v)

function timestamp(v: unknown): string {
  return typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : new Date().toISOString()
}

/**
 * Keeps string dimensions, stringifies the other primitives, drops everything else. Fail-closed
 * per source: a throwing getter or a hostile proxy costs that source's dimensions and is
 * reported, never the log call. Enumerating a caller's object is the one step here that can
 * run foreign code.
 */
function mergeDims(
  sources: Array<Record<string, unknown> | undefined>,
  onError?: (e: unknown) => void,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const source of sources) {
    if (source === null || typeof source !== 'object') continue
    try {
      for (const [k, v] of Object.entries(source)) {
        if (typeof v === 'string') out[k] = v
        else if (typeof v === 'number' || typeof v === 'boolean') out[k] = String(v)
      }
    } catch (e) {
      onError?.(e)
    }
  }
  return out
}

/** `meta` must be a JSON object on the wire; a redacted primitive is wrapped rather than dropped. */
function asRecord(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : { value: v }
}

/** Anything resembling a log entry: a level method's arguments, or a pino/winston record. */
export interface RawEntry {
  ts?: unknown
  level?: unknown
  kind?: unknown
  msg?: unknown
  dims?: Record<string, unknown>
  meta?: unknown
}

export interface LoggerCore {
  /** Normalises, redacts and enqueues. Synchronous, non-blocking, and never throws. */
  accept(raw: RawEntry, dims?: Record<string, unknown>): void
  /** Local terminal output. A no-op view unless `console.enabled` was set. */
  console: ConsoleView
  /** Rate-limited internal failure reporting, for the layers above this one. */
  report(source: string, e: unknown): void
  /** `child()`'s merge, done here so a hostile source is reported rather than thrown. */
  mergeChildDims(parent: Record<string, string>, extra?: Record<string, unknown>): Record<string, string>
  flush(): Promise<void>
  close(): Promise<void>
}

/** Internal test seams, kept off the public options. Not for the package index to re-export. */
export interface CoreHooks {
  /** Wraps the transport, to drive refusals a real socket cannot be scheduled into. */
  wrapTransport?: (t: Transport) => Transport
}

/**
 * Wires batcher -> transport -> store. Shared by `createLogger` and `createSink`: a log call
 * enqueues, the batcher cuts, the transport sends, and whatever the gateway does not
 * acknowledge ends up in the store to be replayed oldest first.
 */
export function createCore(opts: LoggerOptions): LoggerCore {
  return buildCore(opts, {})
}

/** Dimension values are capped by the gateway at 256 bytes; a hostname far
 *  shorter than that is already unreasonable, and a long one is a sign of a
 *  mistake rather than a name. */
const MAX_INSTANCE_LENGTH = 64

/** The `instance` dimension, or undefined when the caller opted out.
 *
 *  Reading the hostname is a syscall that can fail in a sandbox, and no entry
 *  should be lost because a machine would not say its own name. */
export function resolveInstance(opt: string | false | undefined): string | undefined {
  if (opt === false) return undefined
  if (typeof opt === 'string') {
    const trimmed = opt.trim()
    return trimmed === '' ? undefined : trimmed.slice(0, MAX_INSTANCE_LENGTH)
  }
  try {
    const host = hostname()
    return typeof host === 'string' && host !== '' ? host.slice(0, MAX_INSTANCE_LENGTH) : undefined
  } catch {
    return undefined
  }
}

export function buildCore(opts: LoggerOptions, hooks: CoreHooks): LoggerCore {
  const report = createReporter(opts.onError)
  // First, so an explicit `dims.instance` overrides the resolved one: the
  // caller naming its own instance is more informative than a hostname.
  const instance = resolveInstance(opts.instance)
  /* What reaches the gateway, and only that: the console is written first and this runs
   * after, so a debug console with `level: 'info'` keeps the terminal verbose while the
   * archive stays clean. A line below the threshold is simply never stored, with no second
   * copy anywhere — hence the default of undefined, meaning send everything, because a
   * logging client should not quietly decide what is not worth keeping. `opts.level` beats
   * the environment. */
  const sendThreshold = opts.level !== undefined ? parseLevel(opts.level) : sendLevelFromEnv()

  const baseDims = mergeDims(
    [instance === undefined ? undefined : { instance }, opts.dims],
    (e) => report('dims', e),
  )
  // Built first: a failure here must not be reported through a console that does
  // not exist yet, and `enqueue` depends on it.
  let localView: ConsoleView
  try {
    localView = createConsoleView(opts.console, opts.service)
  } catch (e) {
    report('console', e)
    localView = createConsoleView(undefined, opts.service)
  }
  /* Levels the LogerHUB console sets for this service. They win over the host's own: the
   * `level` option, LOGERHUB_LEVEL, the console options and DEBUG. Kept for the life of the
   * process, across reconnects; `{}` hands both back to the host. A print level turns
   * printing on even where the host had it off, so it gets a view of its own. */
  let remote: ServiceLevels = {}
  let remoteView: ConsoleView | undefined
  const current = (): ConsoleView => remoteView ?? localView
  const view: ConsoleView = {
    write: (e) => current().write(e),
    pendingAdd: (r) => current().pendingAdd(r),
    pendingRemove: (id) => current().pendingRemove(id),
    raw: (t) => current().raw(t),
    close: () => { localView.close(); remoteView?.close() },
  }
  const localSend = opts.level !== undefined
    ? 'level: ' + JSON.stringify(opts.level)
    : process.env[SEND_ENV_VAR] !== undefined ? SEND_ENV_VAR + '=' + process.env[SEND_ENV_VAR] : 'the default (send everything)'
  const consoleEnv = CONSOLE_ENV_VARS.find((n) => process.env[n] !== undefined)
  const localPrint = opts.console?.level !== undefined
    ? 'console.level: ' + JSON.stringify(opts.console.level)
    : consoleEnv ? consoleEnv + '=' + process.env[consoleEnv] : opts.console?.enabled ? 'printing everything' : 'printing off'
  // Printed for whoever is at the host, never sent: someone whose LOGERHUB_LEVEL seems to do
  // nothing needs to be told why.
  const notice = (text: string): void => {
    try { process.stderr.write('logerhub: ' + text + '\n') } catch {}
  }
  function onLevels(next: ServiceLevels): void {
    if (next.send !== remote.send) {
      notice(next.send
        ? 'send level ' + next.send + ' set by LogerHUB (overrides ' + localSend + ')'
        : 'send level set by LogerHUB cleared (back to ' + localSend + ')')
    }
    if (next.print !== remote.print) {
      notice(next.print
        ? 'print level ' + next.print + ' set by LogerHUB (overrides ' + localPrint + ')'
        : 'print level set by LogerHUB cleared (back to ' + localPrint + ')')
      remoteView?.close()
      remoteView = undefined
      if (next.print) {
        try {
          // Where the host had printing off and chose no output, stderr: stdout may be a protocol stream (a stdio
          // MCP server), and one line there corrupts every frame after it. A host that had
          // printing off gets no log file it did not ask for either.
          const host = opts.console ?? {}
          const chose = host.stream !== undefined || host.output !== undefined
          remoteView = createConsoleView({
            ...host,
            enabled: true,
            level: next.print,
            // A host already printing keeps its stream; only one that had printing off
            // is moved to stderr.
            ...(chose || host.enabled ? {} : { output: 'stderr' as const }),
            ...(host.enabled ? {} : { file: undefined }),
          }, opts.service)
        } catch (e) {
          report('console', e)
        }
      }
    }
    remote = next
  }
  const mode = opts.spool?.mode ?? 'on-failure'
  const maxEntries = sane(opts.batch?.maxEntries, DEFAULT_MAX_ENTRIES)
  const maxQueue = sane(opts.batch?.maxQueue, DEFAULT_MAX_QUEUE)

  let spool: Spool | undefined
  if (opts.spool !== undefined) {
    spool = createSpool({
      dir: opts.spool.dir,
      maxBytes: opts.spool.maxBytes,
      maxAge: opts.spool.maxAge,
      onError: (e) => report('spool', e),
    })
    if (!spool.available()) {
      // An unusable spool costs durability, never the logger: carry on in memory.
      report('spool', new Error(`spool at ${opts.spool.dir} is unavailable; logging in memory only`))
      spool.close()
      spool = undefined
    }
  }
  const store: Store =
    spool !== undefined ? spoolStore(spool) : memoryStore(Math.max(1, Math.ceil(maxQueue / maxEntries)))

  let ackWindow: number = HELLO_DEFAULTS.ackWindow
  let reportedPruned = 0
  let retryNotBefore = 0
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  /**
   * This process has batches in the store. Scoped to our own work on purpose: a sibling
   * worker's backlog in a shared spool directory must not push a healthy worker's live
   * batches through the disk, nor keep its `flush` waiting.
   */
  let stored = false
  let draining = false
  /** Grows while sends are refused, back to its floor on the first that is not. */
  let sendRetryDelay = SEND_RETRY_DELAY_MS
  let closed = false
  let closing: Promise<void> | undefined
  /** Batches handed to the transport, so a nack can find the body and an ack the store row. */
  const sent = new Map<string, { batch: BatchFrame; fromStore: boolean }>()

  const batcher = createBatcher({
    maxEntries,
    maxMs: sane(opts.batch?.maxMs, DEFAULT_MAX_MS),
    maxQueue,
    onBatch,
    onError: (e) => report('batcher', e),
  })

  const transport = (hooks.wrapTransport ?? ((t: Transport) => t))(createTransport({
    url: opts.url,
    apiKey: opts.apiKey,
    service: opts.service,
    env: opts.env,
    backoff: opts.backoff,
    onAck,
    onNack,
    onState,
    onHello,
    onLevels,
    onError: (e) => report('transport', e),
  }))

  function onBatch(entries: LogEntry[], droppedSinceLast: number): void {
    // The batcher counts dropped entries and resets on read; the store counts pruned batches
    // and never resets, so take its delta. Two units: reported side by side, never summed.
    const prunedDelta = Math.max(0, store.prunedCount() - reportedPruned)
    reportedPruned += prunedDelta
    const batch: BatchFrame = { t: 'batch', id: ulid(), entries }
    if (droppedSinceLast > 0) batch.droppedSinceLast = droppedSinceLast
    if (prunedDelta > 0) batch.prunedBatchesSinceLast = prunedDelta
    // `always` keeps a copy before the wire; otherwise the store is only for what cannot go
    // now, and anything of ours already in it takes precedence so replay stays oldest first.
    if (closed || mode === 'always' || stored || !offer(batch, false)) {
      keep(batch)
      drain()
      return
    }
  }

  /** `transport.send` plus the bookkeeping a successful send implies. */
  function offer(batch: BatchFrame, fromStore: boolean): boolean {
    if (!transport.send(batch)) return false
    sendRetryDelay = SEND_RETRY_DELAY_MS
    sent.set(batch.id, { batch, fromStore })
    return true
  }

  /** Every write to the store goes through here, so the hot-path flag cannot drift. */
  function keep(batch: BatchFrame): void {
    store.push(batch)
    stored = true
  }

  function onHello(h: HelloFrame): void {
    // The transport clamps these already; clamping again is cheap, and a zero here would
    // stall the batcher for the process's lifetime.
    ackWindow = sane(h.ackWindow, HELLO_DEFAULTS.ackWindow)
    batcher.setLimits({ maxEntriesPerBatch: sane(h.maxEntriesPerBatch, HELLO_DEFAULTS.maxEntriesPerBatch) })
  }

  function onState(s: TransportState): void {
    if (s !== 'open') return
    retryNotBefore = 0 // a fresh connection is reason enough to offer a nacked batch again
    drain()
  }

  function onAck(id: string): void {
    sent.delete(id)
    store.ack(id) // a no-op when the batch was never stored
    drain() // an ack frees a window slot
  }

  function onNack(f: NackFrame): void {
    const rec = sent.get(f.id)
    sent.delete(f.id)
    if (!f.retryable) {
      store.ack(f.id) // a permanent rejection: retrying it forever would block everything behind it
      return
    }
    if (rec !== undefined && !rec.fromStore) keep(rec.batch)
    else {
      store.release(f.id)
      stored = true
    }
    retryNotBefore = Date.now() + NACK_RETRY_DELAY_MS
    scheduleRetry(NACK_RETRY_DELAY_MS)
  }

  /**
   * One pending nudge, so a nacking gateway is retried on a timer rather than in a loop. A
   * request made while a timer is already armed is dropped rather than merged, in either order:
   * a 2s nack floor requested first simply outlasts a later 50ms request, and a nack requested
   * while a 50ms timer is armed is dropped but still enforced, because the early `drain()` finds
   * the floor ahead of it and re-arms for the remainder. So a nudge means "as soon as the floor
   * allows", not "shortly".
   */
  function scheduleRetry(delayMs: number): void {
    if (closed || retryTimer !== undefined) return
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      drain()
    }, Math.max(0, delayMs))
    retryTimer.unref?.()
  }

  /** Sends stored batches oldest first, up to the free ack window. Event-driven: never a spin. */
  function drain(): void {
    if (closed || draining || transport.state() !== 'open') return
    const wait = retryNotBefore - Date.now()
    if (wait > 0) {
      // A later nack can push the floor past the pending timer, so re-arm for the remainder:
      // without this the store waits for an unrelated event that a quiet gateway never sends.
      scheduleRetry(wait)
      return
    }
    draining = true
    try {
      for (;;) {
        const free = ackWindow - transport.inFlight()
        if (free <= 0) return
        const claimed = store.claim(free)
        if (claimed.length === 0) {
          // Nothing claimable and nothing of ours outstanding: our work is done, so live
          // batches may go straight to the wire again without overtaking anything.
          if (transport.inFlight() === 0) stored = false
          return
        }
        for (let i = 0; i < claimed.length; i++) {
          const batch = claimed[i]
          if (offer(batch, true)) continue
          // Normally unreachable, read out of ws 8.23.0 rather than assumed. `send` throws
          // only when readyState is CONNECTING, which `transport.send`'s own OPEN check
          // excludes; a non-OPEN readyState and a full ack window cannot arise inside this
          // synchronous loop; and the duplicate-id refusal needs an unclaimed row whose id is
          // still pending, which nothing produces (`storeInFlight` writes only when closing or
          // when the stream is down, and `shutdown()` sets `closed` before calling it, so no
          // drain follows). One real window remains: readyState CLOSING, which ws holds until
          // the closing handshake completes — up to its 30s close timeout — while the
          // transport still reports `open`. So hand back every claim we cannot honour,
          // remember the work, and ask for another attempt; otherwise these rows sit
          // unclaimable until the claim expires (`staleClaimMs`, 60s by default) and nothing
          // else is guaranteed to wake the drain.
          for (let j = i; j < claimed.length; j++) store.release(claimed[j].id)
          stored = true
          scheduleRetry(sendRetryDelay)
          sendRetryDelay = Math.min(SEND_RETRY_MAX_MS, sendRetryDelay * 2)
          return
        }
        if (claimed.length < free) return // the store had nothing more to give
      }
    } finally {
      draining = false
    }
  }

  /** Waits for the store to empty and every sent batch to be acked, or for the deadline. */
  async function settle(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (stored || transport.inFlight() > 0) {
      if (Date.now() >= deadline) return
      await delay(SETTLE_POLL_MS)
      drain()
    }
  }

  /**
   * A batch the gateway has not acked is only durable once it is stored. One sourced from the
   * store already is; one sourced from memory is lost on exit, which is exactly the SIGTERM
   * case the spool exists for.
   */
  function storeInFlight(final: boolean): void {
    // On a healthy stream the ack is still coming, and `on-failure` promises the disk stays
    // untouched; only a last chance (closing, or a stream that is down) earns a write.
    if (!final && transport.state() === 'open') return
    for (const batch of transport.inFlightBatches()) {
      const rec = sent.get(batch.id)
      if (rec?.fromStore === true) {
        // Its row exists but is claimed by a process that is about to exit. Hand it back, or
        // the next one waits out the claim expiry before replaying it.
        if (final) store.release(batch.id)
        continue
      }
      keep(batch)
      if (rec !== undefined) rec.fromStore = true // so a late ack deletes the row we just wrote
    }
  }

  async function shutdown(): Promise<void> {
    batcher.close() // cuts whatever is queued through onBatch
    drain()
    await settle(CLOSE_TIMEOUT_MS)
    closed = true
    if (retryTimer !== undefined) clearTimeout(retryTimer)
    retryTimer = undefined
    storeInFlight(true) // before close(), which forgets the transport's pending batches
    await transport.close()
    store.close()
    // Last, and outside the drain: leaves the terminal as we found it.
    try {
      view.close()
    } catch {
      // Closing is already best effort by this point.
    }
  }

  /** Builds, redacts and queues one entry. Only `accept` calls it, and only inside a try. */
  function enqueue(raw: RawEntry, dims?: Record<string, unknown>): void {
    const entry: LogEntry = {
      ts: timestamp(raw.ts),
      level: isLevel(raw.level) ? raw.level : 'info',
      msg: typeof raw.msg === 'string' ? raw.msg : String(raw.msg ?? ''),
    }
    if (typeof raw.kind === 'string' && (KINDS as readonly string[]).includes(raw.kind)) entry.kind = raw.kind as Kind
    const merged = mergeDims([baseDims, dims, raw.dims], (e) => report('dims', e))
    if (Object.keys(merged).length > 0) entry.dims = merged
    if (raw.meta !== undefined) {
      // Redaction and truncation happen here, before the queue, so no secret ever reaches
      // the network or the disk. The Express middleware relies on this pass for the custom
      // `redactKeys` (it applies only the defaults to request bodies), so every entry's `meta`
      // must keep going through `redactBody` here.
      const meta = truncateJson(redactBody(raw.meta, { redactKeys: opts.redactKeys }))
      if (meta !== undefined) entry.meta = asRecord(meta)
    }
    // After redaction and truncation, before the queue: the terminal shows exactly
    // what the gateway will store, and no secret can reach the screen either.
    try {
      view.write(entry)
    } catch (e) {
      report('console', e)
    }
    // The console first, then the send threshold. That order is what makes
    // `level: 'info'` with `DEBUG=7` useful — noisy debug on the terminal while the
    // archive stays clean. Filtering before the print would have the two settings fight
    // instead of compose.
    //
    // Not counted as a drop: `droppedSinceLast` means "the queue overflowed and lines
    // were lost", which an operator should act on, and folding a configured filter into
    // it would make that number meaningless.
    if (!allows(remote.send !== undefined ? parseLevel(remote.send) : sendThreshold, entry.level)) return
    batcher.push(entry)
  }

  return {
    console: view,
    report,
    accept(raw, dims) {
      try {
        enqueue(raw, dims)
      } catch (e) {
        // A hostile `msg.toString`, dimension getter or proxy must cost the entry, never the
        // caller's request. Reachable through createSink(), where a foreign logger built the record.
        report('accept', e)
      }
    },

    mergeChildDims: (parent, extra) => mergeDims([parent, extra], (e) => report('dims', e)),

    async flush() {
      if (closing !== undefined) {
        await closing
        return
      }
      batcher.flush()
      drain()
      await settle(FLUSH_TIMEOUT_MS)
      storeInFlight(false)
    },

    close() {
      if (closing === undefined) closing = shutdown()
      return closing
    },
  }
}

/** `owned` is false for a child: it shares the pipeline and must not be able to close it. */
function wrap(
  core: LoggerCore,
  dims: Record<string, string>,
  owned: boolean,
  headerAllowlist: string[] | undefined,
): Logger {
  // The call's own dimensions travel on the entry so that merging them — the one step that can
  // run a caller's getter — happens inside `accept`, where nothing escapes.
  const emit = (level: string, msg: string, o?: LogOptions): void => {
    core.accept({ level, msg, dims: o?.dims, meta: o?.meta, kind: o?.kind }, dims)
  }
  /**
   * Formatting runs a caller's `toString`, so it is guarded here rather than inside
   * `accept`: an argument that cannot be rendered costs the entry and is reported,
   * and never reaches the application's own code path.
   */
  const composed = (msg: unknown, rest: unknown[]): { text: string; options?: LogOptions } | undefined => {
    try {
      return compose(msg, rest)
    } catch (e) {
      core.report('format', e)
      return undefined
    }
  }
  const log = (level: string, msg: unknown, ...rest: unknown[]): void => {
    const c = composed(msg, rest)
    if (c !== undefined) emit(level, c.text, c.options)
  }
  // `kind` is the middleware's to set: the level methods drop it, so an ordinary call never produces one.
  const plain = (level: string) => (msg: unknown, ...rest: unknown[]): void => {
    const c = composed(msg, rest)
    if (c === undefined) return
    emit(level, c.text, c.options === undefined ? c.options : { dims: c.options.dims, meta: c.options.meta })
  }
  const self: Logger = {
    log,
    debug: plain('debug'),
    info: plain('info'),
    warn: plain('warn'),
    error: plain('error'),
    fatal: plain('fatal'),
    child: (o) => wrap(core, core.mergeChildDims(dims, o?.dims), false, headerAllowlist),
    task: (taskId, extra) =>
      wrap(core, core.mergeChildDims(dims, { task_id: String(taskId), ...extra }), false, headerAllowlist),
    job: (taskId, extra) =>
      wrap(core, core.mergeChildDims(dims, { task_id: String(taskId), ...extra }), false, headerAllowlist),
    expressMiddleware: (o) => createExpressMiddleware(self, { ...o, headerAllowlist }, core.console),
    mcpCall: (c) => recordMcpCall(self, c),
    wrapMcpTool: (tool, handler, o) => wrapMcpTool(self, tool, handler, o),
    wrapMcpClient: (call, o) => wrapMcpClient(self, call, o),
    instrumentWs: (server, o) => createWsInstrumentation(self, server, o, core.console),
    instrumentWsClient: (socket, o) => createWsClientInstrumentation(self, socket, o, core.console),
    time: timePhase,
    phase: startPhase,
    printLine: (text) => {
      try {
        core.console.raw(String(text))
      } catch {
        // A console that cannot print must not break the caller.
      }
    },
    flush: () => core.flush(),
    close: owned ? () => core.close() : () => Promise.resolve(),
  }
  return self
}

const OPTION_KEYS = ['dims', 'meta', 'kind']

/**
 * Reads a variadic call. A trailing plain object whose keys are all option names is taken as
 * options; everything else is a message part, joined with a space. The ambiguous case — an
 * object argument — resolves to "message part", which is what a local console logger did with
 * it, so existing call sites keep printing what they printed.
 */
function isOptions(v: unknown): v is LogOptions {
  if (v === null || typeof v !== 'object' || Array.isArray(v) || v instanceof Error) return false
  // A proxy can throw from its own key enumeration; that only means "not options".
  let keys: string[]
  try {
    keys = Object.keys(v)
  } catch {
    return false
  }
  return keys.length > 0 && keys.every((k) => OPTION_KEYS.includes(k))
}

function compose(msg: unknown, rest: unknown[]): { text: string; options?: LogOptions } {
  if (rest.length === 0) {
    // The common single-argument call: no array work, and a string is not re-stringified.
    return { text: typeof msg === 'string' ? msg : formatArg(msg) }
  }
  const last = rest[rest.length - 1]
  const options = isOptions(last) ? last : undefined
  const parts = options === undefined ? rest : rest.slice(0, -1)
  const head = typeof msg === 'string' ? msg : formatArg(msg)
  const text = parts.length === 0 ? head : head + ' ' + parts.map(formatArg).join(' ')
  return { text, options }
}

export function createLogger(opts: LoggerOptions): Logger {
  return wrap(createCore(opts), {}, true, opts.headerAllowlist)
}

/* ---------------------------------------------------------------------------
 * The process-wide logger.
 *
 * A worker's job id is known at the top of a loop while the lines come from components
 * several calls down, and `uploadAvailability(propertyId)` has no business taking a
 * logger parameter. Those functions call `get()` instead.
 * ------------------------------------------------------------------------ */

let globalLogger: Logger | undefined

/** What `get()` returns before `init()`. Accepts every call, counts them, and says so
 *  once on stderr. Throwing would take a worker down at its first log line for a mistake
 *  made at startup, and discarding in silence is the failure this client exists to
 *  prevent. */
function unconfigured(): Logger {
  let said = false
  const note = (): void => {
    if (said) return
    said = true
    try {
      process.stderr.write(
        '[logerhub] a log call was made before init(); entries are being discarded. ' +
          'Call init({ url, apiKey, service, env }) at startup.\n',
      )
    } catch {
      // A stderr that will not take the line changes nothing about the advice.
    }
  }
  const noop = (): void => note()
  const self: Logger = {
    log: noop,
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    fatal: noop,
    child: () => self,
    task: () => self,
    job: () => self,
    flush: async () => {},
    close: async () => {},
    expressMiddleware: () => (_req, _res, next) => next(),
    mcpCall: noop,
    wrapMcpTool: ((_tool: string, handler: unknown) => handler) as Logger['wrapMcpTool'],
    wrapMcpClient: ((handler: unknown) => handler) as Logger['wrapMcpClient'],
    instrumentWs: () => () => {},
    instrumentWsClient: () => () => {},
    time: <T,>(_name: string, fn: () => T) => fn(),
    phase: () => () => {},
    printLine: noop,
  }
  return self
}

const UNCONFIGURED = unconfigured()

/**
 * Create the process-wide logger, once, and return it.
 *
 * Called twice without `replace`, the first logger is kept and the second call reported.
 * Two modules both initialising is a mistake, and the harmful resolution is the other one:
 * closing a live logger out from under whatever already holds it drops the lines in its
 * queue.
 */
export function init(opts: LoggerOptions & { replace?: boolean }): Logger {
  const { replace, ...rest } = opts
  if (globalLogger !== undefined && !replace) {
    try {
      ;(rest.onError ?? (() => {}))(new Error('logerhub init() was called twice; the first logger is still in use'))
    } catch {
      // A reporting callback that throws does not get to break initialisation.
    }
    return globalLogger
  }
  const previous = globalLogger
  globalLogger = createLogger(rest)
  if (previous !== undefined) void previous.close()
  return globalLogger
}

/** The process-wide logger, or a loud no-op if `init()` has not been called. */
export function get(): Logger {
  return globalLogger ?? UNCONFIGURED
}

/** Close the process-wide logger and forget it. Safe when there is none. */
export async function close(): Promise<void> {
  const logger = globalLogger
  globalLogger = undefined
  if (logger !== undefined) await logger.close()
}

/**
 * A handle for one unit of work, on the process-wide logger.
 *
 * Not a new type — the child logger that already existed, with the dimension filled in.
 * Declaring the outcome stays the job's own `meta.task`, because only the job knows it.
 */
export function task(taskId: unknown, dims?: Record<string, string>): Logger {
  return get().task(taskId, dims)
}

/** `job` reads better in a worker loop, `task` matches the field and the console's page. */
export const job = task
