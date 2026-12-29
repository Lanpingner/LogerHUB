# Central log levels — design

Status: approved by the operator, 2026-12-29.

## Why

The operator runs the same services on many hosts. Today what a service sends and prints is
set on each host (`LOGERHUB_LEVEL`, `LOGERHUB_CONSOLE_LEVEL` / `DEBUG=6`). They want to set
it once in LogerHUB — "edge-api: info and above" — and have every host follow. The
console is the final authority.

## Goals

- Per service, two optional levels set in the console:
  - **send level**: entries below it are not sent to LogerHUB;
  - **print level**: entries below it are not printed by the process.
- A set level wins over the host: over `LOGERHUB_LEVEL`, `LOGERHUB_CONSOLE_LEVEL`, `DEBUG`
  and the level passed in code. An unset level leaves the host's own setting in charge.
- Clients get the levels when they connect, and within a second of a change while
  connected.
- Both clients: `@leviathan.systems/logerhub-client` (npm) and `logerhub-client` (PyPI).

## Non-goals

- Per environment or per host levels (per service only, the operator's choice).
- Any other remote setting (body capture, sampling, redaction). Levels only.
- The Rust edge agent: it has no levels.
- Changing levels for processes that never connect (a client with no key or no gateway).

## Approach (approved)

Over the connection each client already holds. Clients asking an HTTP endpoint on a timer
was rejected (a second authenticated way in, slow, and a quiet process would have to
poll); piggybacking on acks was rejected (a quiet service would never hear the change).

- **On connect:** the gateway's `hello` carries `levels: { send?: Level, print?: Level }`
  for the connection's service.
- **On change:** the console stores the levels and calls the gateway's existing
  `/internal/reload`. The gateway sends `{ t: 'config', levels: {...} }` to every open
  connection of that service.
- **Storage:** a `service_levels` table (`service` primary key, `send_level`,
  `print_level`, `updated_at`) in the shared SQLite database, created by the gateway's
  schema setup like the other tables. Not in the settings record, whose `levels` field
  already means the dimension hierarchy.

## Decided

- Levels are the protocol's: `debug`, `info`, `warn`, `error`, `fatal`. Anything else is
  refused by the console and ignored by the clients.
- A `levels` field that is absent or `{}` means "the console sets nothing": the client uses
  its local settings. `hello` always carries the field, so a level cleared in the console is
  cleared on the next connect, and a `config` message is sent on clear too.
- **The client keeps the console's levels for the life of the process**, across
  reconnects and outages. A restarted process starts from its local settings until it
  connects. Not written to disk.
- **Printing follows immediately.** The send level applies to entries logged from the moment
  it arrives; entries already queued or spooled are still sent.
- **One line when the console overrides the host**, printed by the client once per change
  and never sent: `logerhub: send level info set by LogerHUB (overrides LOGERHUB_LEVEL=debug)`.
- **An unknown frame type is ignored by older clients** (both already do), so an old client
  against a new gateway keeps working with its local levels.
- **Console:** on the **Services** page, each service gets a "Log levels" control: two
  selects (send, print), each with "set on the host" as the empty choice. Saving shows
  "applies to N open connections now". Only active operators can change it, as with keys.

## Constraints

- The protocol change is additive: old clients and old gateways must interoperate.
- Python and npm clients behave the same; their existing parity tests extend to this.
- Both clients are published by the operator; this work only bumps their versions.

## Left to the builder

- Exact field names inside the clients, and where the override sits relative to the existing
  level parsing.
- How the gateway finds a service's open connections (it already tracks sockets per key and
  their `Conn`).
- Test layout.
