import {
  MOST_VERBOSE,
  SYSLOG_SEVERITY,
  addressesUs,
  allows,
  consoleLevelFromEnv,
  parseLevel,
  sendLevelFromEnv,
} from '../src/levels'
import { createLogger } from '../src/logger'
import { base, waitFor } from './helpers/fixtures'
import { createStubGateway } from './helpers/stub-gateway'

describe('the scale', () => {
  test('is syslog, higher meaning more output', () => {
    expect(SYSLOG_SEVERITY).toEqual({ fatal: 2, error: 3, warn: 4, info: 6, debug: 7 })
  })

  test('6 is info and higher, 7 adds debug', () => {
    const shown = (t: number) =>
      (Object.keys(SYSLOG_SEVERITY) as (keyof typeof SYSLOG_SEVERITY)[]).filter((l) => allows(t, l)).sort()
    expect(shown(6)).toEqual(['error', 'fatal', 'info', 'warn'])
    expect(shown(7)).toEqual(['debug', 'error', 'fatal', 'info', 'warn'])
  })

  test('5 excludes info, because syslog ranks notice above it', () => {
    // Faithful, surprising, and the one value on the scale a reader would not predict.
    expect(allows(5, 'info')).toBe(false)
    expect(allows(5, 'warn')).toBe(true)
  })

  test.each([
    ['6', 6], ['7', 7], ['info', 6], ['INFO', 6], ['  warn  ', 4], ['error', 3], ['fatal', 2],
    ['warning', 4], ['critical', 2],
    ['true', MOST_VERBOSE], ['yes', MOST_VERBOSE], ['on', MOST_VERBOSE],
    ['false', undefined], ['off', undefined], ['none', undefined],
    ['99', 7], ['-3', 0],
    ['junk', undefined], ['', undefined], ['   ', undefined],
  ])('parseLevel(%j) is %j', (input, expected) => {
    expect(parseLevel(input)).toBe(expected)
  })

  test('undefined lets everything through', () => {
    expect(allows(undefined, 'debug')).toBe(true)
  })
})

describe('DEBUG is not this library’s variable', () => {
  test.each(['True', 'true', '1', '0', 'false', 'off', 'on', 'yes', 'no'])(
    'a boolean-looking DEBUG=%s is somebody else’s',
    (value) => {
      // Reading `DEBUG=true` as verbosity 7 would mean an app that merely has another
      // framework's setting starts echoing every line, with its dims and meta, to the
      // terminal — a second destination for the data that nobody chose.
      expect(addressesUs('DEBUG', value)).toBe(false)
      expect(consoleLevelFromEnv({ DEBUG: value })).toEqual({ addressed: false, threshold: undefined })
    },
  )

  test.each([['6', 6], ['7', 7], ['2', 2], ['info', 6], ['WARN', 4]])(
    'an unambiguous DEBUG=%s is read as %i',
    (value, expected) => {
      expect(consoleLevelFromEnv({ DEBUG: value })).toEqual({ addressed: true, threshold: expected })
    },
  )

  test('the namespaced variable takes booleans, because it can only be ours', () => {
    expect(consoleLevelFromEnv({ LOGERHUB_CONSOLE_LEVEL: 'true' }).threshold).toBe(MOST_VERBOSE)
    expect(consoleLevelFromEnv({ LOGERHUB_CONSOLE_LEVEL: 'off' })).toEqual({ addressed: true, threshold: undefined })
  })

  test('it wins over an unrelated DEBUG', () => {
    expect(consoleLevelFromEnv({ DEBUG: 'True', LOGERHUB_CONSOLE_LEVEL: 'info' }).threshold).toBe(6)
  })

  test('DEBUG is never read for the send threshold', () => {
    // The console is one thing; what this process keeps is another.
    expect(sendLevelFromEnv({ DEBUG: '4' })).toBeUndefined()
    expect(sendLevelFromEnv({ LOGERHUB_LEVEL: 'warn' })).toBe(4)
  })
})

describe('what reaches the gateway', () => {
  async function connected(extra: Record<string, unknown> = {}) {
    const gateway = await createStubGateway()
    const log = createLogger({ ...base, url: gateway.url, ...extra })
    await waitFor(() => gateway.conns.length > 0)
    return {
      log,
      gateway,
      async sent(): Promise<string[]> {
        await log.flush()
        return gateway.batches.flatMap((b) => b.entries).map((e) => e.msg)
      },
      async done() {
        await log.close()
        await gateway.close()
      },
    }
  }

  test('everything is sent by default', async () => {
    // A logging client must not quietly decide what is not worth keeping.
    const h = await connected()
    try {
      h.log.debug('debug')
      h.log.info('info')
      expect((await h.sent()).sort()).toEqual(['debug', 'info'])
    } finally {
      await h.done()
    }
  })

  test('level stops debug before the queue', async () => {
    const h = await connected({ level: 'info' })
    try {
      h.log.debug('dropped')
      h.log.info('kept')
      h.log.error('kept too')
      expect((await h.sent()).sort()).toEqual(['kept', 'kept too'])
    } finally {
      await h.done()
    }
  })

  test('a syslog number works as well as a name', async () => {
    const h = await connected({ level: 4 })
    try {
      h.log.info('below')
      h.log.warn('at')
      expect(await h.sent()).toEqual(['at'])
    } finally {
      await h.done()
    }
  })

  test('a filtered line is not counted as a dropped one', async () => {
    // `droppedSinceLast` means the queue overflowed and lines were lost, which an
    // operator should act on. Folding a configured filter into it makes it meaningless.
    const h = await connected({ level: 'error' })
    try {
      for (let i = 0; i < 20; i++) h.log.info('filtered')
      h.log.error('sent')
      await h.log.flush()
      expect(h.gateway.batches.every((b) => b.droppedSinceLast === undefined)).toBe(true)
    } finally {
      await h.done()
    }
  })

  test('the entry still reaches the local console that the gateway will not get', async () => {
    // The ordering the filter depends on: console first, then the send threshold, so
    // `level: 'info'` with a debug console composes instead of fighting.
    const lines: string[] = []
    const h = await connected({
      level: 'info',
      console: { enabled: true, level: 'debug', stream: { write: (s: string) => lines.push(s) } as never },
    })
    try {
      h.log.debug('local only')
      h.log.info('both')
      expect(lines.join('')).toContain('local only')
      expect(await h.sent()).toEqual(['both'])
    } finally {
      await h.done()
    }
  })
})

describe('the task handle', () => {
  test('every line carries the task id, and the id is stringified', async () => {
    const gateway = await createStubGateway()
    const log = createLogger({ ...base, url: gateway.url })
    await waitFor(() => gateway.conns.length > 0)
    try {
      const job = log.task(10462855)
      job.info('Starting work item')
      job.warn('3 rows skipped')
      await log.flush()
      const entries = gateway.batches.flatMap((b) => b.entries)
      expect(entries).toHaveLength(2)
      for (const e of entries) expect(e.dims?.task_id).toBe('10462855')
    } finally {
      await log.close()
      await gateway.close()
    }
  })

  test('extra dims ride along and job is the same thing', async () => {
    const gateway = await createStubGateway()
    const log = createLogger({ ...base, url: gateway.url })
    await waitFor(() => gateway.conns.length > 0)
    try {
      log.job('w-1', { component: 'RentalsUnitedProcessor' }).info('x')
      await log.flush()
      expect(gateway.batches.flatMap((b) => b.entries)[0].dims).toMatchObject({
        task_id: 'w-1',
        component: 'RentalsUnitedProcessor',
      })
    } finally {
      await log.close()
      await gateway.close()
    }
  })

  test('the outcome is still the job’s own meta.task', async () => {
    // Not a new type: the child logger that already existed, with the dim filled in.
    const gateway = await createStubGateway()
    const log = createLogger({ ...base, url: gateway.url })
    await waitFor(() => gateway.conns.length > 0)
    try {
      log.task('w-1').info('Finished Task w-1 with result 0', { meta: { task: { ok: true, result: 0 } } })
      await log.flush()
      const [entry] = gateway.batches.flatMap((b) => b.entries)
      expect(entry.meta?.task).toEqual({ ok: true, result: 0 })
    } finally {
      await log.close()
      await gateway.close()
    }
  })
})

describe('WebSocket frames and the send threshold', () => {
  /** Reported: `WS message /ws/.websocket` arriving at the gateway with the level set to
   *  info. Frame entries are logged at `debug` — open, close and error are `info` — and
   *  before `level` existed nothing in this client filtered what it sent, so any version
   *  without it ships them whatever else is configured.
   *
   *  The instrumentation goes through `logger.log`, which is the native path: no
   *  `logging`-style handler, no console setting and no `DEBUG` can reach it. `level` is
   *  the only thing that can, which is what these pin. */
  async function withSockets(extra: Record<string, unknown>) {
    const { createServer } = await import('node:http')
    const { WebSocketServer } = await import('ws')
    const WebSocket = (await import('ws')).default

    const gateway = await createStubGateway()
    const log = createLogger({ ...base, url: gateway.url, ...extra })
    await waitFor(() => gateway.conns.length > 0)

    const http = createServer()
    const wss = new WebSocketServer({ server: http })
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
    const port = (http.address() as { port: number }).port
    log.instrumentWs(wss, { messages: 'meta' })

    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws/.websocket`)
    await new Promise<void>((resolve, reject) => {
      socket.once('open', () => resolve())
      socket.once('error', reject)
    })
    socket.send('a frame')
    await new Promise<void>((resolve) => setTimeout(resolve, 100))
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()))
    socket.close()
    await closed
    await new Promise<void>((resolve) => setTimeout(resolve, 100))
    await log.flush()

    const entries = gateway.batches.flatMap((b) => b.entries)
    await log.close()
    wss.close()
    await new Promise<void>((resolve) => http.close(() => resolve()))
    await gateway.close()
    return entries
  }

  test('without a level, frame entries are sent — which is the reported behaviour', async () => {
    const entries = await withSockets({})
    expect(entries.some((e) => e.level === 'debug' && e.msg.startsWith('WS message'))).toBe(true)
  })

  test('level info stops the frames and keeps open and close', async () => {
    const entries = await withSockets({ level: 'info' })
    expect(entries.filter((e) => e.level === 'debug')).toEqual([])
    expect(entries.map((e) => e.msg).sort()).toEqual(['WS close /ws/.websocket', 'WS open /ws/.websocket'])
  })

  test('messages: none does not record frames in the first place', async () => {
    // The other way to stop them, and the cheaper one: nothing is built or redacted.
    const { createServer } = await import('node:http')
    const { WebSocketServer } = await import('ws')
    const gateway = await createStubGateway()
    const log = createLogger({ ...base, url: gateway.url })
    await waitFor(() => gateway.conns.length > 0)
    const http = createServer()
    const wss = new WebSocketServer({ server: http })
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
    log.instrumentWs(wss, { messages: 'none' })
    const WebSocket = (await import('ws')).default
    const socket = new WebSocket(`ws://127.0.0.1:${(http.address() as { port: number }).port}/ws/.websocket`)
    await new Promise<void>((resolve) => socket.once('open', () => resolve()))
    socket.send('a frame')
    await new Promise<void>((resolve) => setTimeout(resolve, 100))
    socket.close()
    await new Promise<void>((resolve) => setTimeout(resolve, 100))
    await log.flush()
    const entries = gateway.batches.flatMap((b) => b.entries)
    await log.close()
    wss.close()
    await new Promise<void>((resolve) => http.close(() => resolve()))
    await gateway.close()
    expect(entries.some((e) => e.msg.startsWith('WS message'))).toBe(false)
  })
})
