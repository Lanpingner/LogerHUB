import { isPublicAddress, locKey, type Geo, type LogEntry } from '@logguber/shared'

/** The address each edge kind is about: the visitor at the proxy, the banned address. */
const ADDRESS_OF: Record<string, (meta: Record<string, unknown>) => unknown> = {
  proxy: (m) => (m.proxy as Record<string, unknown> | undefined)?.ip,
  ban: (m) => (m.ban as Record<string, unknown> | undefined)?.ip,
}

/**
 * Writes the gateway's own `meta.geo` onto proxy and ban entries, and removes any
 * `meta.geo` a sender put on any entry. Location is promoted to searchable metadata, so
 * a sender that could set it could make its lines appear to come from anywhere.
 */
export function enrichGeo(entries: LogEntry[], lookup: (ip: string) => Geo | undefined): LogEntry[] {
  return entries.map((e) => {
    const meta = e.meta as Record<string, unknown> | undefined
    if (!meta) return e
    const { geo: _dropped, ...rest } = meta
    const pick = e.kind ? ADDRESS_OF[e.kind] : undefined
    const ip = pick?.(rest)
    let geo: Geo | undefined
    if (typeof ip === 'string' && isPublicAddress(ip)) {
      const found = lookup(ip)
      if (found) {
        geo = {}
        if (found.country) geo.country = found.country
        if (found.city) geo.city = found.city
        if (typeof found.lat === 'number' && typeof found.lon === 'number') { geo.lat = found.lat; geo.lon = found.lon }
        if (!Object.keys(geo).length) geo = undefined
      }
    }
    if (!geo && !('geo' in meta)) return e
    return { ...e, meta: geo ? { ...rest, geo } : rest } as LogEntry
  })
}

/** Where a sender is, as the map's `"lat,lon"` key. Undefined for a private address, as
 *  a proxy on the same network as LogerHUB is, or one the database does not know. */
export function sourceLoc(ip: string, lookup: (ip: string) => Geo | undefined): string | undefined {
  if (!isPublicAddress(ip)) return undefined
  const g = lookup(ip)
  return g && typeof g.lat === 'number' && typeof g.lon === 'number' ? locKey(g.lat, g.lon) : undefined
}
