"""Undelivered batches on disk, so a restart loses nothing.

The same shape as `packages/client/src/spool.ts`, down to the table definition, so the
on-disk format is documented once and either client's spool can be read with the same
three queries. A Python process and a Node process must still never share a spool
directory: both would claim the same rows and send them twice.

Everything here fails soft. A spool that cannot be opened returns `None` and the logger
runs without durability, because losing durability is bad and refusing to log at all
because `/var/lib` is read-only is worse. Every method is a no-op after `close()`.
"""

from __future__ import annotations

import json
import os
import sqlite3
import threading
import time
from typing import Any, Callable, Iterable

DEFAULT_MAX_BYTES = 268435456  # 256 MB
DEFAULT_MAX_AGE_MS = 604800000  # 7 days

SCHEMA = """
CREATE TABLE IF NOT EXISTS spool (
  id TEXT PRIMARY KEY,
  body BLOB NOT NULL,
  created_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  claimed_at INTEGER
)
"""
INDEX = "CREATE INDEX IF NOT EXISTS spool_created_at ON spool (created_at)"

#: A claim older than this is assumed to belong to a process that died holding it, and
#: becomes claimable again. Fixed rather than configurable: it only has to be longer than
#: a send can reasonably take, and the ack timeout is 30s.
CLAIM_TIMEOUT_MS = 120_000


def _now_ms() -> int:
    return int(time.time() * 1000)


class Spool:
    """A durable FIFO of batch frames, claimed one caller at a time."""

    def __init__(self, db: sqlite3.Connection, *, max_bytes: int, max_age_ms: int, on_error) -> None:
        self._db = db
        self._max_bytes = max_bytes
        self._max_age_ms = max_age_ms
        self._on_error = on_error
        # The sender thread owns this connection, but `close()` arrives from atexit on
        # another, and `push()` from the caller's. One lock over the connection is
        # simpler to reason about than SQLite's own threading modes.
        self._lock = threading.Lock()
        self._closed = False
        self._pruned = 0

    # -- writing ---------------------------------------------------------------

    def push(self, batch: dict[str, Any]) -> None:
        """Store a batch. A batch whose id is already stored is left alone."""
        with self._lock:
            if self._closed:
                return
            try:
                body = json.dumps(batch).encode("utf-8")
                self._db.execute(
                    "INSERT OR IGNORE INTO spool (id, body, created_at, attempts) VALUES (?, ?, ?, 0)",
                    (str(batch.get("id")), body, _now_ms()),
                )
                self._db.commit()
            except Exception as e:  # pragma: no cover - exercised via the corrupt-db path
                self._report(e)

    def claim(self, n: int) -> list[tuple[str, dict[str, Any]]]:
        """Up to `n` unclaimed batches, oldest first, marked as claimed.

        A row whose body cannot be read is deleted rather than returned. One corrupt row
        must not make the spool unusable, since surviving whatever crashed last time is
        the entire point of having one.
        """
        if n <= 0:
            return []
        with self._lock:
            if self._closed:
                return []
            out: list[tuple[str, dict[str, Any]]] = []
            try:
                stale = _now_ms() - CLAIM_TIMEOUT_MS
                rows = self._db.execute(
                    "SELECT id, body FROM spool WHERE claimed_at IS NULL OR claimed_at < ?"
                    " ORDER BY created_at, rowid LIMIT ?",
                    (stale, n),
                ).fetchall()
                unreadable: list[str] = []
                for batch_id, body in rows:
                    try:
                        batch = json.loads(bytes(body))
                        if not isinstance(batch, dict):
                            raise ValueError("a spooled batch must be an object")
                    except Exception:
                        unreadable.append(batch_id)
                        continue
                    out.append((batch_id, batch))
                if unreadable:
                    self._db.executemany(
                        "DELETE FROM spool WHERE id = ?", [(i,) for i in unreadable]
                    )
                    self._report(ValueError(f"dropped {len(unreadable)} unreadable spooled batch(es)"))
                if out:
                    now = _now_ms()
                    self._db.executemany(
                        "UPDATE spool SET claimed_at = ?, attempts = attempts + 1 WHERE id = ?",
                        [(now, batch_id) for batch_id, _ in out],
                    )
                self._db.commit()
            except Exception as e:
                self._report(e)
                return []
            return out

    def ack(self, batch_id: str) -> None:
        """The gateway has it. Remove it for good."""
        self._run("DELETE FROM spool WHERE id = ?", (batch_id,))

    def release(self, batch_id: str) -> None:
        """Give a claim back, so the batch is retried. A no-op once acked."""
        self._run("UPDATE spool SET claimed_at = NULL WHERE id = ?", (batch_id,))

    def release_all(self) -> None:
        """Give back every claim this process holds, for a clean handover at shutdown."""
        self._run("UPDATE spool SET claimed_at = NULL")

    # -- bounds ----------------------------------------------------------------

    def prune(self) -> int:
        """Drop what is too old or over budget, oldest first. Returns how many went."""
        with self._lock:
            if self._closed:
                return 0
            try:
                removed = self._db.execute(
                    "DELETE FROM spool WHERE created_at < ?", (_now_ms() - self._max_age_ms,)
                ).rowcount
                # Byte budget, oldest first, but never down to nothing: one batch larger
                # than the whole budget is still the only thing we have.
                rows = self._db.execute(
                    "SELECT id, length(body) FROM spool ORDER BY created_at, rowid"
                ).fetchall()
                total = sum(size for _, size in rows)
                for batch_id, size in rows:
                    if total <= self._max_bytes or len(rows) <= 1:
                        break
                    self._db.execute("DELETE FROM spool WHERE id = ?", (batch_id,))
                    total -= size
                    removed += 1
                    rows = rows[1:]
                self._db.commit()
            except Exception as e:
                self._report(e)
                return 0
            self._pruned += removed
            return removed

    def pruned_count(self) -> int:
        """Batches pruned since this was last asked, then reset.

        Read once onto the next batch frame, the way the TS client reports it: the gateway
        records it so a silent loss becomes a visible one.
        """
        with self._lock:
            n, self._pruned = self._pruned, 0
            return n

    # -- reading ---------------------------------------------------------------

    def count(self) -> int:
        return int(self._scalar("SELECT COUNT(*) FROM spool") or 0)

    def bytes_used(self) -> int:
        return int(self._scalar("SELECT COALESCE(SUM(length(body)), 0) FROM spool") or 0)

    def attempts(self, batch_id: str) -> int:
        return int(self._scalar("SELECT attempts FROM spool WHERE id = ?", (batch_id,)) or 0)

    def close(self) -> None:
        with self._lock:
            if self._closed:
                return
            self._closed = True
            try:
                self._db.close()
            except Exception:
                pass

    def forget_without_closing(self) -> None:
        """Drop this handle after a fork, leaving the file untouched.

        The child inherits the parent's file descriptor. Closing it properly would flush
        and could interleave with the parent's writes on the same fd; the data belongs to
        the parent, and the child wants a connection of its own.
        """
        with self._lock:
            self._closed = True
            try:
                self._db.interrupt()
            except Exception:
                pass

    # -- internals -------------------------------------------------------------

    def _run(self, sql: str, params: Iterable[Any] = ()) -> None:
        with self._lock:
            if self._closed:
                return
            try:
                self._db.execute(sql, tuple(params))
                self._db.commit()
            except Exception as e:
                self._report(e)

    def _scalar(self, sql: str, params: Iterable[Any] = ()) -> Any:
        with self._lock:
            if self._closed:
                return None
            try:
                row = self._db.execute(sql, tuple(params)).fetchone()
                return None if row is None else row[0]
            except Exception as e:
                self._report(e)
                return None

    def _report(self, e: Exception) -> None:
        if self._on_error is not None:
            try:
                self._on_error(e)
            except Exception:
                pass


def _create_private(directory: str, path: str, report: Callable[[Exception], None]) -> None:
    """Make the spool exist, owned by this user and readable by nobody else.

    The file holds log bodies — messages, and the dimensions naming which customer and
    which user a line was about. Redaction removed credentials on the way in and nothing
    else, so this is the data someone chose to send to a private gateway.

    Created at the right mode rather than fixed afterwards. `sqlite3.connect` would create
    it with the deployment's umask — 0644 on a normal host — and a chmod a moment later
    leaves a window in which any local process can open it. A descriptor opened once an
    attacker holds stays usable after the mode changes, so the window is not the whole
    exposure: it is the start of an unbounded one.

    `os.makedirs(mode=…)` is applied to directories it creates and is still filtered by the
    umask, so the explicit chmod stays for the pre-existing case and for the umask.
    """
    # Deliberately unguarded: a directory that cannot be made is the one failure here that
    # should abandon the spool, and `open_spool` already reports what it catches. Reporting
    # here as well told the operator about it twice.
    os.makedirs(directory, mode=0o700, exist_ok=True)
    try:
        # O_CREAT with a mode is atomic: the file never exists at any other permission.
        # No O_EXCL — a spool from the last run is the normal case and must be reused.
        fd = os.open(path, os.O_CREAT | os.O_RDWR, 0o600)
        os.close(fd)
    except Exception as e:  # pragma: no cover - platform dependent
        report(e)


def _restrict(directory: str, path: str, report: Callable[[Exception], None]) -> None:
    """Tighten the spool and its sidecars, for anything that already existed.

    Covers two cases `_create_private` cannot: a directory or database left loose by an
    older version of this client, and SQLite's `-wal` and `-shm` files. SQLite gives those
    the database's mode when it creates them, so with the database already 0600 they are
    born correct — but a pair left over from a previous run with looser permissions would
    otherwise keep them, and the WAL holds the most recent pages, which is to say the most
    recent log lines.

    Best effort: a filesystem without Unix modes is not a reason to refuse to log.
    """
    targets = (
        (directory, 0o700),
        (path, 0o600),
        (path + "-wal", 0o600),
        (path + "-shm", 0o600),
    )
    for target, mode in targets:
        try:
            os.chmod(target, mode)
        except FileNotFoundError:
            # A sidecar only exists while a WAL is live. Absent is the common case.
            pass
        except Exception as e:  # pragma: no cover - platform dependent
            report(e)


def open_spool(
    directory: str,
    *,
    max_bytes: int = DEFAULT_MAX_BYTES,
    max_age_ms: int = DEFAULT_MAX_AGE_MS,
    on_error: Callable[[Exception], None] | None = None,
) -> Spool | None:
    """A spool in `directory`, or `None` if one cannot be opened.

    A corrupt or unreadable database file is moved aside and replaced, with the failure
    reported: a client that refuses to start because last week's spool is damaged has
    turned a logging problem into an availability one.
    """

    def report(e: Exception) -> None:
        if on_error is not None:
            try:
                on_error(e)
            except Exception:
                pass

    path = os.path.join(directory, "spool.db")
    for attempt in (1, 2):
        try:
            _create_private(directory, path, report)
            db = sqlite3.connect(path, check_same_thread=False, timeout=5.0)
            # Before the WAL pragma, deliberately: SQLite copies the database's mode onto
            # the -wal and -shm files it then creates, so tightening first means they are
            # born private rather than fixed afterwards.
            _restrict(directory, path, report)
            db.execute("PRAGMA journal_mode = WAL")
            db.execute("PRAGMA synchronous = NORMAL")
            db.execute(SCHEMA)
            db.execute(INDEX)
            db.commit()
            return Spool(db, max_bytes=max_bytes, max_age_ms=max_age_ms, on_error=on_error)
        except Exception as e:
            report(e)
            if attempt == 2:
                return None
            # One retry, after moving the existing file aside. Renamed rather than deleted:
            # whatever is wrong with it may be worth looking at, and it is bounded by being
            # a single file that the next failure overwrites.
            try:
                os.replace(path, path + ".corrupt")
            except Exception:
                return None
    return None
