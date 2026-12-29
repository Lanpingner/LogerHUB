# logerhub-agent

Sends what happens in front of your services to LogerHUB: reverse-proxy access lines
(nginx, Apache) and fail2ban bans. It is one static binary that runs as two processes:

```
nginx ──syslog──┐
apache ──pipe───┤
fail2ban action ┼─► logerhub-agent sink ──► /var/spool/logerhub-agent/ ──► logerhub-agent ship ──► LogerHUB
log files ──────┘       (no network)          (one file per flush)         (key + network)
```

- **`sink`** receives lines, parses them, redacts them and writes them to the spool. It has
  no network access and no API key.
- **`ship`** sends the spool to the gateway and deletes each file once it is acknowledged.
  It is the only part with the key, and it cannot read any log.
- **`pipe`** is an Apache `CustomLog` target, and **`ban`** is a fail2ban action. Both write
  to the spool directly, so they keep working while `sink` is down.

When `ship` is stopped, upgraded, or can't reach LogerHUB, lines wait in the spool. Nothing
is lost until the spool's budget runs out (256 MiB or 7 days by default); after that the
oldest lines are pruned, and the next batch reports how many.

In the console, proxy lines show up on **Edge** and bans on **Bans**. Search with
`ip:203.0.113.7` to see everything one address did at the edge, and every ban it got.
The Edge page also shows a world map and the attacks going on. That part needs nothing
from the agent: the gateway looks visitors up. The root README's "The world map and
attacks" has the settings. Locations need the visitor's address, and only the JSON
`log_format` below records the site (`host`) and backend (`upstream`) for the map's
"Sites and backends".

## Build

```bash
rustup target add x86_64-unknown-linux-musl   # once
make agent-static
```

That gives a binary with no runtime dependencies at
`packages/agent/target/x86_64-unknown-linux-musl/release/logerhub-agent`. Build it once and
copy it to every host as `/usr/local/bin/logerhub-agent`. The build needs `clang`, which
compiles the C and assembly bundled by `ring` (the TLS crypto). Nothing is linked at run
time.

## Install on a host

### 1. Users, groups and directories

```bash
sudo groupadd --system logerhub          # the spool's group
sudo groupadd --system logerhub-in       # may write to the syslog socket
sudo useradd --system --no-create-home --shell /usr/sbin/nologin \
  -g logerhub-in -G logerhub,adm logerhub-sink
sudo useradd --system --no-create-home --shell /usr/sbin/nologin \
  -g logerhub logerhub-ship
sudo usermod -aG logerhub-in www-data    # the user nginx runs as

sudo install -d -m 2770 -o logerhub-sink -g logerhub /var/spool/logerhub-agent
sudo install -d -m 0755 /etc/logerhub-agent
```

The spool must be mode `2770`. The setgid bit gives every file the `logerhub` group, whoever
wrote it: `sink`, or `pipe` and `ban` running as root. `ban` refuses to create a missing
spool, because one created by root would lock `sink` out of it.

### 2. A key

In the console, open **Keys** and create a key scoped to exactly the services the agent
writes, for example `edge-nginx`, `edge-apache` and `fail2ban`, in your environment. A key
scope is a list of names, not a pattern, so `edge-*` won't work. To add a service later, edit the key's services on the
console's **API Keys** page (the pencil beside them): the key and its secret stay the same. Scoping it this way means a
compromised host can't write as one of your applications.

### 3. Configs

```bash
sudo install -m 0644 examples/sink.toml /etc/logerhub-agent/sink.toml
sudo install -m 0600 -o logerhub-ship examples/ship.toml /etc/logerhub-agent/ship.toml
sudo $EDITOR /etc/logerhub-agent/ship.toml    # url, api_key
```

`sink.toml` lists the sources, and `examples/sink.toml` shows each kind. Unknown fields are
an error, not ignored, so a typo shows up at start-up.

### 4. nginx

To get latency on the Edge page, log in JSON. The default `combined` format has no request
time and no upstream:

```nginx
# in http { }
log_format logerhub escape=json '{"ts":"$time_iso8601","ip":"$remote_addr",'
  '"method":"$request_method","uri":"$request_uri","status":$status,'
  '"bytes":$body_bytes_sent,"rt":$request_time,"up":"$upstream_addr",'
  '"urt":"$upstream_response_time","host":"$host","ref":"$http_referer","ua":"$http_user_agent"}';

# next to your existing access_log, which you can keep
access_log syslog:server=unix:/run/logerhub-agent/syslog.sock,tag=nginx logerhub;
```

Use `format = "json"` for that source in `sink.toml`. If you keep `combined`, use
`format = "combined"`; the Edge page then shows latency as "not reported".

If you'd rather not touch nginx's config, tail the file instead with `input = "file"` and
`path = "/var/log/nginx/access.log"`.

### 5. Apache

```apache
CustomLog "|/usr/local/bin/logerhub-agent pipe --source apache --config /etc/logerhub-agent/sink.toml" combined
```

Apache starts the pipe and restarts it if it exits. The source named `apache` needs
`input = "pipe"` in `sink.toml`.

### 6. fail2ban

```bash
sudo install -m 0644 fail2ban/logerhub.conf /etc/fail2ban/action.d/logerhub.conf
```

In `/etc/fail2ban/jail.local`, add it next to the action you already use:

```ini
[DEFAULT]
action = %(action_)s
         logerhub
```

Then reload fail2ban and record the bans already in force:

```bash
sudo fail2ban-client reload
sudo logerhub-agent ban sync
```

The action only records. Your existing action still does the banning. When fail2ban
restarts, it re-applies bans it restores, and those arrive marked `restored`.

Matched attempts (`Found` lines) only exist in fail2ban's log, so they need a `file`
source on `/var/log/fail2ban.log` with `attempts = true`. A public host produces a lot of
them.

### 7. Start

```bash
sudo install -m 0644 systemd/logerhub-sink.service systemd/logerhub-ship.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now logerhub-sink logerhub-ship
journalctl -u logerhub-sink -u logerhub-ship -f
```

Each unit is sandboxed to its role. `sink` has no IP access at all
(`RestrictAddressFamilies=AF_UNIX`, `IPAddressDeny=any`). `ship` can't see `/var/log`
(`InaccessiblePaths`). If either one is compromised, it doesn't get the other's access.

## What is redacted

Before anything reaches the spool:

- Query parameters with secret-looking names (`token`, `password`, `api_key`, …, the same
  list as the client libraries) become `[redacted]`.
- URL values lose their userinfo, query and fragment. A JSON value is parsed and redacted
  at every depth.
- The referer is cut to scheme, host and path.
- A line no parser understands is still shipped, so a format mismatch shows up instead of
  disappearing. Every query, fragment and userinfo in it is removed first.

When the agent can't redact something with confidence, such as JSON it can't parse or
nesting past 32 levels, it ships `[unredactable]`, never the raw value.

## Files

| | |
|---|---|
| `/usr/local/bin/logerhub-agent` | the binary |
| `/etc/logerhub-agent/sink.toml` | sources, spool, env (`0644`) |
| `/etc/logerhub-agent/ship.toml` | gateway url and API key (`0600`, `logerhub-ship`) |
| `/var/spool/logerhub-agent/` | the spool (`2770`, group `logerhub`) |
| `/var/lib/logerhub-agent/sink-state.json` | how far each tailed file has been read |
| `/run/logerhub-agent/syslog.sock` | nginx's syslog target (`0660`, group `logerhub-in`) |
