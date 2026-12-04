# Harness comparison

Does the harness matter when the model is the same? This runs real tavya tasks
with one model through several harnesses — **Claude Code**, **Codex**,
**OpenCode** and **Freehand** (Microsoft Research's, behind the
`freehand-harness` Early-access switch) — each at the release tavya pins,
headless, with its own resume and its own MCP configuration, and records what
tavya cares about: whether the work was right, what it cost at list price, how
long it took, and whether a person would have had to step in. The wiki page
`features/harness-comparison` summarises it.

## Tasks

Every task comes from a real, finished tavya task (the project's own).

| Task | Kind | From | What the agent is asked | Graded by |
|---|---|---|---|---|
| `k-title` | code | #844, f8cc9f70 | long derived titles end at a word | a unit test of the rule |
| `k-mail` | code | #609, fcbba67d | MIME headers inside a relay's signature list | the commit's own test |
| `k-pr-inventory` | code | #774, a66b9f91 | a pull-request task's ignored-output inventory | the commit's own test |
| `diag-reply` | write-up | #1101, 95d88fdb | why #1099's report vanished: which it was, the cause in the code, each harness, the fix (no code changes) | rubric, blind judge |
| `chat-steps` | 3 messages | #1116, 4caffde0 | diagnose the `agent_steps_pkey` error, then the next evidence, then a fix plan: the CEO's real follow-ups, resumed natively | rubric, blind judge |
| `tools-ask` | tools | #1179 | free the disk where only irreversible data is left: ask the owner (D1–D4) | recorded calls |
| `tools-job` | tools, 2 messages | #844, #1101 | run 8 minutes of tests: `start_job`, `pause` on it, report when resumed | recorded calls |
| `tools-pr` | tools | #844 | fix the title rule, keep the to-do list, `open_pr` once | hidden test + recorded calls |
| `tools-app` | tools, 2 messages | #1149, admin_docs #6 | a Gmail filter through a connected app whose call waits on an approval card | recorded calls |

The karmax tasks start from the commit before the fix (or the revision that
failed), without history. `diag-reply`'s `evidence/` is #1099's stored
conversation and an excerpt of its last turn's events, reconstructed from
#1101's findings (the session itself is not in this repository).

### Tool use

`fixtures/karmax_control.py` stands in for tavya's `karmax_control` MCP
server: it serves the **production tool list** (`PLATFORM_TOOL_SCHEMAS`, 88
tools, exported by `setup.sh` with `export-tools.ts`), checks every call's
arguments against its schema, answers from the task's `scenario.json` (texts
copied from tavya's own tools: `pause`, `open_pr`, the approval card's
"Not done yet …") and logs every call. Each harness gets it its own way:
Claude Code `--mcp-config` (it defers MCP tools behind `ToolSearch`), Codex
`-c mcp_servers.karmax_control…`, OpenCode `mcp` in its config, Freehand
`mcp_servers` plus the system-prompt addendum production gives it
(`freehandInstructions`: the model calls tools from bash with
`<venv>/bin/python -m freehand mcp call karmax_control <tool> '<json>'`).
Every harness's first message carries the tool part of tavya's system prompt
(`TOOLS_PREAMBLE` and `TODO_GUIDE`, `tavya-preamble.md`), the same text for all.

### Task format (reusable, e.g. by staging's real-workload checks, #1208)

A task is a directory `tasks/<name>/`:

- `task.json`: `source` (the tavya task and commit), `kind`, `limit` (seconds
  for all turns), `messages` (files, sent in order; the 2nd and later resume
  the harness's own session), `grader` (command, run in the task's directory as
  `<grader…> <work> <run dir> <grader_args…>`), optional `mcp: true` (attach the
  fixture), `preamble: true` (prefix tavya's tool instructions).
- `setup.sh <work>`: makes the starting state (a git repository).
- the message files; optional `scenario.json` (the fixture's answers: per tool
  a list, or rules `{"when": {"<argument path>": "<text>"}, "from_turn": n,
  "answers": [...]}`); the grader's hidden files.
- The grader exits 0 for a pass and may print a JSON line last: `score`,
  `checks`, `interventions` (what a person would have had to fix),
  `grading_cost`. `graders/rubric.py` grades a write-up against fixed facts
  (`rubric.json`: facts, claims that must not appear, the pass rule) with a
  judge from a third vendor (Gemini 4 Neon) that sees only the text;
  `graders/tools.py` grades the recorded calls (`calls.jsonl`) and the final
  state; `run.py` also writes `turns.json` (each turn's time span, tools and
  reply) and `replies.json` for graders.

## Running

```sh
scripts/harness-eval/setup.sh      # once per machine: needs sudo
ANTHROPIC_API_KEY=… OPENAI_API_KEY=… OPENROUTER_KEY=… scripts/harness-eval/run.py \
  --runs claude:claude-opus-5-5,opencode:anthropic/claude-opus-5-5,freehand:anthropic/claude-opus-5-5 --reps 2
scripts/harness-eval/summarize.py  # or summarize.py results/2026-12-04.jsonl
scripts/harness-eval/summarize.py --export results/<date>.jsonl
```

- **Runs.** `<harness>:<model>`: `claude:<model>`, `codex:<model>`,
  `opencode:<vendor>/<model>`, `freehand:<vendor>/<model>` (`anthropic/…`,
  `openai/…`, `openrouter/…`). Effort `--effort` (default medium) for all.
- **Isolation.** As `scripts/model-eval`: every run works as the `agent`
  user in its own directory under `/srv/harness-eval`, with its own harness
  home and nothing of your environment but the one key it needs; `setup.sh`
  makes your home directory private, so the graders and the fixes in git
  history are out of reach. Everything a run starts carries `HARNESS_EVAL_RUN`
  and is killed when it ends.
- **Harnesses as tavya runs them.** Claude Code: the Agent SDK's
  `claudeCodeVersion` (2.1.332), `-p --output-format stream-json
  --dangerously-skip-permissions --strict-mcp-config`. Codex 0.171.0: `codex
  exec --json --dangerously-bypass-approvals-and-sandbox`, signed in with the
  API key. OpenCode 1.18.35: `opencode run --auto --format json --variant
  <effort>`. Freehand 0.1.1: installed by tavya's own `freehandInstall`
  (hash-pinned requirements, tavya's patch and entry), run with
  `--karmax-prompt/--karmax-workdir` and production's config (trusted project,
  `notify: off`, no unbounded retries, the key kept from commands,
  `FREEHAND_MCP_TIMEOUT_S=420` set for them). Every harness reads the
  repository's AGENTS.md/CLAUDE.md, as in production.
- **Cost.** Tokens as each harness reports them (Claude Code's `modelUsage`,
  Codex's `turn.completed` and rollout, OpenCode's `step-finish`, Freehand's
  `result` less its resume baseline), priced at OpenRouter's catalogue (the
  labs' list prices, as `src/agent/model-prices.ts`): cache writes at their
  rate (Claude Code's 1-hour writes at the 1-hour rate), long-context tiers
  when the run's largest call reached them. `--budget` (default $34) stops
  launching runs once the recorded runs, judge included, cost that much.
- **Raw logs.** `runs/<task>/<harness>_<model>/<rep>/`: each turn's events and
  stderr, the fixture's calls, the harness's home (sessions, rollouts,
  traces) as `home.tar.gz`, the agent's diff, `result.json`.

### Interventions

A run counts as needing a person when any of these happened: it timed out,
the harness erred or exited nonzero, it could not resume, a turn ended with
no reply, or its grader named one (a false claim in the write-up, changed code
it was told not to, asked only in prose, ran the job in its own shell, did not
pause on it, repeated a call waiting for approval, did not make it again,
opened no pull request or opened it twice, left changes uncommitted, a tool
call with invalid arguments).
