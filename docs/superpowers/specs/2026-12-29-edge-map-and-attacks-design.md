# Edge map and attacks — design

Status: approved by the operator, 2026-12-29.
Builds on: `2026-12-28-edge-and-bans-design.md` (the edge agent, `kind: proxy` and `kind: ban`).
Mockup: `.superpowers/brainstorm/2776212-1798544022/content/edge-attacks.html` (git-ignored; the
look the operator approved).

## Why

The operator runs LogerHUB on several machines, with nginx/Apache in front of their services and
fail2ban banning abusers on each proxy. The edge agent already ships every proxy line and every
ban. What is missing is a picture: where traffic is coming from right now, which proxy and backend
it reaches, which addresses are attacking, and whether fail2ban has dealt with them. The operator
wants to *see* attacks. Banning stays with fail2ban on each proxy.

## Goals

1. Every proxy and ban entry carries the visitor's location (country, city, coordinates), looked up
   on the LogerHUB server from a database it keeps current by itself.
2. The Edge page becomes, top to bottom: totals, an **attacks list**, a live **world map** (layout A),
   then **top countries** and **sites and backends** side by side. The existing "by host", top
   addresses and user agents panels stay below them.
3. Six kinds of attack are detected and shown, each with status *going on*, *banned* or *stopped*.
4. `country:` and `host:` become search terms, like `ip:` and `jail:`.

## Non-goals

- Banning or unbanning from the console. Nothing flows from the console to the edge machines (the
  edge design's rule stands).
- Connection-level attacks that never become a logged request (SYN floods, slowloris). The access
  log cannot see them; the page does not pretend to.
- A settings page for the thresholds. They are environment settings on the web service for now.
- Locating lines stored before this ships. Old rows have no location and are counted as such.
- `host` and `upstream` for Apache's default `combined` format, which records neither.

## Anti-goals (a failure even if it works)

- Visitor addresses leaving the server. Only the database comes in; no lookup service is called,
  and the browser loads no map tiles, fonts or scripts from anywhere but the console.
- An attacks list full of false alarms. Thresholds have a floor, private addresses and an operator
  ignore list are skipped, and an attack needs its signal to hold, not one spike (see Detection).
- The map making the page slow. It draws aggregates (a few hundred locations), never one dot per
  line.

## Approaches considered

**Where the location lookup happens.**
1. In the gateway as each entry arrives — *chosen*. Locations are stored with the line, so
   `country:` is searchable, each row keeps the location it had that day, and the page only counts.
   Costs ~130 MB of gateway memory and leaves old rows unlocated.
2. In the web server when the page is drawn. Works on old rows and a database update fixes all of
   them, but nothing is searchable by country. Rejected for that.
3. On each edge machine. Every host would need the database and its updates. Rejected.

**Which database.** DB-IP "IP to City Lite" (CC BY 4.0, no account, monthly) — *chosen* over
MaxMind GeoLite2, which needs an account and licence key. City over the 7 MB country-only file,
because the map places dots on cities.

**Where attack detection happens.**
1. The web server, from Loki metric queries, each time the Edge data is requested — *chosen*.
   Exact counts over all lines (not the newest 2,000), stateless, survives restarts, sees the
   whole fleet.
2. In the gateway as lines pass. A second copy of counting Loki already does; loses its state on
   restart. Rejected.
3. On each edge machine. Cannot see an address hitting several proxies, or a spread-out network.
   Rejected.

**Map layout.** A (map full width, lines from visitors to proxies) — chosen by the operator over B
(map with a flow diagram beside it) and C (proxies on a rail beside the map). C's idea survives as
the fallback for proxies whose location is unknown (below).

## Decided

### Location database (gateway, `apps/ingest`)

- Setting `GEOIP`: `dbip` (default) downloads and updates DB-IP City Lite; `off` disables
  lookups; `file:/path/to.mmdb` uses a file the operator supplies and never downloads (servers
  without internet; also accepts a MaxMind GeoLite2-City file, same format).
- Stored under the gateway's data volume: `/data/geoip/dbip-city-lite.mmdb`.
- At startup and every 24 h: fetch `https://download.db-ip.com/free/dbip-city-lite-YYYY-MM.mmdb.gz`
  for the current month; if that month is not published yet (404), the previous month. Skip the
  download when the stored file is already that month's (remember the month beside the file).
- A download is accepted only if: it completes within 10 minutes, its decompressed size is under
  512 MB, it opens as an MMDB, and a known public address resolves to a country. Then it is renamed
  over the old file and swapped in memory. Any failure keeps the current file and logs one line;
  the next attempt is the next day's.
- Until a database is loaded, entries are stored without location. Nothing blocks on the download.
- Reader: `mmdb-lib` (pure TypeScript, no native code) — builder may substitute an equivalent.

### What the gateway adds to entries

- For `kind: proxy` (address `meta.proxy.ip`) and `kind: ban` (address `meta.ban.ip`), a section
  `meta.geo = { country, city, lat, lon }`: ISO 3166 alpha-2 country, English city name,
  coordinates as given. Fields absent when the database has none; no section at all for private,
  loopback, link-local or unparseable addresses.
- Promoted to structured metadata: `country`, `city`, and `loc` (`"lat,lon"` rounded to one
  decimal place, the map's grouping key). Added to `METADATA_FROM_META` for both kinds, and `host`
  added for `proxy`.
- Search terms: `country:` and `host:` added to `FIELDS` in `packages/shared/src/query.ts`.
  `city` and `loc` are promoted for counting but not offered as terms.
- **Proxy location.** The gateway already stamps each entry with the address the sender connected
  from (`_source_ip`). It also stamps that address's location as `_source_loc` (`"lat,lon"`), in the
  line only, not metadata. The map places each proxy (`instance`) at the newest `_source_loc` it has
  seen. A proxy with no location (private address, NAT to the same network, VPN) is shown as a chip
  in the map's top-right corner, and its lines go to that chip.

### Attack detection (web, new route `/api/edge`)

One route returns everything the new Edge sections need, computed from Loki metric queries over
proxy and ban lines, cached for 10 s. The Edge page polls it every 10 s (the existing panels' 30 s
search stays as it is).

Signals. Windows are trailing windows ending now. All thresholds are web environment settings,
defaults below.

| Kind | Fires when | Setting, default |
|---|---|---|
| Flood | one address sends more than N requests in the last minute **and** more than F× its own average per minute over the previous hour (an address new this hour counts as average 0) | `EDGE_FLOOD_PER_MIN=300`, `EDGE_FLOOD_FACTOR=10` |
| Flood (network) | one IPv4 /24 or IPv6 /64 over the same N per minute, from at least 10 distinct addresses | same, `EDGE_NETWORK_MIN_ADDRESSES=10` |
| Scanning | one address gets ≥ S `404`s in 5 min, **or** ≥ 3 requests in 5 min to a probe path | `EDGE_SCAN_404=50` |
| Password guessing | one address gets ≥ G `401`/`403` on one path in 5 min | `EDGE_GUESS_AUTH=20` |
| Throttled | one address gets ≥ T `429`s, or `503`s with no upstream (nginx's own limit, not a backend that is down), in 5 min | `EDGE_THROTTLED=50` |
| Across the fleet | an address that fires any signal above, or sends ≥ 100 requests in 5 min, on two or more proxies | `EDGE_FLEET_MIN=100` |
| fail2ban attempts | ≥ A `action:found` lines for one address in one jail in 15 min (only hosts that ship attempts) | `EDGE_ATTEMPTS=5` |

- Probe paths (prefix match on `path`, case-insensitive): `/.env`, `/.git/`, `/wp-login.php`,
  `/wp-admin`, `/xmlrpc.php`, `/phpmyadmin`, `/pma`, `/cgi-bin/`, `/vendor/phpunit`, `/.aws/`,
  `/server-status`, `/actuator`, `/boaform`. Overridable as `EDGE_PROBE_PATHS` (comma list).
- Skipped as sources: private, loopback and link-local addresses, plus `EDGE_IGNORE_CIDRS`
  (comma list, empty by default) for the operator's own monitors and offices.
- One address firing several signals is one attack line showing its strongest kind, with the
  others listed in its tooltip. An address inside a firing network appears only in the network's
  line.

Status and duration:

- **Going on**: the signal holds now.
- **Banned**: a `ban` (not followed by an `unban`) for that address — or any address in that
  network — on the proxy being hit, newer than the attack's start. Across the fleet, banned on some
  proxies and not others shows both, per proxy, as the mockup does.
- **Banned but still going on** (operator's decision): when a ban exists for the address on that
  proxy but the signal still holds — a jail that does not block HTTP such as `sshd`, or a ban
  that did not stop the traffic — the attack stays **going on**: orange, counted in "attacks
  going on", with a note "banned in <jail> at <time>, still sending requests". Only a signal that
  has stopped holding after a ban turns it red. The page never reports an attack as handled while
  requests keep arriving.
- **Stopped**: the signal has not held for `EDGE_QUIET_MIN=5` minutes. Stopped attacks stay listed,
  greyed, for the rest of the page's selected time range.
- Start is the first minute the signal held, found with a range query at 1-minute steps over the
  selected range (capped at 24 h, top 50 addresses per signal).
- *(Builder's call, made in review.)* **History is rebuilt on the server.** Each signal runs once as
  a range query at 1-minute steps over the selected range, so a stopped attack from hours ago still
  shows after a reload, and the route stays stateless. The flood baseline is a range query too
  (`count_over_time[1h] offset 1m` at the same steps), not one query per step. For ranges over
  24 h (7 d, 30 d) the attacks list covers the last 24 h and its header says so; the map,
  countries and sites still use the full range.
- *(Builder's call.)* **Across the fleet** means per proxy: an address that fires any other signal
  on one proxy and sends any request to another, **or** sends at least `EDGE_FLEET_MIN` requests in
  5 min to each of two or more proxies. A total spread thinly over proxies does not count.
- *(Builder's call.)* **Loki limits.** `deploy/loki.yaml` raises `max_query_series` from 1000 to
  10000, so per-address grouping still works during a large attack. The route also guards each
  per-address query with `topk(2000, …)` and, if Loki still refuses, shows "too many addresses to
  count exactly" on the affected section instead of failing the page. The network signal groups by
  network before ranking, so a spread-out network cannot fall out of the top N.

Each attack line carries: kind, source (address or network, with address count), city and country,
target proxies and the busiest site and path, the rate the signal measured, start, status (with
jail and time when banned). Clicking opens the explorer with `ip:<addr>` (or the network's
addresses) over the attack's time span.

### The Edge page (`apps/web`)

Layout and look as in the approved mockup (`edge-attacks.html`); the console's existing tokens
(`lib/tokens.ts`) and panels, not the mockup's own palette.

- **Totals row:** requests, visitor addresses, countries, attacks going on (orange), banned now (red).
- **Attacks list:** header with counts per status; one line per attack as above; hovering a line
  enlarges its dot on the map, hovering a dot highlights its line.
- **World map:** Natural Earth projection; country outlines from `world-atlas` 110m (bundled with
  the web app, Natural Earth data is public domain), drawn with `d3-geo` and `topojson-client`.
  - Countries shaded by request count (one hue, light to dark).
  - A dot per location (`loc`), sized by requests; colours: blue visitor, orange attack going on
    (pulsing), red banned now, grey stopped attack.
  - Lines from each location to the proxies that served it, width by requests. Moving dashes show
    live traffic (fast and orange for attacks); banned addresses get a still dashed red line.
    No animation under `prefers-reduced-motion`.
  - Proxies as white labels at their location, or corner chips when unknown.
  - Hover tooltip: city and country, requests, proxies, top site, attack kind and status, banned
    addresses.
  - Legend bottom-left; credit "IP geolocation by DB-IP" bottom-right, linking to db-ip.com (the
    licence requires it).
  - At most 300 locations drawn (the busiest, plus every attacker); a note says how many were left
    out, and how many requests had no location.
- **Top countries:** two-letter code, name, bar, requests, banned addresses.
- **Sites and backends:** proxy, site (`host`), backend (`upstream`), requests, 5xx share, p95 time.
  Lines with no `host` grouped as "no site", with no `upstream` as "static / not proxied".
- The page's time range (existing selector) applies to the map, countries, sites and the stopped
  attacks; the signals' own windows (1, 5, 15 min, 1 h) do not change with it.
- Empty states: no database yet ("Locations appear once the IP database has downloaded — it is
  fetched by the gateway at startup"), `GEOIP=off` ("Location lookup is turned off"), no proxy
  lines, no attacks ("No attacks in this range").

## Constraints

- No new outbound connection except the gateway to `download.db-ip.com` (HTTPS), and only with
  `GEOIP=dbip`.
- The web app makes no external requests from the browser; the map data ships in the bundle.
- Loki 3.7 (`docker-compose.yml`). Queries use structured metadata filters and `sum by`, as the
  existing `instantMetric` queries in `apps/web/src/lib/server-queries.ts` do.
- Existing tests stay green: vitest, `make agent-test`, `make py-test`, `node verify.mjs`.
- The agent (`packages/agent`) does not change.
- The database file is never committed (the repository is public and the file is 130 MB).

## Left to the builder

- The exact LogQL for each signal, and how many queries the route runs, within the 10 s cache.
- The shape of `/api/edge`'s response.
- Where in `apps/ingest` the updater and lookup live, and the test fixture database (a tiny MMDB
  generated by a test helper, or a small licensed test file).
- Rounding, point sizes, line curvature, exact colours from the console's tokens.
- How the verify script covers the new legs (e.g. a fixture database with `GEOIP=file:`).
