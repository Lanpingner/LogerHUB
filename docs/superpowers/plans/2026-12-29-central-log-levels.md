# Central Log Levels Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Per service, a send level and a print level set in the console, delivered to the npm and Python clients over their open connection, overriding the host's settings.

**Architecture:** A `service_levels` table in the shared SQLite. The gateway puts the service's levels in `hello` and, on `/internal/reload`, sends `{t:'config', levels}` to each open connection whose levels changed. Each client keeps the latest levels for the life of the process and applies them over its local thresholds.

**Spec:** `docs/superpowers/specs/2026-12-29-central-log-levels-design.md`

## Global Constraints

- Levels: `debug`, `info`, `warn`, `error`, `fatal` (`LEVELS` in `packages/shared/src/protocol.ts`). Anything else is refused by the console and ignored by clients.
- Additive protocol: an old client ignores `config` and the extra `hello` field; an old gateway sends neither.
- An unset level hands control back to the host. `hello` always carries `levels` (possibly `{}`).
- Override notice, printed once per change, never sent: `logerhub: send level info set by LogerHUB (overrides LOGERHUB_LEVEL=debug)`. The print-level line uses the same form, naming the local source it overrides (an env var, `level`/`console` option, or "the default").
- A set print level turns printing on at that level, even when the host had printing off.
- npm and Python behave the same.

## Review Focus

1. A malformed or hostile `levels` value (`{send: 'trace'}`, a number, an array): ignored whole, never half-applied (Tasks 3, 4).
2. A level cleared in the console: clients return to their local thresholds without a restart (Tasks 1, 3, 4).
3. A reconnect after a change made while disconnected: `hello` carries the new levels (Task 1).
4. The send level applies to new entries only; queued and spooled entries are still sent (Tasks 3, 4).
5. A reload for a service with many open connections sends one `config` per connection whose levels changed, and none to the rest (Task 1).

---

### Task 1: Protocol and gateway

**Files:** `packages/shared/src/protocol.ts`, `apps/ingest/src/store.ts`, `apps/ingest/src/server.ts`; test `apps/ingest/test/service-levels.test.ts` (spawns the real gateway, as `key-scope-reload.test.ts` does).

**Produces:** `type ServiceLevels = { send?: Level; print?: Level }`; `interface ConfigFrame { t: 'config'; levels: ServiceLevels }`; `HelloFrame.levels?: ServiceLevels`; `ServerFrame` includes `ConfigFrame`; `parseServiceLevels(v: unknown): ServiceLevels | null` (null = malformed, ignore whole; `{}` = nothing set). Store: `serviceLevels(service): ServiceLevels`; table `service_levels(service TEXT PRIMARY KEY, send_level TEXT, print_level TEXT, updated_at INTEGER)`. `/internal/reload` answers `{ closed, configured }`.

Tests: `hello` carries `levels: {}` with nothing set and `{send:'info'}` once set; after a DB change and a reload, an open connection of that service gets one `config` with the new levels, one of another service gets none, `configured` counts them; clearing sends `config` with `{}`; a second reload with no change sends nothing; `parseServiceLevels` accepts `{}`, `{send:'warn'}`, refuses `{send:'trace'}`, `5`, `[]`, `null`.

### Task 2: Console

**Files:** `apps/web/src/lib/store.ts` (`serviceLevelsAll(): Record<string, ServiceLevels>`, `setServiceLevels(service, levels): void`, deleting the row when both are unset), `apps/web/src/lib/key-scope.ts` (`parseLevelChoice(raw: string): Level | undefined | 'invalid'`), `apps/web/src/app/actions.ts` (`setServiceLevelsAction(service, send, print): Promise<{ok:true; configured:number} | {ok:false; error}>`, service checked with `SCOPE_ITEM`), a `ServiceLevels` control on the Services page; test `apps/web/test/service-levels.test.ts`.

Tests: store round trip; clearing both removes the row; an invalid level or service name is refused with a message; the action's reload count is returned (gateway call faked).

### Task 3: npm client

**Files:** `packages/client/src/transport.ts` (pass `hello.levels` and `config` frames to `onLevels`), `packages/client/src/logger.ts` (remote send threshold over local; notice), `packages/client/src/console.ts` (`ConsoleView.setRemoteLevel(level | undefined)`, which can turn a NOOP view into a printing one); tests in `packages/client/test/remote-levels.test.ts`.

Tests: remote send `warn` drops a later `info` and keeps `warn`; entries already queued before the change are still sent; clearing restores `LOGERHUB_LEVEL`; remote print `info` prints info and above even with the console off locally, and clearing turns it back off; malformed levels change nothing; the notice is printed once per change and never sent.

### Task 4: Python client

**Files:** `packages/python-client/src/logerhub/protocol.py` (`config` in `SERVER_FRAMES`, `parse_service_levels`), `transport.py` (hello and config to `on_levels`), `logger.py` (`_Core` keeps local and remote thresholds; printer rebuilt for a remote print level); tests `packages/python-client/tests/test_remote_levels.py`.

Tests: the same cases as Task 3, and the protocol parity test covers `config`.

### Task 5: Docs, versions, checks

README (root and both client READMEs): the Log levels control, precedence, the notice. Bump `@leviathan.systems/logerhub-client` to 0.7.0 and `logerhub-client` (PyPI) to 0.6.0 and the web to 0.13.0, before any build. Run `npx vitest run`, `pnpm typecheck`, `make py-test`, `make agent-test`, `node verify.mjs`.
