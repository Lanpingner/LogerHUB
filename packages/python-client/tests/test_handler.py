from __future__ import annotations

import json
import logging
import time

import pytest

from logerhub import LogerHubHandler, create_logger
from logerhub.console import SYSLOG_SEVERITY, format_entry
from logerhub.handler import wire_level_for
from stub_gateway import StubGateway


def until(predicate, timeout: float = 5.0, what: str = "condition") -> None:
    deadline = time.time() + timeout
    while not predicate():
        if time.time() > deadline:
            raise AssertionError(f"timed out waiting for {what}")
        time.sleep(0.01)


@pytest.fixture
def wired():
    gateway = StubGateway()
    gateway.start()
    gateway.auto_ack(True)
    log = create_logger(
        url=gateway.url, api_key="k", service="billing", env="prod",
        instance=False, register_atexit=False, on_error=lambda e: None,
    )
    handler = LogerHubHandler(log)
    pylogger = logging.getLogger("billing.invoices")
    pylogger.setLevel(logging.DEBUG)
    pylogger.addHandler(handler)
    pylogger.propagate = False

    class Wired:
        def __init__(self):
            self.gateway, self.log, self.pylogger, self.handler = gateway, log, pylogger, handler

        def entries(self, n: int = 1):
            until(lambda: len(self.gateway.entries()) >= n, what=f"{n} entries")
            return self.gateway.entries()

    try:
        yield Wired()
    finally:
        pylogger.removeHandler(handler)
        log.close(timeout=2)
        gateway.close()


class TestLevelMapping:
    @pytest.mark.parametrize(
        "levelno,wire",
        [
            (logging.DEBUG, "debug"),
            (logging.INFO, "info"),
            (logging.WARNING, "warn"),
            (logging.ERROR, "error"),
            (logging.CRITICAL, "fatal"),
            (5, "debug"),    # below DEBUG
            (15, "debug"),   # between DEBUG and INFO: rounds DOWN
            (25, "info"),    # the common custom "NOTICE": an info, not a warn
            (35, "warn"),
            (45, "error"),
            (99, "fatal"),   # above CRITICAL
            (0, "debug"),    # NOTSET
        ],
    )
    def test_python_levels_map_to_wire_levels(self, levelno, wire):
        # Rounding down, never up: claiming a warning the application did not claim is
        # worse than under-reporting severity.
        assert wire_level_for(levelno) == wire

    def test_the_mapping_is_applied_end_to_end(self, wired):
        wired.pylogger.warning("careful")
        assert wired.entries()[0]["level"] == "warn"

    def test_critical_arrives_as_fatal(self, wired):
        wired.pylogger.critical("down")
        assert wired.entries()[0]["level"] == "fatal"


class TestTheMessage:
    def test_the_interpolated_message_is_sent_not_a_formatters_output(self, wired):
        wired.handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
        wired.pylogger.info("charged %s cents for %s", 1200, "acme")
        entry = wired.entries()[0]
        assert entry["msg"] == "charged 1200 cents for acme"
        # The formatter's level and timestamp would duplicate fields the entry carries.
        assert "INFO" not in entry["msg"]

    def test_the_logger_name_rides_meta(self, wired):
        wired.pylogger.info("x")
        assert wired.entries()[0]["meta"]["logger"] == "billing.invoices"

    def test_the_root_logger_name_is_not_recorded(self):
        # "root" says nothing, and shipping it on every line is noise.
        record = logging.LogRecord("root", logging.INFO, "f", 1, "m", None, None)
        _, meta = LogerHubHandler.__dict__["_extract"](
            LogerHubHandler.__new__(LogerHubHandler), record
        )
        assert "logger" not in meta


class TestExceptions:
    def test_exc_info_becomes_a_structured_error_in_meta(self, wired):
        try:
            raise ValueError("the invoice total went negative")
        except ValueError:
            wired.pylogger.exception("could not charge")
        error = wired.entries()[0]["meta"]["error"]
        assert error["type"] == "ValueError"
        assert error["message"] == "the invoice total went negative"
        assert "ValueError" in error["stack"]

    def test_a_record_with_no_exception_carries_no_error(self, wired):
        wired.pylogger.info("fine")
        assert "error" not in wired.entries()[0].get("meta", {})

    def test_stack_info_is_kept_separately_from_an_exception(self, wired):
        wired.pylogger.info("where am i", stack_info=True)
        assert "stack" in wired.entries()[0]["meta"]


class TestExtra:
    def test_dims_and_meta_are_read_from_extra(self, wired):
        wired.pylogger.info("x", extra={"dims": {"company_id": "acme"}, "meta": {"n": 1}})
        entry = wired.entries()[0]
        assert entry["dims"]["company_id"] == "acme"
        assert entry["meta"]["n"] == 1

    def test_other_extra_keys_are_ignored(self, wired):
        # `extra` is a namespace the application owns, and a library may attach anything
        # to it. Hoovering it up would ship things nobody meant to send.
        wired.pylogger.info("x", extra={"other": "ignored", "secret_thing": "nope"})
        assert "nope" not in json.dumps(wired.entries()[0])

    def test_task_id_is_accepted_at_the_top_of_extra(self, wired):
        # Because extra={"task_id": job.id} is what anyone writes first, and being
        # pedantic about nesting it would cost the grouping the field exists for.
        wired.pylogger.info("step one", extra={"task_id": "import-42"})
        wired.pylogger.info("step two", extra={"task_id": "import-42"})
        entries = wired.entries(2)
        assert {e["dims"]["task_id"] for e in entries} == {"import-42"}

    def test_a_task_id_inside_dims_wins_over_the_shorthand(self, wired):
        wired.pylogger.info("x", extra={"task_id": "shorthand", "dims": {"task_id": "explicit"}})
        assert wired.entries()[0]["dims"]["task_id"] == "explicit"

    def test_a_secret_in_extra_meta_is_still_redacted(self, wired):
        wired.pylogger.info("x", extra={"meta": {"api_key": "sekret"}})
        assert wired.entries()[0]["meta"]["api_key"] == "[redacted]"

    def test_a_non_mapping_dims_is_ignored_rather_than_fatal(self, wired):
        wired.pylogger.info("x", extra={"dims": "not a mapping"})
        assert wired.entries()[0]["msg"] == "x"


class TestNoRecursionAndNoNoise:
    def test_a_handler_on_the_root_logger_with_a_broken_logger_terminates(self):
        # The anti-goal as an executable check. A handler that emitted its own failures
        # through `logging` would recurse without bound here.
        class Broken:
            def log(self, *a, **k):
                raise RuntimeError("the logger is broken")

        root = logging.getLogger()
        handler = LogerHubHandler(Broken())  # type: ignore[arg-type]
        root.addHandler(handler)
        try:
            root.error("boom")  # must simply return
        finally:
            root.removeHandler(handler)

    def test_a_failing_emit_prints_nothing_to_stderr(self, capsys):
        class Broken:
            def log(self, *a, **k):
                raise RuntimeError("nope")

        logger = logging.getLogger("quiet.test")
        logger.propagate = False
        handler = LogerHubHandler(Broken())  # type: ignore[arg-type]
        logger.addHandler(handler)
        try:
            logger.error("boom")
        finally:
            logger.removeHandler(handler)
        # logging.Handler.handleError would print a traceback per record; these failures
        # are systemic, so that is one line of noise per log call.
        assert capsys.readouterr().err == ""

    def test_the_handler_respects_its_own_level(self, wired):
        wired.handler.setLevel(logging.ERROR)
        wired.pylogger.info("filtered out")
        wired.pylogger.error("let through")
        assert [e["msg"] for e in wired.entries()] == ["let through"]


class TestTheLocalConsole:
    def test_format_entry_shows_the_level_message_and_dims(self):
        line = format_entry({"ts": "T", "level": "warn", "msg": "careful", "dims": {"company_id": "acme"}})
        assert "WARN" in line and "careful" in line and "company_id=acme" in line

    def test_the_instance_is_left_out_of_a_local_line(self):
        # It is the same string on every line of a local run: noise on a developer's
        # screen, while still essential in the gateway.
        line = format_entry({"ts": "T", "level": "info", "msg": "m", "dims": {"instance": "laptop"}})
        assert "laptop" not in line

    def test_the_console_goes_to_stderr_so_stdout_stays_clean(self, capsys):
        from logerhub.console import print_entry

        print_entry({"ts": "T", "level": "info", "msg": "hello"})
        captured = capsys.readouterr()
        assert captured.out == "", "stdout is a CLI's output and an MCP server's protocol"
        assert "hello" in captured.err


class TestWhereTheLevelActuallyFilters:
    """`root.setLevel(INFO)` does not stop a child logger's debug records.

    The level is checked once, at the logger the call was made on: `isEnabledFor` asks
    `getEffectiveLevel`, which walks up to the first logger with a level **explicitly
    set** and stops there. A child with its own level never consults root's. Once the
    record exists it propagates to ancestors' *handlers*, and `callHandlers` checks only
    `handler.level` — it never re-checks an ancestor logger's level.

    So `root.setLevel` governs only the loggers that inherit from it, and anything calling
    `setLevel` on itself — a library, or an application's own wrapper — is exempt. These
    tests pin that, and pin the two places that do work.
    """

    @pytest.fixture
    def wired_root(self):
        gateway = StubGateway()
        gateway.start()
        gateway.auto_ack(True)
        log = create_logger(
            url=gateway.url, api_key="k", service="s", env="prod",
            instance=False, register_atexit=False, on_error=lambda e: None,
        )
        previous_handlers = logging.root.handlers[:]
        previous_level = logging.root.level
        logging.root.handlers[:] = []
        # A handler on the *root* logger captures every library in the process too — the
        # first run of these tests shipped `connection open` from `websockets`, which is
        # the stub gateway logging about the test's own connection. Not an artefact: it is
        # what attaching to root means, and a service with chatty dependencies will ship
        # their records as well. Silenced here so the assertions are about this client.
        noisy = logging.getLogger("websockets")
        previous_propagate = noisy.propagate
        noisy.propagate = False

        class Wired:
            def __init__(self):
                self.gateway, self.log = gateway, log

            def attach(self, **kw):
                handler = LogerHubHandler(log, **kw)
                logging.root.addHandler(handler)
                return handler

            def sent(self):
                assert log.flush(timeout=5) is True
                return [e["msg"] for e in gateway.entries()]

        try:
            yield Wired()
        finally:
            logging.root.handlers[:] = previous_handlers
            logging.root.setLevel(previous_level)
            noisy.propagate = previous_propagate
            logging.getLogger("component.with.own.level").setLevel(logging.NOTSET)
            log.close(timeout=2)
            gateway.close()

    def test_root_set_level_does_not_stop_a_child_that_set_its_own(self, wired_root):
        # The reported surprise, pinned so nobody argues with it later.
        wired_root.attach()
        logging.root.setLevel(logging.INFO)
        child = logging.getLogger("component.with.own.level")
        child.setLevel(logging.DEBUG)
        child.debug("slipped past root")
        assert "slipped past root" in wired_root.sent()

    def test_root_set_level_does_stop_a_child_that_inherits(self, wired_root):
        wired_root.attach()
        logging.root.setLevel(logging.INFO)
        logging.getLogger("component.that.inherits").debug("filtered")
        logging.getLogger("component.that.inherits").info("kept")
        assert wired_root.sent() == ["kept"]

    def test_the_handler_level_stops_it_whatever_the_loggers_say(self, wired_root):
        # The reliable place: callHandlers checks this for every record from every logger.
        wired_root.attach(level=logging.INFO)
        logging.root.setLevel(logging.DEBUG)
        child = logging.getLogger("component.with.own.level")
        child.setLevel(logging.DEBUG)
        child.debug("stopped at the handler")
        child.info("let through")
        assert wired_root.sent() == ["let through"]

    def test_the_client_level_stops_it_too_and_covers_the_native_api(self, wired_root):
        # The other reliable place, and the only one that also covers `log.debug(...)`
        # called directly, which never goes near `logging`.
        wired_root.log._core.send_threshold = SYSLOG_SEVERITY["info"]
        wired_root.attach()
        logging.root.setLevel(logging.DEBUG)
        child = logging.getLogger("component.with.own.level")
        child.setLevel(logging.DEBUG)
        child.debug("stopped at the client")
        wired_root.log.debug("native debug, never touched logging")
        child.info("let through")
        assert wired_root.sent() == ["let through"]

    def test_a_handler_on_root_also_captures_other_libraries(self, wired_root):
        """Worth knowing before adding this to the root logger.

        Every library that logs through `logging` and propagates — and almost all of them
        do — ships its records too. That is often what you want, and it can also multiply
        your volume by something you did not choose. Attach to your own logger instead, or
        set `propagate = False` on the noisy ones.
        """
        wired_root.attach()
        logging.root.setLevel(logging.INFO)
        logging.getLogger("some.third.party.library").info("not written by your code")
        assert "not written by your code" in wired_root.sent()
