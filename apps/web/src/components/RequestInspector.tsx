'use client'

import Box from '@mui/material/Box'
import Tab from '@mui/material/Tab'
import Tabs from '@mui/material/Tabs'
import Tooltip from '@mui/material/Tooltip'
import IconButton from '@mui/material/IconButton'
import dynamic from 'next/dynamic'
import { memo, useMemo, useState } from 'react'
import { Check, Copy, X } from 'lucide-react'
import { useConsole } from '../store/console'
import type { LogRow } from '../lib/types'
import { C, MONO, latencyColor, statusColor } from '../lib/tokens'
import { closeCode, type CodeTone } from '../lib/ws-codes'
import { HttpMethodIndicator, LatencyIndicator, StatusCodeIndicator } from './indicators'

const MonacoEditor = dynamic(() => import('@monaco-editor/react'), {
  ssr: false,
  loading: () => <Box sx={{ p: 2, fontSize: 11, color: C.muted }}>Loading editor…</Box>,
})

/** Tabs per entry kind. An MCP call has no headers and no response body, and a
 *  pane that is permanently empty is worse than no pane: it reads as missing
 *  data rather than as a question that does not apply. */
const HTTP_TABS = ['Overview', 'Request', 'Response', 'Headers', 'Timing', 'Related', 'Exception', 'Raw JSON'] as const
const MCP_TABS = ['Overview', 'Arguments', 'Result', 'Timing', 'Related', 'Error', 'Raw JSON'] as const
/** A socket has no request, no response and no headers of its own — the handshake's
 *  belong to the connection, not to this line — and a frame has a payload where a
 *  request has a body. `Frame` is absent from the set when the entry is not one. */
const WS_TABS = ['Overview', 'Connection', 'Frame', 'Related', 'Error', 'Raw JSON'] as const
type TabName = (typeof HTTP_TABS)[number] | (typeof MCP_TABS)[number] | (typeof WS_TABS)[number]

function section(row: LogRow, name: 'http' | 'mcp' | 'ws'): Record<string, unknown> {
  const h = row.payload?.[name]
  return h && typeof h === 'object' ? (h as Record<string, unknown>) : {}
}

const http = (row: LogRow): Record<string, unknown> => section(row, 'http')
const mcp = (row: LogRow): Record<string, unknown> => section(row, 'mcp')
const wsOf = (row: LogRow): Record<string, unknown> => section(row, 'ws')

const isMcp = (row: LogRow): boolean => row.kind === 'mcp'
const isWs = (row: LogRow): boolean => row.kind === 'ws'

/** `TOOL` for a call this service served, `CALL` for one it made. The same two
 *  words the client prints in its own terminal. */
function McpRoleIndicator({ role }: { role?: string }) {
  const text = role === 'client' ? 'CALL' : 'TOOL'
  return (
    <Box component="span" sx={{ fontFamily: MONO, fontSize: 11, fontWeight: 600, color: C.purple }}>
      {text}
    </Box>
  )
}

/** `OPEN`, `CLOSE`, `ERR`, or the frame's direction. A message is the common case by
 *  volume, so it reads as an arrow rather than a word: `IN` and `OUT` at a glance. */
function WsEventIndicator({ event, role, direction }: { event?: string; role?: string; direction?: string }) {
  const text =
    event === 'message' ? (direction === 'out' ? 'OUT ↑' : 'IN ↓') : event === 'error' ? 'ERR' : (event ?? 'WS').toUpperCase()
  const color = event === 'error' ? C.error : event === 'close' ? C.text2 : event === 'open' ? C.success : C.info
  return (
    <Tooltip title={(role === 'client' ? 'A connection this service dialled' : 'A connection this service accepted') + ' · ' + (event ?? 'ws')}>
      <Box component="span" sx={{ fontFamily: MONO, fontSize: 11, fontWeight: 600, color, whiteSpace: 'nowrap' }}>
        {text}
      </Box>
    </Tooltip>
  )
}

const CODE_TONE: Record<CodeTone, string> = {
  ok: C.success,
  warn: C.warning,
  bad: C.error,
  app: C.info,
  unknown: C.muted,
}

/** The close code with its name, in the slot an HTTP row uses for its status — the same
 *  question in both cases: did this end the way it was supposed to. */
function CloseCodeIndicator({ code }: { code?: number }) {
  const info = closeCode(code)
  if (info === undefined) return null
  return (
    <Tooltip title={info.name + ' — ' + info.detail}>
      <Box
        component="span"
        sx={{ fontFamily: MONO, fontSize: 11, fontWeight: 600, color: CODE_TONE[info.tone], whiteSpace: 'nowrap', cursor: 'help' }}
      >
        {info.code} {info.name}
      </Box>
    </Tooltip>
  )
}

function OutcomeIndicator({ ok }: { ok?: boolean }) {
  if (ok == null) return null
  const color = ok ? C.success : C.error
  return (
    <Box
      component="span"
      sx={{ fontFamily: MONO, fontSize: 11, fontWeight: 600, color, display: 'inline-flex', alignItems: 'center', gap: 0.5 }}
    >
      <Box component="span" sx={{ width: 5, height: 5, borderRadius: '50%', background: color }} />
      {ok ? 'ok' : 'error'}
    </Box>
  )
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false)
  return (
    <Tooltip title={done ? 'Copied' : label}>
      <IconButton
        onClick={() => {
          void navigator.clipboard?.writeText(text).then(() => {
            setDone(true)
            setTimeout(() => setDone(false), 1200)
          })
        }}
        aria-label={label}
      >
        {done ? <Check size={12} color={C.accent} /> : <Copy size={12} />}
      </IconButton>
    </Tooltip>
  )
}

function Json({ value }: { value: unknown }) {
  const text = useMemo(() => JSON.stringify(value, null, 2), [value])
  return (
    <Box sx={{ position: 'relative', height: '100%' }}>
      <Box sx={{ position: 'absolute', top: 4, right: 12, zIndex: 2 }}>
        <CopyButton text={text} label="Copy payload" />
      </Box>
      <MonacoEditor
        height="100%"
        language="json"
        theme="vs-dark"
        value={text}
        options={{
          readOnly: true,
          minimap: { enabled: false },
          fontSize: 11.5,
          fontFamily: "'JetBrains Mono', monospace",
          lineNumbers: 'on',
          folding: true,
          scrollBeyondLastLine: false,
          renderLineHighlight: 'none',
          overviewRulerLanes: 0,
          scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10 },
          padding: { top: 8, bottom: 8 },
          wordWrap: 'on',
        }}
      />
    </Box>
  )
}

function Field({ label, children, mono = true }: { label: string; children: React.ReactNode; mono?: boolean }) {
  return (
    <Box sx={{ display: 'grid', gridTemplateColumns: '112px minmax(0, 1fr)', gap: 2, py: 0.75, alignItems: 'baseline' }}>
      <Box sx={{ fontSize: 11, color: C.muted }}>{label}</Box>
      <Box sx={{ fontSize: 11.5, fontFamily: mono ? MONO : undefined, color: C.text, overflowWrap: 'anywhere' }}>
        {children ?? <Box component="span" sx={{ color: C.muted }}>—</Box>}
      </Box>
    </Box>
  )
}

/** Only timings that were actually collected are shown — an empty waterfall is
 *  better than invented segments. */
function Timing({ row }: { row: LogRow }) {
  // Phases are reported the same way for both kinds — logger.time() — so this
  // renderer is shared; only where the map lives differs.
  const h = isMcp(row) ? mcp(row) : http(row)
  const timings = (h.timings ?? h.timing) as Record<string, number> | undefined
  const total = row.duration ?? 0
  // Scalars, deliberately not merged into `timings`: that map is drawn as one flat
  // waterfall normalised by its sum, and phases like db run inside server time, so
  // mixing them would double-count. Absent on entries logged before the split existed.
  const split = (
    <>
      {typeof h.server_ms === 'number' ? (
        <Field label="Server">
          <LatencyIndicator ms={h.server_ms} />
        </Field>
      ) : null}
      {typeof h.transit_ms === 'number' ? (
        <Field label="Transit">
          <LatencyIndicator ms={h.transit_ms} />
        </Field>
      ) : null}
    </>
  )

  if (!timings || typeof timings !== 'object' || !Object.keys(timings).length) {
    return (
      <Box sx={{ p: 3 }}>
        <Field label="Total">{row.duration != null ? <LatencyIndicator ms={row.duration} /> : null}</Field>
        {split}
        <Box sx={{ mt: 2, fontSize: 11.5, color: C.muted, lineHeight: 1.7 }}>
          No phase breakdown was reported for this {isMcp(row) ? 'call' : 'request'}. Wrap the work you want to
          see, for example{' '}
          <Box component="code" sx={{ fontFamily: MONO, color: C.text2 }}>
            {"logger.time('db', fn)"}
          </Box>
          , and it appears here as a phase.
        </Box>
      </Box>
    )
  }

  const entries = Object.entries(timings).filter(([, v]) => typeof v === 'number' && v >= 0)
  const sum = entries.reduce((a, [, v]) => a + v, 0) || 1
  let offset = 0
  // Phases run inside server time, so that is what they are measured against; transit
  // is response delivery and can never be attributed to a phase. Entries without the
  // split fall back to total.
  const ref = typeof h.server_ms === 'number' ? h.server_ms : total
  const basis = typeof h.server_ms === 'number' ? 'server time' : 'total'
  let note: string | null = null
  if (ref && sum - ref > ref * 0.05) {
    // Concurrent phases each report their full duration, so overlap is expected, not an error.
    note = `Phases sum to ${Math.round(sum)}ms, more than the ${Math.round(ref)}ms of ${basis}. Phases that run concurrently each report their full duration, so they can overlap.`
  } else if (ref && ref - sum > ref * 0.05) {
    note =
      basis === 'server time'
        ? `Phases cover ${Math.round(sum)}ms of ${Math.round(ref)}ms server time; the remaining ${Math.round(ref - sum)}ms is server time that no phase accounts for.`
        : `Phases sum to ${Math.round(sum)}ms against a total of ${Math.round(ref)}ms; the difference is time not attributed to any phase.`
  }
  const palette = [C.info, C.accent, C.purple, C.warning, '#60A5FA', C.error]

  return (
    <Box sx={{ p: 3 }}>
      <Field label="Total">{row.duration != null ? <LatencyIndicator ms={row.duration} /> : null}</Field>
      {split}
      <Box sx={{ mt: 2, display: 'grid', gap: 1 }}>
        {entries.map(([name, value], i) => {
          const width = (value / sum) * 100
          const left = (offset / sum) * 100
          offset += value
          return (
            <Box key={name} sx={{ display: 'grid', gridTemplateColumns: '116px 1fr 64px', gap: 2, alignItems: 'center' }}>
              <Box sx={{ fontSize: 11, color: C.text2 }}>{name}</Box>
              <Box sx={{ position: 'relative', height: 14, background: C.bg, borderRadius: '2px' }}>
                <Box
                  sx={{
                    position: 'absolute',
                    left: left + '%',
                    width: Math.max(0.8, width) + '%',
                    top: 0,
                    bottom: 0,
                    background: palette[i % palette.length],
                    borderRadius: '2px',
                  }}
                />
              </Box>
              <Box sx={{ fontFamily: MONO, fontSize: 11, color: C.text2, textAlign: 'right' }}>
                {Math.round(value)}ms
              </Box>
            </Box>
          )
        })}
      </Box>
      {note ? (
        <Box sx={{ mt: 2, fontSize: 11, color: C.muted }}>{note}</Box>
      ) : null}
    </Box>
  )
}

/* Memoised: in the live view this sits beside the stream, so without it every
 * arriving batch of log lines re-rendered the whole inspector — tabs, headers
 * table, waterfall and the Monaco editor — measured at 4.75ms a render and
 * paid only once a row had been clicked. Both call sites pass a stable
 * `onClose`; an inline arrow there would quietly undo this. */
export const RequestInspector = memo(function RequestInspector({
  row,
  onClose,
}: {
  row: LogRow
  onClose: () => void
}) {
  const [tab, setTab] = useState<TabName>('Overview')
  const h = http(row)
  const m = mcp(row)
  const w = wsOf(row)
  const tool = isMcp(row)
  const socket = isWs(row)
  // A `Frame` tab on an open or close entry would be permanently empty, which reads as
  // missing data rather than as a question that does not apply.
  const TABS: readonly TabName[] = socket
    ? WS_TABS.filter((t) => t !== 'Frame' || w.event === 'message')
    : tool
      ? MCP_TABS
      : HTTP_TABS
  // Clicking a second row can change the kind under a selected tab, and the tab
  // that was open may not exist in the new set.
  const active: TabName = TABS.includes(tab) ? tab : 'Overview'
  const req = (h.req ?? {}) as Record<string, unknown>
  const res = (h.res ?? {}) as Record<string, unknown>
  const err = (row.payload?.err ?? row.payload?.error ?? row.payload?.exception) as
    | Record<string, unknown>
    | undefined
  // A failed tool call's error is recorded by the client as name and message.
  const mcpErr = (m.error ?? undefined) as Record<string, unknown> | undefined
  // A socket error is recorded as one string — the stack if there was one, else the
  // message — because `ws` hands over an Error and nothing structured around it.
  const wsErr = typeof row.payload?.error === 'string' ? row.payload.error : undefined

  return (
    <Box sx={{ height: '100%', display: 'flex', flexDirection: 'column', background: C.panel, minWidth: 0 }}>
      <Box
        sx={{
          height: 34,
          flex: 'none',
          display: 'flex',
          alignItems: 'center',
          gap: 1.5,
          px: 2,
          borderBottom: '1px solid ' + C.border,
        }}
      >
        {socket ? (
          <WsEventIndicator event={row.wsEvent} role={row.wsRole} direction={row.direction} />
        ) : tool ? (
          <McpRoleIndicator role={row.mcpRole} />
        ) : (
          <HttpMethodIndicator method={row.method} />
        )}
        <Box
          sx={{
            fontFamily: MONO,
            fontSize: 11.5,
            color: C.text,
            flex: 1,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
          title={(tool ? row.tool : row.path) ?? row.msg}
        >
          {(tool ? row.tool : row.path) ?? row.msg}
        </Box>
        {socket ? (
          <CloseCodeIndicator code={row.closeCode} />
        ) : tool ? (
          <OutcomeIndicator ok={row.ok} />
        ) : (
          <StatusCodeIndicator status={row.status} />
        )}
        <CopyButton text={JSON.stringify(row.payload ?? { msg: row.msg }, null, 2)} label="Copy payload" />
        <Tooltip title="Close · Esc">
          <IconButton onClick={onClose} aria-label="Close inspector">
            <X size={13} />
          </IconButton>
        </Tooltip>
      </Box>

      <Tabs
        value={active}
        onChange={(_e, v) => setTab(v as TabName)}
        variant="scrollable"
        scrollButtons={false}
        sx={{ flex: 'none', px: 1 }}
      >
        {TABS.map((t) => (
          <Tab key={t} value={t} label={t} />
        ))}
      </Tabs>

      <Box sx={{ flex: 1, overflow: 'auto', minHeight: 0 }}>
        {active === 'Overview' ? (
          <Box sx={{ p: 3 }}>
            <Field label="Time">{new Date(row.ts).toISOString().replace('T', ' ').replace('Z', '')}</Field>
            <Field label="Level">
              <Box component="span" sx={{ color: statusColor(row.status ?? 200) }}>
                {row.level}
              </Box>
            </Field>
            <Field label="Message" mono={false}>
              {row.msg}
            </Field>
            <Field label="Application">{row.application}</Field>
            <Field label="Service">{row.service}</Field>
            <Field label="Environment">{row.env}</Field>
            <Field label="Instance">{row.instance}</Field>
            {/* Two addresses, and the difference is the point. `sourceIp` is where the
                batch arrived from, observed by the gateway and unforgeable. `callerIp` is
                who the service says made the request, which is the one an operator
                usually wants and the one that rests on the service being configured
                correctly. */}
            <Field label="Caller IP">
              {row.callerIp === undefined ? null : (
                <Tooltip
                  title={
                    'Who made the request, as ' +
                    row.service +
                    ' reported it — resolved from x-forwarded-for honouring that service\u2019s ' +
                    'trustProxyHops. Only as trustworthy as that setting: with no trusted hops it is ' +
                    'the socket\u2019s peer, and with too many a client can name itself. Recorded ' +
                    'only when the service opted in, because an IP is personal data.'
                  }
                  placement="top"
                >
                  <Box component="span" sx={{ cursor: 'help' }}>
                    {row.callerIp}
                  </Box>
                </Tooltip>
              )}
            </Field>
            <Field label="Source IP">
              {row.sourceIp === undefined ? null : (
                <Tooltip
                  title={
                    'Where the gateway saw this batch arrive from — the service itself, not its ' +
                    'caller. Observed server-side and never sent by the client, so it is the one ' +
                    'address here that cannot be shaped by whoever sent the line.'
                  }
                  placement="top"
                >
                  <Box component="span" sx={{ cursor: 'help' }}>
                    {row.sourceIp}
                  </Box>
                </Tooltip>
              )}
            </Field>
            <Box sx={{ height: 1, background: C.border, my: 1.5 }} />
            {socket ? (
              <>
                <Field label="Event">{row.wsEvent}</Field>
                <Field label="Role">
                  {row.wsRole === 'client'
                    ? 'client — a connection this service dialled'
                    : 'server — a connection this service accepted'}
                </Field>
                <Field label="Connection">{row.connectionId}</Field>
                {row.wsEvent === 'message' ? (
                  <>
                    <Field label="Direction">{row.direction === 'out' ? 'out — sent by this service' : 'in — received'}</Field>
                    <Field label="Frame size">{row.bytes == null ? null : humanBytes(row.bytes)}</Field>
                  </>
                ) : null}
                {row.wsEvent === 'close' ? (
                  <>
                    <Field label="Close code">
                      <CloseCodeIndicator code={row.closeCode} />
                    </Field>
                    <Field label="Reason" mono={false}>
                      {row.closeReason}
                    </Field>
                    <Field label="Frames">
                      {row.messagesIn == null && row.messagesOut == null
                        ? null
                        : (row.messagesIn ?? 0).toLocaleString() + ' in · ' + (row.messagesOut ?? 0).toLocaleString() + ' out'}
                    </Field>
                  </>
                ) : null}
              </>
            ) : tool ? (
              <>
                <Field label="Tool">{row.tool}</Field>
                <Field label="Role">{row.mcpRole === 'client' ? 'client — a tool this service used' : 'server — a call this service served'}</Field>
                <Field label="MCP server">{row.mcpServer}</Field>
                <Field label="Outcome">
                  <OutcomeIndicator ok={row.ok} />
                </Field>
              </>
            ) : (
              <>
                <Field label="Method">{row.method}</Field>
                <Field label="Route">{row.route}</Field>
                <Field label="Status">{row.status}</Field>
              </>
            )}
            {/* On a close entry this is how long the socket was open, not a latency, so it
                is neither labelled nor coloured as one: an hour-long connection is not slow. */}
            <Field label={socket && row.wsEvent === 'close' ? 'Open for' : 'Duration'}>
              {row.duration != null ? (
                socket && row.wsEvent === 'close' ? (
                  <Box component="span" sx={{ color: C.text }}>{duration(row.duration)}</Box>
                ) : (
                  <Box component="span" sx={{ color: latencyColor(row.duration) }}>
                    {Math.round(row.duration)}ms
                  </Box>
                )
              ) : null}
            </Field>
            {tool || socket ? null : <Field label="Size">{<Sizes req={req} res={res} />}</Field>}
            <Box sx={{ height: 1, background: C.border, my: 1.5 }} />
            <Field label="Company">{row.company}</Field>
            <Field label="User">{row.user}</Field>
            <Field label="API key">{row.apiKey}</Field>
            {tool ? (
              <Field label="Call id">{row.callId}</Field>
            ) : socket ? null : (
              <Field label="Request id">{row.requestId}</Field>
            )}
            <Field label="Trace id">{row.traceId}</Field>
            <Field label="Task id">{row.taskId}</Field>
          </Box>
        ) : null}

        {active === 'Request' ? <RequestTab req={req} /> : null}

        {active === 'Response' ? (
          Object.keys(res).length ? (
            <Json value={res} />
          ) : (
            <Empty what="response body" hint="Response bodies are captured only for JSON responses, and only when the policy asks for them." />
          )
        ) : null}

        {active === 'Headers' ? (
          req.headers && typeof req.headers === 'object' && Object.keys(req.headers).length ? (
            <Box sx={{ p: 3 }}>
              {Object.entries(req.headers as Record<string, unknown>).map(([k, v]) => (
                <Field key={k} label={k}>
                  {String(v)}
                </Field>
              ))}
              <Box sx={{ mt: 2, fontSize: 11, color: C.muted, lineHeight: 1.7, maxWidth: 480 }}>
                Headers are captured by allowlist. A header matched by a pattern such as{' '}
                <Box component="code" sx={{ fontFamily: MONO, color: C.text2 }}>
                  x-*
                </Box>{' '}
                arrives redacted if its name looks like a credential; one the service named outright arrives
                as it was sent, because naming it was a decision. Anything neither names never leaves the
                service at all.
              </Box>
            </Box>
          ) : (
            <Empty what="headers" hint="Only allowlisted headers are captured, and this request carried none of them." />
          )
        ) : null}

        {active === 'Connection' ? <WsConnectionTab row={row} ws={w} /> : null}

        {active === 'Frame' ? (
          w.payload !== undefined ? (
            <Json value={w.payload} />
          ) : (
            <Empty
              what="frame payload"
              subject="frame"
              hint={
                w.binary === true
                  ? 'This was a binary frame. Payloads are captured only when they parse as JSON, because nothing else can be redacted by key.'
                  : 'Frame capture is off unless the service is started with messages: \'payload\'. With messages: \'meta\' the size and direction are recorded and the body is not.'
              }
            />
          )
        ) : null}

        {active === 'Timing' ? <Timing row={row} /> : null}

        {active === 'Related' ? <CorrelationTab row={row} /> : null}

        {active === 'Exception' ? (
          err ? (
            <Box sx={{ p: 3 }}>
              <Field label="Type">
                <Box component="span" sx={{ color: C.error }}>
                  {String(err.name ?? err.type ?? 'Error')}
                </Box>
              </Field>
              <Field label="Message" mono={false}>
                {String(err.message ?? '')}
              </Field>
              {err.stack ? (
                <Box
                  component="pre"
                  sx={{
                    mt: 2,
                    fontFamily: MONO,
                    fontSize: 11,
                    color: C.text2,
                    background: C.bg,
                    border: '1px solid ' + C.border,
                    borderRadius: '4px',
                    p: 2,
                    overflow: 'auto',
                    lineHeight: 1.6,
                  }}
                >
                  {String(err.stack)}
                </Box>
              ) : null}
            </Box>
          ) : (
            <Empty what="exception" hint="No error object was attached to this line." />
          )
        ) : null}

        {active === 'Arguments' ? (
          m.args !== undefined ? (
            <Json value={m.args} />
          ) : (
            <Empty
              what="arguments"
              subject="call"
              hint="Arguments are captured by default; `capture: 'never'` or 'on-error' in the SDK options turns them off for a successful call."
            />
          )
        ) : null}

        {active === 'Result' ? (
          m.result !== undefined ? (
            <Json value={m.result} />
          ) : (
            <Empty
              what="result"
              subject="call"
              hint="A call that threw has no result — see the Error tab. Otherwise capture was off for this call."
            />
          )
        ) : null}

        {active === 'Error' && socket ? (
          wsErr !== undefined ? (
            <Box
              component="pre"
              sx={{
                m: 0,
                p: 3,
                fontFamily: MONO,
                fontSize: 11,
                color: C.text2,
                whiteSpace: 'pre-wrap',
                overflowWrap: 'anywhere',
                lineHeight: 1.6,
              }}
            >
              {wsErr}
            </Box>
          ) : (
            <Empty
              what="error"
              subject="connection"
              hint="Nothing failed on this line. A socket error is recorded as its own entry, so look for an err line sharing this connection id."
            />
          )
        ) : null}

        {active === 'Error' && !socket ? (
          mcpErr ? (
            <Box sx={{ p: 3 }}>
              <Field label="Type">
                <Box component="span" sx={{ color: C.error }}>
                  {String(mcpErr.name ?? 'Error')}
                </Box>
              </Field>
              <Field label="Message" mono={false}>
                {String(mcpErr.message ?? '')}
              </Field>
              <Box sx={{ mt: 2, fontSize: 11, color: C.muted, lineHeight: 1.7, maxWidth: 420 }}>
                A tool error is recorded as its name and message; the stack stays inside the service that threw
                it. A call that failed without throwing — a result carrying `isError` — shows under Result.
              </Box>
            </Box>
          ) : (
            <Empty
              what="error"
              subject="call"
              hint={row.ok === false
                ? 'This call failed without throwing: the tool returned a result flagged isError, which is under Result.'
                : 'This call succeeded.'}
            />
          )
        ) : null}

        {active === 'Raw JSON' ? <Json value={row.payload ?? { msg: row.msg }} /> : null}
      </Box>
    </Box>
  )
})

/** A span in the units a connection lives in. An HTTP request is milliseconds; a socket
 *  can be open for days, and "86400000ms" is not a number anyone reads. */
function duration(ms: number): string {
  if (ms < 1000) return Math.round(ms) + 'ms'
  if (ms < 60_000) return (ms / 1000).toFixed(1) + 's'
  if (ms < 3_600_000) return Math.round(ms / 60_000) + 'm ' + Math.round((ms % 60_000) / 1000) + 's'
  if (ms < 86_400_000) return (ms / 3_600_000).toFixed(1) + 'h'
  return (ms / 86_400_000).toFixed(1) + 'd'
}

/** Everything about the connection rather than this one line, plus the way to see the
 *  rest of it: a connection's open, frames and close are separate entries, and the id is
 *  what ties them together. */
function WsConnectionTab({ row, ws }: { row: LogRow; ws: Record<string, unknown> }) {
  const info = closeCode(row.closeCode)
  // The handshake's query, which for a socket is usually the only thing distinguishing
  // one connection from another: which room, which symbol, which protocol version.
  const query = asEntries(ws.query)
  return (
    <Box sx={{ p: 3 }}>
      <Field label="Connection">{row.connectionId}</Field>
      <Field label="Path">{row.path}</Field>
      <Field label="Role">{row.wsRole === 'client' ? 'client — this service dialled it' : 'server — this service accepted it'}</Field>
      <Field label="Caller IP">{typeof ws.ip === 'string' ? ws.ip : null}</Field>
      {query ? (
        <Box sx={{ mt: 1.5 }}>
          <KeyValues title="Handshake query" entries={query} />
        </Box>
      ) : null}
      {row.wsEvent === 'close' ? (
        <>
          <Box sx={{ height: 1, background: C.border, my: 1.5 }} />
          <Field label="Open for">{row.duration == null ? null : duration(row.duration)}</Field>
          <Field label="Frames in">{row.messagesIn?.toLocaleString()}</Field>
          <Field label="Frames out">{row.messagesOut?.toLocaleString()}</Field>
          <Field label="Close code">
            <CloseCodeIndicator code={row.closeCode} />
          </Field>
          <Field label="Reason" mono={false}>
            {row.closeReason}
          </Field>
          {info ? (
            <Box sx={{ mt: 1.5, fontSize: 11.5, color: info.tone === 'bad' ? C.warning : C.muted, lineHeight: 1.7, maxWidth: 480 }}>
              {info.detail}
            </Box>
          ) : null}
        </>
      ) : null}
      <Box sx={{ mt: 2, fontSize: 11, color: C.muted, lineHeight: 1.7, maxWidth: 480 }}>
        A connection is several entries — one open, one per frame if frame logging is on, one
        close — so the frame counts and the duration appear on the close, and the handshake
        query rides the connection's entries rather than every frame. Query values are
        redacted by key and by url value before they leave the service, so a{' '}
        <Box component="code" sx={{ fontFamily: MONO, color: C.text2 }}>
          ?token=
        </Box>{' '}
        never arrives here. To see the whole connection, query{' '}
        <Box component="code" sx={{ fontFamily: MONO, color: C.text2 }}>
          connection:{row.connectionId ?? '<id>'}
        </Box>{' '}
        in the Log Explorer.
      </Box>
    </Box>
  )
}

const bytesOf = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined

/** Bytes in the units an operator reads: a payload is kB, a header line is B. */
function humanBytes(n: number): string {
  if (n < 1024) return n + ' B'
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' kB'
  return (n / (1024 * 1024)).toFixed(2) + ' MB'
}

/** Request and response size as one line, in → out.
 *
 *  The two are not measured the same way and the tooltip says so: the request's is the
 *  `content-length` its caller declared, the response's is counted from the bytes that
 *  actually went out. A request that declared nothing (a GET, or a chunked upload) shows
 *  a dash rather than a zero it did not earn. */
function Sizes({ req, res }: { req: Record<string, unknown>; res: Record<string, unknown> }) {
  const inBytes = bytesOf(req.bytes)
  const outBytes = bytesOf(res.bytes)
  if (inBytes === undefined && outBytes === undefined) return null
  return (
    <Tooltip
      title="In: the content-length the caller declared — absent on a GET or a chunked upload. Out: the response body's bytes, counted as they were written, headers excluded."
      placement="top"
    >
      <Box component="span" sx={{ cursor: 'help' }}>
        <Box component="span" sx={{ color: inBytes === undefined ? C.muted : C.text }}>
          {inBytes === undefined ? '—' : humanBytes(inBytes)}
        </Box>
        <Box component="span" sx={{ color: C.muted }}> in · </Box>
        <Box component="span" sx={{ color: outBytes === undefined ? C.muted : C.text }}>
          {outBytes === undefined ? '—' : humanBytes(outBytes)}
        </Box>
        <Box component="span" sx={{ color: C.muted }}> out</Box>
      </Box>
    </Tooltip>
  )
}

/** A flat map, or undefined when there is nothing to show. */
function asEntries(v: unknown): [string, unknown][] | undefined {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return undefined
  const entries = Object.entries(v as Record<string, unknown>)
  return entries.length ? entries : undefined
}

const scalar = (v: unknown): string =>
  Array.isArray(v) ? v.map(scalar).join(', ') : v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v)

function KeyValues({ title, entries }: { title: string; entries: [string, unknown][] }) {
  return (
    <Box sx={{ mb: 2, '&:last-of-type': { mb: 0 } }}>
      <Box sx={{ fontSize: 10.5, color: C.muted, mb: 0.5 }}>{title}</Box>
      {entries.map(([k, v]) => (
        <Field key={k} label={k}>
          {scalar(v)}
        </Field>
      ))}
    </Box>
  )
}

/** What the caller asked for, in the order the question is usually asked: which
 *  record (route parameters), narrowed how (query), with what (body). A single
 *  JSON blob buries the first two under the third, which is why they are lists. */
function RequestTab({ req }: { req: Record<string, unknown> }) {
  const params = asEntries(req.params)
  const query = asEntries(req.query)
  const body = req.body
  const failed = req.query_capture_failed === true

  if (params === undefined && query === undefined && body === undefined && !failed) {
    return (
      <Empty
        what="body, query or route parameters"
        hint="This request carried no query string and matched no parameterised route. Bodies are captured for errors only by default — change `bodies` per service in the SDK options."
      />
    )
  }

  return (
    <Box sx={{ height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0 }}>
      {params || query || failed ? (
        <Box
          sx={{
            flex: 'none',
            p: 3,
            pb: 2,
            borderBottom: body !== undefined ? '1px solid ' + C.border : undefined,
            maxHeight: '50%',
            overflow: 'auto',
          }}
        >
          {params ? <KeyValues title="Route parameters" entries={params} /> : null}
          {query ? <KeyValues title="Query" entries={query} /> : null}
          {failed ? (
            <Box sx={{ fontSize: 11, color: C.warning, lineHeight: 1.7 }}>
              The query string could not be read for this request, so it is missing rather than empty.
            </Box>
          ) : null}
          <Box sx={{ mt: 2, fontSize: 11, color: C.muted, lineHeight: 1.7, maxWidth: 480 }}>
            Values are redacted before they leave your service: by key, so a{' '}
            <Box component="code" sx={{ fontFamily: MONO, color: C.text2 }}>
              ?token=
            </Box>{' '}
            never arrives here, and by value, so a URL is cut back to its path and cannot smuggle one in its
            own query. The route pattern is stored separately, so these do not inflate per-route counts.
          </Box>
        </Box>
      ) : null}
      {body !== undefined ? (
        <Box sx={{ flex: 1, minHeight: 0 }}>
          <Json value={body} />
        </Box>
      ) : null}
    </Box>
  )
}

/** The ids that tie this line to others, and a click that selects them.
 *
 *  Trace and task are the same mechanism used at two scales: a trace spans services, a
 *  task is one unit of work's own lines — an import run, a nightly job, a queue message.
 *  Neither needs an index to be useful, because both are promoted to structured metadata
 *  at ingest, so the query is a server-side filter rather than a scan. */
function CorrelationTab({ row }: { row: LogRow }) {
  const { patchFilters } = useConsole()
  const ids = [
    {
      label: 'Task id',
      value: row.taskId,
      term: 'task',
      blurb: 'Every line from this one unit of work — an import run, a job, a queue message.',
    },
    {
      label: 'Trace id',
      value: row.traceId,
      term: 'trace',
      blurb: 'Every line from this request as it crossed services.',
    },
    {
      label: 'Request id',
      value: row.requestId,
      term: 'request',
      blurb: 'The lines this single request produced.',
    },
    {
      label: 'Connection id',
      value: row.connectionId,
      term: 'connection',
      blurb: 'This socket, from its open to its close.',
    },
  ].filter((id) => id.value)

  if (ids.length === 0) {
    return (
      <Empty
        what="correlation id"
        hint="Nothing ties this line to others. Send a task_id dimension to group a job's lines, or a trace_id to follow a request across services — both are grouped the same way."
      />
    )
  }

  return (
    <Box sx={{ p: 3 }}>
      {ids.map((id) => (
        <Box key={id.term} sx={{ mb: 2.5 }}>
          <Box
            onClick={() => patchFilters({ query: id.term + ':' + id.value })}
            sx={{
              display: 'inline-flex',
              alignItems: 'baseline',
              gap: 1.5,
              cursor: 'pointer',
              '&:hover .value': { color: C.accent, textDecoration: 'underline' },
            }}
          >
            <Box sx={{ fontSize: 11, color: C.muted, minWidth: 90 }}>{id.label}</Box>
            <Box className="value" sx={{ fontFamily: MONO, fontSize: 11.5, color: C.text }}>
              {id.value}
            </Box>
          </Box>
          <Box sx={{ fontSize: 11, color: C.muted, mt: 0.5, lineHeight: 1.6, maxWidth: 460 }}>
            {id.blurb} Click to select them, or query{' '}
            <Box component="code" sx={{ fontFamily: MONO, color: C.text2 }}>
              {id.term}:{id.value}
            </Box>
            .
          </Box>
        </Box>
      ))}
    </Box>
  )
}

function Empty({ what, hint, subject = 'request' }: { what: string; hint: string; subject?: string }) {
  return (
    <Box sx={{ p: 3 }}>
      <Box sx={{ fontSize: 12, color: C.text2 }}>No {what} was recorded for this {subject}.</Box>
      <Box sx={{ mt: 1, fontSize: 11, color: C.muted, lineHeight: 1.7, maxWidth: 420 }}>{hint}</Box>
    </Box>
  )
}
