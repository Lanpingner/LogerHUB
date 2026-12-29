// Starts the whole stack (fake Loki + gateway + console), pushes logs through the
// real client, then fetches every console page over HTTP and checks what rendered.
import { createServer } from 'node:http'
import { spawn, spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { createHmac, scryptSync } from 'node:crypto'
import { rmSync, mkdirSync, existsSync, cpSync, writeFileSync, appendFileSync, readdirSync } from 'node:fs'
import { createServer as createNetServer } from 'node:net'
import { resolve } from 'node:path'
import { createRequire } from 'node:module'
import { createLogger } from './packages/client/dist/index.mjs'

// `ws` is the client package's dependency, not the repo root's, so it is resolved the way
// the client itself resolves it rather than from here. A hardcoded ./packages/client/
// node_modules path would work today and break the first time the workspace is hoisted
// differently, and adding ws to the root manifest would mean a dependency that exists only
// for this harness — and two lockfiles to keep in step for it.
// `require('ws')` yields the WebSocket class itself, with the server hanging off it as a
// property — not a module namespace with a `default`.
const WebSocket = createRequire(resolve('./packages/client/package.json'))('ws')
const WebSocketServer = WebSocket.WebSocketServer

/** A port the OS says is free right now. Hardcoded ports made this harness
 *  unrunnable whenever an earlier run left a server behind — and worse, an
 *  orphan on the console's port once made every check pass against a build
 *  from the day before. */
const freePort = () =>
  new Promise((ok, fail) => {
    const s = createNetServer()
    s.once('error', fail)
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address()
      s.close(() => ok(port))
    })
  })

const LOKI_PORT = await freePort()
const GW_PORT = await freePort()
const WEB_PORT = await freePort()
const DB = './apps/ingest/data/verify.db'
/** The standalone server runs with its own working directory, so a relative
 *  database path would resolve somewhere else entirely. */
const DB_ABS = resolve(DB)
const CONSOLE_SECRET = 'verify-console-secret'
const SESSION_SECRET = 'verify-session-secret'
const EMAIL = 'ops@example.com'
const PASSWORD = 'correct-horse-battery'

const children = []
const cleanup = () => {
  for (const c of children) { try { c.kill('SIGKILL') } catch {} }
  try { loki.close() } catch {}
}
process.on('exit', cleanup)

const wait = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, label, timeout = 60000) {
  const start = Date.now()
  let last
  while (Date.now() - start < timeout) {
    try { if (await fn()) return } catch (e) { last = e }
    await wait(150)
  }
  throw new Error('timed out waiting for ' + label + (last ? ': ' + last.message : ''))
}

function run(cmd, args, env, label, cwd) {
  const c = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  children.push(c)
  const show = (prefix) => (chunk) => {
    const t = String(chunk)
    if (/MODULE_TYPELESS|Reparsing|eliminate this warning|trace-warnings|npm notice/.test(t)) return
    process.stdout.write('[' + prefix + '] ' + t)
  }
  c.stdout.on('data', show(label))
  c.stderr.on('data', show(label + '!'))
  return c
}

// --- fake Loki, so this runs without docker -------------------------------
const pushed = []
const loki = createServer((req, res) => {
  if (req.url?.startsWith('/loki/api/v1/push')) {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => { pushed.push(JSON.parse(Buffer.concat(chunks).toString())); res.writeHead(204).end() })
    return
  }
  // Grouping label lookup. `service`, `env` and `level` are stream labels;
  // anything else (such as `instance`) is a dimension in the line body, which
  // real Loki reaches with `| json instance="dims.instance"`.
  const labelOf = (st, value, name) => {
    if (st.stream[name] !== undefined) return st.stream[name]
    // Structured metadata groups like a label in real Loki: `sum by (ip, instance)` over
    // proxy lines reads the gateway's promoted `ip`, not anything in the body.
    if (value[2]?.[name] !== undefined) return value[2][name]
    try {
      const body = JSON.parse(value[1])
      const v = body?.dims?.[name]
      return typeof v === 'string' ? v : ''
    } catch {
      return ''
    }
  }
  const groupLabels = (query) =>
    (/by \(([^)]*)\)/.exec(query)?.[1] ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  const isMetricQuery = (query) => /count_over_time|sum by/.test(query)

  if (req.url?.startsWith('/loki/api/v1/query_range')) {
    const rqQuery = decodeURIComponent(new URL(req.url, 'http://x').searchParams.get('query') ?? '')
    // A metric query on query_range returns a matrix, not streams. The
    // Instances page uses one to find the last bucket each instance reported in.
    if (isMetricQuery(rqQuery)) {
      // A look back past the data (the Edge page's hourly baseline uses `offset`): this
      // harness has no history, so it answers as a fresh Loki would, with nothing.
      if (/\boffset\b/.test(rqQuery)) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ status: 'success', data: { resultType: 'matrix', result: [] } }))
        return
      }
      const params = new URL(req.url, 'http://x').searchParams
      const step = Math.max(1, Number(params.get('step')) || 60)
      const endSec = Math.floor(Number(params.get('end') ?? Date.now() * 1e6) / 1e9)
      const startSec = Math.floor(Number(params.get('start') ?? 0) / 1e9)
      const by = groupLabels(rqQuery)
      const errorsOnly = /level=~"error\|fatal"/.test(rqQuery)
      // counts[groupKey][bucketTs] = n
      const counts = new Map()
      for (const p of pushed) {
        for (const st of p.streams) {
          if (errorsOnly && !['error', 'fatal'].includes(st.stream.level)) continue
          for (const value of st.values) {
            const sec = Math.floor(Number(value[0]) / 1e9)
            if (sec < startSec || sec > endSec) continue
            const bucket = Math.ceil(sec / step) * step
            const metric = {}
            for (const l of by) metric[l] = labelOf(st, value, l)
            const key = JSON.stringify(metric)
            const perBucket = counts.get(key) ?? new Map()
            perBucket.set(bucket, (perBucket.get(bucket) ?? 0) + 1)
            counts.set(key, perBucket)
          }
        }
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        status: 'success',
        data: {
          resultType: 'matrix',
          result: [...counts].map(([k, perBucket]) => ({
            metric: JSON.parse(k),
            values: [...perBucket].sort((a, b) => a[0] - b[0]).map(([t, n]) => [t, String(n)]),
          })),
        },
      }))
      return
    }
    // Serve back what was pushed, filtered by the label filters the query language
    // compiles to. Honouring them matters more than it sounds: `compile()` turns
    // `path:/x` into `| path = "/x"`, which real Loki evaluates against stream labels
    // and structured metadata only. A field the gateway does not promote therefore
    // matches NOTHING, and returning everything regardless hid exactly that bug for
    // `path:` until a unit test found it. A harness that ignores filters cannot.
    //
    // Only quoted equality is handled, which is what non-numeric terms compile to:
    // `|= "text"` has no field name so it does not match here, and a numeric
    // comparison (`| code == 1006`) is unquoted and left alone.
    const metaFilters = [...rqQuery.matchAll(/\|\s*([a-z_][a-z0-9_]*)\s*=\s*"([^"]*)"/g)].map((m) => [m[1], m[2]])
    const keeps = (st, value) =>
      metaFilters.every(([k, v]) => (st.stream[k] ?? value[2]?.[k] ?? '') === v)
    const result = pushed
      .flatMap((p) => p.streams)
      .map((st) => ({ stream: st.stream, values: st.values.filter((value) => keeps(st, value)) }))
      .filter((st) => st.values.length > 0)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ status: 'success', data: { resultType: 'streams', result } }))
    return
  }
  // Instant metric queries, as `sum by (<labels>) (count_over_time(...))`.
  // Computed from the pushed streams rather than canned, so the Environments
  // page is checked against numbers that follow from the logs this harness sent.
  if (req.url?.startsWith('/loki/api/v1/query?')) {
    const query = decodeURIComponent(new URL(req.url, 'http://x').searchParams.get('query') ?? '')
    const by = groupLabels(query)
    const errorsOnly = /level=~"error\|fatal"/.test(query)
    const counts = new Map()
    for (const p of pushed) {
      for (const st of p.streams) {
        if (errorsOnly && !['error', 'fatal'].includes(st.stream.level)) continue
        // Per value, not per stream: a grouping label read from the line body
        // can differ between entries of the same stream.
        for (const value of st.values) {
          const metric = {}
          for (const l of by) metric[l] = labelOf(st, value, l)
          const key = JSON.stringify(metric)
          counts.set(key, (counts.get(key) ?? 0) + 1)
        }
      }
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({
      status: 'success',
      data: {
        resultType: 'vector',
        result: [...counts].map(([k, n]) => ({ metric: JSON.parse(k), value: [Date.now() / 1000, String(n)] })),
      },
    }))
    return
  }
  const label = /^\/loki\/api\/v1\/label\/([^/]+)\/values/.exec(req.url ?? '')
  if (label) {
    const seen = new Set()
    for (const p of pushed) for (const st of p.streams) {
      const v = st.stream[label[1]]
      if (v) seen.add(v)
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ status: 'success', data: [...seen].sort() }))
    return
  }
  res.writeHead(404).end()
})

rmSync(DB, { force: true })
rmSync(DB + '-wal', { force: true })
rmSync(DB + '-shm', { force: true })
rmSync('./apps/ingest/data/verify-spool', { recursive: true, force: true })
mkdirSync('./apps/ingest/data', { recursive: true })

await new Promise((r) => loki.listen(LOKI_PORT, r))
console.log('fake loki on ' + LOKI_PORT)

// --- seed an operator and a key through the real CLI ----------------------
async function seed(args, stdinText) {
  const c = spawn('node', ['--experimental-strip-types', 'src/seed.ts', ...args], {
    cwd: 'apps/ingest',
    env: { ...process.env, LOGGUBER_DB: '../../' + DB },
    stdio: [stdinText == null ? 'ignore' : 'pipe', 'pipe', 'inherit'],
  })
  let out = ''
  c.stdout.on('data', (b) => (out += b))
  if (stdinText != null) c.stdin.end(stdinText + '\n')
  const code = await new Promise((r) => c.on('exit', r))
  if (code !== 0) throw new Error('seed ' + args[0] + ' failed with code ' + code)
  return out
}
// The CLI refuses a password in argv, so it goes down stdin the way an operator
// would pipe it.
await seed(['operator', EMAIL], PASSWORD)
const keyOut = await seed(['key', 'public-api', 'public-api,office-api', 'prod'])
const apiKey = /lgb_[\w-]+_[\w-]+/.exec(keyOut)?.[0]
if (!apiKey) throw new Error('no api key minted')
console.log('seeded operator and key')

// --- gateway and console --------------------------------------------------
run('node', ['--experimental-strip-types', 'apps/ingest/src/server.ts'], {
  PORT: String(GW_PORT), LOGGUBER_DB: DB, LOKI_URL: 'http://127.0.0.1:' + LOKI_PORT, CONSOLE_SECRET,
  // MaxMind's test database: a few made-up records, among them 81.2.69.142 in London.
  GEOIP: 'file:' + resolve('apps/ingest/test/fixtures/GeoIP2-City-Test.mmdb'),
}, 'gw')

// `next start` refuses an `output: 'standalone'` build, which is what this
// project ships, so the harness runs the same server the container runs:
// apps/web/server.js from the standalone tree, with the static assets placed
// beside it exactly as deploy/web.Dockerfile does.
const STANDALONE = 'apps/web/.next/standalone'
// Always, unless asked not to. Building only when the output was missing meant
// the harness happily tested a build from before the change under test — it
// reported the old success rate for a commit that had already replaced it.
// Reusing a stale build is the same failure as hitting a stale server, and both
// end with a green run that proves nothing.
if (process.env.VERIFY_SKIP_BUILD === '1') {
  if (!existsSync(STANDALONE + '/apps/web/server.js')) throw new Error('VERIFY_SKIP_BUILD=1 but there is no build')
  console.log('reusing the existing build (VERIFY_SKIP_BUILD=1) — it may not include your changes')
} else {
  console.log('building the console')
  const build = spawn('npm', ['run', 'build', '--workspace', '@logguber/web'], { stdio: 'inherit' })
  const code = await new Promise((r) => build.on('exit', r))
  if (code !== 0) throw new Error('next build failed with code ' + code)
}
// Without this every /_next/static request 404s: the static assets are
// deliberately not part of the standalone output.
cpSync('apps/web/.next/static', STANDALONE + '/apps/web/.next/static', { recursive: true })

run('node', ['apps/web/server.js'], {
  LOGGUBER_DB: DB_ABS,
  LOKI_URL: 'http://127.0.0.1:' + LOKI_PORT,
  INGEST_INTERNAL_URL: 'http://127.0.0.1:' + GW_PORT,
  CONSOLE_SECRET, SESSION_SECRET, NODE_ENV: 'production',
  PORT: String(WEB_PORT), HOSTNAME: '127.0.0.1',
  // Low enough that the edge leg's 120 lines in a minute are a flood.
  EDGE_FLOOD_PER_MIN: '50',
}, 'web', STANDALONE)

await until(async () => (await fetch('http://127.0.0.1:' + GW_PORT + '/health')).ok, 'gateway')
console.log('gateway up')
await until(async () => (await fetch('http://127.0.0.1:' + WEB_PORT + '/login')).ok, 'console')
console.log('console up')

// --- push real logs through the real client -------------------------------
const log = createLogger({
  url: 'ws://127.0.0.1:' + GW_PORT + '/v1/stream',
  apiKey, service: 'public-api', env: 'prod',
  spool: { dir: './apps/ingest/data/verify-spool' },
  onError: (e) => console.log('[client!] ' + e.message),
})
for (const [company, user, n] of [['acme', 'u_1', 6], ['globex', 'u_7', 3]]) {
  for (let i = 0; i < n; i++) {
    log.log('info', 'GET /v1/users 200', {
      kind: 'request',
      dims: { company_id: company, user_id: user, api_key_id: 'k_live', trace_id: 'tr-' + company, task_id: 'nightly-import' },
      // `path` as well as `route`: the real middleware always sends both, and without it
      // this harness could not notice a path term matching nothing.
      // `ip` is what the middleware records with captureIp: the end user, as the service
      // resolved them. Distinct from the source_ip the gateway observes for the batch.
      meta: { http: { method: 'GET', path: '/v1/users', route: '/v1/users', status: 200, duration_ms: 20 + i, ip: '203.0.113.7' } },
    })
  }
}
// Under the same task as the nine lines above, so the Tasks page's failure path — the
// error count, the worst level, the Failed tasks panel — is exercised rather than assumed.
log.error('card declined', {
  dims: { company_id: 'acme', user_id: 'u_1', task_id: 'nightly-import' },
  meta: { http: { status: 502 } },
})
// Deliberately at info level with failing statuses. The usage counters must
// classify these from the status, which the old level-based proxy could not: it
// would have called both of them successes.
log.log('info', 'GET /v1/users 404', {
  kind: 'request', dims: { company_id: 'acme', user_id: 'u_1' },
  meta: { http: { method: 'GET', path: '/v1/users', route: '/v1/users', status: 404, duration_ms: 3 } },
})
log.log('info', 'GET /v1/users 500', {
  kind: 'request', dims: { company_id: 'acme', user_id: 'u_1' },
  meta: { http: { method: 'GET', path: '/v1/users', route: '/v1/users', status: 500, duration_ms: 9 } },
})
// A real WebSocket server, instrumented by the real client, with a real connection
// opened and closed through it: the only way to check that the whole ws path works —
// client instrumentation, the ws kind, the gateway's promotion, and the console's query.
const wsHttp = createServer()
const wss = new WebSocketServer({ server: wsHttp })
await new Promise((resolve) => wsHttp.listen(0, '127.0.0.1', resolve))
log.instrumentWs(wss, { messages: 'meta', resolveDims: () => ({ company_id: 'acme' }) })
await new Promise((resolve, reject) => {
  const socket = new WebSocket('ws://127.0.0.1:' + wsHttp.address().port + '/feed?room=42&token=sekret')
  socket.on('error', reject)
  socket.on('open', () => {
    socket.send('hello from verify')
    setTimeout(() => socket.close(4001, 'verified'), 50)
  })
  socket.on('close', () => resolve())
})
// And one connection dialled outwards, which is the other half of the picture. To a
// SEPARATE server: dialling the instrumented one would have the server side log the same
// socket as well, so the run would carry three connections where it means to carry two —
// and the first version of this did exactly that.
const upHttp = createServer()
const upWss = new WebSocketServer({ server: upHttp })
await new Promise((resolve_) => upHttp.listen(0, '127.0.0.1', resolve_))
await new Promise((resolve_, reject) => {
  const out = new WebSocket('ws://127.0.0.1:' + upHttp.address().port + '/upstream')
  out.on('error', reject)
  log.instrumentWsClient(out, { url: 'upstream.verify/feed' })
  out.on('open', () => out.close(1000, 'done'))
  out.on('close', () => resolve_())
})
wss.close()
upWss.close()
await new Promise((resolve_) => wsHttp.close(resolve_))
await new Promise((resolve_) => upHttp.close(resolve_))

// Two tasks that declare how they ended, at info level — which is how a worker normally
// reports an outcome, and exactly the case that reading log levels gets wrong.
// Finished this run and due again at a named time — the shape of a polling worker, where
// `ok` and "there is another run coming" are both true at once.
const nextRun = new Date(Date.now() + 15 * 60_000).toISOString()
log.log('info', 'Finished Task 10462855 with result 0', {
  dims: { task_id: 'ota-sync-ok', company_id: 'acme' },
  meta: {
    logger: 'SystaskObject',
    task: { ok: true, result: 0, duration_ms: 12_000, reschedule_at: nextRun },
  },
})
// The other spelling: a worker that only knows "in N seconds", never an absolute time.
log.log('info', 'Finished Task 10470001 with result 0', {
  dims: { task_id: 'ota-sync-delayed', company_id: 'acme' },
  meta: { logger: 'SystaskObject', task: { ok: true, result: 0, reschedule_s: 600 } },
})
// The other spelling, and the one a real worker turned out to use: the component as a
// dimension rather than as meta.logger. It is the better place — a dim is queryable and
// shows on the terminal line — and the Tasks page read only meta.logger, so this column
// said "not reported" while the answer sat in the row.
log.log('info', 'Starting work item 10666:202', {
  dims: { task_id: 'dim-component', company_id: 'acme', component: 'RentalsUnitedProcessor' },
})
log.log('info', 'Finished Task 10666 with result 0', {
  dims: { task_id: 'dim-component', company_id: 'acme', component: 'SystaskObject' },
  meta: { task: { ok: true, result: 0 } },
})
log.log('info', 'Finished Task 10464854 with result 1', {
  dims: { task_id: 'ota-sync-failed', company_id: 'acme' },
  meta: { logger: 'SystaskObject', task: { ok: false, result: 1, duration_ms: 3_400 } },
})

// A task whose line threw: no declared outcome, so it reads as errored, and the page
// shows the exception's type and message as the reason rather than sending anyone to the
// lines to find it.
log.error('Upload Availability failed', {
  dims: { task_id: 'ota-sync-threw', company_id: 'acme' },
  meta: {
    logger: 'SLMWebsiteCommunicator',
    error: { type: 'ConnectionResetError', message: 'the OTA closed the connection', stack: 'ConnectionResetError: …' },
  },
})

await log.flush()
await until(() => pushed.length > 0, 'loki push')

// --- and the same thing from the Python client ----------------------------
// The only check that proves wire compatibility rather than assuming it: the real
// package, against the real gateway, asserted back through the console's own API. Skipped
// visibly when the venv is absent, because a silent skip is a check that stops existing.
const PY = resolve('./packages/python-client/.venv/bin/python')
const pythonRan = existsSync(PY)
if (pythonRan) {
  const py = spawn(PY, ['verify_push.py'], {
    cwd: resolve('./packages/python-client'),
    env: { ...process.env, LOGERHUB_URL: 'ws://127.0.0.1:' + GW_PORT + '/v1/stream', LOGERHUB_KEY: apiKey },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  py.stdout.on('data', (d) => process.stdout.write('[py] ' + d))
  py.stderr.on('data', (d) => process.stdout.write('[py!] ' + d))
  const code = await new Promise((r) => py.on('exit', r))
  if (code !== 0) throw new Error('the python client exited ' + code)
  console.log('python client pushed')
}
console.log('client pushed ' + pushed.flatMap((p) => p.streams).length + ' streams')

// --- log in the way the browser does, then fetch every page ---------------
function sessionCookie(email) {
  const payload = Buffer.from(JSON.stringify({ email, expires: Date.now() + 3600_000 })).toString('base64url')
  return 'logguber_session=' + payload + '.' + createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url')
}
const cookie = sessionCookie(EMAIL)
const checks = []

// The forged cookie above skips the password check. The login page posts a
// server action, which a plain fetch cannot drive, so verify the part that
// actually changed: the console must accept the hash the seed CLI writes. A
// mismatch there locks the operator out of their own console.
{
  const { verifyPassword } = await import('./apps/web/src/lib/password.ts')
  const row = new DatabaseSync(DB, { readOnly: true })
    .prepare('SELECT password_hash FROM operators WHERE email = ?')
    .get(EMAIL)
  const hash = String(row?.password_hash ?? '')
  const shape = /^scrypt\$\d+:\d+:\d+\$[0-9a-f]+\$[0-9a-f]+$/.test(hash)
  const accepts = hash ? verifyPassword(PASSWORD, hash) : false
  const rejects = hash ? !verifyPassword(PASSWORD + 'x', hash) : false
  checks.push({ path: 'seeded hash records its scrypt cost', status: 200, ok: shape, missing: shape ? [] : ['got ' + hash.slice(0, 24)] })
  checks.push({ path: 'console accepts the seeded password', status: 200, ok: accepts, missing: accepts ? [] : ['verifyPassword said no'] })
  checks.push({ path: 'console rejects a wrong password', status: 200, ok: rejects, missing: rejects ? [] : ['verifyPassword said yes'] })
  // The older two-part shape must keep working, or raising the cost would lock
  // out every operator created before the change.
  const legacySalt = 'abc123'
  const legacy = 'scrypt$' + legacySalt + '$' + scryptSync(PASSWORD, legacySalt, 64).toString('hex')
  const legacyOk = verifyPassword(PASSWORD, legacy) && !verifyPassword('nope', legacy)
  checks.push({ path: 'console still accepts a pre-change hash', status: 200, ok: legacyOk, missing: legacyOk ? [] : ['legacy hash rejected'] })
}

async function page(path, mustContain) {
  const res = await fetch('http://127.0.0.1:' + WEB_PORT + path, { headers: { cookie }, redirect: 'manual' })
  const html = await res.text()
  const missing = mustContain.filter((t) => !html.includes(t))
  checks.push({ path, status: res.status, ok: res.status === 200 && missing.length === 0, missing })
  return html
}

// Every data panel in this console is a client component that fetches after
// hydration, so the server-rendered HTML carries chrome and no data. Asserting
// log content against HTML only worked while `/` was a server-rendered search
// page. Pages are checked for rendering; the data they will fetch is checked
// against the APIs they fetch it from, which is the stronger assertion anyway.
await page('/', ['Overview'])
await page('/explorer', ['Log Explorer'])
await page('/live', ['Live Console'])
await page('/endpoints', ['API Endpoints'])
await page('/mcp', ['MCP Tools'])
await page('/websockets', ['WebSockets'])
await page('/tasks', ['Tasks'])
await page('/environments', ['Environments'])
await page('/instances', ['Instances'])
await page('/services', ['Services'])
await page('/traffic', ['Traffic Analytics'])
await page('/applications', ['Applications', 'public-api'])
await page('/keys', ['public-api'])
await page('/settings', ['Settings'])

async function api(path, check) {
  const res = await fetch('http://127.0.0.1:' + WEB_PORT + path, { headers: { cookie } })
  let body = null
  try { body = await res.json() } catch {}
  const missing = res.ok && body ? check(body) : ['status ' + res.status]
  checks.push({ path, status: res.status, ok: res.status === 200 && missing.length === 0, missing })
}

// The lines this harness pushed must come back out through the search API.
await api('/api/search?range=24h&limit=500&q=', (b) => {
  const msgs = (b.rows ?? []).map((r) => r.msg).join(' | ')
  const want = ['GET /v1/users 200', 'card declined']
  const missing = want.filter((t) => !msgs.includes(t))
  const dims = (b.rows ?? []).some((r) => r.company === 'acme' && r.user === 'u_1')
  if (!dims) missing.push('a row carrying company acme / user u_1')
  // The two addresses are different things and both have to survive the round trip: the
  // caller the service reported, and the sender the gateway observed for itself.
  const withIps = (b.rows ?? []).find((r) => r.callerIp !== undefined)
  if (!withIps) missing.push('no row carried a caller ip')
  else {
    if (withIps.callerIp !== '203.0.113.7') missing.push('callerIp=' + withIps.callerIp)
    if (!withIps.sourceIp) missing.push('a row with a caller ip lost its source ip')
    if (withIps.sourceIp === withIps.callerIp) missing.push('the two addresses collapsed into one')
  }
  return missing
})

/* Every line this harness pushes, by where it came from. Named because three separate
 * assertions pin it, and a bare 12 told the next reader nothing about what would change
 * it — the WebSocket work added five lines and broke all three at once.
 *   9 requests + 1 error + 1 404 + 1 500               = 12 http
 *   three task finish lines declaring an outcome        =  3 plain log lines
 *   one task line carrying an exception                 =  1 plain log line
 *   two lines naming their component as a dimension     =  2 plain log lines
 *   open + one frame + close on the accepted socket     =  3 ws
 *   open + close on the dialled socket                  =  2 ws
 *   the Python client's plain, two task and secret lines =  4 py (0 when skipped) */
const HTTP_LINES = 18
const WS_LINES = 5
const PYTHON_LINES = pythonRan ? 4 : 0
const TOTAL_LINES = HTTP_LINES + WS_LINES + PYTHON_LINES
/* Error-LEVEL lines, which is a different measurement from the 5xx count: two from the TS
 * client (`card declined` and the task line that threw) and one from the Python client. */
const ERROR_LINES = 2 + (pythonRan ? 1 : 0)
/* Distinct `instance` dimensions. The TS client resolves the machine's hostname; the
 * Python one is pinned to py-verify-1 so these assertions do not depend on the name of the
 * machine running the suite. */
const INSTANCES = 1 + (pythonRan ? 1 : 0)

// The whole WebSocket path, end to end: the client instrumented a real server and a
// real outbound socket, the gateway promoted the ws fields, and the query language's
// terms now actually select on them — the fake Loki above honours the label filters, so
// a term on a field the gateway failed to promote would come back empty here.
await api('/api/search?range=24h&limit=500&q=' + encodeURIComponent('kind:ws'), (b) => {
  const rows = b.rows ?? []
  const missing = []
  if (rows.length === 0) return ['no kind:ws rows at all']
  if (rows.some((r) => r.kind !== 'ws')) missing.push('kind:ws returned a row of another kind')

  const open = rows.find((r) => r.wsEvent === 'open' && r.wsRole === 'server')
  const close = rows.find((r) => r.wsEvent === 'close' && r.wsRole === 'server')
  const frame = rows.find((r) => r.wsEvent === 'message')
  const dialled = rows.find((r) => r.wsRole === 'client')

  if (!open) missing.push('no server-side open entry')
  if (!close) missing.push('no server-side close entry')
  if (!frame) missing.push('no frame entry')
  if (!dialled) missing.push('no client-side (dialled) entry')

  if (open && open.path !== '/feed') missing.push('open path=' + open.path + ', wanted /feed')
  // The handshake query, redacted on its way through the client. `?token=` is where a
  // WebSocket's credential usually lives, so this asserts both halves: the useful
  // parameter arrives, and the secret one does not.
  const q = open?.payload?.ws?.query
  if (!q) missing.push('open carries no handshake query')
  if (q && q.room !== '42') missing.push('query room=' + q.room + ', wanted 42')
  if (q && q.token !== '[redacted]') missing.push('query token=' + q.token + ', wanted [redacted]')
  if (frame && frame.payload?.ws?.query !== undefined) missing.push('a frame entry repeated the handshake query')
  if (open && !open.connectionId) missing.push('open carries no connection id')
  if (close && close.closeCode !== 4001) missing.push('close code=' + close.closeCode + ', wanted 4001')
  if (close && close.closeReason !== 'verified') missing.push('close reason=' + close.closeReason)
  if (close && close.messagesIn !== 1) missing.push('messages_in=' + close.messagesIn + ', wanted 1')
  if (close && close.duration == null) missing.push('close carries no duration')
  if (frame && frame.direction !== 'in') missing.push('frame direction=' + frame.direction)
  if (frame && frame.bytes !== 17) missing.push('frame bytes=' + frame.bytes + ', wanted 17')
  if (open && close && open.connectionId !== close.connectionId) {
    missing.push('open and close carry different connection ids')
  }
  // The url label, with the query string it never had, is what the dialled side records.
  if (dialled && dialled.path !== 'upstream.verify/feed') missing.push('dialled path=' + dialled.path)
  // resolveDims reached the entries, which is how a socket is attributed to a tenant.
  if (open && open.company !== 'acme') missing.push('open company=' + open.company + ', wanted acme')
  return missing
})

// Nothing secret left the client, checked against everything the gateway pushed rather
// than against one field. A redaction bug that writes the token into some *other* place —
// a path, a reason, an error string — would pass every assertion above and fail here.
{
  const body = JSON.stringify(pushed)
  const leaked = ['sekret'].filter((t) => body.includes(t))
  checks.push({
    path: 'no handshake credential reached Loki',
    status: 200,
    ok: leaked.length === 0,
    missing: leaked.map((t) => 'found ' + t + ' in a pushed stream'),
  })
}

// The term and the promotion have to agree, which is the failure mode a unit test cannot
// see: `connection:` compiles to a metadata filter, so this returns rows only if the
// gateway promoted connection_id under the ws section.
await api('/api/search?range=24h&limit=500&q=' + encodeURIComponent('kind:ws event:close'), (b) => {
  const rows = b.rows ?? []
  if (rows.length === 0) return ['event:close selected nothing']
  return rows.every((r) => r.wsEvent === 'close') ? [] : ['event:close returned a non-close entry']
})

// And the field that was silently matching nothing before this change.
await api('/api/search?range=24h&limit=500&q=' + encodeURIComponent('path:/v1/users'), (b) => {
  const rows = b.rows ?? []
  if (rows.length === 0) return ['path:/v1/users selected nothing — is path promoted for http?']
  return rows.every((r) => r.path === '/v1/users') ? [] : ['path: returned a row with another path']
})

// The correlation terms, which until ALWAYS_PROMOTED_DIMS existed compiled to metadata
// filters on fields the gateway never promoted — so they matched nothing on stored data
// while looking like perfectly good queries. The fake Loki honours label filters now, so
// an empty result here is a real failure rather than a harness artefact.
for (const [term, expected] of [['task:nightly-import', 10], ['trace:tr-acme', 6]]) {
  await api('/api/search?range=24h&limit=500&q=' + encodeURIComponent(term), (b) => {
    const rows = b.rows ?? []
    if (rows.length === 0) return [term + ' selected nothing — is the dimension promoted?']
    const missing = []
    if (rows.length !== expected) missing.push(term + ' matched ' + rows.length + ', wanted ' + expected)
    if (term.startsWith('task') && !rows.every((r) => r.taskId === 'nightly-import')) {
      missing.push('a row came back without the task id mapped onto it')
    }
    return missing
  })
}

// What the Python client sent, read back the way the console reads it. Every assertion
// here is a place the two clients could have disagreed on the wire: the timestamp format,
// the dims shape, the kind, the redaction.
if (pythonRan) {
  // `ok:false` is the query the Outcome column is built on, and it has to filter
// server-side: a declared failure is promoted metadata, not a line the console scans.
await api('/api/search?range=24h&limit=500&q=' + encodeURIComponent('ok:false'), (b) => {
  const rows = b.rows ?? []
  if (rows.length !== 1) return ['ok:false matched ' + rows.length + ' rows, wanted 1']
  return rows[0].taskId === 'ota-sync-failed' ? [] : ['ok:false matched ' + rows[0].taskId]
})

await api('/api/search?range=24h&limit=500&q=' + encodeURIComponent('instance:py-verify-1'), (b) => {
    const rows = b.rows ?? []
    const missing = []
    if (rows.length !== 4) return ['python rows=' + rows.length + ', wanted 4']
    const byMsg = Object.fromEntries(rows.map((r) => [r.msg, r]))
    for (const msg of ['python plain line', 'python task line one', 'python task line two', 'python secret line']) {
      if (!byMsg[msg]) missing.push('missing: ' + msg)
    }
    // The instance dimension, which is what selected these rows at all.
    if (!rows.every((r) => r.instance === 'py-verify-1')) missing.push('a python row lost its instance')
    // Python's warning maps to the wire's warn, and critical to fatal.
    if (byMsg['python task line two']?.level !== 'warn') {
      missing.push('warning mapped to ' + byMsg['python task line two']?.level + ', wanted warn')
    }
    // The task id groups, through the same promotion the TS client's lines use.
    const tasked = rows.filter((r) => r.taskId === 'py-task-1')
    if (tasked.length !== 2) missing.push('task_id grouped ' + tasked.length + ' rows, wanted 2')
    if (byMsg['python task line one']?.company !== 'acme') missing.push('a child dim did not arrive')
    // The timestamp has to be the same shape the TS client sends, or ordering breaks.
    if (!rows.every((r) => Number.isFinite(r.ts) && r.ts > 0)) missing.push('a python ts did not parse')
    return missing
  })

  // Redaction happens in the client, so nothing secret should exist anywhere in what the
  // gateway received — not in a field we thought to check, anywhere at all.
  {
    const body = JSON.stringify(pushed)
    const leaked = ['python_sekret', 'python_LEAK'].filter((t) => body.includes(t))
    checks.push({
      path: 'the python client redacted before sending',
      status: 200,
      ok: leaked.length === 0,
      missing: leaked.map((t) => 'found ' + t + ' in a pushed stream'),
    })
  }
} else {
  checks.push({
    path: 'python client (skipped: packages/python-client/.venv is missing)',
    status: 200,
    ok: true,
    missing: [],
  })
}

// The Tasks page's own API: the lines of one unit of work, reassembled. The TS client
// sent nine lines under `nightly-import` and the Python client two under `py-task-1`, so
// this asserts the grouping, the bounds and the per-task counts rather than just a 200.
await api('/api/tasks?range=24h&limit=5000', (b) => {
  const rows = b.rows ?? []
  const missing = []
  if (rows.length < 2) return ['tasks=' + rows.length + ', wanted at least the two the clients sent']
  const nightly = rows.find((r) => r.taskId === 'nightly-import')
  if (!nightly) return ['no nightly-import task']
  if (nightly.lines !== 10) missing.push('nightly-import lines=' + nightly.lines + ', wanted 10')
  // One of those ten is log.error('card declined'), so the task must read as failed.
  if (nightly.errors !== 1) missing.push('nightly-import errors=' + nightly.errors + ', wanted 1')
  if (nightly.worstLevel !== 'error') missing.push('worstLevel=' + nightly.worstLevel + ', wanted error')
  if (!(nightly.endedAt >= nightly.startedAt)) missing.push('ended before it started')
  if (nightly.durationMs !== nightly.endedAt - nightly.startedAt) missing.push('duration does not match the bounds')
  if (!nightly.services.includes('public-api')) missing.push('services=' + JSON.stringify(nightly.services))

  // A declared outcome beats a level guess, which is the whole point: both of these are
  // info-level lines, so anything reading levels would call the failed one clean.
  const ok = rows.find((r) => r.taskId === 'ota-sync-ok')
  const failed = rows.find((r) => r.taskId === 'ota-sync-failed')
  if (!ok || !failed) {
    missing.push('the declared-outcome tasks are missing')
  } else {
    if (ok.outcome !== 'ok') missing.push('ota-sync-ok outcome=' + ok.outcome + ', wanted ok')
    if (failed.outcome !== 'failed') missing.push('ota-sync-failed outcome=' + failed.outcome + ', wanted failed')
    if (failed.errors !== 0) missing.push('the failed task logged no error line, so errors should be 0')
    if (failed.result !== '1') missing.push('result=' + failed.result + ', wanted "1"')
    // The job's own measure, not the gap between its first and last line (one line: 0ms).
    if (failed.durationMs !== 3400) missing.push('durationMs=' + failed.durationMs + ', wanted the reported 3400')
    if (!failed.components.includes('SystaskObject')) missing.push('components=' + JSON.stringify(failed.components))
    // Finished and due again: both true at once, which is why they are separate fields.
    if (ok.rescheduledAt === undefined) missing.push('ota-sync-ok reported no next run')
    else if (Math.abs(ok.rescheduledAt - Date.parse(nextRun)) > 1000) {
      missing.push('next run=' + new Date(ok.rescheduledAt).toISOString() + ', wanted ' + nextRun)
    }
    // A reschedule says nothing about how this run went.
    if (ok.outcome !== 'ok') missing.push('a rescheduled task lost its outcome')
    if (failed.rescheduledAt !== undefined) missing.push('the failed task invented a next run')
  }

  // A bare delay is still a time: measured from the line that reported it.
  const delayed = rows.find((r) => r.taskId === 'ota-sync-delayed')
  if (!delayed) {
    missing.push('no ota-sync-delayed task')
  } else {
    if (delayed.rescheduleSeconds !== 600) missing.push('reschedule_s=' + delayed.rescheduleSeconds)
    if (delayed.rescheduledAt === undefined) missing.push('a delay produced no next-run time')
    else {
      const expected = delayed.endedAt + 600_000
      if (Math.abs(delayed.rescheduledAt - expected) > 2000) {
        missing.push('delay resolved to ' + new Date(delayed.rescheduledAt).toISOString())
      }
    }
  }
  // A component sent as a dimension is read the same as one sent as meta.logger.
  const dimComponent = rows.find((r) => r.taskId === 'dim-component')
  if (!dimComponent) {
    missing.push('no dim-component task')
  } else {
    const named = [...dimComponent.components].sort()
    if (named.join(',') !== 'RentalsUnitedProcessor,SystaskObject') {
      missing.push('components from a dim: ' + JSON.stringify(named))
    }
  }

  // A task whose line threw: the exception is on the row, so nobody has to open the lines.
  const threw = rows.find((r) => r.taskId === 'ota-sync-threw')
  if (!threw) {
    missing.push('no ota-sync-threw task')
  } else {
    if (threw.outcome !== 'errored') missing.push('threw outcome=' + threw.outcome + ', wanted errored')
    if (threw.exceptions !== 1) missing.push('exceptions=' + threw.exceptions + ', wanted 1')
    if (threw.exception?.type !== 'ConnectionResetError') {
      missing.push('exception type=' + threw.exception?.type)
    }
    if (threw.exception?.message !== 'the OTA closed the connection') {
      missing.push('exception message=' + threw.exception?.message)
    }
  }
  // nightly-import declared nothing but logged an error: the weaker claim.
  if (nightly.outcome !== 'errored') missing.push('nightly-import outcome=' + nightly.outcome + ', wanted errored')

  if (pythonRan) {
    const pyTask = rows.find((r) => r.taskId === 'py-task-1')
    if (!pyTask) missing.push('no py-task-1 task from the Python client')
    else {
      if (pyTask.lines !== 2) missing.push('py-task-1 lines=' + pyTask.lines + ', wanted 2')
      if (pyTask.warnings !== 1) missing.push('py-task-1 warnings=' + pyTask.warnings + ', wanted 1')
      // It declared nothing and logged no error: "said nothing", never "succeeded".
      if (pyTask.outcome !== 'unknown') missing.push('py-task-1 outcome=' + pyTask.outcome + ', wanted unknown')
    }
  }
  return missing
})

// A task's own lines are fetched with the stream and the window narrowed to that job,
// because the obvious query — every stream over the whole range — made clicking a task
// take seconds against real data. The assertion is on the compiled LogQL: a selector that
// names the service is the whole difference, and it is invisible in the results.
await api(
  '/api/search?limit=1000&service=public-api&start=' + (Date.now() - 3600_000) +
    '&end=' + Date.now() + '&q=' + encodeURIComponent('task:nightly-import'),
  (b) => {
    const missing = []
    if (!b.logql || !b.logql.includes('service="public-api"')) {
      missing.push('the selector did not name the service: ' + b.logql)
    }
    if (b.logql && b.logql.includes('service=~".+"')) missing.push('the selector still matches every stream')
    if ((b.rows ?? []).length === 0) missing.push('the narrowed query returned nothing')
    return missing
  },
)

// Exact per-environment counts, straight from Loki rather than a sample.
await api('/api/environments?range=24h', (b) => {
  const prod = (b.rows ?? []).find((r) => r.env === 'prod')
  if (!prod) return ['no prod environment']
  const missing = []
  // 12 lines went in: 11 requests and one error-level line.
  if (prod.lines !== TOTAL_LINES) missing.push('prod lines=' + prod.lines + ', wanted ' + TOTAL_LINES)
  if (prod.errors !== ERROR_LINES) missing.push('prod errors=' + prod.errors + ', wanted ' + ERROR_LINES)
  if (!prod.services.some((s) => s.service === 'public-api')) missing.push('public-api not listed under prod')
  return missing
})

// Services and instances are counted from Loki across the whole range, not
// sampled. The client stamps the hostname as its instance by default, so one
// instance must be reporting for `public-api` in `prod`.
await api('/api/services?range=24h', (b) => {
  const row = (b.rows ?? []).find((r) => r.service === 'public-api' && r.env === 'prod')
  if (!row) return ['no public-api/prod row']
  const missing = []
  if (row.lines !== TOTAL_LINES) missing.push('lines=' + row.lines + ', wanted ' + TOTAL_LINES)
  if (row.errors !== ERROR_LINES) missing.push('errors=' + row.errors + ', wanted ' + ERROR_LINES)
  if (row.instances !== INSTANCES) missing.push('instances=' + row.instances + ', wanted ' + INSTANCES)
  return missing
})

await api('/api/instances?range=24h', (b) => {
  const rows = b.rows ?? []
  if (rows.length !== INSTANCES) return ['wanted ' + INSTANCES + ' instances, got ' + rows.length]
  const missing = []
  // The lines are split across the instances, so the total is what must hold, not any
  // one row's count. Both clients report to the same service.
  const lines = rows.reduce((n, r) => n + r.lines, 0)
  if (lines !== TOTAL_LINES) missing.push('lines across instances=' + lines + ', wanted ' + TOTAL_LINES)
  if (!rows.every((r) => r.service === 'public-api')) missing.push('an instance reported another service')
  if (pythonRan && !rows.some((r) => r.instance === 'py-verify-1')) {
    missing.push("the Python client's instance is missing")
  }
  // They reported moments ago, so none may be flagged quiet.
  for (const row of rows) {
    if (row.quietForMs == null) missing.push('no last-seen for ' + row.instance)
    else if (row.quietForMs > row.resolutionMs * 2) missing.push(row.instance + ' reads as quiet')
  }
  return missing
})

// Success and error rates must come from HTTP status, not from log level. Of
// the 11 requests pushed, one is a 404 and one a 500, and BOTH were logged at
// info — so a level-based rate would report no failures at all.
await api('/api/overview?range=24h', (b) => {
  const missing = []
  if (b.classified !== 11) missing.push('classified=' + b.classified + ', wanted 11')
  if (Math.abs((b.successRate ?? 0) - 9 / 11) > 0.001) missing.push('successRate=' + b.successRate + ', wanted 9/11')
  if (Math.abs((b.clientErrorRate ?? 0) - 1 / 11) > 0.001) missing.push('clientErrorRate=' + b.clientErrorRate)
  if (Math.abs((b.serverErrorRate ?? 0) - 1 / 11) > 0.001) missing.push('serverErrorRate=' + b.serverErrorRate)
  // The level-based counter still sees exactly one error, which is what makes
  // the point: these are two different measurements of two different things.
  if (b.errors !== ERROR_LINES) missing.push('errors=' + b.errors + ', wanted ' + ERROR_LINES)
  // Two sockets were opened: one accepted, one dialled. Counted at ingest from the open
  // entries, so this is exact rather than a count of the ws lines (of which there are more).
  if (b.wsConnections !== 2) missing.push('wsConnections=' + b.wsConnections + ', wanted 2')
  return missing
})

// --- the edge agent: sink, ban and ship, through the real gateway --------------------
// Last, because every count above is of what the two clients pushed, and these lines would
// move them. Skipped visibly without cargo, as the Python leg is without its venv.
const cargoRan = spawnSync('cargo', ['--version']).status === 0
if (cargoRan) {
  console.log('building the edge agent')
  const built = spawnSync('cargo', ['build', '-q', '--manifest-path', 'packages/agent/Cargo.toml'], { stdio: 'inherit' })
  if (built.status !== 0) throw new Error('cargo build failed')
  const AGENT = resolve('packages/agent/target/debug/logerhub-agent')
  const WEB = 'http://127.0.0.1:' + WEB_PORT
  const getJson = async (path) => (await fetch(WEB + path, { headers: { cookie } })).json()
  const search = async (q) => (await getJson('/api/search?range=24h&limit=500&q=' + encodeURIComponent(q))).rows ?? []
  const requestsBefore = (await getJson('/api/overview?range=24h')).classified

  // Its own key, scoped to exactly its own services: the gateway's scope is a list, not a glob.
  const edgeKey = /lgb_[\w-]+_[\w-]+/.exec(await seed(['key', 'edge', 'edge-nginx,fail2ban', 'prod']))?.[0]
  if (!edgeKey) throw new Error('no edge key minted')

  const A = resolve('apps/ingest/data/verify-agent')
  rmSync(A, { recursive: true, force: true })
  mkdirSync(A + '/spool-a', { recursive: true })
  mkdirSync(A + '/spool-b')
  const access = A + '/access.log'
  const sock = A + '/syslog.sock'
  const clf = () => {
    const d = new Date()
    const mon = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][d.getUTCMonth()]
    const p = (n) => String(n).padStart(2, '0')
    return `${p(d.getUTCDate())}/${mon}/${d.getUTCFullYear()}:${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} +0000`
  }
  writeFileSync(
    access,
    `203.0.113.7 - - [${clf()}] "GET /login?token=s3cret_edge&next=/home HTTP/1.1" 401 12 "-" "curl/8.0"\n` +
      `198.51.100.4 - - [${clf()}] "GET / HTTP/1.1" 200 512 "https://ref.example/p?sid=s3cret_ref" "Mozilla/5.0"\n`,
  )
  writeFileSync(
    A + '/sink-a.toml',
    `spool = "${A}/spool-a"\nstate = "${A}/state-a.json"\nenv = "prod"\n\n` +
      `[[source]]\nname = "file"\nkind = "nginx"\ninput = "file"\npath = "${access}"\nservice = "edge-nginx"\n\n` +
      `[[source]]\nname = "sys"\nkind = "nginx"\ninput = "syslog"\nsocket = "${sock}"\nservice = "edge-nginx"\nformat = "json"\n`,
  )
  writeFileSync(A + '/sink-b.toml', `spool = "${A}/spool-b"\nstate = "${A}/state-b.json"\nenv = "prod"\n`)
  for (const x of ['a', 'b']) {
    writeFileSync(`${A}/ship-${x}.toml`, `url = "ws://127.0.0.1:${GW_PORT}/v1/stream"\napi_key = "${edgeKey}"\nspool = "${A}/spool-${x}"\ninstance = "edge-${x}"\n`)
  }

  run(AGENT, ['sink', '--config', A + '/sink-a.toml', '--from-start'], {}, 'sink')
  await until(() => existsSync(sock), 'the syslog socket')
  const jsonLine = JSON.stringify({
    ts: new Date().toISOString(), ip: '192.0.2.9', method: 'GET', uri: '/api/x?page=2', status: 200, bytes: 10,
    rt: 0.025, up: '10.0.0.2:8080', urt: '0.020', host: 'shop.example', ref: '', ua: 'curl/8.0',
  })
  // util-linux `logger` writes the RFC 3164 datagram nginx would. Node cannot send to a unix
  // datagram socket at all, hence the dependency — and the visible skip without it.
  const loggerRan = spawnSync('logger', ['--rfc3164', '-d', '-u', sock, '-t', 'nginx', jsonLine]).status === 0
  // One ban on each of two hosts: the repeat offender the Bans page exists to show.
  for (const x of ['a', 'b']) {
    const r = spawnSync(AGENT, ['ban', '--jail', 'sshd', '--ip', '203.0.113.7', '--action', 'ban', '--restored', '0', '--config', `${A}/sink-${x}.toml`])
    if (r.status !== 0) throw new Error('ban exited ' + r.status + ': ' + r.stderr)
  }

  const proxyWanted = 3 + (loggerRan ? 1 : 0)
  let shipA = run(AGENT, ['ship', '--config', A + '/ship-a.toml'], {}, 'ship-a')
  run(AGENT, ['ship', '--config', A + '/ship-b.toml'], {}, 'ship-b')
  await until(async () => (await search('kind:proxy')).length >= proxyWanted - 1, 'the first proxy lines')

  // ship stopped while sink keeps writing: the line must wait in the spool, not vanish.
  shipA.kill('SIGTERM')
  await new Promise((r) => shipA.on('exit', r))
  appendFileSync(access, `203.0.113.7 - - [${clf()}] "POST /login HTTP/1.1" 502 0 "-" "curl/8.0"\n`)
  await until(() => readdirSync(A + '/spool-a').some((f) => f.endsWith('.jsonl')), 'a spool file written while ship is down', 10000)
  shipA = run(AGENT, ['ship', '--config', A + '/ship-a.toml'], {}, 'ship-a')
  await until(
    async () => (await search('kind:proxy')).length >= proxyWanted && (await search('kind:ban')).length >= 2,
    'every edge line after ship restarted',
  )

  await api('/api/search?range=24h&limit=500&q=' + encodeURIComponent('kind:proxy'), (b) => {
    const rows = b.rows ?? []
    const missing = []
    if (rows.length !== proxyWanted) missing.push('proxy rows=' + rows.length + ', wanted ' + proxyWanted)
    if (!rows.every((r) => r.ip)) missing.push('a proxy row without ip')
    if (!rows.every((r) => r.instance === 'edge-a')) missing.push('a proxy row lost its instance')
    if (JSON.stringify(b).includes('s3cret')) missing.push('a query or referer secret reached the console')
    if (!rows.some((r) => r.status === 502 && r.level === 'error')) missing.push('the line written while ship was down')
    if (loggerRan) {
      const viaSyslog = rows.find((r) => r.ip === '192.0.2.9')
      if (!viaSyslog) missing.push('the syslog line')
      else if (viaSyslog.duration !== 25 || viaSyslog.upstream !== '10.0.0.2:8080') missing.push('syslog json lost duration/upstream')
    }
    return missing
  })
  if (!loggerRan) checks.push({ path: 'agent syslog input (skipped: util-linux logger is missing)', status: 200, ok: true, missing: [] })

  await api('/api/search?range=24h&limit=500&q=' + encodeURIComponent('ip:203.0.113.7'), (b) => {
    const kinds = new Set((b.rows ?? []).map((r) => r.kind))
    return ['proxy', 'ban'].filter((k) => !kinds.has(k)).map((k) => 'ip: found no ' + k + ' row')
  })

  const { banSummary } = await import('./apps/web/src/lib/edge.ts')
  await api('/api/search?range=24h&limit=500&q=' + encodeURIComponent('kind:ban'), (b) => {
    const s = banSummary(b.rows ?? [], { startMs: Date.now() - 86_400_000, endMs: Date.now() + 60_000, buckets: 24 })
    const missing = []
    if (s.current.length !== 2) missing.push('banned now=' + s.current.length + ', wanted 2')
    const rep = s.repeat.find((r) => r.ip === '203.0.113.7')
    if (!rep || rep.instances.join(',') !== 'edge-a,edge-b') missing.push('no repeat offender across edge-a and edge-b')
    return missing
  })

  await api('/api/overview?range=24h', (b) =>
    b.classified === requestsBefore ? [] : ['proxy lines moved the request count: ' + requestsBefore + ' -> ' + b.classified],
  )
  await page('/edge', ['Edge'])
  await page('/bans', ['Bans'])

  // --- the map and attacks: a located flood, then a ban that does not stop it ------------
  // After the counts above, which these lines would move. 81.2.69.142 is London in the test
  // database; 120 lines in one minute is a flood at EDGE_FLOOD_PER_MIN=50.
  let flood = ''
  for (let i = 0; i < 120; i++) flood += `81.2.69.142 - - [${clf()}] "GET /api/items HTTP/1.1" 200 64 "-" "flood/1.0"\n`
  appendFileSync(access, flood)
  await until(async () => (await search('kind:proxy ip:81.2.69.142')).length >= 120, 'the flood lines')
  // A jail that does not cover HTTP: the operator's rule is that this is still going on.
  const banned = spawnSync(AGENT, ['ban', '--jail', 'sshd', '--ip', '81.2.69.142', '--action', 'ban', '--restored', '0', '--config', `${A}/sink-a.toml`])
  if (banned.status !== 0) throw new Error('ban exited ' + banned.status + ': ' + banned.stderr)
  await until(async () => (await search('kind:ban ip:81.2.69.142')).length >= 1, 'the flood ban')

  await api('/api/search?range=24h&limit=500&q=' + encodeURIComponent('country:GB'), (b) => {
    const rows = b.rows ?? []
    const missing = []
    if (rows.filter((r) => r.kind === 'proxy').length < 120) missing.push('country:GB found ' + rows.length + ' rows, wanted the 120 flood lines')
    if (!rows.every((r) => r.country === 'GB')) missing.push('a country:GB row without country GB')
    return missing
  })
  // The overview caches for 10 s; wait for one built after the ban landed.
  let edge
  await until(async () => {
    edge = await getJson('/api/edge?range=15m')
    return edge.attacks?.some((a) => a.source === '81.2.69.142' && a.targets?.some((t) => t.ban))
  }, 'the flood and its ban in /api/edge', 30000)
  await api('/api/edge?range=15m', (o) => {
    const missing = []
    if (o.geo?.mode !== 'file' || o.geo?.loaded !== true) missing.push('geo=' + JSON.stringify(o.geo))
    const london = (o.locations ?? []).find((l) => l.country === 'GB' && l.city === 'London')
    if (!london) missing.push('no London location')
    const a = (o.attacks ?? []).find((x) => x.source === '81.2.69.142')
    if (!a) missing.push('no attack from 81.2.69.142')
    else {
      if (a.kind !== 'flood') missing.push('kind=' + a.kind + ', wanted flood')
      if (a.status !== 'ongoing') missing.push('banned in sshd but still sending must be going on, got ' + a.status)
      if (!(a.note ?? '').startsWith('banned in sshd')) missing.push('note=' + a.note)
      if (london && london.attackId !== a.id) missing.push('London is not marked as the attacker')
    }
    return missing
  })
  await page('/edge', ['Edge'])
} else {
  checks.push({ path: 'edge agent (skipped: cargo is missing)', status: 200, ok: true, missing: [] })
}

// --- central log levels: set for a service, followed by its client ------------------------
// After every count above, which these lines would move. The level is written the way the
// console's action writes it, then the gateway is told as the action tells it.
{
  const levelsDb = new DatabaseSync(DB_ABS)
  levelsDb.prepare('INSERT INTO service_levels (service, send_level, print_level, updated_at) VALUES (?, ?, NULL, ?)').run('office-api', 'warn', Date.now())
  levelsDb.close()
  await fetch('http://127.0.0.1:' + GW_PORT + '/internal/reload', { method: 'POST', headers: { 'x-console-secret': CONSOLE_SECRET } })
  const notices = []
  const realWrite = process.stderr.write.bind(process.stderr)
  process.stderr.write = (s, ...rest) => { if (String(s).includes('logerhub:')) notices.push(String(s)); return realWrite(s, ...rest) }
  const office = createLogger({
    url: 'ws://127.0.0.1:' + GW_PORT + '/v1/stream',
    apiKey, service: 'office-api', env: 'prod', level: 'debug',
    onError: (e) => console.log('[client!] ' + e.message),
  })
  office.info('levels: warm up')
  await until(async () => notices.length > 0, 'the levels notice from the client')
  office.info('levels: dropped by the console')
  office.warn('levels: kept by the console')
  await office.flush()
  await office.close()
  process.stderr.write = realWrite
  const levelRows = async () => {
    const res = await fetch('http://127.0.0.1:' + WEB_PORT + '/api/search?range=24h&limit=500&q=' + encodeURIComponent('levels'), { headers: { cookie } })
    return ((await res.json()).rows ?? []).filter((r) => r.service === 'office-api').map((r) => r.msg)
  }
  await until(async () => (await levelRows()).includes('levels: kept by the console'), 'the warn line')
  const got = await levelRows()
  const missing = []
  if (got.includes('levels: dropped by the console')) missing.push('an info line was sent despite the console\'s warn level')
  if (!notices.some((n) => n.includes('send level warn set by LogerHUB (overrides level: "debug")'))) missing.push('no override notice: ' + JSON.stringify(notices))
  checks.push({ path: 'central log levels: console warn beats the client\'s level: "debug"', status: 200, ok: missing.length === 0, missing })
  await api('/api/service-levels', (b) => (b.levels?.['office-api']?.send === 'warn' ? [] : ['service-levels=' + JSON.stringify(b.levels)]))
}

// An unauthenticated request must be redirected with a real status and must
// carry no console data. The status is asserted now that src/proxy.ts decides
// this before rendering starts; it used to arrive as a meta refresh inside a
// 200, because the root loading boundary flushes the shell before the page's
// own redirect runs.
{
  const res = await fetch('http://127.0.0.1:' + WEB_PORT + '/', { redirect: 'manual' })
  const html = res.status === 200 ? await res.text() : ''
  const redirected = res.status >= 300 && res.status < 400
  // Strings that only appear once a panel has real data in it.
  const leaked = ['GET /v1/users 200', 'card declined', 'acme', 'globex'].filter((t) => html.includes(t))
  const missing = []
  if (!redirected) missing.push('not redirected, status ' + res.status)
  if (redirected && !(res.headers.get('location') ?? '').includes('/login')) {
    missing.push('redirected to ' + res.headers.get('location'))
  }
  if (leaked.length) missing.push('leaked: ' + leaked.join(', '))
  checks.push({ path: '/ (no cookie)', status: res.status, ok: missing.length === 0, missing })
}

// The live relay must refuse an unauthenticated caller too.
const anonLive = await fetch('http://127.0.0.1:' + WEB_PORT + '/api/live', { redirect: 'manual' })
checks.push({ path: '/api/live (no cookie)', status: anonLive.status, ok: anonLive.status === 401, missing: [] })

console.log('\n--- console checks ---')
for (const c of checks) {
  console.log((c.ok ? 'PASS' : 'FAIL') + '  ' + c.path + '  [' + c.status + ']' + (c.missing.length ? '  missing: ' + c.missing.join(', ') : ''))
}

await log.close()
cleanup()
const failed = checks.filter((c) => !c.ok)
if (failed.length) {
  console.error('\n' + failed.length + ' check(s) failed')
  process.exit(1)
}
console.log('\nPASS: gateway, client, Loki push, explorer, environments, live and settings all work together')
process.exit(0)
