"""A `logging.Handler`, so an existing codebase ships without being rewritten.

    log = create_logger(url=…, api_key=…, service="billing", env="prod")
    logging.getLogger().addHandler(LogerHubHandler(log))

Every `logger.info(...)` already in the codebase then streams, with its logger name,
exception and any `dims`/`meta` passed through `extra`.

The one rule this module cannot break: **never emit through `logging`**. A handler on the
root logger that logs its own failures is an unbounded recursion, so failures go to the
logger's `on_error` — which writes to stderr — and `handleError` is overridden to stop the
default implementation printing to stderr on every record.
"""

from __future__ import annotations

import bisect
import logging
import traceback
from typing import Any, Mapping

from .logger import Logger

#: Python level numbers and the wire level each one means, in ascending order.
#:
#: Searched with bisect so a level *between* the standard ones rounds **down** to the
#: nearest named one: 25 (common for a custom "NOTICE") is an `info`, not a `warn`.
#: Rounding up would invent severity, and a log line that claims to be a warning when the
#: application said otherwise is worse than one that under-reports.
_LEVEL_POINTS: tuple[tuple[int, str], ...] = (
    (logging.NOTSET, "debug"),
    (logging.DEBUG, "debug"),
    (logging.INFO, "info"),
    (logging.WARNING, "warn"),
    (logging.ERROR, "error"),
    (logging.CRITICAL, "fatal"),
)
_LEVEL_NUMBERS = [number for number, _ in _LEVEL_POINTS]

#: The only `extra` keys read. Anything else is ignored rather than folded into `meta`:
#: `extra` is a namespace the application owns, and hoovering it up would ship whatever a
#: library happened to attach, including things nobody meant to send.
RECOGNISED_EXTRA = ("dims", "meta", "task_id", "trace_id")


def wire_level_for(levelno: int) -> str:
    """The wire level for a `logging` level number, rounding down between the named ones."""
    index = bisect.bisect_right(_LEVEL_NUMBERS, levelno) - 1
    return _LEVEL_POINTS[max(0, index)][1]


class LogerHubHandler(logging.Handler):
    """Streams `logging` records through a LogerHUB logger."""

    def __init__(self, logger: Logger, level: int = logging.NOTSET) -> None:
        super().__init__(level=level)
        self._logger = logger

    def emit(self, record: logging.LogRecord) -> None:
        try:
            dims, meta = self._extract(record)
            self._logger.log(
                wire_level_for(record.levelno),
                # The interpolated message, not a Formatter's output: a formatter prefixes
                # the level and timestamp, which the entry already carries as fields, so
                # shipping both would duplicate them in the line a human reads.
                record.getMessage(),
                dims=dims or None,
                meta=meta or None,
            )
        except Exception:
            self.handleError(record)

    def handleError(self, record: logging.LogRecord) -> None:
        """Swallow. The default prints a traceback to stderr for every failed record.

        Overridden rather than left alone because the failure modes here are systemic, not
        per-record — an unreachable gateway, a full queue — so the default turns one
        problem into a line of noise per log call. The logger's own `on_error` already
        reports it, once, rate-limited.
        """
        return

    # -- reading the record ----------------------------------------------------

    def _extract(self, record: logging.LogRecord) -> tuple[dict[str, str], dict[str, Any]]:
        dims: dict[str, str] = {}
        meta: dict[str, Any] = {}

        raw_dims = getattr(record, "dims", None)
        if isinstance(raw_dims, Mapping):
            dims.update({str(k): str(v) for k, v in raw_dims.items() if v is not None})
        # `task_id` and `trace_id` are accepted at the top of `extra` as well as inside
        # `dims`, because `extra={"task_id": job.id}` is what anyone writes first and
        # being pedantic about it would cost the grouping the field exists for.
        for key in ("task_id", "trace_id"):
            value = getattr(record, key, None)
            if value is not None and key not in dims:
                dims[key] = str(value)

        raw_meta = getattr(record, "meta", None)
        if isinstance(raw_meta, Mapping):
            meta.update(dict(raw_meta))

        # The logger's own name: `billing.invoices` is how a Python codebase says which
        # part spoke, and losing it would make every line look like it came from one place.
        if record.name and record.name != "root":
            meta.setdefault("logger", record.name)

        if record.exc_info and record.exc_info[1] is not None:
            exc = record.exc_info[1]
            meta.setdefault(
                "error",
                {
                    "type": type(exc).__name__,
                    "message": str(exc),
                    "stack": "".join(traceback.format_exception(*record.exc_info)),
                },
            )
        elif record.exc_text:
            meta.setdefault("error", {"stack": record.exc_text})

        if record.stack_info:
            meta.setdefault("stack", record.stack_info)

        return dims, meta
