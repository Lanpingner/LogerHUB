from __future__ import annotations

import json
import threading
import time

import pytest

from logerhub.transport import Transport
from stub_gateway import StubGateway


def until(predicate, timeout: float = 5.0, what: str = "condition") -> None:
    deadline = time.time() + timeout
    while not predicate():
        if time.time() > deadline:
            raise AssertionError(f"timed out waiting for {what}")
        time.sleep(0.01)


class Harness:
    def __init__(self, **kwargs):
        self.gateway = StubGateway()
        self.gateway.start()
        self.acks: list[str] = []
        self.nacks: list[tuple[str, bool]] = []
        self.hellos: list[dict] = []
        self.errors: list[Exception] = []
        self.transport = Transport(
            url=self.gateway.url,
            api_key="k_test",
            service="billing",
            env="prod",
            on_ack=self.acks.append,
            on_nack=lambda batch_id, reason, retryable: self.nacks.append((batch_id, retryable)),
            on_hello=self.hellos.append,
            on_error=self.errors.append,
            **kwargs,
        )

    def start_and_connect(self) -> None:
        self.transport.start()
        until(self.transport.connected, what="the transport to connect")

    def send(self, batch_id: str, entries=None) -> bool:
        frame = {"t": "batch", "id": batch_id, "entries": entries or [{"ts": "t", "level": "info", "msg": "m"}]}
        return self.transport.send(batch_id, json.dumps(frame))

    def close(self) -> None:
        self.transport.close(timeout=3)
        self.gateway.close()


@pytest.fixture
def h():
    harness = Harness()
    yield harness
    harness.close()


class TestTheHandshake:
    def test_it_connects_with_the_bearer_key_and_the_service_and_env_query(self, h):
        # Exactly what apps/ingest/src/server.ts authorise() reads: a bad shape here is a
        # 4401 close that looks like a bad key.
        h.start_and_connect()
        assert h.gateway.headers["authorization"] == "Bearer k_test"
        assert h.gateway.query == {"service": "billing", "env": "prod"}

    def test_the_service_and_env_are_url_encoded(self):
        harness = Harness()
        harness.transport._env = "pre prod"  # a value that must not break the query
        try:
            harness.transport.start()
            until(harness.transport.connected)
            assert harness.gateway.query["env"] == "pre%20prod"
        finally:
            harness.close()

    def test_the_hello_frame_reaches_on_hello(self, h):
        h.start_and_connect()
        until(lambda: h.hellos, what="hello")
        assert h.hellos[0]["ackWindow"] == 8

    def test_a_gateway_that_never_sends_hello_times_out_and_does_not_look_connected(self):
        # Review Focus 4. Accepting the socket is not the same as being ready, and a
        # client that queues forever against a half-deployed gateway has no way to say so.
        harness = Harness(hello_timeout_ms=300)
        harness.gateway.withhold_hello()
        try:
            harness.transport.start()
            until(lambda: harness.errors, what="a hello timeout")
            assert any("hello" in str(e) for e in harness.errors)
            assert harness.transport.connected() is False
        finally:
            harness.close()

    def test_garbage_from_the_gateway_is_ignored_rather_than_fatal(self, h):
        h.start_and_connect()
        h.gateway.send_raw("this is not a frame")
        h.gateway.send_raw('{"t":"unknown"}')
        time.sleep(0.1)
        assert h.transport.connected() is True
        assert h.send("b1") is True


class TestSendingAndAcks:
    def test_a_batch_is_sent_and_its_ack_reaches_on_ack(self, h):
        h.start_and_connect()
        assert h.send("b1") is True
        h.gateway.wait_for_batches(1)
        h.gateway.ack("b1")
        until(lambda: h.acks == ["b1"], what="the ack")

    def test_send_refuses_when_the_socket_is_not_open(self, h):
        # The caller spools what send refuses; returning True here would lose the batch.
        assert h.send("b1") is False

    def test_a_retryable_nack_reaches_on_nack(self, h):
        h.start_and_connect()
        h.send("b1")
        h.gateway.wait_for_batches(1)
        h.gateway.nack("b1", "loki unavailable", retryable=True)
        until(lambda: h.nacks == [("b1", True)], what="the nack")

    def test_a_terminal_nack_is_reported_once_and_never_retried(self, h):
        # Review Focus 5. A verdict, not a hiccup: retrying a batch the gateway refuses on
        # its merits is an infinite loop that also never delivers anything else.
        h.start_and_connect()
        h.send("b1")
        h.gateway.wait_for_batches(1)
        h.gateway.nack("b1", "env out of scope", retryable=False)
        until(lambda: h.nacks == [("b1", False)], what="the terminal nack")
        time.sleep(0.2)
        assert h.gateway.times_received("b1") == 1
        assert h.nacks == [("b1", False)]

    def test_an_unacked_batch_times_out_and_is_nacked_as_retryable(self):
        harness = Harness(ack_timeout_ms=200)
        try:
            harness.start_and_connect()
            harness.send("b1")
            until(lambda: harness.nacks, timeout=3, what="the ack timeout")
            assert harness.nacks == [("b1", True)]
        finally:
            harness.close()

    def test_an_ack_for_a_batch_we_never_sent_is_ignored(self, h):
        h.start_and_connect()
        h.gateway.ack("never-sent")
        time.sleep(0.1)
        assert h.acks == []


class TestTheAckWindow:
    def test_send_refuses_once_the_window_is_full_so_the_caller_can_spool(self, h):
        h.start_and_connect()
        until(lambda: h.hellos, what="hello")
        results = [h.send(f"b{i}") for i in range(10)]
        assert results.count(True) == 8, "hello advertised ackWindow 8"
        assert results.count(False) == 2

    def test_an_ack_frees_a_slot(self, h):
        h.start_and_connect()
        until(lambda: h.hellos)
        for i in range(8):
            h.send(f"b{i}")
        assert h.send("b8") is False
        h.gateway.ack("b0")
        until(lambda: h.acks, what="the ack")
        assert h.send("b8") is True

    def test_the_window_comes_from_hello_not_from_the_default(self):
        harness = Harness()
        harness.gateway.set_hello(maxEntriesPerBatch=500, maxBatchBytes=1048576, ackWindow=2)
        try:
            harness.start_and_connect()
            until(lambda: harness.hellos)
            assert [harness.send(f"b{i}") for i in range(4)].count(True) == 2
        finally:
            harness.close()

    def test_in_flight_lists_what_was_sent_and_not_yet_acked(self, h):
        h.start_and_connect()
        h.send("b1")
        h.send("b2")
        assert set(h.transport.in_flight()) == {"b1", "b2"}
        h.gateway.wait_for_batches(2)
        h.gateway.ack("b1")
        until(lambda: h.transport.in_flight() == ["b2"], what="b1 to clear")


class TestReconnecting:
    def test_a_dropped_connection_nacks_its_in_flight_batches_as_retryable(self, h):
        h.start_and_connect()
        h.send("b1")
        h.gateway.wait_for_batches(1)
        h.gateway.drop_connections()
        until(lambda: h.nacks == [("b1", True)], what="the drop to nack b1")

    def test_it_reconnects_after_a_drop(self, h):
        h.start_and_connect()
        h.gateway.drop_connections()
        until(lambda: h.gateway.connections >= 2, timeout=10, what="a reconnect")
        until(h.transport.connected, timeout=10, what="the new connection")
        assert h.send("after") is True

    def test_the_reconnect_delay_grows_and_is_reported(self):
        # Against a port nothing listens on, so every attempt fails.
        delays: list[float] = []
        transport = Transport(
            url="ws://127.0.0.1:1/v1/stream",
            api_key="k",
            service="s",
            env="e",
            on_ack=lambda *_: None,
            on_nack=lambda *_: None,
            on_hello=lambda *_: None,
            on_error=lambda *_: None,
            on_backoff=delays.append,
            backoff=(10, 200),
        )
        transport.start()
        try:
            until(lambda: len(delays) >= 4, timeout=10, what="four backoff reports")
            # Full jitter, so each delay is bounded rather than exact; the ceiling is what
            # matters, because an unbounded one hammers a gateway that is already down.
            assert all(0 <= d <= 0.2 for d in delays)
            assert max(delays) > min(delays), "the delay should grow"
        finally:
            transport.close(timeout=2)

    def test_the_attempt_counter_resets_after_a_connection_holds(self, h):
        # Otherwise a service that reconnects once an hour eventually waits the maximum
        # before its first retry, having been healthy the whole time.
        h.transport._stable_ms = 50
        h.start_and_connect()
        time.sleep(0.2)
        assert h.transport.attempt() == 0


class TestClosing:
    def test_close_is_idempotent(self, h):
        h.start_and_connect()
        h.transport.close(timeout=2)
        h.transport.close(timeout=2)

    def test_close_does_not_nack_what_is_in_flight(self, h):
        # Those batches are in the spool. Nacking them on the way out would have the
        # caller write them a second time.
        h.start_and_connect()
        h.send("b1")
        h.gateway.wait_for_batches(1)
        h.transport.close(timeout=2)
        assert h.nacks == []

    def test_send_after_close_refuses_rather_than_raising(self, h):
        h.start_and_connect()
        h.transport.close(timeout=2)
        assert h.send("b1") is False

    def test_closing_a_transport_that_never_connected_returns(self):
        transport = Transport(
            url="ws://127.0.0.1:1/v1/stream", api_key="k", service="s", env="e",
            on_ack=lambda *_: None, on_nack=lambda *_: None,
            on_hello=lambda *_: None, on_error=lambda *_: None,
        )
        transport.start()
        transport.close(timeout=2)


class TestNothingEscapes:
    def test_a_throwing_callback_does_not_kill_the_sender_thread(self, h):
        def boom(_batch_id):
            raise RuntimeError("the application's handler is broken")

        h.transport._on_ack = boom
        h.start_and_connect()
        h.send("b1")
        h.gateway.wait_for_batches(1)
        h.gateway.ack("b1")
        time.sleep(0.2)
        assert h.transport.connected() is True, "the thread must survive its own callbacks"
        assert h.send("b2") is True


class TestWhenTheGatewayRefuses:
    """The gateway rejects a key by completing the upgrade and *then* closing with a code.

    So a bad key does not fail the handshake — it arrives as a close frame on an
    established socket, which is why the first version of this client reported every
    rejection as "the gateway did not send hello first". True, useless, and actively
    misleading when the real answer was a typo in an API key.
    """

    @pytest.mark.parametrize(
        "code,expected",
        [
            (4401, "rejected the API key"),
            (4403, "forbidden"),
            (4429, "too many concurrent connections"),
        ],
    )
    def test_the_close_code_is_explained_not_discarded(self, code, expected):
        harness = Harness(hello_timeout_ms=1000)
        harness.gateway.reject(code, "opaque")
        try:
            harness.transport.start()
            until(lambda: harness.errors, timeout=5, what="the rejection to be reported")
            said = " ".join(str(e) for e in harness.errors)
            assert expected in said
            # And the old message must not come back.
            assert "did not send hello first" not in said
            assert harness.transport.connected() is False
        finally:
            harness.close()

    def test_the_code_itself_is_in_the_message(self):
        harness = Harness(hello_timeout_ms=1000)
        harness.gateway.reject(4401, "unauthorised")
        try:
            harness.transport.start()
            until(lambda: harness.errors, timeout=5, what="the rejection")
            assert "4401" in " ".join(str(e) for e in harness.errors)
        finally:
            harness.close()

    def test_an_unknown_code_is_still_reported_with_its_number_and_reason(self):
        harness = Harness(hello_timeout_ms=1000)
        harness.gateway.reject(4999, "something new")
        try:
            harness.transport.start()
            until(lambda: harness.errors, timeout=5, what="the rejection")
            said = " ".join(str(e) for e in harness.errors)
            assert "4999" in said and "something new" in said
        finally:
            harness.close()

    def test_a_first_frame_that_is_not_hello_says_what_it_was(self):
        # Distinct from a close: here the gateway spoke, just not the expected frame, and
        # quoting it is what tells an operator they are talking to the wrong server.
        harness = Harness(hello_timeout_ms=1000)
        harness.gateway.withhold_hello()
        try:
            harness.transport.start()
            until(lambda: harness.gateway.connections > 0, timeout=5, what="a connection")
            harness.gateway.send_raw('{"t":"ack","id":"nope"}')
            until(lambda: harness.errors, timeout=5, what="the complaint")
            said = " ".join(str(e) for e in harness.errors)
            assert "not hello" in said and "ack" in said
        finally:
            harness.close()


class TestShutdownIsQuiet:
    def test_a_clean_close_reports_nothing(self, h):
        # The socket we close out from under our own recv raises, and reporting that put
        # "the gateway closed the connection" on stderr at the end of every clean run.
        # Noise on a channel reserved for real failures teaches people to ignore it.
        h.start_and_connect()
        h.send("b1")
        h.gateway.wait_for_batches(1)
        h.gateway.ack("b1")
        until(lambda: h.acks, what="the ack")
        h.transport.close(timeout=3)
        time.sleep(0.2)
        assert h.errors == [], f"a clean shutdown reported: {[str(e) for e in h.errors]}"

    def test_a_real_failure_is_still_reported(self):
        # The guard must not swallow the thing it sits next to.
        harness = Harness(hello_timeout_ms=300)
        harness.gateway.reject(4401, "unauthorised")
        try:
            harness.transport.start()
            until(lambda: harness.errors, timeout=5, what="the rejection")
        finally:
            harness.close()
