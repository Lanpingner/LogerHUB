import { redactBody, scrubUrlValues, truncateJson } from './redact'

/** An empty object says nothing and reads as "an empty query was sent". */
function nonEmpty(v: unknown): unknown {
  if (v !== null && typeof v === 'object') return Object.keys(v).length > 0 ? v : undefined
  return v
}

/**
 * A url's query string as redacted, size-bounded data.
 *
 * Takes the raw url rather than a request, so the HTTP middleware and the WebSocket
 * instrumentation share one implementation: the two differ only in which url they have,
 * and a second copy of this would have drifted the first time one of them gained a
 * redaction pass the other did not.
 *
 * Parsed with URLSearchParams rather than read off a framework's parsed query, so the
 * shape is the same whatever query parser is configured and it works with no framework at
 * all. A repeated key becomes an array, the only lossless rendering of `?tag=a&tag=b`.
 *
 * Two redaction passes, because they catch different things. `redactBody` finds the
 * values whose *key* names them — `?api_key=…`. `scrubUrlValues` finds the ones hidden
 * inside a url *value*, where no key gives them away: `?redirect_uri=https://app/cb?code=…`
 * has nothing secret-looking about `redirect_uri`, and key-based redaction cannot see
 * inside a string. Neither pass subsumes the other.
 */
export function queryFrom(rawUrl: string | undefined, maxBytes: number): unknown {
  if (typeof rawUrl !== 'string') return undefined
  const mark = rawUrl.indexOf('?')
  if (mark < 0) return undefined
  try {
    const search = new URLSearchParams(rawUrl.slice(mark + 1))
    const entries: [string, unknown][] = []
    for (const key of new Set(search.keys())) {
      const all = search.getAll(key)
      entries.push([key, all.length > 1 ? all : all[0]])
    }
    // fromEntries, never `out[key] = v`: a literal `?__proto__=x` would otherwise assign
    // the prototype instead of a key.
    return nonEmpty(truncateJson(redactBody(scrubUrlValues(Object.fromEntries(entries))), maxBytes))
  } catch {
    return undefined
  }
}
