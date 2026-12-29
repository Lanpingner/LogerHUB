import { activeOperator } from '../../../lib/auth'
import { edgeOverview, type EdgeOverview } from '../../../lib/edge-queries'
import { minutesFor } from '../../../lib/tokens'

export const dynamic = 'force-dynamic'

/** One answer per range for 10 s. The page polls every 10 s and runs about twenty Loki
 *  queries per answer; several open tabs should cost one set, not one each. */
const CACHE_MS = 10_000
const cache = new Map<string, { at: number; value: Promise<EdgeOverview> }>()

export async function GET(req: Request) {
  if (!(await activeOperator())) return new Response('unauthorised', { status: 401 })
  const range = new URL(req.url).searchParams.get('range') ?? '1h'
  const minutes = minutesFor(range)
  const key = String(minutes)
  const hit = cache.get(key)
  const now = Date.now()
  if (!hit || now - hit.at > CACHE_MS) {
    const value = edgeOverview(minutes)
    cache.set(key, { at: now, value })
    // A failure is not cached: the next poll tries again.
    value.catch(() => cache.delete(key))
  }
  try {
    return Response.json(await cache.get(key)!.value)
  } catch (e) {
    return new Response('Could not build the edge overview: ' + (e as Error).message, { status: 502 })
  }
}
