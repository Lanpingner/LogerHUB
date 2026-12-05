import type { Level } from '@logguber/shared'

/**
 * Each level as a syslog severity, which is the one standard for a numeric verbosity
 * knob: 0 emerg … 7 debug, and a *higher* number means more output.
 *
 * `info` sits at 6 rather than 5 because syslog's 5 is `notice`, which it ranks as more
 * severe than `info`. So `6` is "info and higher" and `5` quietly excludes info —
 * faithful to the standard, and the one value on the scale that surprises people.
 *
 * Identical to the Python client's table, and held that way: its
 * `tests/test_ts_agreement.py` reads this file and fails when they drift. Two clients
 * whose `DEBUG=6` means different things would be worse than neither having the knob.
 */
export const SYSLOG_SEVERITY: Record<Level, number> = {
  fatal: 2,
  error: 3,
  warn: 4,
  info: 6,
  debug: 7,
}

/** Everything. The threshold when a console is switched on without a level. */
export const MOST_VERBOSE = 7

/** Words meaning "as much as possible" and "nothing". `DEBUG=true` is at least as common
 *  as `DEBUG=6`, and reading it as a number would silence the console. */
const TRUTHY = new Set(['true', 'yes', 'on', 'all'])
const FALSEY = new Set(['false', 'no', 'off', 'none', 'silent'])

/** Checked in order. The namespaced one wins, so an application already using `DEBUG` for
 *  its own purposes can set this without arguing with it. */
export const CONSOLE_ENV_VARS = ['LOGERHUB_CONSOLE_LEVEL', 'DEBUG'] as const

/**
 * The threshold for what is *sent*, which is a heavier setting than the console's: a line
 * below it never reaches the gateway. Only a namespaced name, and deliberately not
 * `DEBUG` — a variable half the ecosystem sets for its own reasons must not decide what
 * this process keeps.
 */
export const SEND_ENV_VAR = 'LOGERHUB_LEVEL'

/**
 * `DEBUG` is not ours. A value like `True` or `1` is addressed to whichever framework owns
 * it, and reading it as a verbosity would mean an app that merely *has* `DEBUG=true` in
 * its environment starts echoing every line — with its dims and meta — to the terminal.
 *
 * So from the bare `DEBUG` only an unambiguous level is accepted: a name, or a number
 * from 2 to 7. The cost is that `DEBUG=0` and `DEBUG=1` no longer reach a fatal-only
 * console; nobody wants one, and `LOGERHUB_CONSOLE_LEVEL=fatal` still says it.
 */
const AMBIGUOUS_IN_DEBUG = new Set(['0', '1', ...TRUTHY, ...FALSEY])

/**
 * A syslog threshold from a name, a number or a boolean word. `undefined` means "say
 * nothing" — an explicit off, or a value that makes no sense. A typo should leave the
 * console alone rather than silently pick a verbosity nobody chose.
 */
export function parseLevel(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'boolean') return value ? MOST_VERBOSE : undefined
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return undefined
    return Math.max(0, Math.min(MOST_VERBOSE, Math.floor(value)))
  }
  if (typeof value !== 'string') return undefined
  const text = value.trim().toLowerCase()
  if (text === '') return undefined
  if (TRUTHY.has(text)) return MOST_VERBOSE
  if (FALSEY.has(text)) return undefined
  if (text in SYSLOG_SEVERITY) return SYSLOG_SEVERITY[text as Level]
  // The spellings a Node application reaches for.
  if (text === 'warning') return SYSLOG_SEVERITY.warn
  if (text === 'critical') return SYSLOG_SEVERITY.fatal
  const n = Number(text)
  return Number.isFinite(n) ? Math.max(0, Math.min(MOST_VERBOSE, Math.floor(n))) : undefined
}

/** Whether this variable's value was set for us. Always true for the namespaced name. */
export function addressesUs(name: string, value: string): boolean {
  if (name !== 'DEBUG') return true
  return !AMBIGUOUS_IN_DEBUG.has(value.trim().toLowerCase())
}

export interface EnvLevel {
  /** Whether a variable spoke to us at all. Separate from the threshold so that
   *  `LOGERHUB_CONSOLE_LEVEL=off` can mean "no console" rather than being
   *  indistinguishable from nothing being set. */
  addressed: boolean
  threshold: number | undefined
}

export function consoleLevelFromEnv(env: NodeJS.ProcessEnv = process.env): EnvLevel {
  for (const name of CONSOLE_ENV_VARS) {
    const raw = env[name]
    if (raw === undefined) continue
    if (!addressesUs(name, raw)) continue
    return { addressed: true, threshold: parseLevel(raw) }
  }
  return { addressed: false, threshold: undefined }
}

export function sendLevelFromEnv(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env[SEND_ENV_VAR]
  return raw === undefined ? undefined : parseLevel(raw)
}

/** Whether an entry at `level` passes a threshold. `undefined` lets everything through. */
export function allows(threshold: number | undefined, level: Level): boolean {
  if (threshold === undefined) return true
  return (SYSLOG_SEVERITY[level] ?? SYSLOG_SEVERITY.info) <= threshold
}
