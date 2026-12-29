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
  expect(await res.json()).toEqual({ closed: 1 })

  expect(await apache.closed).toBe(4403)
  let nginxOpen = true
  nginx.closed.then(() => { nginxOpen = false })
  await new Promise((r) => setTimeout(r, 300))
  expect(nginxOpen).toBe(true)
  nginx.ws.close()
}, 30_000)
