# @leviathan.systems/logerhub-client

One logger for Express and WebSocket services: it prints to your terminal and streams to a LogerHUB gateway in the same call. When the gateway is unreachable it spools to a local SQLite file, so an outage costs delay rather than lost logs.

## Install

```bash
npm install @leviathan.systems/logerhub-client
```

Requires **Node 24 or newer** (the spool uses the built-in `node:sqlite`). Both ESM (`import`) and CommonJS (`require`) are supported, with TypeScript declarations for each. The only runtime dependency is `ws`.

## Quick start

```js
import express from 'express'
import { createLogger } from '@leviathan.systems/logerhub-client'

const log = createLogger({
  url: process.env.LOGGUBER_URL,     // wss://logs.example.com/v1/stream
  apiKey: process.env.LOGGUBER_KEY,
  service: 'office-api',
  env: 'production',
  spool: { dir: '/var/lib/office-api/logguber' },
})

const app = express()
app.use(express.json())

app.use(log.expressMiddleware({
  // Runs when the response finishes, so req.user is already populated.
  resolveDims: (req) => ({
    company_id: req.user?.companyId,
    user_id: req.user?.id,
    api_key_id: req.apiKey?.id,
  }),
}))
```

The middleware writes one `kind: 'request'` entry per HTTP request, carrying method, matched route pattern (never the raw path, so cardinality stays bounded), status, duration, request id and the redacted headers. The `resolveDims` values are what per-client usage counts are derived from. Values that are not strings (including `undefined`) are left out of the entry.

Mount it after your body parser and after any middleware that populates `req.user`, though dims are read at the end of the request so ordering only matters for body capture. Use `ignore: (req) => req.path === '/healthz'` to skip a request entirely.

Plain logging works too:

```js
log.info('invoice sent', { dims: { company_id: '42' }, meta: { invoiceId: 'inv_1' } })
log.error('payment failed', { meta: { orderId } })
const child = log.child({ dims: { company_id: '42' } })
```

Every log method takes extra arguments, which are joined into the message. An `Error` contributes its stack, so `log.error('charge failed:', err)` keeps the stack instead of dropping it:

```js
log.info('order', { sku: 'A1', qty: 2 })   // → 'order {"sku":"A1","qty":2}'
log.error('charge failed:', err)           // → 'charge failed: Error: ...\n    at ...'
```

A trailing object whose only keys are `dims`, `meta` and/or `kind` is read as options rather than as part of the message. Any other object is message content, so `log.info('order', { sku: 'A1' })` logs the object and does not silently become metadata.

Other constructor options: `dims` (stamped on every entry), `batch` (`maxEntries`, `maxMs`, `maxQueue`), `backoff` (`baseMs`, `maxMs`), `headerAllowlist`, `redactKeys`, `console`, `onError`.

## Local console output

The client can also be the terminal logger, so one call both prints locally and streams to the gateway. It is off by default — a logging library should not write to your stdout uninvited:

```js
const log = createLogger({
  // ...
  console: {
    enabled: true,
    level: 'debug',     // local floor; the gateway still receives everything
    output: 'stdout',   // 'stderr' for any process whose stdout is a protocol stream
    pending: true,      // redraw in-flight requests at the bottom of the terminal (TTY only)
    file: './log/logfile.log',   // also append the uncoloured line
  },
})
```

Lines are printed **after** redaction, so a secret cannot reach the screen either.

`color` defaults to whether the stream is a TTY and can be forced either way; `NO_COLOR` always wins.

`pending` is different: it draws the in-flight block by moving the cursor, which only means anything on a real terminal, so it is **ignored unless stdout is a TTY** — whatever `color` says. Under PM2, systemd, Docker or any redirect, stdout is a file and the block stays off, because cursor movement written into a file does nothing and every redraw would stack another copy of the block instead of replacing it. You get plain finished lines there, which is what a log file should hold anyway.

Two layouts, both fixed (they are pinned by tests, because people read them):

```
2026-11-24 11:13:44 INFO  [index.js]: cache warmed
11:13:44     +4ms GET     [APR] [a1b2c3d4] /users/1 from 127.0.0.1 app:OFF ip-exc user:42 — 200 (cached)
11:13:44     +0ms GET     [a1b2c3d4] /users/1 from 127.0.0.1 — pending...
```

On request lines the duration column shows server time then transit time, `12ms+3ms`, so a slow response reads as slow code or slow delivery at a glance. Set `timing` to choose:

- `timing: 'split'` (default): `12ms+3ms`. The column is wider than the original. A request with no first byte observed (aborted before any write) falls back to the total, `+15ms`, in the same column.
- `timing: 'total'`: the original single `+15ms` layout, byte for byte, as shown above. This is the one-word way back if you compare lines against a logger with that layout.

App-reported phases (`logger.time`) are not drawn on the line; read them in the gateway.

The non-request label defaults to the entry script's filename, then to the service name; set `label` to override it.

### Decorating the request line

Four keys in `meta.http` are reserved, and the console renders them. They are ordinary metadata too, so the gateway stores them and you can search on them:

| Key | Renders as |
|---|---|
| `auth: { type, cached }` | the `[APR]` tag — letters that ran are coloured (purple cached, red live), the rest dimmed |
| `tags: { app: 'OFF' }` | ` app:OFF`; a value of `true` renders as a bare word, so one ordered record controls the whole sequence |
| `flags: ['ip-exc']` | ` ip-exc` |
| `note: 'cached'` | ` (cached)` |

Supply them from `resolveMeta`, which runs when the response finishes:

```js
app.use(log.expressMiddleware({
  pending: true,
  captureIp: true,
  requestId: (req) => req.id,          // reuse an id you already assigned
  resolveMeta: (req, res) => ({
    auth: res.authType ? { type: res.authType, cached: Boolean(res.authCached) } : undefined,
    tags: { app: req.app_id_prefix, 'ip-exc': req.ip_exception || undefined, user: req.userid },
  }),
  note: (req, res) => res.authReason,
  ignore: (req) => req.path === '/metrics' || req.path === '/internal/log',
}))
```

`resolveMeta` cannot overwrite the measured fields (`status`, `duration_ms`, `server_ms`, `transit_ms`, `method`, `route`, `request_id`): usage counts are derived from those. The tag letters are configurable with `authTagLetters` and `authTagAlways` on the `console` options.

`captureIp` is off by default, because an IP is personal data. With it on, `trustProxyHops` says how many of your own proxies to trust; the chain is read from the right, since a client can append to `x-forwarded-for`.

A request is flagged `preflight` in `meta.http.flags` when it is a CORS preflight: the method is `OPTIONS` and both an `Origin` and an `Access-Control-Request-Method` header are present. A bare `OPTIONS` without them is not flagged. Preflights are counted in request totals and latency percentiles like any other request, and a `flags` array from `resolveMeta` is merged with the flag rather than replaced.

## Phase timings

Every request line splits `duration_ms` into `server_ms` (until the first response byte leaves) and `transit_ms` (first byte to finish). To say where the server time went, wrap the work in `logger.time`. It needs no request object, so it works from any depth of the call stack:

```js
// repo/users.js: knows nothing about Express
export const findUser = (id) => log.time('db', () => db.query('select ...', [id]))

app.get('/users/:id', async (req, res) => {
  res.json(await findUser(req.params.id))
})
```

The phases land in `meta.http.timings` (`{ db: 18.4 }`), which the console draws as a waterfall. `logger.time` returns whatever the callback returns (promises included) and rethrows its errors. For code that does not fit a callback, `logger.phase` returns a function that stops the clock, once:

```js
const done = log.phase('render')
try { renderPage() } finally { done() }
```

- The same name recorded twice adds up. A request keeps at most 16 distinct phases, and names are cut to 64 characters. `server` and `transit` are reserved and ignored.
- Outside a request, `time` runs the callback and records nothing. A child logger records into the same request.
- `timings` is absent when nothing was recorded. If `resolveMeta` also returns a `timings` map, the two merge and a recorded phase wins a clash on the same key.
- Phases are self-reported totals, not a partition of server time. Concurrent phases can sum to more than the wall-clock, and time you did not wrap simply is not listed.
- `timings` never contains `server` or `transit`; those stay separate fields so the waterfall adds up.

The first-byte mark lands at your application's first write even behind `compression`, because compression flushes headers (through `writeHead`) before it compresses anything. Gzip time therefore mostly lands in `transit_ms`, not `server_ms`.

## MCP tool calls

An MCP tool call is a request/response exchange with a name, arguments, a result and a failure
mode, so it is recorded as its own structured kind — `kind: 'mcp'` — and the console gives it the
same treatment HTTP requests get. No MCP SDK is involved: these wrap your own function, so a
hand-rolled server works exactly like one built on `@modelcontextprotocol/sdk`.

**The server side** — the calls this process serves:

```js
server.setRequestHandler(CallToolRequestSchema, log.wrapMcpTool(
  'search_issues',
  async (req) => doSearch(req.params.arguments),
  {
    server: 'atlas-tools',
    resolveDims: (req) => ({ user_id: req.params._meta?.user }),
    capture: 'always',        // 'never' | 'on-error' | 'always' (default)
  },
))
```

**The agent side** — the tools this process uses:

```js
const callTool = log.wrapMcpClient(client.callTool.bind(client), { server: 'atlas-tools' })
await callTool({ name: 'search_issues', arguments: { query: 'disk full' } })
```

Both record one entry per completed call: `role` (`server` or `client`), `tool`, `server`,
`call_id`, `duration_ms`, `ok`, and the arguments and result. A result carrying `isError: true` —
the MCP convention for an in-band tool error — counts as a failure, as does a thrown error, which
is recorded as its name and message. Phases reported with `log.time('db', fn)` anywhere beneath
the handler land in `meta.mcp.timings` and are drawn as a waterfall in the console.

The wrapper keeps your function's own signature: a synchronous handler stays synchronous, a
promise stays the same promise, and the result or error always reaches the caller untouched. A
failure inside logging can cost the entry; it can never cost the call.

When your server dispatches tools through its own router, or you already have the timing, report
the call directly:

```js
log.mcpCall({ tool: 'search_issues', durationMs: 412, args, result })
```

Arguments and results go through the same redaction as HTTP bodies and are capped by
`maxBodyBytes` (default 8192). Capture defaults to `always` here, unlike HTTP bodies: call volume
is far lower and the arguments are most of the record.

Search them with `kind:mcp`, `tool:search_issues`, and `duration:>500` — the duration field is
shared with HTTP on purpose.

### On a stdio MCP server, log to stderr

```js
const log = createLogger({ /* ... */, console: { enabled: true, output: 'stderr' } })
```

A stdio MCP server's **stdout is the protocol stream**. One log line written there and every
JSON-RPC frame after it is malformed. `output: 'stderr'` is the only safe setting for that
process, and it is not detected automatically: a process cannot tell a pipe from a terminal, and
guessing wrong either way is worse than saying which you have. Over HTTP or SSE, stdout is fine.

## WebSocket traffic

### Connections your service accepts

`instrumentWs` logs a `ws` server's connections. It returns a function that detaches it:

```js
import { WebSocketServer } from 'ws'

const wss = new WebSocketServer({ server })
log.instrumentWs(wss, {
  messages: 'meta',          // 'none' (default) | 'meta' | 'payload'
  resolveDims: (req) => ({ company_id: companyFromToken(req) }),
  ignore: (req) => req.url === '/internal',
  pending: true,             // show open connections in the in-flight block
  captureIp: true,           // off by default: an IP is personal data
})
```

### Connections your service makes

The other half of the picture. A service that *consumes* a WebSocket — a market feed, another service's event stream — had no record of that connection at all:

```js
const socket = new WebSocket('wss://feed.example.com/v1')
log.instrumentWsClient(socket, { messages: 'meta', dims: { feed: 'prices' } })
```

Pass it the socket as soon as you have one. A socket that is **already open** is handled: its open entry is written immediately, because `open` does not fire twice and a close with no open would be unbalanced.

There is no incoming request on this end, so `dims` and `connectionId` are values rather than functions of one. `url` labels the connection; without it the socket's own url is used, reduced to host and path — never the query string, which is a common place to put a token.

### What gets recorded

One entry per connection open, close and error, all with `kind: 'ws'` under `meta.ws`:

| Field | On | What it is |
|---|---|---|
| `event` | every | `open`, `message`, `close` or `error` |
| `role` | every | `server` (accepted) or `client` (dialled) — the same word, meaning the same thing, as `meta.mcp.role` |
| `connection_id` | every | ties a connection's entries together |
| `path` | every | the request path, or the dialled url's host and path |
| `duration_ms` | close, error | how long the socket was open |
| `code`, `reason` | close | the close code and its reason |
| `messages_in`, `messages_out` | close | frames each way, counted by the socket itself — so they are right even with `messages: 'none'` |
| `query` | open, close, error | the handshake url's query string, redacted |
| `direction`, `bytes`, `binary` | message | per frame |
| `payload` | message | only under `messages: 'payload'`, redacted and size-capped |

`query` rides the connection's own entries and not each frame: it belongs to the connection, and a chatty socket is exactly where paying for it per frame would hurt. It goes through the same two redaction passes an HTTP query does — by key, so `?token=` arrives `[redacted]`, and by url value, so `?redirect=https://app/cb?code=…` is cut back to its path. `path` never carries the query either way, because a path with a query on it is a different string per connection, which is what makes per-path grouping useless. Turn it off with `query: false`.

Every entry also carries whatever dimensions the logger carries, including `instance` — so a socket is attributable to the replica that served it without any ws-specific configuration. See [Instance identity](#instance-identity) below.

`messages: 'meta'` adds an entry per frame with its size and direction; `payload` also captures the body, redacted and capped by `maxPayloadBytes` (default 2048) — and only when it parses as JSON, since nothing else can be redacted by key.

**Frame entries are logged at `debug`**, one per frame in each direction, while open, close and error are `info`. On a chatty socket that is a large multiple of your request volume, so there are two ways to stop them reaching the gateway:

```js
log.instrumentWs(wss, { messages: 'none' })   // never recorded — nothing is built or redacted
createLogger({ /* ... */, level: 'info' })    // recorded, then filtered before the queue
```

The first is cheaper and the second keeps them available to the local console. Note that **nothing else reaches them**: this instrumentation writes through the native `log()`, so no `logging`-style handler, no `console` setting and no `DEBUG` value can filter what it sends. Only `level` / `LOGERHUB_LEVEL` can.

Outbound frames are counted by wrapping `send`, because `ws` emits no event for them. The original is always called: the instrumentation never replaces your own listeners, and a failure to log never stops a frame or breaks a socket.

### Finding them

```
kind:ws                       every socket line
connection:c0ffee12           one connection, from open to close
event:close code:1006         sockets that died without a close frame
event:close code:>=4000       your own application close codes
role:client                   connections this service dialled
direction:out                 frames it sent
path:/feed duration:>3600000  sockets on /feed open longer than an hour
```

`code:` is numeric, so `>=` and `<` work. `duration:` spans HTTP requests, MCP calls and sockets, which is why the field has the same name under all three.

The console's **WebSockets** page reassembles connections from these entries — one row per socket, with its close code named, plus a breakdown of close codes and per-path totals. The connection count in its header is exact (counted at ingest, so a socket still open is counted); the table is built from a sample of the newest lines and says so.

## One global client, then a handle per job

For a worker fleet, where the job's id is known at the top of a loop while the lines come
from components several calls down that have no business taking a logger parameter:

```js
import * as logerhub from '@leviathan.systems/logerhub-client'

logerhub.init({ url: 'wss://logs.example.com/v1/stream', apiKey: 'lgb_live_…',
                service: 'ota-sync', env: 'prod', spool: { dir: '/var/lib/ota-sync/logerhub' } })

const job = logerhub.task(workItemId)        // or logerhub.job(...) — same function
job.info('Starting work item', { meta: { param } })
```

```js
// a component with no logger parameter, which is the point
export function uploadAvailability(propertyId) {
  logerhub.get().info(`Upload Availability for Property = ${propertyId}`)
}
```

`task()` adds no type — it is `child({ dims: { task_id } })` with the dimension filled in,
and declaring the outcome stays the job's own `meta.task`. `log.task(id)` does the same
from an explicit logger.

`init()` called twice keeps the first logger and reports the second: closing a live one out
from under whatever already holds it would drop the lines in its queue. Pass
`replace: true` if you mean it. A log call made *before* `init()` is discarded with one
line on stderr — throwing would take a worker down at its first log line for a startup
mistake, and discarding quietly is the failure this client exists to prevent.

**`get()` reaches the client, not the current job.** A component calling it writes a line
with no `task_id`, so it will not appear in that job's row. Pass the handle down, or keep
it in an `AsyncLocalStorage` of your own.

## Console verbosity, from the environment

```bash
DEBUG=6 node worker.js        # info and higher on the terminal
DEBUG=7 node worker.js        # everything
```

The syslog scale — 0 emerg … 7 debug, higher meaning more output — because it is the only
standard one. Names work too. **Only the terminal is filtered; the gateway still gets every
line.**

`5` excludes info, because syslog's `5` is `notice` and it ranks that above `info`. Use `6`.

**`DEBUG` is not this library's variable.** Half the ecosystem sets it as a boolean, so
only an unambiguous level is accepted from it — a name, or a number from 2 to 7. Anything
boolean-looking (`true`, `1`, `off`, …) is treated as somebody else's and leaves the console
alone. `LOGERHUB_CONSOLE_LEVEL` takes any value including the booleans, because that name
can only be ours, and is checked first.

`console: { enabled: false }` or `{ level: 'warn' }` in code beats the environment.

## Choosing what reaches the gateway

Separate from the console, and heavier. It does **not** suppress local output — the
console is written first and this filter runs after, so the two compose. What it means is
that a line below the threshold is never stored, with no second copy anywhere to go back
to.

```js
createLogger({ /* ... */, level: 'info' })   // or level: 6
```

```bash
LOGERHUB_LEVEL=info node worker.js
```

`DEBUG` is deliberately **not** read for this one — a variable half the ecosystem sets must
not decide what this process keeps. The default sends everything, because a logging client
should not quietly decide what is not worth keeping, and a line this filter drops is **not**
counted in `droppedSinceLast`: that number means the queue overflowed, which is worth acting
on.

The two compose, which is the useful part:

```bash
LOGERHUB_LEVEL=info DEBUG=7 node worker.js   # all of it locally, info and up archived
```

### Set from LogerHUB

Both levels can also be set centrally, per service, on the console's **Services** page
(**Log levels**). A level set there **wins** over everything on the host — the `level` and `console` options,
`LOGERHUB_LEVEL`, `LOGERHUB_CONSOLE_LEVEL` and `DEBUG` — and every host of the service
follows it within a second, without a restart. "Set on the host" hands a level back.

- The levels arrive when the client connects and whenever they change; the process keeps
  them across reconnects and outages. A restarted process starts from its own settings
  until it connects.
- A send level applies to lines logged from then on; lines already queued are still sent.
- A print level turns printing on at that level even where the host had it off. Printing
  turned on this way goes to stderr unless the host chose an output itself, so a stdio
  protocol stream is never written to.
- Each change prints one line on stderr, and never sends it:
  `logerhub: send level info set by LogerHUB (overrides LOGERHUB_LEVEL=debug)`.
- A gateway older than this sends no levels; a client older than this ignores them.

## Grouping a job's lines with `task_id`

A worker that pulls jobs from a queue writes many lines per job, from several components
that have no idea a job exists. Set `task_id` as a dimension and every one of those lines
becomes a row on the console's **Tasks** page, with when the job started, when it ended,
how long it took, and what went wrong.

```js
const job = log.child({ dims: { task_id: String(workItemId) } })
job.info('Starting work item', { meta: { param: 3557898 } })
// ... the components beneath it log through `job`
job.info('Finished Task', { meta: { result: 0 } })
```

Any dimension groups in the explorer; `task_id` is the one the console builds a page and a
one-click link around. **Started** and **Ended** there are the first and last line logged
under the id — for a worker that logs a start and a finish, those are the job's own bounds.

`trace_id` works identically and is the one to reach for when the work crosses services: a
trace spans services, a task is one unit of work's own lines. Both appear in the
inspector's **Related** tab, which links from any line to all the others sharing it.

Two things make a task row much more useful:

- **Send the component name.** It shows up in the Tasks page's Components column, so you
  can see which parts of the job took part. With `resolveMeta` or a plain `meta.logger`,
  `meta: { logger: 'SLMWebsiteProcessor' }`.
- **Put the outcome in `meta`, not only in the message.** `meta: { result: 0 }` on the
  finish line makes "which jobs failed" a query rather than a read.

### Saying whether a task failed

The Tasks page shows an outcome per job, and only the job can say what it was. Put it on
the finish line:

```js
const job = log.child({ dims: { task_id: String(workItemId) } })
job.info('Starting work item', { meta: { param: 3557898 } })
// ...
job.info(`Finished Task ${workItemId} with result ${result}`, {
  meta: { task: { ok: result === 0, result, duration_ms: elapsed } },
})
```

| Field | |
|---|---|
| `ok` | `true`/`false`. The one that decides the column. |
| `result` | Whatever your worker calls it — `0`, `1`, `'skipped'`. Shown beside the outcome. |
| `status` | A string alternative to `ok`; `ok`/`success`/`succeeded` read as success, anything else as failure. |
| `duration_ms` | The job's own measure, preferred over the gap between its first and last line. |

**Not log level.** A worker that logs `Finished Task 10464854 with result 1` at info level
has failed, and inferring the outcome from levels would call it a success — the same
substitution this project already made and fixed for HTTP, where the old success rate
counted a 500 logged at info as a win. Without a declared outcome a task reads *errored*
if any line was error-level and *“said nothing”* otherwise, never *succeeded*.

`ok:false` finds every job that reported failing, and works for MCP tool calls too.

### Showing why it failed

Log the exception and its type and message appear on the task row, instead of the row
sending you to the lines to find them:

```js
try {
  await uploadAvailability(propertyId)
} catch (e) {
  job.error('Upload Availability failed', { meta: { error: { type: e.name, message: e.message, stack: e.stack } } })
  job.info('Finished Task', { meta: { task: { ok: false, result: 1 } } })
}
```

The Tasks page reads `meta.error` into its **Why** column. A logged exception alone marks
the task *errored*, not failed — a job can throw, catch, retry and finish fine — so pair
it with `meta.task.ok`: the outcome says what happened, the exception says why.

### A job that finished but runs again

Say when the next run is due and it appears in the Tasks page's **Next run** column:

```js
job.info(`Finished Task ${workItemId} with result ${result}`, {
  meta: { task: { ok: result === 0, result, reschedule_at: nextRun.toISOString() } },
})
```

`reschedule_at` accepts an ISO timestamp, epoch milliseconds or epoch seconds;
`reschedule_s` is the alternative for a worker that only knows a delay. Kept apart from
the outcome on purpose: this run can have succeeded and another still be due.

## Instance identity

Every entry carries an `instance` dimension, so "which replica?" is answerable without
configuring anything per log site. It defaults to `os.hostname()`, which inside a container
is the container id — the thing you actually want. It is a base dimension, merged into every
entry the logger produces: requests, MCP calls, WebSocket connections and ordinary log lines
alike.

```js
createLogger({ /* ... */, instance: 'replica-7' })   // a name you choose
createLogger({ /* ... */, instance: false })          // opt out entirely
```

`resolveDims` and per-call `dims` are merged *on top* of it, so adding dimensions never
drops the instance — but a `dims.instance` you set yourself does win, deliberately. The
console's Instances page is built on this field, and a service running with
`instance: false` will not appear there.

The local terminal printer leaves it out of its lines on purpose: on your own machine the
hostname is the same on every line, so it is noise.

## Printing without streaming

`log.printLine(text)` writes a line locally and sends nothing, keeping the in-flight block intact. Use it for banners and startup notices that are not log entries.

## Redaction

Redaction runs inside the client, before anything leaves the process.

**Headers are allowlist-only.** Only these request headers are captured:

`host`, `user-agent`, `content-type`, `content-length`, `accept`, `referer`, `x-request-id`

Every other header is dropped. That is why a new auth header (`x-internal-token`, a vendor signature, anything) cannot leak by omission: it is not captured unless someone adds it. Setting `headerAllowlist` on `createLogger` replaces this list, so name every header you want — import the default to extend it rather than restating it:

```js
import { createLogger, DEFAULT_HEADER_ALLOWLIST, FORWARDING_HEADERS } from '@leviathan.systems/logerhub-client'

createLogger({ /* ... */, headerAllowlist: [...DEFAULT_HEADER_ALLOWLIST, ...FORWARDING_HEADERS] })
```

`referer` has its query string and fragment stripped (and any userinfo), and is dropped if it is not a parseable URL.

### Patterns, and the proxy headers

An allowlist entry ending in `*` is a prefix pattern. `'x-*'` takes every `X-` header, `'cf-*'` every Cloudflare one, `'*'` all of them:

```js
headerAllowlist: [...DEFAULT_HEADER_ALLOWLIST, 'x-*', 'cf-*']
```

**A pattern is a net, and a net catches things nobody thought about** — `x-*` sweeps up `x-api-key`, `x-auth-token`, `x-csrf-token`, `x-amz-security-token`, `x-functions-key` and `x-shopify-hmac-sha256` along with the forwarding chain. So a header a *pattern* matched has its value replaced by `[redacted]` if its name looks like a credential, using a wider list than bodies get: the body substrings plus `auth`, `session`, `cookie`, `bearer`, `jwt`, `otp`, `csrf`, `nonce`, `signature`, `sig`, `hmac`, `key`, `access`, `private`, `cred` and `subscription`.

`key` is on that list and deliberately *not* on the body list: `{ key: 'eu-west' }` is ordinary data, while a header named `…-key` is almost always a credential. The cost is that `x-idempotency-key` is redacted too — the right side to be wrong on, since over-redacting a header loses a debugging aid and under-redacting one publishes a secret.

**That list is a denylist guarding a wildcard, so it is structurally incomplete.** It covers the credential headers someone thought of; `x-acme-doorcode` is not one of them and a pattern will capture it. If a service cannot afford to leak a header nobody enumerated, do not give it a pattern — name its headers. That is what `FORWARDING_HEADERS` is for.

A header you name **exactly** is captured verbatim, secret-looking or not. The asymmetry is deliberate: naming `authorization` is a decision someone made and can be held to, while matching `x-*` is not, and the escape hatch has to keep working.

`FORWARDING_HEADERS` is the named alternative to a pattern — what a proxy or CDN adds about the caller, each header listed rather than matched:

`x-forwarded-for`, `x-forwarded-host`, `x-forwarded-proto`, `x-forwarded-port`, `x-forwarded-prefix`, `x-real-ip`, `forwarded`, `via`, `cf-connecting-ip`, `cf-connecting-ipv6`, `cf-ipcountry`, `cf-ray`, `cf-visitor`, `cf-worker`, `true-client-ip`, `x-amzn-trace-id`, `x-amz-cf-id`, `x-azure-ref`, `x-azure-clientip`, `fastly-client-ip`, `fly-client-ip`, `x-vercel-id`, `x-vercel-ip-country`, `x-client-ip`, `x-nf-client-connection-ip`

**It is not in the default allowlist, and the reason is not caution for its own sake.** Several of these carry the caller's IP address, and `captureIp` is off by default because an IP is personal data. Capturing `x-forwarded-for` by default would smuggle in through a header exactly what that option asks you to opt into. Opting in is one line; having it happen behind your back is not something you can undo.

**Body keys** are normalised (Unicode NFKC, lower-cased, everything except `a-z0-9` removed) and then redacted if either:

- they match exactly a default key (`password`, `token`, `secret`, `apikey`, `authorization`, `cookie`, `cvv`, `ssn`, `jwt`, `sessionid`, and similar), or
- they contain one of `password`, `secret`, `token`, `credential`, `apikey`, `privatekey`.

So `Access-Token`, `user_password_hash` and `clientSecret` are all redacted. A bare `key` is deliberately not matched. Matching applies at every depth, including inside JSON strings that parse to an object or array. Redacted values become `[redacted]`.

`redactKeys` **extends** the defaults and never replaces them; you cannot accidentally turn off `password` by passing your own list:

```js
createLogger({ /* ... */ redactKeys: ['iban', 'national_id'] })
```

To narrow rather than extend, use `allowFields` on the middleware. Only those top-level body fields are captured, and they are still redacted:

```js
app.use(log.expressMiddleware({ allowFields: ['orderId', 'status'] }))
```

**Known limit:** a key spelled with a Unicode homoglyph (for example a Cyrillic `а` in `pаssword`) is not redacted, because NFKC folds compatibility forms but not look-alike letters from other scripts. If you do not control who produces the bodies, use `allowFields` or `bodies: 'never'`.

Only parsed objects and arrays are captured. A raw `Buffer` or an unparsed string body is not, since it cannot be redacted by key. If redaction itself fails, the value is replaced by `[unredactable]` rather than passed through.

## Body capture

`bodies` on the middleware controls when request and response bodies are captured:

| Mode | Captures bodies |
|---|---|
| `never` | Never. |
| `on-error` (default) | When the response status is 400 or above. |
| `sample` | On errors, plus a fraction `sampleRate` (0 to 1, default 0) of the rest. |
| `always` | On every request. |

`always` multiplies stored volume by the size of every body, up to `maxBodyBytes` (default 8192) per body; use it for debugging, not as a default. Bodies over `maxBodyBytes` are replaced by a truncation marker.

## Query, route parameters and sizes

Every request entry also carries what the caller asked for and how big the exchange was:

| Field | What it is |
|---|---|
| `meta.http.req.query` | The query string as an object. A repeated key (`?tag=a&tag=b`) becomes an array. |
| `meta.http.req.params` | The matched route's parameters: `/users/:id` together with the `id` it matched. |
| `meta.http.req.bytes` | The request body's size, as the caller's `content-length` declared it. |
| `meta.http.res.bytes` | The response body's size, counted from the bytes written. |

`path` still has the query string stripped off it, and `route` is still the pattern — the
cardinality of per-route counts depends on both. The query lives beside them as data instead.

Values go through **two** redaction passes, because they catch different things (the same
two a WebSocket handshake query gets — one implementation, shared):

- **By key**, the same pass a body gets, so `?api_key=…` arrives as `[redacted]`.
- **By value**, for a URL. `?redirect_uri=https://app/cb?code=SECRET` is recorded as
  `https://app/cb` — scheme, host and path, the same treatment `referer` gets. A URL value is
  the one place a credential hides without a key name betraying it, and key-based redaction
  cannot see inside a string. A URL carrying nothing to remove is kept byte-for-byte, so an
  untrimmed URL can be trusted to be the whole URL.

Capture is on by default, and off when you have said request content is restricted — by
`bodies: 'never'`, or by `allowFields`, which says only these named fields may leave the
process. `query: true` or `query: false` overrides either way. (Under `allowFields` the maps are
gated rather than filtered: those names are *body* field names, and filtering a query by them
would almost always leave an empty map that reads as "nothing was sent" instead of "nothing was
allowed".) Both maps are bounded by `maxBodyBytes` and are absent, rather than empty, when there
was nothing to record.

```js
app.use(log.expressMiddleware({ query: false }))   // paths and patterns only
```

The two sizes are not measured the same way, and the difference matters when you read them:

- **Request:** declared, not measured. Measuring would mean attaching a `data` listener to the
  request stream, which puts it into flowing mode and breaks every body parser mounted after
  this middleware. A chunked upload and a `GET` therefore have no size at all, which is why the
  field is absent rather than `0`.
- **Response:** measured exactly, from the chunks themselves, so a streamed or chunked response
  is counted too. Headers are not included. The counter is installed where you mount the
  middleware, and a wrapper mounted later sits outside it: a `compression()` layer mounted
  *after* this middleware is counted by the compressed bytes it emitted, one mounted *before* it
  by the bytes your handler wrote. Mount this middleware first to measure what went on the wire,
  last to measure what your handlers produced.

## The spool

Without a `spool` option the client holds undelivered batches in memory only (bounded by `batch.maxQueue`, oldest dropped first). Pass `spool: { dir }` to keep them on disk:

```js
spool: { dir: '/var/lib/office-api/logguber', maxBytes: 268435456, maxAge: 604800000 }
```

- **Bounds:** 256 MB and 7 days by default. When either is exceeded the oldest batches are pruned.
- **Only used while the gateway is unreachable.** In the default `mode: 'on-failure'` the disk is untouched while the connection is healthy. On reconnect the spool is replayed oldest first.
- **`mode: 'always'`** writes every batch to disk before sending. That costs disk I/O on every batch and buys durability across a crash (a `SIGKILL` or OOM kill loses nothing that was batched).
- **Keep `maxAge` in step with whatever the gateway sets for Loki's `reject_old_samples_max_age`.** The design document specifies 7 days, and the gateway is not built yet, so check the value it actually ships with. If the spool keeps entries longer than Loki accepts them, a long outage replays into rejection.

Give each service its own `dir`. If the spool cannot be opened, the client reports it through `onError` and carries on in memory.

## Shutdown

```js
process.on('SIGTERM', async () => {
  await log.close()
  process.exit(0)
})
```

`await log.flush()` cuts the current batch and waits, briefly (about a second), for the gateway to acknowledge what is outstanding. `await log.close()` does that and then writes anything still unacknowledged to the spool for the next process to replay. Call `close()` on `SIGTERM`: during a rolling deploy the old process is stopped while the gateway may still hold batches it has not acked, and without `close()` those in-memory batches die with the process. (Without a configured `spool`, `close()` can only flush; there is nothing durable to write to.)

## Express 4 and 5

Both are supported and both are covered by the test suite. One normalisation to know about: an empty parsed body (`{}`) is treated as no body on both versions, because Express 4 leaves `{}` where Express 5 leaves `undefined`.

## Failure behaviour

- Nothing throws into application code: the logging calls and the middleware catch their own errors, and the original request always proceeds.
- Log calls are non-blocking: they enqueue and return.
- Internal errors go to `onError`, rate-limited per cause. Without one, the client prints at most one `console.warn` every five seconds.
- Loss is counted and reported, not silent: entries dropped from the memory queue and batches pruned from the spool are reported to the gateway on the next batch (`droppedSinceLast`, `prunedBatchesSinceLast`).
