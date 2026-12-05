from __future__ import annotations

import os
import sys
import time

import pytest

from logerhub import create_logger
from stub_gateway import StubGateway

pytestmark = pytest.mark.skipif(not hasattr(os, "fork"), reason="fork is POSIX only")


def until(predicate, timeout: float = 10.0, what: str = "condition") -> None:
    deadline = time.time() + timeout
    while not predicate():
        if time.time() > deadline:
            raise AssertionError(f"timed out waiting for {what}")
        time.sleep(0.02)


@pytest.fixture
def gateway():
    gw = StubGateway()
    gw.start()
    gw.auto_ack(True)
    yield gw
    gw.close()


def msgs(gw: StubGateway) -> set[str]:
    return {e["msg"] for e in gw.entries()}


def in_child(body) -> None:
    """Run `body` in a forked child and assert it exited cleanly.

    `os._exit` rather than a normal return, so the child never runs pytest's atexit
    handlers or flushes the parent's buffers a second time.
    """
    pid = os.fork()
    if pid == 0:
        code = 0
        try:
            body()
        except BaseException:
            import traceback

            traceback.print_exc()
            code = 1
        finally:
            sys.stderr.flush()
            os._exit(code)
    _, status = os.waitpid(pid, 0)
    assert os.waitstatus_to_exitcode(status) == 0, "the child failed; its traceback is above"


class TestForkBeforeTheThreadStarts:
    def test_both_processes_log_after_a_fork_between_creation_and_first_use(self, gateway):
        """Review Focus 3, and the common case: gunicorn --preload and Celery both import
        the application — creating the logger — and then fork."""
        log = create_logger(
            url=gateway.url, api_key="k", service="billing", env="prod",
            instance=False, register_atexit=False, on_error=lambda e: None,
        )

        def child() -> None:
            log.info("from the child")
            log.flush(timeout=5)

        in_child(child)
        log.info("from the parent")
        log.flush(timeout=5)
        until(lambda: {"from the child", "from the parent"} <= msgs(gateway), what="both lines")
        log.close(timeout=2)

    def test_each_process_gets_its_own_connection(self, gateway):
        log = create_logger(
            url=gateway.url, api_key="k", service="billing", env="prod",
            instance=False, register_atexit=False, on_error=lambda e: None,
        )
        log.info("parent")
        log.flush(timeout=5)
        connections_before = gateway.connections

        in_child(lambda: (log.info("child"), log.flush(timeout=5)))
        until(lambda: gateway.connections > connections_before, what="the child's own connection")
        log.close(timeout=2)


class TestForkAfterTheThreadStarts:
    def test_a_fork_after_the_sender_is_running_leaves_a_working_child(self, gateway):
        # Threads do not survive fork: the child inherits a dead handle where its sender
        # should be. Without the reset it would queue forever and log nothing.
        log = create_logger(
            url=gateway.url, api_key="k", service="billing", env="prod",
            instance=False, register_atexit=False, on_error=lambda e: None,
        )
        log.info("before the fork")
        log.flush(timeout=5)

        in_child(lambda: (log.info("after the fork, from the child"), log.flush(timeout=5)))
        until(lambda: "after the fork, from the child" in msgs(gateway), what="the child's line")
        log.close(timeout=2)

    def test_the_parent_keeps_working_after_the_child_exits(self, gateway):
        log = create_logger(
            url=gateway.url, api_key="k", service="billing", env="prod",
            instance=False, register_atexit=False, on_error=lambda e: None,
        )
        log.info("first")
        log.flush(timeout=5)
        in_child(lambda: (log.info("child"), log.flush(timeout=5)))
        log.info("after the child")
        assert log.flush(timeout=5) is True
        until(lambda: "after the child" in msgs(gateway), what="the parent's later line")
        log.close(timeout=2)

    def test_the_child_does_not_resend_what_the_parent_had_queued(self, gateway):
        # Those entries are the parent's; it is still running and will send them. The
        # child dropping them without counting a loss is the right answer, and sending
        # them twice is the wrong one.
        #
        # The parent's connection is allowed to settle before the fork. Forking *during*
        # a connect deadlocks the child in libc — see
        # TestForkingWhileTheSenderRuns below — so a test that did it would be measuring
        # the operating system, not this code.
        log = create_logger(
            url=gateway.url, api_key="k", service="billing", env="prod",
            instance=False, register_atexit=False, batch_max_ms=60_000, on_error=lambda e: None,
        )
        log.info("settle the connection")
        assert log.flush(timeout=5) is True

        log.info("queued in the parent")  # not flushed: still queued when the fork happens
        in_child(lambda: (log.info("the child's own"), log.flush(timeout=5)))
        until(lambda: "the child's own" in msgs(gateway), what="the child's line")
        assert "queued in the parent" not in msgs(gateway)
        log.flush(timeout=5)
        until(lambda: "queued in the parent" in msgs(gateway), what="the parent's line")
        entries = [e for e in gateway.entries() if e["msg"] == "queued in the parent"]
        assert len(entries) == 1, "the parent's entry must be sent once, by the parent"
        log.close(timeout=2)


class TestForkingWhileTheSenderRuns:
    """The limit of what this library can fix, recorded so nobody rediscovers it.

    If the parent has a running sender when it forks, the child can deadlock on its first
    network call — a plain `websocket.create_connection` with no logerhub involved hangs
    indefinitely, because a lock inside libc is held by a thread the child does not have.
    CPython warns about it; no Python code can release it.

    So it is not fixed, it is *reported*. These tests pin the report, which is the
    difference between an operator reading one actionable line and chasing a hang.
    """

    def test_a_child_forked_from_a_running_sender_is_told_so(self, gateway):
        errors: list[Exception] = []
        log = create_logger(
            url=gateway.url, api_key="k", service="billing", env="prod",
            instance=False, register_atexit=False, on_error=errors.append,
        )
        log.info("start the sender")
        log.flush(timeout=5)

        read, write = os.pipe()
        pid = os.fork()
        if pid == 0:
            # The at-fork handler has already run by now. Report what it said, over a
            # pipe, and do no networking at all — that is the part that may deadlock.
            os.close(read)
            said = ";".join(str(e) for e in errors)
            os.write(write, said.encode()[:4000])
            os.close(write)
            os._exit(0)
        os.close(write)
        said = os.read(read, 4000).decode()
        os.close(read)
        os.waitpid(pid, 0)
        assert "may deadlock" in said
        assert "log.close()" in said, "the report has to say what to do instead"
        log.close(timeout=2)

    def test_a_child_forked_before_any_logging_is_not_warned(self, gateway):
        # The supported shape, and the reason the sender starts lazily: create the logger
        # at import, fork, log in the workers.
        errors: list[Exception] = []
        log = create_logger(
            url=gateway.url, api_key="k", service="billing", env="prod",
            instance=False, register_atexit=False, on_error=errors.append,
        )
        read, write = os.pipe()
        pid = os.fork()
        if pid == 0:
            os.close(read)
            log.info("from a clean child")
            log.flush(timeout=5)
            os.write(write, ";".join(str(e) for e in errors).encode()[:4000])
            os.close(write)
            os._exit(0)
        os.close(write)
        said = os.read(read, 4000).decode()
        os.close(read)
        os.waitpid(pid, 0)
        assert "may deadlock" not in said
        until(lambda: "from a clean child" in msgs(gateway), what="the child's line")
        log.close(timeout=2)


class TestTheSpoolAcrossAFork:
    def test_the_child_does_not_write_to_the_parents_spool(self, gateway, tmp_path):
        """A SQLite handle shared across a fork is a corruption risk, so the child lets go
        of the inherited one rather than closing it — closing would flush on a descriptor
        the parent is still using."""
        log = create_logger(
            url=gateway.url, api_key="k", service="billing", env="prod",
            spool=str(tmp_path), instance=False, register_atexit=False, on_error=lambda e: None,
        )
        log.info("parent")
        log.flush(timeout=5)

        def child() -> None:
            log.info("child")
            log.flush(timeout=5)
            # The child's logger has no spool at all, by design.
            assert log._core.spool is None

        in_child(child)
        until(lambda: {"parent", "child"} <= msgs(gateway), what="both lines")
        log.close(timeout=2)

    def test_the_parents_spool_is_still_usable_after_the_child_exits(self, gateway, tmp_path):
        log = create_logger(
            url=gateway.url, api_key="k", service="billing", env="prod",
            spool=str(tmp_path), spool_mode="always", instance=False,
            register_atexit=False, on_error=lambda e: None,
        )
        in_child(lambda: (log.info("child"), log.flush(timeout=5)))
        log.info("parent after the child")
        assert log.flush(timeout=5) is True
        log.close(timeout=2)
        # And the file is readable afterwards, which is what corruption would cost.
        from logerhub.spool import open_spool

        spool = open_spool(str(tmp_path))
        assert spool is not None
        spool.close()
