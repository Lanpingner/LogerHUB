import { describe, expect, test } from 'vitest'
import { createOverviewCache } from '../src/lib/edge-cache'

/** The route's cache: one load per range at a time, kept 10 s from when it finished, and
 *  never pinned by a load that hangs. */

const deferred = <T>() => {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((a, b) => { resolve = a; reject = b })
  return { promise, resolve, reject }
}

describe('createOverviewCache', () => {
  test('callers during a load share it, however long it takes', async () => {
    let now = 0
    let loads = 0
    const d = deferred<string>()
    const cache = createOverviewCache<string>({ ttlMs: 10_000, timeoutMs: 60_000, now: () => now })
    const load = () => { loads++; return d.promise }
    const a = cache.get('15', load)
    now = 30_000
    const b = cache.get('15', load)
    d.resolve('x')
    expect(await a).toBe('x')
    expect(await b).toBe('x')
    expect(loads).toBe(1)
  })

  test('the 10 s start when the load finishes', async () => {
    let now = 0
    let loads = 0
    const cache = createOverviewCache<number>({ ttlMs: 10_000, timeoutMs: 60_000, now: () => now })
    const load = async () => { loads++; now += 8_000; return loads }
    expect(await cache.get('15', load)).toBe(1)
    now += 9_000
    expect(await cache.get('15', load)).toBe(1)
    now += 2_000
    expect(await cache.get('15', load)).toBe(2)
  })

  test('a failed load is not kept', async () => {
    let calls = 0
    const cache = createOverviewCache<number>({ ttlMs: 10_000, timeoutMs: 60_000, now: () => 0 })
    await expect(cache.get('15', async () => { calls++; throw new Error('loki down') })).rejects.toThrow('loki down')
    expect(await cache.get('15', async () => { calls++; return 7 })).toBe(7)
    expect(calls).toBe(2)
  })

  test('a load that hangs times out and is dropped', async () => {
    const cache = createOverviewCache<number>({ ttlMs: 10_000, timeoutMs: 20, now: () => 0 })
    await expect(cache.get('15', () => new Promise<number>(() => {}))).rejects.toThrow(/timed out/)
    expect(await cache.get('15', async () => 3)).toBe(3)
  })
})
