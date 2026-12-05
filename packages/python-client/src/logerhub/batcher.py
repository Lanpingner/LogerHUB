"""The in-memory queue, and cutting it into batches.

Mirrors `packages/client/src/batcher.ts`. Two properties carry the design:

Entries are dropped **oldest first** when the queue is full. Under sustained pressure the
newest lines are the ones describing what is happening now, and the older ones have
usually already been superseded.

A drop is always **counted and reported**. `droppedSinceLast` rides the next batch frame
and the gateway records it, so a loss is visible in the console rather than being a gap
nobody can distinguish from quiet. Dropping is allowed; dropping silently is not.

Unlike the TypeScript version there is no timer thread here. `max_ms` is enforced by the
sender thread's own loop, which waits on an event with a timeout — one thread is the whole
budget for a logging library.
"""

from __future__ import annotations

import math
import threading
import uuid
from typing import Any, Callable

from .protocol import batch_frame

DEFAULT_MAX_ENTRIES = 500
DEFAULT_MAX_MS = 1000
DEFAULT_MAX_QUEUE = 10_000


def _sane(value: Any, fallback: int, minimum: int = 1) -> int:
    """A finite int at or above `minimum`, else the fallback.

    Used on both constructor arguments and on the gateway's advertised limits, because
    neither is more trustworthy than the other: one is a caller's typo and the other is a
    frame off a socket.
    """
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return fallback
    if isinstance(value, float) and not math.isfinite(value):
        return fallback
    value = int(value)
    return value if value >= minimum else fallback


class Batcher:
    def __init__(
        self,
        *,
        max_entries: int = DEFAULT_MAX_ENTRIES,
        max_ms: int = DEFAULT_MAX_MS,
        max_queue: int = DEFAULT_MAX_QUEUE,
        on_cut: Callable[[], None] | None = None,
    ) -> None:
        self._configured_cut = _sane(max_entries, DEFAULT_MAX_ENTRIES)
        self._cut_size = self._configured_cut
        self.max_ms = _sane(max_ms, DEFAULT_MAX_MS)
        self._max_queue = _sane(max_queue, DEFAULT_MAX_QUEUE)
        self._on_cut = on_cut
        self._queue: list[dict[str, Any]] = []
        self._dropped = 0
        self._lock = threading.Lock()

    def add(self, entry: dict[str, Any]) -> None:
        """Queue an entry, dropping the oldest if the queue is full."""
        with self._lock:
            self._queue.append(entry)
            overflow = len(self._queue) - self._max_queue
            if overflow > 0:
                del self._queue[:overflow]
                self._dropped += overflow
            ready = len(self._queue) >= self._cut_size
        # Outside the lock: a callback that blocks or throws must not hold the queue, and
        # the sender it wakes will take the lock itself.
        if ready and self._on_cut is not None:
            try:
                self._on_cut()
            except Exception:
                # Costs a wakeup; `max_ms` still gets the batch out.
                pass

    def cut(self) -> dict[str, Any] | None:
        """The next batch frame, or None when the queue is empty."""
        with self._lock:
            if not self._queue:
                return None
            entries = self._queue[: self._cut_size]
            del self._queue[: self._cut_size]
            dropped, self._dropped = self._dropped, 0
        return batch_frame(uuid.uuid4().hex, entries, dropped=dropped)

    def set_limits(self, max_entries_per_batch: Any) -> None:
        """Adopt the gateway's advertised batch size, if it is smaller than ours.

        Only downwards. The gateway's `hello` says what it will accept; it is not a licence
        to send bigger batches than this process was configured to send.
        """
        advertised = _sane(max_entries_per_batch, self._configured_cut)
        with self._lock:
            self._cut_size = min(self._configured_cut, advertised)

    def pending(self) -> int:
        with self._lock:
            return len(self._queue)

    def dropped_since_last(self) -> int:
        """Drops not yet reported on a batch. Reading does not consume the count.

        Non-destructive on purpose: the count is consumed by `cut`, when a batch actually
        leaves. A reader that cleared it would make the loss invisible if no batch
        followed — and a queue that is overflowing is exactly the case where none may.
        """
        with self._lock:
            return self._dropped

    def drain(self) -> list[dict[str, Any]]:
        """Every remaining batch, for a final flush at shutdown."""
        out: list[dict[str, Any]] = []
        while (frame := self.cut()) is not None:
            out.append(frame)
        return out

    def clear(self) -> None:
        """Forget everything queued, without counting it as a drop.

        For the child of a `fork`: those entries belong to the parent, which still holds
        them and will send them. Counting them here would report a loss that did not
        happen, in the one place a wrong count is worse than no count.
        """
        with self._lock:
            self._queue.clear()
            self._dropped = 0
