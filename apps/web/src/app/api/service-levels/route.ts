import { activeOperator } from '../../../lib/auth'
import { knownServices, serviceLevelsAll } from '../../../lib/store'

export const dynamic = 'force-dynamic'

/** Every service the console knows, and the levels it sets for them. */
export async function GET() {
  if (!(await activeOperator())) return new Response('unauthorised', { status: 401 })
  const levels = serviceLevelsAll()
  const services = [...new Set([...knownServices(), ...Object.keys(levels)])].sort()
  return Response.json({ services, levels })
}
