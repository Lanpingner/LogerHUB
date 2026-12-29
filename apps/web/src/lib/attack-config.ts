/**
 * Thresholds for the Edge page's attack detection, from the web service's environment.
 * The defaults are the design's; an operator with a busy API or a quiet blog moves them.
 */

export interface AttackConfig {
  /** Requests a minute from one address (or one network) before it can be a flood. */
  floodPerMin: number
  /** ...and how many times its own average over the previous hour it must also be. */
  floodFactor: number
  /** Distinct addresses a network needs before its total counts as a network flood. */
  networkMinAddresses: number
  /** `404`s in 5 minutes from one address before it is scanning. */
  scan404: number
  /** `401`/`403`s on one path in 5 minutes before it is password guessing. */
  guessAuth: number
  /** `429`s (or nginx's own `503`s) in 5 minutes before an address counts as throttled. */
  throttled: number
  /** Requests in 5 minutes to each of two proxies before an address is across the fleet. */
  fleetMin: number
  /** fail2ban `Found` lines for one address in one jail in 15 minutes. */
  attempts: number
  /** Minutes without the signal before an attack counts as stopped. */
  quietMin: number
  probePaths: string[]
  /** CIDRs (or bare addresses) never treated as attackers: your monitors, your office. */
  ignore: string[]
}

const PROBE_PATHS = [
  '/.env', '/.git/', '/wp-login.php', '/wp-admin', '/xmlrpc.php', '/phpmyadmin', '/pma', '/cgi-bin/',
  '/vendor/phpunit', '/.aws/', '/server-status', '/actuator', '/boaform',
]

type Env = Record<string, string | undefined>

function num(env: Env, name: string, fallback: number): number {
  const raw = env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) throw new Error(name + ' must be a positive number (got ' + JSON.stringify(raw) + ')')
  return n
}

function list(env: Env, name: string, fallback: string[]): string[] {
  const raw = env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  return raw.split(',').map((s) => s.trim()).filter(Boolean)
}

export function attackConfig(env: Env = process.env): AttackConfig {
  return {
    floodPerMin: num(env, 'EDGE_FLOOD_PER_MIN', 300),
    floodFactor: num(env, 'EDGE_FLOOD_FACTOR', 10),
    networkMinAddresses: num(env, 'EDGE_NETWORK_MIN_ADDRESSES', 10),
    scan404: num(env, 'EDGE_SCAN_404', 50),
    guessAuth: num(env, 'EDGE_GUESS_AUTH', 20),
    throttled: num(env, 'EDGE_THROTTLED', 50),
    fleetMin: num(env, 'EDGE_FLEET_MIN', 100),
    attempts: num(env, 'EDGE_ATTEMPTS', 5),
    quietMin: num(env, 'EDGE_QUIET_MIN', 5),
    probePaths: list(env, 'EDGE_PROBE_PATHS', PROBE_PATHS),
    ignore: list(env, 'EDGE_IGNORE_CIDRS', []),
  }
}
