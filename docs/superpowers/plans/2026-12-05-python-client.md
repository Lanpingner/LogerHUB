# Python Client Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A `logerhub-client` Python package that ships ordinary log lines to a LogerHUB gateway with the TS client's reliability guarantees — spool, backoff, redaction, bounded queues — and nothing else.

**Architecture:** The TS client's decomposition, ported module for module, so a behavioural question has one answer in both languages. Callers enqueue on their own thread after redaction; one lazily-started daemon thread owns the socket, the ack window and the spool.

**Tech Stack:** Python ≥3.10, `websocket-client` (only runtime dependency), stdlib `sqlite3`/`threading`/`json`. Tests: `pytest` + `websockets` (stub gateway), both test-only.

**Spec:** `docs/superpowers/specs/2026-12-05-python-client-design.md`

## Global Constraints

- Distribution name `logerhub-client`; import package `logerhub`; source layout `packages/python-client/src/logerhub/`.
- `requires-python = ">=3.10"`. No syntax or stdlib newer than 3.10. Every module starts `from __future__ import annotations`.
- One runtime dependency: `websocket-client>=1.7`. Adding another needs a reason in the commit message.
- **No internal code path may raise into the caller.** Every public method and every thread body catches `Exception` and routes to `on_error`.
- **No internal code path may use the `logging` module.** Reporting goes through `on_error` only; the default writes one rate-limited line to `stderr`.
- Wire levels are exactly `debug, info, warn, error, fatal`. Wire kinds are exactly `request, mcp, ws`.
- Timestamps: millisecond-precision UTC with a literal `Z` suffix — `2026-12-05T10:00:00.123Z`.
- Defaults copied from the TS client: batch `maxEntries=500`, `maxMs=1000`, `maxQueue=10000`; backoff `base=500ms`, `max=30000ms`; ack timeout `30000ms`; hello timeout `10000ms`; stable-connection reset `10000ms`; spool `maxBytes=268435456`, `maxAge=604800000`.
- All development in `packages/python-client/.venv` (git-ignored, `uv venv`). Never install into the machine's active interpreter.
- Tests run from `packages/python-client` with that venv's `pytest`.

## Review Focus

Failure modes the spec implies that no obvious task test would otherwise cover. Each has a test assigned to the task that owns the code.

1. **A `meta` value that cannot be JSON-serialised** (a cycle, a `set`, `bytes`, a custom object) must degrade, never raise out of `log.info`. → Task 2.
2. **A dict mutated immediately after being logged** must not change what is sent, because redaction and snapshotting happen on the calling thread. → Task 2.
3. **`fork()` between `create_logger` and the first log call** must leave a working logger in both processes, with no shared SQLite handle. → Task 6.
4. **A gateway that accepts the socket and never sends `hello`** must time out and retry rather than queue forever. → Task 5.
5. **A terminal `nack` (`retryable: false`)** must drop the batch and report it, never retry it into an infinite loop. → Task 5.

---

### Task 1: Package skeleton, protocol, and the drift test

**Files:**
- Create: `packages/python-client/pyproject.toml`, `packages/python-client/src/logerhub/__init__.py`, `packages/python-client/src/logerhub/protocol.py`, `packages/python-client/README.md`, `packages/python-client/.gitignore`
- Create: `packages/python-client/tests/test_protocol.py`, `packages/python-client/tests/test_ts_agreement.py`
- Modify: `.gitignore` (add `packages/python-client/.venv/`)

**Interfaces:**
- Produces: `LEVELS: tuple[str, ...]`, `KINDS: tuple[str, ...]`, `HELLO_DEFAULTS: dict[str, int]`, `LOKI_LIMITS: dict[str, int]`, `PY_TO_WIRE_LEVEL: dict[str, str]`, `wire_level(name: str) -> str`, `now_ts() -> str`, `Entry` (TypedDict: `ts, level, kind, msg, dims, meta`), `batch_frame(batch_id: str, entries: list[Entry], dropped_since_last: int, pruned_batches_since_last: int) -> dict`, `parse_server_frame(text: str) -> dict | None`

- [ ] **Step 1: Create the venv and install tooling**

```bash
cd packages/python-client && uv venv .venv --python 3.14 && VIRTUAL_ENV=.venv uv pip install pytest websockets websocket-client
```

- [ ] **Step 2: Write the failing tests**

```python
# tests/test_protocol.py
def test_levels_and_kinds_are_the_wire_sets():
    assert LEVELS == ("debug", "info", "warn", "error", "fatal")
    assert KINDS == ("request", "mcp", "ws")

def test_python_level_names_map_to_wire_names():
    assert wire_level("warning") == "warn"
    assert wire_level("critical") == "fatal"
    assert wire_level("WARN") == "warn"
    assert wire_level("nonsense") == "info"   # unknown is info, never dropped

def test_timestamp_is_millisecond_utc_with_a_literal_Z():
    ts = now_ts()
    assert re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z", ts)

def test_parse_server_frame_returns_none_for_junk():
    assert parse_server_frame("not json") is None
    assert parse_server_frame('{"no_t":1}') is None
```

```python
# tests/test_ts_agreement.py — reads the TypeScript source, the single source of truth
def test_levels_and_kinds_match_the_typescript_protocol():
    src = read("../shared/src/protocol.ts")
    assert list(LEVELS) == ts_string_array(src, "LEVELS")
    assert list(KINDS) == ts_string_array(src, "KINDS")

def test_hello_defaults_and_loki_limits_match_the_typescript_protocol():
    src = read("../shared/src/protocol.ts")
    assert HELLO_DEFAULTS == ts_number_object(src, "HELLO_DEFAULTS")
    assert LOKI_LIMITS == ts_number_object(src, "LOKI_LIMITS")
```

- [ ] **Step 3: Run them to verify they fail**

Run: `.venv/bin/pytest tests -v`
Expected: FAIL, `ModuleNotFoundError: No module named 'logerhub'`

- [ ] **Step 4: Write `pyproject.toml`**

`[project]` with `name = "logerhub-client"`, `requires-python = ">=3.10"`, `dependencies = ["websocket-client>=1.7"]`, `[project.optional-dependencies] dev = ["pytest", "websockets"]`, hatchling backend, `packages = ["src/logerhub"]`. Version `0.1.0`.

- [ ] **Step 5: Implement `protocol.py` and the test helpers**

`ts_string_array` and `ts_number_object` parse the `as const` declarations with a regex — the TS file is the authority and is read at test time, not vendored.

- [ ] **Step 6: Run the tests**

Run: `.venv/bin/pytest tests -v` → PASS

- [ ] **Step 7: Commit**

```bash
git add .gitignore packages/python-client && git commit -m "feat(python): package skeleton, wire protocol, and a drift test against the TS source"
```

---

### Task 2: Redaction and safe serialisation

**Files:**
- Create: `packages/python-client/src/logerhub/redact.py`
- Create: `packages/python-client/tests/test_redact.py`
- Modify: `packages/python-client/tests/test_ts_agreement.py`

**Interfaces:**
- Consumes: nothing.
- Produces: `DEFAULT_REDACT_KEYS: tuple[str, ...]`, `SECRET_SUBSTRINGS: tuple[str, ...]`, `normalise_key(k: str) -> str`, `redact(value: object, redact_keys: Sequence[str] = ()) -> object`, `scrub_url_value(value: object) -> object`, `safe_json(value: object) -> str`, `truncate_json(value: object, max_bytes: int = 8192) -> object`

- [ ] **Step 1: Write the failing tests**

```python
def test_redacts_secret_keys_at_any_depth_case_insensitively():
    assert redact({"user": {"Password": "x"}, "api_key": "k"}) == {"user": {"Password": "[redacted]"}, "api_key": "[redacted]"}

def test_normalisation_catches_separators_and_unicode_compatibility_forms():
    assert redact({"API-KEY": "k"}) == {"API-KEY": "[redacted]"}
    assert redact({"ＡＰＩ_ＫＥＹ": "k"}) == {"ＡＰＩ_ＫＥＹ": "[redacted]"}

def test_custom_keys_extend_the_defaults_and_never_replace_them():
    out = redact({"x_internal": "v", "token": "t"}, redact_keys=["x_internal"])
    assert out == {"x_internal": "[redacted]", "token": "[redacted]"}

def test_a_cycle_becomes_a_marker_rather_than_recursing_forever():
    d = {}; d["self"] = d
    assert redact(d) == {"self": "[circular]"}

# Review Focus 1: every one of these must come back as JSON-ready data, not an exception
@pytest.mark.parametrize("value,expected", [
    ({1, 2}, [1, 2]), (b"ab", "[bytes 2]"), (Decimal("1.5"), "1.5"),
    (datetime(2026, 12, 5, tzinfo=timezone.utc), "2026-12-05T00:00:00+00:00"),
])
def test_non_json_values_degrade_rather_than_raising(value, expected): ...

def test_an_object_that_raises_in_repr_still_serialises():
    class Hostile:
        def __repr__(self): raise RuntimeError("no")
    assert "[unserialisable]" in safe_json({"x": Hostile()})

def test_a_url_value_is_cut_back_when_it_carries_a_query_or_userinfo():
    assert scrub_url_value("https://app/cb?code=SECRET") == "https://app/cb"
    assert scrub_url_value("https://u:p@h/x") == "https://h/x"
    assert scrub_url_value("https://example.com/docs") == "https://example.com/docs"   # nothing to remove
    assert scrub_url_value("mailto:a@b") == "mailto:a@b"                               # not http(s)

def test_truncate_json_replaces_an_oversized_value_with_a_sized_marker():
    out = truncate_json({"pad": "x" * 500}, max_bytes=64)
    assert out["_truncated"] is True and out["_bytes"] > 500
```

Added to `test_ts_agreement.py`:

```python
def test_redaction_lists_match_the_typescript_client():
    src = read("../client/src/redact.ts")
    assert list(DEFAULT_REDACT_KEYS) == ts_string_array(src, "DEFAULT_REDACT_KEYS")
    assert list(SECRET_SUBSTRINGS) == ts_string_array(src, "SECRET_SUBSTRINGS")
```

- [ ] **Step 2: Run to verify failure** — `ModuleNotFoundError: logerhub.redact`

- [ ] **Step 3: Implement `redact.py`**

Port `packages/client/src/redact.ts`: normalise with NFKC + lowercase + strip non-alphanumerics; exact-match against the default list plus custom keys, or contains a secret substring. `redact` returns a new structure and never mutates its input — that is what makes the snapshot in Task 6 safe. A string that parses as a JSON object or array is walked as one, as the TS version does.

- [ ] **Step 4: Run the tests** → PASS, including the drift test

- [ ] **Step 5: Commit**

---

### Task 3: The SQLite spool

**Files:**
- Create: `packages/python-client/src/logerhub/spool.py`
- Create: `packages/python-client/tests/test_spool.py`

**Interfaces:**
- Consumes: `protocol.Entry`.
- Produces: `class Spool` with `push(batch: dict) -> None`, `claim(n: int) -> list[tuple[str, dict]]`, `ack(batch_id: str) -> None`, `release(batch_id: str) -> None`, `prune() -> int`, `count() -> int`, `pruned_count() -> int`, `close() -> None`, and `open_spool(directory: str, *, max_bytes: int = 268435456, max_age_ms: int = 604800000, on_error=None) -> Spool | None`

- [ ] **Step 1: Write the failing tests**

```python
def test_a_pushed_batch_survives_reopening_the_spool(tmp_path):
    s = open_spool(str(tmp_path)); s.push(batch("b1")); s.close()
    assert [b for _, b in open_spool(str(tmp_path)).claim(10)] == [batch("b1")]

def test_claim_hands_a_batch_out_once_until_it_is_released(tmp_path): ...
def test_release_makes_a_claimed_batch_claimable_again(tmp_path): ...
def test_ack_removes_it_for_good(tmp_path): ...
def test_oldest_batches_are_pruned_past_max_bytes_and_counted(tmp_path): ...
def test_batches_older_than_max_age_are_pruned(tmp_path): ...
def test_claims_are_returned_oldest_first(tmp_path): ...

def test_an_unwritable_directory_yields_no_spool_rather_than_an_exception(tmp_path):
    # A logger must start without a spool, not fail to start.
    assert open_spool(str(tmp_path / "nope" / "deeper"), on_error=lambda e: None) is None

def test_a_corrupt_database_file_is_replaced_and_reported(tmp_path):
    (tmp_path / "spool.db").write_bytes(b"this is not sqlite")
    errors = []
    s = open_spool(str(tmp_path), on_error=errors.append)
    assert s is not None and len(errors) == 1
```

- [ ] **Step 2: Run to verify failure**

- [ ] **Step 3: Implement `spool.py`**

Schema identical to the TS client's so the on-disk format is documented once: `spool(id TEXT PRIMARY KEY, body BLOB NOT NULL, created_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, claimed_at INTEGER)` plus `spool_created_at` index. `check_same_thread=False` with an internal lock, because the sender thread owns it but `close()` can arrive from `atexit` on another. A docstring states that a Python and a TS client must never share a spool directory.

- [ ] **Step 4: Run the tests** → PASS

- [ ] **Step 5: Commit**

---

### Task 4: The batcher

**Files:**
- Create: `packages/python-client/src/logerhub/batcher.py`
- Create: `packages/python-client/tests/test_batcher.py`

**Interfaces:**
- Consumes: `protocol.Entry`.
- Produces: `class Batcher` with `add(entry: Entry) -> None`, `cut() -> dict | None`, `set_limits(max_entries_per_batch: int) -> None`, `pending() -> int`, `dropped_since_last() -> int`, and constructor `Batcher(*, max_entries: int = 500, max_ms: int = 1000, max_queue: int = 10000, on_cut: Callable[[], None] | None = None)`

- [ ] **Step 1: Write the failing tests**

```python
def test_cut_returns_at_most_max_entries_and_leaves_the_rest(): ...
def test_cut_returns_none_when_the_queue_is_empty(): ...
def test_the_queue_drops_oldest_past_max_queue_and_counts_the_drops(): ...
def test_dropped_since_last_rides_the_next_batch_and_then_resets(): ...

def test_set_limits_lowers_the_cut_size_but_never_raises_it_above_the_configured_one():
    # The gateway's hello may be smaller than ours; it may not be used to make batches bigger.
    b = Batcher(max_entries=100); b.set_limits(10)
    assert len(cut_entries(b)) == 10
    b.set_limits(1000)
    assert len(cut_entries(b)) == 100

def test_adding_from_several_threads_loses_no_entry():
    # 8 threads × 500 entries, all accounted for: the queue is the one structure two
    # threads touch at once.
    ...
```

- [ ] **Step 2: Run to verify failure**

- [ ] **Step 3: Implement `batcher.py`**

A `collections.deque` under a `threading.Lock`; `max_ms` is enforced by the sender thread's loop calling `cut()`, not by a timer thread — one thread is the budget. `on_cut` fires when the queue first reaches the cut size so the sender can wake early instead of waiting out `max_ms`.

- [ ] **Step 4: Run the tests** → PASS

- [ ] **Step 5: Commit**

---

### Task 5: The transport thread

**Files:**
- Create: `packages/python-client/src/logerhub/transport.py`
- Create: `packages/python-client/tests/stub_gateway.py`, `packages/python-client/tests/test_transport.py`

**Interfaces:**
- Consumes: `protocol.parse_server_frame`, `protocol.HELLO_DEFAULTS`.
- Produces: `class Transport` with `start() -> None`, `send(batch_id: str, payload: str) -> bool`, `in_flight() -> list[str]`, `close(timeout: float) -> None`, `connected() -> bool`; constructor `Transport(*, url, api_key, service, env, on_ack, on_nack, on_hello, on_error, tls_verify=True, ca_file=None, ack_timeout_ms=30000, hello_timeout_ms=10000, backoff=(500, 30000), stable_ms=10000)`
- `stub_gateway.StubGateway`: async-driven `websockets` server with `url`, `batches`, `ack(id)`, `nack(id, reason, retryable)`, `withhold_hello()`, `drop_connection()`, `close()`.

- [ ] **Step 1: Write the failing tests**

```python
def test_it_connects_with_the_bearer_key_and_the_service_and_env_query():
    # Exactly what apps/ingest/src/server.ts authorise() reads.
    assert gw.last_headers["authorization"] == "Bearer k_test"
    assert gw.last_path_query == {"service": "billing", "env": "prod"}

def test_a_batch_is_sent_and_its_ack_reaches_on_ack(): ...
def test_a_retryable_nack_reaches_on_nack_with_retryable_true(): ...

# Review Focus 5
def test_a_terminal_nack_is_reported_once_and_never_retried():
    gw.nack("b1", "env out of scope", retryable=False)
    assert nacks == [("b1", False)]
    assert gw.batches_received("b1") == 1

def test_an_unacked_batch_times_out_and_is_nacked_as_retryable(): ...

# Review Focus 4
def test_a_gateway_that_never_sends_hello_times_out_and_reconnects():
    gw.withhold_hello()
    assert transport.connected() is False
    assert any("hello" in str(e) for e in errors)

def test_send_refuses_once_the_ack_window_is_full_so_the_caller_can_spool():
    # hello advertises ackWindow 8
    assert [transport.send(f"b{i}", "{}") for i in range(10)].count(False) == 2

def test_reconnect_delay_grows_and_resets_after_a_stable_connection(): ...
def test_a_dropped_connection_nacks_its_in_flight_batches_as_retryable(): ...
def test_close_is_idempotent_and_does_not_nack_what_is_in_flight(): ...
```

- [ ] **Step 2: Run to verify failure**

- [ ] **Step 3: Implement `stub_gateway.py`**

A `websockets` server on an OS-assigned port, driven from a background thread with its own event loop so synchronous tests can poke it. It records headers and query, and speaks `hello`/`ack`/`nack` on command.

- [ ] **Step 4: Implement `transport.py`**

`websocket.WebSocketApp` on one daemon thread. Backoff `min(max_ms, base * 2**attempt)` with full jitter, the attempt counter reset once a connection has held for `stable_ms`. TLS: `sslopt={"cert_reqs": ssl.CERT_REQUIRED, "ca_certs": ca_file}`, or `CERT_NONE` when `tls_verify=False`.

- [ ] **Step 5: Run the tests** → PASS

- [ ] **Step 6: Commit**

---

### Task 6: The logger

**Files:**
- Create: `packages/python-client/src/logerhub/logger.py`
- Modify: `packages/python-client/src/logerhub/__init__.py`
- Create: `packages/python-client/tests/test_logger.py`, `packages/python-client/tests/test_fork.py`

**Interfaces:**
- Consumes: Tasks 2–5.
- Produces: `create_logger(**kwargs) -> Logger` with the spec's keyword list; `class Logger` with `log(level, msg, *, dims=None, meta=None, kind=None)`, `debug/info/warn/warning/error/critical/fatal(msg, *, dims=None, meta=None)`, `child(dims=None) -> Logger`, `flush(timeout: float = 5.0) -> bool`, `close(timeout: float = 5.0) -> None`

- [ ] **Step 1: Write the failing tests**

```python
def test_an_entry_carries_the_service_env_level_and_merged_dims(): ...
def test_instance_defaults_to_the_hostname_and_false_omits_it(): ...
def test_child_dims_merge_over_the_parents_and_do_not_affect_it(): ...

def test_a_secret_in_meta_never_reaches_the_gateway():
    log.info("x", meta={"api_key": "sekret"})
    assert "sekret" not in json.dumps(gw.batches)

# Review Focus 2
def test_mutating_a_dict_after_logging_does_not_change_what_is_sent():
    meta = {"n": 1}; log.info("x", meta=meta); meta["n"] = 999
    assert gw.entries()[0]["meta"]["n"] == 1

def test_the_sender_thread_starts_on_the_first_entry_not_on_construction():
    log = create_logger(...)
    assert threading.active_count() == before
    log.info("x")
    assert threading.active_count() == before + 1

def test_an_exception_anywhere_inside_reaches_on_error_and_not_the_caller():
    # A redact that explodes must cost the entry, never the caller's line of code.
    ...

def test_flush_returns_false_on_timeout_rather_than_hanging_or_raising(): ...
def test_close_writes_undelivered_batches_to_the_spool(): ...
def test_a_logger_with_no_spool_still_logs_and_drops_under_pressure(): ...
def test_nothing_in_the_library_calls_the_logging_module(monkeypatch):
    # The recursion anti-goal, enforced: fail if logging.Logger.handle is ever reached.
    ...
```

```python
# tests/test_fork.py — Review Focus 3
def test_both_processes_log_after_a_fork_between_creation_and_first_use():
    log = create_logger(...)            # no thread yet
    pid = os.fork()
    if pid == 0:
        log.info("from the child"); log.close(); os._exit(0)
    log.info("from the parent"); os.waitpid(pid, 0)
    assert {"from the child", "from the parent"} <= set(msgs(gw))

def test_a_fork_after_the_thread_has_started_leaves_a_working_child(): ...
def test_the_child_does_not_share_the_parents_sqlite_handle(tmp_path): ...
```

- [ ] **Step 2: Run to verify failure**

- [ ] **Step 3: Implement `logger.py`**

`log()` redacts and truncates on the calling thread, builds the `Entry`, hands it to the `Batcher`, and starts the sender on first use. The sender loop: `cut()`, `send()`, spool what `send()` refuses, replay claimed batches when the socket is up. `os.register_at_fork(after_in_child=...)` resets the thread handle, the batcher queue and the spool connection; a pid guard on `log()` is the backstop.

- [ ] **Step 4: Run the tests** → PASS

- [ ] **Step 5: Commit**

---

### Task 7: The `logging` handler and the local console

**Files:**
- Create: `packages/python-client/src/logerhub/handler.py`, `packages/python-client/src/logerhub/console.py`
- Modify: `packages/python-client/src/logerhub/__init__.py`, `packages/python-client/src/logerhub/logger.py`
- Create: `packages/python-client/tests/test_handler.py`

**Interfaces:**
- Consumes: `logger.Logger`.
- Produces: `class LogerHubHandler(logging.Handler)` taking `(logger: Logger, *, level: int = logging.NOTSET)`; `console.print_line(text: str) -> None` and an internal `format_entry(entry) -> str`.

- [ ] **Step 1: Write the failing tests**

```python
@pytest.mark.parametrize("levelno,wire", [
    (logging.DEBUG, "debug"), (logging.INFO, "info"), (logging.WARNING, "warn"),
    (logging.ERROR, "error"), (logging.CRITICAL, "fatal"),
    (25, "info"),    # between INFO and WARNING: rounds DOWN, never invents severity
    (5, "debug"),    # below DEBUG
    (99, "fatal"),   # above CRITICAL
])
def test_python_levels_map_to_wire_levels(levelno, wire): ...

def test_the_interpolated_message_is_sent_not_a_formatters_output():
    pylogger.info("charged %s cents", 1200)
    assert gw.entries()[0]["msg"] == "charged 1200 cents"

def test_exc_info_becomes_a_structured_error_in_meta():
    assert set(gw.entries()[0]["meta"]["error"]) == {"type", "message", "stack"}
    assert gw.entries()[0]["meta"]["error"]["type"] == "ValueError"

def test_only_dims_and_meta_are_read_from_extra():
    pylogger.info("x", extra={"dims": {"company_id": "acme"}, "meta": {"n": 1}, "other": "ignored"})
    assert "other" not in json.dumps(gw.entries()[0])

def test_the_record_logger_name_is_recorded_as_meta_logger(): ...

def test_a_handler_on_the_root_logger_does_not_recurse():
    # The anti-goal, as an executable check: an internal failure while the handler is
    # installed root-wide must terminate, not stack-overflow.
    logging.getLogger().addHandler(LogerHubHandler(broken_logger))
    logging.getLogger().error("boom")       # must return

def test_handler_emit_never_raises_even_on_an_unformattable_record(): ...
```

- [ ] **Step 2: Run to verify failure**

- [ ] **Step 3: Implement `handler.py` and `console.py`**

The level map is a sorted list of `(levelno, wire)` pairs searched with `bisect`, which is what makes "round down" the structural behaviour rather than a chain of comparisons. `console.py` writes to `stderr` by default so a stdio MCP server or a piped CLI is unaffected.

- [ ] **Step 4: Run the tests** → PASS

- [ ] **Step 5: Commit**

---

### Task 8: Docs, the real-gateway check, and the version floor

**Files:**
- Modify: `packages/python-client/README.md`, `README.md`, `verify.mjs`
- Create: `packages/python-client/examples/basic.py`

**Interfaces:**
- Consumes: the whole package.
- Produces: nothing importable.

- [ ] **Step 1: Write the end-to-end leg in `verify.mjs`**

After the existing client push, run `packages/python-client/.venv/bin/python` on a script that logs three lines through the **real** gateway — one plain, one with dims, one with a secret in `meta` — then `close()`. Assert through `/api/search`: the messages arrive, `company_id` and `instance` are set, and the string `sekret` appears nowhere in what the gateway pushed to Loki. When the venv is absent, push a visibly skipped check — never a silent pass.

- [ ] **Step 2: Run it**

Run: `node verify.mjs`
Expected: every check passes, including the new Python ones.

- [ ] **Step 3: Run the suite on the declared floor**

```bash
cd packages/python-client && uv venv .venv310 --python 3.10 && VIRTUAL_ENV=.venv310 uv pip install -e '.[dev]' && .venv310/bin/pytest tests -q
```
Expected: PASS. A failure here means the code uses something newer than the floor claims.

- [ ] **Step 4: Write the README**

Quick start, the full option list with defaults, the `logging` handler, levels and their mapping, redaction, the spool and its bounds, fork behaviour under gunicorn/uWSGI/Celery, the TLS escape hatch and what it costs, and the measured per-call cost of redaction. State plainly that request/MCP/WebSocket logging is the TypeScript client only, for now.

- [ ] **Step 5: Add the package to the repo README's layout section**

- [ ] **Step 6: Commit**

---

## Self-review

**Spec coverage.** Intent → Tasks 5–6. Goals: native API → 6; `logging.Handler` → 7; batching/spool/backoff/ack → 3, 4, 5; redaction → 2; `instance` → 6; packaging → 1, 8. Non-goals: nothing in any task touches HTTP, MCP or ws instrumentation. Anti-goals: no-raise → 6 and 7; no-block → 6; counted drops → 4; no `logging` recursion → 6 and 7; no secret on the wire → 2 and 8. Constraints: version floor → 8 step 3; single dependency → 1; drift → 1 and 2; venv → 1. Builder-check calls: distribution name → 1; lazy thread → 6; timestamp → 1 and 8; degradation table → 2; spool modes → 3; TS-matching defaults → Global Constraints; `getMessage()` → 7; TLS → 5 and 8. No gaps found.

**Type consistency.** `Entry` is produced in Task 1 and consumed in 3, 4, 6. `Spool`/`open_spool`, `Batcher`, `Transport` and `Logger` names are used identically wherever they reappear. `on_error: Callable[[Exception], None]` throughout.

**Review Focus.** All five have a named test in the task that owns the code: 1 → Task 2, 2 → Task 2, 3 → Task 6 (`test_fork.py`), 4 → Task 5, 5 → Task 5.

**Proportion.** 8 tasks over 512 lines against a 250-line spec — about 2×, which is the most a plan should be. It stays on the right side of the line because the code blocks are test names and assertions, not implementations: no function body is written out, because every signature plus its tests determines one reasonable one. (The first draft of this line claimed ~290 lines, which was a guess rather than a count.)
