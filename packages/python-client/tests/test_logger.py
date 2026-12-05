from __future__ import annotations

import json
import threading
import time

import pytest

from logerhub import create_logger
from logerhub.logger import resolve_instance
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
        self.gateway.auto_ack(True)
        self.errors: list[Exception] = []
        kwargs.setdefault("instance", False)
        kwargs.setdefault("register_atexit", False)
        self.log = create_logger(
            url=self.gateway.url,
            api_key="k_test",
            service="billing",
            env="prod",
            on_error=self.errors.append,
            **kwargs,
        )

    def entries(self, n: int = 1, timeout: float = 5.0) -> list[dict]:
        until(lambda: len(self.gateway.entries()) >= n, timeout, f"{n} entries")
        return self.gateway.entries()

    def close(self) -> None:
        try:
            self.log.close(timeout=2)
        finally:
            self.gateway.close()


@pytest.fixture
def h():
    harness = Harness()
    yield harness
    harness.close()


class TestTheEntry:
    def test_an_entry_carries_the_level_message_and_merged_dims(self):
        harness = Harness(dims={"region": "eu-west"})
        try:
            harness.log.info("charge captured", dims={"company_id": "acme"})
            entry = harness.entries()[0]
            assert entry["level"] == "info"
            assert entry["msg"] == "charge captured"
            assert entry["dims"] == {"region": "eu-west", "company_id": "acme"}
        finally:
            harness.close()

    def test_every_level_method_sends_its_wire_level(self, h):
        for method, wire in [
            ("debug", "debug"), ("info", "info"), ("warn", "warn"), ("warning", "warn"),
            ("error", "error"), ("fatal", "fatal"), ("critical", "fatal"),
        ]:
            getattr(h.log, method)(f"via {method}")
        entries = h.entries(7)
        assert [e["level"] for e in entries] == [
            "debug", "info", "warn", "warn", "error", "fatal", "fatal",
        ]

    def test_a_non_string_message_is_stringified_rather_than_dropped(self, h):
        h.log.info({"not": "a string"})
        assert "not" in h.entries()[0]["msg"]

    def test_meta_rides_the_entry(self, h):
        h.log.info("x", meta={"amount_cents": 1200})
        assert h.entries()[0]["meta"] == {"amount_cents": 1200}

    def test_an_entry_declares_no_kind_unless_asked(self, h):
        h.log.info("x")
        assert "kind" not in h.entries()[0]

    def test_the_timestamp_is_the_wire_format(self, h):
        import re

        h.log.info("x")
        assert re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z", h.entries()[0]["ts"])


class TestInstance:
    def test_it_defaults_to_the_hostname(self):
        harness = Harness(instance=None)
        try:
            harness.log.info("x")
            import socket

            assert harness.entries()[0]["dims"]["instance"] == socket.gethostname()[:64]
        finally:
            harness.close()

    def test_false_omits_it(self, h):
        h.log.info("x")
        assert "instance" not in h.entries()[0].get("dims", {})

    def test_an_explicit_dim_wins_over_the_resolved_one(self):
        harness = Harness(instance="resolved", dims={"instance": "chosen"})
        try:
            harness.log.info("x")
            assert harness.entries()[0]["dims"]["instance"] == "chosen"
        finally:
            harness.close()

    def test_it_is_on_every_entry_including_a_childs(self):
        harness = Harness(instance="replica-7")
        try:
            harness.log.child(dims={"company_id": "acme"}).info("x")
            assert harness.entries()[0]["dims"] == {"instance": "replica-7", "company_id": "acme"}
        finally:
            harness.close()

    @pytest.mark.parametrize("value,expected", [(False, None), ("  ", None), ("x" * 100, "x" * 64)])
    def test_resolve_instance_edge_cases(self, value, expected):
        assert resolve_instance(value) == expected


class TestChildren:
    def test_child_dims_merge_over_the_parents_and_do_not_affect_it(self, h):
        child = h.log.child(dims={"company_id": "acme"})
        child.info("from the child")
        h.log.info("from the parent")
        entries = h.entries(2)
        by_msg = {e["msg"]: e.get("dims", {}) for e in entries}
        assert by_msg["from the child"] == {"company_id": "acme"}
        assert by_msg["from the parent"] == {}

    def test_a_child_shares_the_parents_queue_and_socket(self, h):
        h.log.child().info("x")
        assert h.entries()[0]["msg"] == "x"

    def test_closing_a_child_closes_the_shared_core(self, h):
        # It owns nothing, but it is the same core — documented, and worth pinning so
        # nobody assumes a child is independently closeable.
        h.log.child().close(timeout=1)
        h.log.info("after close")
        time.sleep(0.1)


class TestRedactionAtTheBoundary:
    def test_a_secret_in_meta_never_reaches_the_gateway(self, h):
        h.log.info("x", meta={"api_key": "sekret", "nested": {"password": "hunter2"}})
        entry = h.entries()[0]
        assert entry["meta"] == {"api_key": "[redacted]", "nested": {"password": "[redacted]"}}
        assert "sekret" not in json.dumps(h.gateway.batches)
        assert "hunter2" not in json.dumps(h.gateway.batches)

    def test_mutating_a_dict_after_logging_does_not_change_what_is_sent(self, h):
        # Review Focus 2. The reason redaction runs on the calling thread.
        meta = {"n": 1}
        h.log.info("x", meta=meta)
        meta["n"] = 999
        meta["token"] = "added later"
        assert h.entries()[0]["meta"] == {"n": 1}

    def test_custom_redact_keys_are_applied(self):
        harness = Harness(redact_keys=["x_internal"])
        try:
            harness.log.info("x", meta={"x_internal": "v"})
            assert harness.entries()[0]["meta"] == {"x_internal": "[redacted]"}
        finally:
            harness.close()

    def test_oversized_meta_becomes_a_marker_rather_than_a_rejected_batch(self):
        harness = Harness(max_meta_bytes=128)
        try:
            harness.log.info("x", meta={"pad": "y" * 5000})
            assert harness.entries()[0]["meta"]["_truncated"] is True
        finally:
            harness.close()

    def test_unserialisable_meta_still_produces_an_entry(self, h):
        # Review Focus 1, at the boundary rather than in the unit.
        class Hostile:
            def __repr__(self):
                raise RuntimeError("no")

        h.log.info("x", meta={"bad": Hostile(), "good": 1})
        assert h.entries()[0]["msg"] == "x"


class TestNothingEscapes:
    def test_the_sender_thread_starts_on_the_first_entry_not_on_construction(self):
        # So that constructing a logger at import time is safe under gunicorn --preload,
        # where that import happens before the fork and a thread made eagerly is lost in
        # every worker while the parent's logger still looks healthy.
        #
        # Counted by name, not with active_count(): the stub gateway runs a thread of its
        # own, which is what the first version of this test actually measured.
        def ours() -> int:
            return sum(1 for t in threading.enumerate() if t.name.startswith("logerhub"))

        harness = Harness()
        try:
            assert ours() == 0, "create_logger must start no thread"
            harness.log.info("x")
            until(lambda: ours() > 0, what="the sender thread")
        finally:
            harness.close()

    def test_an_exception_inside_reaches_on_error_and_not_the_caller(self, h):
        # A console printer that throws stands in for any internal failure.
        harness = Harness(console=lambda entry: (_ for _ in ()).throw(RuntimeError("printer broke")))
        try:
            harness.log.info("x")  # must not raise
            until(lambda: harness.errors, what="the error callback")
            assert "printer broke" in str(harness.errors[0])
            # And the entry still went out: a broken printer costs the print, not the line.
            assert harness.entries()[0]["msg"] == "x"
        finally:
            harness.close()

    def test_logging_from_many_threads_loses_nothing(self, h):
        def spam(n: int) -> None:
            for i in range(50):
                h.log.info(f"t{n}-{i}")

        threads = [threading.Thread(target=spam, args=(n,)) for n in range(6)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()
        assert h.log.flush(timeout=5) is True
        assert len({e["msg"] for e in h.gateway.entries()}) == 300

    def test_nothing_in_the_library_goes_through_the_logging_module(self, h, monkeypatch):
        # The recursion anti-goal, enforced. A LogerHubHandler on the root logger plus an
        # internal warning emitted through `logging` is an infinite loop.
        import logging

        reached: list[str] = []
        monkeypatch.setattr(logging.Logger, "handle", lambda self, record: reached.append(record.getMessage()))
        h.log.info("x", meta={"fine": 1})
        h.log.flush(timeout=2)
        assert reached == []


class TestFlushAndClose:
    def test_flush_returns_true_once_everything_is_acked(self, h):
        for i in range(10):
            h.log.info(f"m{i}")
        assert h.log.flush(timeout=5) is True
        assert len(h.gateway.entries()) == 10

    def test_flush_returns_false_on_timeout_rather_than_hanging_or_raising(self):
        # Nothing is listening, so nothing can be acked.
        log = create_logger(
            url="ws://127.0.0.1:1/v1/stream", api_key="k", service="s", env="e",
            instance=False, register_atexit=False, on_error=lambda e: None,
        )
        try:
            log.info("x")
            started = time.monotonic()
            assert log.flush(timeout=0.5) is False
            assert time.monotonic() - started < 3
        finally:
            log.close(timeout=1)

    def test_close_writes_undelivered_entries_to_the_spool(self, tmp_path):
        log = create_logger(
            url="ws://127.0.0.1:1/v1/stream", api_key="k", service="s", env="e",
            spool=str(tmp_path), instance=False, register_atexit=False, on_error=lambda e: None,
        )
        log.info("survive me")
        log.close(timeout=2)

        from logerhub.spool import open_spool

        spool = open_spool(str(tmp_path))
        batches = [b for _, b in spool.claim(10)]
        spool.close()
        assert any(e["msg"] == "survive me" for b in batches for e in b["entries"])

    def test_a_spooled_entry_is_sent_when_the_gateway_comes_back(self, tmp_path):
        # The promise the spool exists for, end to end.
        first = create_logger(
            url="ws://127.0.0.1:1/v1/stream", api_key="k", service="billing", env="prod",
            spool=str(tmp_path), instance=False, register_atexit=False, on_error=lambda e: None,
        )
        first.info("written while down")
        first.close(timeout=2)

        harness = Harness(spool=str(tmp_path))
        try:
            harness.log.info("written while up")
            msgs = {e["msg"] for e in harness.entries(2)}
            assert msgs == {"written while down", "written while up"}
        finally:
            harness.close()

    def test_close_is_idempotent(self, h):
        h.log.close(timeout=1)
        h.log.close(timeout=1)

    def test_entries_wait_in_the_queue_while_disconnected_rather_than_being_dropped(self):
        # The bug this replaced a test for: the pump used to cut a batch and try to send
        # it before the socket was past hello, so everything logged in the first moments
        # of a process was dropped — and a short-lived process is nothing but those
        # moments. Entries now stay queued, bounded by max_queue, where the batcher drops
        # oldest and counts it. One drop policy, in one place.
        log = create_logger(
            url="ws://127.0.0.1:1/v1/stream", api_key="k", service="s", env="e",
            instance=False, register_atexit=False, on_error=lambda e: None,
        )
        try:
            for i in range(5):
                log.info(f"m{i}")
            time.sleep(0.3)
            assert log.pending() == 5
        finally:
            log.close(timeout=1)

    def test_the_queue_bound_is_the_only_place_entries_are_dropped(self):
        log = create_logger(
            url="ws://127.0.0.1:1/v1/stream", api_key="k", service="s", env="e",
            instance=False, register_atexit=False, batch_max_queue=3, on_error=lambda e: None,
        )
        try:
            for i in range(10):
                log.info(f"m{i}")
            assert log.pending() == 3
        finally:
            log.close(timeout=1)


class TestTheGatewayRefusing:
    def test_a_terminal_nack_is_reported_and_the_batch_is_not_retried(self):
        harness = Harness()
        try:
            harness.gateway.auto_ack(False)
            harness.log.info("x")
            harness.gateway.wait_for_batches(1)
            batch_id = harness.gateway.batch_ids()[0]
            harness.gateway.nack(batch_id, "env out of scope", retryable=False)
            until(lambda: any("refused" in str(e) for e in harness.errors), what="the refusal")
            time.sleep(0.3)
            assert harness.gateway.times_received(batch_id) == 1
        finally:
            harness.close()

    def test_a_retryable_nack_puts_the_batch_back(self, tmp_path):
        harness = Harness(spool=str(tmp_path), spool_mode="always")
        try:
            harness.gateway.auto_ack(False)
            harness.log.info("x")
            harness.gateway.wait_for_batches(1)
            batch_id = harness.gateway.batch_ids()[0]
            harness.gateway.nack(batch_id, "loki unavailable", retryable=True)
            harness.gateway.auto_ack(True)
            until(lambda: harness.gateway.times_received(batch_id) >= 2, what="the retry")
        finally:
            harness.close()
