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

#: Raw ANSI, no dependency. The same codes the TypeScript client uses, so a developer
#: watching a Node service and a Python worker side by side reads the same colours for the
#: same severities — which is most of the value of having them.
LEVEL_COLOR: dict[str, str] = {
    "debug": "\x1b[35m",   # magenta
    "info": "\x1b[36m",    # cyan
    "warn": "\x1b[93m",    # bright yellow
    "error": "\x1b[31m",   # red
    "fatal": "\x1b[31m",   # red
}
RESET = "\x1b[0m"
DIM = "\x1b[90m"


def colour_wanted(stream: Any = None, environ: Mapping[str, str] | None = None) -> bool:
    """Whether to emit escape codes.

    The conventions, in the order they override each other:

    - `NO_COLOR` set to anything wins. A pipeline that strips colour should not have to
      filter escape codes back out of its logs, and no-color.org exists precisely so every
      tool does not invent its own opt-out.
    - `FORCE_COLOR` turns it on where the check below would say no, which is what CI logs
      and `docker logs` need: they are not a TTY and they do render colour.
    - `TERM=dumb` means a terminal that will not render them.
    - Otherwise, only when the stream is a real terminal. Redirected to a file, escape
      codes are garbage someone has to grep around.
    """
    env = environ if environ is not None else os.environ
    if env.get("NO_COLOR"):
        return False
    if env.get("FORCE_COLOR"):
        return True
    if env.get("TERM", "").lower() == "dumb":
        return False
    target = stream if stream is not None else sys.stderr
    try:
        return bool(target.isatty())
    except Exception:
        # A stream that will not say is not one to write escape codes at.
        return False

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

#: `DEBUG` is not ours. Half the Python world sets it as a boolean — Django's is the
#: obvious one — and a value like `True` or `1` is addressed to that framework, not to
#: this library. Reading it as a verbosity would mean an app that merely *has* `DEBUG=True`
#: in its environment suddenly echoes every log line, with its dims and meta, to stderr:
#: a second destination for the data that nobody chose.
#:
#: So from the bare `DEBUG`, only an unambiguous level is accepted — a name, or a number
#: from 2 to 7. A boolean-looking value is treated as "not addressed to us" and leaves the
#: console alone. `LOGERHUB_CONSOLE_LEVEL` takes everything, booleans included, because
#: that name can only have been set for this.
#:
#: The cost: `DEBUG=0` and `DEBUG=1` no longer reach a fatal-only console. Nobody wants
#: one, and `LOGERHUB_CONSOLE_LEVEL=fatal` still says it.
_AMBIGUOUS_IN_DEBUG = {"0", "1", *_TRUTHY, *_FALSEY}
UNAMBIGUOUS_DEBUG_MIN = 2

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


def addresses_us(name: str, value: str) -> bool:
    """Whether this variable's value was set for us.

    Always true for the namespaced variable. For the bare `DEBUG`, true only when the
    value is an unambiguous level — see `_AMBIGUOUS_IN_DEBUG`.
    """
    if name != "DEBUG":
        return True
    return value.strip().lower() not in _AMBIGUOUS_IN_DEBUG


def resolve_env(environ: Mapping[str, str] | None = None) -> tuple[bool, int | None]:
    """`(addressed, threshold)` from the environment.

    `addressed` is whether a variable spoke to this library at all, and is separate from
    the threshold so that `LOGERHUB_CONSOLE_LEVEL=off` can mean "no console" rather than
    being indistinguishable from nothing being set.
    """
    env = environ if environ is not None else os.environ
    for name in ENV_VARS:
        if name not in env:
            continue
        raw = env[name]
        if not addresses_us(name, raw):
            # Someone else's DEBUG. Keep looking rather than returning: an explicit
            # LOGERHUB_CONSOLE_LEVEL is checked first anyway, so this simply falls through
            # to "nothing was said".
            continue
        return True, parse_console_level(raw)
    return False, None


#: The threshold for what is *sent*, which is a different and heavier setting than the
#: console's: a line below it never reaches the gateway. Only a namespaced name, and
#: deliberately not `DEBUG` — a variable half the ecosystem sets for its own reasons must
#: not be able to decide what this process keeps.
SEND_ENV_VAR = "LOGERHUB_LEVEL"


def send_level_from_env(environ: Mapping[str, str] | None = None) -> int | None:
    """The send threshold the environment asks for, or None to send everything."""
    env = environ if environ is not None else os.environ
    if SEND_ENV_VAR not in env:
        return None
    return parse_console_level(env[SEND_ENV_VAR])


def level_from_env(environ: Mapping[str, str] | None = None) -> int | None:
    """The console threshold the environment asks for, if any."""
    return resolve_env(environ)[1]


def wants_console(environ: Mapping[str, str] | None = None) -> bool:
    """Whether the environment said anything about the console, addressed to us."""
    return resolve_env(environ)[0]


def printer_for(threshold: int, colour: bool | None = None) -> Any:
    """A printer that writes entries at or above `threshold` and drops the rest.

    **Only the local console is filtered.** Everything still goes to the gateway, which is
    the point of having one: the terminal is for the person watching it now, and the
    archive is for the question nobody has asked yet. A threshold that dropped lines from
    both would be a different and much more expensive setting.
    """

    # Resolved once, when the logger is built, rather than per line: `isatty()` is a
    # syscall and the answer cannot change for the life of the process.
    painted = colour_wanted() if colour is None else colour

    def printer(entry: Mapping[str, Any]) -> None:
        severity = SYSLOG_SEVERITY.get(str(entry.get("level", "info")), SYSLOG_SEVERITY["info"])
        if severity <= threshold:
            print_entry(entry, painted)

    return printer


def format_entry(entry: Mapping[str, Any], colour: bool = False) -> str:
    """One line. With `colour`, the level is painted and the timestamp and dims dimmed.

    Only those three: the message keeps the terminal's own colour so it stays the thing
    the eye lands on, and painting everything would leave nothing emphasised.
    """
    name = str(entry.get("level", "info"))
    level = name.upper().ljust(LEVEL_WIDTH)
    ts = str(entry.get("ts", ""))
    if colour:
        level = LEVEL_COLOR.get(name, "") + level + RESET
        if ts:
            ts = DIM + ts + RESET
    parts = [ts, level, str(entry.get("msg", ""))]
    dims = entry.get("dims")
    if isinstance(dims, dict):
        tail = " ".join(f"{k}={v}" for k, v in dims.items() if k not in LOCAL_NOISE)
        if tail:
            parts.append(DIM + tail + RESET if colour else tail)
    return "  ".join(p for p in parts if p)


def print_entry(entry: Mapping[str, Any], colour: bool | None = None) -> None:
    try:
        painted = colour_wanted() if colour is None else colour
        sys.stderr.write(format_entry(entry, painted) + "\n")
    except Exception:
        # A terminal that will not take the line must not cost the entry.
        pass


def print_line(text: str) -> None:
    """Write a line locally and send nothing. For banners and startup notices."""
    try:
        sys.stderr.write(text + "\n")
    except Exception:
        pass
