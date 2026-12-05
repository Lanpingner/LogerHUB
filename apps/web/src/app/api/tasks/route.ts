import { activeOperator } from '../../../lib/auth'
import { tasks } from '../../../lib/server-queries'
import { minutesFor } from '../../../lib/tokens'

export const dynamic = 'force-dynamic'

export async function GET(req: Request) {
  if (!(await activeOperator())) return new Response('unauthorised', { status: 401 })
  const params = new URL(req.url).searchParams
  const minutes = minutesFor(params.get('range') ?? '1h')
  const limit = Math.min(20_000, Math.max(100, Number(params.get('limit')) || 5000))
  return Response.json(await tasks(minutes, limit), { headers: { 'cache-control': 'no-store' } })
}
