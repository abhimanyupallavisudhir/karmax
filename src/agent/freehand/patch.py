"""tavya's one change to the pinned Freehand, applied once when it is installed (src/agent/freehand.ts).

Freehand gives an MCP call 120 seconds (`freehand mcp call`, and the daemon behind a persistent server). tavya's
own tools may take longer by design: an app's approval card waits 2 minutes for a person before the call answers
"Not done yet" (wiki features/mcp-elicitation), and a platform request may take 6 minutes. Cut off at 120 s, the
call would be lost and the model would repeat it. Here the limit comes from FREEHAND_MCP_TIMEOUT_S instead, which
tavya sets for its turns (Codex gets 420 s for the same tools). Nothing else changes: without the variable it is 120.

Each replacement must find its text exactly once, or the install fails: a new Freehand version needs this checked.
"""
import pathlib
import sys

import freehand

ROOT = pathlib.Path(freehand.__file__).resolve().parent
LIMIT = 'float(os.environ.get("FREEHAND_MCP_TIMEOUT_S") or 120.0)'
CHANGES = [
    ("mcp.py", "TIMEOUT_S = 120.0\n", f"TIMEOUT_S = {LIMIT}\n"),
    ("cli.py", 'type=float, default=120.0, help="seconds to wait for the server (default 120)"',
     f'type=float, default={LIMIT}, help="seconds to wait for the server (default 120)"'),
]

for name, old, new in CHANGES:
    path = ROOT / name
    text = path.read_text(encoding="utf-8")
    if text.count(old) != 1:
        sys.exit(f"freehand/{name} is not the version tavya patches (expected one {old.strip()!r})")
    path.write_text(text.replace(old, new), encoding="utf-8")
