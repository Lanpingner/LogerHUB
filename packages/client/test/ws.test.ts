import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import WebSocket, { WebSocketServer } from 'ws'
import { createLogger } from '../src/logger'
import type { Logger } from '../src/types'
import { base, waitFor } from './helpers/fixtures'
import { createStubGateway } from './helpers/stub-gateway'

/**
 * The WebSocket instrumentation had no tests at all, which made it the one part of this
 * client nobody could trust in production. Everything here runs against a real `ws` server
 * and a real socket, observed the way the rest of the suite observes the client: through a
 * stub gateway, reading the entries it actually received.
 *
 * The two invariants worth more than any field assertion: a logging failure must never
 * break a socket, and the application's own listeners and `send` must keep working.
 */

interface Received {
  level: string
  kind?: string
  msg: string
  dims?: Record<string, string>
  meta: { ws: Record<string, unknown>; error?: string }
}

interface Harness {
  log: Logger
  wss: WebSocketServer
  http: Server
  url: string
  entries(): Promise<Received[]>
  ws(): Promise<Received[]>
  detach: () => void
  teardown(): Promise<void>
}

const teardowns: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const fn of teardowns.splice(0)) await fn()
})

/** A real ws server with the instrumentation attached, plus a logger pointed at a stub gateway. */
async function harness(
  opts: Parameters<Logger['instrumentWs']>[1] = {},
  loggerOpts: Partial<Parameters<typeof createLogger>[0]> = {},
): Promise<Harness> {
  const gateway = await createStubGateway()
  const log = createLogger({ ...base, url: gateway.url, ...loggerOpts })
  await waitFor(() => gateway.conns.length > 0)

  const http = createServer()
  const wss = new WebSocketServer({ server: http })
  const openSockets = new Set<import('node:net').Socket>()
  http.on('connection', (sock) => {
    openSockets.add(sock)
    sock.once('close', () => openSockets.delete(sock))
  })
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
  const port = (http.address() as AddressInfo).port
  const detach = log.instrumentWs(wss, opts)

  const h: Harness = {
    log,
    wss,
    http,
    url: `ws://127.0.0.1:${port}`,
    detach,
    async entries() {
      await log.flush()
      return gateway.batches.flatMap((b) => b.entries) as unknown as Received[]
    },
    async ws() {
      return (await h.entries()).filter((e) => e.kind === 'ws')
    },
    async teardown() {
      await log.close()
      wss.close()
      // Destroyed, not waited on: see the echo server's close for why.
      for (const sock of openSockets) sock.destroy()
      await new Promise<void>((resolve) => http.close(() => resolve()))
      await gateway.close()
    },
  }
  teardowns.push(() => h.teardown())
  return h
}

/** Opens a client, runs `body`, then closes it and waits for the server to notice. */
async function connect(
  h: Harness,
  body: (socket: WebSocket) => Promise<void> | void,
  opts: { path?: string; code?: number; reason?: string } = {},
): Promise<void> {
  const socket = new WebSocket(h.url + (opts.path ?? '/feed'))
  await new Promise<void>((resolve, reject) => {
    socket.once('open', resolve)
    socket.once('error', reject)
  })
  await body(socket)
  const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()))
  socket.close(opts.code ?? 1000, opts.reason ?? '')
  await closed
  // The server's own close handler is what writes the entry, and it fires independently.
  await waitFor(async () => (await h.ws()).some((e) => e.meta.ws.event === 'close'), 3000)
}

const eventsOf = (entries: Received[]): string[] => entries.map((e) => String(e.meta.ws.event))

describe('a connection this service accepted', () => {
  test('writes an open and a close entry, both kind ws and role server', async () => {
    const h = await harness()
    await connect(h, () => {})
    const entries = await h.ws()
    expect(eventsOf(entries)).toEqual(['open', 'close'])
    for (const e of entries) {
      expect(e.kind).toBe('ws')
      expect(e.meta.ws.role).toBe('server')
      expect(e.meta.ws.path).toBe('/feed')
      expect(e.level).toBe('info')
    }
    // One connection id across both, which is what makes `connection:` useful.
    expect(entries[0].meta.ws.connection_id).toBe(entries[1].meta.ws.connection_id)
    expect(typeof entries[0].meta.ws.connection_id).toBe('string')
  })

  test('the path never carries the query string', async () => {
    const h = await harness()
    await connect(h, () => {}, { path: '/feed?token=sekret' })
    const entries = await h.ws()
    for (const e of entries) expect(e.meta.ws.path).toBe('/feed')
    // Not anywhere else in the entry either.
    expect(JSON.stringify(entries)).not.toContain('sekret')
  })

  test('close carries the code, the reason, the duration and the message counts', async () => {
    const h = await harness({ messages: 'meta' })
    await connect(
      h,
      async (socket) => {
        socket.send('one')
        socket.send('two')
        await waitFor(async () => (await h.ws()).filter((e) => e.meta.ws.direction === 'in').length === 2, 3000)
      },
      { code: 4001, reason: 'done here' },
    )
    const close = (await h.ws()).find((e) => e.meta.ws.event === 'close')
    expect(close?.meta.ws).toMatchObject({ code: 4001, reason: 'done here', messages_in: 2, messages_out: 0 })
    expect(close?.meta.ws.duration_ms).toBeGreaterThanOrEqual(0)
  })

  test('an abnormal close is reported with its own code, which is the one worth finding', async () => {
    const h = await harness()
    const socket = new WebSocket(h.url + '/feed')
    await new Promise<void>((resolve) => socket.once('open', () => resolve()))
    // Destroying the underlying socket sends no close frame: 1006, "abnormal closure".
    socket.terminate()
    await waitFor(async () => (await h.ws()).some((e) => e.meta.ws.event === 'close'), 3000)
    const close = (await h.ws()).find((e) => e.meta.ws.event === 'close')
    expect(close?.meta.ws.code).toBe(1006)
  })

  test('messages: none counts frames for the close entry but logs none of them', async () => {
    const h = await harness()
    await connect(h, async (socket) => {
      socket.send('one')
      // No per-message entry to wait on, so wait for the server to have the frame.
      await new Promise<void>((resolve) => setTimeout(resolve, 50))
    })
    const entries = await h.ws()
    expect(eventsOf(entries)).toEqual(['open', 'close'])
    expect(entries[1].meta.ws.messages_in).toBe(1)
  })
})

describe('the handshake query and the instance', () => {
  test('the query string is captured as redacted data, with path still clean', async () => {
    const h = await harness()
    await connect(h, () => {}, { path: '/feed?room=42&tag=a&tag=b&token=sekret&redirect=' + encodeURIComponent('https://app/cb?code=LEAK') })
    const open = (await h.ws()).find((e) => e.meta.ws.event === 'open')
    expect(open?.meta.ws.query).toEqual({
      room: '42',
      tag: ['a', 'b'],
      // Redacted by key…
      token: '[redacted]',
      // …and by url value, where no key name gives the secret away.
      redirect: 'https://app/cb',
    })
    expect(open?.meta.ws.path).toBe('/feed')
    expect(JSON.stringify(await h.ws())).not.toContain('sekret')
    expect(JSON.stringify(await h.ws())).not.toContain('LEAK')
  })

  test('it rides the connection entries and not the frames', async () => {
    // The query belongs to the connection. Repeating it per frame would pay for it per
    // frame, and a chatty socket is exactly where that is worst.
    const h = await harness({ messages: 'meta' })
    await connect(h, async (socket) => {
      socket.send('one')
      await waitFor(async () => (await h.ws()).some((e) => e.meta.ws.event === 'message'), 3000)
    }, { path: '/feed?room=42' })
    const entries = await h.ws()
    for (const e of entries) {
      if (e.meta.ws.event === 'message') expect(e.meta.ws.query).toBeUndefined()
      else expect(e.meta.ws.query).toEqual({ room: '42' })
    }
  })

  test('no query means no field, and query: false turns it off', async () => {
    const plain = await harness()
    await connect(plain, () => {})
    expect((await plain.ws())[0].meta.ws.query).toBeUndefined()

    const off = await harness({ query: false })
    await connect(off, () => {}, { path: '/feed?room=42' })
    const entries = await off.ws()
    expect(entries[0].meta.ws.query).toBeUndefined()
    expect(entries[0].meta.ws.path).toBe('/feed')
  })

  test('a __proto__ query key stays data', async () => {
    const h = await harness()
    await connect(h, () => {}, { path: '/feed?__proto__=polluted' })
    const query = (await h.ws())[0].meta.ws.query as Record<string, unknown>
    expect(Object.hasOwn(query, '__proto__')).toBe(true)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })

  test('every ws entry carries the instance, so a socket is attributable to a replica', async () => {
    // Not ws-specific plumbing: `instance` is a base dimension, merged into every entry
    // the logger produces. Pinned here because that is only obvious once you know it, and
    // "which replica dropped these sockets?" is the question the Instances page answers.
    const h = await harness({}, { instance: 'replica-7' })
    await connect(h, () => {})
    const entries = await h.ws()
    expect(entries).not.toHaveLength(0)
    for (const e of entries) expect(e.dims).toMatchObject({ instance: 'replica-7' })
  })

  test('resolveDims can override the instance, and does not lose it by accident', async () => {
    const h = await harness({ resolveDims: () => ({ company_id: 'acme' }) }, { instance: 'replica-7' })
    await connect(h, () => {})
    // Both: resolveDims adds to the base dimensions rather than replacing them.
    for (const e of await h.ws()) expect(e.dims).toMatchObject({ instance: 'replica-7', company_id: 'acme' })
  })
})

describe('message entries', () => {
  test('meta records direction, size and the binary flag, at debug level', async () => {
    const h = await harness({ messages: 'meta' })
    await connect(h, async (socket) => {
      socket.send('hello')
      socket.send(Buffer.from([1, 2, 3]))
      await waitFor(async () => (await h.ws()).filter((e) => e.meta.ws.event === 'message').length === 2, 3000)
    })
    const msgs = (await h.ws()).filter((e) => e.meta.ws.event === 'message')
    expect(msgs[0].level).toBe('debug')
    expect(msgs[0].meta.ws).toMatchObject({ direction: 'in', bytes: 5, binary: false })
    expect(msgs[1].meta.ws).toMatchObject({ direction: 'in', bytes: 3, binary: true })
    // No payload under `meta`: that is the whole difference from `payload`.
    expect(msgs[0].meta.ws.payload).toBeUndefined()
  })

  test('payload captures JSON and redacts it by key', async () => {
    const h = await harness({ messages: 'payload' })
    await connect(h, async (socket) => {
      socket.send(JSON.stringify({ action: 'subscribe', token: 'sekret', nested: { password: 'hunter2' } }))
      await waitFor(async () => (await h.ws()).some((e) => e.meta.ws.event === 'message'), 3000)
    })
    const msg = (await h.ws()).find((e) => e.meta.ws.event === 'message')
    expect(msg?.meta.ws.payload).toEqual({
      action: 'subscribe',
      token: '[redacted]',
      nested: { password: '[redacted]' },
    })
    expect(JSON.stringify(await h.ws())).not.toContain('hunter2')
  })

  test('payload skips what it cannot redact: a binary frame and a non-JSON string', async () => {
    const h = await harness({ messages: 'payload' })
    await connect(h, async (socket) => {
      socket.send(Buffer.from('binary secret'))
      socket.send('just words')
      await waitFor(async () => (await h.ws()).filter((e) => e.meta.ws.event === 'message').length === 2, 3000)
    })
    const msgs = (await h.ws()).filter((e) => e.meta.ws.event === 'message')
    for (const m of msgs) expect(m.meta.ws.payload).toBeUndefined()
    expect(JSON.stringify(msgs)).not.toContain('binary secret')
  })

  test('a payload over the cap is replaced by a marker that still reports its size', async () => {
    const h = await harness({ messages: 'payload', maxPayloadBytes: 64 })
    const big = JSON.stringify({ pad: 'x'.repeat(500) })
    await connect(h, async (socket) => {
      socket.send(big)
      await waitFor(async () => (await h.ws()).some((e) => e.meta.ws.event === 'message'), 3000)
    })
    const msg = (await h.ws()).find((e) => e.meta.ws.event === 'message')
    expect(msg?.meta.ws.payload).toEqual({ _truncated: true, _bytes: Buffer.byteLength(big) })
  })

  test('outbound frames are counted and logged, and the frame still arrives', async () => {
    // `ws` emits no event for a message the server sends, so `send` is wrapped. The point of
    // this test is that the wrapper does not eat the frame.
    const h = await harness({ messages: 'meta' })
    h.wss.on('connection', (socket) => socket.send('from the server'))
    const socket = new WebSocket(h.url + '/feed')
    const got = await new Promise<string>((resolve, reject) => {
      socket.once('message', (d) => resolve(String(d)))
      socket.once('error', reject)
    })
    expect(got).toBe('from the server')
    await waitFor(async () => (await h.ws()).some((e) => e.meta.ws.direction === 'out'), 3000)
    const out = (await h.ws()).find((e) => e.meta.ws.direction === 'out')
    expect(out?.meta.ws).toMatchObject({ direction: 'out', bytes: 15 })
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()))
    socket.close()
    await closed
    await waitFor(async () => (await h.ws()).some((e) => e.meta.ws.event === 'close'), 3000)
    expect((await h.ws()).find((e) => e.meta.ws.event === 'close')?.meta.ws.messages_out).toBe(1)
  })
})

describe('the hooks', () => {
  test('resolveDims attaches dimensions to every entry from the connection', async () => {
    const h = await harness({ resolveDims: () => ({ company_id: 'acme', dropped: undefined }) })
    await connect(h, () => {})
    for (const e of await h.ws()) expect(e.dims).toMatchObject({ company_id: 'acme' })
  })

  test('a throwing resolveDims costs the dimensions, not the entry or the socket', async () => {
    const h = await harness({
      resolveDims: () => {
        throw new Error('no tenant')
      },
    })
    await connect(h, () => {})
    expect(eventsOf(await h.ws())).toEqual(['open', 'close'])
  })

  test('ignore skips a connection entirely, and a throwing ignore does not', async () => {
    const skipped = await harness({ ignore: (req) => req.url === '/internal' })
    await new Promise<void>((resolve) => {
      const s = new WebSocket(skipped.url + '/internal')
      s.once('open', () => {
        s.close()
        resolve()
      })
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 100))
    expect(await skipped.ws()).toEqual([])

    const thrown = await harness({
      ignore: () => {
        throw new Error('cannot decide')
      },
    })
    await connect(thrown, () => {})
    // An unlogged connection is the worse error, so a throwing predicate means "not ignored".
    expect(eventsOf(await thrown.ws())).toEqual(['open', 'close'])
  })

  test('connectionId reuses an id the application already assigned', async () => {
    const h = await harness({ connectionId: () => 'app-assigned-id' })
    await connect(h, () => {})
    for (const e of await h.ws()) expect(e.meta.ws.connection_id).toBe('app-assigned-id')
  })

  test('captureIp is off by default and records the caller when asked', async () => {
    const off = await harness()
    await connect(off, () => {})
    expect((await off.ws())[0].meta.ws.ip).toBeUndefined()

    const on = await harness({ captureIp: true })
    await connect(on, () => {})
    expect((await on.ws())[0].meta.ws.ip).toContain('127.0.0.1')
  })

  test('the returned function detaches, and sockets already open keep reporting', async () => {
    const h = await harness()
    const socket = new WebSocket(h.url + '/feed')
    await new Promise<void>((resolve) => socket.once('open', () => resolve()))
    h.detach()

    // The open socket still reports its close: detaching mid-connection would leave the
    // open entry unbalanced, which is worse than one extra entry.
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()))
    socket.close()
    await closed
    await waitFor(async () => (await h.ws()).some((e) => e.meta.ws.event === 'close'), 3000)
    expect(eventsOf(await h.ws())).toEqual(['open', 'close'])

    // A connection opened after detaching is not logged at all.
    const after = new WebSocket(h.url + '/later')
    await new Promise<void>((resolve) => after.once('open', () => resolve()))
    after.close()
    await new Promise<void>((resolve) => setTimeout(resolve, 100))
    expect((await h.ws()).filter((e) => e.meta.ws.path === '/later')).toEqual([])
  })
})

describe('an error on the socket', () => {
  test('is recorded as an error entry with the stack, and the app still hears it', async () => {
    // The error is emitted directly rather than provoked from the client end, because a
    // real socket error is not reliably reachable from there: the first version of this
    // test sent bytes it believed `ws` could not parse, and they turned out to be a valid
    // masked pong frame — no error, no close, nothing. What is under test is our listener,
    // and emitting on the socket reaches it exactly as `ws` itself would.
    const h = await harness()
    const seen: unknown[] = []
    h.wss.on('connection', (socket) => {
      socket.on('error', (e) => seen.push(e)) // the application's own handler still runs
      socket.emit('error', new Error('upstream went away'))
    })
    const socket = new WebSocket(h.url + '/feed')
    await new Promise<void>((resolve) => socket.once('open', () => resolve()))
    await waitFor(async () => (await h.ws()).some((e) => e.meta.ws.event === 'error'), 3000)
    const err = (await h.ws()).find((e) => e.meta.ws.event === 'error')
    expect(err?.level).toBe('error')
    expect(err?.meta.ws.role).toBe('server')
    expect(err?.meta.error).toContain('upstream went away')
    expect(err?.meta.ws.duration_ms).toBeGreaterThanOrEqual(0)
    expect(seen).toHaveLength(1)
    socket.close()
  })

})

describe('a connection this service dialled', () => {
  /** A plain echo server with no instrumentation: the client end is what is under test. */
  async function echo(): Promise<{ url: string; close: () => Promise<void> }> {
    const http = createServer()
    const wss = new WebSocketServer({ server: http })
    // `String(d)`, not `d`: echoing the Buffer back sends a *binary* frame, which payload
    // capture skips by design — so a test expecting a payload would fail on the echo's
    // choice of frame type rather than on anything this client did.
    wss.on('connection', (s) => s.on('message', (d) => s.send(String(d))))
    // Tracked so teardown can destroy them. http.close() waits for open connections, so a
    // test that fails before closing its socket would otherwise hang the afterEach hook
    // and report a timeout in place of the real assertion failure.
    const open = new Set<import('node:net').Socket>()
    http.on('connection', (sock) => {
      open.add(sock)
      sock.once('close', () => open.delete(sock))
    })
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
    const port = (http.address() as AddressInfo).port
    return {
      url: `ws://127.0.0.1:${port}/upstream`,
      close: async () => {
        wss.close()
        for (const sock of open) sock.destroy()
        await new Promise<void>((resolve) => http.close(() => resolve()))
      },
    }
  }

  async function clientHarness() {
    const gateway = await createStubGateway()
    const log = createLogger({ ...base, url: gateway.url })
    await waitFor(() => gateway.conns.length > 0)
    const server = await echo()
    const h = {
      log,
      url: server.url,
      async ws(): Promise<Received[]> {
        await log.flush()
        return (gateway.batches.flatMap((b) => b.entries) as unknown as Received[]).filter((e) => e.kind === 'ws')
      },
    }
    teardowns.push(async () => {
      await log.close()
      await server.close()
      await gateway.close()
    })
    return h
  }

  test('records open and close with role client, and the url reduced to host and path', async () => {
    const h = await clientHarness()
    const socket = new WebSocket(h.url)
    h.log.instrumentWsClient(socket)
    await new Promise<void>((resolve) => socket.once('open', () => resolve()))
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()))
    socket.close(1000, 'bye')
    await closed
    await waitFor(async () => (await h.ws()).some((e) => e.meta.ws.event === 'close'), 3000)

    const entries = await h.ws()
    expect(eventsOf(entries)).toEqual(['open', 'close'])
    for (const e of entries) {
      expect(e.meta.ws.role).toBe('client')
      expect(String(e.meta.ws.path)).toMatch(/^127\.0\.0\.1:\d+\/upstream$/)
    }
    expect(entries[1].meta.ws).toMatchObject({ code: 1000, reason: 'bye' })
  })

  test('a socket already open when instrumented still gets its open entry', async () => {
    // `open` does not fire twice, so without this a close entry would have no open to
    // balance it — the case for any socket instrumented after it was created.
    const h = await clientHarness()
    const socket = new WebSocket(h.url)
    await new Promise<void>((resolve) => socket.once('open', () => resolve()))
    h.log.instrumentWsClient(socket)
    await waitFor(async () => (await h.ws()).some((e) => e.meta.ws.event === 'open'), 3000)
    expect(eventsOf(await h.ws())).toEqual(['open'])
    socket.close()
  })

  test('the dialled url query is captured redacted, and never lands in the path', async () => {
    const h = await clientHarness()
    const socket = new WebSocket(h.url + '?feed=prices&token=sekret')
    h.log.instrumentWsClient(socket)
    await new Promise<void>((resolve) => socket.once('open', () => resolve()))
    socket.close()
    await waitFor(async () => (await h.ws()).some((e) => e.meta.ws.event === 'close'), 3000)
    const open = (await h.ws()).find((e) => e.meta.ws.event === 'open')
    expect(open?.meta.ws.query).toEqual({ feed: 'prices', token: '[redacted]' })
    expect(String(open?.meta.ws.path)).not.toContain('?')
    expect(JSON.stringify(await h.ws())).not.toContain('sekret')
  })

  test('the query comes from the url actually dialled, not from the url label', async () => {
    // `url` is a label the caller chose for grouping; it may carry no query at all, while
    // the dialled url is what the far end actually saw.
    const h = await clientHarness()
    const socket = new WebSocket(h.url + '?room=9')
    h.log.instrumentWsClient(socket, { url: 'upstream.example/feed' })
    await new Promise<void>((resolve) => socket.once('open', () => resolve()))
    socket.close()
    await waitFor(async () => (await h.ws()).length > 0, 3000)
    const open = (await h.ws()).find((e) => e.meta.ws.event === 'open')
    expect(open?.meta.ws.query).toEqual({ room: '9' })
    expect(open?.meta.ws.path).toBe('upstream.example/feed')
  })

  test('frames in both directions are recorded, and an echoed message still arrives', async () => {
    const h = await clientHarness()
    const socket = new WebSocket(h.url)
    h.log.instrumentWsClient(socket, { messages: 'payload', dims: { company_id: 'acme' }, url: 'feed.example.com/v1' })
    await new Promise<void>((resolve) => socket.once('open', () => resolve()))
    const echoed = new Promise<string>((resolve) => socket.once('message', (d) => resolve(String(d))))
    socket.send(JSON.stringify({ hello: 'world', api_key: 'sekret' }))
    expect(JSON.parse(await echoed)).toEqual({ hello: 'world', api_key: 'sekret' })

    await waitFor(async () => (await h.ws()).filter((e) => e.meta.ws.event === 'message').length === 2, 3000)
    const msgs = (await h.ws()).filter((e) => e.meta.ws.event === 'message')
    expect(msgs.map((m) => m.meta.ws.direction).sort()).toEqual(['in', 'out'])
    // Redacted in both directions, and the explicit url label is used in place of the socket's.
    for (const m of msgs) {
      expect((m.meta.ws.payload as Record<string, unknown>).api_key).toBe('[redacted]')
      expect((m.meta.ws.payload as Record<string, unknown>).hello).toBe('world')
      expect(m.meta.ws.path).toBe('feed.example.com/v1')
      expect(m.dims).toMatchObject({ company_id: 'acme' })
    }
    expect(JSON.stringify(msgs)).not.toContain('sekret')
    socket.close()
  })

  test('instrumenting a socket that fails to connect records the error, and never throws', async () => {
    const h = await clientHarness()
    // Port 1 is not listening; the socket errors and then closes.
    const socket = new WebSocket('ws://127.0.0.1:1/nowhere')
    socket.on('error', () => {}) // the application's own handler, so node does not throw
    expect(() => h.log.instrumentWsClient(socket)).not.toThrow()
    await waitFor(async () => (await h.ws()).some((e) => e.meta.ws.event === 'error'), 3000)
    const entries = await h.ws()
    expect(entries.some((e) => e.meta.ws.event === 'error')).toBe(true)
    // No open entry, because it never opened: the close is honestly unbalanced.
    expect(entries.some((e) => e.meta.ws.event === 'open')).toBe(false)
  })
})
