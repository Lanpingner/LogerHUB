# Edge and bans — design

**Status:** approved · **Date:** 2026-12-29

## Intent

See what happens *in front of* a service, not only inside it: the reverse proxy's view of
traffic (nginx, Apache), and fail2ban's view of who is being banned, by which host and
jail. Across several installs, because one attacker working through a fleet is invisible
to any single fail2ban.

## Decided

- **A separate small agent**, `logerhub-agent`, not part of the client library. The
  client is a library apps import; the agent is something an operator installs, with its
  own lifecycle and permissions.
- **Rust, one static binary** — the operator's call, for something dropped onto many
  hosts: one file, no interpreter, small memory.
- **Two processes per host, from that one binary: `sink` and `ship`**, joined by a spool
  directory. Details below.
- **Proxy lines are their own kind**, `proxy`, with an Edge page. Never counted as
  requests, so a service behind nginx that also logs through the middleware is not
  counted twice.
- **fail2ban ships Ban and Unban always; `Found` (each matched attempt) only behind a
  flag**, because an internet-facing host can produce thousands an hour.
- **Events are pushed where the source can push** (nginx syslog, Apache piped log,
  fail2ban action); **tailing a file stays as the fallback** that needs no change to the
  proxy's config.

## Approaches considered

| | How | Verdict |
|---|---|---|
| Vector / Promtail | Existing shipper, writes to Loki | Ruled out: bypasses the gateway, and with it auth, usage counters, redaction and the observed source IP |
| One agent process | Inputs, spool and network sender in one daemon | Works, but when it restarts (upgrade, new key, main unreachable) nginx's syslog lines are dropped, and the process that reads `/var/log` also holds the API key and the network |
| **`sink` + `ship`, one binary** | `sink` receives and writes the spool, `ship` drains it to main | **Chosen.** `sink` has no network and no key, so it stays up and keeps accepting while `ship` restarts. The two run as different users, so neither has the other's access |
| `sink` → `ship` over a socket | Same split, joined by a socket | Ruled out: `sink` would have to buffer while `ship` is down, which is the problem the split removes. The spool directory is already a durable queue |

## Non-goals (this round)

- GeoIP or reverse-DNS enrichment of banned IPs. The `ip` field is promoted now so
  enrichment can key on it later.
- Acting on bans — LogerHUB observes, it does not block.
- Error logs (`error.log`) for nginx/Apache. Access logs first.
- Windows, macOS. Linux only.

## The binary

```
logerhub-agent sink  --config /etc/logerhub-agent/sink.toml    # daemon
logerhub-agent ship  --config /etc/logerhub-agent/ship.toml    # daemon
logerhub-agent pipe  --source <name> --config …/sink.toml      # Apache CustomLog target
logerhub-agent ban   --jail <jail> --ip <ip> --action ban|unban [--restored]   # fail2ban action
logerhub-agent ban sync                                        # snapshot current bans, once
```

A Cargo crate at `packages/agent/`.

**Third implementation of the wire protocol**, after the TypeScript and Python clients —
stated, not hidden. Only `ship` speaks it. It is held to the other two by a `cargo test`
that reads `packages/shared/src/protocol.ts` and `packages/client/src/redact.ts` and
fails when the constants drift, the same way Python is held. The small subset only: no
console, no middleware, no MCP or WebSocket instrumentation.

**Sync, on std threads**, no async runtime: a few inputs and one socket do not need tokio.

**No C dependencies**, so the release build is fully static against musl and runs on any
Linux. TLS is `rustls` with bundled roots, not OpenSSL. The spool is files, not SQLite.
fail2ban's own SQLite database is not read (that would need SQLite); current bans come
from `fail2ban-client` instead (below). Development uses the glibc target; the static
build needs `rustup target add x86_64-unknown-linux-musl`, left to the operator.

## The spool — the boundary between the two

`/var/spool/logerhub-agent/`, mode `2770`, group `logerhub`, so every file written into
it inherits that group whoever wrote it (`sink`, `pipe` started by Apache as root, `ban`
run by fail2ban as root).

- **Writers** (`sink`, `pipe`, `ban`) write **entries already shaped for the wire** —
  kind, service, level, message, meta, timestamp — as one JSON-lines file per flush, to a
  dot-prefixed temporary name, then `fsync` and rename to
  `<unix-ms>-<pid>-<seq>.jsonl`, mode `0640`. A crash leaves the whole file or nothing;
  `ship` ignores dot-files and removes any older than an hour.
- **Redaction happens in the writer**, before disk, so a secret in a query string never
  lands in the spool.
- **`ship` reads the oldest files first**, groups their entries by `service` (a Loki
  stream label, fixed per connection, so one connection per service), sends them in
  batches, and **deletes a file only once every entry in it is acked**.
- **Bounded:** `ship` prunes oldest-first past a byte budget (default 256 MiB) and an
  age (default 7 days), and reports what it pruned as `droppedSinceLast`, like the
  clients.
- Writers flush at most every second or every 500 entries, whichever is first.

## `sink`

```toml
spool = "/var/spool/logerhub-agent"
state = "/var/lib/logerhub-agent/sink-state.json"
env = "prod"

[[source]]
name = "nginx"
kind = "nginx"              # nginx | apache | fail2ban
input = "syslog"            # syslog | file
socket = "/run/logerhub-agent/syslog.sock"
service = "edge-nginx"
format = "json"             # combined | json

[[source]]
name = "apache"
kind = "apache"
input = "pipe"              # fed by `logerhub-agent pipe --source apache`
service = "edge-apache"
format = "combined"

[[source]]
name = "fail2ban-attempts"
kind = "fail2ban"
input = "file"
path = "/var/log/fail2ban.log"
service = "fail2ban"
attempts = true             # ship `Found` lines; Ban/Unban already come from the action
```

One thread per source. A source that cannot be read or bound is reported and retried; it
never stops the others.

### Inputs

| Input | Source config | Notes |
|---|---|---|
| **syslog** (nginx) | `access_log syslog:server=unix:/run/logerhub-agent/syslog.sock,tag=nginx logerhub;` | Unix datagram socket, mode `0660`, group `logerhub-in`; the nginx user is added to that group. The RFC 3164 header is stripped and the message parsed like a file line. |
| **pipe** (Apache) | `CustomLog "\|/usr/local/bin/logerhub-agent pipe --source apache --config /etc/logerhub-agent/sink.toml" combined` | Apache starts it and restarts it if it dies. Reads stdin, writes the spool directly — does not go through `sink`, so it works even when `sink` is down. |
| **file** (any) | a path | The fallback: no proxy config change. Follows rotation like `tail -F` (new inode or shrink → reopen), polls every 250 ms, holds a partial last line until its newline. Offsets (inode + byte) persist in `state` after the spool file is renamed in — durability is local now, so no waiting on acks. **First run starts at the end**; `--from-start` for a deliberate backfill. |

### Parsing

| Source | Format | Gives |
|---|---|---|
| nginx / Apache | `combined` (both defaults) | ip, method, path, query, status, bytes, referer, user agent, time |
| nginx | `json`, with the documented `log_format` | all the above plus **duration**, **upstream**, upstream time, host |
| fail2ban | its log | `Found` attempts: jail, ip, time (Ban/Unban lines in the log are ignored when the action is in use — see below) |

**The default `combined` format has no request duration and no upstream** — measured
against a real access log on this machine. Latency on the Edge page needs one line in
`nginx.conf`, shipped in the README:

```nginx
log_format logerhub escape=json '{"ts":"$time_iso8601","ip":"$remote_addr",'
  '"method":"$request_method","uri":"$request_uri","status":$status,'
  '"bytes":$body_bytes_sent,"rt":$request_time,"up":"$upstream_addr",'
  '"urt":"$upstream_response_time","host":"$host","ref":"$http_referer","ua":"$http_user_agent"}';
```

A line that does not parse is shipped as a plain line rather than dropped, so a format
mismatch shows up as wrong-looking entries instead of silence.

**Redaction:** the query string goes through the same two passes the HTTP middleware
applies — by key and by url value — because a proxy log is where `?token=` lands most
often. Referer gets the same url scrub. User agent is kept.

## fail2ban

**Ban and Unban come from a fail2ban action**, not the log: exact jail and IP, nothing
to parse, unaffected by changes to fail2ban's log wording.

```ini
# /etc/fail2ban/action.d/logerhub.conf
[Definition]
actionban   = /usr/local/bin/logerhub-agent ban --jail <name> --ip <ip> --action ban --restored <restored>
actionunban = /usr/local/bin/logerhub-agent ban --jail <name> --ip <ip> --action unban
```

Added once in `jail.local` `[DEFAULT]` alongside the existing ban action. `ban` writes
one spool file and exits; it needs no running daemon. fail2ban runs actions as root, and
the spool's setgid group makes the file readable by `ship`.

**Current bans on install:** when fail2ban restarts it re-runs `actionban` for bans it
restores, with `restored=1`, so those arrive on their own. For bans already in force when
the agent is first installed, `sudo logerhub-agent ban sync` runs
`fail2ban-client banned` once and writes each as a `ban` with `restored: true`. Not
reading fail2ban's SQLite file keeps the binary free of C.

**`Found` attempts** only exist in the log, so they come from a `file` source on
`fail2ban.log` with `attempts = true`.

## `ship`

```toml
url = "wss://loghub.example.com/v1/stream"
api_key = "lgb_…"           # or LOGERHUB_API_KEY
spool = "/var/spool/logerhub-agent"
instance = "web-01"         # default: hostname
```

Connect, hello, batch, ack/nack, backoff with jitter, the gateway's close codes
(4401/4403/4429 stop or back off as the clients do). The only process with the key and
the network.

## Running them

Two systemd units, shipped with the crate:

| | `logerhub-sink.service` | `logerhub-ship.service` |
|---|---|---|
| User | `logerhub-sink`, groups `logerhub`, `adm` | `logerhub-ship`, group `logerhub` |
| Can read | `/var/log` (for `file` sources) | the spool only (`InaccessiblePaths=/var/log`) |
| Network | none: `RestrictAddressFamilies=AF_UNIX`, `IPAddressDeny=any` | outbound to main |
| Holds | nothing secret | the API key (`ship.toml`, `0600`) |

So a compromised `sink` cannot reach the network or the key, and a compromised `ship`
cannot read logs. `ship` can be restarted, upgraded or left waiting on an unreachable
main while `sink`, `pipe` and `ban` keep writing to disk.

## The wire

Two new kinds, added to the closed set in `packages/shared` and therefore to the drift
tests:

- **`proxy`** — `meta.proxy = { server, method, path, status, bytes, duration_ms,
  upstream, upstream_ms, host, ip, ua, referer }`.
  Promoted: `server, method, path, status, duration_ms, upstream, ip`.
- **`ban`** — `meta.ban = { action, jail, ip, restored }`. `action` is `ban`, `unban` or
  `found`. Promoted: `action, jail, ip`.

`path`, `status`, `method` and `duration_ms` repeat names already used for `request`, so
`status:>=500` and `duration:>1000` reach proxy lines without new terms. `ip` is new and
shared by both, so `ip:203.0.113.7` returns everything one address did at the edge and
every ban it earned — the query the Bans page links into.

New query fields: `ip`, `jail`, `action`. No usage counter column for either kind: proxy
volume is already counted as lines, and bans are rare.

## The console

**Edge** — per host and service: requests, status mix, 5xx from the upstream (the app
being down, as seen from outside it), top client IPs, top user agents, latency when the
JSON format is in use and a plain "not reported" when it is not.

**Bans** — currently banned (latest action per instance + jail + ip is `ban`), bans per
jail over time, and **repeat offenders**: one IP banned on several hosts, the fleet-wide
view no single fail2ban has. Each IP links to `ip:<addr>` across proxy lines and bans.

## Verification

- `cargo test`: each parser against real-shaped lines, including ones that must not
  parse; the syslog header strip; the tailer against rotation by rename, by truncation, a
  partial last line, and a restart mid-file; spool writers against a crash mid-write
  (dot-file left behind, never read); `ship` deleting a file only after all its entries
  are acked, and pruning by bytes and age.
- The drift tests grow the two kinds, and gain a Rust leg reading the same TypeScript.
- `verify.mjs`: `sink` (file and syslog inputs), `ban`, and `ship` run against the real
  gateway; `ship` is stopped while `sink` keeps writing, then restarted, and nothing is
  lost; the Edge and Bans APIs are asserted, including a repeat offender across two
  `instance`s.

## For the operator

- `cargo build --release --target x86_64-unknown-linux-musl` once, copy the binary to
  every host as `/usr/local/bin/logerhub-agent`.
- Create users `logerhub-sink`, `logerhub-ship`, groups `logerhub`, `logerhub-in`; add
  the nginx user to `logerhub-in`. The README gives the exact commands.
- Run `sudo logerhub-agent ban sync` once after adding the fail2ban action.
- Scope the API key to the agent's own services, `edge-*` and `fail2ban`, so a
  compromised host cannot write as an application.
