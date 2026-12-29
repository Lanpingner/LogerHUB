"""The wire format, restated in Python.

`packages/shared/src/protocol.ts` owns these definitions; this module is a second copy of
them, and two copies drift. `tests/test_ts_agreement.py` reads the TypeScript source and
fails when they disagree, so the drift is caught by the suite rather than by a gateway
rejecting a batch in production.
"""

from __future__ import annotations

import json
from datetime import datetime, timezone
from typing import Any

# The order is part of the contract: the gateway stores `level` as a Loki stream label and
# the console renders severity from this sequence.
LEVELS: tuple[str, ...] = ("debug", "info", "warn", "error", "fatal")

# A closed set. The gateway drops a `kind` it does not recognise, keeping the line.
KINDS: tuple[str, ...] = ("request", "mcp", "ws", "proxy", "ban")

# What the gateway advertises in its `hello` frame if it says nothing else. A real `hello`
# overrides these; they are the floor to work from before one arrives.
HELLO_DEFAULTS: dict[str, int] = {
    "maxEntriesPerBatch": 500,
    "maxBatchBytes": 1048576,
    "ackWindow": 8,
}

# Loki's own ceilings, which the gateway enforces. Useful here only to bound a line before
# wasting a batch on it.
LOKI_LIMITS: dict[str, int] = {
    "maxLineBytes": 262144,
    "maxMetadataEntries": 128,
    "maxMetadataBytes": 65536,
}

DEFAULT_LEVEL = "info"

#: Python's level vocabulary, and the wire's. `logging` says warning/critical where the
#: wire says warn/fatal, and a service's own code says either. Both spellings are accepted
#: and both arrive as the wire's name.
PY_TO_WIRE_LEVEL: dict[str, str] = {
    "debug": "debug",
    "info": "info",
    "warn": "warn",
    "warning": "warn",
    "error": "error",
    "fatal": "fatal",
    "critical": "fatal",
    # Not a level anyone logs at deliberately, but `logging.exception` reads as an error
    # and someone will pass the word through.
    "exception": "error",
}


def wire_level(name: object) -> str:
    """The wire level for a name in either vocabulary.

    An unrecognised name becomes `info` rather than being rejected. The gateway drops a
    level it does not know, and losing the line over a typo in its severity is the wrong
    trade — the message matters more than the label.
    """
    if not isinstance(name, str):
        return DEFAULT_LEVEL
    return PY_TO_WIRE_LEVEL.get(name.strip().lower(), DEFAULT_LEVEL)


def now_ts() -> str:
    """Now, as `2026-12-05T10:00:00.123Z`.

    Millisecond precision and a literal `Z`, which is what `Date.toISOString()` produces
    and therefore what every stored entry already looks like. `datetime.isoformat()` would
    give microseconds and `+00:00`; the gateway's `Date.parse` tolerates that, but the
    timestamp is the field every entry is ordered by and it should not rest on tolerance.
    """
    now = datetime.now(timezone.utc)
    return f"{now.strftime('%Y-%m-%dT%H:%M:%S')}.{now.microsecond // 1000:03d}Z"


def batch_frame(
    batch_id: str,
    entries: list[dict[str, Any]],
    *,
    dropped: int = 0,
    pruned: int = 0,
) -> dict[str, Any]:
    """One `batch` frame.

    The two counters are omitted when nothing was lost rather than sent as zero: a `0` on
    every batch is noise in every frame, and their presence is what makes a loss visible.
    They are separate numbers because they count different things — entries dropped from
    the in-memory queue, and whole batches pruned from the spool — and summing them would
    be meaningless.
    """
    frame: dict[str, Any] = {"t": "batch", "id": batch_id, "entries": entries}
    if dropped > 0:
        frame["droppedSinceLast"] = dropped
    if pruned > 0:
        frame["prunedBatchesSinceLast"] = pruned
    return frame


SERVER_FRAMES = ("hello", "ack", "nack", "config")


def parse_service_levels(value: object) -> dict[str, str] | None:
    """The `levels` the LogerHUB console sets for a service, or None when malformed.

    `{}` is valid and means the console sets nothing. Anything else wrong — an unknown
    level, a number, a list — makes the whole value None, so it is ignored rather than
    half-applied.
    """
    if not isinstance(value, dict):
        return None
    out: dict[str, str] = {}
    for key in ("send", "print"):
        v = value.get(key)
        if v is None:
            continue
        if not isinstance(v, str) or v not in LEVELS:
            return None
        out[key] = v
    return out


def parse_server_frame(text: object) -> dict[str, Any] | None:
    """A server frame, or None for anything unusable.

    The gateway is trusted; the bytes on the socket are not. A frame that is not a JSON
    object carrying a known `t` is dropped whole rather than half-read, because a
    partially understood frame is how an ack gets attributed to the wrong batch.
    """
    if not isinstance(text, (str, bytes, bytearray)):
        return None
    try:
        parsed = json.loads(text)
    except Exception:
        return None
    if not isinstance(parsed, dict):
        return None
    kind = parsed.get("t")
    if not isinstance(kind, str) or kind not in SERVER_FRAMES:
        return None
    return parsed
