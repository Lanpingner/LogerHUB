from __future__ import annotations

import json
from datetime import date, datetime, timezone
from decimal import Decimal

import pytest

from logerhub.redact import (
    DEFAULT_REDACT_KEYS,
    SECRET_SUBSTRINGS,
    normalise_key,
    redact,
    safe_json,
    scrub_url_value,
    truncate_json,
)


class TestKeyBasedRedaction:
    def test_redacts_secret_keys_at_any_depth_case_insensitively(self):
        assert redact({"user": {"Password": "hunter2", "name": "ro"}, "api_key": "k"}) == {
            "user": {"Password": "[redacted]", "name": "ro"},
            "api_key": "[redacted]",
        }

    def test_normalisation_catches_separators_and_unicode_compatibility_forms(self):
        # NFKC folds the fullwidth forms; stripping non-alphanumerics folds the separators.
        assert redact({"API-KEY": "k"}) == {"API-KEY": "[redacted]"}
        assert redact({"api.key": "k"}) == {"api.key": "[redacted]"}
        assert redact({"ＡＰＩ_ＫＥＹ": "k"}) == {"ＡＰＩ_ＫＥＹ": "[redacted]"}

    def test_a_substring_match_is_enough(self):
        assert redact({"refreshToken": "t", "my_secret_sauce": "s"}) == {
            "refreshToken": "[redacted]",
            "my_secret_sauce": "[redacted]",
        }

    def test_a_bare_key_named_key_is_left_alone(self):
        # Deliberately absent from the substrings: `{"key": "eu-west"}` is ordinary data.
        assert redact({"key": "eu-west"}) == {"key": "eu-west"}

    def test_custom_keys_extend_the_defaults_and_never_replace_them(self):
        assert redact({"x_internal": "v", "token": "t", "n": 1}, redact_keys=["x_internal"]) == {
            "x_internal": "[redacted]",
            "token": "[redacted]",
            "n": 1,
        }

    def test_values_inside_lists_are_walked(self):
        assert redact({"items": [{"password": "p"}, {"n": 1}]}) == {
            "items": [{"password": "[redacted]"}, {"n": 1}]
        }

    def test_a_string_that_parses_as_json_is_walked_as_json(self):
        # Same as the TS client: a serialised body nested in a field still gets redacted.
        assert redact({"body": '{"token": "t"}'}) == {"body": {"token": "[redacted]"}}

    def test_a_string_that_is_not_json_is_left_exactly_as_it_is(self):
        assert redact({"msg": "a plain sentence"}) == {"msg": "a plain sentence"}

    def test_the_input_is_never_mutated(self):
        # Load-bearing for the snapshot guarantee: the caller keeps its own dict.
        source = {"token": "t", "nested": {"password": "p"}}
        redact(source)
        assert source == {"token": "t", "nested": {"password": "p"}}

    def test_a_proto_key_stays_data(self):
        out = redact({"__proto__": {"polluted": True}})
        assert "__proto__" in out


class TestCyclesAndHostileValues:
    def test_a_cycle_becomes_a_marker_rather_than_recursing_forever(self):
        d: dict = {}
        d["self"] = d
        assert redact(d) == {"self": "[circular]"}

    def test_a_cycle_through_a_list_is_caught_too(self):
        items: list = []
        items.append(items)
        assert redact({"items": items}) == {"items": ["[circular]"]}

    def test_a_repeated_sibling_is_not_mistaken_for_a_cycle(self):
        # Only true ancestors are a cycle. The same object twice is just data.
        shared = {"n": 1}
        assert redact({"a": shared, "b": shared}) == {"a": {"n": 1}, "b": {"n": 1}}

    def test_a_key_that_is_not_a_string_does_not_break_the_walk(self):
        assert redact({1: "one", None: "none"}) == {"1": "one", "None": "none"}

    def test_an_object_whose_repr_raises_still_serialises(self):
        class Hostile:
            def __repr__(self):
                raise RuntimeError("no repr for you")

        assert "[unserialisable]" in safe_json({"x": Hostile()})


class TestNonJsonValues:
    """Review Focus 1: every one of these must come back as data, never as an exception.

    A logging call that raises because someone put a `set` in `meta` is the worst kind of
    bug this library could have — it turns an observability nicety into an outage.
    """

    @pytest.mark.parametrize(
        "value,expected",
        [
            ({2, 1}, [1, 2]),
            (frozenset({1}), [1]),
            ((1, 2), [1, 2]),
            (b"ab", "[bytes 2]"),
            (bytearray(b"abc"), "[bytes 3]"),
            (Decimal("1.5"), "1.5"),
            (datetime(2026, 12, 5, 10, 0, tzinfo=timezone.utc), "2026-12-05T10:00:00+00:00"),
            (date(2026, 12, 5), "2026-12-05"),
            (float("nan"), None),
            (float("inf"), None),
        ],
    )
    def test_non_json_values_degrade_rather_than_raising(self, value, expected):
        assert redact({"v": value}) == {"v": expected}

    def test_a_custom_object_becomes_its_repr(self):
        class Point:
            def __repr__(self):
                return "Point(1, 2)"

        assert redact({"p": Point()}) == {"p": "Point(1, 2)"}

    def test_a_set_of_secrets_is_still_redacted_by_its_key(self):
        assert redact({"tokens": {"a", "b"}}) == {"tokens": "[redacted]"}

    def test_every_degraded_value_actually_serialises(self):
        # The point of the table: whatever comes out must be JSON, or the batch dies later
        # on the sender thread where no caller can see why.
        weird = {"s": {1}, "b": b"x", "d": Decimal("2"), "t": datetime.now(timezone.utc)}
        json.dumps(redact(weird))


class TestUrlValues:
    def test_a_url_value_is_cut_back_when_it_carries_a_query_or_userinfo(self):
        assert scrub_url_value("https://app/cb?code=SECRET") == "https://app/cb"
        assert scrub_url_value("https://u:p@h/x") == "https://h/x"
        assert scrub_url_value("http://h/p#access_token=abc") == "http://h/p"

    def test_a_url_with_nothing_to_remove_survives_byte_for_byte(self):
        # So that an untrimmed url can be trusted to be the whole url.
        for url in ["https://example.com/docs/page", "http://h/", "https://example.com"]:
            assert scrub_url_value(url) == url

    @pytest.mark.parametrize(
        "value", ["mailto:a@b.com", "not a url", "/relative?a=1", "ftp://h/f?x=1", "", "https://"]
    )
    def test_a_non_http_or_unparseable_value_is_left_alone(self, value):
        assert scrub_url_value(value) == value

    def test_a_non_string_passes_through(self):
        assert scrub_url_value(42) == 42
        assert scrub_url_value(None) is None

    def test_redact_scrubs_url_values_too_so_a_token_cannot_hide_in_one(self):
        # No key here is secret-looking, which is the whole point.
        assert redact({"redirect_uri": "https://app/cb?code=LEAK"}) == {
            "redirect_uri": "https://app/cb"
        }


class TestTruncation:
    def test_truncate_json_returns_the_value_when_it_fits(self):
        assert truncate_json({"a": 1}, max_bytes=64) == {"a": 1}

    def test_truncate_json_replaces_an_oversized_value_with_a_sized_marker(self):
        out = truncate_json({"pad": "x" * 500}, max_bytes=64)
        assert out["_truncated"] is True
        assert out["_bytes"] > 500

    def test_truncation_is_measured_in_bytes_not_characters(self):
        # A multi-byte string that fits in characters but not in bytes must be caught.
        out = truncate_json({"pad": "é" * 40}, max_bytes=64)
        assert out["_truncated"] is True

    def test_safe_json_never_raises_whatever_it_is_given(self):
        cycle: dict = {}
        cycle["self"] = cycle
        for value in [cycle, {1, 2}, b"x", object(), lambda: 1]:
            assert isinstance(safe_json(value), str)


class TestNormaliseKey:
    @pytest.mark.parametrize(
        "raw,expected",
        [("API_KEY", "apikey"), ("api-key", "apikey"), ("Ａｐｉ Key", "apikey"), ("", "")],
    )
    def test_normalise_key(self, raw, expected):
        assert normalise_key(raw) == expected


class TestUrlScrubbingDivergesFromTypeScript:
    """The one place this client deliberately behaves differently from the TS one.

    The TS client scrubs urls only where it knows a value is one. This client has no such
    position — `meta` is all it gets — so it scrubs url-looking strings wherever it finds
    them. These tests pin both halves of that trade: the leak it closes, and the bound on
    what it costs.
    """

    def test_a_token_inside_a_url_value_is_removed_however_the_field_is_named(self):
        for key in ["redirect_uri", "next", "callback", "href", "anything"]:
            assert redact({key: "https://app/cb?code=LEAK"}) == {key: "https://app/cb"}

    def test_a_url_nested_deep_in_meta_is_scrubbed_too(self):
        assert redact({"oauth": {"flow": [{"url": "https://h/p?t=LEAK"}]}}) == {
            "oauth": {"flow": [{"url": "https://h/p"}]}
        }

    def test_a_url_with_nothing_to_remove_is_not_touched(self):
        # The bound on the cost: only urls that actually carry something are trimmed.
        assert redact({"docs": "https://example.com/a/b/c"}) == {"docs": "https://example.com/a/b/c"}

    def test_a_port_survives_the_trim(self):
        assert redact({"u": "http://h:8080/p?x=1"}) == {"u": "http://h:8080/p"}

    def test_ordinary_prose_containing_a_question_mark_is_untouched(self):
        assert redact({"msg": "why? because."}) == {"msg": "why? because."}
