import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseServices } from '../src/lib/key-scope'

/** Changing which services an existing key may write: same key, same secret. */

describe('parseServices', () => {
  test('a comma or space list, deduplicated', () => {
    expect(parseServices('edge-nginx, fail2ban  edge-nginx')).toEqual({ ok: true, services: ['edge-nginx', 'fail2ban'] })
  })
  test('at least one', () => {
    expect(parseServices('  ')).toEqual({ ok: false, error: 'Name at least one service the key may write.' })
  })
  test('names the gateway accepts only', () => {
    expect(parseServices('edge-*')).toEqual({ ok: false, error: 'Service names must be alphanumeric.' })
    expect(parseServices('a b/c')).toEqual({ ok: false, error: 'Service names must be alphanumeric.' })
  })
})

describe('setKeyServices', () => {
  let dir: string
  let store: typeof import('../src/lib/store')
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'keys-'))
    process.env.LOGGUBER_DB = join(dir, 'db.sqlite')
    const { openStore } = await import('../../ingest/src/store.ts')
    openStore(process.env.LOGGUBER_DB)
    store = await import('../src/lib/store')
    store.insertKey({ id: 'k1', name: 'edge', key_id: 'kid1', secret_hash: 'h', service_scope: ['edge-nginx'], env_scope: ['prod'], ip_allowlist: [] })
    store.insertKey({ id: 'k2', name: 'old', key_id: 'kid2', secret_hash: 'h', service_scope: ['a'], env_scope: ['prod'], ip_allowlist: [] })
    store.disableKey('k2')
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  test('adds a service without touching the secret or the rest of the key', () => {
    expect(store.setKeyServices('k1', ['edge-nginx', 'edge-apache'])).toBe(true)
    const k = store.keys().find((x) => x.id === 'k1')!
    expect(k.service_scope).toEqual(['edge-nginx', 'edge-apache'])
    expect(k.key_id).toBe('kid1')
    expect(k.env_scope).toEqual(['prod'])
  })

  test('a revoked key cannot be changed', () => {
    expect(store.setKeyServices('k2', ['b'])).toBe(false)
    expect(store.keys().find((x) => x.id === 'k2')!.service_scope).toEqual(['a'])
  })

  test('an unknown key changes nothing', () => {
    expect(store.setKeyServices('nope', ['b'])).toBe(false)
  })
})
