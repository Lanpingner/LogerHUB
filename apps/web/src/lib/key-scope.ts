import { LEVELS, type Level } from '@logguber/shared'

/** Matches the gateway's own check, so a key the console issues cannot be unusable. */
export const SCOPE_ITEM = /^[a-z0-9][a-z0-9_-]{0,63}$/i

export function scopeList(raw: string): string[] {
  return [...new Set(raw.split(/[\s,]+/).map((v) => v.trim()).filter(Boolean))]
}

/** The services a key may write, from the comma or space list an operator typed. The same
 *  rule when a key is created and when its services are edited later. */
export function parseServices(raw: string): { ok: true; services: string[] } | { ok: false; error: string } {
  const services = scopeList(raw)
  if (services.length === 0) return { ok: false, error: 'Name at least one service the key may write.' }
  if (!services.every((v) => SCOPE_ITEM.test(v))) return { ok: false, error: 'Service names must be alphanumeric.' }
  return { ok: true, services }
}

/** One level from the console's dropdown: a level, `undefined` for "set on the host", or
 *  'invalid' for anything else. */
export function parseLevelChoice(raw: string): Level | undefined | 'invalid' {
  const v = raw.trim()
  if (v === '') return undefined
  return (LEVELS as readonly string[]).includes(v) ? (v as Level) : 'invalid'
}
