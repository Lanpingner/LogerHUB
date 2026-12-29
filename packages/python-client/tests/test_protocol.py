from __future__ import annotations

import json
import re

import pytest

from logerhub.protocol import (
    HELLO_DEFAULTS,
    KINDS,
    LEVELS,
    LOKI_LIMITS,
    batch_frame,
    now_ts,
    parse_server_frame,
    wire_level,
)


def test_levels_and_kinds_are_the_wire_sets():
    assert LEVELS == ("debug", "info", "warn", "error", "fatal")
    assert KINDS == ("request", "mcp", "ws", "proxy", "ban")


def test_python_level_names_map_to_wire_names():
    # Python says warning/critical, the wire says warn/fatal. Getting this wrong in
    # either direction is a silent severity mismatch, so every spelling is pinned.
    assert wire_level("warning") == "warn"
    assert wire_level("warn") == "warn"
    assert wire_level("critical") == "fatal"
    assert wire_level("fatal") == "fatal"
    assert wire_level("WARNING") == "warn"
    assert wire_level("  Error ") == "error"


def test_an_unknown_level_becomes_info_rather_than_being_dropped():
    # The gateway drops a level it does not know. Losing the line over a typo in its
    # severity is the wrong trade: the message matters more than the label.
    assert wire_level("verbose") == "info"
    assert wire_level("") == "info"


def test_timestamp_is_millisecond_utc_with_a_literal_Z():
    # Exactly what Date.toISOString() produces. Python's isoformat() gives microseconds
    # and +00:00; the gateway's Date.parse tolerates that, and relying on tolerance for
    # the one field every entry is ordered by is not a thing to discover in production.
    assert re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z", now_ts())


def test_batch_frame_carries_the_id_entries_and_the_drop_counters():
    frame = batch_frame("b1", [{"ts": "t", "level": "info", "msg": "m"}], dropped=3, pruned=1)
    assert frame["t"] == "batch"
    assert frame["id"] == "b1"
    assert frame["entries"] == [{"ts": "t", "level": "info", "msg": "m"}]
    assert frame["droppedSinceLast"] == 3
    assert frame["prunedBatchesSinceLast"] == 1


def test_batch_frame_omits_the_counters_when_nothing_was_lost():
    # Absent, not zero: a counter sent as 0 on every batch is noise in every line.
    frame = batch_frame("b1", [], dropped=0, pruned=0)
    assert "droppedSinceLast" not in frame
    assert "prunedBatchesSinceLast" not in frame


@pytest.mark.parametrize(
    "text",
    ["not json", "", "[]", '"a string"', "null", '{"no_t": 1}', '{"t": 7}'],
)
def test_parse_server_frame_returns_none_for_anything_unusable(text):
    # The gateway is trusted, the bytes are not: a frame that is not a tagged object is
    # dropped rather than half-read.
    assert parse_server_frame(text) is None


def test_parse_server_frame_reads_the_three_frames_the_gateway_sends():
    assert parse_server_frame(json.dumps({"t": "hello", "ackWindow": 8}))["t"] == "hello"
    assert parse_server_frame(json.dumps({"t": "ack", "id": "b1"}))["id"] == "b1"
    nack = parse_server_frame(json.dumps({"t": "nack", "id": "b1", "reason": "r", "retryable": False}))
    assert nack["retryable"] is False
