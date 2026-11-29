import {
  DEFAULT_HEADER_ALLOWLIST,
  DEFAULT_REDACT_KEYS,
  FORWARDING_HEADERS,
  byteLength,
  isSecretHeaderName,
  scrubUrlValue,
  redactBody,
  redactHeaders,
  safeStringify,
  truncateJson,
} from '../src/redact'

test('captures only allowlisted headers, whatever case they arrive in', () => {
  const out = redactHeaders({
    Host: 'api.example.com', 'Content-Type': 'application/json',
    Authorization: 'Bearer secret', Cookie: 'sid=abc', 'X-Api-Key': 'k',
  })
  expect(out).toEqual({ host: 'api.example.com', 'content-type': 'application/json' })
})

test('allowlist entries given in mixed case still match', () => {
  expect(redactHeaders({ 'X-Trace': 'a', Cookie: 'c' }, ['X-TRACE'])).toEqual({ 'x-trace': 'a' })
})

test('non-object header input yields no headers', () => {
  expect(redactHeaders(undefined)).toEqual({})
  expect(redactHeaders('Authorization: x')).toEqual({})
})

test('default lists match the spec exactly', () => {
  expect(DEFAULT_HEADER_ALLOWLIST).toEqual([
    'host', 'user-agent', 'content-type', 'content-length', 'accept', 'referer', 'x-request-id',
  ])
  expect(DEFAULT_REDACT_KEYS).toEqual([
    'password', 'pass', 'token', 'secret', 'apikey', 'api_key', 'authorization',
    'credential', 'card', 'cardnumber', 'cvv', 'ssn', 'otp', 'refresh_token',
    'passwd', 'pwd', 'jwt', 'bearer', 'cookie', 'sessionid',
  ])
})

test('a URL value is cut back to scheme, host and path when it carries anything else', () => {
  // The case this exists for: an OAuth redirect, where the token is in a value nobody named.
  expect(scrubUrlValue('https://app.example.com/cb?code=abc&state=xyz')).toBe('https://app.example.com/cb')
  expect(scrubUrlValue('https://user:pw@host.example.com/path')).toBe('https://host.example.com/path')
  expect(scrubUrlValue('http://h/p#access_token=abc')).toBe('http://h/p')
})

test('a URL value with nothing to remove survives byte-for-byte', () => {
  // Not merely an optimisation: an operator must be able to trust that an untrimmed URL is
  // the whole URL, or every one of them becomes ambiguous.
  for (const url of ['https://example.com/docs/page', 'http://h/', 'https://example.com']) {
    expect(scrubUrlValue(url)).toBe(url)
  }
})

test('a non-URL, a non-http scheme and an unparseable string are left alone', () => {
  // new URL() accepts mailto: and would rewrite it into nonsense.
  for (const v of ['mailto:a@b.com', 'not a url', '/relative/path?a=1', 'ftp://h/f?x=1', '', 'https://']) {
    expect(scrubUrlValue(v)).toBe(v)
  }
  expect(scrubUrlValue(42)).toBe(42)
  expect(scrubUrlValue(undefined)).toBeUndefined()
})

test("a trailing * is a prefix pattern, and '*' takes every header", () => {
  const headers = { 'X-Forwarded-For': '1.2.3.4', 'CF-Ray': 'abc', Host: 'h', Accept: 'json' }
  expect(redactHeaders(headers, ['x-*'])).toEqual({ 'x-forwarded-for': '1.2.3.4' })
  expect(redactHeaders(headers, ['x-*', 'cf-*'])).toEqual({ 'x-forwarded-for': '1.2.3.4', 'cf-ray': 'abc' })
  expect(Object.keys(redactHeaders(headers, ['*'])).sort()).toEqual(['accept', 'cf-ray', 'host', 'x-forwarded-for'])
})

test('a pattern cannot sweep up a credential: a secret-looking name is redacted, not captured', () => {
  const swept = redactHeaders(
    {
      'X-Forwarded-For': '1.2.3.4',
      'X-Api-Key': 'k',
      'X-Auth-Token': 't',
      'X-Csrf-Token': 'c',
      'X-Amz-Security-Token': 'a',
      'X-Session-Id': 's',
      'X-Hub-Signature-256': 'h',
      Authorization: 'Bearer b',
      Cookie: 'sid=abc',
    },
    ['x-*'], // one pattern, nothing named: authorization and cookie are not in reach
  )
  expect(swept['x-forwarded-for']).toBe('1.2.3.4')
  for (const key of ['x-api-key', 'x-auth-token', 'x-csrf-token', 'x-amz-security-token', 'x-session-id', 'x-hub-signature-256']) {
    expect(swept[key]).toBe('[redacted]')
  }
  // Not matched by `x-*` at all, so not present rather than redacted.
  expect('authorization' in swept).toBe(false)
  expect('cookie' in swept).toBe(false)
})

test('real-world credential headers are all caught by a pattern sweep', () => {
  // An auditable list rather than a claim. Every name here is a credential some vendor
  // actually ships; four of them (x-functions-key, x-subscription-key, x-shopify-hmac-sha256,
  // x-sig) were missed by the first version of this denylist and are why `key`, `sig`, `hmac`
  // and `subscription` are on it. Add to this list before adding to the denylist.
  const credentials = [
    'x-api-key', 'x-apikey', 'x-auth-token', 'x-authorization', 'x-csrf-token', 'x-xsrf-token',
    'x-session-id', 'x-sessiontoken', 'x-amz-security-token', 'x-amz-credential',
    'x-goog-api-key', 'x-functions-key', 'x-subscription-key', 'x-ms-client-secret',
    'x-shopify-hmac-sha256', 'x-hub-signature', 'x-hub-signature-256', 'x-signature', 'x-sig',
    'x-access-key', 'x-access-token', 'x-private-token', 'x-gitlab-token', 'x-vault-token',
    'x-plex-token', 'x-auth-email', 'x-refresh-token', 'x-jwt-assertion', 'x-nonce',
    'x-client-secret', 'x-credentials', 'x-password', 'x-otp',
  ]
  const headers = Object.fromEntries(credentials.map((h) => [h, 'LEAKED']))
  const out = redactHeaders(headers, ['x-*'])
  const leaked = Object.entries(out).filter(([, v]) => v !== '[redacted]')
  expect(leaked).toEqual([])
  // Still present as keys, so an operator sees the header was sent and that we withheld it.
  expect(Object.keys(out).sort()).toEqual([...credentials].sort())
})

test('the denylist is a denylist: a credential header nobody enumerated still gets through', () => {
  // Documented, not wished away. This is the reason a service that cannot afford a leak names
  // its headers instead of matching them, and the reason the test above is a list to extend.
  expect(redactHeaders({ 'X-Acme-Doorcode': 'hunter2' }, ['x-*'])).toEqual({ 'x-acme-doorcode': 'hunter2' })
  expect(redactHeaders({ 'X-Acme-Doorcode': 'hunter2' }, [...DEFAULT_HEADER_ALLOWLIST])).toEqual({})
})

test('a header named exactly is taken verbatim, even when it looks like a credential', () => {
  // The escape hatch: naming a header is a decision, and the library does not overrule it.
  expect(redactHeaders({ Authorization: 'Bearer b' }, ['authorization'])).toEqual({ authorization: 'Bearer b' })
  expect(redactHeaders({ 'X-Api-Key': 'k' }, ['x-api-key'])).toEqual({ 'x-api-key': 'k' })
  // Naming it and matching it: the name wins, because it is the more specific statement.
  expect(redactHeaders({ 'X-Api-Key': 'k' }, ['x-*', 'x-api-key'])).toEqual({ 'x-api-key': 'k' })
})

test('a redacted pattern match is never also parsed as a URL', () => {
  // referer is not secret-looking, but a hypothetical secret-looking URL header must not be
  // handed to scrubUrl at all: redaction comes first and the value is gone by then.
  expect(redactHeaders({ 'X-Auth-Referer': 'not a url' }, ['x-*'])).toEqual({ 'x-auth-referer': '[redacted]' })
})

test('the forwarding preset is all non-secret names, so none of it self-redacts', () => {
  // If a name on this list were secret-looking, extending the allowlist with the preset would
  // silently produce a column of [redacted] — the preset would look broken rather than wrong.
  expect(FORWARDING_HEADERS.filter(isSecretHeaderName)).toEqual([])
  const headers = Object.fromEntries(FORWARDING_HEADERS.map((h) => [h, 'v']))
  const out = redactHeaders(headers, [...DEFAULT_HEADER_ALLOWLIST, ...FORWARDING_HEADERS])
  expect(Object.keys(out).sort()).toEqual([...FORWARDING_HEADERS].sort())
})

test('an empty or whitespace allowlist entry matches nothing, rather than everything', () => {
  expect(redactHeaders({ Host: 'h' }, ['', '  '])).toEqual({})
})

test('redacts secret-bearing keys at any depth, case-insensitively', () => {
  expect(redactBody({ user: { Password: 'hunter2', name: 'ro' }, api_key: 'k' }))
    .toEqual({ user: { Password: '[redacted]', name: 'ro' }, api_key: '[redacted]' })
})

test('walks arrays of objects', () => {
  expect(redactBody({ items: [{ token: 't1' }, { token: 't2' }] }))
    .toEqual({ items: [{ token: '[redacted]' }, { token: '[redacted]' }] })
})

test('walks arrays nested in arrays and a top-level array body', () => {
  expect(redactBody([[{ secret: 's' }], { a: [[{ OTP: '1' }]] }]))
    .toEqual([[{ secret: '[redacted]' }], { a: [[{ OTP: '[redacted]' }]] }])
})

test('a secret key whose value is an object or array is redacted whole', () => {
  expect(redactBody({ credential: { user: 'u', pw: 'p' }, token: ['a', 'b'] }))
    .toEqual({ credential: '[redacted]', token: '[redacted]' })
})

test('redacts falsy and null secret values too', () => {
  expect(redactBody({ password: '', pass: null, cvv: 0 }))
    .toEqual({ password: '[redacted]', pass: '[redacted]', cvv: '[redacted]' })
})

test('custom redactKeys extend the defaults: both the custom key and a default are redacted', () => {
  expect(redactBody({ internal_ref: 'r', password: 'p', name: 'n' }, { redactKeys: ['internal_ref'] }))
    .toEqual({ internal_ref: '[redacted]', password: '[redacted]', name: 'n' })
})

test('custom redactKeys match case- and punctuation-insensitively', () => {
  expect(redactBody({ Foo: 1, 'F-O_o': 2 }, { redactKeys: ['FOO'] }))
    .toEqual({ Foo: '[redacted]', 'F-O_o': '[redacted]' })
})

test.each([
  'access_token', 'accessToken', 'Access-Token', 'ACCESS TOKEN', 'client_secret', 'id_token',
  'refreshToken', 'x-api-key', 'X-API-KEY', 'userPassword', 'private_key', 'privateKey',
  'db_credentials', 'Pass', 'card_number',
])('key %s is redacted after normalisation', (key) => {
  expect(redactBody({ [key]: 'v' })).toEqual({ [key]: '[redacted]' })
})

test.each(['monkey', 'keyboard', 'public_key_id', 'passenger', 'cardinal'])(
  'key %s is not redacted (no bare "key" substring match)', (key) => {
    expect(redactBody({ [key]: 'v' })).toEqual({ [key]: 'v' })
  })

test('tokenizer_version is over-redacted because it contains "token" (accepted cost)', () => {
  expect(redactBody({ tokenizer_version: '2' })).toEqual({ tokenizer_version: '[redacted]' })
})

test('class instances and toJSON values are walked, not skipped', () => {
  class Creds { constructor(public password: string, public user: string) {} }
  expect(redactBody({ c: new Creds('p', 'u') })).toEqual({ c: { password: '[redacted]', user: 'u' } })
  expect(redactBody({ wrapped: { toJSON: () => ({ token: 't', ok: 1 }) } }))
    .toEqual({ wrapped: { token: '[redacted]', ok: 1 } })
})

test('primitives pass through and circular bodies do not overflow the stack', () => {
  expect(redactBody('plain')).toBe('plain')
  expect(redactBody(null)).toBeNull()
  const c: any = { password: 'p', name: 'a' }; c.self = c
  const out = redactBody(c) as any
  expect(out.password).toBe('[redacted]')
  expect(out.self).toBe('[circular]')
})

test('a __proto__ key is kept as data and does not pollute the result', () => {
  const body = JSON.parse('{"__proto__": {"token": "t"}, "a": 1}')
  const out = redactBody(body) as any
  expect(Object.getPrototypeOf(out)).toBe(Object.prototype)
  expect(Object.keys(out)).toEqual(['__proto__', 'a'])
})

test('allowFields mode captures nothing but the named fields', () => {
  expect(redactBody({ orderId: 'o1', status: 'paid', notes: 'private' },
                    { allowFields: ['orderId', 'status'] }))
    .toEqual({ orderId: 'o1', status: 'paid' })
})

test('allowFields still redacts secrets inside an allowed field', () => {
  expect(redactBody({ user: { name: 'a', password: 'p' }, other: 1 }, { allowFields: ['user'] }))
    .toEqual({ user: { name: 'a', password: '[redacted]' } })
})

test('allowFields never lets a secret key through, even if named', () => {
  expect(redactBody({ token: 't', id: 1 }, { allowFields: ['token', 'id'] }))
    .toEqual({ token: '[redacted]', id: 1 })
})

test('allowFields applies per element of an array body and drops bare primitives', () => {
  expect(redactBody([{ id: 1, notes: 'x' }], { allowFields: ['id'] })).toEqual([{ id: 1 }])
  expect(redactBody('raw secret text', { allowFields: ['id'] })).toBeUndefined()
})

// Review Focus: unserialisable values must not throw into application code
test('survives circular references, BigInt, functions and Errors', () => {
  const circular: any = { name: 'a' }; circular.self = circular
  expect(() => safeStringify(circular)).not.toThrow()
  expect(safeStringify(circular)).toContain('[circular]')
  expect(() => safeStringify({ n: 10n, fn: () => {}, err: new Error('boom') })).not.toThrow()
  expect(safeStringify({ err: new Error('boom') })).toContain('boom')
})

test('safeStringify renders BigInt as decimal, drops functions and symbols, keeps shared refs', () => {
  const shared = { v: 1 }
  expect(JSON.parse(safeStringify({ n: 10n, fn: () => {}, s: Symbol('x'), a: shared, b: shared })))
    .toEqual({ n: '10', a: { v: 1 }, b: { v: 1 } })
})

test('safeStringify never throws, even when a getter or toJSON throws or the top level is a function', () => {
  const bad = { get x(): number { throw new Error('nope') } }
  expect(() => safeStringify(bad)).not.toThrow()
  expect(() => JSON.parse(safeStringify(bad))).not.toThrow()
  expect(() => JSON.parse(safeStringify(() => {}))).not.toThrow()
  expect(() => JSON.parse(safeStringify(undefined))).not.toThrow()
})

// Review Focus: caps must be byte-based, not character-based
test('counts bytes, not characters, when deciding to truncate', () => {
  expect(byteLength('日本語')).toBe(9)
  const big = { note: '🎉'.repeat(3000) }            // 4 bytes each => ~12KB
  expect(truncateJson(big, 8192)).toEqual({ _truncated: true, _bytes: expect.any(Number) })
  expect((truncateJson(big, 8192) as any)._bytes).toBeGreaterThan(8192)
})

test('passes small bodies through untouched and keeps output valid JSON', () => {
  const small = { a: 1 }
  expect(truncateJson(small, 8192)).toEqual(small)
  expect(() => JSON.parse(safeStringify(truncateJson({ x: 'y'.repeat(99999) }, 8192)))).not.toThrow()
})

test('truncateJson defaults to 8192 bytes and is exact at the boundary', () => {
  const fits = 'a'.repeat(8190)                       // 8190 + 2 quotes = 8192
  expect(truncateJson(fits)).toBe(fits)
  expect(truncateJson(fits + 'a')).toEqual({ _truncated: true, _bytes: 8193 })
})

// Review finding 1: never throw into application code
const throwingGetter = () => ({ get boom(): string { throw new Error('getter') } })
const throwingToJSON = () => ({ toJSON() { throw new Error('toJSON') } })

test.each([['getter', throwingGetter], ['toJSON', throwingToJSON]] as const)(
  'redactBody fails closed on a throwing %s', (_n, make) => {
    expect(() => redactBody(make())).not.toThrow()
    expect(redactBody({ nested: make() })).toBe('[unredactable]')
    expect(redactBody(make(), { allowFields: ['a'] })).toBe('[unredactable]')
  })

test('redactBody fails closed on a Proxy that throws and on absurd nesting', () => {
  const proxy = new Proxy({}, { ownKeys() { throw new Error('proxy') } })
  expect(redactBody(proxy)).toBe('[unredactable]')
  let deep: any = { password: 'p' }
  for (let i = 0; i < 200000; i++) deep = { d: deep }
  expect(() => redactBody(deep)).not.toThrow()
  expect(redactBody(deep)).toBe('[unredactable]')
})

test.each([['getter', throwingGetter], ['toJSON', throwingToJSON]] as const)(
  'redactHeaders does not throw on a throwing %s and leaks nothing', (_n, make) => {
    expect(() => redactHeaders(make())).not.toThrow()
    const proxy = new Proxy({}, { ownKeys() { throw new Error('proxy') } })
    expect(redactHeaders(proxy)).toEqual({})
    const hostile = { host: 'h', get 'user-agent'(): string { throw new Error('x') } }
    expect(redactHeaders(hostile)).toEqual({})
  })

// Review finding 2: JSON-in-a-string bodies
test('a top-level JSON string body is parsed and redacted, returning an object', () => {
  expect(redactBody('{"password":"x","a":1}')).toEqual({ password: '[redacted]', a: 1 })
  expect(redactBody('  [{"token":"t"}]  ')).toEqual([{ token: '[redacted]' }])
})

test('JSON strings nested as an object value or array element are redacted too', () => {
  expect(redactBody({ payload: '{"password":"x"}', list: ['{"token":"t"}'] }))
    .toEqual({ payload: { password: '[redacted]' }, list: [{ token: '[redacted]' }] })
})

test('a JSON string body still honours allowFields', () => {
  expect(redactBody('{"id":1,"notes":"n"}', { allowFields: ['id'] })).toEqual({ id: 1 })
})

test('non-JSON and malformed-JSON strings pass through unchanged', () => {
  expect(redactBody('plain text password=x')).toBe('plain text password=x')
  expect(redactBody('{"password": "x"')).toBe('{"password": "x"')
  expect(redactBody({ s: '[not json' })).toEqual({ s: '[not json' })
})

// Review finding 3: referer scrubbing
test('referer keeps scheme, host and path but drops query, fragment and userinfo', () => {
  expect(redactHeaders({ Referer: 'https://u:pw@app.example.com/cb/path?token=abc#frag' }))
    .toEqual({ referer: 'https://app.example.com/cb/path' })
  expect(redactHeaders({ referer: 'https://app.example.com:8443/' }))
    .toEqual({ referer: 'https://app.example.com:8443/' })
})

test('an unparseable referer is dropped entirely', () => {
  expect(redactHeaders({ referer: '/relative?token=abc', host: 'h' })).toEqual({ host: 'h' })
  expect(redactHeaders({ referer: 'not a url' })).toEqual({})
})

// Review finding 4: truncateJson always returns something serialisable
test('truncateJson output survives plain JSON.stringify for cyclic and BigInt input', () => {
  const v: any = { n: 10n, fn: () => {}, name: 'a' }; v.self = v
  const out = truncateJson(v)
  expect(() => JSON.stringify(out)).not.toThrow()
  expect(out).toEqual({ n: '10', name: 'a', self: '[circular]' })
})

// Review finding 5: NFKC
test('fullwidth keys are normalised and redacted', () => {
  expect(redactBody({ 'ｐａｓｓｗｏｒｄ': 'p', 'ＡＰＩ＿ＫＥＹ': 'k' }))
    .toEqual({ 'ｐａｓｓｗｏｒｄ': '[redacted]', 'ＡＰＩ＿ＫＥＹ': '[redacted]' })
})

test('known limit: a Cyrillic-homoglyph key is NOT redacted, and an all-symbol key never matches', () => {
  expect(redactBody({ 'p\u0430ssword': 'p' })).toEqual({ 'p\u0430ssword': 'p' })
  expect(redactBody({ '日本語': 'v', '---': 'v' }, { redactKeys: [''] })).toEqual({ '日本語': 'v', '---': 'v' })
})

// Review finding 6: extra default keys
test.each(['passwd', 'pwd', 'jwt', 'bearer', 'cookie', 'sessionid', 'session_id', 'Session-ID'])(
  'default key %s is redacted', (key) => {
    expect(redactBody({ [key]: 'v' })).toEqual({ [key]: '[redacted]' })
  })

test('session_count is not redacted (no bare "session" substring)', () => {
  expect(redactBody({ session_count: 3 })).toEqual({ session_count: 3 })
})
