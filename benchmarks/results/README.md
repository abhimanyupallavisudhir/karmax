# Benchmark results

Content-free timing exports (monotonic spans, request ids; no prompts, service
contents or credentials) and the reports generated from them. The measurement
contract is [docs/response-timing.md](../../docs/response-timing.md); what these
runs found, what shipped and what remains is summarised in the project wiki page
`ops/performance-history`. They are small diagnostic samples on tavya.io, not
statistical benchmarks.

## Control-plane load tests (benchmarks/load)

[load-report-2026-10.md](load-report-2026-10.md) is the summary: the first wall (64 concurrently
active tenants) and its cause. Each run has a directory `load-<label>-<date>/`:
[baseline](load-baseline-2026-10-09/report.md) (master `45522f01`),
[integrated](load-integrated-2026-10-09/report.md) (`1460e39c`) and
[integrated + statements](load-integrated-statements-2026-10-10/report.md) (`1460e39c` with
`pg_stat_statements`). In each directory:

- `report.md` and `summary.json`: the per-step table that `report.ts` builds.
- `steps.jsonl`: the driver's step summaries. `tenants.json`: what it created. `run.json`: the run's parameters.
- `instances.jsonl` and `cost.json`: the VMs launched and what they cost.
- `raw/samples.jsonl.gz`: the collector's samples (host, containers, PostgreSQL, app metrics, Temporal, statements).
- `raw/probe.tgz`: each Node process's heap, event-loop delay, GC and CPU.
- `raw/app.log.gz`, `raw/temporal.log.gz`, `raw/caddy.log.gz`, `raw/fake-e2b.log.gz`: container logs.
- `logs/`: `key-scope.log` (the key's proven limits), `leftovers.txt` (nothing tagged remained),
  `sut-setup.log`, `world-prepare.log`, `world-setup.log`, `driver.log`, `containers-at-end.txt`,
  `sandboxes-at-end.txt` and `kernel-oom.txt`.

## Share guard (tests/share-guard.test.ts)

[share-guard-2026-12-10.json](share-guard-2026-12-10.json): what an open in a guarded data folder costs
(wiki `planned/concurrent-agents` § Decided 4, part C) — 37.3 µs against 1.1 µs unguarded on an E2B
sandbox, of which ~33 µs is the kernel's permission round trip itself.

## Dictation latency (tests/server-dictation.browser.test.ts § latency)

`dictation-latency-<date>.json`: from the end of a spoken phrase to its words in the field, on an emulated Pixel 7
throttled as Lighthouse's mobile profile (CPU 4×, 150 ms RTT, 1.6/0.75 Mb/s), the provider stubbed to answer in
250 ms; split into the pause and encoding, the request and drawing, at a 700 ms and a 500 ms phrase-ending pause
(`KARMAX_DICTATION_LATENCY=1`). Wiki `features/push-and-voice` § Which recognizer.

- [dictation-latency-2026-12-10.json](dictation-latency-2026-12-10.json) — median 1.13 s at 700 ms, 0.97 s at 500 ms (task #1384).

## Ready images (tests/ready-image-live.test.ts)

`ready-image-live-<MB>mb-<date>.json`: a project's image built on the real E2B (this repository, tavya's install
commands, `<MB>` of data) and new task worlds started fresh and from it, three each, with each phase's seconds,
the `world.ready-image` event, retries and fallbacks. Wiki `features/ready-images` § Numbers.

- [ready-image-live-0mb-2026-12-04.json](ready-image-live-0mb-2026-12-04.json) — no project data (task #1224).
- [ready-image-live-2048mb-2026-12-04.json](ready-image-live-2048mb-2026-12-04.json) — 2 GB of project data, then a data change (task #1224).

`ready-image-live-agent37-<MB>mb-<date>.json`: the same on the real Agent37 (`KARMAX_LIVE_READY_IMAGE_PROVIDER=agent37`,
an image is a revision-pinned template; a world of another CPU/memory from it too). Wiki `features/ready-images` § Agent37.

- [ready-image-live-agent37-0mb-2026-12-04.json](ready-image-live-agent37-0mb-2026-12-04.json) — no project data, one start each way (task #1232).
- [ready-image-live-agent37-8192mb-2026-12-04.json](ready-image-live-agent37-8192mb-2026-12-04.json) — 8 GB of project data, three starts each way, then a data change (task #1232).

## Long-running mode (tests/long-running-live.test.ts)

`long-running-live-<harness>-<model>-<date>.json`: the real Claude Code or Codex app-server, through OpenRouter. A rule
given only in conversation, then a person switching long-running mode on mid-session, then a lost session (no upkeep
step). Each holds the Notes the switch turn wrote, what every turn was handed, the fresh session's answer, the
renewal and the cost. Wiki `features/long-running` § What agents are told: live check (task #1256).

- [long-running-live-claude-claude-opus-5-5-2026-12-04.json](long-running-live-claude-claude-opus-5-5-2026-12-04.json) — passed, $0.81.
- [long-running-live-claude-claude-sonnet-5-5-2026-12-04.json](long-running-live-claude-claude-sonnet-5-5-2026-12-04.json) — passed, $0.23.
- [long-running-live-codex-gpt-6.2-sol-2026-12-04.json](long-running-live-codex-gpt-6.2-sol-2026-12-04.json) — kept the rule; its answer moved the day without saying "Friday" (the check now accepts that).
- [long-running-live-codex-gpt-6.2-sol-2026-12-04-run3.json](long-running-live-codex-gpt-6.2-sol-2026-12-04-run3.json) — failed: the rule went to the Status card, whose `update_status` call failed.
- [long-running-live-before-claude-2026-12-04.json](long-running-live-before-claude-2026-12-04.json) and [long-running-live-before-codex-2026-12-04.json](long-running-live-before-codex-2026-12-04.json) — the same test on master before #1256 (control): nothing written on the switch turn.

## Long-running mode for agents called in (tests/called-in-long-running-live.test.ts)

`called-in-long-running-live-<harness>-<model>-<date>.json`: the real Claude Code or Codex app-server, through
OpenRouter, as Agent 1 called in with @. A rule given only in conversation, 87.5k characters of pasted background, a
mid-session switch, then a size renewal; the fresh session's answer and its cost against a replay of the whole
conversation (what a lost called-in session, or a Codex one on another login, got before). Wiki `features/long-running`
§ Agents called in (task #1392).

- [called-in-long-running-live-claude-claude-sonnet-5-5-2026-12-11.json](called-in-long-running-live-claude-claude-sonnet-5-5-2026-12-11.json) — passed; fresh $0.049 vs replay $0.104.
- [called-in-long-running-live-codex-gpt-6.2-sol-2026-12-11.json](called-in-long-running-live-codex-gpt-6.2-sol-2026-12-11.json) — passed; fresh $0.049 vs replay $0.093.

## Long-running mode on a Claude API key (tests/long-running-api-key-live.test.ts)

`long-running-api-key-live-<date>.json`: the same five-turn conversation (turn 1 reads a ~28k-token document,
turns 2–5 each ask one fact from it) on the real Messages API, resumed from the prompt cache (what ships) and
briefed afresh every turn, with every request's usage (cache writes by TTL) and list-price cost. Wiki
`features/long-running` § Claude on an API key.

- [long-running-api-key-live-2026-12-05.json](long-running-api-key-live-2026-12-05.json) — `claude-opus-5-5`, effort medium: $0.021 vs $0.39 a turn after the first (task #1258).

## A Responder forked from another task's agent (tests/forked-responder-live.test.ts)

`forked-responder-live-<date>[-baseline].json`: a co-ordinator ("CEO") that keeps a decision in its Notes and on its
Status card creates a task whose Responder is a fork of it; the task's main agent asks, and each run records what
the Responder said, the tools it called (and their refusals), human waits and asks, and whether the main agent got
the decision. Task #1422 (#1391: a forked Responder took its tool refusals as proof it was someone else, retracted
its answer and asked a person). Wiki `features/collaboration-model` § Questions to the agent above.

- [forked-responder-live-2026-12-13.json](forked-responder-live-2026-12-13.json) — `claude-opus-5-5`, with the turn-start notice: 3/3 answered "Both" by reply, none asked a person or retracted, none touched the CEO's Notes or card.
- [forked-responder-live-2026-12-13-baseline.json](forked-responder-live-2026-12-13-baseline.json) — the same on the code before #1422: 3/3 answered, but each edited the CEO's Notes and was refused by its Status card.

## Generated reports

- [latency-fixture-results.md](latency-fixture-results.md) — offline fixture run (`latency-fixture-2026-09-17.json.gz`).
- [latency-live-results.md](latency-live-results.md) — isolated gateway with real models (`latency-live-2026-09-18.json.gz`, `benchmarks/summarize-live.ts`).
- [latency-e2b-results.md](latency-e2b-results.md) — deployed tavya.io into real E2B worlds (`e2b-*-2026-09-19.*`, `benchmarks/summarize-e2b.ts`).

## Raw exports without a generated report

Start-up investigation, 2026-09-20 (tasks #306–#311, stock image, Codex low effort):

- `e2b-investigation-2026-09-20.json.gz` — #306 baseline turns.
- `e2b-browser-investigation-2026-09-20.json.gz` — #307 baseline with the browser MCP.
- `e2b-followup-optimized-2026-09-20.json.gz` — #308 follow-ups with batched wiki reads.
- `e2b-prebuilt-failed-2026-09-20.json.gz` — #309 failed browser setup (high effort by mistake; setup traces only).
- `e2b-prebuilt-serial-2026-09-20.json.gz` — #310 prebuilt-template setup, serial transfers (setup traces only).
- `e2b-prebuilt-batched-2026-09-20.json.gz` — #311 prebuilt template with batched transfers; its browser follow-up is censored.
- `e2b-runtime-trace-2026-09-20.json.gz` — 712 lower-level runtime observations.
- `e2b-candidate-runtime-2026-09-20.json.gz` — isolated native browser and checkpoint check (`benchmarks/e2b-runtime.mjs`).

Template rollout and defaults, 2026-09-22/23:

- `startup-stock-2026-09-22.json.gz` / `startup-prebuilt-2026-09-22.json.gz` / `startup-repeat-2026-09-22.json.gz` — paired stock vs prebuilt template (#321, #322 incl. browser follow-up) and a repeat (#323).
- `startup-inherited-worker-2026-09-23.json.gz` — #325, inherited template default with the process worker.
- `checkpoint-328-2026-09-23.json.gz` — unchanged-branch publication shortcut; `cold-repeat-331-2026-09-23.json.gz` — fresh-world repeat.

Resource-heavy setup (LegiBench3 probes, 12 revisions, 708 MB in 498 files), 2026-09-23:

- `resource-bounded-2026-09-23.json.gz` — task 12, bounded transfer without compression.
- `resource-compressed-2026-09-23.json.gz` — task 13, gzip transfer.
- `resource-setup-cancel-2026-09-23.json.gz` — task 14, cancel during restore.
- `resource-checkpoint-cancel-2026-09-23.json.gz` — task 15, cancel during checkpoint.
- `resource-worker-queue-2026-09-23.json.gz` — task 16, continuously busy file workers.
- `resource-bulk-upload-2026-09-23.jsonl` — bulk multipart vs concurrent single-file upload experiment.
- `resource-deployment-2026-09-23.json` — hashes of the live validation overrides (not a release image).
- `resource-integrity-2026-09-23.json` — binary/text transfer integrity probe (`benchmarks/e2b-resource-integrity.ts`).

Remote start-up in a directory sandbox (`benchmarks/remote-bootstrap.ts`: fake Codex, no sandbox, model or credit), 2026-09-28:

- `remote-bootstrap-2026-09-28.json` — LT-1, AD-12, AD-13: one bootstrap command, history moved by its new part only.
- `remote-bootstrap-lt22-2026-09-28.json` — LT-22: browser readiness folded into that bootstrap, first-turn smoke test beside prompt preparation.

## Workflow memory (RT-35, 2026-10-08)

`benchmarks/workflow-memory.ts` (real Temporal, scripted agent, N open
software-dev tasks): the V8 heap per open task of the worker's workflow thread,
where every cached workflow lives, before and after the conversation publisher
kept fingerprints instead of copies. 64 KB conversations (40 tasks × 8 turns × 4 KB):
[before](workflow-memory-before-2026-10-08.json.gz) 1.10 MB,
[after](workflow-memory-after-2026-10-08.json.gz) 0.52 MB. 384 KB conversations
(20 tasks × 6 turns × 32 KB): [before](workflow-memory-large-before-2026-10-08.json.gz)
4.48 MB, [after](workflow-memory-large-after-2026-10-08.json.gz) 1.23 MB. Read in
the wiki's `ops/performance-history`, "Control-plane memory".

## Workflow replay (pramana#111, 2026-10-27)

`benchmarks/workflow-replay.ts` replays a software-dev history with
`Worker.runReplayHistory` (and records one over stub activities when given no
`--history`). [Results](workflow-replay-2026-10-27.json): pramana#111's run
(4,041 events, 6.3 MB) replayed in 29 s at e0b033ee, 87% of it fingerprinting
the conversation on every publication, and in 2.8 s after the fix. The committed
fixture `tests/fixtures/history-long-v1_30-prechange.json.gz` (3,961 events)
went from 11.6 s to 2.1 s; `tests/replay-time.test.ts` bounds it. Read in the
wiki's `ops/performance-history`, "Replay time".

## Data sync (resource-sync-*)

`resource-sync-400k-2026-12-07.json`: `scripts/bench-resource-sync.ts` on 400k files, master `e703c76b` against
fast sync (task #1293): "Bringing in sub-tasks' data" 263.5 → 67.6 s, "Bringing in newer data" for an untouched copy
286.1 → 1.5 s. Wiki `features/resource-storage` § Fast sync, `reviews/2026-12-07-data-sync`.

## Files listing (files-listing-*)

`benchmarks/files-listing.ts` (task #1344, Files' Modified column): how long `GET …/files` takes to list a Git
folder of 5,001 entries with 20,000 commits and a data folder of 50,000 entries, on the base branch
(`files-listing-before-2026-12-09.json`, `--src` a worktree of `cef9246e`) and with Git dates
(`files-listing-after-2026-12-09.json`). Git: first listing 34 → 339 ms (it waits ≤0.3 s for the dating walk, the rest
arrives in the background: all dates after 5.3 s), warm 28 → 35 ms; data unchanged (1.9–2.0 s cold, 22–24 ms warm).
Wiki `features/project-files` § Columns, sort and views.
