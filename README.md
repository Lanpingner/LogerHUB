# Logguber

Self-hosted logs and per-client API usage for your own Express services.

Your services stream logs over a persistent WebSocket to a gateway, which stores
them in Loki and counts usage as they pass. A Next.js console searches the logs,
tails them live, and shows how much each client company uses your APIs.

```
Express app ──┐
Express app ──┼── @leviathan.systems/logerhub-client ──WSS (acked stream)──> ingest gateway
Express app ──┘      └─ SQLite spool (while unreachable)      │        │
                                                              │        └─> SQLite
                                                              ▼             (keys, options,
                                                            Loki             usage counters)
                                                              ▲                   ▲
                                      Next.js console ────────┴───────────────────┘
```

The parts:

| Path | What it is |
|---|---|
| `packages/client` | The npm package your Express services install. |
| `packages/python-client` | The pip package your Python services install: standard log lines. |
| `apps/ingest` | The gateway. The only thing that writes to Loki, and where all auth lives. |
| `apps/web` | The console: search, live tail, usage, admin. |
| `packages/shared` | The wire protocol both sides agree on. |
| `apps/site` | The public landing page, published to GitHub Pages. |

## Deploy it

One server runs everything: Loki, the ingest gateway and the console. TLS is
terminated by your own reverse proxy; a ready nginx config is included.

```bash
git clone <this repo> && cd Logguber
make env        # copies .env.example and fills in both secrets
```

`make env` never touches an existing `.env`, so it is safe to run twice. It also
refuses to write anything if `openssl` is missing or fails — an empty
`SESSION_SECRET` would stop every login rather than announce itself — and builds
the file under `umask 077`, so the secrets are never briefly world-readable.

By hand, with the same two properties:

```bash
cs=$(openssl rand -hex 32) && ss=$(openssl rand -hex 32) && [ -n "$cs" ] && [ -n "$ss" ] || echo 'openssl failed'
( umask 077 && cp .env.example .env.new )
sed -i "s|^CONSOLE_SECRET=.*|CONSOLE_SECRET=$cs|; s|^SESSION_SECRET=.*|SESSION_SECRET=$ss|" .env.new
mv .env.new .env
```

Then check the rest of `.env`. **It is gitignored and must stay that way** — it holds the two
secrets, and `SESSION_SECRET` is enough on its own to forge an operator session
cookie and read every log in the console:

```bash
CONSOLE_SECRET=$(openssl rand -hex 32)   # console to gateway, internal only
SESSION_SECRET=$(openssl rand -hex 32)   # signs the operator's session cookie
TRUSTED_PROXY_HOPS=1                     # your nginx; add one per extra hop
INGEST_BIND=127.0.0.1:8080               # change if the port is taken
WEB_BIND=127.0.0.1:3000
```

Then build the images **on a workstation** and let the server pull them:

```bash
# on your workstation
make push                 # build both images and push to the registry

# on the server
make deploy               # pull, restart, and check /health and /login
```

The server never builds, for two reasons: `next build` needs about 2GB of
memory, and pulling a built image beats installing hundreds of packages over
whatever link the server has. `make help` lists the rest; `TAG=release make push`
tags a release. The registry and project default to
`registry.leviathan.systems/logerhub` and are overridable:
`make push REGISTRY=… PROJECT=…`.

If you would rather build on the server anyway:

```bash
docker compose up -d --build
```

The containers publish to **loopback only** — nothing is exposed to the
internet until your proxy forwards to them.

Then point nginx at them. Copy `deploy/nginx.conf`, change `server_name` and
the certificate paths, and reload:

```bash
sudo cp deploy/nginx.conf /etc/nginx/sites-available/logerhub
sudo ln -s /etc/nginx/sites-available/logerhub /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
```

Three parts of that config are load-bearing, and the usual symptoms if they are
missing:

| Location | What it needs | If it is missing |
|---|---|---|
| `/v1/stream` | `Upgrade`/`Connection` headers, `proxy_read_timeout 3600s` | Your services reconnect every 60 seconds, forever |
| `/api/live` | `proxy_buffering off`, `gzip off` | Live tail shows nothing and looks broken |
| everything | `X-Forwarded-For` via `$proxy_add_x_forwarded_for` | Per-key IP allowlists match the proxy, not the caller |

`TRUSTED_PROXY_HOPS` must equal the number of proxies in front. One nginx is
`1`; nginx behind Cloudflare is `2`. The gateway reads the client address that
many entries from the right of `X-Forwarded-For`, so a wrong number means the
IP allowlist checks the wrong address.

Create your login and one key per service:

**On first start the gateway creates `admin` / `admin`** and says so in its logs.
Log in with it and the console serves nothing but a change-password screen until
you replace it — no page, no data, no API key.

That default is a real exposure for as long as it lasts: anyone who reaches the
console before you do can set the password themselves. So log in immediately
after the first `make deploy`, or set `BOOTSTRAP_ADMIN=off` in `.env` and create
the account by hand, below.

```bash
docker compose logs ingest | grep bootstrapped
```

### Creating accounts by hand

The operator password is read from stdin, never from the command line, so it
stays out of your shell history and out of `/proc` where any other process on
the host could read it. Note `exec -T`, which is what passes stdin through:

```bash
# Type it when prompted:
docker compose exec -e LOGGUBER_DB=/data/logguber.db ingest \
  node --experimental-strip-types apps/ingest/src/seed.ts operator you@example.com

# Or pipe it, if you are scripting (minimum 12 characters):
printf %s "$PASSWORD" | docker compose exec -T -e LOGGUBER_DB=/data/logguber.db ingest \
  node --experimental-strip-types apps/ingest/src/seed.ts operator you@example.com
```

Then one key per service. The environments are required — a key with no
environment scope may write any environment name, and each distinct name
becomes another Loki stream:

```bash
docker compose exec -T -e LOGGUBER_DB=/data/logguber.db ingest \
  node --experimental-strip-types apps/ingest/src/seed.ts key office-api office-api prod
```

Each key's secret prints once; only its hash is stored. Repeat per service, and
list them later with `… seed.ts list`.

Or create keys in the console, under **API Keys** — same minting, same scope
rules, and the secret is shown once there too. That does mean it passes through
a browser, which the CLI avoided; it is the same bargain GitHub and Stripe make,
and worth it so a key can be issued without shell access to the gateway.

### If you would rather not run a proxy

Caddy is included and will get certificates automatically:

```bash
echo 'LOGGUBER_DOMAIN=logs.example.com' >> .env
docker compose --profile tls up -d
```

It publishes 80 and 443 and handles everything above for you. Skip it entirely
when your own nginx is in front — it is off by default.

### What runs where

| Service | Port | Reachable from |
|---|---|---|
| caddy | 80, 443 | the internet |
| web (console) | 3000 | caddy only |
| ingest (gateway) | 8080 | caddy only, on `/v1/*` and `/health` |
| loki | 3100 | gateway and console only |

Your services connect to `wss://<your domain>/v1/stream`. The console is on the
same domain, so there is one certificate and no CORS.

### If a login works but actions fail

Symptom: pages load, then changing the password or creating a key fails, and
`docker compose logs web` shows `Error: unauthorised`.

The session cookie is marked `Secure`, so the browser only sends it back over
HTTPS. Browsers make an exception for `localhost`, which is why this does not
show up in local testing — but on a domain or an IP over plain HTTP the page
renders and the action then arrives with no cookie.

Either reach the console over HTTPS (what `deploy/nginx.conf` is for), or, if
you knowingly run it without TLS on a trusted network:

```bash
echo 'COOKIE_INSECURE=1' >> .env
docker compose up -d --force-recreate web
docker compose exec web printenv COOKIE_INSECURE   # must print 1
```

That sends the session cookie in clear text, so it is only reasonable where
nothing untrusted can see the traffic. The `printenv` check is worth doing: only
variables named in a service's `environment:` block reach the container, so a
new one added to `.env` alone silently does nothing.

### If the build stalls

The symptom is `pnpm install` sitting at `Progress: resolved 1, reused 0,
downloaded 0, added 0` for minutes. The build is waiting on the npm registry,
not working. Three causes, in the order they are worth checking:

```bash
# 1. Can a container reach the registry at all, and how fast?
docker run --rm node:24-alpine \
  sh -c 'time wget -qO- https://registry.npmjs.org/ws > /dev/null'

# 2. What does DNS answer with? An IPv6-only answer on a host with no IPv6
#    route is the usual cause: every connection waits for a timeout first.
docker run --rm node:24-alpine nslookup registry.npmjs.org

# 3. Is there a proxy the build needs to know about?
docker run --rm -e HTTP_PROXY -e HTTPS_PROXY node:24-alpine env | grep -i proxy
```

The Dockerfiles already pass `--dns-result-order=ipv4first`, which fixes the
IPv6 case, and keep the pnpm store on a build cache mount so a rebuild reuses
what it already downloaded. If a proxy is in play, pass it to the build:

```bash
docker compose build --build-arg HTTP_PROXY="$HTTP_PROXY" \
                     --build-arg HTTPS_PROXY="$HTTPS_PROXY"
```

Both services build at once, each installing its own dependencies, so a slow
link is hit twice in parallel. `docker compose build ingest` then
`docker compose build web` is slower overall but easier to watch.

### Checking it works

```bash
curl https://<your domain>/health

curl -X POST https://<your domain>/v1/logs \
  -H "authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"batch_id":"test-1","service":"office-api","env":"prod","entries":[
       {"ts":"2026-11-24T09:51:02.124Z","level":"info","msg":"hello"}]}'
```

A `202 {"accepted":1}` means the whole path works: auth, scope check, counters
and the Loki write.

### Updating

```bash
# on your workstation
git pull && make push

# on the server
git pull && make deploy
```

The server still needs `git pull`: the compose file, Loki's config and the nginx
config are read from the checkout, not from the images.

Building on the server instead is `git pull && docker compose up -d --build`,
which needs ~2GB free for `next build` — it is killed by the OOM killer below
about 1.5GB, and the symptom is `failed to execute bake: signal: killed` right
after "Creating an optimized production build".

The SQLite store and Loki's chunks live in named volumes, so they survive a
rebuild. Back up by copying the `store` volume — it is one file.

### Keeping it on one host

The gateway and the console share one SQLite file, so they must stay on the same
machine. That is a deliberate ceiling, not an oversight: it keeps the deployment
to four containers and one file to back up. Splitting them across machines — or
putting that file on NFS, which breaks SQLite's locking — means moving to
Postgres first. All database access sits behind one thin module so that swap is
contained.

## Developing

```bash
pnpm install
docker run -d --name loki -p 3100:3100 \
  -v "$PWD/deploy/loki.yaml:/etc/loki/loki.yaml:ro" grafana/loki:3.7.5 -config.file=/etc/loki/loki.yaml

pnpm --filter @logguber/ingest dev     # gateway on 8080
pnpm --filter @logguber/web dev        # console on 3000
node traffic.mjs                       # optional: simulated traffic
```

### Two package managers, on purpose

Development installs with **pnpm**; the Docker images install with **npm**, which
ships inside the node image and so needs nothing downloaded before the install
can start.

There is one source of truth for dependency *ranges*: workspace siblings are
declared as a plain `*`, because npm rejects `workspace:*` outright
(`EUNSUPPORTEDPROTOCOL`), and `linkWorkspacePackages: true` in
`pnpm-workspace.yaml` makes pnpm resolve `*` to the local package instead of
fetching it from the registry. The root manifest carries the `workspaces` field
npm needs; pnpm reads the yaml and ignores it.

Only the lockfiles differ, so **after changing any dependency, regenerate both**:

```bash
node scripts/relock.mjs     # then: pnpm test
```

`pnpm test` fails if the two disagree in a way that matters, so forgetting this
is caught rather than shipped. One divergence is expected and allowed: pnpm 11
holds back packages published in the last day or two as supply-chain protection
and npm has no equivalent, so npm sits a patch ahead on a few packages. What the
check refuses is npm resolving something **older** than the tests use, or more
than `COOLDOWN_ALLOWANCE` packages differing — both mean a manifest changed and
only one lockfile was regenerated.

That lag is the real cost of this split, and it points the wrong way: the images
can install a release pnpm is still holding back. `deploy/*.Dockerfile` carries
the same note.

### In your Express service

```js
import { createLogger } from '@leviathan.systems/logerhub-client'

const log = createLogger({
  url: process.env.LOGGUBER_URL,   // wss://logs.example.com/v1/stream
  apiKey: process.env.LOGGUBER_KEY,
  service: 'public-api',
  env: process.env.NODE_ENV,
  spool: { dir: '/var/lib/logguber' },
})

app.use(log.expressMiddleware({
  resolveDims: (req) => ({
    company_id: req.auth?.companyId,
    user_id: req.auth?.userId,
    api_key_id: req.auth?.keyId,
  }),
  ignore: (req) => req.path === '/health',
}))

process.on('SIGTERM', () => log.close())
```

Every entry carries an `instance` dimension, so the console can answer which
host or container a line came from and which replica has gone quiet. It defaults
to the machine's hostname — inside a container, its id. Name it yourself, or
turn it off:

```js
createLogger({ ...opts, instance: process.env.POD_NAME })  // name it
createLogger({ ...opts, instance: false })                 // send nothing
```

A hostname can identify a machine, and on a single-host deployment it tells you
nothing you did not already know, which is the case for `false`. It is sent but
deliberately not printed on the local terminal lines: that output is already
coming from one instance, so stamping its name on every line is noise — and it
would put the machine's name into any pasted log or screenshot.

### In your MCP server

```js
server.setRequestHandler(CallToolRequestSchema, log.wrapMcpTool(
  'search_issues',
  async (req) => doSearch(req.params.arguments),
  { server: 'atlas-tools' },
))
```

One `kind: 'mcp'` entry per tool call — tool, arguments, result, duration, outcome —
with its own tabs in the inspector and `kind:mcp` / `tool:search_issues` in the query
bar. `wrapMcpClient` records it from the other end: the tools an agent used. No MCP
SDK is involved; it wraps your own function, so a hand-rolled server works the same.

On a stdio MCP server, pass `console: { output: 'stderr' }` — stdout is the protocol
stream.

For Python, `pip install logerhub-client` and see `packages/python-client/README.md`. It
covers standard log lines — levels, dimensions, metadata, task grouping — with the same
spool, backoff and redaction guarantees. HTTP request, MCP and WebSocket logging are the
TypeScript client only.

`packages/client/README.md` has the full option list, the redaction rules, and the
body-capture modes.

### Log levels, set from the console

On the **Services** page, **Log levels** sets per service what every host sends to
LogerHUB and what it prints. A level set there wins over the host's own settings
(`LOGERHUB_LEVEL`, `DEBUG`, the client's options), reaches connected clients within a
second (within 15 seconds if the gateway was restarting when you saved), and is given to
every later connection. "Set on the host" hands it back. It needs
`@leviathan.systems/logerhub-client` 0.7 or `logerhub-client` 0.6; older clients keep
their own levels. Because the console wins, it can also make hosts send debug lines they
were configured to keep: set it with that in mind.

### In front of your services: nginx, Apache, fail2ban

`packages/agent` is a small Rust binary that runs on each host. It ships reverse-proxy access
lines (`kind:proxy`) and fail2ban bans (`kind:ban`), which appear on the **Edge** and
**Bans** pages. It runs as two processes. `sink` reads the logs and has no network access.
`ship` sends to LogerHUB and can't read any log. A spool directory sits between them, so a
gateway outage costs delay, not lines. `ip:203.0.113.7` shows what one address did at the
edge and every ban it got, on every host. Setup is in `packages/agent/README.md`.

#### The world map and attacks

The **Edge** page opens with the attacks going on, then a live world map. The map shows
where visitors come from, the lines to the proxy that served each one, attackers in amber
and banned addresses in red. Below it are the top countries, and every site with the
backend behind it. The page refreshes every 10 seconds. `country:GB` and
`host:shop.example` work as search terms.

**Locations come from an IP database the gateway keeps itself.** No visitor address
leaves the server; only the database comes in.

| `GEOIP` (gateway) | What it does |
|---|---|
| `dbip` (default) | Downloads DB-IP's free City Lite database into `/data/geoip`, at startup and then once a day. A new file appears monthly. This is the gateway's only outbound connection. |
| `file:/path/to.mmdb` | Uses a database you supply and never downloads. Mount it into the container. A MaxMind GeoLite2-City file works too. |
| `off` | No lookups. Lines are stored without a location. |

The database costs about 130 MB of the gateway's memory. Lines stored before it loaded
have no location. The map credits "IP geolocation by DB-IP", which DB-IP's licence
(CC BY 4.0) requires.

**Six kinds of attack are detected from the store's own counts**, over every line rather
than a sample:

| Kind | Fires when | Setting (web), default |
|---|---|---|
| Flood | one address sends more than N requests a minute, and more than F times its own average over the hour before | `EDGE_FLOOD_PER_MIN=300`, `EDGE_FLOOD_FACTOR=10` |
| Flood (network) | one /24 (IPv4) or /64 (IPv6) passes the same N, from at least 10 addresses | `EDGE_NETWORK_MIN_ADDRESSES=10` |
| Scanning | 50 or more 404s in 5 minutes, or 3 requests to paths like `/.env`, `/.git/` or `/wp-login.php` | `EDGE_SCAN_404=50`, `EDGE_PROBE_PATHS` |
| Password guessing | 20 or more 401/403 answers on one path in 5 minutes | `EDGE_GUESS_AUTH=20` |
| Throttled | 50 or more 429s, or nginx's own 503s, in 5 minutes | `EDGE_THROTTLED=50` |
| fail2ban attempts | 5 or more matched attempts for one address in one jail in 15 minutes | `EDGE_ATTEMPTS=5` |

A flood stays a flood while it stays over the limit, even once its own earlier minutes have
raised its average. The catch: a legitimate client that first appears at more than 300
requests a minute, such as a new integration or a load test, is listed as a flood until it
slows down. Put it in `EDGE_IGNORE_CIDRS`. Anything over the limit × factor (3,000 a minute by default) is
always a flood. A slower flood that was already running more than an hour before the
page's window has raised its own average to match, so it isn't listed until it speeds up.

An address attacking two or more proxies is marked **across the fleet**. An address sending
100 requests in 5 minutes to each of two proxies is listed even with no other signal
(`EDGE_FLEET_MIN=100`). Private addresses are never attackers, and nor are the networks you
list in `EDGE_IGNORE_CIDRS`, such as your own monitors.

**Each attack is going on, banned, or stopped.** It is stopped once its signal has been
quiet for `EDGE_QUIET_MIN=5` minutes. A ban turns an attack red only once the requests
stop. An address banned in a jail that doesn't block web traffic, such as `sshd`, and still
sending stays **going on**, with "banned in sshd at 10:42, still sending requests". The
page never reports an attack as handled while requests keep arriving.

What the page can't see: connection floods that never become a logged request (SYN floods,
slowloris). That needs the firewall. It also can't see `host` and `upstream` for Apache's
default `combined` format, which records neither.

The Edge page's queries group by visitor address. `deploy/loki.yaml` therefore raises Loki's
`max_query_series` from 1000 to 10000, so the counts stay exact during a big attack. If
Loki still refuses a query, only the section that needed it says "Too many addresses to
count exactly".

## The things worth knowing

**An outage costs delay, not logs.** When the gateway is unreachable the client
writes batches to a local SQLite file and replays them on reconnect, deleting each
only once the gateway acknowledges it. Claims expire after 60s so a process killed
mid-replay doesn't orphan its rows, and the gateway deduplicates on batch id so a
replay can't double-count your usage numbers.

**Secrets are redacted in your process, before anything is sent.** Headers are
captured by allowlist — anything not on the list is dropped, so a new auth header
can't leak by omission — and body keys matching `password`/`secret`/`token`/
`credential`/`apikey`/`privatekey` are replaced at any depth. Nothing redacted ever
reaches the network or the on-disk spool. One known limit: a key spelled with a
Unicode homoglyph is not matched.

**Request bodies are captured only for errors** by default. A metadata-only line is
a few hundred bytes; the same line with request and response bodies is kilobytes.
`always` is one config line away if you want it.

**Usage is counted at ingest, not queried from logs.** Loki has no index on company
or user, so a 30-day usage chart would otherwise scan 30 days of logs on every page
load. Counters are stored per hour per hierarchy prefix, which also means they
survive after the raw logs age out — errors are kept 90 days, routine traffic 14.

**The drill-down hierarchy is configurable.** `service → company → user` by default,
editable in Admin. Only `service` is a Loki label; everything else is structured
metadata, which is why adding a level is cheap and doesn't need a migration. A new
level starts recording from the moment you add it; older lines show `unknown`.

**Live tail is actually live.** The gateway fans each accepted line out to the
console before pushing to Loki, because Loki's own tail endpoint lags by design.

## Checks

```bash
pnpm vitest run                      # 294 tests, the client package
node apps/ingest/smoke.mjs           # client -> gateway -> Loki, usage counters, live fan-out
node verify.mjs                      # the whole stack, every console page over HTTP
make agent-test                      # the edge agent's own suite (cargo)
```

`smoke.mjs` and `verify.mjs` stand up a fake Loki, so they run without Docker.

## Design and decisions

`docs/superpowers/specs/2026-11-23-logguber-design.md` is the design, including the
trade-offs that were taken deliberately and the limits that were accepted rather
than fixed.
