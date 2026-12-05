from __future__ import annotations

import time

import pytest

from logerhub import LogerHubHandler, create_logger
from logerhub.console import (
    LEVEL_COLOR,
    MOST_VERBOSE,
    SYSLOG_SEVERITY,
    addresses_us,
    colour_wanted,
    format_entry,
    level_from_env,
    parse_console_level,
    printer_for,
    resolve_env,
    wants_console,
)
from stub_gateway import StubGateway


class TestTheScale:
    def test_it_is_the_syslog_scale_higher_meaning_more_output(self):
        assert SYSLOG_SEVERITY == {"fatal": 2, "error": 3, "warn": 4, "info": 6, "debug": 7}

    def test_six_is_info_and_higher(self):
        # The value asked for. Everything at or above info, debug excluded.
        shown = {level for level, severity in SYSLOG_SEVERITY.items() if severity <= 6}
        assert shown == {"info", "warn", "error", "fatal"}

    def test_seven_adds_debug(self):
        shown = {level for level, severity in SYSLOG_SEVERITY.items() if severity <= 7}
        assert shown == {"debug", "info", "warn", "error", "fatal"}

    def test_five_excludes_info_which_is_faithful_and_surprising(self):
        # syslog's 5 is `notice`, ranked above `info`. Pinned because it is the one value
        # on the scale that does something a reader would not predict.
        assert SYSLOG_SEVERITY["info"] > 5
        shown = {level for level, severity in SYSLOG_SEVERITY.items() if severity <= 5}
        assert shown == {"warn", "error", "fatal"}

    @pytest.mark.parametrize(
        "value,expected",
        [
            ("6", 6), (6, 6), ("7", 7), ("0", 0),
            ("info", 6), ("INFO", 6), ("  warn  ", 4), ("error", 3), ("fatal", 2), ("debug", 7),
            # Python's own spellings, since someone will reach for them.
            ("warning", 4), ("critical", 2),
            # Words, because DEBUG=true is at least as common as DEBUG=6 and reading it
            # as a number would silence the console.
            ("true", MOST_VERBOSE), ("yes", MOST_VERBOSE), ("on", MOST_VERBOSE), ("all", MOST_VERBOSE),
            (True, MOST_VERBOSE),
            ("false", None), ("off", None), ("none", None), ("silent", None), (False, None),
            # Out of range clamps rather than failing: 99 plainly means "everything".
            ("99", 7), ("-3", 0),
            # A typo picks nothing rather than guessing a verbosity nobody chose.
            ("junk", None), ("", None), ("  ", None), (None, None), (object(), None),
        ],
    )
    def test_parse_console_level(self, value, expected):
        assert parse_console_level(value) == expected


class TestTheEnvironment:
    def test_the_namespaced_variable_wins_over_debug(self):
        # So an application already using DEBUG for its own purposes can set the console
        # level without arguing with it.
        env = {"LOGERHUB_CONSOLE_LEVEL": "warn", "DEBUG": "7"}
        assert level_from_env(env) == 4

    def test_debug_is_read_when_the_namespaced_one_is_absent(self):
        assert level_from_env({"DEBUG": "6"}) == 6

    def test_nothing_set_is_distinguishable_from_set_to_off(self):
        # `off` means "no console"; an unset variable means "nobody said", and the two have
        # to lead to different behaviour or `off` cannot turn anything off. Shown on the
        # namespaced variable, since `DEBUG=off` is now read as somebody else's boolean.
        assert level_from_env({}) is None and wants_console({}) is False
        off = {"LOGERHUB_CONSOLE_LEVEL": "off"}
        assert level_from_env(off) is None and wants_console(off) is True

    @pytest.mark.parametrize("value", ["True", "true", "1", "0", "false", "off", "on", "yes", "no"])
    def test_a_boolean_looking_debug_is_somebody_elses_variable(self, value):
        """`DEBUG` is not ours, and half the Python world sets it as a boolean.

        Reading `DEBUG=True` as "verbosity 7" would mean an app that merely has Django's
        DEBUG in its environment starts echoing every line — with its dims and meta — to
        stderr, a second destination for the data that nobody chose. So a boolean-looking
        value is treated as not addressed to us and the console stays off.
        """
        assert addresses_us("DEBUG", value) is False
        assert resolve_env({"DEBUG": value}) == (False, None)

    @pytest.mark.parametrize("value,expected", [("6", 6), ("7", 7), ("2", 2), ("info", 6), ("WARN", 4)])
    def test_an_unambiguous_debug_is_read(self, value, expected):
        # What was actually asked for still works: a level name, or a number from 2 to 7.
        assert resolve_env({"DEBUG": value}) == (True, expected)

    def test_the_namespaced_variable_takes_booleans_because_it_can_only_be_ours(self):
        assert resolve_env({"LOGERHUB_CONSOLE_LEVEL": "true"}) == (True, MOST_VERBOSE)
        assert resolve_env({"LOGERHUB_CONSOLE_LEVEL": "off"}) == (True, None)
        # And a fatal-only console, which `DEBUG=1` can no longer reach, is still sayable.
        assert resolve_env({"LOGERHUB_CONSOLE_LEVEL": "1"}) == (True, 1)
        assert resolve_env({"LOGERHUB_CONSOLE_LEVEL": "fatal"}) == (True, 2)

    def test_the_namespaced_variable_wins_over_an_unrelated_debug(self):
        assert resolve_env({"DEBUG": "True", "LOGERHUB_CONSOLE_LEVEL": "info"}) == (True, 6)


class TestFiltering:
    def _printed(self, threshold: int, levels: list[str], capsys) -> list[str]:
        printer = printer_for(threshold)
        for level in levels:
            printer({"ts": "T", "level": level, "msg": "m-" + level})
        return [line for line in capsys.readouterr().err.splitlines() if line]

    def test_six_prints_info_and_above_and_drops_debug(self, capsys):
        out = self._printed(6, ["debug", "info", "warn", "error", "fatal"], capsys)
        assert [l.split("m-")[1] for l in out] == ["info", "warn", "error", "fatal"]

    def test_three_prints_only_error_and_fatal(self, capsys):
        out = self._printed(3, ["debug", "info", "warn", "error", "fatal"], capsys)
        assert [l.split("m-")[1] for l in out] == ["error", "fatal"]

    def test_an_unknown_level_is_treated_as_info_rather_than_dropped(self, capsys):
        # Matching the client's rule everywhere else: a level nobody recognises must not
        # cost the line.
        out = self._printed(6, ["verbose"], capsys)
        assert len(out) == 1


class TestThroughTheLogger:
    @pytest.fixture
    def gateway(self):
        gw = StubGateway()
        gw.start()
        gw.auto_ack(True)
        yield gw
        gw.close()

    def build(self, gw, monkeypatch, env: dict[str, str] | None = None, **kw):
        for name in ("LOGERHUB_CONSOLE_LEVEL", "DEBUG"):
            monkeypatch.delenv(name, raising=False)
        for name, value in (env or {}).items():
            monkeypatch.setenv(name, value)
        return create_logger(
            url=gw.url, api_key="k", service="s", env="prod",
            instance=False, register_atexit=False, on_error=lambda e: None, **kw,
        )

    def test_debug_6_in_the_environment_switches_the_console_on_filtered(self, gateway, monkeypatch, capsys):
        # The whole request: set it when starting the app, no code change.
        log = self.build(gateway, monkeypatch, env={"DEBUG": "6"})
        try:
            log.debug("not shown")
            log.info("shown")
            log.error("also shown")
            err = capsys.readouterr().err
            assert "not shown" not in err
            assert "shown" in err and "also shown" in err
        finally:
            log.close(timeout=2)

    def test_nothing_in_the_environment_means_no_console(self, gateway, monkeypatch, capsys):
        log = self.build(gateway, monkeypatch)
        try:
            log.info("quiet")
            assert capsys.readouterr().err == ""
        finally:
            log.close(timeout=2)

    def test_an_unrelated_django_debug_does_not_start_echoing(self, gateway, monkeypatch, capsys):
        # The security review's finding, as a test: having DEBUG=True in the environment
        # for another framework must not turn this library into a second log destination.
        log = self.build(gateway, monkeypatch, env={"DEBUG": "True"})
        try:
            log.error("would have leaked to stderr", meta={"company_id": "acme"})
            assert capsys.readouterr().err == ""
            # And it still reached the gateway, which is where it was meant to go.
            assert log.flush(timeout=5) is True
            assert [e["msg"] for e in gateway.entries()] == ["would have leaked to stderr"]
        finally:
            log.close(timeout=2)

    def test_console_false_in_code_beats_the_environment(self, gateway, monkeypatch, capsys):
        log = self.build(gateway, monkeypatch, env={"DEBUG": "7"}, console=False)
        try:
            log.error("suppressed")
            assert capsys.readouterr().err == ""
        finally:
            log.close(timeout=2)

    def test_console_level_in_code_beats_the_environment(self, gateway, monkeypatch, capsys):
        log = self.build(gateway, monkeypatch, env={"DEBUG": "7"}, console_level="error")
        try:
            log.info("below the bar")
            log.error("at the bar")
            err = capsys.readouterr().err
            assert "below the bar" not in err and "at the bar" in err
        finally:
            log.close(timeout=2)

    def test_console_true_without_a_level_still_prints_everything(self, gateway, monkeypatch, capsys):
        # The behaviour before this feature existed; changing it would silently alter what
        # anyone already passing console=True sees.
        log = self.build(gateway, monkeypatch, console=True)
        try:
            log.debug("debug line")
            assert "debug line" in capsys.readouterr().err
        finally:
            log.close(timeout=2)

    def test_the_gateway_still_receives_what_the_console_dropped(self, gateway, monkeypatch, capsys):
        # The distinction that matters: the threshold is a terminal setting, not a
        # retention policy. The archive is for the question nobody has asked yet.
        log = self.build(gateway, monkeypatch, env={"DEBUG": "4"})
        try:
            log.debug("debug line")
            log.info("info line")
            log.error("error line")
            assert log.flush(timeout=5) is True
            sent = {e["msg"] for e in gateway.entries()}
            assert sent == {"debug line", "info line", "error line"}
            err = capsys.readouterr().err
            assert "debug line" not in err and "info line" not in err and "error line" in err
        finally:
            log.close(timeout=2)


class TestWhatReachesTheGateway:
    """The send threshold, which is a different and heavier thing than the console's.

    Through `logging` this already existed: `LogerHubHandler(log, level=…)` and the
    standard logger level both stop a record before it reaches this client, so nothing is
    sent. What had no filter was the native path — `log.debug(...)` called directly, which
    never goes near `logging` — and there was no way to set either from the environment.
    """

    @pytest.fixture
    def gateway(self):
        gw = StubGateway()
        gw.start()
        gw.auto_ack(True)
        yield gw
        gw.close()

    def build(self, gw, monkeypatch, env: dict[str, str] | None = None, **kw):
        for name in ("LOGERHUB_CONSOLE_LEVEL", "LOGERHUB_LEVEL", "DEBUG"):
            monkeypatch.delenv(name, raising=False)
        for name, value in (env or {}).items():
            monkeypatch.setenv(name, value)
        return create_logger(
            url=gw.url, api_key="k", service="s", env="prod",
            instance=False, register_atexit=False, on_error=lambda e: None, **kw,
        )

    def sent(self, gw, log) -> list[str]:
        assert log.flush(timeout=5) is True
        return [e["msg"] for e in gw.entries()]

    def test_everything_is_sent_by_default(self, gateway, monkeypatch):
        # A logging client must not quietly decide what is not worth keeping.
        log = self.build(gateway, monkeypatch)
        try:
            log.debug("debug")
            log.info("info")
            assert set(self.sent(gateway, log)) == {"debug", "info"}
        finally:
            log.close(timeout=2)

    def test_level_info_stops_debug_reaching_the_gateway(self, gateway, monkeypatch):
        log = self.build(gateway, monkeypatch, level="info")
        try:
            log.debug("dropped before the queue")
            log.info("kept")
            log.error("kept too")
            assert set(self.sent(gateway, log)) == {"kept", "kept too"}
        finally:
            log.close(timeout=2)

    def test_the_environment_can_set_it(self, gateway, monkeypatch):
        log = self.build(gateway, monkeypatch, env={"LOGERHUB_LEVEL": "warn"})
        try:
            log.info("below")
            log.warning("at")
            assert self.sent(gateway, log) == ["at"]
        finally:
            log.close(timeout=2)

    def test_debug_is_not_read_for_the_send_threshold(self, gateway, monkeypatch):
        # A variable half the ecosystem sets for its own reasons must not decide what this
        # process keeps. The console is one thing; the archive is another.
        log = self.build(gateway, monkeypatch, env={"DEBUG": "4"})
        try:
            log.debug("still sent")
            assert self.sent(gateway, log) == ["still sent"]
        finally:
            log.close(timeout=2)

    def test_code_beats_the_environment(self, gateway, monkeypatch):
        log = self.build(gateway, monkeypatch, env={"LOGERHUB_LEVEL": "error"}, level="debug")
        try:
            log.debug("kept because the code said so")
            assert self.sent(gateway, log) == ["kept because the code said so"]
        finally:
            log.close(timeout=2)

    def test_a_filtered_line_is_not_counted_as_a_dropped_one(self, gateway, monkeypatch):
        # `droppedSinceLast` means "the queue overflowed and lines were lost", which an
        # operator should act on. Mixing a configured filter into it makes that number
        # meaningless.
        log = self.build(gateway, monkeypatch, level="error")
        try:
            for _ in range(20):
                log.info("filtered")
            log.error("sent")
            assert log.flush(timeout=5) is True
            batches = [b for b in gateway.batches if b.get("t") == "batch"]
            assert all("droppedSinceLast" not in b for b in batches)
        finally:
            log.close(timeout=2)

    def test_the_console_still_shows_what_the_gateway_will_not_get(self, gateway, monkeypatch, capsys):
        # The combination the ordering exists for: noisy debug on the terminal while the
        # archive stays clean. Filtering before the print would make the two settings
        # fight instead of compose.
        log = self.build(gateway, monkeypatch, level="info", console=True, console_level="debug")
        try:
            log.debug("local only")
            log.info("both")
            assert "local only" in capsys.readouterr().err
            assert self.sent(gateway, log) == ["both"]
        finally:
            log.close(timeout=2)

    def test_the_handler_level_already_did_this_for_logging_records(self, gateway, monkeypatch):
        # Pinned here next to the new option so the relationship between the two is
        # visible: through `logging`, the handler's own level was always enough.
        import logging

        log = self.build(gateway, monkeypatch)
        pylogger = logging.getLogger("send.threshold.test")
        pylogger.setLevel(logging.DEBUG)
        pylogger.propagate = False
        handler = LogerHubHandler(log, level=logging.INFO)
        pylogger.addHandler(handler)
        try:
            pylogger.debug("never reaches the client")
            pylogger.info("does")
            assert self.sent(gateway, log) == ["does"]
        finally:
            pylogger.removeHandler(handler)
            log.close(timeout=2)


class TestColour:
    """ANSI escapes, no dependency, and the conventions for when not to use them."""

    def entry(self, level: str = "info") -> dict:
        return {"ts": "2026-12-05T12:19:01.123Z", "level": level, "msg": "m", "dims": {"task_id": "42"}}

    def test_the_level_colours_match_the_typescript_client(self):
        # Same codes as packages/client/src/console.ts, so a developer watching a Node
        # service and a Python worker side by side reads the same colours for the same
        # severities — which is most of the value of having them.
        assert LEVEL_COLOR == {
            "debug": "\x1b[35m",
            "info": "\x1b[36m",
            "warn": "\x1b[93m",
            "error": "\x1b[31m",
            "fatal": "\x1b[31m",
        }

    def test_colour_paints_the_level_and_dims_the_rest(self):
        line = format_entry(self.entry("warn"), colour=True)
        assert "\x1b[93mWARN " in line          # the level
        assert line.startswith("\x1b[90m")      # the timestamp, dimmed
        assert "\x1b[90mtask_id=42\x1b[0m" in line
        # The message keeps the terminal's own colour, so it stays what the eye lands on.
        assert "\x1b[" not in line.split("  ")[2]

    def test_plain_output_contains_no_escape_codes_at_all(self):
        assert "\x1b" not in format_entry(self.entry(), colour=False)

    def test_an_unknown_level_is_printed_uncoloured_rather_than_dropped(self):
        line = format_entry(self.entry("verbose"), colour=True)
        assert "VERBO" in line

    @pytest.mark.parametrize(
        "env,expected,why",
        [
            ({"NO_COLOR": "1"}, False, "no-color.org: a pipeline should not grep escapes out"),
            ({"NO_COLOR": "1", "FORCE_COLOR": "1"}, False, "NO_COLOR wins over FORCE_COLOR"),
            ({"FORCE_COLOR": "1"}, True, "CI logs and docker logs are not a TTY and do render colour"),
            ({"TERM": "dumb"}, False, "a terminal that will not render them"),
            ({"TERM": "DUMB"}, False, "case does not matter"),
            ({}, False, "not a TTY in the test process"),
        ],
    )
    def test_the_conventions(self, env, expected, why):
        class NotATty:
            def isatty(self):
                return False

        assert colour_wanted(NotATty(), env) is expected, why

    def test_a_real_terminal_gets_colour(self):
        class Tty:
            def isatty(self):
                return True

        assert colour_wanted(Tty(), {}) is True

    def test_a_stream_that_will_not_answer_gets_none(self):
        class Awkward:
            def isatty(self):
                raise OSError("detached")

        assert colour_wanted(Awkward(), {}) is False

    def test_console_color_in_code_overrides_the_detection(self, capsys):
        printer_for(7, colour=True)({"ts": "T", "level": "error", "msg": "painted"})
        assert "\x1b[31m" in capsys.readouterr().err
        printer_for(7, colour=False)({"ts": "T", "level": "error", "msg": "plain"})
        assert "\x1b" not in capsys.readouterr().err
