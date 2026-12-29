/** Where the gateway's IP location database stands, as `/internal/geo` reports it to the
 *  console. `version` is the database's month (`YYYY-MM`) for DB-IP, absent for a file the
 *  operator supplied. */
export interface GeoStatus {
  mode: 'dbip' | 'file' | 'off'
  loaded: boolean
  version?: string
  /** When the loaded database was installed, epoch ms. */
  updatedAt?: number
}

/** A visitor's location as the gateway stamps it on `meta.geo`. */
export interface Geo {
  /** ISO 3166-1 alpha-2. */
  country?: string
  /** English name. */
  city?: string
  lat?: number
  lon?: number
}

/** The map's grouping key: coordinates rounded to one decimal place (about 11 km). Used
 *  for both `loc` and `source_loc`, so a visitor and a proxy in one city share a key. */
export function locKey(lat: number, lon: number): string {
  const r = (n: number) => {
    const v = Math.round(n * 10) / 10
    return (Object.is(v, -0) ? 0 : v).toFixed(1)
  }
  return r(lat) + ',' + r(lon)
}
