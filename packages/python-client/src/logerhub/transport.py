"""The sender: one thread, one socket, the ack window and the backoff.

Mirrors `packages/client/src/transport.ts`. The contract with the caller is narrow on
purpose:

- `send` returns False rather than queueing when the socket is down or the ack window is
  full, so the caller spools instead of holding batches in memory it cannot bound.
- `on_nack` is called with `retryable`, and the distinction is load-bearing: a gateway
  that refuses a batch on its merits — an env out of scope, a malformed entry — will
  refuse it every time, and retrying is an infinite loop that also blocks everything
  behind it.
- Nothing escapes this module. Every callback into the application is guarded, because a
  broken handler must not take the sender thread with it and silently stop all logging.
"""

from __future__ import annotations

import json
import random
import ssl
import threading
import time
from typing import Any, Callable
from urllib.parse import quote

import websocket

from .protocol import HELLO_DEFAULTS, parse_server_frame, parse_service_levels

DEFAULT_ACK_TIMEOUT_MS = 30_000
DEFAULT_HELLO_TIMEOUT_MS = 10_000
DEFAULT_BACKOFF = (500, 30_000)
DEFAULT_STABLE_MS = 10_000


#: What the gateway's own close codes mean, and what to do about each. The codes come from
#: apps/ingest/src/server.ts, which deliberately keeps the *reason* opaque — "unauthorised"
#: or "forbidden" and nothing more, because a detailed reason is an oracle for anyone
#: guessing keys. The code is the part meant to be read, so this is where it gets read.
CLOSE_CODES: dict[int, str] = {
    4401: (
        "the gateway rejected the API key (4401 unauthorised): it is malformed, unknown, "
        "disabled, or its secret does not match"
    ),
    4403: (
        "the gateway refused this connection (4403 forbidden): the key's service or env "
        "scope does not cover the service and env you passed, the env is not an acceptable "
        "shape, or this address is not on the key's IP allowlist"
    ),
    4429: (
        "too many concurrent connections for this key (4429): one process needs very few, "
        "so this usually means old connections are not being closed"
    ),
    1006: (
        "the connection died without a close frame (1006): a network drop, a proxy idle "
        "timeout, or something in front of the gateway that is not the gateway"
    ),
}


def explain_close(payload: object) -> str:
    """A close frame's payload as a sentence an operator can act on.

    The payload is a 2-byte big-endian code and an optional reason. A frame with neither
    says only that the gateway hung up, which is still worth saying plainly rather than
    reporting as a missing hello.
    """
    code: int | None = None
    reason = ""
    if isinstance(payload, (bytes, bytearray)) and len(payload) >= 2:
        code = int.from_bytes(bytes(payload[:2]), "big")
        reason = bytes(payload[2:]).decode("utf-8", "replace")
    if code is None:
        return "the gateway closed the connection before sending hello, with no code"
    known = CLOSE_CODES.get(code)
    if known is not None:
        return known
    suffix = f": {reason}" if reason else ""
    return f"the gateway closed the connection with code {code} before sending hello{suffix}"


class Transport:
    def __init__(
        self,
        *,
        url: str,
        api_key: str,
        service: str,
        env: str,
        on_ack: Callable[[str], None],
        on_nack: Callable[[str, str, bool], None],
        on_hello: Callable[[dict[str, Any]], None],
        on_error: Callable[[Exception], None],
        on_backoff: Callable[[float], None] | None = None,
        on_levels: Callable[[dict[str, str]], None] | None = None,
        tls_verify: bool = True,
        ca_file: str | None = None,
        ack_timeout_ms: int = DEFAULT_ACK_TIMEOUT_MS,
        hello_timeout_ms: int = DEFAULT_HELLO_TIMEOUT_MS,
        backoff: tuple[int, int] = DEFAULT_BACKOFF,
        stable_ms: int = DEFAULT_STABLE_MS,
    ) -> None:
        self._on_levels = on_levels
        self._url = url
        self._api_key = api_key
        self._service = service
        self._env = env
        self._on_ack = on_ack
        self._on_nack = on_nack
        self._on_hello = on_hello
        self._on_error = on_error
        self._on_backoff = on_backoff
        self._tls_verify = tls_verify
        self._ca_file = ca_file
        self._ack_timeout = ack_timeout_ms / 1000
        self._hello_timeout = hello_timeout_ms / 1000
        self._backoff = backoff
        self._stable_ms = stable_ms

        self._lock = threading.RLock()
        self._socket: websocket.WebSocket | None = None
        self._ready = False  # hello seen: accepted is not the same as ready
        self._ack_window = HELLO_DEFAULTS["ackWindow"]
        self._in_flight: dict[str, float] = {}  # batch id -> sent at
        self._attempt = 0
        self._closed = False
        self._thread: threading.Thread | None = None
        self._wake = threading.Event()

    # -- lifecycle -------------------------------------------------------------

    def start(self) -> None:
        with self._lock:
            if self._thread is not None or self._closed:
                return
            self._thread = threading.Thread(target=self._run, name="logerhub-sender", daemon=True)
            self._thread.start()

    def close(self, timeout: float = 5.0) -> None:
        """Stop. In-flight batches are deliberately not nacked.

        They are already in the spool, and the next process claims them. Nacking them here
        would have the caller write them a second time.
        """
        with self._lock:
            if self._closed:
                return
            self._closed = True
            socket = self._socket
            self._socket = None
            self._ready = False
        self._wake.set()
        if socket is not None:
            try:
                socket.close()
            except Exception:
                pass
        thread = self._thread
        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout=timeout)

    def connected(self) -> bool:
        """Open *and* past `hello`. Accepting the socket is not being ready."""
        with self._lock:
            return self._ready and self._socket is not None

    def attempt(self) -> int:
        with self._lock:
            return self._attempt

    def in_flight(self) -> list[str]:
        with self._lock:
            return list(self._in_flight)

    # -- sending ---------------------------------------------------------------

    def can_send(self) -> bool:
        """True when a batch would be accepted right now.

        The caller asks *before* cutting a batch out of the queue. Cutting first and
        discovering the socket is down leaves an entry in hand with nowhere to put it —
        which is how the first version of the pump dropped every line logged in the
        moments before the connection came up.
        """
        with self._lock:
            return (
                not self._closed
                and self._ready
                and self._socket is not None
                and len(self._in_flight) < self._ack_window
            )

    def send(self, batch_id: str, payload: str) -> bool:
        """Send a serialised batch frame. False means "not sent — spool it"."""
        with self._lock:
            if self._closed or not self._ready or self._socket is None:
                return False
            if len(self._in_flight) >= self._ack_window:
                return False
            socket = self._socket
            self._in_flight[batch_id] = time.monotonic()
        try:
            socket.send(payload)
            return True
        except Exception as e:
            with self._lock:
                self._in_flight.pop(batch_id, None)
            self._report(e)
            return False

    # -- the thread ------------------------------------------------------------

    def _run(self) -> None:
        while not self._closed:
            try:
                self._connect_and_pump()
            except Exception as e:
                # A close we asked for is not a failure. `close()` sets the flag and then
                # closes the socket, so whatever recv was in flight raises — and reporting
                # that put "the gateway closed the connection" on stderr at the end of
                # every clean shutdown, which is the kind of noise that teaches people to
                # ignore this channel.
                if not self._closed:
                    self._report(e)
            if self._closed:
                break
            self._fail_in_flight("connection closed")
            self._sleep_backoff()

    def _connect_and_pump(self) -> None:
        url = f"{self._url}?service={quote(self._service, safe='')}&env={quote(self._env, safe='')}"
        sslopt: dict[str, Any] = {}
        if url.startswith("wss://"):
            if self._tls_verify:
                sslopt = {"cert_reqs": ssl.CERT_REQUIRED, "check_hostname": True}
                if self._ca_file:
                    sslopt["ca_certs"] = self._ca_file
            else:
                # Documented in the README with what it costs: anyone on the path can read
                # every line and forge new ones.
                sslopt = {"cert_reqs": ssl.CERT_NONE, "check_hostname": False}

        socket = websocket.create_connection(
            url,
            header={"Authorization": f"Bearer {self._api_key}"},
            timeout=self._hello_timeout,
            sslopt=sslopt or None,
            enable_multithread=True,
        )
        connected_at = time.monotonic()
        with self._lock:
            if self._closed:
                socket.close()
                return
            self._socket = socket
            self._ready = False

        try:
            self._await_hello(socket)
            # Only now is the connection usable, so only now does a successful attempt
            # count: a socket that is accepted and then hangs is not a success.
            socket.settimeout(0.25)
            while not self._closed:
                self._pump_once(socket)
                self._expire_in_flight()
                if time.monotonic() - connected_at > self._stable_ms / 1000:
                    with self._lock:
                        self._attempt = 0
        finally:
            with self._lock:
                self._ready = False
                if self._socket is socket:
                    self._socket = None
            try:
                socket.close()
            except Exception:
                pass

    def _await_hello(self, socket: websocket.WebSocket) -> None:
        """Wait for the gateway's `hello`, or explain precisely why none came.

        The gateway rejects a connection by *completing* the upgrade and then closing with
        its own code — 4401 unauthorised, 4403 forbidden, 4429 too many connections. So a
        refused key arrives here, not as a handshake failure, and the first version of this
        reported every one of them as "the gateway did not send hello first": true,
        useless, and actively misleading when the real answer was a typo in an API key.

        `recv()` turns a close frame into an empty string and drops the code, so the frame
        is read at the level below it, where the code and reason are still there.
        """
        socket.settimeout(self._hello_timeout)
        try:
            opcode, frame_data = socket.recv_data_frame(True)
        except websocket.WebSocketTimeoutException as e:
            # Named, rather than left as the library's bare "timed out". A gateway that
            # accepts the socket and says nothing is a specific and diagnosable
            # condition — half-deployed, wedged, or something terminating TLS that is not
            # the gateway — and the operator reading on_error needs to be told which.
            raise TimeoutError(
                f"the gateway accepted the connection but sent no hello within {self._hello_timeout:g}s"
            ) from e
        except websocket.WebSocketConnectionClosedException as e:
            raise ConnectionError("the gateway closed the connection without sending hello") from e

        if opcode == websocket.ABNF.OPCODE_CLOSE:
            raise ConnectionError(explain_close(frame_data.data))

        raw = frame_data.data
        if isinstance(raw, bytes):
            raw = raw.decode("utf-8", "replace")
        parsed = parse_server_frame(raw)
        if parsed is None or parsed.get("t") != "hello":
            raise RuntimeError(f"the gateway's first frame was not hello: {str(raw)[:120]!r}")
        frame = parsed
        with self._lock:
            window = frame.get("ackWindow")
            self._ack_window = window if isinstance(window, int) and window >= 1 else HELLO_DEFAULTS["ackWindow"]
            self._ready = True
        self._guard(lambda: self._on_hello(frame))
        # Absent from gateways that predate central levels: then nothing changes.
        if "levels" in frame:
            self._deliver_levels(frame.get("levels"))

    def _pump_once(self, socket: websocket.WebSocket) -> None:
        try:
            raw = socket.recv()
        except websocket.WebSocketTimeoutException:
            return
        if raw == "" or raw is None:
            raise RuntimeError("the gateway closed the connection")
        frame = parse_server_frame(raw)
        if frame is None:
            # Unreadable or unknown: dropped, never half-applied. A frame understood in
            # part is how an ack gets attributed to the wrong batch.
            return
        kind = frame.get("t")
        if kind == "config":
            self._deliver_levels(frame.get("levels"))
            return
        batch_id = frame.get("id")
        if not isinstance(batch_id, str):
            return
        with self._lock:
            known = self._in_flight.pop(batch_id, None)
        if known is None:
            # An ack for something we never sent, or already gave up on.
            return
        if kind == "ack":
            self._guard(lambda: self._on_ack(batch_id))
        elif kind == "nack":
            reason = frame.get("reason")
            retryable = frame.get("retryable")
            self._guard(
                lambda: self._on_nack(
                    batch_id,
                    reason if isinstance(reason, str) else "nacked",
                    # Absent means retryable: a gateway that did not say is a gateway we
                    # should try again, not one whose silence costs the batch.
                    True if retryable is None else bool(retryable),
                )
            )

    def _deliver_levels(self, raw: object) -> None:
        levels = parse_service_levels(raw)
        if levels is None or self._on_levels is None:
            return
        on_levels = self._on_levels
        self._guard(lambda: on_levels(levels))

    def _expire_in_flight(self) -> None:
        now = time.monotonic()
        with self._lock:
            stale = [bid for bid, sent in self._in_flight.items() if now - sent > self._ack_timeout]
            for bid in stale:
                self._in_flight.pop(bid, None)
        for bid in stale:
            self._guard(lambda bid=bid: self._on_nack(bid, "ack timed out", True))

    def _fail_in_flight(self, reason: str) -> None:
        with self._lock:
            ids = list(self._in_flight)
            self._in_flight.clear()
        for bid in ids:
            self._guard(lambda bid=bid: self._on_nack(bid, reason, True))

    def _sleep_backoff(self) -> None:
        base, ceiling = self._backoff
        with self._lock:
            attempt = self._attempt
            self._attempt = min(attempt + 1, 30)
        # Full jitter: without it every client of a gateway that just restarted retries in
        # lockstep and knocks it over again.
        delay = random.uniform(0, min(ceiling, base * (2**attempt)) / 1000)
        if self._on_backoff is not None:
            self._guard(lambda: self._on_backoff(delay))
        self._wake.wait(delay)
        self._wake.clear()

    # -- plumbing --------------------------------------------------------------

    def _guard(self, fn: Callable[[], None]) -> None:
        """Run an application callback. Its failure is reported, never propagated."""
        try:
            fn()
        except Exception as e:
            self._report(e)

    def _report(self, e: Exception) -> None:
        try:
            self._on_error(e)
        except Exception:
            pass
