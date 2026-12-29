import { afterEach, expect, it } from 'vitest'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import WebSocket from 'ws'

/** Editing a key's services in the console: a connection writing a service the key no
 *  longer covers is closed at the next reload, and the others stay open. */

const SRC = join(import.meta.dirname, '..', 'src')
let child: ChildProcess | undefined
let dir: string | undefined
afterEach(() => {
  child?.kill()
  if (dir) rmSync(dir, { recursive: true, force: true })
})

it('closes only the connections for a removed service', async () => {
  dir = mkdtempSync(join(tmpdir(), 'scope-'))
  const db = join(dir, 'db.sqlite')
  const out = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', join(SRC, 'seed.ts'), 'key', 'edge', 'edge-nginx,edge-apache', 'prod'], {
    env: { ...process.env, LOGGUBER_DB: db }, encoding: 'utf8',
  })
  const key = /lgb_[\w-]+_[\w-]+/.exec(out.stdout)?.[0]
  expect(key).toBeDefined()

  const port = 20000 + Math.floor(Math.random() * 20000)
  child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', join(SRC, 'server.ts')], {
    env: { ...process.env, PORT: String(port), LOGGUBER_DB: db, CONSOLE_SECRET: 's3cret-console', BOOTSTRAP_ADMIN: 'off', GEOIP: 'off' },
    stdio: 'ignore',
  })
  const base = 'http://127.0.0.1:' + port
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + '/health')).ok) break } catch {}
    await new Promise((r) => setTimeout(r, 100))
  }

  const open = (service: string) =>
    new Promise<{ ws: WebSocket; closed: Promise<number> }>((resolve, reject) => {
      const ws = new WebSocket('ws://127.0.0.1:' + port + '/v1/stream?service=' + service + '&env=prod', { headers: { authorization: 'Bearer ' + key } })
      const closed = new Promise<number>((r) => ws.on('close', (code) => r(code)))
      ws.on('message', () => resolve({ ws, closed }))
      ws.on('error', reject)
    })
  const nginx = await open('edge-nginx')
  const apache = await open('edge-apache')

  // The console's edit: edge-apache removed.
  const sql = new DatabaseSync(db)
  sql.prepare('UPDATE api_keys SET service_scope = ?').run(JSON.stringify(['edge-nginx']))
  sql.close()
  const res = await fetch(base + '/internal/reload', { method: 'POST', headers: { 'x-console-secret': 's3cret-console' } })
  expect(await res.json()).toMatchObject({ closed: 1 })

  expect(await apache.closed).toBe(4403)
  let nginxOpen = true
  nginx.closed.then(() => { nginxOpen = false })
  await new Promise((r) => setTimeout(r, 300))
  expect(nginxOpen).toBe(true)
  nginx.ws.close()
}, 30_000)

it('refuses a batch for a removed service even when no reload arrives', async () => {
  dir = mkdtempSync(join(tmpdir(), 'scope-'))
  const db = join(dir, 'db.sqlite')
  const out = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', join(SRC, 'seed.ts'), 'key', 'edge', 'edge-nginx,edge-apache', 'prod'], {
    env: { ...process.env, LOGGUBER_DB: db }, encoding: 'utf8',
  })
  const key = /lgb_[\w-]+_[\w-]+/.exec(out.stdout)?.[0]
  const port = 20000 + Math.floor(Math.random() * 20000)
  child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', join(SRC, 'server.ts')], {
    env: { ...process.env, PORT: String(port), LOGGUBER_DB: db, CONSOLE_SECRET: 's3cret-console', BOOTSTRAP_ADMIN: 'off', GEOIP: 'off', LOKI_URL: 'http://127.0.0.1:1' },
    stdio: 'ignore',
  })
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch('http://127.0.0.1:' + port + '/health')).ok) break } catch {}
    await new Promise((r) => setTimeout(r, 100))
  }
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/v1/stream?service=edge-apache&env=prod', { headers: { authorization: 'Bearer ' + key } })
  const frames: string[] = []
  const closed = new Promise<number>((r) => ws.on('close', (code) => r(code)))
  await new Promise<void>((r) => ws.on('message', (m) => { frames.push(String(m)); r() }))

  // The console's edit lands in the database, but its notice to the gateway is lost.
  const sql = new DatabaseSync(db)
  sql.prepare('UPDATE api_keys SET service_scope = ?').run(JSON.stringify(['edge-nginx']))
  sql.close()

  ws.send(JSON.stringify({ t: 'batch', id: 'b1', entries: [{ ts: new Date().toISOString(), level: 'info', msg: 'hi' }] }))
  expect(await closed).toBe(4403)
  expect(frames.some((f) => f.includes('"ack"'))).toBe(false)
}, 30_000)

it('refuses a batch on a key revoked without a reload', async () => {
  dir = mkdtempSync(join(tmpdir(), 'scope-'))
  const db = join(dir, 'db.sqlite')
  const out = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', join(SRC, 'seed.ts'), 'key', 'edge', 'edge-nginx', 'prod'], {
    env: { ...process.env, LOGGUBER_DB: db }, encoding: 'utf8',
  })
  const key = /lgb_[\w-]+_[\w-]+/.exec(out.stdout)?.[0]
  const port = 20000 + Math.floor(Math.random() * 20000)
  child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', join(SRC, 'server.ts')], {
    env: { ...process.env, PORT: String(port), LOGGUBER_DB: db, CONSOLE_SECRET: 's3cret-console', BOOTSTRAP_ADMIN: 'off', GEOIP: 'off', LOKI_URL: 'http://127.0.0.1:1' },
    stdio: 'ignore',
  })
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch('http://127.0.0.1:' + port + '/health')).ok) break } catch {}
    await new Promise((r) => setTimeout(r, 100))
  }
  const ws = new WebSocket('ws://127.0.0.1:' + port + '/v1/stream?service=edge-nginx&env=prod', { headers: { authorization: 'Bearer ' + key } })
  const closed = new Promise<number>((r) => ws.on('close', (code) => r(code)))
  await new Promise<void>((r) => ws.once('message', () => r()))
  const sql = new DatabaseSync(db)
  sql.prepare('UPDATE api_keys SET disabled_at = ?').run(Date.now())
  sql.close()
  ws.send(JSON.stringify({ t: 'batch', id: 'b1', entries: [{ ts: new Date().toISOString(), level: 'info', msg: 'hi' }] }))
  expect(await closed).toBe(4401)
}, 30_000)

it('refuses a batch once the key no longer allows the sender address, and on reload', async () => {
  dir = mkdtempSync(join(tmpdir(), 'scope-'))
  const db = join(dir, 'db.sqlite')
  const out = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', join(SRC, 'seed.ts'), 'key', 'edge', 'edge-nginx', 'prod'], {
    env: { ...process.env, LOGGUBER_DB: db }, encoding: 'utf8',
  })
  const key = /lgb_[\w-]+_[\w-]+/.exec(out.stdout)?.[0]
  const port = 20000 + Math.floor(Math.random() * 20000)
  child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', join(SRC, 'server.ts')], {
    env: { ...process.env, PORT: String(port), LOGGUBER_DB: db, CONSOLE_SECRET: 's3cret-console', BOOTSTRAP_ADMIN: 'off', GEOIP: 'off', LOKI_URL: 'http://127.0.0.1:1' },
    stdio: 'ignore',
  })
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch('http://127.0.0.1:' + port + '/health')).ok) break } catch {}
    await new Promise((r) => setTimeout(r, 100))
  }
  const connect = () => new Promise<{ ws: WebSocket; closed: Promise<number> }>((resolve) => {
    const ws = new WebSocket('ws://127.0.0.1:' + port + '/v1/stream?service=edge-nginx&env=prod', { headers: { authorization: 'Bearer ' + key } })
    const closed = new Promise<number>((r) => ws.on('close', (code) => r(code)))
    ws.once('message', () => resolve({ ws, closed }))
  })
  const a = await connect()
  const b = await connect()
  // Only 192.0.2.0/24 may send now; this test connects from 127.0.0.1.
  const sql = new DatabaseSync(db)
  sql.prepare('UPDATE api_keys SET ip_allowlist = ?').run(JSON.stringify(['192.0.2.0/24']))
  sql.close()
  a.ws.send(JSON.stringify({ t: 'batch', id: 'b1', entries: [{ ts: new Date().toISOString(), level: 'info', msg: 'hi' }] }))
  expect(await a.closed).toBe(4403)
  const res = await fetch('http://127.0.0.1:' + port + '/internal/reload', { method: 'POST', headers: { 'x-console-secret': 's3cret-console' } })
  expect(await res.json()).toMatchObject({ closed: 1 })
  expect(await b.closed).toBe(4403)
}, 30_000)
