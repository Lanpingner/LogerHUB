import { afterEach, describe, expect, it, vi } from 'vitest'
import { PassThrough } from 'node:stream'
import { createLogger } from '../src/logger'
import { createStubGateway, type StubGateway, type StubGatewayOptions } from './helpers/stub-gateway'
import { base, sleep, waitFor } from './helpers/fixtures'

/** Levels set in the LogerHUB console win over the host's own: they arrive in hello and in
 *  config frames, and last for the life of the process. */

const gateways: StubGateway[] = []
const closeables: Array<{ close(): Promise<void> }> = []
afterEach(async () => {
  for (const c of closeables.splice(0)) await c.close()
  for (const g of gateways.splice(0)) await g.close()
  vi.restoreAllMocks()
  delete process.env.LOGERHUB_LEVEL
})
async function gateway(opts?: StubGatewayOptions) {
  const g = await createStubGateway(opts)
  gateways.push(g)
  return g
}
const sent = (g: StubGateway) => g.batches.flatMap((b) => b.entries.map((e) => e.level + ':' + e.msg))
function printed() {
  const stream = new PassThrough()
  let text = ''
  stream.on('data', (d) => { text += String(d) })
  return { stream, text: () => text }
}
function notices() {
  const lines: string[] = []
  vi.spyOn(process.stderr, 'write').mockImplementation(((s: string | Uint8Array) => { lines.push(String(s)); return true }) as typeof process.stderr.write)
  return lines
}

describe('send level', () => {
  it('from hello: info is dropped and warn is sent', async () => {
    const g = await gateway({ hello: { levels: { send: 'warn' } } })
    const log = createLogger({ ...base, url: g.url })
    closeables.push(log)
    await waitFor(() => g.conns.length === 1)
    await sleep(50)
    log.info('quiet')
    log.warn('loud')
    await log.flush()
    expect(sent(g)).toEqual(['warn:loud'])
  })

  it('wins over LOGERHUB_LEVEL and is undone by a clear', async () => {
    process.env.LOGERHUB_LEVEL = 'debug'
    const lines = notices()
    const g = await gateway()
    const log = createLogger({ ...base, url: g.url })
    closeables.push(log)
    await waitFor(() => g.conns.length === 1)
    g.conns[0].send({ t: 'config', levels: { send: 'error' } })
    await sleep(100)
    log.warn('dropped')
    log.error('kept')
    g.conns[0].send({ t: 'config', levels: {} })
    await sleep(100)
    log.debug('back to the host')
    await log.flush()
    expect(sent(g)).toEqual(['error:kept', 'debug:back to the host'])
    expect(lines.filter((l) => l.includes('send level error set by LogerHUB (overrides LOGERHUB_LEVEL=debug)'))).toHaveLength(1)
    expect(lines.some((l) => l.includes('send level set by LogerHUB cleared (back to LOGERHUB_LEVEL=debug)'))).toBe(true)
    // The notice is printed, never sent.
    expect(sent(g).some((s) => s.includes('LogerHUB'))).toBe(false)
  })

  it('wins over the level passed in code', async () => {
    notices()
    const g = await gateway({ hello: { levels: { send: 'error' } } })
    const log = createLogger({ ...base, url: g.url, level: 'debug' })
    closeables.push(log)
    await waitFor(() => g.conns.length === 1)
    await sleep(50)
    log.info('dropped')
    log.error('kept')
    await log.flush()
    expect(sent(g)).toEqual(['error:kept'])
  })

  it('entries already queued before the change are still sent', async () => {
    notices()
    const g = await gateway({ withholdHello: true })
    const log = createLogger({ ...base, url: g.url })
    closeables.push(log)
    await waitFor(() => g.conns.length === 1)
    log.info('queued before')
    g.conns[0].send({ t: 'hello', maxEntriesPerBatch: 500, maxBatchBytes: 1048576, ackWindow: 8, levels: { send: 'error' } })
    await sleep(100)
    log.info('after')
    await log.flush()
    expect(sent(g)).toEqual(['info:queued before'])
  })

  it('a malformed levels value changes nothing', async () => {
    const lines = notices()
    const g = await gateway()
    const log = createLogger({ ...base, url: g.url })
    closeables.push(log)
    await waitFor(() => g.conns.length === 1)
    for (const levels of [{ send: 'trace' }, 5, [], null, { send: 'info', print: 'loud' }]) g.conns[0].sendRaw(JSON.stringify({ t: 'config', levels }))
    await sleep(100)
    log.debug('still sent')
    await log.flush()
    expect(sent(g)).toEqual(['debug:still sent'])
    expect(lines.some((l) => l.includes('LogerHUB'))).toBe(false)
  })

  it('the same levels again print no second notice', async () => {
    const lines = notices()
    const g = await gateway()
    const log = createLogger({ ...base, url: g.url })
    closeables.push(log)
    await waitFor(() => g.conns.length === 1)
    g.conns[0].send({ t: 'config', levels: { send: 'info' } })
    g.conns[0].send({ t: 'config', levels: { send: 'info' } })
    await sleep(100)
    expect(lines.filter((l) => l.includes('send level info set by LogerHUB'))).toHaveLength(1)
  })
})

describe('print level', () => {
  it('turns printing on at that level when the host had it off, and a clear turns it off', async () => {
    notices()
    const out = printed()
    const g = await gateway()
    const log = createLogger({ ...base, url: g.url, console: { enabled: false, stream: out.stream as unknown as NodeJS.WriteStream, color: false } })
    closeables.push(log)
    await waitFor(() => g.conns.length === 1)
    log.info('before')
    g.conns[0].send({ t: 'config', levels: { print: 'warn' } })
    await sleep(100)
    log.info('below')
    log.warn('above')
    g.conns[0].send({ t: 'config', levels: {} })
    await sleep(100)
    log.error('after clear')
    await log.flush()
    expect(out.text()).toContain('above')
    expect(out.text()).not.toContain('before')
    expect(out.text()).not.toContain('below')
    expect(out.text()).not.toContain('after clear')
  })

  it('narrows a host that prints everything', async () => {
    notices()
    const out = printed()
    const g = await gateway({ hello: { levels: { print: 'error' } } })
    const log = createLogger({ ...base, url: g.url, console: { enabled: true, level: 'debug', stream: out.stream as unknown as NodeJS.WriteStream, color: false } })
    closeables.push(log)
    await waitFor(() => g.conns.length === 1)
    await sleep(50)
    log.warn('hidden')
    log.error('shown')
    await log.flush()
    expect(out.text()).toContain('shown')
    expect(out.text()).not.toContain('hidden')
  })
})

describe('print level, where the host chose no output', () => {
  it('prints to stderr, never stdout, which may be a protocol stream', async () => {
    const lines = notices()
    const stdout: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation(((s: string | Uint8Array) => { stdout.push(String(s)); return true }) as typeof process.stdout.write)
    const g = await gateway({ hello: { levels: { print: 'info' } } })
    const log = createLogger({ ...base, url: g.url })
    closeables.push(log)
    await waitFor(() => g.conns.length === 1)
    await sleep(50)
    log.warn('to stderr')
    await log.flush()
    expect(stdout.some((l) => l.includes('to stderr'))).toBe(false)
    expect(lines.some((l) => l.includes('to stderr'))).toBe(true)
  })
})

describe('print level, where the host already prints', () => {
  it('stays on stdout, the stream the host chose by default', async () => {
    notices()
    const stdout: string[] = []
    vi.spyOn(process.stdout, 'write').mockImplementation(((s: string | Uint8Array) => { stdout.push(String(s)); return true }) as typeof process.stdout.write)
    const g = await gateway({ hello: { levels: { print: 'info' } } })
    const log = createLogger({ ...base, url: g.url, console: { enabled: true, color: false } })
    closeables.push(log)
    await waitFor(() => g.conns.length === 1)
    await sleep(50)
    log.warn('still on stdout')
    await log.flush()
    expect(stdout.some((l) => l.includes('still on stdout'))).toBe(true)
  })
})
