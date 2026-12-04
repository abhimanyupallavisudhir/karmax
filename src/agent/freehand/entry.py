#!/usr/bin/env python3
"""`freehand` as tavya installs it (src/agent/freehand.ts): the pinned Freehand's own command line, with three
options tavya's turns give before Freehand's own:

  --karmax-prompt FILE   tavya's instructions, after Freehand's own system prompt (prompt.md, as the paper gives it):
                         written into a new session, and into a resumed one before every turn, as Claude Code and
                         Codex get the turn's system prompt.
  --karmax-fork          with `--resume ID`: go on in a copy of that session (Freehand's own fork, `/fork`), which
                         its headless mode does not offer.
  --karmax-workdir DIR   a resumed session works in DIR: a session restored into another world (a fork into another
                         task, a resumed task in a new sandbox) keeps working where this turn is.

With any of them, the run's last line is `{"type": "karmax_context", "tokens": N}`: the whole input of the session's
last model call (Freehand's own meter, `last_context_tokens`), which its `result` event leaves out.

With these, a session's model-call cap is lifted (0.1.1 counts `max_turns`, 1000, across a whole session, so a long
task would stop for good; tavya bounds a turn itself), and a resumed session's usage so far is printed first as
`{"type": "karmax_usage_baseline", ...}`: Freehand's `result` event counts the whole session, the turn is the rest.

Everything else is Freehand's: the same command the model runs as `freehand mcp …` in its shell.
"""
import json
import sys
from pathlib import Path

USAGE = ("model_calls", "tool_calls", "input_tokens", "cached_tokens", "cache_write_tokens", "output_tokens", "cost_usd")


def settle(d):
    """No model-call cap on this session (see above)."""
    path = d / "config.json"
    data = json.loads(path.read_text(encoding="utf-8"))
    if data.get("max_turns", 0) is not None:
        data["max_turns"] = None
        path.write_text(json.dumps(data, indent=1) + "\n", encoding="utf-8")


def take(args, flag, value=True):
    if flag not in args:
        return None
    i = args.index(flag)
    found = args[i + 1] if value else True
    del args[i:i + (2 if value else 1)]
    return found


def main():
    args = sys.argv[1:]
    prompt_file = take(args, "--karmax-prompt")
    fork = take(args, "--karmax-fork", value=False)
    workdir = take(args, "--karmax-workdir")
    if prompt_file or fork or workdir:
        from freehand import session
        prompt = None
        if prompt_file:
            extra = Path(prompt_file).read_text(encoding="utf-8").strip()
            prompt = session.PROMPT.read_text(encoding="utf-8").rstrip("\n") + "\n\n" + extra + "\n"
            combined = Path(prompt_file + ".full.md")
            combined.write_text(prompt, encoding="utf-8")
            session.PROMPT = combined              # what a new session's prompt.md is made from
        create = session.create

        def created(*a, **k):
            d = create(*a, **k)
            settle(d)
            return d
        session.create = created
        if "--resume" in args:
            i = args.index("--resume")
            found = session.find(args[i + 1]) if i + 1 < len(args) else None
            if found is None:
                print(f"No Freehand session {args[i + 1] if i + 1 < len(args) else ''!r} here.", file=sys.stderr)
                return 2
            if fork:
                found = session.fork(found)
                args[i + 1] = found.name
            if workdir:
                for name, keys in (("config.json", ("workdir",)), ("session.json", ("cwd", "project"))):
                    path = found / name
                    data = json.loads(path.read_text(encoding="utf-8"))
                    for key in keys:
                        if key in data and data[key] is not None:
                            data[key] = workdir
                    path.write_text(json.dumps(data, indent=1) + "\n", encoding="utf-8")
            if prompt is not None:
                (found / "prompt.md").write_text(prompt, encoding="utf-8")
            settle(found)
            if "--json" in args:
                try:
                    meta = json.loads((found / ".state" / "meta.json").read_text(encoding="utf-8"))
                except (OSError, ValueError):
                    meta = {}
                baseline = {k: meta.get(k) or 0 for k in USAGE}
                print(json.dumps({"type": "karmax_usage_baseline", "session": found.name, **baseline}), flush=True)
    from freehand.cli import main as freehand
    if not (prompt_file or fork or workdir) or "--json" not in args:
        return freehand(args)
    from freehand import ui
    seen = {}
    emit = ui.JsonEvents.emit

    def noted(self, obj):
        if obj.get("type") == "session" and obj.get("path"):
            seen["path"] = obj["path"]
        return emit(self, obj)
    ui.JsonEvents.emit = noted
    rc = freehand(args)
    if "path" in seen:
        try:
            meta = json.loads((Path(seen["path"]) / ".state" / "meta.json").read_text(encoding="utf-8"))
            tokens = int(meta.get("last_context_tokens") or 0)
        except (OSError, ValueError, TypeError):
            tokens = 0
        if tokens > 0:
            print(json.dumps({"type": "karmax_context", "tokens": tokens}), flush=True)
    return rc


if __name__ == "__main__":
    sys.exit(main())
