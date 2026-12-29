"""The public API, and the loop that moves entries from the queue to the socket.

Two decisions shape everything here.

**Redaction happens on the calling thread.** `log.info()` redacts, truncates and freezes
the entry before it is queued. That costs the caller a dict walk, and buys two things the
alternative cannot: a caller is free to keep mutating the dict it just passed, and no
secret ever sits in a queue waiting to be scrubbed by a thread that might not get there.

**The sender thread starts on the first entry, not in `create_logger`.** Constructing a
logger at import time is normal, and under `gunicorn --preload` or Celery that import
happens before the fork — where a thread created eagerly would be lost in every worker
while the parent's logger looked healthy.
"""

from __future__ import annotations

import atexit
import os
import socket as socket_module
import sys
import threading
import time
from typing import Any, Callable, Mapping

from .batcher import Batcher
from .console import SYSLOG_SEVERITY
from .protocol import now_ts, wire_level
from .redact import redact, safe_json, truncate_json
from .spool import Spool, open_spool

MAX_INSTANCE_LENGTH = 64
DEFAULT_META_BYTES = 8192
#: How long `log()` is willing to be slowed by another thread's bookkeeping. Generous,
#: because contention here is microseconds; bounded, because a logging call must never be
#: the thing that wedges a request.
LOCK_TIMEOUT = 2.0


def _rate_limited_stderr() -> Callable[[Exception], None]:
    """The default `on_error`: one line, then quiet for a minute.

    Writes to stderr rather than through `logging`, which would be a loop when a
    LogerHubHandler is installed on the root logger. Rate-limited because the failure this
    reports is usually "the gateway is unreachable", which is true thousands of times a
    second and useful once.
    """
    state = {"last": 0.0, "suppressed": 0}

    def report(e: Exception) -> None:
        now = time.monotonic()
        if now - state["last"] < 60:
            state["suppressed"] += 1
            return
        suppressed = state["suppressed"]
        state["last"], state["suppressed"] = now, 0
        tail = f" ({suppressed} more suppressed)" if suppressed else ""
        try:
            sys.stderr.write(f"[logerhub] {type(e).__name__}: {e}{tail}\n")
        except Exception:
            pass

    return report


class Logger:
    """Created by `create_logger`. Safe to call from any thread, and from any number."""

    def __init__(self, core: _Core, dims: Mapping[str, str]) -> None:
        self._core = core
        self._dims = dict(dims)

    # -- the API ---------------------------------------------------------------

    def log(
        self,
        level: str,
        msg: object,
        *,
        dims: Mapping[str, str] | None = None,
        meta: Mapping[str, Any] | None = None,
        kind: str | None = None,
    ) -> None:
        """Record one entry. Never raises, never blocks on the network."""
        self._core.accept(wire_level(level), msg, self._dims, dims, meta, kind)

    def debug(self, msg: object, **kw: Any) -> None:
        self.log("debug", msg, **kw)

    def info(self, msg: object, **kw: Any) -> None:
        self.log("info", msg, **kw)

    def warn(self, msg: object, **kw: Any) -> None:
        self.log("warn", msg, **kw)

    #: Python's spelling of `warn`. Both exist because `logging` uses this one and a
    #: service's own code uses either; mapping them is cheaper than being right once.
    warning = warn

    def error(self, msg: object, **kw: Any) -> None:
        self.log("error", msg, **kw)

    def fatal(self, msg: object, **kw: Any) -> None:
        self.log("fatal", msg, **kw)

    #: Python's spelling of `fatal`.
    critical = fatal

    def exception(self, msg: object, **kw: Any) -> None:
        """Log at error level with the active exception attached, as `logging` does."""
        meta = dict(kw.pop("meta", None) or {})
        info = sys.exc_info()
        if info[1] is not None:
            import traceback

            meta.setdefault(
                "error",
                {
                    "type": type(info[1]).__name__,
                    "message": str(info[1]),
                    "stack": "".join(traceback.format_exception(*info)),
                },
            )
        self.log("error", msg, meta=meta, **kw)

    def child(self, dims: Mapping[str, str] | None = None) -> Logger:
        """A logger over the same stream with extra dimensions. It owns nothing."""
        merged = dict(self._dims)
        if dims:
            merged.update({k: str(v) for k, v in dims.items() if v is not None})
        return Logger(self._core, merged)

    def task(self, task_id: object, **dims: str) -> Logger:
        """A child bound to one unit of work. `logerhub.task()` without the global."""
        return self.child(dims={"task_id": str(task_id), **dims})

    #: Same function under the word a worker loop tends to use.
    job = task

    def flush(self, timeout: float = 5.0) -> bool:
        """Cut everything queued and wait for it to be acked. True if it all was."""
        return self._core.flush(timeout)

    def close(self, timeout: float = 5.0) -> None:
        """Final drain. Undelivered batches go to the spool for the next process."""
        self._core.close(timeout)

    # -- introspection, for tests and for operators ----------------------------

    @property
    def dims(self) -> dict[str, str]:
        return dict(self._dims)

    def pending(self) -> int:
        """Entries queued but not yet cut into a batch."""
        return self._core.batcher.pending()


def _notice(text: str) -> None:
    """A line for whoever is at the host, never sent: someone whose LOGERHUB_LEVEL seems
    to do nothing needs to be told why."""
    try:
        sys.stderr.write("logerhub: " + text + "\n")
    except Exception:
        pass


class _Core:
    """Everything one logger and its children share: queue, spool, socket, thread."""

    def __init__(
        self,
        *,
        transport_factory: Callable[[_Core], Any],
        batcher: Batcher,
        spool: Spool | None,
        spool_mode: str,
        redact_keys: tuple[str, ...],
        max_meta_bytes: int,
        send_threshold: int | None,
        on_error: Callable[[Exception], None],
        console: Callable[[dict[str, Any]], None] | None,
        make_printer: Callable[[int], Callable[[dict[str, Any]], None]] | None = None,
        local_send: str = "the default (send everything)",
        local_print: str = "printing off",
    ) -> None:
        self.batcher = batcher
        self.spool = spool
        self.spool_mode = spool_mode
        self.redact_keys = redact_keys
        self.max_meta_bytes = max_meta_bytes
        #: Syslog severity at or below which an entry is sent. `None` sends everything.
        self.send_threshold = send_threshold
        self.on_error = on_error
        self.console = console
        #: Levels the LogerHUB console sets for this service. They win over the host's own
        #: (`level`, LOGERHUB_LEVEL, `console_level`, DEBUG) and last for the life of the
        #: process; `{}` hands both back. Swapped whole, so a reader on another thread sees
        #: one state or the other, never a mix.
        self.remote: dict[str, str] = {}
        self._remote_printer: Callable[[dict[str, Any]], None] | None = None
        self._make_printer = make_printer
        self._local_send = local_send
        self._local_print = local_print

        self._transport_factory = transport_factory
        self._transport: Any = None
        self._lock = threading.Lock()
        self._wake = threading.Event()
        self._thread: threading.Thread | None = None
        self._closed = False
        self._pid = os.getpid()
        self._unacked: set[str] = set()

    # -- accepting an entry ----------------------------------------------------

    def accept(
        self,
        level: str,
        msg: object,
        base_dims: Mapping[str, str],
        call_dims: Mapping[str, str] | None,
        meta: Mapping[str, Any] | None,
        kind: str | None,
    ) -> None:
        try:
            entry: dict[str, Any] = {"ts": now_ts(), "level": level, "msg": _as_text(msg)}
            merged = dict(base_dims)
            if call_dims:
                merged.update({k: str(v) for k, v in call_dims.items() if v is not None})
            if merged:
                entry["dims"] = merged
            if kind is not None:
                entry["kind"] = kind
            if meta:
                # Redacted and size-bounded here, on the caller's thread: see the module
                # docstring. `redact` returns a new structure, so the caller's dict is
                # theirs to keep mutating.
                reduced = truncate_json(redact(meta, self.redact_keys), self.max_meta_bytes)
                if reduced is not None:
                    entry["meta"] = reduced
            # The console first, then the send threshold. Deliberately that order: it is
            # what makes `level="info"` with `DEBUG=7` useful — noisy debug on your
            # terminal while the archive stays clean. Filtering before the print would
            # make the two settings fight instead of compose.
            remote = self.remote
            printer = self._remote_printer if "print" in remote else self.console
            if printer is not None:
                try:
                    printer(entry)
                except Exception as e:
                    self.on_error(e)
            threshold = SYSLOG_SEVERITY[remote["send"]] if "send" in remote else self.send_threshold
            if threshold is not None:
                if SYSLOG_SEVERITY.get(level, SYSLOG_SEVERITY["info"]) > threshold:
                    # Not counted as a drop. `droppedSinceLast` means "the queue overflowed
                    # and lines were lost", which an operator should act on; mixing a
                    # configured filter into it would make that number meaningless.
                    return
            self.batcher.add(entry)
            self._ensure_sender()
        except Exception as e:
            # The anti-goal, enforced at the boundary: a logging call cannot take the
            # application down, whatever was handed to it.
            try:
                self.on_error(e)
            except Exception:
                pass

    # -- the sender ------------------------------------------------------------

    def _ensure_sender(self) -> None:
        """Start the sender thread if this process does not have one running."""
        with self._lock:
            if self._closed or self._thread is not None:
                return
            self._pid = os.getpid()
            self._transport = self._transport_factory(self)
            self._transport.start()
            self._thread = threading.Thread(target=self._run, name="logerhub-pump", daemon=True)
            self._thread.start()

    def _run(self) -> None:
        while True:
            with self._lock:
                closed = self._closed
            try:
                self._pump()
            except Exception as e:
                self.on_error(e)
            if closed:
                return
            # Woken by a full batch, or by max_ms, whichever comes first.
            self._wake.wait(self.batcher.max_ms / 1000)
            self._wake.clear()

    def _pump(self) -> None:
        """One turn: replay the spool, then send what the socket will take.

        Nothing is cut out of the queue unless the transport can accept it. Cutting first
        and finding the socket down leaves an entry in hand with nowhere to put it, and
        the first version of this dropped every line logged in the moment before the
        connection came up — the most common moment in a short-lived process.

        While disconnected the entries simply stay queued, bounded by `max_queue`, where
        the batcher drops oldest and counts it. One drop policy, in one place.
        """
        transport = self._transport
        if transport is None:
            return
        if self.spool is not None and transport.can_send():
            for batch_id, batch in self.spool.claim(4):
                if not transport.send(batch_id, safe_json(_with_counters(batch, self.spool))):
                    self.spool.release(batch_id)
                    break
        while transport.can_send() and (frame := self.batcher.cut()) is not None:
            batch_id = str(frame["id"])
            if self.spool is not None:
                pruned = self.spool.pruned_count()
                if pruned:
                    frame["prunedBatchesSinceLast"] = pruned
                if self.spool_mode == "always":
                    self.spool.push(frame)
            with self._lock:
                self._unacked.add(batch_id)
            if transport.send(batch_id, payload := safe_json(frame)):
                continue
            # Lost the race with a close or a full window between can_send and send.
            with self._lock:
                self._unacked.discard(batch_id)
            if self.spool is not None:
                self.spool.push(frame)
            else:
                self.on_error(
                    RuntimeError("no spool configured: a batch was dropped when the socket went down")
                )
            break

    def wake(self) -> None:
        self._wake.set()

    # -- transport callbacks ---------------------------------------------------

    def on_ack(self, batch_id: str) -> None:
        with self._lock:
            self._unacked.discard(batch_id)
        if self.spool is not None:
            self.spool.ack(batch_id)

    def on_nack(self, batch_id: str, reason: str, retryable: bool) -> None:
        with self._lock:
            self._unacked.discard(batch_id)
        if retryable:
            if self.spool is not None:
                self.spool.release(batch_id)
            return
        # A verdict, not a hiccup. Dropped, and said out loud: a batch the gateway refuses
        # on its merits will be refused every time, and silently discarding it would make
        # a configuration error look like quiet.
        if self.spool is not None:
            self.spool.ack(batch_id)
        self.on_error(RuntimeError(f"gateway refused batch {batch_id}: {reason}"))

    def on_levels(self, levels: Mapping[str, str]) -> None:
        """Applies levels from the LogerHUB console, printing one line per change."""
        before = self.remote
        nxt = dict(levels)
        if nxt.get("send") != before.get("send"):
            if nxt.get("send"):
                _notice(f"send level {nxt['send']} set by LogerHUB (overrides {self._local_send})")
            else:
                _notice(f"send level set by LogerHUB cleared (back to {self._local_send})")
        if nxt.get("print") != before.get("print"):
            if nxt.get("print"):
                _notice(f"print level {nxt['print']} set by LogerHUB (overrides {self._local_print})")
                self._remote_printer = self._make_printer(SYSLOG_SEVERITY[nxt["print"]]) if self._make_printer else None
            else:
                _notice(f"print level set by LogerHUB cleared (back to {self._local_print})")
                self._remote_printer = None
        self.remote = nxt

    def on_hello(self, frame: Mapping[str, Any]) -> None:
        self.batcher.set_limits(frame.get("maxEntriesPerBatch"))
        self.wake()

    # -- shutdown --------------------------------------------------------------

    def flush(self, timeout: float) -> bool:
        deadline = time.monotonic() + timeout
        self.wake()
        while time.monotonic() < deadline:
            with self._lock:
                outstanding = len(self._unacked)
            if self.batcher.pending() == 0 and outstanding == 0:
                return True
            self.wake()
            time.sleep(0.02)
        return False

    def close(self, timeout: float) -> None:
        self.flush(min(timeout, 2.0))
        with self._lock:
            if self._closed:
                return
            self._closed = True
            transport, thread = self._transport, self._thread
        self._wake.set()
        # Everything still queued goes to the spool, not to the socket: the next process
        # claims it. This is what makes a restart lossless rather than nearly lossless.
        if self.spool is not None:
            for frame in self.batcher.drain():
                self.spool.push(frame)
        if transport is not None:
            transport.close(timeout=timeout)
        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout=timeout)
        if self.spool is not None:
            self.spool.release_all()
            self.spool.close()

    # -- fork ------------------------------------------------------------------

    def reset_after_fork(self) -> None:
        """Make this logger usable in a freshly forked child.

        Threads do not survive `fork`, so the child inherits a logger whose sender exists
        only as a dead handle. Its queued entries and its spool claims belong to the
        parent, which is still running and will send them — so the child drops the queue
        without counting it as a loss, and lets go of the inherited SQLite handle rather
        than closing it, since closing would flush on a descriptor the parent is using.

        A fresh sender and connection start on the child's first log call.

        **The limit of what this can fix.** If the parent had a *running* sender at the
        moment of the fork, the child may deadlock on its very first network call —
        including a connect that never goes through this library at all. The lock is held
        inside libc by a thread that does not exist in the child, and no Python code can
        release it; CPython warns about exactly this (`DeprecationWarning: This process is
        multi-threaded, use of fork() may lead to deadlocks in the child`). Measured here:
        a raw `websocket.create_connection` in such a child hangs indefinitely.

        This is why the sender starts lazily. A parent that creates a logger and forks
        before logging anything — which is what `gunicorn --preload` and Celery do — has
        no thread to inherit a lock from, and the child is safe. A parent that logs first
        is not, so that case is reported rather than left as a mystery hang.
        """
        if self._thread is not None:
            # Reported, not raised: the child is already in whatever state it is in, and
            # an exception here would surface at an unrelated call site.
            try:
                self.on_error(
                    RuntimeError(
                        "forked from a process whose logerhub sender was already running. "
                        "The child may deadlock on its first network call, in libc rather "
                        "than in this library. Log only after forking, or call log.close() "
                        "in the parent before it forks."
                    )
                )
            except Exception:
                pass
        self._thread = None
        self._transport = None
        self._closed = False
        self._unacked.clear()
        self._wake = threading.Event()
        self._lock = threading.Lock()
        self._pid = os.getpid()
        self.batcher.clear()
        if self.spool is not None:
            self.spool.forget_without_closing()
            self.spool = None


def _as_text(msg: object) -> str:
    if isinstance(msg, str):
        return msg
    try:
        return str(msg)
    except Exception:
        return "[unprintable]"


def _with_counters(batch: dict[str, Any], spool: Spool) -> dict[str, Any]:
    pruned = spool.pruned_count()
    if pruned:
        batch = {**batch, "prunedBatchesSinceLast": pruned}
    return batch


def resolve_instance(option: str | bool | None) -> str | None:
    """The host identity stamped on every entry.

    Defaults to the hostname, which inside a container is the container id — the thing an
    operator actually wants when asking which replica a line came from. `False` opts out.
    """
    if option is False:
        return None
    if isinstance(option, str):
        trimmed = option.strip()
        return trimmed[:MAX_INSTANCE_LENGTH] or None
    try:
        name = socket_module.gethostname()
        return name[:MAX_INSTANCE_LENGTH] if name else None
    except Exception:
        return None


_LIVE: list[_Core] = []


def _reset_all_after_fork() -> None:
    for core in list(_LIVE):
        try:
            core.reset_after_fork()
        except Exception:
            pass


if hasattr(os, "register_at_fork"):
    os.register_at_fork(after_in_child=_reset_all_after_fork)


_GLOBAL: Logger | None = None
_GLOBAL_LOCK = threading.Lock()


class _Unconfigured:
    """What `get()` returns before `init()` has been called.

    Neither of the obvious options is right. Raising would take down a worker at its first
    log line, deep inside a job, for a configuration mistake made at startup — and a
    logging library must not be the thing that breaks the program. Silently discarding is
    worse, because it is the failure this whole client is built to avoid.

    So: accept every call, count them, and say so on stderr once. The lines are gone, but
    nobody has to wonder why.
    """

    def __init__(self) -> None:
        self._discarded = 0
        self._reported = False

    def _note(self) -> None:
        self._discarded += 1
        if self._reported:
            return
        self._reported = True
        try:
            sys.stderr.write(
                "[logerhub] a log call was made before logerhub.init(); entries are being "
                "discarded. Call logerhub.init(url=…, api_key=…, service=…, env=…) at startup.\n"
            )
        except Exception:
            pass

    def log(self, *_a: Any, **_kw: Any) -> None:
        self._note()

    def debug(self, *_a: Any, **_kw: Any) -> None:
        self._note()

    def info(self, *_a: Any, **_kw: Any) -> None:
        self._note()

    def warn(self, *_a: Any, **_kw: Any) -> None:
        self._note()

    warning = warn

    def error(self, *_a: Any, **_kw: Any) -> None:
        self._note()

    def fatal(self, *_a: Any, **_kw: Any) -> None:
        self._note()

    critical = fatal

    def exception(self, *_a: Any, **_kw: Any) -> None:
        self._note()

    def child(self, *_a: Any, **_kw: Any) -> "_Unconfigured":
        return self

    def flush(self, *_a: Any, **_kw: Any) -> bool:
        return True

    def close(self, *_a: Any, **_kw: Any) -> None:
        return None

    def pending(self) -> int:
        return 0

    @property
    def dims(self) -> dict[str, str]:
        return {}

    @property
    def discarded(self) -> int:
        return self._discarded


_UNCONFIGURED = _Unconfigured()


def init(*, replace: bool = False, **kwargs: Any) -> Logger:
    """Create the process-wide logger, once, and return it.

    The point of a global here is that a worker's components do not have the logger. A
    job's id is known at the top of a loop while the lines come from functions three calls
    down that have no business taking a logger parameter — so they reach for this instead.

    Called twice without `replace=True`, the first logger is kept and the second call
    reported. Two modules both initialising is a mistake, and the harmful resolution is
    the other one: closing a live logger out from under whatever is already using it would
    drop the lines in its queue.
    """
    global _GLOBAL
    with _GLOBAL_LOCK:
        if _GLOBAL is not None and not replace:
            existing = _GLOBAL
            try:
                existing._core.on_error(
                    RuntimeError("logerhub.init() was called twice; the first logger is still in use")
                )
            except Exception:
                pass
            return existing
        previous = _GLOBAL
        _GLOBAL = create_logger(**kwargs)
    if previous is not None:
        # Outside the lock: close() drains and joins a thread, and holding the lock
        # through it would block every `get()` in the process for as long as that takes.
        try:
            previous.close(2.0)
        except Exception:
            pass
    return _GLOBAL


def get() -> Any:
    """The process-wide logger, or a loud no-op if `init()` has not been called."""
    with _GLOBAL_LOCK:
        return _GLOBAL if _GLOBAL is not None else _UNCONFIGURED


def task(task_id: Any, **dims: str) -> Any:
    """A handle for one unit of work, on the process-wide logger.

    Not a new type — it is the child logger that already existed, with the dimension
    already filled in:

        job = logerhub.task(work_item_id)
        job.info("Starting work item", meta={"param": param})
        job.info(f"Finished Task {work_item_id} with result {result}",
                 meta={"task": {"ok": result == 0, "result": result, "duration_ms": elapsed}})

    Every line it writes carries `task_id`, so the console groups them and the Tasks page
    shows the job as one row. Declaring the outcome stays the job's own `meta.task`,
    because only the job knows it.

    The point of going through the global is the shape of a worker: the id is known at the
    top of a loop and the lines come from components several calls down, which have no
    business taking a logger parameter. They call this instead.
    """
    return get().child(dims={"task_id": str(task_id), **dims})


#: `job` reads better in a worker loop, `task` matches the `task_id` field and the
#: console's page. Same function; use whichever fits the code around it.
job = task


def close(timeout: float = 5.0) -> None:
    """Close the process-wide logger and forget it. Safe to call when there is none."""
    global _GLOBAL
    with _GLOBAL_LOCK:
        logger, _GLOBAL = _GLOBAL, None
    if logger is not None:
        logger.close(timeout)


def create_logger(
    *,
    url: str,
    api_key: str,
    service: str,
    env: str,
    dims: Mapping[str, str] | None = None,
    instance: str | bool | None = None,
    spool: str | None = None,
    spool_mode: str = "on-failure",
    spool_max_bytes: int | None = None,
    spool_max_age_ms: int | None = None,
    redact_keys: tuple[str, ...] | list[str] = (),
    max_meta_bytes: int = DEFAULT_META_BYTES,
    batch_max_entries: int = 500,
    batch_max_ms: int = 1000,
    batch_max_queue: int = 10_000,
    tls_verify: bool = True,
    ca_file: str | None = None,
    level: str | int | None = None,
    console: bool | Callable[[dict[str, Any]], None] | None = None,
    console_level: str | int | None = None,
    console_color: bool | None = None,
    on_error: Callable[[Exception], None] | None = None,
    register_atexit: bool = True,
) -> Logger:
    """Build a logger. Nothing connects until the first entry is logged."""
    from .transport import Transport  # here, so `import logerhub` does not need websocket

    report = on_error or _rate_limited_stderr()

    spool_handle: Spool | None = None
    if spool:
        kwargs: dict[str, Any] = {"on_error": report}
        if spool_max_bytes is not None:
            kwargs["max_bytes"] = spool_max_bytes
        if spool_max_age_ms is not None:
            kwargs["max_age_ms"] = spool_max_age_ms
        spool_handle = open_spool(spool, **kwargs)

    # `console` left unset means "let the environment decide", so `DEBUG=6 python app.py`
    # turns on a filtered local echo with no code change — which is the point of having an
    # env var at all. Passing `console=True/False` in code still wins over it.
    from .console import level_from_env, parse_console_level, printer_for, send_level_from_env, wants_console

    # What reaches the gateway, and only that: the console is written first and this runs
    # after, so `console_level="debug"` with `level="info"` keeps the terminal verbose
    # while the archive stays clean. A line below the threshold is simply never stored,
    # with no second copy anywhere — hence the default of None, meaning send everything,
    # because a logging client should not quietly decide what is not worth keeping.
    send_threshold = parse_console_level(level) if level is not None else send_level_from_env()

    printer: Callable[[dict[str, Any]], None] | None = None
    if callable(console):
        printer = console
    else:
        explicit = parse_console_level(console_level) if console_level is not None else None
        from_env = level_from_env()
        if console is True:
            threshold = explicit if explicit is not None else (from_env if from_env is not None else 7)
        elif console is False:
            threshold = None
        else:
            # Unset: on only if the environment said something, and off if it said off.
            threshold = explicit if explicit is not None else (from_env if wants_console() else None)
        if threshold is not None:
            printer = printer_for(threshold, colour=console_color)

    # For levels the LogerHUB console sets: a print level turns printing on at that level,
    # through the caller's own printer when they gave one.
    custom = console if callable(console) else None

    def make_printer(threshold: int) -> Callable[[dict[str, Any]], None]:
        if custom is None:
            return printer_for(threshold, colour=console_color)

        def filtered(entry: dict[str, Any]) -> None:
            if SYSLOG_SEVERITY.get(str(entry.get("level", "info")), SYSLOG_SEVERITY["info"]) <= threshold:
                custom(entry)

        return filtered

    if level is not None:
        local_send = f"level={level!r}"
    elif os.environ.get("LOGERHUB_LEVEL") is not None:
        local_send = "LOGERHUB_LEVEL=" + os.environ["LOGERHUB_LEVEL"]
    else:
        local_send = "the default (send everything)"
    env_name = next((n for n in ("LOGERHUB_CONSOLE_LEVEL", "DEBUG") if os.environ.get(n) is not None), None)
    if console_level is not None:
        local_print = f"console_level={console_level!r}"
    elif env_name is not None:
        local_print = env_name + "=" + os.environ[env_name]
    else:
        local_print = "printing everything" if console is True else "printing off"

    batcher = Batcher(max_entries=batch_max_entries, max_ms=batch_max_ms, max_queue=batch_max_queue)

    def make_transport(core: _Core) -> Any:
        return Transport(
            url=url,
            api_key=api_key,
            service=service,
            env=env,
            on_ack=core.on_ack,
            on_nack=core.on_nack,
            on_hello=core.on_hello,
            on_levels=core.on_levels,
            on_error=core.on_error,
            tls_verify=tls_verify,
            ca_file=ca_file,
        )

    core = _Core(
        transport_factory=make_transport,
        batcher=batcher,
        spool=spool_handle,
        spool_mode=spool_mode if spool_mode in ("on-failure", "always") else "on-failure",
        redact_keys=tuple(redact_keys),
        max_meta_bytes=max_meta_bytes,
        send_threshold=send_threshold,
        on_error=report,
        console=printer,
        make_printer=make_printer,
        local_send=local_send,
        local_print=local_print,
    )
    batcher._on_cut = core.wake
    _LIVE.append(core)

    base = dict(dims or {})
    resolved = resolve_instance(instance)
    if resolved is not None:
        # Under the caller's own dims, deliberately: an explicit `dims={"instance": …}`
        # is a decision and wins.
        base = {"instance": resolved, **base}

    if register_atexit:
        # Daemon thread plus atexit: a crashed or exiting interpreter is never held open
        # by logging, but an orderly exit still drains.
        atexit.register(lambda: core.close(2.0))
    return Logger(core, base)
