"""Printing an entry locally, for development.

Writes to **stderr**, not stdout: a CLI's stdout is its output and a stdio MCP server's is
its protocol stream, and a log line written there corrupts both. No in-flight block and no
colour negotiation — the TypeScript client earns those by owning the terminal, and this is
a library that is a guest in someone else's process.
"""

from __future__ import annotations

import os
import sys
from typing import Any, Mapping

LEVEL_WIDTH = 5

#: Dropped from the printed line: the hostname is the same on every line of a local run,
#: so it is noise on a developer's screen while still being essential in the gateway.
LOCAL_NOISE = frozenset({"instance"})


#: Each of our levels as a syslog severity, which is the one real standard for a numeric
#: verbosity knob: 0 emerg … 7 debug, and a *higher* number means more output.
#:
#: `info` sits at 6 rather than 5 because syslog's 5 is `notice`, which it ranks as more
#: severe than `info`. So `DEBUG=6` is "info and higher" and `DEBUG=5` quietly excludes
#: info — faithful to the standard, and worth knowing before picking 5.
SYSLOG_SEVERITY: dict[str, int] = {
    "fatal": 2,   # crit
    "error": 3,   # err
    "warn": 4,    # warning
    "info": 6,    # info
    "debug": 7,   # debug
}

#: Words that mean "as much as possible" and "nothing", because `DEBUG=true` is at least
#: as common as `DEBUG=6` and reading it as a number would silence the console.
_TRUTHY = {"true", "yes", "on", "all"}
_FALSEY = {"false", "no", "off", "none", "silent"}

#: Checked in order. The namespaced one wins so that an application already using `DEBUG`
#: for its own purposes can set this without arguing with it.
ENV_VARS = ("LOGERHUB_CONSOLE_LEVEL", "DEBUG")

#: Everything. The default when the console is switched on in code without a level.
MOST_VERBOSE = 7


def parse_console_level(value: object) -> int | None:
    """A syslog threshold from a name, a number or a boolean word.

    `None` means "say nothing" — an explicit off, not a parse failure. A value that makes
    no sense at all also returns None rather than guessing, because a typo in a deploy
    file should not silently pick a verbosity nobody chose.
    """
    if value is None:
        return None
    if isinstance(value, bool):
        return MOST_VERBOSE if value else None
    if isinstance(value, int):
        return max(0, min(MOST_VERBOSE, value))
    if not isinstance(value, str):
        return None
    text = value.strip().lower()
    if text == "":
        return None
    if text in _TRUTHY:
        return MOST_VERBOSE
    if text in _FALSEY:
        return None
    if text in SYSLOG_SEVERITY:
        return SYSLOG_SEVERITY[text]
    if text in ("warning", "critical"):
        return SYSLOG_SEVERITY["warn" if text == "warning" else "fatal"]
    try:
        return max(0, min(MOST_VERBOSE, int(text)))
    except ValueError:
        return None


def level_from_env(environ: Mapping[str, str] | None = None) -> int | None:
    """The console threshold the environment asks for, if any."""
    env = environ if environ is not None else os.environ
    for name in ENV_VARS:
        if name in env:
            return parse_console_level(env[name])
    return None


def wants_console(environ: Mapping[str, str] | None = None) -> bool:
    """Whether the environment mentions a console level at all, however it is set.

    Separate from the level itself so that `DEBUG=off` can mean "no console" rather than
    being indistinguishable from "nothing was set".
    """
    env = environ if environ is not None else os.environ
    return any(name in env for name in ENV_VARS)


def printer_for(threshold: int) -> Any:
    """A printer that writes entries at or above `threshold` and drops the rest.

    **Only the local console is filtered.** Everything still goes to the gateway, which is
    the point of having one: the terminal is for the person watching it now, and the
    archive is for the question nobody has asked yet. A threshold that dropped lines from
    both would be a different and much more expensive setting.
    """

    def printer(entry: Mapping[str, Any]) -> None:
        severity = SYSLOG_SEVERITY.get(str(entry.get("level", "info")), SYSLOG_SEVERITY["info"])
        if severity <= threshold:
            print_entry(entry)

    return printer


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
