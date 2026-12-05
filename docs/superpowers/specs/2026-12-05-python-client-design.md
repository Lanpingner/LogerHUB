# Python client — design

**Status:** awaiting approval · **Date:** 2026-12-05

## Intent

Ship ordinary log lines from Python services to a LogerHUB gateway with the same
reliability guarantees the TypeScript client gives: nothing is lost to a restart, nothing
secret leaves the process, and a logging call can neither raise into the caller nor block
it.

The protocol is not the work. A WS upgrade with `Authorization: Bearer <key>` and
`?service=&env=`, a `hello` frame carrying limits, `batch` frames answered by `ack` or
`nack{retryable}`, and a six-field entry — that is a day. The work is everything that
makes those lines trustworthy, which in the TS client is ~2,600 lines and 621 tests.

## Goals

- `log.info("…", dims={…}, meta={…})` from any Python code: a script, a Celery worker, a
  FastAPI handler. No event loop required at the call site.
- A `logging.Handler`, so an existing codebase's `logger.info(...)` calls ship without
  being rewritten.
- Batching, bounded in-memory queue, SQLite spool, reconnect with backoff, ack/nack
  handling — behaviourally the same as the TS client, including the counters that make a
  drop visible rather than silent.
- Redaction by key and by url value, before anything reaches a socket or the disk.
- `instance` on every entry by default, so the console's Instances page covers Python
  services with no per-site configuration.
- PyPI-ready packaging. Publishing stays the operator's command, not mine.

## Non-goals (this round)

Stated by the operator: **standard log lines only, not API request logs.** So none of:

- HTTP request logging, WSGI/ASGI middleware, or the `request` kind.
- The `mcp` kind, or WebSocket instrumentation.
- A live-tail consumer, or anything that reads from the gateway.
- An asyncio-native API. The background thread already works from async code; adding
  `await log.info(...)` would be a second API surface for no gain.

Each is a later increment, and the design leaves room for the first without planning it.

## Anti-goals

Things that would make this a failure even if it technically worked:

- **A logging call that raises.** Any exception from any internal path is caught and
  routed to `on_error`. A broken logger must never take the application down.
- **A logging call that blocks.** The caller enqueues and returns. Network, disk and
  retries all happen on the sender thread.
- **A line that disappears without being counted.** Dropping under pressure is allowed;
  dropping quietly is not.
- **Recursion through `logging`.** The library must never emit through the `logging`
  module, or a handler installed on the root logger makes every internal warning
  infinitely recursive. Internals report only through `on_error`, which defaults to one
  rate-limited write to `stderr`.
- **A secret on the wire or on disk.** Redaction happens on the calling thread, before
  the entry is queued.

## Constraints

- **Wire format is fixed** by `packages/shared`: levels `debug|info|warn|error|fatal`,
  kinds `request|mcp|ws`, limits 500 entries and 1 MiB per batch, ack window 8.
- **`requires-python = ">=3.10"`.** 3.9 is past end of life; 3.10 is what Ubuntu 22.04 LTS
  ships and that LTS is supported into 2027. Nothing newer than 3.10 is used, with
  `from __future__ import annotations` for the type syntax.
- **One runtime dependency:** `websocket-client`, which has no dependencies of its own.
  Python has no stdlib WebSocket client, and owning RFC 6455 masking, fragmentation and
  the close handshake is not a trade worth making for a library whose job is to not break.
- **`sqlite3` and `threading` are stdlib**, so the spool and the sender cost nothing extra.
- **Development happens in `packages/python-client/.venv`** (git-ignored, created with
  `uv venv`). The machine's active interpreter is the operator's own pyenv environment and
  is not installed into.

## Approaches considered

**1. Port the TS client's architecture, threaded.** *(chosen)* Same decomposition —
logger, batcher, spool, transport, redact — so the two clients can be read against each
other and a behavioural question has one answer. A background daemon thread owns the
socket; callers enqueue. Costs a thread and the fork hazard below.

**2. Asyncio-native.** `websockets` is already the better-maintained library and an async
client is the more natural Python shape for a socket. Rejected because the call site is
the whole point: `log.info()` is called from synchronous code in scripts, workers and
Django views, and an async client forces either `await` everywhere or a bridge back to
sync that is more fragile than the thread it replaced.

**3. A thin shim that writes to stdout for an external collector.** Cheapest by far, and
it moves the delivery guarantees to something else. Rejected because it gives up exactly
what this client is for — the spool, the ack, the "nothing lost on restart" — and because
the operator already runs a gateway that wants a direct connection.

## The design

### Module layout

`packages/python-client/src/logerhub/`

| Module | Responsibility |
|---|---|
| `protocol.py` | levels, kinds, limits, frame construction/parsing. Ported from `packages/shared`. |
| `redact.py` | key-based redaction, url-value scrubbing, safe serialisation, truncation. |
| `batcher.py` | bounded queue, batch cutting on size/count/age, drop-oldest with counters. |
| `spool.py` | SQLite spool: claim, release, complete, prune by bytes and age. |
| `transport.py` | the sender thread: connect, hello, send, ack/nack, backoff, close. |
| `logger.py` | public API: `create_logger`, `Logger`, levels, dims merge, `instance`. |
| `handler.py` | `LogerHubHandler(logging.Handler)`. |
| `console.py` | optional local echo to stderr. No in-flight block — that is a TTY feature the TS client earns from owning the terminal. |

### Public API

```python
from logerhub import create_logger

log = create_logger(
    url="wss://logs.example.com/v1/stream",
    api_key="lgb_live_…",
    service="billing",
    env="prod",
    dims={"region": "eu-west"},          # stamped on every entry
    spool="/var/lib/billing/logerhub",   # None ⇒ memory only
    instance=None,                        # None ⇒ socket.gethostname(); False ⇒ omit
    redact_keys=["x_internal"],           # extends the defaults, never replaces
    console=False,                        # echo locally to stderr
    on_error=None,                        # default: rate-limited stderr line
)

log.info("charge captured", dims={"company_id": "acme"}, meta={"amount_cents": 1200})
log.debug(...); log.warning(...); log.error(...); log.critical(...)
log.log("warn", "…")                      # wire level, explicitly
child = log.child(dims={"company_id": "acme"})
log.flush(timeout=5.0)                     # returns True if everything was acked
log.close()                                # final drain; undelivered batches go to the spool
```

**Level naming is a translation, in one place.** Python says `warning`/`critical`, the wire
says `warn`/`fatal`. Both spellings are accepted as methods (`warn`/`warning`,
`critical`/`fatal`) and both map to the wire's name. Guessing wrong in either direction is
a silent mismatch, so the mapping is a single table with a test per entry.

### The `logging` handler

```python
logging.getLogger().addHandler(LogerHubHandler(log))
```

- `levelno` → wire level, with anything between the standard levels rounding **down** to
  the nearest named one (level 25 is an `info`, not a `warn`): inventing severity is worse
  than under-reporting it.
- `record.exc_info` → `meta.error = {type, message, stack}`.
- Only `extra={"dims": …, "meta": …}` is recognised; other `extra` keys are ignored rather
  than folded into `meta`, mirroring the TS client's refusal to guess which keys are
  options. `record.name` goes to `meta.logger`.
- The handler never calls back into `logging`. See the recursion anti-goal.

### Threading and fork

One daemon sender thread, plus an `atexit` hook that flushes with a timeout and closes.
Daemon so a crashed or exiting interpreter is never held open by logging; `atexit` so an
orderly exit still drains.

**Fork is the hazard the TS client never faces.** `gunicorn --preload`, uWSGI and Celery
all fork after the parent has imported and possibly started logging. Threads do not survive
`fork`, and an inherited SQLite connection shared between two processes is a corruption
risk. So:

- `os.register_at_fork(after_in_child=…)` resets client state: the in-memory queue is
  dropped, the inherited SQLite connection is closed without touching its contents, and a
  fresh sender thread and connection start on first use.
- A pid guard on the enqueue path is the backstop for an interpreter where the hook did
  not run.
- The child never completes or releases a batch the parent claimed; the parent's claim
  times out and is retried by whoever holds the spool next. Documented, with a test.

### Redaction happens on the calling thread

The entry is redacted, size-capped and made JSON-ready at the moment of the call, not on
the sender thread. Two reasons, both learned from the TS client: a caller is free to mutate
the dict it just passed, and a secret must not sit in a queue waiting to be scrubbed. The
cost is a dict walk per call, measured and published in the README rather than asserted.

### The drift problem, and the test for it

`protocol.py` and `redact.py` restate constants that `packages/shared` and
`packages/client/src/redact.ts` already own: levels, kinds, limits, the redaction key list,
the secret substrings. Two copies drift.

Mitigation, following this repo's existing idiom for two things that must agree (the
lockfile-agreement test): a test **reads the TypeScript source** and asserts the Python
constants match it exactly. A new redaction key added to the TS client fails the Python
suite until it is added there too.

### Calls settled in the builder check

Read back as a builder who has not seen this conversation, the document left nine things
unanswered. Eight are settled here; the ninth is the distribution name, below.

- **Distribution `logerhub-client`, import `logerhub`.** npm scopes have no PyPI
  equivalent, so `@leviathan.systems/logerhub-client` cannot carry over. Cheap to change
  before the first publish and expensive after, so it is called out for the operator.
- **The sender thread starts lazily**, on the first entry, not in `create_logger`. It makes
  constructing a logger at import time safe under `gunicorn --preload`, which is where a
  thread created before the fork would be lost in every worker.
- **Timestamps are millisecond-precision UTC ending in `Z`** — `…T10:00:00.123Z`, exactly
  what `Date.toISOString()` produces. Python's `isoformat()` gives microseconds and
  `+00:00`; the gateway parses that with `Date.parse`, which *tolerates* it, and relying on
  tolerance for the one field every entry is ordered by is not a thing to find out later.
  Pinned by the end-to-end check, not just a unit test.
- **Non-JSON values degrade, they never raise.** `set` → list, `bytes` → `"[bytes n]"`,
  `datetime` → isoformat, `Decimal` → string, a cycle → `"[circular]"`, anything else →
  `repr`, and a failure of the whole walk → `"[unserialisable]"`. The TS client's
  `safeStringify` has the same contract; Python's type zoo is wider, so the table is longer.
- **`spool_mode` is `"on-failure"` (default) or `"always"`**, matching the TS client: the
  disk is untouched while the connection is healthy unless durability across a `SIGKILL` is
  worth an I/O per batch.
- **Every other default matches the TS client numerically** — batch size and age, max
  queue, backoff base and ceiling, ack timeout, spool bounds (256 MB / 7 days). A
  behavioural difference between the two clients should come from a Python constraint, not
  from a number someone retyped.
- **The handler sends `record.getMessage()`**, the %-interpolated message, not a
  `Formatter`'s output. A formatter prefixes level and timestamp, which the entry already
  carries as fields; shipping both would duplicate them in the line a human reads.
- **TLS is verified by default, with an explicit escape hatch**: `tls_verify=True` and
  `ca_file=None`. The hatch exists because this project ships `make cert` for a self-signed
  setup, and a client that cannot be pointed at a private CA gets `verify=False` pasted in
  instead. The README states plainly what turning it off costs: anyone on the path can read
  every log line and forge new ones.

### Verification

1. **pytest unit tests** against a Python stub gateway (`websockets`, test-only
   dependency): hello and its limits, ack, retryable nack, terminal nack, ack timeout,
   reconnect with backoff, bounded-queue drop counting, spool survival across a restart,
   redaction, level mapping, handler behaviour, fork.
2. **The drift test** above.
3. **An end-to-end leg in `verify.mjs`**: the real gateway, the real Python client, lines
   asserted back through the console's search API with their dims and instance intact —
   the only check that proves wire compatibility rather than assuming it. Skipped with a
   visible note, never silently, when the venv is absent.
4. **Two interpreters**: the suite runs on 3.10 (the declared floor, fetched by `uv`) and
   on 3.14 (what this machine has), so the floor is tested rather than claimed.

## For the operator

**The distribution name.** `logerhub-client` on PyPI, imported as `logerhub`, is my
proposal. PyPI has no scopes, so the npm name cannot carry across, and the name is cheap to
change now and expensive after a first publish.

## Left to the builder

- Whether the spool's `claimed_at` timeout is configurable or fixed; fixed is fine until
  something needs it.
- Whether `flush()` returns a bool or raises on timeout — bool, unless the tests make the
  other read better.
- The stderr console's line format: follow the TS client's, minus the in-flight block.
- How far a `msg` is bounded client-side. The gateway truncates a line at 256 KiB
  regardless; bounding earlier only avoids wasting a batch on one entry.
