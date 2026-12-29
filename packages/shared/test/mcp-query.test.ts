import { compile, matches, parse, suggest, type Candidate } from '../src/query.ts'
import { KINDS, META_SECTION, META_SECTIONS } from '../src/protocol.ts'

/** `tool:` and `kind:` are what make MCP traffic findable. Both have to work in
 *  two places that share nothing but this module: compiled to LogQL for stored
 *  lines, and evaluated in-process for the live stream. */

function mcpCandidate(over: Partial<Candidate> = {}): Candidate {
  return {
    service: 'atlas-tools',
    env: 'prod',
    level: 'info',
    msg: 'mcp search_issues ok',
    dims: {},
    meta: {
      kind: 'mcp',
      mcp: { role: 'server', tool: 'search_issues', duration_ms: 412, ok: true, call_id: 'a1b2c3d4' },
    },
    ...over,
  }
}

const q = (s: string) => parse(s).query

describe('the kinds a log entry may declare', () => {
  test('are exactly request, mcp, ws, proxy and ban', () => {
    // A closed set on purpose: the client's union, the gateway's validation and the
    // console's renderers all derive from it, so this pin is what makes adding a kind a
    // deliberate act rather than something that half-lands.
    expect([...KINDS]).toEqual(['request', 'mcp', 'ws', 'proxy', 'ban'])
  })

  test('every kind names the meta section its structured fields live under', () => {
    // The gateway's promotion table and the live view's field reader both derive from
    // this mapping; a kind missing from it would be searchable in neither.
    expect(KINDS.every((k) => typeof META_SECTION[k] === 'string' && META_SECTION[k] !== '')).toBe(true)
    expect(META_SECTION.request).toBe('http') // predates kinds, and reads better than meta.request
    // Every kind's section, plus the sections that hold structured fields without being a
    // kind. `task` is one: a worker's lines declare no kind, and only its finish line says
    // how the job ended — inventing a kind to carry that would make every line of a job
    // claim one.
    expect([...META_SECTIONS].sort()).toEqual(['ban', 'http', 'mcp', 'proxy', 'task', 'ws'])
    expect(KINDS.map((k) => META_SECTION[k]).every((section) => META_SECTIONS.includes(section))).toBe(true)
  })
})

describe('tool: and kind: as query fields', () => {
  test('both parse without an issue', () => {
    expect(parse('tool:search_issues kind:mcp').issues).toEqual([])
  })

  test('tool: compiles to a label filter on the promoted metadata key', () => {
    expect(compile(q('tool:search_issues')).logql).toContain('| tool = "search_issues"')
  })

  test('kind: compiles to a label filter', () => {
    expect(compile(q('kind:mcp')).logql).toContain('| kind = "mcp"')
  })

  test('neither takes a numeric comparison', () => {
    expect(parse('tool:>5').issues[0].message).toMatch(/cannot be compared/)
  })

  test('a wildcard tool becomes an anchored regex', () => {
    expect(compile(q('tool:search_*')).logql).toContain('| tool =~ "^search_.*$"')
  })
})

describe('matching a live MCP row', () => {
  test('tool: reads meta.mcp.tool', () => {
    expect(matches(mcpCandidate(), q('tool:search_issues'))).toBe(true)
    expect(matches(mcpCandidate(), q('tool:get_cash'))).toBe(false)
  })

  test('kind: reads the entry kind carried on the payload', () => {
    expect(matches(mcpCandidate(), q('kind:mcp'))).toBe(true)
    expect(matches(mcpCandidate(), q('kind:request'))).toBe(false)
  })

  test('a kind: term does not match a row that carries no kind', () => {
    expect(matches(mcpCandidate({ meta: { mcp: { tool: 'x' } } }), q('kind:mcp'))).toBe(false)
  })

  test('duration: works on an MCP row, because the field name is shared with HTTP', () => {
    expect(matches(mcpCandidate(), q('duration:>100'))).toBe(true)
    expect(matches(mcpCandidate(), q('duration:>1000'))).toBe(false)
  })

  test('an HTTP row is unaffected: a tool: term simply does not match it', () => {
    const http = mcpCandidate({ meta: { kind: 'request', http: { method: 'GET', status: 200 } } })
    expect(matches(http, q('tool:search_issues'))).toBe(false)
    expect(matches(http, q('kind:request'))).toBe(true)
  })
})

describe('autocomplete', () => {
  test('offers the known kinds', () => {
    expect(suggest('kind:', 5, { services: [], envs: [] }).map((s) => s.label)).toEqual(['request', 'mcp', 'ws', 'proxy', 'ban'])
  })
})

/** The same two-places rule the MCP fields are held to: a WebSocket field has to work
 *  compiled to LogQL for stored lines and evaluated in-process for the live stream, or it
 *  works in the explorer and silently does nothing in the live view. */
function wsCandidate(over: Partial<Candidate> = {}): Candidate {
  return {
    service: 'realtime',
    env: 'prod',
    level: 'info',
    msg: 'WS close /feed',
    dims: {},
    meta: {
      kind: 'ws',
      ws: {
        event: 'close',
        role: 'server',
        connection_id: 'c0ffee12',
        path: '/feed',
        code: 1006,
        duration_ms: 42_000,
        direction: undefined,
      },
    },
    ...over,
  }
}

describe('WebSocket query fields', () => {
  test('kind, event, connection, code, role and direction all compile to LogQL', () => {
    expect(compile(parse('kind:ws').query).logql).toContain('| kind = "ws"')
    expect(compile(parse('event:close').query).logql).toContain('| event = "close"')
    expect(compile(parse('connection:c0ffee12').query).logql).toContain('| connection_id = "c0ffee12"')
    expect(compile(parse('role:server').query).logql).toContain('| role = "server"')
    expect(compile(parse('direction:out').query).logql).toContain('| direction = "out"')
    // Numeric, so it compiles as a comparison rather than a quoted match.
    expect(compile(parse('code:>=4000').query).logql).toContain('| code >= 4000')
    expect(compile(parse('code:1006').query).logql).toContain('| code == 1006')
  })

  test('the same fields match a live row in-process', () => {
    const row = wsCandidate()
    for (const q of ['kind:ws', 'event:close', 'connection:c0ffee12', 'code:1006', 'code:>=1000', 'role:server', 'path:/feed']) {
      expect(matches(row, parse(q).query)).toBe(true)
    }
    for (const q of ['event:open', 'code:1000', 'code:<1000', 'role:client', 'kind:mcp']) {
      expect(matches(row, parse(q).query)).toBe(false)
    }
  })

  test('duration spans ws as it spans http and mcp', () => {
    // The reason duration_ms is deliberately the same field name under every kind.
    expect(matches(wsCandidate(), parse('duration:>1000').query)).toBe(true)
  })

  test('a ws field does not match an entry of another kind that lacks it', () => {
    const http: Candidate = {
      service: 'api', env: 'prod', level: 'info', msg: 'GET /x 200', dims: {},
      meta: { kind: 'request', http: { method: 'GET', route: '/x', status: 200 } },
    }
    expect(matches(http, parse('event:close').query)).toBe(false)
    expect(matches(http, parse('direction:in').query)).toBe(false)
  })

  test('autocomplete offers the close codes and the directions', () => {
    const codes = suggest('code:', 5, { services: [], envs: [] }).map((s) => s.label)
    expect(codes).toContain('1006') // the abnormal close, which is what people hunt for
    expect(suggest('direction:', 10, { services: [], envs: [] }).map((s) => s.label)).toEqual(['in', 'out'])
    expect(suggest('event:', 6, { services: [], envs: [] }).map((s) => s.label)).toEqual(['open', 'message', 'close', 'error'])
  })
})


describe('a declared outcome', () => {
  test('ok compiles to a metadata filter', () => {
    // `level:error` finds what was logged loudly; `ok:false` finds what reported failing.
    // A worker that logs its outcome at info level — most do — is invisible to the first.
    expect(compile(parse('ok:false').query).logql).toContain('| ok = "false"')
    expect(compile(parse('task:import-42 ok:false').query).logql).toContain('| task_id = "import-42"')
  })

  test('it matches a live row whichever section declared it', () => {
    const base = { service: 's', env: 'e', level: 'info', msg: 'Finished Task', dims: {} }
    const task: Candidate = { ...base, meta: { task: { ok: false, result: 1 } } }
    const mcp: Candidate = { ...base, meta: { kind: 'mcp', mcp: { tool: 't', ok: false } } }
    for (const row of [task, mcp]) {
      expect(matches(row, parse('ok:false').query)).toBe(true)
      expect(matches(row, parse('ok:true').query)).toBe(false)
    }
  })

  test('a line that declared nothing matches neither true nor false', () => {
    // Absent is not false. A worker that never reported an outcome has not succeeded and
    // has not failed, and counting its silence either way would be a fabrication.
    const quiet: Candidate = {
      service: 's', env: 'e', level: 'info', msg: 'Starting work item', dims: {},
      meta: { task: { } },
    }
    expect(matches(quiet, parse('ok:false').query)).toBe(false)
    expect(matches(quiet, parse('ok:true').query)).toBe(false)
  })

  test('autocomplete offers both values', () => {
    expect(suggest('ok:', 3, { services: [], envs: [] }).map((s) => s.label)).toEqual(['true', 'false'])
  })
})

describe('edge fields', () => {
  const q = (s: string) => parse(s).query
  test.each([
    ['ip:203.0.113.7', '| ip = "203.0.113.7"'],
    ['jail:sshd', '| jail = "sshd"'],
    ['action:ban', '| action = "ban"'],
    ['kind:proxy', '| kind = "proxy"'],
    ['country:GB', '| country = "GB"'],
    ['host:shop.example', '| host = "shop.example"'],
  ])('%s compiles to a metadata filter', (text, logql) => {
    expect(parse(text).issues).toEqual([])
    expect(compile(q(text)).logql).toContain(logql)
  })
})

describe('country in the live view', () => {
  const q = (s: string) => parse(s).query
  const cand = (meta: Record<string, unknown>, dims: Record<string, string> = {}): Candidate => ({
    service: 'edge-nginx', env: 'prod', level: 'info', msg: 'GET /', dims, meta: { kind: 'proxy', ...meta },
  })

  test('matches the location the gateway stamped', () => {
    expect(matches(cand({ geo: { country: 'GB' }, proxy: { ip: '81.2.69.142' } }), q('country:GB'))).toBe(true)
  })

  test('ignores a country a sender put in its dims or its proxy section', () => {
    expect(matches(cand({ proxy: { ip: '81.2.69.142', country: 'GB' } }), q('country:GB'))).toBe(false)
    expect(matches(cand({ proxy: { ip: '81.2.69.142' } }, { country: 'GB' }), q('country:GB'))).toBe(false)
    expect(matches(cand({ geo: { country: 'NO' }, proxy: { country: 'GB' } }, { country: 'GB' }), q('country:GB'))).toBe(false)
  })
})
