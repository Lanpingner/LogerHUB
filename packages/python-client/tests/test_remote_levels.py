"""Levels set in the LogerHUB console win over the host's own: they arrive in hello and in
config frames, and last for the life of the process. The same cases as the npm client's
remote-levels.test.ts."""

from __future__ import annotations

import json
import time

import pytest

from logerhub import create_logger
from logerhub.protocol import parse_service_levels
from stub_gateway import StubGateway


def until(predicate, timeout: float = 5.0, what: str = "condition") -> None:
    deadline = time.time() + timeout
    while not predicate():
        if time.time() > deadline:
            raise AssertionError(f"timed out waiting for {what}")
        time.sleep(0.01)


@pytest.fixture
def gw():
    g = StubGateway()
    g.start()
    g.auto_ack(True)
    yield g
    g.close()


def make(gw, **kwargs):
    kwargs.setdefault("instance", False)
    kwargs.setdefault("register_atexit", False)
    log = create_logger(url=gw.url, api_key="k_test", service="billing", env="prod", on_error=lambda e: None, **kwargs)
    return log


def sent(gw) -> list[str]:
    return [e["level"] + ":" + e["msg"] for e in gw.entries()]


def config(gw, levels) -> None:
    gw.send_raw(json.dumps({"t": "config", "levels": levels}))
    time.sleep(0.2)


class TestParse:
    def test_accepts_nothing_set_and_known_levels(self):
        assert parse_service_levels({}) == {}
        assert parse_service_levels({"send": "warn"}) == {"send": "warn"}
        assert parse_service_levels({"send": "info", "print": "debug"}) == {"send": "info", "print": "debug"}

    @pytest.mark.parametrize("bad", [{"send": "trace"}, {"print": 7}, 5, [], None, "info", {"send": "info", "print": "loud"}])
    def test_refuses_anything_else_whole(self, bad):
        assert parse_service_levels(bad) is None


class TestSendLevel:
    def test_from_hello(self, gw):
        gw.set_hello(maxEntriesPerBatch=500, maxBatchBytes=1048576, ackWindow=8, levels={"send": "warn"})
        log = make(gw)
        log.info("warm up the connection")  # hello arrives with the first connect
        until(lambda: gw.connections_seen() >= 1, what="a connection")
        time.sleep(0.2)
        log.info("quiet")
        log.warn("loud")
        log.flush(5)
        assert "warn:loud" in sent(gw)
        assert "info:quiet" not in sent(gw)
        log.close()

    def test_wins_over_LOGERHUB_LEVEL_and_is_undone_by_a_clear(self, gw, monkeypatch, capsys):
        monkeypatch.setenv("LOGERHUB_LEVEL", "debug")
        log = make(gw)
        log.debug("connect")
        until(lambda: gw.connections_seen() >= 1, what="a connection")
        log.flush(5)
        config(gw, {"send": "error"})
        log.warn("dropped")
        log.error("kept")
        config(gw, {})
        log.debug("back to the host")
        log.flush(5)
        assert sent(gw) == ["debug:connect", "error:kept", "debug:back to the host"]
        err = capsys.readouterr().err
        assert err.count("send level error set by LogerHUB (overrides LOGERHUB_LEVEL=debug)") == 1
        assert "send level set by LogerHUB cleared (back to LOGERHUB_LEVEL=debug)" in err
        assert not any("LogerHUB" in s for s in sent(gw))
        log.close()

    def test_wins_over_the_level_passed_in_code(self, gw):
        log = make(gw, level="debug")
        log.debug("connect")
        until(lambda: gw.connections_seen() >= 1, what="a connection")
        log.flush(5)
        config(gw, {"send": "error"})
        log.info("dropped")
        log.error("kept")
        log.flush(5)
        assert sent(gw) == ["debug:connect", "error:kept"]
        log.close()

    def test_a_malformed_levels_value_changes_nothing(self, gw, capsys):
        log = make(gw)
        log.debug("connect")
        until(lambda: gw.connections_seen() >= 1, what="a connection")
        log.flush(5)
        for bad in [{"send": "trace"}, 5, [], None, {"send": "info", "print": "loud"}]:
            gw.send_raw(json.dumps({"t": "config", "levels": bad}))
        time.sleep(0.2)
        log.debug("still sent")
        log.flush(5)
        assert sent(gw) == ["debug:connect", "debug:still sent"]
        assert "LogerHUB" not in capsys.readouterr().err
        log.close()

    def test_the_same_levels_again_print_no_second_notice(self, gw, capsys):
        log = make(gw)
        log.debug("connect")
        until(lambda: gw.connections_seen() >= 1, what="a connection")
        config(gw, {"send": "info"})
        config(gw, {"send": "info"})
        assert capsys.readouterr().err.count("send level info set by LogerHUB") == 1
        log.close()


class TestPrintLevel:
    def test_turns_printing_on_when_the_host_had_it_off_and_a_clear_turns_it_off(self, gw, capsys):
        log = make(gw, console=False)
        log.debug("connect")
        until(lambda: gw.connections_seen() >= 1, what="a connection")
        log.info("before")
        config(gw, {"print": "warn"})
        log.info("below")
        log.warn("above")
        config(gw, {})
        log.error("after clear")
        out = capsys.readouterr()
        text = out.out + out.err
        assert "above" in text
        for gone in ("before", "below", "after clear"):
            assert gone not in text.replace("print level", "")
        log.close()

    def test_narrows_a_host_that_prints_everything(self, gw, capsys):
        gw.set_hello(maxEntriesPerBatch=500, maxBatchBytes=1048576, ackWindow=8, levels={"print": "error"})
        log = make(gw, console=True, console_level="debug")
        log.debug("connect")
        until(lambda: gw.connections_seen() >= 1, what="a connection")
        time.sleep(0.2)
        capsys.readouterr()
        log.warn("hidden")
        log.error("shown")
        out = capsys.readouterr()
        text = out.out + out.err
        assert "shown" in text
        assert "hidden" not in text
        log.close()
