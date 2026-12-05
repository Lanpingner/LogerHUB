/** Sample traffic for the hero stream.
 *
 *  Invented, and it has to look invented on inspection: real routes and real
 *  company names from somebody's deployment would be a privacy leak dressed up
 *  as a screenshot. These are plausible shapes — a payments API, a few
 *  tenants — with the distribution an operator would recognise: mostly 200s,
 *  a slow outlier, one 500 worth looking at.
 */
export interface Line {
  method: string
  route: string
  status: number
  ms: number
  service: string
  company: string
  kind?: 'request' | 'mcp' | 'ws'
}

export const LINES: Line[] = [
  { method: 'GET', route: '/v1/invoices/:id', status: 200, ms: 31, service: 'billing-api', company: 'northwind' },
  { method: 'POST', route: '/v1/charges', status: 201, ms: 184, service: 'billing-api', company: 'acme' },
  { method: 'GET', route: '/v1/customers', status: 200, ms: 22, service: 'billing-api', company: 'northwind' },
  { method: 'PATCH', route: '/v1/subscriptions/:id', status: 200, ms: 96, service: 'billing-api', company: 'globex' },
  { method: 'POST', route: '/v1/charges', status: 402, ms: 71, service: 'billing-api', company: 'acme' },
  { method: 'GET', route: '/v1/usage', status: 200, ms: 1480, service: 'reporting', company: 'globex' },
  { method: 'DELETE', route: '/v1/webhooks/:id', status: 204, ms: 18, service: 'billing-api', company: 'acme' },
  { method: 'GET', route: '/v1/invoices', status: 200, ms: 44, service: 'billing-api', company: 'initech' },
  { method: 'POST', route: '/v1/charges/:id/refund', status: 500, ms: 612, service: 'billing-api', company: 'initech' },
  { method: 'GET', route: '/v1/customers/:id', status: 404, ms: 12, service: 'billing-api', company: 'globex' },
  { method: 'PUT', route: '/v1/customers/:id', status: 200, ms: 58, service: 'billing-api', company: 'northwind' },
  { method: 'POST', route: '/v1/tokens', status: 201, ms: 140, service: 'auth-edge', company: 'acme' },
  { method: 'GET', route: '/v1/plans', status: 200, ms: 9, service: 'billing-api', company: 'initech' },
  { method: 'POST', route: '/v1/exports', status: 202, ms: 265, service: 'reporting', company: 'northwind' },
]

/** A clock that does not move, so the markup is identical on every build.
 *  Date.now() in a static export bakes in build time and then disagrees with
 *  itself after hydration. */
export function clockFor(index: number): string {
  const base = 9 * 3600 + 51 * 60 + 2
  const t = base + index * 3
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(Math.floor(t / 3600))}:${pad(Math.floor((t % 3600) / 60))}:${pad(t % 60)}`
}
