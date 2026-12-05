from __future__ import annotations

from logerhub.protocol import HELLO_DEFAULTS, KINDS, LEVELS, LOKI_LIMITS
from logerhub.redact import DEFAULT_REDACT_KEYS, SECRET_SUBSTRINGS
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


LEVELS_TS = "client/src/levels.ts"


def test_the_syslog_scale_matches_the_typescript_client():
    """Both clients offer `DEBUG=6`, and it has to mean the same thing in each.

    A scale that drifted would be worse than neither client having the knob: the same
    number in two deploy files would filter differently, and nothing would say so.
    """
    from logerhub.console import SYSLOG_SEVERITY

    assert SYSLOG_SEVERITY == ts_number_object(read(LEVELS_TS), "SYSLOG_SEVERITY")


def test_the_environment_variable_names_match():
    src = read(LEVELS_TS)
    from logerhub.console import ENV_VARS, SEND_ENV_VAR

    assert list(ENV_VARS) == ts_string_array(src, "CONSOLE_ENV_VARS")
    # A single string rather than a list, so it is read directly.
    assert f"'{SEND_ENV_VAR}'" in src


REDACT_TS = "client/src/redact.ts"


def test_the_redaction_key_list_matches_the_typescript_client():
    # A key added to the TS client's list fails here until it is added to the Python one.
    # Order included: both lists are read by humans comparing them side by side.
    assert list(DEFAULT_REDACT_KEYS) == ts_string_array(read(REDACT_TS), "DEFAULT_REDACT_KEYS")


def test_the_secret_substrings_match_the_typescript_client():
    assert list(SECRET_SUBSTRINGS) == ts_string_array(read(REDACT_TS), "SECRET_SUBSTRINGS")


def test_the_header_substring_list_is_deliberately_not_ported():
    # HEADER_SECRET_SUBSTRINGS exists in the TS client to guard a wildcard *header*
    # allowlist. This client captures no headers — it has no HTTP middleware — so porting
    # the list would mean shipping a rule nothing consults. Asserted so that the absence
    # reads as a decision rather than as an oversight, and so that the day this client
    # does capture headers, this test is where the question resurfaces.
    assert "HEADER_SECRET_SUBSTRINGS" in read(REDACT_TS)
    import logerhub.redact as redact_module

    assert not hasattr(redact_module, "HEADER_SECRET_SUBSTRINGS")
