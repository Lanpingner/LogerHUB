import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseLevelChoice } from '../src/lib/key-scope'

/** The console's side of central log levels: what an operator may choose, and storing it. */

describe('parseLevelChoice', () => {
  test('a level, or empty for "set on the host"', () => {
    expect(parseLevelChoice('info')).toBe('info')
    expect(parseLevelChoice('')).toBeUndefined()
    expect(parseLevelChoice('  ')).toBeUndefined()
  })
  test('anything else is invalid', () => {
    expect(parseLevelChoice('trace')).toBe('invalid')
    expect(parseLevelChoice('INFO; drop')).toBe('invalid')
  })
})

describe('service levels in the store', () => {
  let dir: string
  let store: typeof import('../src/lib/store')
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'levels-web-'))
    process.env.LOGGUBER_DB = join(dir, 'db.sqlite')
    const { openStore } = await import('../../ingest/src/store.ts')
    openStore(process.env.LOGGUBER_DB)
    store = await import('../src/lib/store')
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  test('round trip, per service', () => {
    store.setServiceLevels('api', { send: 'info' })
    store.setServiceLevels('worker', { send: 'warn', print: 'debug' })
    expect(store.serviceLevelsAll()).toEqual({ api: { send: 'info' }, worker: { send: 'warn', print: 'debug' } })
  })

  test('changing one level keeps the service to one row', () => {
    store.setServiceLevels('api', { print: 'error' })
    expect(store.serviceLevelsAll().api).toEqual({ print: 'error' })
  })

  test('clearing both removes the service', () => {
    store.setServiceLevels('api', {})
    expect(store.serviceLevelsAll().api).toBeUndefined()
  })
})
