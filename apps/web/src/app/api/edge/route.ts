import { activeOperator } from '../../../lib/auth'
import { createOverviewCache, ttlFor } from '../../../lib/edge-cache'
import { edgeOverview, type EdgeOverview } from '../../../lib/edge-queries'
import { minutesFor } from '../../../lib/tokens'

export const dynamic = 'force-dynamic'

/** One answer per range, kept from when it finished: 10 s up to an hour, longer for long
 *  ranges (`ttlFor`). Each answer is about twenty Loki queries; open tabs share one set. */
const cache = createOverviewCache<EdgeOverview>({ ttlMs: 10_000, timeoutMs: 45_000 })

export async function GET(req: Request) {
  if (!(await activeOperator())) return new Response('unauthorised', { status: 401 })
  const minutes = minutesFor(new URL(req.url).searchParams.get('range') ?? '1h')
  try {
    return Response.json(await cache.get(String(minutes), () => edgeOverview(minutes), ttlFor(minutes)))
  } catch (e) {
    return new Response('Could not build the edge overview: ' + (e as Error).message, { status: 502 })
  }
}
