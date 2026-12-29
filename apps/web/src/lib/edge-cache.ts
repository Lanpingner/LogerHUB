/**
 * The Edge route's cache: one load per key at a time, kept for `ttlMs` from when it
 * finished. A load in flight is shared however long it takes, so a slow Loki never gets a
 * second copy of the same twenty queries; a load that runs past `timeoutMs` fails and is
 * dropped, so a hung one cannot pin the entry.
 */
export function createOverviewCache<T>(opts: { ttlMs: number; timeoutMs: number; now?: () => number }) {
  const now = opts.now ?? Date.now
  const entries = new Map<string, { value: Promise<T>; settledAt?: number; ttlMs: number }>()
  return {
    get(key: string, load: () => Promise<T>, ttlMs = opts.ttlMs): Promise<T> {
      const hit = entries.get(key)
      if (hit && (hit.settledAt === undefined || now() - hit.settledAt <= hit.ttlMs)) return hit.value
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('edge overview timed out after ' + opts.timeoutMs + ' ms')), opts.timeoutMs)
      })
      const value = Promise.race([load(), timeout]).finally(() => clearTimeout(timer))
      const entry: { value: Promise<T>; settledAt?: number; ttlMs: number } = { value, ttlMs }
      entries.set(key, entry)
      value.then(
        () => { entry.settledAt = now() },
        () => { if (entries.get(key) === entry) entries.delete(key) },
      )
      return value
    },
  }
}

/** How long one answer is kept, by the page's range. A short range is live; a 30-day one
 *  is twenty queries over 30 days of every service's lines, which must not rerun every
 *  10 s for each open tab. */
export function ttlFor(minutes: number): number {
  if (minutes <= 60) return 10_000
  if (minutes <= 1440) return 60_000
  return 300_000
}
