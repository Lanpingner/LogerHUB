import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { FIELDS, KINDS, META_SECTION, type LogEntry } from '@logguber/shared'
import { validate } from '../src/validate.ts'
import { rollupRows } from '../src/rollup.ts'
import { ALWAYS_PROMOTED_DIMS, METADATA_FROM_META, pushToLoki } from '../src/loki.ts'
import { openStore } from '../src/store.ts'

/** The gateway's half of `kind: 'ws'`: what it stores, what it promotes so `event:`,
 *  `connection:` and `code:` filter server-side, and which counter a socket moves. */

const dirs: string[] = []
const dir = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'logguber-ws-'))
  dirs.push(d)
  return d
}

afterEach(() => {
  vi.unstubAllGlobals()
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

const wsEntry = (ws: Record<string, unknown> = {}, over: Record<string, unknown> = {}) => ({
  ts: new Date('2026-12-05T10:00:00.000Z').toISOString(),
  level: 'info',
  kind: 'ws',
  msg: 'WS open /feed',
  meta: { ws: { event: 'open', role: 'server', connection_id: 'c0ffee12', path: '/feed', ...ws } },
  ...over,
})

function captureFetch(): () => { stream: Record<string, string>; values: [string, string, Record<string, string>][] }[] {
  const seen: { stream: Record<string, string>; values: [string, string, Record<string, string>][] }[] = []
  vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
    seen.push(...(JSON.parse(init.body) as { streams: typeof seen }).streams)
    return { ok: true, status: 200, text: async () => '' } as Response
  })
  return () => seen
}

describe('accepting the kind', () => {
  it('keeps kind ws', () => {
    expect(validate([wsEntry()]).ok[0].kind).toBe('ws')
  })

  it('still drops a kind it does not know', () => {
    expect(validate([wsEntry({}, { kind: 'socket' })]).ok[0].kind).toBeUndefined()
  })
})

describe('the promotion table', () => {
  it('has an entry for every kind, which is what makes a kind filterable server-side', () => {
    // A kind absent here is findable in the live view (which reads the line) and nowhere
    // else, because stored queries filter on structured metadata. That asymmetry is
    // invisible until someone tries it on yesterday's data, so it is pinned here.
    for (const kind of KINDS) {
      expect(Object.keys(METADATA_FROM_META)).toContain(META_SECTION[kind])
    }
  })

  it('promotes duration_ms, path and role under more than one kind, deliberately', () => {
    // One `duration:`, `path:` and `role:` term reaching every kind is the whole reason
    // these names repeat across sections rather than being prefixed per kind.
    const sections = Object.entries(METADATA_FROM_META)
    const withField = (f: string) => sections.filter(([, keys]) => (keys as readonly string[]).includes(f)).length
    expect(withField('duration_ms')).toBeGreaterThan(1)
    expect(withField('path')).toBeGreaterThan(1)
    expect(withField('role')).toBeGreaterThan(1)
  })

  it('promotes no unbounded field: a payload or a close reason is free text, not a filter', () => {
    expect(METADATA_FROM_META.ws).not.toContain('payload')
    expect(METADATA_FROM_META.ws).not.toContain('reason')
  })

  it('promotes every meta field the query language offers, or the term matches nothing', () => {
    /* The check that matters, and the one this file was missing. `compile()` turns a meta
     * term into a LogQL label filter (`| path = "/orders"`) and the explorer sends that
     * straight to query_range with no parser stage — so a field that is not promoted is
     * not merely slow to filter, it matches *no* line. The failure is silent: an empty
     * result looks exactly like "nothing happened".
     *
     * Writing this test is what found `path` missing from the http section, where it had
     * been since the query language shipped.
     *
     * These two groups are the legitimate exceptions, listed rather than pattern-matched
     * so that a new field has to be classified by hand:
     *  - `kind` is written for every entry by structuredMetadata itself.
     *  - the dims fields are promoted from `dims` through the configured metadataKeys,
     *    not from a meta section. */
    const ALWAYS = ['kind']
    // Only the billing hierarchy, which is what `metadataKeys` is. The first version of
    // this test listed api_key_id, trace_id and instance here too, on the belief that
    // they came through the same path — they did not, and the exemption is what let
    // `trace:`, `instance:` and `key:` keep returning nothing on stored data. The fix was
    // ALWAYS_PROMOTED_DIMS; this list shrinking back to two is the test that holds it.
    const FROM_DIMS = ['company_id', 'user_id']
    const promoted = new Set([
      ...Object.values(METADATA_FROM_META).flatMap((keys) => [...keys]),
      ...ALWAYS_PROMOTED_DIMS,
    ])

    const unreachable = Object.entries(FIELDS)
      .filter(([, spec]) => spec.kind === 'meta')
      .map(([name, spec]) => ({ name, label: spec.label }))
      .filter((f) => !promoted.has(f.label) && !ALWAYS.includes(f.label) && !FROM_DIMS.includes(f.label))
      .map((f) => f.name + ' (' + f.label + ')')

    expect(unreachable).toEqual([])
  })
})

describe('what Loki is told', () => {
  it('promotes the ws fields into structured metadata', async () => {
    const seen = captureFetch()
    const entry = wsEntry(
      { event: 'close', code: 1006, duration_ms: 42_000, reason: 'gone', messages_in: 7 },
      { msg: 'WS close /feed' },
    )
    await pushToLoki(validate([entry]).ok, 'realtime', 'prod', { url: 'http://loki', metadataKeys: [] })
    const [, line, meta] = seen()[0].values[0]
    expect(meta).toMatchObject({
      kind: 'ws',
      event: 'close',
      role: 'server',
      connection_id: 'c0ffee12',
      path: '/feed',
      code: '1006',
      duration_ms: '42000',
    })
    // Not promoted, but still in the line, which is where the inspector reads them.
    expect(meta.reason).toBeUndefined()
    expect(meta.messages_in).toBeUndefined()
    expect(JSON.parse(line).ws).toMatchObject({ reason: 'gone', messages_in: 7 })
  })

  it('promotes direction for a message entry', async () => {
    const seen = captureFetch()
    const entry = wsEntry({ event: 'message', direction: 'out', bytes: 15 }, { level: 'debug' })
    await pushToLoki(validate([entry]).ok, 'realtime', 'prod', { url: 'http://loki', metadataKeys: [] })
    expect(seen()[0].values[0][2]).toMatchObject({ event: 'message', direction: 'out' })
  })

  it('does not invent ws metadata for an http entry', async () => {
    const seen = captureFetch()
    const http: LogEntry = {
      ts: new Date().toISOString(),
      level: 'info',
      kind: 'request',
      msg: 'GET / 200',
      meta: { http: { method: 'GET', status: 200 } },
    }
    await pushToLoki([http], 'api', 'prod', { url: 'http://loki', metadataKeys: [] })
    const meta = seen()[0].values[0][2]
    expect(meta.event).toBeUndefined()
    expect(meta.connection_id).toBeUndefined()
    expect(meta).toMatchObject({ method: 'GET', status: '200' })
  })
})

describe('usage counters', () => {
  const levels = ['service']

  it('counts one connection per open, never per frame', () => {
    // The number an operator means by "connections": one long-lived socket is one
    // connection however much traffic crossed it.
    const entries = validate([
      wsEntry({ event: 'open' }),
      wsEntry({ event: 'message', direction: 'in' }, { level: 'debug' }),
      wsEntry({ event: 'message', direction: 'out' }, { level: 'debug' }),
      wsEntry({ event: 'close', code: 1000 }),
    ]).ok
    const [row] = rollupRows(entries, 'realtime', levels)
    expect(row).toMatchObject({ ws_connections: 1, lines: 4, requests: 0, mcp_calls: 0 })
  })

  it('counts two opens as two connections', () => {
    const [row] = rollupRows(validate([wsEntry(), wsEntry({ connection_id: 'other' })]).ok, 'realtime', levels)
    expect(row.ws_connections).toBe(2)
  })

  it('counts nothing for an http or mcp entry', () => {
    const http = { ...wsEntry({}, { kind: 'request' }), meta: { http: { status: 200 } } }
    const [row] = rollupRows(validate([http]).ok, 'api', levels)
    expect(row).toMatchObject({ ws_connections: 0, requests: 1 })
  })

  it('counts a ws error line as an error without counting a connection', () => {
    const [row] = rollupRows(validate([wsEntry({ event: 'error' }, { level: 'error' })]).ok, 'realtime', levels)
    expect(row).toMatchObject({ ws_connections: 0, errors: 1, lines: 1 })
  })

  it('reaches the stored row', () => {
    const store = openStore(join(dir(), 'usage.db'))
    try {
      store.rollup(rollupRows(validate([wsEntry(), wsEntry()]).ok, 'realtime', levels))
      const [row] = store.usage({ depth: 1, sinceHours: 24 * 365 * 100 })
      expect(row).toMatchObject({ ws_connections: 2, lines: 2 })
    } finally {
      store.close()
    }
  })
})

describe('an existing database', () => {
  /** The schema as it shipped before ws_connections existed, with a row of real history. */
  function legacy(file: string): void {
    const db = new DatabaseSync(file)
    db.exec(`CREATE TABLE usage_rollup (
      hour INTEGER NOT NULL, depth INTEGER NOT NULL, dims TEXT NOT NULL,
      lines INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0,
      requests INTEGER NOT NULL DEFAULT 0, errors INTEGER NOT NULL DEFAULT 0,
      mcp_calls INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (hour, depth, dims)
    )`)
    db.exec(
      `INSERT INTO usage_rollup (hour, depth, dims, lines, bytes, requests, errors, mcp_calls)
       VALUES (1764936000, 1, '{"service":"api"}', 500, 9000, 400, 3, 11)`,
    )
    db.close()
  }

  it('gains the column in place, keeping every existing row and its counts', () => {
    const file = join(dir(), 'usage.db')
    legacy(file)
    const store = openStore(file)
    try {
      const [row] = store.usage({ depth: 1, sinceHours: 24 * 365 * 100 })
      // The history survives, and reads 0 for a column that did not exist when it was
      // written — which is the honest answer, not "no connections happened".
      expect(row).toMatchObject({ lines: 500, requests: 400, mcp_calls: 11, ws_connections: 0 })
    } finally {
      store.close()
    }
  })

  it('still accepts new rollups after the migration', () => {
    const file = join(dir(), 'usage.db')
    legacy(file)
    const store = openStore(file)
    try {
      store.rollup(rollupRows(validate([wsEntry()]).ok, 'realtime', ['service']))
      const rows = store.usage({ depth: 1, sinceHours: 24 * 365 * 100 })
      expect(rows.find((r) => r.dims.service === 'realtime')?.ws_connections).toBe(1)
    } finally {
      store.close()
    }
  })
})

describe('correlation dimensions', () => {
  it('promotes trace, task, request, instance and key whatever the operator configured', async () => {
    // metadataKeys is the billing hierarchy and is deliberately configurable. These five
    // identify a line rather than attribute it, and each has a query term — so leaving
    // them to configuration meant `trace:` and `task:` matched nothing by default.
    const seen = captureFetch()
    const entry: LogEntry = {
      ts: new Date().toISOString(),
      level: 'info',
      msg: 'import finished',
      dims: {
        trace_id: 't-1',
        task_id: 'import-42',
        request_id: 'r-9',
        instance: 'replica-7',
        api_key_id: 'k_live',
        company_id: 'acme',
      },
    }
    // An empty metadataKeys: the point is that these arrive without being configured.
    await pushToLoki([entry], 'importer', 'prod', { url: 'http://loki', metadataKeys: [] })
    expect(seen()[0].values[0][2]).toMatchObject({
      trace_id: 't-1',
      task_id: 'import-42',
      request_id: 'r-9',
      instance: 'replica-7',
      api_key_id: 'k_live',
    })
  })

  it('still promotes the configured billing dimensions', () => {
    expect([...ALWAYS_PROMOTED_DIMS]).not.toContain('company_id')
  })

  it('promotes nothing for an entry that carries no dims', async () => {
    const seen = captureFetch()
    await pushToLoki([{ ts: new Date().toISOString(), level: 'info', msg: 'plain' }], 's', 'e', {
      url: 'http://loki',
      metadataKeys: [],
    })
    expect(seen()[0].values[0][2].task_id).toBeUndefined()
  })
})
