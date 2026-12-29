/**
 * The Edge route's cache: one load per key at a time, kept for `ttlMs` from when it
 * finished. A load in flight is shared however long it takes, so a slow Loki never gets a
 * second copy of the same twenty queries; a load that runs past `timeoutMs` fails and is
 * dropped, so a hung one cannot pin the entry.
 */
export function createOverviewCache<T>(opts: { ttlMs: number; timeoutMs: number; now?: () => number }) {
  const now = opts.now ?? Date.now
  const entries = new Map<string, { value: Promise<T>; settledAt?: number }>()
  return {
    get(key: string, load: () => Promise<T>): Promise<T> {
      const hit = entries.get(key)
      if (hit && (hit.settledAt === undefined || now() - hit.settledAt <= opts.ttlMs)) return hit.value
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('edge overview timed out after ' + opts.timeoutMs + ' ms')), opts.timeoutMs)
      })
      const value = Promise.race([load(), timeout]).finally(() => clearTimeout(timer))
      const entry: { value: Promise<T>; settledAt?: number } = { value }
      entries.set(key, entry)
      value.then(
        () => { entry.settledAt = now() },
        () => { if (entries.get(key) === entry) entries.delete(key) },
      )
      return value
    },
  }
}
