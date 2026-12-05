"""Printing an entry locally, for development.

Writes to **stderr**, not stdout: a CLI's stdout is its output and a stdio MCP server's is
its protocol stream, and a log line written there corrupts both. No in-flight block and no
colour negotiation — the TypeScript client earns those by owning the terminal, and this is
a library that is a guest in someone else's process.
"""

from __future__ import annotations

import sys
from typing import Any, Mapping

LEVEL_WIDTH = 5

#: Dropped from the printed line: the hostname is the same on every line of a local run,
#: so it is noise on a developer's screen while still being essential in the gateway.
LOCAL_NOISE = frozenset({"instance"})


def format_entry(entry: Mapping[str, Any]) -> str:
    level = str(entry.get("level", "info")).upper().ljust(LEVEL_WIDTH)
    parts = [str(entry.get("ts", "")), level, str(entry.get("msg", ""))]
    dims = entry.get("dims")
    if isinstance(dims, dict):
        tail = " ".join(f"{k}={v}" for k, v in dims.items() if k not in LOCAL_NOISE)
        if tail:
            parts.append(tail)
    return "  ".join(p for p in parts if p)


def print_entry(entry: Mapping[str, Any]) -> None:
    try:
        sys.stderr.write(format_entry(entry) + "\n")
    except Exception:
        # A terminal that will not take the line must not cost the entry.
        pass


def print_line(text: str) -> None:
    """Write a line locally and send nothing. For banners and startup notices."""
    try:
        sys.stderr.write(text + "\n")
    except Exception:
        pass
