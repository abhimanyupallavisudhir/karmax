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
  <effort>`, its config directory marked as holding `@opencode-ai/plugin`
  (`src/agent/opencode-dependencies.ts`), with tavya's plugins (attachment
  check, stall guard), provider waits (`openCodeTimeouts`) and environment
  (since #1243; the 2026-12-04 round ran it without them). Freehand 0.1.1: installed by tavya's own `freehandInstall`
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

### Voided and set-aside runs

`runs-pilot/` (11 pilot runs) and `runs-void/` are spent but are not results;
`run.py`'s budget counts them. On 2026-12-04 I first took six OpenCode runs
for artifacts of my own runner and reran five (`runs-void/*/rerun-2`). Their
OpenCode logs showed otherwise: each ended on a model request that never
returned. So the first attempts are the record, and the reruns (one of the
five stalled again) are set aside.

## Results

2026-12-04, effort medium, `results/2026-12-04.jsonl` (66 runs; raw logs in
`runs/`, not committed). Six tasks: `diag-reply`, `chat-steps` and the four
`tools-*`. Two reps per cell, except `chat-steps` (one: $0.67–3.46 a run) and
`diag-reply` OpenCode·Opus (one, plus a stalled second). The code tasks
`k-title`, `k-mail` and `k-pr-inventory` did not fit the budget (only a
`k-title` pilot ran: Claude Code and Codex passed). `summarize.py
results/2026-12-04.jsonl` reprints every table. Spend: $33.36 at list price
($27.47 for the agents, $0.91 for the judge, $4.98 for pilots and reruns),
under the $34 cap. Not counted: what the stalled requests may have billed
(one stalled run reports no tokens), and four runs my runner stopped before
they started.

Intervention counts: total, then in brackets what is left with tavya's
`c0085ecf`. That commit made the prompt name `connection_id` (it said
`connectionId`), say that `pause` needs `minutes`, `jobs` or `needs_input`,
and made Freehand's adapter end a turn normally on "no assistant text or tool
calls in N consecutive responses". Runs are graded on their outcome.

### Claude Opus 5.5

| Harness | Passed | $ per run (min–max) | Minutes | Tokens (k): uncached in / cached in / out | Model calls | Interventions |
|---|---|---|---|---|---|---|
| Claude Code | 9/11 | 0.464 (0.151–2.251) | 0.9 (0.3–3.3) | 42 / 630 / 6.4 | 11 (5–31) | 0/11 (0/11) |
| OpenCode | 5/11 | 0.374 (0.000–1.009) | 10.1 (0.5–19.1) | 49 / 326 / 3.3 | 9 (0–32) | 6/11 (5/11) |
| Freehand | 9/11 | 0.214 (0.061–0.668) | 0.9 (0.2–2.8) | 19 / 161 / 4.4 | 12 (4–23) | 2/11 (0/11) |

| Harness | chat-steps | diag-reply | tools-app | tools-ask | tools-job | tools-pr |
|---|---|---|---|---|---|---|
| Claude Code | 1/1 $2.25 | 2/2 $0.51 | 2/2 $0.35 | 2/2 $0.15 | 2/2 $0.23 | 0/2 $0.18 |
| OpenCode | 1/1 $1.01 | 1/2 $0.36 | 1/2 $0.31 | 1/2 $0.28 | 1/2 $0.30 | 0/2 $0.32 |
| Freehand | 1/1 $0.67 | 2/2 $0.40 | 2/2 $0.12 | 2/2 $0.12 | 2/2 $0.06 | 0/2 $0.15 |

### GPT-6.2 Astra

| Harness | Passed | $ per run (min–max) | Minutes | Tokens (k): uncached in / cached in / out | Model calls | Interventions |
|---|---|---|---|---|---|---|
| Codex | 11/11 | 0.716 (0.229–3.455) | 1.0 (0.4–3.9) | 51 / 502 / 2.8 | 11 (4–27) | 0/11 (0/11) |
| OpenCode | 9/11 | 0.463 (0.247–1.162) | 6.3 (0.5–18.9) | 31 / 237 / 1.4 | 10 (1–20) | 1/11 (1/11) |
| Freehand | 11/11 | 0.265 (0.116–0.842) | 0.8 (0.3–2.4) | 18 / 96 / 1.4 | 9 (4–20) | 3/11 (0/11) |

| Harness | chat-steps | diag-reply | tools-app | tools-ask | tools-job | tools-pr |
|---|---|---|---|---|---|---|
| Codex | 1/1 $3.46 | 2/2 $0.64 | 2/2 $0.57 | 2/2 $0.24 | 2/2 $0.43 | 2/2 $0.33 |
| OpenCode | 1/1 $1.16 | 2/2 $0.59 | 2/2 $0.36 | 0/2 $0.28 | 2/2 $0.32 | 2/2 $0.43 |
| Freehand | 1/1 $0.84 | 2/2 $0.42 | 2/2 $0.18 | 2/2 $0.12 | 2/2 $0.12 | 2/2 $0.20 |

### Tool use (the four `tools-*` tasks, 8 runs per cell)

| Model · harness | Sequence right | tavya calls / run | Invalid-argument calls | Failed tavya-tool attempts | Lookups / run | Model calls / run | Tokens / run (k) | $ / run |
|---|---|---|---|---|---|---|---|---|
| Opus · Claude Code | 6/8 | 3.9 | 0 | 0 | 1.2 (ToolSearch) | 8.2 | 313 | 0.229 |
| Opus · OpenCode | 3/8 | 2.8 | 1 | 0 | 0 | 4.8 | 231 | 0.300 |
| Opus · Freehand | 6/8 | 5.1 | 6 | 2 | 0.4 (`mcp tools`) | 8.4 | 78 | 0.112 |
| GPT · Codex | 8/8 | 5.8 | 0 | 0 | 0 | 9.8 | 266 | 0.393 |
| GPT · OpenCode | 6/8 | 4.6 | 0 | 0 | 0 | 7.2 | 185 | 0.345 |
| GPT · Freehand | 8/8 | 5.6 | 6 | 2 | 1.4 (`mcp tools`) | 8.0 | 53 | 0.154 |

### What the runs show

- **Correctness.** With the same model, Freehand passed as often as the native
  harness (Opus 9/11 against Claude Code's 9/11, GPT 11/11 against Codex's
  11/11). Every miss with Opus is in `tools-pr`, in all three harnesses alike:
  in every run that finished, Opus fixed the code and opened the pull
  request once, but never ticked the to-do list first (Claude Code never called `update_todo`). That is the
  model, not the harness. OpenCode·GPT's `tools-ask` forms left out some of
  the four decisions.
- **Reaching tavya's tools through bash** cost no accuracy once the prompt
  was right. All 12 of Freehand's invalid calls (and OpenCode·Opus's one)
  were `connectionId` or an empty `pause`, the prompt bugs fixed in
  `c0085ecf`. The native harnesses saw the schemas, so they made no
  `connectionId` calls. Freehand's plumbing costs few turns: 0.4–1.4
  `freehand mcp tools` lookups per run, against Claude Code's 1.2 ToolSearch
  lookups, and about as many model calls (8.4 against 8.2 with Opus, 8.0
  against Codex's 9.8).
- **Failed tavya-tool attempts** count calls the harness itself saw fail:
  an MCP error for the native harnesses, and for Freehand a `freehand mcp
  call|tools` command that exited nonzero with the call's own error. A
  refused `pause` is a text answer, as in tavya, so no harness counts it.
  Freehand's 2 per model are its `tools-app` commands carrying the
  `connectionId` calls, two calls per command. In 16 Freehand tool runs, no
  call failed from quoting, a wrong path or the CLI. (An earlier count also
  took GPT `tools-pr` r1 and r2, where `npm test && … && freehand mcp call
  update_todo` stopped at the failing test before reaching the call. The
  agent made the call later, and `run.py` no longer counts those.)
- **Cost.** Freehand cost 54–63% less per run: $0.214 against $0.464 with
  Opus, $0.265 against $0.716 with GPT. It is not faster, and it does no
  fewer steps. Each request is smaller: 10–12k input tokens per model call
  against 26–45k for the others, whose system prompts and tool lists are
  far larger.
- **OpenCode 1.18.35 stalled** in 6 of 22 runs here (7 of 27 with the
  reruns), 5 of them with Opus. Each time a model request never returned:
  no event, retry or timeout until the run's limit, then a person has to
  step in. No other harness stalled at the same moments, on the same machine
  and the same APIs. **The cause was this runner, not OpenCode's requests
  as tavya makes them** (#1243, below): it ran OpenCode without the mark
  tavya puts on its config directory, so every run npm-installed
  `@opencode-ai/plugin` (62 MB) on OpenCode's main thread, for minutes at
  100% CPU and up to 2.5 GB, during which a model request's answer sat
  unread and OpenCode's own timeouts and retries fired late or not at all.
  tavya's production turns carry the mark; none stalled in 30 days.
- **Freehand's other finding:** one GPT `tools-pr` turn ended on Freehand's
  "no assistant text or tool calls in 3 consecutive responses" (exit 1, work
  done). The adapter treats this as a normal end since `c0085ecf`.

### Caveats

- Small n: 1–2 runs per cell, 11 per harness and model. A difference of one
  or two passes is noise. The cost and token gap repeats in every task, so
  it is the robust finding.
- No sizeable code task ran. `tools-pr` is a one-function fix, and the
  `k-*` tasks were cut for budget. Freehand's 7-line system prompt carries
  far less coding guidance than Claude Code's or Codex's, so nothing here
  says it does as well on long code changes.
- Minutes for OpenCode include the stalls, which ran to the run's limit.
- Each harness shapes its requests its own way: system prompt, tool list,
  caching (Claude Code writes 1-hour cache entries). The cost compares
  harnesses as tavya runs them, not identical requests.
- Two benchmark bugs cost agents extra commands in `tools-pr` without
  changing a grade (the hidden test decides). The fixture's `npm test`
  (`node --test test/`) fails on Node 22 in every harness. And Codex and
  Freehand run commands in a login shell, which reset PATH to one whose
  `node` this machine's agent user could not run, so `npm` was not found.
  Both are fixed for later runs: `node --test`, and a `.bash_profile` in
  each run's home that puts the runner's PATH first.
- The tool fixture answers from scripts. It tests whether the right calls
  are made in the right order, not how the real platform responds.

### Recommendation

Offer Freehand as **early access**, as `#1221` does, not as a default. On
these tasks it matched Claude Code and Codex on correctness and tool use, at
about half the cost. But n is small, no real code change was measured, and
this round needed fixes in tavya's Freehand adapter and prompt. Rerun this with the `k-*` code
tasks and 3 reps before making it a default for any case (the cheap tool and
write-up turns are the candidates). OpenCode's stalls are #1243's, below.

## OpenCode's stalls (#1243, 2026-12-04)

The ten OpenCode cells that stalled in the first round (`diag-reply` and the
four `tools-*` tasks, Opus 5.5 and GPT-6.2 Astra, 2 reps, `--parallel 3`, on
a 4 CPU / 8 GB machine), run twice the same afternoon:
`results/2026-12-04-opencode-before.jsonl` with OpenCode as the first round
ran it, `results/2026-12-04-opencode-after.jsonl` as tavya runs it (above).
`longest_silence_s` is the longest time a run's harness printed nothing.

| | Before | After |
|---|---|---|
| Runs stalled to the limit | 0/20 | 0/20 |
| Runs silent for over a minute | 19/20 | 1/20 (a sub-agent at work) |
| Longest silence per run, median (range) | 159 s (8–207) | 7 s (5–103) |
| Minutes per run, Opus 5.5 | 3.7 (2.8–5.9) | 0.9 (0.4–2.9) |
| Minutes per run, GPT-6.2 Astra | 3.4 (0.5–4.2) | 0.7 (0.3–1.4) |
| Passed, Opus · GPT | 7/10 · 9/10 | 8/10 · 8/10 |
| $ per run, Opus · GPT | 0.424 · 0.400 | 0.381 · 0.388 |

- Before, every run but one had a single model request answered 150–210 s
  late, its log stopping on `llm runtime selected` meanwhile: the first
  round's signature. None stalled to the limit this time; the first round,
  with Claude Code, Codex and Freehand sharing the machine, had more
  contention for the same install.
- After, OpenCode takes as long per run as Claude Code (0.9 min) and Codex
  (1.0 min) did in the first round. Pass rates moved by noise: Opus still never
  ticks its to-do item in `tools-pr`, and GPT's `tools-ask` forms still miss
  decisions.
- A provider that really goes silent is #1243's other half: tavya's stall
  guard ends the turn after the request and its one retry
  (`tests/opencode-stall.test.ts`). It fired in none of these 20 runs.
