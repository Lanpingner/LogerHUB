from __future__ import annotations

from logerhub.protocol import HELLO_DEFAULTS, KINDS, LEVELS, LOKI_LIMITS
from ts_source import read, ts_number_object, ts_string_array

PROTOCOL_TS = "shared/src/protocol.ts"


def test_levels_match_the_typescript_protocol():
    assert list(LEVELS) == ts_string_array(read(PROTOCOL_TS), "LEVELS")


def test_kinds_match_the_typescript_protocol():
    # A kind added to the TS client fails here until it is added to the Python one, which
    # is the point: the gateway validates against the TS list and drops anything else.
    assert list(KINDS) == ts_string_array(read(PROTOCOL_TS), "KINDS")


def test_hello_defaults_match_the_typescript_protocol():
    assert HELLO_DEFAULTS == ts_number_object(read(PROTOCOL_TS), "HELLO_DEFAULTS")


def test_loki_limits_match_the_typescript_protocol():
    assert LOKI_LIMITS == ts_number_object(read(PROTOCOL_TS), "LOKI_LIMITS")
