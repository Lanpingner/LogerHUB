"""Read constants out of the TypeScript source, which owns them.

`packages/shared` is the single definition of the wire format and
`packages/client/src/redact.ts` of the redaction rules. The Python client restates both,
and two copies drift. So the tests that matter read the TypeScript *at test time* and
compare, rather than trusting a comment that says "keep these in sync" — the same idiom
this repo already uses for its two lockfiles.

Deliberately regex parsing rather than a TS parser: the declarations are flat literals
with `as const`, a dependency-free reader is twenty lines, and a malformed match fails the
test loudly instead of silently matching nothing.
"""

from __future__ import annotations

import re
from pathlib import Path

PACKAGES = Path(__file__).resolve().parent.parent.parent


def read(relative: str) -> str:
    """Source text of a file under `packages/`, e.g. `shared/src/protocol.ts`."""
    path = PACKAGES / relative
    if not path.is_file():
        raise AssertionError(f"the TypeScript source moved: {path} does not exist")
    return path.read_text(encoding="utf-8")


def _body(src: str, name: str) -> str:
    """The literal assigned to `name`, up to its closing bracket."""
    match = re.search(rf"\b{re.escape(name)}\b[^=]*=\s*([\[{{])", src)
    if match is None:
        raise AssertionError(f"{name} is no longer declared the way this reader expects")
    opener = match.group(1)
    closer = "]" if opener == "[" else "}"
    depth = 0
    for i in range(match.end(1) - 1, len(src)):
        if src[i] == opener:
            depth += 1
        elif src[i] == closer:
            depth -= 1
            if depth == 0:
                return src[match.end(1) : i]
    raise AssertionError(f"{name}'s literal is not closed")


def ts_string_array(src: str, name: str) -> list[str]:
    """`['a', 'b']` → `['a', 'b']`, in source order, which is part of the contract."""
    return re.findall(r"'([^']*)'", _body(src, name))


def ts_number_object(src: str, name: str) -> dict[str, int]:
    """`{ a: 1, b: 2 }` → `{'a': 1, 'b': 2}`. Comment lines are skipped."""
    out: dict[str, int] = {}
    for line in _body(src, name).splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("//") or stripped.startswith("*"):
            continue
        pair = re.match(r"([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(\d[\d_]*)", stripped)
        if pair is not None:
            out[pair.group(1)] = int(pair.group(2).replace("_", ""))
    return out
