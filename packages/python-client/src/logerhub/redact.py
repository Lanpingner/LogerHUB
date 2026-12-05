"""Redaction, and making a value safe to serialise.

A port of `packages/client/src/redact.ts`, and held to it by `tests/test_ts_agreement.py`:
the key list and the secret substrings are read out of the TypeScript source and compared,
so a key added there fails this suite until it is added here.

Two things this module does that the TypeScript one does not have to. Python's `meta` can
hold a `set`, `bytes`, a `Decimal`, a `datetime` or any object at all, so there is a table
for degrading each to JSON rather than raising; and `NaN`/`Infinity` are real floats here
while `JSON.stringify` already turns them into `null`.

Everything in here fails closed. A redaction that cannot complete returns a marker, never
the original value, and never raises into the caller.
"""

from __future__ import annotations

import json
import math
import unicodedata
from datetime import date, datetime, time
from decimal import Decimal
from typing import Any, Iterable, Sequence
from urllib.parse import urlsplit

#: Keys whose value is replaced outright. Mirrors DEFAULT_REDACT_KEYS in redact.ts.
DEFAULT_REDACT_KEYS: tuple[str, ...] = (
    "password", "pass", "token", "secret", "apikey", "api_key", "authorization",
    "credential", "card", "cardnumber", "cvv", "ssn", "otp", "refresh_token",
    "passwd", "pwd", "jwt", "bearer", "cookie", "sessionid",
)

#: Keys *containing* any of these are redacted. Deliberately no bare "key": a field named
#: `key` is ordinary data (`{"key": "eu-west"}`), unlike a *header* named `…-key`.
SECRET_SUBSTRINGS: tuple[str, ...] = (
    "password", "secret", "token", "credential", "apikey", "privatekey",
)

REDACTED = "[redacted]"
CIRCULAR = "[circular]"
UNREDACTABLE = "[unredactable]"
UNSERIALISABLE = "[unserialisable]"

DEFAULT_MAX_BYTES = 8192


def normalise_key(key: str) -> str:
    """Lower-cased, NFKC-folded, non-alphanumerics stripped.

    So `API-KEY`, `api.key` and the fullwidth `ＡＰＩ_ＫＥＹ` all land on `apikey`. NFKC
    folds compatibility forms but not look-alikes from other scripts, so a Cyrillic `а` in
    `pаssword` is still not caught — the same documented limit the TS client has.
    """
    folded = unicodedata.normalize("NFKC", key).lower()
    return "".join(ch for ch in folded if ch.isascii() and ch.isalnum())


def _is_secret(key: str, exact: frozenset[str]) -> bool:
    n = normalise_key(key)
    return n != "" and (n in exact or any(sub in n for sub in SECRET_SUBSTRINGS))


def scrub_url_value(value: Any) -> Any:
    """An http(s) url carrying a query, fragment or userinfo, cut back to scheme/host/path.

    The one place a credential hides where no key name betrays it:
    `?redirect_uri=https://app/cb?code=…` has nothing secret-looking about
    `redirect_uri`, and key-based redaction cannot see inside a string.

    Narrower than it could be, in two deliberate ways. Only http(s), because `urlsplit`
    happily parses `mailto:a@b` and rewriting that produces nonsense. And only when there
    is something to remove, so an ordinary link survives byte-for-byte and an operator can
    trust that an untrimmed url is the whole url.
    """
    if not isinstance(value, str) or not value[:8].lower().startswith(("http://", "https://")):
        return value
    try:
        parts = urlsplit(value)
        if parts.scheme not in ("http", "https") or parts.hostname is None:
            return value
        if not parts.query and not parts.fragment and not parts.username and not parts.password:
            return value
        host = parts.hostname if parts.port is None else f"{parts.hostname}:{parts.port}"
        return f"{parts.scheme}://{host}{parts.path}"
    except Exception:
        # Unparseable: not a url carrying anything, and mangling it helps nobody.
        return value


def _parse_json_container(text: str) -> Any:
    """A string that looks like a JSON object or array, parsed; else `None` as "not one"."""
    stripped = text.strip()
    if not stripped.startswith(("{", "[")):
        return None
    try:
        parsed = json.loads(stripped)
    except Exception:
        return None
    return parsed if isinstance(parsed, (dict, list)) else None


def _degrade(value: Any) -> Any:
    """A non-JSON value as something JSON can hold.

    Every branch here exists because a logging call must not raise. `bytes` becomes a
    length rather than a decode, because arbitrary bytes are usually not text and a lossy
    decode would put mojibake in the log; the length is the part that is actually useful.
    """
    if isinstance(value, (bytes, bytearray, memoryview)):
        return f"[bytes {len(bytes(value))}]"
    if isinstance(value, Decimal):
        return str(value)
    if isinstance(value, (datetime, date, time)):
        try:
            return value.isoformat()
        except Exception:
            return repr(value)
    try:
        return repr(value)
    except Exception:
        # A __repr__ that raises is rare and entirely possible.
        return UNSERIALISABLE


def redact(value: Any, redact_keys: Sequence[str] = ()) -> Any:
    """`value` with every secret-bearing key's value replaced, and every type made JSON-ready.

    Returns a new structure; the input is never mutated. That is load-bearing, not merely
    polite: the logger redacts on the calling thread precisely so a caller may keep
    mutating the dict it just passed without changing what gets sent.
    """
    try:
        exact = frozenset(normalise_key(k) for k in (*DEFAULT_REDACT_KEYS, *redact_keys))
        return _walk(value, exact, [])
    except Exception:
        # Fail closed: never return the raw value, never raise.
        return UNREDACTABLE


def _walk(value: Any, exact: frozenset[str], ancestors: list[int]) -> Any:
    if isinstance(value, str):
        parsed = _parse_json_container(value)
        if parsed is not None:
            return _walk(parsed, exact, ancestors)
        # Deliberately unlike the TypeScript client, which scrubs urls only in positions
        # it knows hold one — a query parameter, a route parameter, `referer` — and never
        # inside a body. The asymmetry is right for it: those urls come from callers, and
        # a body it was handed is the developer's own. This client has no such positions.
        # Its only input is `meta`, so the choice here is "scrub inside meta or nowhere",
        # and nowhere means `meta={"redirect_uri": ".../cb?code=…"}` ships the code.
        #
        # The cost is that a url whose query someone wanted to log arrives trimmed. It is
        # bounded by `scrub_url_value` touching nothing unless there is a query, fragment
        # or userinfo to remove — so an ordinary link survives byte-for-byte, and the
        # answer for a query you need is to log its parts as their own fields.
        return scrub_url_value(value)
    if value is None or isinstance(value, bool) or isinstance(value, int):
        return value
    if isinstance(value, float):
        # JSON has no NaN or Infinity. JSON.stringify writes null for both; matching that
        # keeps a number field a number field rather than sometimes a string.
        return value if math.isfinite(value) else None
    if isinstance(value, (dict, list, tuple, set, frozenset)):
        # Identity, not equality: only true ancestors are a cycle. The same object
        # appearing twice as a sibling is ordinary data and must come through twice.
        if id(value) in ancestors:
            return CIRCULAR
        ancestors.append(id(value))
        try:
            if isinstance(value, dict):
                out: dict[str, Any] = {}
                for raw_key, child in value.items():
                    key = raw_key if isinstance(raw_key, str) else str(raw_key)
                    out[key] = REDACTED if _is_secret(key, exact) else _walk(child, exact, ancestors)
                return out
            items: Iterable[Any] = sorted(value, key=repr) if isinstance(value, (set, frozenset)) else value
            return [_walk(item, exact, ancestors) for item in items]
        finally:
            ancestors.pop()
    return _degrade(value)


def safe_json(value: Any) -> str:
    """`json.dumps` that never raises: anything it cannot encode degrades first."""
    try:
        return json.dumps(value, default=_degrade, allow_nan=False)
    except Exception:
        try:
            return json.dumps(redact(value))
        except Exception:
            return json.dumps(UNSERIALISABLE)


def byte_length(text: str) -> int:
    return len(text.encode("utf-8"))


def truncate_json(value: Any, max_bytes: int = DEFAULT_MAX_BYTES) -> Any:
    """`value` if it serialises within `max_bytes`, else a small marker that keeps its size.

    Measured in bytes rather than characters, because the gateway's and Loki's limits are
    byte limits and a string of multi-byte characters passes a character count while
    failing the real one.
    """
    if value is None:
        return None
    text = safe_json(value)
    if byte_length(text) <= max_bytes:
        # Round-tripped so the result is always plain JSON-serialisable: whatever `default`
        # degraded on the way out is now real data rather than an object that will need
        # degrading again on the sender thread.
        try:
            return json.loads(text)
        except Exception:
            return value
    return {"_truncated": True, "_bytes": byte_length(text)}
