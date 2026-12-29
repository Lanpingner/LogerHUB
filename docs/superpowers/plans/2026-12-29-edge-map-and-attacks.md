# Edge Map and Attacks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Put visitor locations on proxy and ban entries, detect six kinds of attack from Loki counts, and show both on the Edge page: attacks list, live world map, top countries, and sites with their backends.

**Architecture:** The gateway (`apps/ingest`) keeps a DB-IP City Lite database current and stamps `meta.geo` on `proxy`/`ban` entries, promoting `country`, `city`, `loc` and `host` to structured metadata. The web app gets a pure detector (`lib/attacks.ts`) fed by Loki range queries (`lib/edge-queries.ts`), served as one cached route, `/api/edge`. The Edge page renders it with `d3-geo` over the bundled `world-atlas` outlines.

**Tech Stack:** TypeScript, Node 24, `ws`, `mmdb-lib`, Next.js + MUI + TanStack Query, `d3-geo`, `topojson-client`, `world-atlas`, Loki 3.7 LogQL, vitest.

**Spec:** `docs/superpowers/specs/2026-12-29-edge-map-and-attacks-design.md`

## Global Constraints

- No outbound connection except the gateway to `https://download.db-ip.com/free/dbip-city-lite-YYYY-MM.mmdb.gz`, and only with `GEOIP=dbip`.
- The browser loads nothing external; the map outline ships in the bundle.
- The database file is never committed; `/data/geoip/` lives on the gateway's `store` volume.
- `packages/agent` does not change.
- Both lockfiles change together: after any `package.json` dependency edit run `node scripts/relock.mjs`.
- Existing suites stay green: `npx vitest run`, `pnpm typecheck`, `make agent-test`, `make py-test`, `node verify.mjs`.
- Threshold defaults, verbatim: `EDGE_FLOOD_PER_MIN=300`, `EDGE_FLOOD_FACTOR=10`, `EDGE_NETWORK_MIN_ADDRESSES=10`, `EDGE_SCAN_404=50`, `EDGE_GUESS_AUTH=20`, `EDGE_THROTTLED=50`, `EDGE_FLEET_MIN=100`, `EDGE_ATTEMPTS=5`, `EDGE_QUIET_MIN=5`, `EDGE_PROBE_PATHS` and `EDGE_IGNORE_CIDRS` comma lists.
- Probe paths (prefix, case-insensitive): `/.env`, `/.git/`, `/wp-login.php`, `/wp-admin`, `/xmlrpc.php`, `/phpmyadmin`, `/pma`, `/cgi-bin/`, `/vendor/phpunit`, `/.aws/`, `/server-status`, `/actuator`, `/boaform`.
- Banned but still sending requests means **going on** (orange, counted in "attacks going on") with the note `banned in <jail> at <time>, still sending requests`.
- The credit "IP geolocation by DB-IP", linked to `https://db-ip.com`, is on the map.

## Review Focus

1. A sender forging `meta.geo` (or `country`) on any kind of entry: the gateway must drop it and write only its own (Task 2).
2. IPv6 visitors: lookup works, and network grouping uses /64 (Tasks 1 and 3).
3. The gateway restarting offline with a database already on disk: it loads the stored file and doesn't download again that month (Task 1).
4. Loki refusing one query (series limit, timeout): that section reports itself partial and the rest of the page still renders (Task 4).
5. The quiet boundary: an attack whose last held minute is exactly `EDGE_QUIET_MIN` ago is stopped, and one minute less is going on (Task 3).

---

### Task 1: Gateway location database

**Files:**
- Create: `apps/ingest/src/geo.ts`
- Create: `packages/shared/src/ip.ts` (`isPublicAddress`, shared so the web detector uses the same rule), exported from the package index
- Create: `apps/ingest/test/geo.test.ts`
- Create: `apps/ingest/test/fixtures/GeoIP2-City-Test.mmdb` (from `https://github.com/maxmind/MaxMind-DB/raw/main/test-data/GeoIP2-City-Test.mmdb`; record its licence in `apps/ingest/test/fixtures/README.md`)
- Modify: `apps/ingest/package.json` (add `mmdb-lib`), both lockfiles via `node scripts/relock.mjs`

**Interfaces:**
- Produces:
  - `type Geo = { country?: string; city?: string; lat?: number; lon?: number }`
  - `type GeoMode = { kind: 'dbip' } | { kind: 'off' } | { kind: 'file'; path: string }`
  - `parseGeoMode(raw: string | undefined): GeoMode`: undefined or `''` → dbip. An unknown value throws, naming the setting.
  - `openGeoDb(buf: Buffer): GeoDb`, which throws if the buffer is not an MMDB that resolves any probe address. `interface GeoDb { lookup(ip: string): Geo | undefined }`.
  - `isPublicAddress(ip: string): boolean` (in `packages/shared/src/ip.ts`): false for private, loopback, link-local, CGNAT `100.64.0.0/10`, ULA `fc00::/7`, and unparseable input.
  - `class GeoUpdater` with `constructor(opts: { mode: GeoMode; dir: string; fetch?: typeof fetch; now?: () => Date; log?: (msg: string) => void })`, `start(): Promise<void>` (loads from disk, then checks once, then every 24 h with an unref'd timer), `checkNow(): Promise<void>`, `lookup(ip: string): Geo | undefined` (undefined while nothing is loaded), and `status(): GeoStatus`.
  - `type GeoStatus = { mode: 'dbip' | 'file' | 'off'; loaded: boolean; version?: string; updatedAt?: number }`
- Constants: `MAX_DB_BYTES = 512 * 1024 * 1024`, `DOWNLOAD_TIMEOUT_MS = 600_000`, `PROBE_IPS = ['8.8.8.8', '1.1.1.1', '81.2.69.142', '2001:218::1']`.

- [ ] **Step 1: Write the failing tests** in `apps/ingest/test/geo.test.ts`. A fake `fetch` serves the gzipped fixture, so no network is used.

```ts
test('the fixture resolves a known address', () => {
  const db = openGeoDb(readFileSync(FIXTURE))
  expect(db.lookup('81.2.69.142')).toMatchObject({ country: 'GB', city: 'London' })
  expect(typeof db.lookup('81.2.69.142')!.lat).toBe('number')
})
test('IPv6 is looked up', () => {
  const db = openGeoDb(readFileSync(FIXTURE))
  expect(db.lookup('2001:218::1')?.country).toBeDefined()
})
test('private and broken addresses are never public', () => {
  for (const ip of ['10.1.2.3', '192.168.0.1', '127.0.0.1', '169.254.1.1', '100.64.0.1', '::1', 'fd00::1', 'fe80::1', 'nope', ''])
    expect(isPublicAddress(ip)).toBe(false)
  expect(isPublicAddress('81.2.69.142')).toBe(true)
})
test('a buffer that is not a database is refused', () => {
  expect(() => openGeoDb(Buffer.from('not a db'))).toThrow()
})
test('parseGeoMode', () => {
  expect(parseGeoMode(undefined)).toEqual({ kind: 'dbip' })
  expect(parseGeoMode('off')).toEqual({ kind: 'off' })
  expect(parseGeoMode('file:/x/y.mmdb')).toEqual({ kind: 'file', path: '/x/y.mmdb' })
  expect(() => parseGeoMode('maxmind')).toThrow(/GEOIP/)
})
test('dbip downloads the current month, stores it, and records the version', async () => {
  // fetch asserts the URL is .../dbip-city-lite-2026-12.mmdb.gz and serves gzip(fixture)
  const u = new GeoUpdater({ mode: { kind: 'dbip' }, dir, fetch: fake, now: () => new Date('2026-12-29T10:00:00Z') })
  await u.start()
  expect(u.status()).toMatchObject({ mode: 'dbip', loaded: true, version: '2026-12' })
  expect(existsSync(join(dir, 'dbip-city-lite.mmdb'))).toBe(true)
  expect(u.lookup('81.2.69.142')?.country).toBe('GB')
})
test('a month not yet published falls back to the previous month', async () => {
  // fetch answers 404 for 2027-01 and serves the fixture for 2026-12; now = 2027-01-01
  expect(u.status().version).toBe('2026-12')
})
test('restart offline: the stored file loads and the same month is not downloaded again', async () => {
  // first updater downloads 2026-12; a second one in the same dir with a fetch that throws
  expect(second.status()).toMatchObject({ loaded: true, version: '2026-12' })
  expect(calls).toBe(0) // same month on disk -> no request
})
test('a bad download keeps the current database', async () => {
  // after a good load, next month serves garbage gzip
  expect(u.status().version).toBe('2026-12')
  expect(u.lookup('81.2.69.142')?.country).toBe('GB')
})
test('a download over MAX_DB_BYTES is refused', async () => { /* fake body larger than the cap, streamed */ })
test('file mode never fetches; off mode loads nothing', async () => { /* ... */ })
```

- [ ] **Step 2: Run them to see them fail**

Run: `npx vitest run apps/ingest/test/geo.test.ts`
Expected: FAIL, because `../src/geo` does not exist.

- [ ] **Step 3: Implement `apps/ingest/src/geo.ts`**
  - Read with `mmdb-lib`'s `Reader` and map its fields: `country.iso_code`, `city.names.en`, `location.latitude`/`longitude`.
  - Write the downloaded file as `dir/.dbip-city-lite.mmdb.tmp`, then rename it to `dir/dbip-city-lite.mmdb`. Keep the month in `dir/dbip-city-lite.json` as `{ "version": "YYYY-MM", "updatedAt": ms }`.
  - Gunzip with `zlib.createGunzip()`, counting bytes and aborting past `MAX_DB_BYTES`. Use `AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)`.
  - On any failure, log one line and keep the current database.

- [ ] **Step 4: Run the tests**

Run: `npx vitest run apps/ingest/test/geo.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/ingest/src/geo.ts packages/shared/src apps/ingest/test/geo.test.ts apps/ingest/test/fixtures apps/ingest/package.json package-lock.json pnpm-lock.yaml
git commit -m "feat(ingest): keep an IP location database current"
```

---

### Task 2: Stamp locations on entries, promote them, make them searchable

**Files:**
- Create: `apps/ingest/src/geo-enrich.ts`
- Modify: `apps/ingest/src/server.ts` (start `GeoUpdater`, enrich before `bus.publish`, add `/internal/geo`)
- Modify: `apps/ingest/src/loki.ts` (`METADATA_FROM_META`; `source_loc` next to `source_ip`)
- Modify: `packages/shared/src/query.ts` (`FIELDS.country`, `FIELDS.host`)
- Modify: `docker-compose.yml` (ingest env `GEOIP: '${GEOIP:-dbip}'`; the data stays on the `store` volume under `/data/geoip`)
- Test: `apps/ingest/test/geo-enrich.test.ts`, `apps/ingest/test/edge.test.ts`, `packages/shared/test/mcp-query.test.ts`

**Interfaces:**
- Consumes: `GeoUpdater.lookup`, `GeoUpdater.status`, `isPublicAddress` (Task 1)
- Produces:
  - `enrichGeo(entries: LogEntry[], lookup: (ip: string) => Geo | undefined): LogEntry[]`
  - `sourceLoc(ip: string, lookup): string | undefined`, giving `"lat,lon"`, each rounded to 1 decimal
  - `locKey(lat: number, lon: number): string`, the same rounding and shared by both
  - Metadata names on proxy and ban lines: `country`, `city`, `loc`, plus `host` on proxy lines, and `source_loc` on every line from a located sender
  - `GET /internal/geo` with header `x-console-secret`, returning `GeoStatus` as JSON (401 without the secret)

- [ ] **Step 1: Write the failing tests**

```ts
// geo-enrich.test.ts
const lookup = (ip: string) => (ip === '81.2.69.142' ? { country: 'GB', city: 'London', lat: 51.5142, lon: -0.0931 } : undefined)
test('proxy and ban entries get meta.geo', () => {
  const [p, b] = enrichGeo([proxy('81.2.69.142'), ban('81.2.69.142')], lookup)
  expect(p.meta!.geo).toEqual({ country: 'GB', city: 'London', lat: 51.5142, lon: -0.0931 })
  expect(b.meta!.geo).toMatchObject({ country: 'GB' })
})
test('a sender-supplied meta.geo is dropped on every kind', () => {
  const forged = [proxy('10.0.0.1', { geo: { country: 'XX' } }), { level: 'info', msg: 'x', meta: { geo: { country: 'XX' } } }]
  for (const e of enrichGeo(forged, lookup)) expect(e.meta?.geo).toBeUndefined()
})
test('private or unknown addresses get no geo section', () => {
  expect(enrichGeo([proxy('192.168.1.5')], lookup)[0].meta!.geo).toBeUndefined()
})
test('locKey rounds to one decimal', () => expect(locKey(51.5142, -0.0931)).toBe('51.5,-0.1'))

// edge.test.ts (ingest): promotion
test('proxy lines promote country, city, loc and host', () => {
  // build structured metadata for an enriched proxy entry; expect keys country=GB, city=London, loc=51.5,-0.1, host=shop.example
})
test('the sender location is metadata and in the line as _source_loc', () => { /* pushToLoki with sourceLoc */ })

// mcp-query.test.ts
test('country and host compile to metadata filters', () => {
  expect(compileString('country:GB')).toContain('country="GB"')
  expect(compileString('host:shop.example')).toContain('host="shop.example"')
})
```

Add a server-level test (pattern of `source-ip.test.ts`) asserting that `/internal/geo` gives 401 without the secret and `{ mode: 'off', loaded: false }` with `GEOIP=off`.

- [ ] **Step 2: Run them to see them fail**

Run: `npx vitest run apps/ingest/test packages/shared/test`
Expected: the new tests FAIL, because `enrichGeo` is missing and the fields are not promoted.

- [ ] **Step 3: Implement**
  - `enrichGeo` deletes `meta.geo` from every entry. Then, for `kind` `proxy` and `ban` only, it looks up `meta.proxy.ip` or `meta.ban.ip` when `isPublicAddress` is true, and sets `meta.geo` without empty fields. `meta.geo.loc` is not stored in the line; promotion computes it.
  - `METADATA_FROM_META.geo = ['country', 'city', 'loc']`. `structuredMetadata` computes `loc` from `meta.geo.lat/lon` with `locKey`. Add `host` to the `proxy` list.
  - `LokiPushOptions.sourceLoc?: string` is written as metadata `source_loc` and as `_source_loc` in the line, beside `source_ip`.
  - In `server.ts`, after validation: `entries = enrichGeo(entries, (ip) => geo.lookup(ip))`. The connection's `sourceLoc` is computed once in `authorise`, like `ip`.
  - `FIELDS.country` gets help text "Visitor country (two-letter code), from the IP database", and `FIELDS.host` gets "Site requested at the proxy".

- [ ] **Step 4: Run the suites**

Run: `npx vitest run && pnpm typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/ingest packages/shared docker-compose.yml
git commit -m "feat(ingest): stamp visitor and proxy locations; country: and host: search"
```

---

### Task 3: Attack detection (pure)

**Files:**
- Create: `apps/web/src/lib/attacks.ts`
- Create: `apps/web/src/lib/attack-config.ts`
- Test: `apps/web/test/attacks.test.ts`

**Interfaces:**
- Produces:
  - `type AttackKind = 'flood' | 'network' | 'guessing' | 'scanning' | 'throttled' | 'attempts' | 'fleet'`. The **priority for "strongest"** follows this order, with `fleet` the weakest.
  - `type Status = 'ongoing' | 'banned' | 'stopped'`
  - `interface Series { labels: Record<string, string>; points: [number, number][] }`, where a point is `[minuteMs, value]` as Loki gives it at 60 s steps.
  - `interface Signals { perIp1m: Series[]; baselinePerMin: Series[]; perNet1m: Series[]; netAddresses: Series[]; notFound5m: Series[]; probe5m: Series[]; auth5m: Series[]; throttled5m: Series[]; perIp5m: Series[]; attempts15m: Series[] }`. Labels are `ip` or `net`, plus `instance`; `auth5m` adds `path`, and `attempts15m` adds `jail`.
  - `interface BanEvent { ts: number; instance: string; ip: string; jail: string; action: 'ban' | 'unban' }`
  - `interface AttackTarget { instance: string; status: Status; ban?: { jail: string; ts: number } }`
  - `interface Attack { id: string; kind: AttackKind; also: AttackKind[]; source: string; network: boolean; addresses: number; startMs: number; lastMs: number; status: Status; targets: AttackTarget[]; rate: number; window: '1m' | '5m' | '15m'; peak: number; path?: string; jail?: string; acrossFleet: boolean; note?: string }`
  - `interface AttackConfig { floodPerMin: number; floodFactor: number; networkMinAddresses: number; scan404: number; guessAuth: number; throttled: number; fleetMin: number; attempts: number; quietMin: number; probePaths: string[]; ignore: string[] }`
  - `attackConfig(env?: Record<string, string | undefined>): AttackConfig` (defaults from Global Constraints; a bad number throws, naming the variable)
  - `networkOf(ip: string): string`: IPv4 → `a.b.c.0/24`, IPv6 → its /64 (`2001:db8:1:2::/64`)
  - `detectAttacks(s: Signals, bans: BanEvent[], cfg: AttackConfig, nowMs: number): Attack[]`, newest start first

Rules the tests pin. These are from the spec; the tests carry the values.
- **A held minute** is a point that crosses its threshold:
  - flood: `perIp1m > floodPerMin` and `> floodFactor × baseline` at the same minute, where a missing baseline counts as 0
  - network: `perNet1m > floodPerMin` and `netAddresses ≥ networkMinAddresses`
  - scanning: `notFound5m ≥ scan404`, or `probe5m ≥ 3`
  - guessing: `auth5m ≥ guessAuth`, per path
  - throttled: `throttled5m ≥ throttled`
  - attempts: `attempts15m ≥ attempts`
- **Episodes.** Held minutes for one (kind, source, instance) join into one episode while the gaps are shorter than `quietMin` minutes. An episode is ongoing if `nowMs - lastHeldMs < quietMin × 60_000`, and stopped otherwise.
- **One line per source.** Each source (ip or net) gets one attack per overlapping set of episodes. `kind` is the strongest; `also` holds the rest.
- **Addresses inside a network.** An ip attack is dropped when its address lies in a network attack whose episode overlaps it.
- **Across the fleet.** `acrossFleet` is true when the source has an episode on one instance and `perIp5m > 0` on another during it, or when `perIp5m ≥ fleetMin` on two or more instances at the same minute. The kind `fleet` is used only when no other signal fired.
- **Per-target status.** A ban on that instance for the address (or any address in the network), with `ts ≥ startMs` and no later unban, makes the target `banned` only if the target's episode has stopped. If it is still going on, the target stays `ongoing` with `ban` set, and the attack's `note` is `banned in <jail> at <HH:MM>, still sending requests`. With no ban, the target follows its episode.
- **Attack status:** `ongoing` if any target is ongoing, else `banned` if any is banned, else `stopped`.
- **Never a source:** an address failing `isPublicAddress` (from `@logguber/shared`, Task 1), or one inside `cfg.ignore`.
- **Numbers shown:** `rate` is the value at the last held minute, `peak` the maximum, and `window` the kind's window.

- [ ] **Step 1: Write the failing tests.** A helper `series(labels, [[min, v], …])` builds the input, with `NOW = minute(100)`.

```ts
test('a flood over 300/min and 10x the baseline is one ongoing attack', () => {
  const a = detectAttacks(sig({ perIp1m: [series({ ip: '203.0.113.9', instance: 'web-01' }, [[98, 2410], [99, 2400], [100, 2380]])],
                               baselinePerMin: [series({ ip: '203.0.113.9', instance: 'web-01' }, [[98, 60], [99, 60], [100, 60]])] }), [], CFG, NOW)
  expect(a).toHaveLength(1)
  expect(a[0]).toMatchObject({ kind: 'flood', source: '203.0.113.9', status: 'ongoing', rate: 2380, peak: 2410, window: '1m', startMs: minute(98) })
})
test('a busy address at its usual rate is not a flood', () => { /* 400/min with baseline 100 -> [] */ })
test('a new address counts as baseline 0', () => { /* 301/min, no baseline -> flood */ })
test('quiet boundary: exactly quietMin since the last held minute is stopped, one less is ongoing', () => {
  expect(detect(lastHeld(95)).status).toBe('stopped')   // NOW - 5 min
  expect(detect(lastHeld(96)).status).toBe('ongoing')
})
test('gaps shorter than quietMin join one episode, longer gaps split it', () => { /* held 80,83 -> one; 80,86 -> two */ })
test('a network of 10+ addresses over 300/min is one line, and its members are not listed', () => {
  // perNet1m net=198.51.100.0/24 at 400, netAddresses 38; perIp1m for 198.51.100.7 at 350 with no baseline
  expect(a.map((x) => x.source)).toEqual(['198.51.100.0/24'])
  expect(a[0]).toMatchObject({ kind: 'network', network: true, addresses: 38 })
})
test('networkOf groups IPv4 by /24 and IPv6 by /64', () => {
  expect(networkOf('198.51.100.7')).toBe('198.51.100.0/24')
  expect(networkOf('2001:db8:1:2:aa::5')).toBe('2001:db8:1:2::/64')
})
test('scanning: 50 not-founds in 5 min, or 3 probe-path hits', () => { /* two cases */ })
test('guessing is per path', () => { /* 20 x 401 on /login -> attack with path '/login'; 10 on each of 3 paths -> none */ })
test('throttled', () => { /* throttled5m 50 -> kind throttled */ })
test('attempts carry the jail', () => { /* attempts15m {ip, instance, jail:'sshd'} 23 -> kind attempts, jail 'sshd' */ })
test('one address firing several signals is one line with the strongest kind', () => {
  expect(a[0]).toMatchObject({ kind: 'flood', also: ['scanning'] })
})
test('banned and stopped turns red', () => {
  // flood held 80..85, ban on web-01 at minute 85
  expect(a[0].status).toBe('banned'); expect(a[0].targets[0].ban).toEqual({ jail: 'nginx-limit', ts: minute(85) })
})
test('banned but still sending stays ongoing with the note', () => {
  // flood held 90..100, ban sshd on web-01 at minute 92 (minute(n) = n * 60_000 ms, so 01:32 UTC; run with TZ=UTC)
  expect(a[0].status).toBe('ongoing')
  expect(a[0].note).toBe('banned in sshd at 01:32, still sending requests')
})
test('an unban after the ban means not banned', () => { /* ban 85, unban 86, stopped episode -> 'stopped' */ })
test('a ban older than the attack start does not count', () => { /* ban at 70, attack from 80 -> not banned */ })
test('across the fleet: banned on one proxy, going on at the other', () => {
  // flood on web-01 (ongoing) and web-02 (stopped at 95, ban at 95)
  expect(a[0].acrossFleet).toBe(true)
  expect(a[0].targets).toEqual([{ instance: 'web-01', status: 'ongoing' }, { instance: 'web-02', status: 'banned', ban: expect.any(Object) }])
})
test('fleet alone: 100 in 5 min on each of two proxies; thin spread does not count', () => { /* 100+100 -> fleet; 150+20 -> [] */ })
test('private and ignored addresses never become attacks', () => { /* 10.0.0.5 flood; cfg.ignore=['203.0.113.0/24'] */ })
test('attackConfig defaults and a bad number', () => {
  expect(attackConfig({})).toMatchObject({ floodPerMin: 300, floodFactor: 10, networkMinAddresses: 10, scan404: 50, guessAuth: 20, throttled: 50, fleetMin: 100, attempts: 5, quietMin: 5 })
  expect(attackConfig({}).probePaths).toContain('/.env')
  expect(() => attackConfig({ EDGE_SCAN_404: 'lots' })).toThrow(/EDGE_SCAN_404/)
})
```

- [ ] **Step 2: Run them to see them fail**

Run: `npx vitest run apps/web/test/attacks.test.ts`
Expected: FAIL, because the module is missing.

- [ ] **Step 3: Implement `attacks.ts` and `attack-config.ts`** to the rules above.

- [ ] **Step 4: Run the tests**

Run: `npx vitest run apps/web/test/attacks.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/lib/attacks.ts apps/web/src/lib/attack-config.ts apps/web/test/attacks.test.ts
git commit -m "feat(web): detect six kinds of attack from edge counts"
```

---

### Task 4: `/api/edge`: Loki queries, map data, cache

**Files:**
- Create: `apps/web/src/lib/edge-queries.ts`
- Create: `apps/web/src/app/api/edge/route.ts`
- Modify: `deploy/loki.yaml` (`max_query_series: 10000`)
- Test: `apps/web/test/edge-queries.test.ts`

**Interfaces:**
- Consumes: `detectAttacks`, `attackConfig`, `networkOf`, `Signals`, `BanEvent` (Task 3); metadata names from Task 2; `searchLogs` and `BAN_QUERY` (existing)
- Produces:
  - `edgeOverview(minutes: number, opts?: { fetch?: typeof fetch; nowMs?: number; env?: Record<string, string | undefined> }): Promise<EdgeOverview>`
  - `signalQueries(cfg: AttackConfig): Record<keyof Signals, string>`, the LogQL text, exported for tests
  - `interface EdgeOverview { geo: GeoStatus | { mode: 'unknown' }; totals: { requests: number; visitors: number; countries: number; ongoing: number; bannedNow: number }; attacks: Attack[]; attacksWindowMinutes: number; locations: MapLocation[]; omittedLocations: number; unlocatedRequests: number; proxies: ProxyPoint[]; countries: CountryRow[]; sites: SiteRow[]; partial: ('attacks' | 'map' | 'countries' | 'sites' | 'totals')[] }`
  - `interface MapLocation { loc: string; lat: number; lon: number; country?: string; city?: string; requests: number; byInstance: Record<string, number>; attackId?: string; status?: Status; bannedNow: boolean }`
  - `interface ProxyPoint { instance: string; lat?: number; lon?: number }`
  - `interface CountryRow { country: string; requests: number; banned: number }`
  - `interface SiteRow { instance: string; host: string | null; upstream: string | null; requests: number; s5xx: number; p95?: number }`
  - Route `GET /api/edge?range=<key>` requires an operator (401 otherwise, like `/api/search`) and returns `EdgeOverview`. It keeps a module-level cache keyed by range for 10 s.

Query rules:
- Proxy selector: `{service=~".+"} | kind="proxy"`. Ban selector: `{service=~".+"} | kind="ban"`.
- Signals are range queries, `step=60`, over the last `min(minutes, 1440)` minutes (`attacksWindowMinutes`). Each per-address query is wrapped in `topk(2000, …)`.
- Network grouping uses `label_format net=` before `sum by (net, instance)`.
- Throttled is `status="429" or (status="503" and upstream="")`.
- Probe paths become one case-insensitive regex of escaped prefixes.
- Map, countries, sites and totals are instant queries over `[<minutes>m]`:
  - `sum by (loc, country, city, instance)`, keeping the 300 busiest locations plus every attacker's location
  - `sum by (country)`
  - `sum by (instance, host, upstream)`, a 5xx variant, and `quantile_over_time(0.95, … | unwrap duration_ms [..]) by (instance, host, upstream)`
  - `count(sum by (ip) …)` for visitors
  - `sum by (instance, source_loc)`, where the most frequent `source_loc` per instance places the proxy
  - `unlocatedRequests` is the requests with `loc=""`
- Attackers' locations come from one extra query, `sum by (ip, loc, country, city)` with `ip=~"<escaped attacker ips>"`. A network takes its busiest member's location.
- Bans come from `searchLogs({ q: BAN_QUERY, minutes: attacksWindowMinutes + 60, limit: 2000 })`, mapped to `BanEvent`. `bannedNow` and the per-location and per-country `banned` counts use the existing `banSummary(...).current`.
- Geo status is `GET ${INGEST_INTERNAL_URL}/internal/geo` with `x-console-secret: CONSOLE_SECRET`. If that fails, it is `{ mode: 'unknown' }`.
- Any query that errors or that Loki refuses adds its section to `partial`. That section is then empty, and nothing throws.

- [ ] **Step 1: Write the failing tests.** A fake `fetch` routes by query text to canned Loki matrix/vector JSON.

```ts
test('signal queries use the spec windows and filters', () => {
  const q = signalQueries(attackConfig({}))
  expect(q.perIp1m).toMatch(/topk\(2000, sum by \(ip, instance\) \(count_over_time\(\{service=~"\.\+"\} \| kind="proxy" \| ip!="" \[1m\]\)\)\)/)
  expect(q.baselinePerMin).toContain('[1h] offset 1m')
  expect(q.throttled5m).toContain('status="429" or (status="503" and upstream="")')
  expect(q.probe5m).toContain('(?i)')
  expect(q.attempts15m).toContain('kind="ban"'); expect(q.attempts15m).toContain('action="found"')
})
test('a flood in Loki becomes an attack with a location', async () => {
  const o = await edgeOverview(15, { fetch: lokiWithFlood, nowMs: NOW })
  expect(o.attacks[0]).toMatchObject({ kind: 'flood', source: '203.0.113.9' })
  expect(o.locations.find((l) => l.attackId === o.attacks[0].id)).toMatchObject({ country: 'GB', status: 'ongoing' })
  expect(o.totals.ongoing).toBe(1)
})
test('ranges over 24 h cap the attack window but not the map', async () => {
  const o = await edgeOverview(10080, { fetch: recording, nowMs: NOW })
  expect(o.attacksWindowMinutes).toBe(1440)
  expect(recording.urls.some((u) => decodeURIComponent(u).includes('[10080m]'))).toBe(true)
})
test('a refused query marks its section partial and the rest still comes back', async () => {
  const o = await edgeOverview(15, { fetch: refusesPerIp1m, nowMs: NOW })
  expect(o.partial).toContain('attacks'); expect(o.countries.length).toBeGreaterThan(0)
})
test('more than 300 locations: the busiest 300 plus attackers, the rest counted', async () => {
  expect(o.locations.length).toBe(301); expect(o.omittedLocations).toBe(99)
})
test('proxy placed at its most frequent source_loc; unknown when none', async () => { /* ... */ })
test('gateway unreachable gives geo mode unknown', async () => { /* ... */ })
```

- [ ] **Step 2: Run them to see them fail**

Run: `npx vitest run apps/web/test/edge-queries.test.ts`
Expected: FAIL

- [ ] **Step 3: Implement** `edge-queries.ts` and the route. Follow the existing `instantMetric` style in `server-queries.ts` and add a `rangeMetric(query, startMs, endMs, step)` beside it. Set `max_query_series: 10000` in `deploy/loki.yaml`.

- [ ] **Step 4: Run the suites**

Run: `npx vitest run && pnpm typecheck`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/lib/edge-queries.ts apps/web/src/app/api/edge apps/web/test/edge-queries.test.ts deploy/loki.yaml
git commit -m "feat(web): /api/edge — attacks, map, countries and sites from Loki"
```

---

### Task 5: The Edge page

**Files:**
- Create: `apps/web/src/lib/edge-map.ts` (pure helpers)
- Create: `apps/web/src/components/EdgeMap.tsx`, `AttackList.tsx`, `EdgeTopCountries.tsx`, `EdgeSites.tsx`
- Modify: `apps/web/src/components/Edge.tsx`
- Modify: `apps/web/package.json` (`d3-geo`, `topojson-client`, `world-atlas`, `@types/d3-geo`, `@types/topojson-client`), both lockfiles via `node scripts/relock.mjs`
- Test: `apps/web/test/edge-map.test.ts`

**Interfaces:**
- Consumes: `EdgeOverview`, `Attack`, `MapLocation` (Task 4)
- Produces (in `edge-map.ts`):
  - `dotColour(l: MapLocation): 'visitor' | 'ongoing' | 'banned' | 'stopped'`, where an attacker's status wins and `bannedNow` alone gives `banned`
  - `dotRadius(requests: number, max: number): number`, in `[3.5, 18]` and growing with the square root
  - `lineWidth(requests: number, max: number): number`, in `[1, 6]`
  - `countryShade(requests: number, max: number): number`, in `[0.25, 1]`, or 0 when there are no requests
  - `attackLabel(a: Attack): { kind: string; status: string }`, the copy below
  - `countryName(code: string): string` via `Intl.DisplayNames(['en'], { type: 'region' })`, falling back to the code

Copy, verbatim:
- Kind labels: Flood, Flood (network), Password guessing, Scanning, Throttled, fail2ban attempts, Across the fleet.
- Statuses: Going on; Banned <N> min ago; Stopped <N> min ago. The note comes from `Attack.note`.
- The header gives counts per status; with `attacksWindowMinutes < range` it adds "Attacks from the last 24 h".
- Empty states, verbatim from the spec:
  - "Locations appear once the IP database has downloaded — it is fetched by the gateway at startup"
  - "Location lookup is turned off"
  - "No attacks in this range"
- Credit: "IP geolocation by DB-IP", linked to `https://db-ip.com`.
- A partial section shows "Too many addresses to count exactly".

- [ ] **Step 1: Write the failing tests** in `edge-map.test.ts` for the helpers:
  - `dotColour` for each case: an attacker that is going on, an attacker banned and stopped, `bannedNow` without an attack, and a plain visitor.
  - The bounds of `dotRadius` and `lineWidth`, and that they grow monotonically.
  - `countryShade(0, 10) === 0`.
  - `attackLabel` for the banned-but-going-on attack, which gives status "Going on".
  - `countryName('GB') === 'United Kingdom'`.

- [ ] **Step 2: Run them to see them fail**

Run: `npx vitest run apps/web/test/edge-map.test.ts`
Expected: FAIL

- [ ] **Step 3: Implement the helpers and components**
  - The look follows `.superpowers/brainstorm/2776212-1798544022/content/edge-attacks.html`, drawn in the console's `C` tokens.
  - `EdgeMap` is a client component. It imports `world-atlas/countries-110m.json`, drops Antarctica, and uses `geoNaturalEarth1().fitExtent`. Lines run from each location to each proxy in `byInstance`, along a `geoInterpolate` path lifted by `min(60, 12 + dist × 0.18)`.
  - Animation is CSS only: dash offset on the lines, and a halo pulse on attack and ban dots. Wrap it in `@media (prefers-reduced-motion: reduce) { animation: none }`.
  - Tooltip on hover. A proxy with no location becomes a chip in the top-right corner, and its lines end there.
  - Hovering an attack row and hovering its dot highlight each other, through shared state in `Edge.tsx`. Clicking a row runs `patchFilters({ query: 'ip:<addr>' })` (for a network, an `OR` of its busiest addresses, at most 20), sets the range to cover the attack's span, then `router.push('/explorer')`.
  - In `Edge.tsx`, the totals, attacks list, map, then countries and sites are fed by `useQuery(['edge', range], '/api/edge?range=' + range, { refetchInterval: 10_000 })`. The existing panels stay below, unchanged.

- [ ] **Step 4: Run the tests and check by eye**

Run: `npx vitest run && pnpm typecheck`
Expected: PASS. Then start the console with `make dev` (or the repo's dev command) and open `/edge`. Check that the page looks like the mockup at desktop width and that nothing overflows at 1024 px.

- [ ] **Step 5: Commit**

```bash
git add apps/web package-lock.json pnpm-lock.yaml
git commit -m "feat(web): Edge page — attacks list, live world map, countries, sites"
```

---

### Task 6: End-to-end check and docs

**Files:**
- Modify: `verify.mjs` (edge leg)
- Modify: `README.md` (root, "In front of your services"), `packages/agent/README.md` (a pointer only; the agent itself doesn't change)
- Modify: `.env.example` if it exists, otherwise the README's settings table: `GEOIP` and the `EDGE_*` settings

- [ ] **Step 1: Extend the edge leg of `verify.mjs`**
  - Start the gateway with `GEOIP=file:apps/ingest/test/fixtures/GeoIP2-City-Test.mmdb`, and the web app with `EDGE_FLOOD_PER_MIN=50`.
  - In the file-source log, write 120 nginx JSON lines from `81.2.69.142` within one minute.
  - Then run `ban --jail sshd --ip 81.2.69.142 --action ban`.
  - Assert, with `until`, that:
    - `/api/search?q=country:GB` returns proxy rows
    - `/api/edge?range=15m` has a location with `country` `GB` and `city` `London`
    - it has an attack with `kind` `flood`, `source` `81.2.69.142`, `status` `ongoing`, and a `note` starting `banned in sshd`. This is the operator's decision, checked end to end.
    - its `geo` is `{ mode: 'file', loaded: true }`
    - `/edge` renders and contains "IP geolocation by DB-IP"

- [ ] **Step 2: Run it.** With Tasks 1–5 in place the new checks pass; a failure points at an earlier task, not at the check.

Run: `node verify.mjs`
Expected: every check PASS, exit 0

- [ ] **Step 3: Docs.** In the root README, cover:
  - what the map and attacks show, and what they can't see (connection floods)
  - `GEOIP` (`dbip`, `off`, `file:`), the ~130 MB of memory, and the daily check
  - the `EDGE_*` table with its defaults
  - the DB-IP licence credit

- [ ] **Step 4: Commit**

```bash
git add verify.mjs README.md packages/agent/README.md
git commit -m "test: edge map and attacks end to end; docs"
```
