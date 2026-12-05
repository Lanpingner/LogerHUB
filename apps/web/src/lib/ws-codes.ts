/**
 * WebSocket close codes, named.
 *
 * A bare `1006` tells an operator nothing, and it is the single most important code to
 * recognise: it means the socket died *without* a close frame, so neither end chose to
 * close it. That is a network drop, a crash or a proxy timeout, and it is a different
 * problem from any orderly close — which is why it is the one marked `bad` rather than
 * merely abnormal.
 *
 * RFC 6455 reserves 4000–4999 for the application, so a code in that range is not unknown,
 * it is simply ours to define: `tone: 'app'` keeps it out of the error count.
 */
export type CodeTone = 'ok' | 'warn' | 'bad' | 'app' | 'unknown'

export interface CloseCode {
  code: number
  name: string
  /** One line an operator can act on, not a restatement of the name. */
  detail: string
  tone: CodeTone
}

const TABLE: Record<number, Omit<CloseCode, 'code'>> = {
  1000: { name: 'Normal', detail: 'Either end closed the connection deliberately.', tone: 'ok' },
  1001: { name: 'Going away', detail: 'The peer is shutting down or navigating away. Ordinary during a deploy.', tone: 'ok' },
  1002: { name: 'Protocol error', detail: 'A frame broke the protocol. Usually a client library fault, not a network one.', tone: 'warn' },
  1003: { name: 'Unsupported data', detail: 'A frame type the receiver will not accept, such as binary where text was expected.', tone: 'warn' },
  1005: { name: 'No status', detail: 'Closed cleanly but no code was given. Reserved — it is never sent on the wire.', tone: 'unknown' },
  1006: {
    name: 'Abnormal',
    detail: 'No close frame arrived: the socket died rather than being closed. A network drop, a crash, or a proxy idle timeout.',
    tone: 'bad',
  },
  1007: { name: 'Invalid payload', detail: 'A text frame was not valid UTF-8.', tone: 'warn' },
  1008: { name: 'Policy violation', detail: 'The receiver refused the message on its own terms — often auth or rate limiting.', tone: 'warn' },
  1009: { name: 'Message too big', detail: 'A frame exceeded the receiver limit. Check the sending side for unbounded payloads.', tone: 'warn' },
  1010: { name: 'Extension missing', detail: 'The client demanded an extension the server did not negotiate.', tone: 'warn' },
  1011: { name: 'Internal error', detail: 'The peer hit an unexpected condition. Its own logs are where the cause is.', tone: 'bad' },
  1012: { name: 'Service restart', detail: 'The peer is restarting. Clients should reconnect with backoff.', tone: 'warn' },
  1013: { name: 'Try again later', detail: 'The peer is overloaded and is shedding connections deliberately.', tone: 'warn' },
  1014: { name: 'Bad gateway', detail: 'A proxy could not reach the upstream server.', tone: 'bad' },
  1015: { name: 'TLS handshake', detail: 'The TLS handshake failed. Reserved — it is never sent on the wire.', tone: 'bad' },
}

export function closeCode(code: number | undefined): CloseCode | undefined {
  if (code == null || !Number.isFinite(code)) return undefined
  const known = TABLE[code]
  if (known) return { code, ...known }
  if (code >= 4000 && code <= 4999) {
    return {
      code,
      name: 'Application',
      detail: 'Reserved by the standard for applications, so this code means whatever your service decided it means.',
      tone: 'app',
    }
  }
  return { code, name: 'Unknown', detail: 'Not a code the standard defines or reserves for applications.', tone: 'unknown' }
}

/** Codes that mean nobody chose to close: the ones worth alerting on. */
export const isUnhealthyClose = (code: number | undefined): boolean => closeCode(code)?.tone === 'bad'
