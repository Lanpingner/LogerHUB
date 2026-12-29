"""A controllable stand-in for the ingest gateway.

Speaks the real frames — `hello`, `ack`, `nack` — and records what it was sent, so the
transport can be tested against a gateway that acks, nacks, withholds `hello`, or drops
the connection on command. The real gateway does none of those on request, which is why
this exists; `verify.mjs` covers the other direction by running against the real one.

Runs `websockets` on its own event loop in a background thread so synchronous tests can
poke it without becoming async themselves.
"""

from __future__ import annotations

import asyncio
import json
import threading
from typing import Any

import websockets
from websockets.asyncio.server import serve


class StubGateway:
    def __init__(self) -> None:
        self.batches: list[dict[str, Any]] = []
        self.headers: dict[str, str] = {}
        self.query: dict[str, str] = {}
        self.path: str = ""
        self.connections = 0
        self._send_hello = True
        self._reject: tuple[int, str] | None = None
        self._hello: dict[str, Any] = {"t": "hello", **{
            "maxEntriesPerBatch": 500, "maxBatchBytes": 1048576, "ackWindow": 8,
        }}
        self._auto_ack = False
        self._sockets: set[Any] = set()
        self._loop: asyncio.AbstractEventLoop | None = None
        self._thread: threading.Thread | None = None
        self._server: Any = None
        self.port = 0
        self._lock = threading.Lock()

    # -- lifecycle -------------------------------------------------------------

    def start(self) -> None:
        ready = threading.Event()

        def run() -> None:
            self._loop = asyncio.new_event_loop()
            asyncio.set_event_loop(self._loop)
            self._loop.run_until_complete(self._serve(ready))
            self._loop.run_forever()

        self._thread = threading.Thread(target=run, daemon=True)
        self._thread.start()
        assert ready.wait(10), "stub gateway did not start"

    async def _serve(self, ready: threading.Event) -> None:
        self._server = await serve(self._handler, "127.0.0.1", 0)
        self.port = self._server.sockets[0].getsockname()[1]
        ready.set()

    @property
    def url(self) -> str:
        return f"ws://127.0.0.1:{self.port}/v1/stream"

    def close(self) -> None:
        """Shut the server down, then the loop, then the thread — in that order.

        Stopping the loop first leaves handler coroutines alive and half-run, and Python
        then prints "connection handler failed" and "no running event loop" for each one
        while pytest raises PytestUnraisableExceptionWarning. None of it indicates a real
        problem, which is exactly why it had to go: a suite whose passing output is full
        of tracebacks is a suite whose output nobody reads.
        """
        if self._loop is None or self._loop.is_closed():
            return

        async def shutdown() -> None:
            if self._server is None:
                return
            self._server.close()
            # Bounded. A handler that closed its own socket — which `reject` does, because
            # that is how the real gateway refuses a key — can leave `wait_closed()`
            # waiting on a close handshake the client has already walked away from. Five
            # seconds of that per test turned this file from 2s into 27s, and none of it
            # was telling us anything: the server is being thrown away either way.
            try:
                await asyncio.wait_for(self._server.wait_closed(), 0.5)
            except (TimeoutError, asyncio.TimeoutError):
                pass

        try:
            asyncio.run_coroutine_threadsafe(shutdown(), self._loop).result(3)
        except Exception:
            pass
        self._loop.call_soon_threadsafe(self._loop.stop)
        if self._thread is not None:
            self._thread.join(timeout=5)
        try:
            self._loop.close()
        except Exception:
            pass

    # -- the handler -----------------------------------------------------------

    async def _handler(self, socket: Any) -> None:
        with self._lock:
            self.connections += 1
            request = socket.request
            self.headers = {k.lower(): v for k, v in request.headers.items()}
            self.path = request.path
            raw = request.path.split("?", 1)
            self.query = dict(
                pair.split("=", 1) for pair in (raw[1].split("&") if len(raw) > 1 else []) if "=" in pair
            )
            self._sockets.add(socket)
            send_hello, auto_ack = self._send_hello, self._auto_ack
            reject = self._reject
        try:
            if reject is not None:
                await socket.close(code=reject[0], reason=reject[1])
                return
            if send_hello:
                await socket.send(json.dumps(self._hello))
            async for message in socket:
                frame = json.loads(message)
                with self._lock:
                    self.batches.append(frame)
                    auto_ack = self._auto_ack
                if auto_ack and frame.get("t") == "batch":
                    await socket.send(json.dumps({"t": "ack", "id": frame["id"]}))
        except websockets.exceptions.ConnectionClosed:
            pass
        finally:
            with self._lock:
                self._sockets.discard(socket)

    # -- control ---------------------------------------------------------------

    def withhold_hello(self) -> None:
        """Accept the socket and say nothing, as a hung or half-deployed gateway would."""
        with self._lock:
            self._send_hello = False

    def reject(self, code: int = 4401, reason: str = "unauthorised") -> None:
        """Upgrade and then close with a code, which is how the real gateway refuses.

        Not a handshake failure: apps/ingest/src/server.ts calls `handleUpgrade` and *then*
        `ws.close(4401)`, so a refused key reaches the client as a close frame on an
        established socket. Reproducing that shape is the only way to test what the client
        reports for it.
        """
        with self._lock:
            self._reject = (code, reason)

    def set_hello(self, **fields: Any) -> None:
        with self._lock:
            self._hello = {"t": "hello", **fields}

    def auto_ack(self, on: bool = True) -> None:
        with self._lock:
            self._auto_ack = on

    def ack(self, batch_id: str) -> None:
        self._broadcast({"t": "ack", "id": batch_id})

    def nack(self, batch_id: str, reason: str = "refused", retryable: bool = True) -> None:
        self._broadcast({"t": "nack", "id": batch_id, "reason": reason, "retryable": retryable})

    def send_raw(self, text: str) -> None:
        """Garbage, to prove the transport does not fall over on it."""
        self._broadcast_text(text)

    def connections_seen(self) -> int:
        """Connections open right now."""
        with self._lock:
            return len(self._sockets)

    def drop_connections(self) -> None:
        """Abort every open socket at the transport, with no close handshake at all.

        `socket.close()` is the wrong tool twice over. It waits for a handshake that
        cannot complete until the handler coroutine — on this same loop — has seen the
        client's reply, which deadlocked the first version of this method; and when fired
        and forgotten it leaves that handler pending forever, so the server's own
        `wait_closed()` then hangs for its full timeout on teardown.

        An abort is also the more honest simulation. A gateway that is killed, or a
        network that drops, does not send a close frame — which makes this the path that
        produces a 1006 on the other end, and the one the transport's reconnect actually
        has to handle.
        """
        with self._lock:
            sockets = list(self._sockets)
        for socket in sockets:
            self._loop.call_soon_threadsafe(socket.transport.abort)

    # -- reading ---------------------------------------------------------------

    def batch_ids(self) -> list[str]:
        with self._lock:
            return [b["id"] for b in self.batches if b.get("t") == "batch"]

    def entries(self) -> list[dict[str, Any]]:
        with self._lock:
            return [e for b in self.batches if b.get("t") == "batch" for e in b.get("entries", [])]

    def times_received(self, batch_id: str) -> int:
        return self.batch_ids().count(batch_id)

    def wait_for_batches(self, n: int, timeout: float = 5.0) -> None:
        deadline = __import__("time").time() + timeout
        while len(self.batch_ids()) < n:
            if __import__("time").time() > deadline:
                raise AssertionError(f"only {len(self.batch_ids())} of {n} batches arrived")
            __import__("time").sleep(0.01)

    def _broadcast(self, frame: dict[str, Any]) -> None:
        self._broadcast_text(json.dumps(frame))

    def _broadcast_text(self, text: str) -> None:
        with self._lock:
            sockets = list(self._sockets)
        for socket in sockets:
            asyncio.run_coroutine_threadsafe(socket.send(text), self._loop).result(5)
