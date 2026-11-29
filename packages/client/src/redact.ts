import type { RedactOptions } from './types'

export const DEFAULT_HEADER_ALLOWLIST: string[] = [
  'host', 'user-agent', 'content-type', 'content-length', 'accept', 'referer', 'x-request-id',
]

/**
 * What a proxy or CDN adds about the caller and the hop it came through: the forwarding chain,
 * the CDN's own view of the client, and the trace ids that let a line be found in the CDN's logs.
 *
 * Not in the default allowlist, and the reason is not caution for its own sake: several of
 * these carry the caller's IP address, and `captureIp` is off by default because an IP is
 * personal data. Capturing `x-forwarded-for` by default would smuggle in through a header
 * exactly what that option asks you to opt into. So this is a named preset:
 *
 *     headerAllowlist: [...DEFAULT_HEADER_ALLOWLIST, ...FORWARDING_HEADERS]
 */
export const FORWARDING_HEADERS: string[] = [
  // The standard chain, and its RFC 7239 replacement.
  'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'x-forwarded-prefix',
  'x-real-ip', 'forwarded', 'via',
  // Cloudflare. cf-visitor carries the scheme the browser used; cf-ray ties a line to their log.
  'cf-connecting-ip', 'cf-connecting-ipv6', 'cf-ipcountry', 'cf-ray', 'cf-visitor', 'cf-worker',
  // Akamai, and Cloudflare Enterprise's rename of cf-connecting-ip.
  'true-client-ip',
  // The other big front doors.
  'x-amzn-trace-id', 'x-amz-cf-id', 'x-azure-ref', 'x-azure-clientip',
  'fastly-client-ip', 'fly-client-ip', 'x-vercel-id', 'x-vercel-ip-country', 'x-client-ip',
  'x-nf-client-connection-ip',
]

export const DEFAULT_REDACT_KEYS: string[] = [
  'password', 'pass', 'token', 'secret', 'apikey', 'api_key', 'authorization',
  'credential', 'card', 'cardnumber', 'cvv', 'ssn', 'otp', 'refresh_token',
  'passwd', 'pwd', 'jwt', 'bearer', 'cookie', 'sessionid',
]

/** Keys containing any of these (after normalisation) are redacted. Deliberately no bare "key". */
const SECRET_SUBSTRINGS = ['password', 'secret', 'token', 'credential', 'apikey', 'privatekey']

/**
 * Extra substrings that make a *header name* look like a credential, on top of the body set.
 *
 * Wider than the body list on purpose, because it guards a different thing. A body key is
 * redacted inside a value someone chose to capture; this list decides whether a header a
 * wildcard swept up is shown at all. `x-session-id`, `x-functions-key` and `x-hub-signature`
 * are all credentials and none contains a body-list substring.
 *
 * Note `key`, which the body list deliberately omits: `key` as a body field is ordinary data
 * (`{ key: 'eu-west' }`), while a header named `…-key` is almost always a credential —
 * `x-api-key`, `x-functions-key`, `x-subscription-key`, `x-access-key`. The cost is that
 * `x-idempotency-key` is redacted too, which is the right side to be wrong on: over-redacting
 * a header loses a debugging aid, under-redacting one publishes a secret.
 *
 * **This list is a denylist guarding a wildcard, so it is structurally incomplete.** It can
 * only ever cover the credential headers someone thought of. A service that must not leak a
 * header it has not enumerated should not use a pattern at all — name its headers, which is
 * what FORWARDING_HEADERS exists to make easy.
 */
const HEADER_SECRET_SUBSTRINGS = [
  'auth', 'session', 'cookie', 'bearer', 'jwt', 'otp', 'csrf', 'nonce',
  'signature', 'sig', 'hmac', 'key', 'access', 'private', 'cred', 'subscription',
]

const normaliseKey = (k: string): string => k.normalize('NFKC').toLowerCase().replace(/[^a-z0-9]/g, '')

/** True when a name is on a secret list, exactly or by containing a secret substring. */
function looksSecret(key: string, exact: Set<string>, substrings: string[]): boolean {
  const n = normaliseKey(key)
  return n !== '' && (exact.has(n) || substrings.some((sub) => n.includes(sub)))
}

const DEFAULT_SECRET_KEYS = new Set(DEFAULT_REDACT_KEYS.map(normaliseKey))

/**
 * Whether a header name looks like it carries a credential. Only consulted for a header a
 * wildcard matched: see `redactHeaders`.
 */
export function isSecretHeaderName(name: string): boolean {
  return looksSecret(name, DEFAULT_SECRET_KEYS, [...SECRET_SUBSTRINGS, ...HEADER_SECRET_SUBSTRINGS])
}

const REDACTED = '[redacted]'
const CIRCULAR = '[circular]'
const UNREDACTABLE = '[unredactable]'

export function byteLength(s: string): number {
  return Buffer.byteLength(s, 'utf8')
}

/**
 * Keeps only allowlisted headers, lower-cased. Anything not matched is dropped.
 *
 * An entry ending in `*` is a prefix pattern, so `x-*` takes every `X-` header and `*` takes
 * all of them. A pattern is convenient and indiscriminate in equal measure — `x-*` sweeps up
 * `x-api-key`, `x-auth-token` and `x-amz-security-token` along with the forwarding chain — so
 * a header matched by a pattern is checked against `isSecretHeaderName` and its value replaced
 * by `[redacted]` if the name looks like a credential.
 *
 * A header named exactly is taken verbatim, secret-looking or not. The asymmetry is the point:
 * naming `authorization` is a decision someone made and can be held to, while matching `x-*`
 * is a net, and a net must not be able to catch a credential nobody thought about. It also
 * keeps the escape hatch open — a deliberate `['authorization']` still works.
 */
export function redactHeaders(
  headers: unknown,
  allowlist: string[] = DEFAULT_HEADER_ALLOWLIST,
): Record<string, string> {
  if (headers === null || typeof headers !== 'object') return {}
  try {
    const named = new Set<string>()
    const prefixes: string[] = []
    for (const raw of allowlist) {
      const entry = raw.trim().toLowerCase()
      if (entry === '') continue
      if (entry.endsWith('*')) prefixes.push(entry.slice(0, -1))
      else named.add(entry)
    }
    const out: Record<string, string> = {}
    for (const [name, value] of Object.entries(headers)) {
      const key = name.toLowerCase()
      const byName = named.has(key)
      if (!byName && !prefixes.some((p) => key.startsWith(p))) continue
      let text: string
      if (typeof value === 'string') text = value
      else if (typeof value === 'number') text = String(value)
      else if (Array.isArray(value)) text = value.map(String).join(', ')
      else continue
      // Only for a pattern match, and before any other handling: a redacted value must not
      // then be parsed as a URL or otherwise inspected.
      if (!byName && isSecretHeaderName(key)) {
        out[key] = REDACTED
        continue
      }
      if (key === 'referer') {
        const safe = scrubUrl(text)
        if (safe === undefined) continue
        text = safe
      }
      out[key] = text
    }
    return out
  } catch {
    return {}   // fail closed: capture nothing rather than throw into the request path
  }
}

/** Scheme, host and path only: query, fragment and userinfo can carry tokens. Undefined if unparseable. */
function scrubUrl(raw: string): string | undefined {
  try {
    const u = new URL(raw)
    return `${u.protocol}//${u.host}${u.pathname}`
  } catch {
    return undefined
  }
}

/**
 * The same treatment for a URL that arrives as a *value* rather than as the `referer` header:
 * an `?redirect_uri=https://app/cb?code=…` or a `https://user:pw@host/` is the one place a
 * credential hides where no key name betrays it, which is why `referer` has been scrubbed since
 * the beginning. Key-based redaction cannot see inside a string, so it has to happen here.
 *
 * Narrower than `scrubUrl` in two deliberate ways. Only `http(s)`, because `new URL` accepts
 * `mailto:a@b` and would rewrite it into nonsense. And only when there is actually something
 * to remove, so an ordinary link value survives byte-for-byte and an operator is not left
 * wondering whether the trailing path was trimmed too.
 */
export function scrubUrlValue(value: unknown): unknown {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return value
  try {
    const u = new URL(value)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return value
    if (u.search === '' && u.hash === '' && u.username === '' && u.password === '') return value
    return scrubUrl(value) ?? value
  } catch {
    return value // unparseable: not a URL carrying anything, and mangling it helps nobody
  }
}

/**
 * `scrubUrlValue` over a flat map, following one level of array for a repeated query key.
 * Flat on purpose: it is used for the query string and route parameters, which are flat.
 */
export function scrubUrlValues(map: Record<string, unknown>): Record<string, unknown> {
  const out: [string, unknown][] = []
  for (const [k, v] of Object.entries(map)) {
    out.push([k, Array.isArray(v) ? v.map(scrubUrlValue) : scrubUrlValue(v)])
  }
  return Object.fromEntries(out)
}

/** Parses a string that looks like a JSON object/array; `undefined` when it is not one. */
function parseJsonContainer(s: string): unknown {
  const t = s.trim()
  if (!t.startsWith('{') && !t.startsWith('[')) return undefined
  try {
    return JSON.parse(t)
  } catch {
    return undefined
  }
}

/**
 * Replaces the value of every secret-bearing key, at any depth, with `[redacted]`.
 * Keys are normalised (lower-cased, non-alphanumerics stripped), then matched exactly against
 * the default and custom lists, or by containing a secret substring such as `token`.
 * With `allowFields`, only those top-level fields survive (and are still redacted).
 */
export function redactBody(value: unknown, opts: RedactOptions = {}): unknown {
  try {
    return redactBodyUnsafe(value, opts)
  } catch {
    return UNREDACTABLE   // fail closed: never return the raw value, never throw
  }
}

function redactBodyUnsafe(value: unknown, opts: RedactOptions): unknown {
  // Custom keys extend the defaults; narrowing is what allowFields is for.
  const exact = new Set([...DEFAULT_REDACT_KEYS, ...(opts.redactKeys ?? [])].map(normaliseKey))
  // The body set only: a body key is not held to the wider header rules, where `auth` or
  // `session` anywhere in a name is enough. `meta.session.items` is data, not a credential.
  const isSecret = (key: string): boolean => looksSecret(key, exact, SECRET_SUBSTRINGS)
  const allow = opts.allowFields ? new Set(opts.allowFields) : undefined
  const ancestors = new Set<object>()

  const walk = (v: unknown, top: boolean): unknown => {
    if (typeof v === 'string') {
      const parsed = parseJsonContainer(v)
      return parsed === undefined ? v : walk(parsed, false)
    }
    if (v === null || typeof v !== 'object') return v
    if (ancestors.has(v)) return CIRCULAR
    ancestors.add(v)
    try {
      let node: object = v
      const toJSON = (v as { toJSON?: unknown }).toJSON
      if (typeof toJSON === 'function') {
        const json: unknown = toJSON.call(v)
        if (json === null || typeof json !== 'object') return json
        node = json
      }
      if (Array.isArray(node)) return node.map((item) => walk(item, top))
      const entries: [string, unknown][] = []
      for (const [k, child] of Object.entries(node)) {
        if (top && allow && !allow.has(k)) continue
        entries.push([k, isSecret(k) ? REDACTED : walk(child, false)])
      }
      return Object.fromEntries(entries)   // own-property semantics, so a "__proto__" key stays data
    } finally {
      ancestors.delete(v)
    }
  }

  if (typeof value === 'string') {
    const parsed = parseJsonContainer(value)
    if (parsed !== undefined) value = parsed
  }
  // Fail closed: in allowFields mode a bare primitive has no named field to keep.
  if (allow && (value === null || typeof value !== 'object')) return undefined
  return walk(value, true)
}

/** JSON.stringify that never throws: cycles, BigInt, functions, symbols and Errors all degrade. */
export function safeStringify(value: unknown): string {
  try {
    const stack: object[] = []
    const out = JSON.stringify(value, function (this: unknown, _key: string, v: unknown) {
      if (typeof v === 'bigint') return v.toString()
      if (typeof v === 'function' || typeof v === 'symbol') return undefined
      if (v === null || typeof v !== 'object') return v
      // `this` is the holder; unwind to it so only true ancestors count as cycles.
      while (stack.length > 0 && stack[stack.length - 1] !== this) stack.pop()
      if (stack.includes(v)) return CIRCULAR
      stack.push(v)
      if (v instanceof Error) return { name: v.name, message: v.message }
      return v
    })
    return out ?? 'null'
  } catch {
    return '"[unserialisable]"'
  }
}

/** Returns `value` when it serialises within `maxBytes`, else a small valid-JSON marker. */
export function truncateJson(value: unknown, maxBytes = 8192): unknown {
  if (value === undefined) return undefined
  const json = safeStringify(value)
  const bytes = byteLength(json)
  // Round-trip so the result is always plain-JSON serialisable (no cycles, BigInt, functions).
  return bytes <= maxBytes ? JSON.parse(json) : { _truncated: true, _bytes: bytes }
}
