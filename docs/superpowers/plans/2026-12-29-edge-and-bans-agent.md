# Edge and bans agent Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ship nginx/Apache access lines and fail2ban bans into LogerHUB through a Rust agent (`sink` writes a local spool, `ship` drains it to the gateway), and show them on new Edge and Bans pages.

**Architecture:** One Cargo crate, `packages/agent`, one binary with subcommands `sink`, `ship`, `pipe`, `ban`. Writers (`sink`, `pipe`, `ban`) parse and redact, then write wire-shaped entries as JSON-lines files into a setgid spool directory; `ship` is the only process with the network and the key. The TypeScript side gains two kinds (`proxy`, `ban`), their promoted fields, three query fields, and two pages built like the WebSockets page (client-side aggregation over `/api/search`).

**Tech Stack:** Rust 1.96 (std threads, no tokio), `serde`/`serde_json`, `toml`, `tungstenite` + `rustls` (`ring` provider, `webpki-roots`), `time`, `unicode-normalization`, `regex`; TypeScript/vitest for shared/ingest/web; `verify.mjs` end to end.

**Spec:** `docs/superpowers/specs/2026-12-28-edge-and-bans-design.md`

## Global Constraints

- Binary name `logerhub-agent`; crate at `packages/agent/`; subcommands `sink`, `ship`, `pipe --source <name>`, `ban --jail <jail> --ip <ip> --action ban|unban [--restored <0|1>]`, `ban sync`.
- No async runtime. No dependency that links a system C library (no OpenSSL, no SQLite). **Ruling:** `ring` compiles bundled C/asm through `cc`, so the musl build needs a C compiler (`CC_x86_64_unknown_linux_musl=clang`; clang is installed here). The binary is still fully static — cost if wrong: switch the TLS provider.
- Spool: mode `2770`, group `logerhub`; files `<unix-ms>-<pid>-<seq>.jsonl`, mode `0640`, written as a dot-prefixed temp name, `fsync`, rename. Dot-files older than 1 hour are removed by `ship`. Writers flush every 1 s or 500 entries, whichever is first.
- `ship` prunes oldest-first past 256 MiB (default) and 7 days (default); deletes a file only when every entry in it is acked.
- Kinds: `proxy` → `meta.proxy = { server, method, path, status, bytes, duration_ms, upstream, upstream_ms, host, ip, ua, referer, query }`, promoted `server, method, path, status, duration_ms, upstream, ip`. `ban` → `meta.ban = { action, jail, ip, restored }`, `action` ∈ `ban|unban|found`, promoted `action, jail, ip`. (**Ruling:** `query` added as a redacted map, unpromoted — the spec says the query is parsed and redacted but names no field for it.)
- New query fields: `ip` (label `ip`), `jail` (label `jail`), `action` (label `action`).
- No usage-counter changes: `proxy` and `ban` lines are never counted as requests.
- File input: poll 250 ms; first run starts at end; `--from-start` backfills; offsets persist after the spool file is renamed in.
- Syslog socket default `/run/logerhub-agent/syslog.sock`, unix datagram, mode `0660`.
- Unparseable lines are shipped as plain `info` lines with no kind, never dropped.
- Redaction: query keys by the client's key rules (`DEFAULT_REDACT_KEYS` exact + `SECRET_SUBSTRINGS` substring, after `normaliseKey`), query values and referer through the url scrub. Redacted value `[redacted]`.
- The gateway's `service_scope` is an exact list, not a glob. **Ruling:** docs say "scope the key to `edge-nginx`, `edge-apache`, `fail2ban`" instead of the spec's `edge-*` — cost if wrong: none, a wildcard would need gateway work the spec did not ask for.

## Review Focus

1. **A rotated file loses no lines and duplicates none** — rename-rotation while lines are still being appended to the old inode: the tailer drains the old file to EOF before switching. Test in Task 5.
2. **`ship` killed between send and ack** re-sends that file on restart, and the gateway accepting a duplicate batch is tolerated (same entries twice is acceptable; losing them is not). Test in Task 8.
3. **A spool file one entry of which is not valid JSON** (disk corruption, a hand-edited file): `ship` skips that line, ships the rest, never wedges on the file. Test in Task 4.
4. **Two jails banning the same IP on one host, then one unbanning** — "currently banned" is per instance + jail + ip, so the IP is still listed under the other jail. Test in Task 9.
5. **A request path containing spaces or quotes in a combined line** (`"GET /a b HTTP/1.1"`, escaped `\"` in user agent): the parser still extracts status and ip, or falls back to a plain line — never a panic. Test in Task 3.

---

### Task 1: The two kinds, on the TypeScript side

**Files:**
- Modify: `packages/shared/src/protocol.ts` (`KINDS`, `META_SECTION`)
- Modify: `packages/shared/src/query.ts` (`FIELDS`: add `ip`, `jail`, `action`; `kind` help → `'request, mcp, ws, proxy or ban'`)
- Modify: `apps/ingest/src/loki.ts` (`METADATA_FROM_META`: `proxy`, `ban`)
- Modify: `apps/web/src/lib/types.ts`, `apps/web/src/lib/server-queries.ts` (`toRow`)
- Modify: `packages/python-client/src/logerhub/protocol.py` (`KINDS`)
- Test: `packages/shared/test/query.test.ts`, `apps/ingest/test/edge.test.ts` (new)

**Interfaces:**
- Produces: `KINDS = ['request', 'mcp', 'ws', 'proxy', 'ban']`; `META_SECTION.proxy = 'proxy'`, `META_SECTION.ban = 'ban'`; `LogRow` gains `ip?`, `jail?`, `banAction?`, `banRestored?`, `upstream?`, `proxyServer?`, `host?`, `ua?`, `referer?`, `upstreamMs?`. `ip` reads `meta.ip ?? proxy.ip ?? ban.ip`; `duration`, `status`, `method`, `path`, `bytes` fall back to `proxy.*` too.

- [ ] **Step 1: Failing tests.** In `edge.test.ts`: a `proxy` entry with `meta.proxy = { server:'nginx', method:'GET', path:'/x', status:502, duration_ms:12, upstream:'10.0.0.2:8080', ip:'203.0.113.7', ua:'curl' }` yields structured metadata containing exactly those promoted keys plus `kind:'proxy'` and **not** `ua`; a `ban` entry `{action:'ban', jail:'sshd', ip:'203.0.113.7', restored:false}` yields `action, jail, ip`; `rollupRows` over a proxy entry with status 500 counts 0 requests and 0 errors-as-requests. In `query.test.ts`: `ip:203.0.113.7` compiles to `| ip = "203.0.113.7"`, `jail:sshd` and `action:ban` likewise; `kind:proxy` parses with no issue.
- [ ] **Step 2:** `pnpm vitest run packages/shared apps/ingest` → the new tests FAIL.
- [ ] **Step 3: Implement.** Add the kinds, sections, promotions and fields with the exact names in Global Constraints. In `toRow`, read the two sections the way `ws` is read. Update Python `KINDS` so `test_ts_agreement.py` stays green.
- [ ] **Step 4:** `pnpm test && pnpm typecheck && make py-test` → all PASS (the existing `ws.test.ts` loop over `KINDS` now also covers the new kinds).
- [ ] **Step 5: Commit** `feat(shared): proxy and ban kinds, ip/jail/action fields`.

### Task 2: Crate skeleton, wire types, redaction, drift test

**Files:**
- Create: `packages/agent/Cargo.toml`, `packages/agent/src/main.rs`, `src/lib.rs`, `src/wire.rs`, `src/redact.rs`, `tests/ts_agreement.rs`
- Modify: `.gitignore` (`packages/agent/target/`), `Makefile` (`agent-test`: `cargo test --manifest-path packages/agent/Cargo.toml`; `agent-build`: `cargo build --release --manifest-path …`; `agent-static`: same with `--target x86_64-unknown-linux-musl`, `CC_x86_64_unknown_linux_musl=clang`)

**Interfaces:**
- Produces (`wire.rs`): `pub const LEVELS: [&str; 5]`, `pub const KINDS: [&str; 5]`, `pub struct Hello { max_entries_per_batch: usize, max_batch_bytes: usize, ack_window: usize }` with `Hello::DEFAULT = 500 / 1048576 / 8`; `#[derive(Serialize, Deserialize, Clone)] pub struct Entry { ts: String /* RFC 3339 UTC */, level: String, kind: Option<String>, msg: String, dims: BTreeMap<String,String>, meta: serde_json::Value, }` — **Ruling:** the spool line is `{"service": …, "env": …, "entry": Entry}` so the connection's `service` and `env` travel beside, not inside, the wire entry. `pub struct SpoolLine { service: String, env: String, entry: Entry }`.
- Produces (`redact.rs`): `pub const DEFAULT_REDACT_KEYS: &[&str]`, `pub const SECRET_SUBSTRINGS: &[&str]`, `pub fn normalise_key(&str) -> String` (NFKC, lowercase, ASCII alphanumerics only — as Python `redact.normalise_key`), `pub fn is_secret_key(&str) -> bool`, `pub fn scrub_url(&str) -> Option<String>` (http(s) url with query, fragment or userinfo → `scheme://host[:port]/path`; else `None`), `pub fn redact_query(raw: &str) -> serde_json::Map` (percent-decoded; secret keys → `"[redacted]"`; other values through `scrub_url`; repeated key → array).

- [ ] **Step 1: Failing tests.** `tests/ts_agreement.rs` reads `../shared/src/protocol.ts` and `../client/src/redact.ts` (port the regex reader from `packages/python-client/tests/ts_source.py`) and asserts `LEVELS`, `KINDS` (order included), `HELLO_DEFAULTS`, `DEFAULT_REDACT_KEYS`, `SECRET_SUBSTRINGS` equal the Rust constants. Unit tests: `normalise_key("API-KEY") == "apikey"`, `normalise_key("ＡＰＩ_ＫＥＹ") == "apikey"`; `redact_query("token=abc&page=2&next=https://x.io/a?sig=1")` → `{"token":"[redacted]","page":"2","next":"https://x.io/a"}`; `redact_query("a=1&a=2")` → `{"a":["1","2"]}`.
- [ ] **Step 2:** `make agent-test` → FAIL (constants missing).
- [ ] **Step 3: Implement.** `main.rs` parses subcommands by hand (no clap) and prints usage on anything else, exit 2.
- [ ] **Step 4:** `make agent-test` → PASS.
- [ ] **Step 5: Commit** `feat(agent): crate, wire types, redaction held to the TypeScript`.

### Task 3: Parsers

**Files:**
- Create: `packages/agent/src/parse/{mod,combined,nginx_json,fail2ban,syslog}.rs`

**Interfaces:**
- Consumes: `Entry`, `redact_query`, `scrub_url`.
- Produces: `pub enum SourceKind { Nginx, Apache, Fail2ban }`, `pub enum Format { Combined, Json }`, `pub fn parse_line(kind: SourceKind, format: Format, line: &str, ctx: &ParseCtx) -> Entry` where `ParseCtx { env: String, local_offset: time::UtcOffset, attempts: bool }` — returns `Option<Entry>` only for fail2ban (`None` for lines that are neither `Found` with attempts on, nor anything else worth shipping: **Ruling:** fail2ban lines that are not `Found` are skipped, since Ban/Unban come from the action and the rest is fail2ban's own chatter). Proxy: never `None`; unparsed → plain entry, `kind: None`, `msg` = the raw line. `pub fn strip_syslog(datagram: &str) -> &str`.
- Level mapping: proxy status ≥500 → `error`, ≥400 → `warn`, else `info`; ban `ban` → `warn`, `unban`/`found` → `info`.
- Messages: proxy `"{method} {path} {status}"`; ban `"{Action} {ip} [{jail}]"` (`Ban`, `Unban`, `Found`).
- `server` = `"nginx"` or `"apache"`. Time: combined `[29/Dec/2026:10:01:02 +0100]` → UTC RFC 3339; nginx JSON `ts` is ISO 8601 with offset; fail2ban `2026-12-29 10:01:02,123` is local time, converted with `ctx.local_offset` (read once at startup, before threads; UTC if unavailable).
- nginx JSON: `rt` seconds → `duration_ms` (×1000, rounded); `urt` may be `"-"`, empty, or `"0.010, 0.020"` (retries) → `upstream_ms` = sum; `up` `"-"`/empty → absent.

- [ ] **Step 1: Failing tests**, one per row, using these exact lines:
  - `203.0.113.7 - - [29/Dec/2026:10:01:02 +0100] "GET /api/x?token=s3cret&page=2 HTTP/1.1" 502 157 "https://ref.io/p?sid=9" "curl/8.0"` → kind `proxy`, level `error`, ts `2026-12-29T09:01:02Z`, `path:"/api/x"`, `query.token:"[redacted]"`, `query.page:"2"`, `referer:"https://ref.io/p"`, `bytes:157`, no `duration_ms`.
  - Bytes `-` → `bytes` absent.
  - `"GET /a b HTTP/1.1"` and a user agent containing `\"` → status and ip still extracted (Review Focus 5); a line `garbage` → plain entry, `kind: None`, `msg:"garbage"`.
  - JSON line with `"rt":0.012,"up":"10.0.0.2:8080","urt":"0.010, 0.002"` → `duration_ms:12`, `upstream_ms:12`, `upstream:"10.0.0.2:8080"`.
  - `2026-12-29 10:01:02,123 fail2ban.filter [812]: INFO    [sshd] Found 198.51.100.4 - 2026-12-29 10:01:02` with attempts on → `ban` entry, `action:"found"`, `jail:"sshd"`; with attempts off → `None`; `… fail2ban.actions [812]: NOTICE  [sshd] Ban 198.51.100.4` → `None`.
  - `strip_syslog("<190>Dec 29 10:01:02 web-01 nginx: {\"ts\":…}")` → `{"ts":…}`; a datagram without a header is returned unchanged.
- [ ] **Step 2:** `make agent-test` → FAIL.
- [ ] **Step 3: Implement** with `regex` for combined and fail2ban; never `unwrap` on input.
- [ ] **Step 4:** `make agent-test` → PASS.
- [ ] **Step 5: Commit** `feat(agent): nginx, apache, fail2ban and syslog parsers`.

### Task 4: Spool

**Files:**
- Create: `packages/agent/src/spool.rs`

**Interfaces:**
- Produces: `pub struct SpoolWriter` — `SpoolWriter::new(dir: &Path) -> io::Result<Self>`, `push(&mut self, line: SpoolLine)`, `flush_if_due(&mut self) -> io::Result<Option<PathBuf>>` (due at 500 lines or 1 s since the first unflushed line), `flush(&mut self) -> io::Result<Option<PathBuf>>`. Returns the final path so the tailer can commit its offset.
- Produces: `pub struct SpoolFile { path: PathBuf, lines: Vec<SpoolLine>, skipped: usize }`; `pub fn oldest(dir: &Path, limit: usize) -> io::Result<Vec<PathBuf>>` (excludes dot-files, sorted by name); `pub fn read(path: &Path) -> io::Result<SpoolFile>` (invalid JSON lines counted in `skipped`, not an error); `pub fn prune(dir: &Path, max_bytes: u64, max_age: Duration) -> io::Result<PruneReport { files, lines }>`; `pub fn remove_stale_temps(dir: &Path, older_than: Duration) -> io::Result<usize>`.
- File mode `0640` set at `open` (`OpenOptionsExt::mode`), never chmod after.

- [ ] **Step 1: Failing tests:** two flushes produce two files whose names sort in write order; a temp `.x.jsonl` left behind is not returned by `oldest` and is removed by `remove_stale_temps(dir, 0s)`; a file with one corrupt middle line reads back 2 lines and `skipped == 1` (Review Focus 3); file mode is `0o640` under umask `0o000`; `prune` with `max_bytes` below the total removes the oldest files first and reports their line counts; nothing is flushed when empty.
- [ ] **Step 2:** `make agent-test` → FAIL.
- [ ] **Step 3: Implement.** Name `<unix-ms>-<pid>-<seq>.jsonl`, `seq` zero-padded to 6 so names sort.
- [ ] **Step 4:** `make agent-test` → PASS.
- [ ] **Step 5: Commit** `feat(agent): file-per-flush spool`.

### Task 5: File tailer

**Files:**
- Create: `packages/agent/src/tail.rs`, `packages/agent/src/state.rs`

**Interfaces:**
- Produces: `pub struct State` (`load(path) -> State`, missing or corrupt file → empty; `get(path) -> Option<(u64 inode, u64 offset)>`; `set(path, inode, offset)`; `save(&self, path) -> io::Result<()>` via temp + rename).
- Produces: `pub struct Tailer` — `Tailer::open(path: PathBuf, saved: Option<(u64,u64)>, from_start: bool) -> Tailer`, `poll(&mut self) -> io::Result<Vec<String>>` (complete lines only, newline stripped, partial last line held), `position(&self) -> (u64, u64)`.
- Rotation: same name, new inode → drain the old handle to EOF first, then reopen the new file at 0. Size below offset on the same inode → truncation, reset to 0. Saved inode no longer at the path → start new file at 0. No saved state and not `from_start` → start at current end.

- [ ] **Step 1: Failing tests** (temp dir, real files): first open starts at end; appended `"a\nb"` yields `["a"]`, then `"\n"` yields `["b"]`; rename `log` → `log.1`, append `"late\n"` to `log.1`, create new `log` with `"new\n"` → one poll returns `["late","new"]` in that order (Review Focus 1); `copytruncate` (truncate then write `"x\n"`) yields `["x"]`; reopening with the saved `(inode, offset)` resumes without repeats; `from_start` returns existing lines.
- [ ] **Step 2:** `make agent-test` → FAIL.
- [ ] **Step 3: Implement** with `std::os::unix::fs::MetadataExt::ino`.
- [ ] **Step 4:** `make agent-test` → PASS.
- [ ] **Step 5: Commit** `feat(agent): tail -F style tailer with saved offsets`.

### Task 6: `sink` and `pipe`

**Files:**
- Create: `packages/agent/src/config.rs`, `packages/agent/src/sink.rs`
- Modify: `packages/agent/src/main.rs`

**Interfaces:**
- Consumes: Tasks 3–5.
- Produces: `pub struct SinkConfig { spool, state, env, sources: Vec<Source> }`, `pub struct Source { name, kind: SourceKind, input: Input /* Syslog{socket} | File{path} | Pipe */, service, format: Format /* default Combined */, attempts: bool /* default false */ }`, `SinkConfig::load(path) -> Result<SinkConfig, String>` — errors name the source and field. `pub fn run_sink(cfg: SinkConfig, from_start: bool) -> !`; `pub fn run_pipe(cfg: SinkConfig, source: &str, input: impl BufRead) -> io::Result<()>` (returns at EOF after a final flush).
- One thread per `File`/`Syslog` source, each with its own `SpoolWriter`. File threads: poll → parse → push → when `flush_if_due` returns a path, set and save the offset. A source that fails to open is logged to stderr once per minute and retried; the others continue. Syslog: bind `UnixDatagram`, remove a stale socket file first, chmod `0660`, `strip_syslog` then parse. `Pipe` sources are skipped by `sink` (Apache owns them). SIGTERM → flush all writers, save state, exit 0 (**Ruling:** use a `signal-hook` flag; pure Rust).

- [ ] **Step 1: Failing tests:** config with an unknown `kind` → error mentioning the source name; `format` defaults to combined; `run_pipe` over two combined lines writes one spool file with two `proxy` lines under the source's `service`; a sink thread on a temp file plus a temp syslog socket, fed one line each, writes both into the spool within 3 s; a missing file source does not stop the syslog source.
- [ ] **Step 2:** `make agent-test` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** `make agent-test` → PASS.
- [ ] **Step 5: Commit** `feat(agent): sink daemon and apache pipe`.

### Task 7: `ban` and `ban sync`

**Files:**
- Create: `packages/agent/src/ban.rs`
- Modify: `packages/agent/src/main.rs`

**Interfaces:**
- Produces: `pub fn ban_entry(jail: &str, ip: &str, action: &str, restored: bool, env: &str) -> Result<SpoolLine, String>` (rejects action not in `ban|unban`, ip not parsing as `IpAddr`, empty jail; service `"fail2ban"`); `pub fn parse_banned(output: &str) -> Vec<(String, String)>` for `fail2ban-client banned` output; `pub fn run_ban(args) -> exit code` writes one spool file and exits 0, or prints why and exits 1 (fail2ban logs a failing action but still bans); `ban sync` runs `fail2ban-client banned`, writes each as `action:"ban", restored:true`, prints the count.
- `ban` reads only `spool` and `env` from `/etc/logerhub-agent/sink.toml` (override `--config`).

- [ ] **Step 1: Failing tests:** `parse_banned("[{'sshd': ['1.2.3.4', '5.6.7.8']}, {'nginx-botsearch': []}]")` → `[("sshd","1.2.3.4"),("sshd","5.6.7.8")]`; `ban_entry("sshd","1.2.3.4","ban",false,"prod")` → kind `ban`, level `warn`, `meta.ban.restored:false`, msg `"Ban 1.2.3.4 [sshd]"`; `ban_entry(…,"block",…)` and ip `"1.2.3"` → `Err`; `--restored 1` parses to true.
- [ ] **Step 2:** `make agent-test` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4:** `make agent-test` → PASS.
- [ ] **Step 5: Commit** `feat(agent): fail2ban action and ban sync`.

### Task 8: `ship`

**Files:**
- Create: `packages/agent/src/ship.rs`, `packages/agent/src/transport.rs`
- Modify: `packages/agent/src/config.rs` (`ShipConfig { url, api_key, spool, instance, max_bytes = 268435456, max_age_days = 7 }`; `LOGERHUB_API_KEY` overrides; `instance` defaults to `/proc/sys/kernel/hostname`), `main.rs`

**Interfaces:**
- Produces: `pub struct Connection` — `Connection::open(url, api_key, service, env) -> Result<(Connection, Hello), CloseError>` (`?service=&env=` query, `Authorization: Bearer`, waits ≤10 s for `hello`; a close 4401/4403 → `CloseError::Fatal(reason)`, 4429 → `CloseError::Retry`); `send_batch(&mut self, id: &str, entries: &[Entry], dropped: u64) -> Result<Outcome /* Ack | Nack{retryable, reason} */, io::Error>`.
- Loop: `remove_stale_temps(1h)` and `prune` each minute; take `oldest(dir, 16)`; per file, group lines by `(service, env)` from each `SpoolLine`, stamp `dims.instance`, chunk by `hello.max_entries_per_batch` and `max_batch_bytes`, send each, delete the file only when every chunk acked. One cached `Connection` per `(service, env)`. Retryable nack or socket error → backoff 1 s doubling to 60 s with ±20 % jitter, same file again. Non-retryable nack → those entries dropped, counted into the next batch's `droppedSinceLast`, file deleted once its other chunks are acked. Fatal close → print the reason, sleep 60 s, retry (the key may be fixed without a restart). Pruned lines also feed `droppedSinceLast`.
- Batch id: `<instance>-<unix-ms>-<counter>`.

- [ ] **Step 1: Failing tests** against an in-test `tungstenite` server on `127.0.0.1:0` (plain `ws://`): hello then ack → file deleted; first connection closed before ack, second acks → the file is sent twice and deleted (Review Focus 2); nack `retryable:false` on a chunk → file deleted and the next batch carries `droppedSinceLast` = that chunk's size; close 4401 → `CloseError::Fatal` whose message contains `4401`; entries arrive with `dims.instance` set.
- [ ] **Step 2:** `make agent-test` → FAIL.
- [ ] **Step 3: Implement.** `wss://` via `tungstenite` `rustls-tls-webpki-roots`.
- [ ] **Step 4:** `make agent-test` → PASS.
- [ ] **Step 5: Commit** `feat(agent): ship drains the spool to the gateway`.

### Task 9: Edge and Bans pages

**Files:**
- Create: `apps/web/src/app/edge/page.tsx`, `apps/web/src/app/bans/page.tsx`, `apps/web/src/components/Edge.tsx`, `apps/web/src/components/Bans.tsx`, `apps/web/src/lib/edge.ts` (pure aggregation), `apps/web/test/edge.test.ts`
- Modify: `vitest.config.ts` (add `'apps/web/test/**/*.test.ts'` to `include`)
- Modify: `apps/web/src/components/NavigationSidebar.tsx` (Infrastructure group: `/edge` "Edge" `Globe`, `/bans` "Bans" `ShieldBan`), `apps/web/package.json` version → `0.12.0` (before any build)

**Interfaces:**
- Consumes: `LogRow` fields from Task 1; `/api/search?range=…&limit=5000&q=kind:proxy` and `q=kind:ban`, exactly as `WebSockets.tsx` fetches.
- Produces (`edge.ts`): `edgeSummary(rows: LogRow[]) -> { byHost: { instance, service, requests, s2xx, s3xx, s4xx, s5xx, p50?, p95?, latencyReported: boolean }[], topIps: {ip, count}[] /* 10 */, topAgents: {ua, count}[] /* 10 */ }`; `banSummary(rows: LogRow[]) -> { current: { instance, jail, ip, since }[], perJail: { jail, buckets: number[] }[], repeat: { ip, instances: string[], bans: number }[] /* ≥2 distinct instances */ }`.
- "Currently banned" = newest `ban`/`unban` (ignore `found`) per `instance|jail|ip` is `ban`. Latency "not reported" when no row of that host carries `duration`. Every IP renders as a link to `/explorer?q=ip:<addr>`.
- Look: follow `WebSockets.tsx` (Panel, MetricStrip, tokens); no new dependencies.

- [ ] **Step 1: Failing tests** in `edge.test.ts`: `banSummary` with sshd ban, nginx ban, sshd unban for one IP on one instance → `current` holds only the nginx row (Review Focus 4); the same IP banned on `web-01` and `web-02` → in `repeat` with both instances; `found` rows never enter `current`; `edgeSummary` with combined-only rows → `latencyReported:false`, status buckets counted correctly.
- [ ] **Step 2:** `pnpm vitest run apps/web` → FAIL.
- [ ] **Step 3: Implement** the aggregation, then the two pages.
- [ ] **Step 4:** `pnpm test && pnpm typecheck` → PASS; open both pages in the dev server with the seeded data from Task 10 and check by eye.
- [ ] **Step 5: Commit** `feat(web): Edge and Bans pages`.

### Task 10: End to end, units, README

**Files:**
- Modify: `verify.mjs` (new leg, skipped with a printed reason when `cargo` is missing, like the Python leg)
- Create: `packages/agent/README.md`, `packages/agent/systemd/logerhub-sink.service`, `packages/agent/systemd/logerhub-ship.service`, `packages/agent/fail2ban/logerhub.conf`, `packages/agent/examples/{sink,ship}.toml`
- Modify: root `README.md` (one section pointing at the agent)

**Interfaces:**
- Consumes: everything above; verify's existing fake Loki and gateway.

- [ ] **Step 1: Write the leg.** `cargo build` once; create a key scoped to `edge-nginx`, `fail2ban`. Run `sink` with a file source (`--from-start`) and a syslog source in a temp dir; write two combined lines to the file and one JSON line to the socket; run `ban` twice for `203.0.113.7` (jail `sshd`) with two `ship` processes using `instance` `edge-a` and `edge-b` over separate spools. **Stop `ship`, append another line, confirm a spool file exists, start `ship` again.** Assert: `/api/search?q=kind:proxy` returns 4 rows with `ip` set and no `s3cret` anywhere in the body; `q=ip:203.0.113.7` returns proxy and ban rows; `q=kind:ban` rows reduce (via the same rule as `banSummary`) to the IP current on both instances; usage request counters did not move.
- [ ] **Step 2:** `make verify` → the new leg FAILS before the wiring is right, then PASSES; all existing checks still pass.
- [ ] **Step 3: Write the docs and units** with the values in the spec's "Running them" table (`RestrictAddressFamilies=AF_UNIX`, `IPAddressDeny=any` on sink; `InaccessiblePaths=/var/log` on ship; `ship.toml` `0600`), the nginx `log_format`, the Apache `CustomLog` line, the fail2ban action, `ban sync`, the user/group commands, the musl build command with `CC_x86_64_unknown_linux_musl=clang`, and the exact-list key scope from Global Constraints.
- [ ] **Step 4:** `systemd-analyze verify packages/agent/systemd/*.service` → no errors (warnings about the missing binary path are acceptable).
- [ ] **Step 5: Commit** `feat(agent): end-to-end check, systemd units and docs`.
