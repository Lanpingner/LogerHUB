import { afterEach, describe, expect, it } from 'vitest'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import WebSocket from 'ws'
import { parseServiceLevels } from '@logguber/shared'

/** Log levels set in the console reach a service's clients: in hello on connect, and as a
 *  config frame on the reload that follows a change. */

describe('parseServiceLevels', () => {
  it('accepts nothing set and known levels', () => {
    expect(parseServiceLevels({})).toEqual({})
    expect(parseServiceLevels({ send: 'warn' })).toEqual({ send: 'warn' })
    expect(parseServiceLevels({ send: 'info', print: 'debug' })).toEqual({ send: 'info', print: 'debug' })
  })
  it('refuses anything else whole', () => {
    for (const v of [{ send: 'trace' }, { print: 7 }, 5, [], null, 'info', { send: 'info', print: 'loud' }])
      expect(parseServiceLevels(v), JSON.stringify(v)).toBeNull()
  })
})

const SRC = join(import.meta.dirname, '..', 'src')
let child: ChildProcess | undefined
let dir: string | undefined
afterEach(() => {
  child?.kill()
  if (dir) rmSync(dir, { recursive: true, force: true })
})

async function gateway(extraEnv: Record<string, string> = {}) {
  dir = mkdtempSync(join(tmpdir(), 'levels-'))
  const db = join(dir, 'db.sqlite')
  const out = spawnSync(process.execPath, ['--experimental-strip-types', '--no-warnings', join(SRC, 'seed.ts'), 'key', 'k', 'api,worker', 'prod'], {
    env: { ...process.env, LOGGUBER_DB: db }, encoding: 'utf8',
  })
  const key = /lgb_[\w-]+_[\w-]+/.exec(out.stdout)![0]
  const port = 20000 + Math.floor(Math.random() * 20000)
  child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', join(SRC, 'server.ts')], {
    env: { ...process.env, PORT: String(port), LOGGUBER_DB: db, CONSOLE_SECRET: 'sec', BOOTSTRAP_ADMIN: 'off', GEOIP: 'off', LOKI_URL: 'http://127.0.0.1:1', ...extraEnv },
    stdio: 'ignore',
  })
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch('http://127.0.0.1:' + port + '/health')).ok) break } catch {}
    await new Promise((r) => setTimeout(r, 100))
  }
  const connect = (service: string) =>
    new Promise<{ ws: WebSocket; frames: Record<string, unknown>[] }>((resolve) => {
      const ws = new WebSocket('ws://127.0.0.1:' + port + '/v1/stream?service=' + service + '&env=prod', { headers: { authorization: 'Bearer ' + key } })
      const frames: Record<string, unknown>[] = []
      ws.on('message', (m) => {
        frames.push(JSON.parse(String(m)))
        if (frames.length === 1) resolve({ ws, frames })
      })
    })
  const set = (service: string, send: string | null, print: string | null) => {
    const sql = new DatabaseSync(db)
    sql.prepare('INSERT INTO service_levels (service, send_level, print_level, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(service) DO UPDATE SET send_level = excluded.send_level, print_level = excluded.print_level, updated_at = excluded.updated_at')
      .run(service, send, print, Date.now())
    sql.close()
  }
  const clear = (service: string) => {
    const sql = new DatabaseSync(db)
    sql.prepare('DELETE FROM service_levels WHERE service = ?').run(service)
    sql.close()
  }
  const reload = async () => (await fetch('http://127.0.0.1:' + port + '/internal/reload', { method: 'POST', headers: { 'x-console-secret': 'sec' } })).json()
  const settle = () => new Promise((r) => setTimeout(r, 300))
  return { connect, set, clear, reload, settle }
}

describe('the gateway', () => {
  it('puts the levels in hello', async () => {
    const g = await gateway()
    const before = await g.connect('api')
    expect(before.frames[0]).toMatchObject({ t: 'hello', levels: {} })
    g.set('api', 'info', null)
    const after = await g.connect('api')
    expect(after.frames[0]).toMatchObject({ t: 'hello', levels: { send: 'info' } })
    before.ws.close(); after.ws.close()
  }, 30_000)

  it('sends config to open connections whose levels changed, and only those', async () => {
    const g = await gateway()
    const a1 = await g.connect('api')
    const a2 = await g.connect('api')
    const w = await g.connect('worker')
    g.set('api', 'warn', 'info')
    expect(await g.reload()).toEqual({ closed: 0, configured: 2 })
    await g.settle()
    for (const c of [a1, a2]) expect(c.frames.slice(1)).toEqual([{ t: 'config', levels: { send: 'warn', print: 'info' } }])
    expect(w.frames.slice(1)).toEqual([])

    // Nothing changed: nothing sent.
    expect(await g.reload()).toEqual({ closed: 0, configured: 0 })
    await g.settle()
    expect(a1.frames).toHaveLength(2)

    // Cleared: back to the host's own settings.
    g.clear('api')
    expect(await g.reload()).toEqual({ closed: 0, configured: 2 })
    await g.settle()
    expect(a1.frames[2]).toEqual({ t: 'config', levels: {} })
    for (const c of [a1, a2, w]) c.ws.close()
  }, 30_000)
})

describe('a reload that never arrives', () => {
  it('the gateway re-reads the levels on its own and sends the change', async () => {
    const g = await gateway({ LEVELS_RECHECK_MS: '200' })
    const a = await g.connect('api')
    g.set('api', 'error', null)
    // No reload: the console's call was lost.
    await new Promise((r) => setTimeout(r, 1000))
    expect(a.frames.slice(1)).toEqual([{ t: 'config', levels: { send: 'error' } }])
    a.ws.close()
  }, 30_000)
})
