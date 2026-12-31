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

## Production check step timings (scripts/smoke.mjs on tavya.io)

`prod-smoke-latency-<from>_<to>.csv`: every Production check run in a window (the smoke test of tavya.io every 15
minutes, `.github/workflows/production-check.yml`), one row per run: its start (UTC), run id, conclusion, and the
milliseconds of each step the run's log reports (`ready`, `console`, `public pages`, `api`, `signed in`, `task`;
empty where that run had no such step). Read from the runs' logs; no request contents.

- [prod-smoke-latency-2026-12-13_20.csv](prod-smoke-latency-2026-12-13_20.csv) — 736 runs, 13–20 Dec: the slowdown of
  [#1666](https://tavya.io/personal/tavya/tasks/1666) as a step between the 16:07 and 16:23 UTC runs on 20 Dec (public
  pages 297 → 988 ms, api 275 → 745 ms, signed in 144 → 786 ms), none at the 18:53 deploy, back at baseline from 23:06
  once the deriver was paused (wiki `incidents/lessons`).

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

## Push close budget (tests/push-close-budget-live.browser.test.ts)

`push-close-budget-<date>.json`: whether closing a notification from a silent push (no notification shown) makes
real Google Chrome show its own "This site has been updated in the background" notification, over Google's push
service (`KARMAX_RUN_LIVE=1`). Wiki `features/push-and-voice` § What rings, and how.

- [push-close-budget-2026-12-17.json](push-close-budget-2026-12-17.json) — Chrome 159: 30 closes in a row of the only notification and 5 with another showing forced none (task #1546).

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

## Files → Drive native restic reader (files-drive-reader-*)

`files-drive-reader-2026-12-09.json`: `scripts/bench-files-drive-reader.ts` on the seeded corpus of
`scripts/files-drive-corpus.ts` (1.6M files, 202 GB, a 100k-file folder, a 5 GiB file; a second snapshot changes 8k
files), restic binary (`KARMAX_RESTIC_NATIVE=0`) against the native reader, cold and warm, median of 3 (task #1347).
[Results](files-drive-reader-2026-12-09.json): 1 MiB at the end of the 5 GiB file 50.3 → 3.2 s cold, 15.0 → 0.033 s
warm; offline manifest of a 20k-file folder 127.5 → 3.2 s cold. Wiki `features/resource-storage` § Measured (native
reader), `planned/files-drive`.

## Files → Drive native restic writer (files-drive-b1)

`files-drive-b1.json`: `scripts/bench-files-drive-writer.ts` (task #1408, B1: per-file data writes) on the corpus of
`scripts/files-drive-corpus.ts` with every file's size × 0.01 but the 5 GiB file (1.6M files, 7.3 GB stored, full-size
trees and a 124 MB index), cold (first write after start, index loaded) and warm.
[Results](files-drive-b1.json): a 10 KB upload 0.22 s warm (1.1 s into the 100k-file folder); 300 parallel uploads
become 2 versions; a 2 GiB upload at 107 MiB/s; 1 MiB at the end of the 5 GiB file 0.02 s and the 100k-file listing
1 ms warm after the writes; `restic check --read-data` passes. The old path refuses every one (past 2 GiB). Wiki
`planned/files-drive` § B1.

## Files → Drive resumable uploads (files-drive-b1b*)

`files-drive-b1b.json` (fresh repository) and `files-drive-b1b-pramana.json` (the corpus above with sizes × 0.001 but
the 5 GiB file: 1.6M files, the full-size index): `scripts/bench-files-resumable-upload.ts` (task #1435, B1b: tus 1.0
uploads into data, each part chunked into the repository as it arrives), over HTTP against a gateway in its own process
(`scripts/bench-files-resumable-server.ts`), bytes generated as sent.
[Results](files-drive-b1b.json): 10 KB 222 ms in one request, 426 ms resumable (so small files keep one request);
2 GiB 23.0 s (88.9 MiB/s) and 10 GiB 109.8 s (93.3 MiB/s) end to end, server memory +0.3 GB whatever the size, no
temporary disk; a connection cut at 50 % kept every byte that arrived and resumed; the alternative (parts staged as
objects, chunked at completion) took 14.1 s more after the last byte of 2 GiB and stored each byte twice.
[At pramana size](files-drive-b1b-pramana.json): 10 KB 217 / 422 ms, 2 GiB 24.0 s (85.5 MiB/s). With anchor snapshots per part (lead's review): 10 KB 218 / 429 ms, 2 GiB 22.0 s (93.1 MiB/s), a 1 MiB part 245 ms against 255 ms on the commit before anchors ([before](files-drive-b1b-before-anchors.json)); the 10 GiB, staged and pramana runs predate anchors. Wiki
`features/project-files` § Resumable uploads.

## Files listing (files-listing-*)

`benchmarks/files-listing.ts` (task #1344, Files' Modified column): how long `GET …/files` takes to list a Git
folder of 5,001 entries with 20,000 commits and a data folder of 50,000 entries, on the base branch
(`files-listing-before-2026-12-09.json`, `--src` a worktree of `cef9246e`) and with Git dates
(`files-listing-after-2026-12-09.json`). Git: first listing 34 → 339 ms (it waits ≤0.3 s for the dating walk, the rest
arrives in the background: all dates after 5.3 s), warm 28 → 35 ms; data unchanged (1.9–2.0 s cold, 22–24 ms warm).
Wiki `features/project-files` § Columns, sort and views.

## Storage usage totals (repository-usage-*)

`benchmarks/repository-usage.ts` (task #1405, the Files storage meter): 2,000,000 `resource_repository_files` rows
(one organization holding 1.6M in 40 resources, 400k across 200 others) on PostgreSQL 16 and SQLite
(`repository-usage-2026-12-12.json`). The quota read every upload makes: a scan of the organization's rows 135.8 →
2.6 ms on PostgreSQL (263.3 → 0.45 ms SQLite) from the running totals; the meter's request 5.0 ms; the one-time
migration up 1.9 s (1.2 s); a recorded file 0.53 → 1.06 ms (0.13 → 0.23 ms); the daily drift check 0.7 s (1.2 s).
Wiki `features/managed-storage` § Usage totals.

`benchmarks/quota-refusal.ts` (task #1414, a stale total never refuses a write), same 2,000,000 rows, the refused
organization holding 1.6M (`quota-refusal-2026-12-12.json`). PostgreSQL 16 (SQLite in brackets): the quota read when
the totals say it fits is unchanged, 1.85 ms (0.35 ms) beside 1.93 ms for the bare read, a whole reservation 4.25 ms;
an upload that fits though its 40 totals were inflated far over the quota 1.10 s (1.34 s: a recount, then each drifted
total recounted under its lock); a true refusal 571 ms (1.02 s: one recount, nothing drifted); a refusal within 5 s of
a recount 10.9 ms (0.8 ms); 20 refusals at once 684 ms (1.0 s) with one recount. Wiki `features/managed-storage` § Usage totals.

## Recent at 1M activity rows (files-recent-*)

`benchmarks/files-recent.ts` (task #1409, Files' Recent and file activity log): 1,000,000 `file_activity` rows over 50
projects by 400 people and tasks (one 5,000-file upload among them) and the opened files of 200 people, on PostgreSQL 16 and SQLite
(`files-recent-1m-2026-12-12.json`, medians of 7 runs with every query's plan). Recent's Files-root 5 rows 6.2 ms on
PostgreSQL (1.9 ms SQLite), a 20-row page 21–23 ms (5.5–30 ms), flat against 20k rows; opening a file 1.4 ms (0.19 ms);
a file's history 0.34 ms (0.10 ms); a 1,000-row version written 51 ms (52 ms). Wiki `features/project-files` § Recent,
bookmarks and the activity log.

## File shares at 1M grants (file-shares-*)

`benchmarks/file-shares.ts` (task #1437, Files C3: sharing with people): 1,000,000 `file_grants` over 2,000 projects,
200 organizations and 100,000 people, one person holding 5,000 shares, on PostgreSQL 16.16 and SQLite
(`file-shares-1m-2026-12-13.json`, medians of 201 runs with every query's plan). A member's Files request is unchanged,
0.75 ms on PostgreSQL (0.19 ms SQLite: no share lookup); someone holding only shares 2.5 ms (0.65 ms), of which the
grants read 0.28 ms (0.10 ms); a stranger refused 1.6 ms (0.34 ms); a Shared with me page 0.57–0.62 ms (0.22 ms), every
read an index scan; a rename through Files in a project with ≈500 live grants 53 ms (77 ms). Wiki `features/project-files` § Sharing.

## Sharing review: a share's creator checked, Latest links following their file (file-share-creators-*, file-link-follow-*)

`benchmarks/file-share-creators.ts` (task #1556, the CEO's review of #1368, item 4a): what judging a share by its creator's
access now adds to every serve, with 40,000 grants of 20,000 people over 2,000 organizations, on PostgreSQL and SQLite
([file-share-creators-2026-12-17.json](file-share-creators-2026-12-17.json), medians of 500 runs): the creator's read 0.72 ms
on PostgreSQL (0.19 ms SQLite); a public link served 1.29 → 1.90 ms (0.21 → 0.43 ms); a share-holder's share roots 1.13 →
1.89 ms (0.19 → 0.39 ms). `benchmarks/file-link-follow.ts` (item 4b): `followLink` per serve over 3,010,000 `file_activity`
rows (1.6 M of them one project's data, as pramana's; 5,000 renames, 5,000 deletes)
([file-link-follow-2026-12-17.json](file-link-follow-2026-12-17.json)): nothing new since the link's cursor 1.04 ms p50 /
1.37 ms p95 on PostgreSQL (0.20 / 0.34 ms SQLite), the first serve after an edit, a rename or a delete 1.6 / 2.3 ms
(0.27 / 0.43 ms), each lookup an index scan (`idx_file_activity_file`, the partial `idx_file_activity_from`); the backfill of
old moves' hashes 8.3 s on PostgreSQL (6.4 s SQLite). Wiki `features/project-files` § Sharing.

## Upload links: rate limits and resumable uploads (link-uploads-*)

`benchmarks/link-uploads.ts` (task #1447, Files C3b: upload-only links take resumable uploads): `file_link_uploads` holding
1,000,000 rows (a day of anonymous uploads) over 50,000 links and 200,000 addresses, one link at its 10,000 files a day and one
address at its 1,000 an hour, on PostgreSQL 16.16 and SQLite, then uploads through a link over HTTP beside signed-in ones
([link-uploads-2026-12-14.json](link-uploads-2026-12-14.json), medians of 201 runs with every query's plan; 8 vCPU E2B).
Letting a file in (the link's and the address's usage) 0.84 ms on PostgreSQL (0.15 ms SQLite), 2.5 ms (1.0 ms) for the link
and address at their limits; when a refused one may try again 9.0 ms (6.7 ms) for the hot link's whole window; recording a file
0.69 ms (0.14 ms); every read an index range scan, none on the table. Over HTTP: 10 KB through a link 218 ms in one request,
429 ms as tus (create + the part that saves it) against 434 ms signed in (create + part + change); HEAD through a link 1.2 ms
(the link read anew) against 1.7 ms signed in; 1 GiB in 64 MiB parts 18.7 s through a link, 17.8 s signed in (client and
gateway in one process here, so both below B1b's ~90 MiB/s). Counting bytes that arrived rather than declared (task #1454,
C3c), with 50,000 open resumable uploads beside them, 1,000 the hot link's
([link-uploads-received-2026-12-14.json](link-uploads-received-2026-12-14.json), the store part alone): letting a file in 1.4 ms
on PostgreSQL (0.20 ms SQLite), 9.2 ms (3.1 ms) for the link and address at their limits; a refusal's Retry-After for the hot
link 30 ms (17 ms); the link's open uploads read by `principal`, each joined by id (PostgreSQL scans the 50,000 for that
refusal-only read, as cheaper at that size). Wiki `features/project-files` § Sharing.

## Versions and Trash (files-versions-trash-*)

`benchmarks/files-versions-trash.ts` (task #1436, Files' Versions and Trash): among 1,000,000 other `file_activity` rows,
a file with 1,000 versions (300 expired) and a project with 100,000 deletions, on PostgreSQL 16 and SQLite, then a
deleted folder of 10,000 files restored through the real API ([files-versions-trash-2026-12-13.json](files-versions-trash-2026-12-13.json),
medians of 7 with every plan; the tree merged with B1b). PostgreSQL: Versions' first page 3.6 ms (every page of the file
40 ms); Trash's first page 1.9 ms, 100 pages deep 1.4 ms, after 10,000 deleted forever 22 ms; Delete forever of 1,000 items 24 ms;
Empty trash 1.6 ms; restoring the 10,000-file folder 0.24 s (data) and 1.5 s (Git). Wiki `features/project-files` § Versions and Trash, `planned/files-drive` § C1 measured.

## Versions: a file's original (files-versions-original-*)

`benchmarks/files-versions-original.ts` (task #1555): a folder of 20,001 files saved in one publication (logged folded
into the folder), one file then edited in Files; through the real API (restic repository on local disk), Versions of the
edited file (its original read from the version its edit replaced) and of 200 untouched files (no row: read from the
current version). Cold drops every cached tree before each call (40 calls); warm keeps them (200 calls).
[files-versions-original-2026-12-17.json](files-versions-original-2026-12-17.json) (E2B, 8 vCPU): the extra tree read,
edited file, p50 / p95 ms: **cold 110 / 130 (SQLite), 114 / 157 (PostgreSQL 15); warm 0.84 / 1.1 (SQLite), 3.3 / 4.7
(PostgreSQL)**; the whole Versions call warm 3.4 / 7.3 and 9.9 / 12.8. Cold is decoding the 20,001-entry folder's tree;
on R2 add one store round trip per tree not cached. Wiki `features/project-files` § Versions and Trash.

## Search in Files (files-search-*)

`benchmarks/files-search.ts` (task #1445, C5: Files search): the name index of a pramana-shaped project (1,600,004
files in 42,270 folders, the shape of `scripts/files-drive-corpus.ts`) beside 50 other projects with 1,000,000 more, on
PostgreSQL 16 and SQLite (`files-search-2026-12-14.json`, 21 runs a query, 30 results, every candidate query's plan).
[Results](files-search-2026-12-14.json): one project's queries p95 14–83 ms on PostgreSQL (17–40 ms SQLite) but a
substring 1.2M names hold, 204 ms (381 ms); an organization of 51 projects p95 87–235 ms (407–461 ms SQLite, one shared trigram read);
index 760 B a file (650 B); a one-file version +1.8 ms (+0.4 ms), a 1,000-file version +0.32 ms a file (+0.18 ms).
`benchmarks/files-search-backfill.ts` walks the real restic corpus (`files-search-backfill-2026-12-14.json`):
[1.6M files in 265 s](files-search-backfill-2026-12-14.json), 6,026 files/s unthrottled (SQLite 333 s, 4,812/s),
resumed half way by a new indexer from its cursor, then 8,000 changed files caught up from the tree diff in 9.8 s
(7.7 s). Wiki `features/project-files` § Search.

## Extraction feed: room check and held feeds (files-feed-room-*)

`benchmarks/files-feed-room.ts` (task #1600): the queue as tavya.io had it on 2026-12-19 (four organizations, 42,896 queued
backfill jobs, OCR 326–18,718 each; 75 project feeds in three of them), on PostgreSQL 15 and SQLite, E2B 8 vCPU.
[PostgreSQL](files-feed-room-pg-2026-12-19.json) · [SQLite](files-feed-room-sqlite-2026-12-19.json):

| the room check, organization with ocr 18,718 / pdf 3,389 / office 1,485 / text 34 queued (p50 / p95, 2,000 runs) | PostgreSQL | SQLite |
|---|---|---|
| before: one `COUNT(*) … GROUP BY deriver` over every queued backfill job | 7.549 / 8.729 ms | 1.931 / 2.029 ms |
| after: `backfillRoom`, each extractor counted up to 1,000 | 1.149 / 1.393 ms | 0.304 / 0.346 ms |
| after, OCR held (not counted) | 0.867 / 1.137 ms | 0.225 / 0.263 ms |

- **Held feeds, a minute, steady state** (the indexer run every 2 s, the old retry's pace: an upper bound): 0 feed writes,
  3 room counts (one per organization per 60 s), 60 pages of `file_text_feeds` read (≤ 50 rows each), and no project
  reads but in the tenth minute: 75, as each held feed reads its project's organization again after 10 minutes. Before:
  ~600 feed writes and ~600 GROUP BY counts (20 held feeds rewritten and recounted every 2 s).
- After the first minute every feed was held by OCR alone or, in the organization whose PDF and Office queues were over
  1,000 too, by those three; plain text went on in all 75.

## Search inside PDFs, Office files and scans (files-search-extract-*)

`benchmarks/files-search-extract.ts` (task #1450, C5b: text extractors on the derivation queue): files already in a real
restic data resource (imported: nothing queued at write time, what a deploy finds), *Search inside files* turned on, the
indexer's feed queueing them at backfill priority from the name index, the worker (2 at a time) reading them through the
converter host with the real tools (pdftotext, the host's OOXML/ODF reader, LibreOffice for .doc/.xls/.ppt, tesseract with
six languages), then search finding them. Corpus (seeded, generated): **1,000 PDFs** with a text layer (1–20 pages, real
prose: passages of two Project Gutenberg novels; 16.7 MB), **200 Office files** made by LibreOffice (Word 48 %, OpenDocument
text 12 %, Excel/ODS 20 %, PowerPoint/ODP 15 %, binary .doc/.xls/.ppt 5 %; 5.1 MB), **200 scans** (PDFs of 1–3 grayscale
JPEG pages at 200 dpi, 422 pages, ~500 words each, no text layer; 154 MB). E2B, 8 vCPU, 8 GB; converters on this host (the
deriver image's tools; its CPU counted from the host's process tree).
[PostgreSQL 16](files-search-extract-pg-2026-12-14.json) · [SQLite](files-search-extract-sqlite-2026-12-14.json):

| | converter CPU a file | app CPU a file | files/s (2 slots) | index a file PG / SQLite | text kept a file |
|---|---|---|---|---|---|
| PDF (text layer; OCR finds nothing to do) | 0.035 s | 0.024 s | 24.5 (PG) / 35.9 | 34.2 / 22.7 KB | 13.9 K chars |
| Office | 0.18 s (p50 job 0.13 s, p95 1.2–1.3 s: the binary ones through LibreOffice) | 0.015 s | 9.8 / 10.7 | 20.7 / 16.3 KB | 9.2 K chars |
| Scan (OCR) | **11.0 s = 5.2 s a page** | 0.12 s | 0.18 | 18.4 / 10.3 KB | 6.0 K chars |

- **Index ≈ 2.5 bytes a character found on PostgreSQL** (the text, its `tsvector` and the GIN index), ≈1.6 on SQLite (FTS5);
  in the application database, tavya's cost. All 1,400 read, none failed.
- **Time to searchable after an upload through Files** (upload's answer included, the queue idle): a 1-page PDF 0.69 s
  (PG) / 0.52 s, a DOCX 0.61 / 0.48 s, a 1-page scan 5.6 / 5.3 s (OCR). **A PDF uploaded while OCR holds both slots**
  (20 scans just uploaded, 2 running): 5.7 / 5.6 s — it waits for one OCR job to end, then goes first (OCR runs behind
  every other job).
- The whole mix: ≈2,280 converter CPU-s, of which 97 % OCR; ≈19 min on the deriver's 2 CPUs. Wiki `features/project-files`
  § Search, `planned/files-drive` C5b.

## Files: a folder of 100,000 files (benchmarks/files-big-folder.ts)

A real gateway, a restic data folder of N dated files (photos, videos, documents over a year), opened in the
shipped console in headless Chromium (1280×820): the server's listing (cold, warm, bytes raw and gzip), JSON.parse,
click → first rows, a fast scroll's frames, memory, keys (↓, Page Down, End, Home, Shift+↓, a typed name), ⌘A and a
sort change, in List, Grid and Photos. Wiki `features/project-files` § Big folders (task #1446, C6 of `planned/files-drive`).

- [files-big-folder-before-2026-12-14.json](files-big-folder-before-2026-12-14.json) — every row drawn (the base); 100k crashed the page (out of memory), its log: [files-big-folder-before-2026-12-14-8gb.txt](files-big-folder-before-2026-12-14-8gb.txt).
- [files-big-folder-after-2026-12-14.json](files-big-folder-after-2026-12-14.json) — only the rows near the screen drawn.

## Thumbnails and previews (derive-thumbnails-*)

`benchmarks/derive-thumbnails.ts` (task #1444, Files C4): files written through Files into a real restic data resource,
derived by the worker through the real `deriver` container (deploy/Deriver.Dockerfile: 2 CPUs, 2 GB, no network) over its
Unix socket (sockets only: inputs read through the app's per-job range socket, outputs streamed back framed), PostgreSQL 16, on an 8-CPU E2B host ([derive-thumbnails-2026-12-14.json](derive-thumbnails-2026-12-14.json)).
- **Photos** (200 × 12 MP JPEG, 5.5 MB each): 200 queued at write; drained in 31.7 s at concurrency 2 (6.3 photos/s, 2.6 min
  per 1,000); a job p50 306 ms / p95 346 ms; **per 1,000 photos 256 CPU-s in the deriver and 170 CPU-s in the app** (reading
  the source from restic, handing it over, storing the result). 0 failed.
- **Heavy kinds** (wall time, one job): 12 MP JPEG 0.3 s, 4K HEIC 1.5 s (thumbnail + 4K JPEG preview), 50-page PDF 0.3 s
  (page 1 only), 20 MB DOCX 4.1 s and 20 MB PPTX 4.1 s (LibreOffice → PDF preview → thumbnail), **2 GB video 1.3 s reading
  28 MB of its 1,943 MB** (ffmpeg seeks by byte ranges).
- **Bytes**: the synthetic photos above thumbnail to 2.3 KB (smooth gradients); real camera photos
  ([derive-thumbnails-real-photos-2026-12-14.json](derive-thumbnails-real-photos-2026-12-14.json), six Wikimedia Commons
  pictures through the same `vipsthumbnail` step) to **≈40 KB, ≈15 MB per GB of 2–5 MB photos** (8.4 MB/GB with a 14 MB panorama).
- **A 100,000-photo folder nobody derived, opened in Photos** (every one of the 100,000 tiles asks for its thumbnail, 16 at
  a time, no worker running): the listing with thumbnail states 325 ms (280 ms without); tile answers p50 125 ms / p95 183 ms
  under 16 concurrent; **the queue stops at 2,000 backfill rows** (`BACKFILL_QUEUED_MAX`, per organization): 2,000 tiles
  answered "pending", 98,000 "none" (their icon; asked again on a later look once the queue drained).
- **Listing lookups** ([real-photos file](derive-thumbnails-real-photos-2026-12-14.json), `listingLookups`; 100k `derived_files` rows, after ANALYZE): states for 5,000 entries 50 ms
  on PostgreSQL 16 (37 ms SQLite), 20,000 242 ms, 100,000 1.06 s — why a listing looks up at most 5,000
  (`LISTING_LOOKUP_MAX`). Wiki `features/project-files` § Thumbnails and previews, `planned/files-drive` § C4 measured.

## Derive queue off the gateway's thread (derive-worker-event-loop-*)

`benchmarks/derive-worker-event-loop.ts` (task #1670, follow-up of #1666): the real app (`src/main.ts`, PostgreSQL 15,
Temporal dev server) on an 8-CPU, 8 GB E2B host, twice: `combined` (one process: the queue on the gateway's thread, where it
ran before #1670) and `process` (the queue in the activity-worker child, as tavya.io runs). Two restic data resources, each
1,000 text files of 16 KB and 100,000 small files no deriver wants (a large index), written through Files' API; then the same
2,001 text jobs queued again at once. The restic pool's budget and ceiling are 0.1 MB, below one index, so most opens reload
one (522 forced evictions per run: the eviction pattern of 2026-12-20). Each process's own event-loop delay is sampled every
second (`monitorEventLoopDelay`, 1 ms resolution; medians and worst of the per-second p99s), and a client asks the gateway for
`/api/health/live` back to back and for a Files listing every 250 ms ([derive-worker-event-loop-2026-12-21.json](derive-worker-event-loop-2026-12-21.json)).

| | combined idle | combined busy | process idle | process busy |
| --- | --- | --- | --- | --- |
| Gateway event-loop delay p99, median second (worst second) | 1.79 ms (1.93) | **6.75 ms (8.59)** | 1.84 ms (2.00) | **1.87 ms (2.20)** |
| Gateway event-loop delay, max | 9.4 ms | 14.7 ms | 7.2 ms | 19.2 ms |
| Worker child event-loop delay p99, median second | — | — | 1.40 ms | 7.31 ms |
| `/api/health/live` p50 / p99 | 0.29 / 1.71 ms | 0.55 / 6.57 ms | 0.36 / 1.99 ms | 0.38 / 1.97 ms |
| Files listing p50 / p99 | 17 / 28 ms | **85 / 127 ms** | 19 / 36 ms | **19 / 28 ms** |

- The busy derivation leaves the gateway's delay unchanged in process mode; the same load lands in the child, at the same
  throughput (2,001 jobs in 54.7 s combined, 56.2 s process: 36.6 and 35.6 jobs/s).
- The one 19 ms max in process mode is a single second; no second in any run had a delay over 100 ms. These indexes hold
  ~100,000 blobs each; tavya.io's largest (231 MB of compressed index files on 2026-12-20) is far larger, so in combined mode
  each reload costs the gateway more there, while in process mode it costs the gateway nothing. Not measured at that scale.
  Wiki `ops/deriver` § Where the queue runs.

## Files: agents reading without a computer (benchmarks/files-ask-read.ts)

Task #1451 (D1 of planned/files-drive: Ask about this… / Start a task with it…), [files-ask-read-2026-12-14.json](files-ask-read-2026-12-14.json):
`GET …/files/read` (the `read_project_files` tool) through a real gateway over real restic data — a folder of 100,000 files,
a folder of 10,000 files in 100 sub-folders and a file of 1 GiB of random bytes. 8 vCPU / 8 GB E2B, local-disk store; cold =
the first read in the process, warm = median of 5.
- **A page of the 100,000-file folder** (200 entries): 1.0 s cold (the folder's tree read once), **106 ms warm, 14.9 KB** —
  the whole listing the console reads is 227 ms and 7.5 MB; the last page 107 ms.
- **Recursive**: the 10,000-file folder's first page 13 ms warm (124 ms cold); the 100,000-file folder refused (413, past
  20,000) in 95 ms warm.
- **256 KiB at the end of the 1 GiB file: 23 ms** (native range read, only the blobs covering it); from its start 15 ms warm.
- **Extracted text**: a 64k-character page of a 512k-character text, 4 ms.
- **A task made with 50 references** (each checked for its caller, filled in): 76 ms warm vs 13 ms without.
Not at pramana's full size (1.6M files / 200 GB): a read's cost is the folder it lists (a stat, as Files' own listing) or the
range it reads, not the resource's size; A1/C6 measured those at full size.
## File automations: file.added (file-events-*)

`benchmarks/file-events.ts` (task #1452, Files D2 automations): what a version that adds files pays on its hot path for its
`file.added` outbox row, the drain that turns versions into events, and the dispatcher after it; PostgreSQL 16.16 and SQLite,
among 200,000 other activity rows, 8-CPU E2B ([file-events-2026-12-14.json](file-events-2026-12-14.json)).
- **Hot path** (the outbox INSERT inside the version's transaction, median of 7): 2,100-file version **0.32 ms** on PostgreSQL
  16 (0.37 % of its 87 ms `insertFileActivity`; SQLite 0.05 ms); a 100,000-file write (folded to 1,000 folder rows) **0.31 ms**;
  a version of changes only: no statement.
- **The 2,100-file commit through the API** (`benchmarks/file-events-commit.ts`, tests/project-file-changes' case on PostgreSQL
  16, the same script on the base branch and on this one, alternating, 6 runs each;
  [file-events-commit-2026-12-14.json](file-events-commit-2026-12-14.json)): median 1.04 s before, 1.05 s with — within the
  runs' spread (0.95–1.25 s).
- **Drain** (off the hot path, PostgreSQL 16): 100,000 files nobody watches 1.5 ms; a trigger on another folder 14 ms; a trigger
  on everything 56 ms (1,000 folder events); 2,100 files all watched 134 ms (2,100 events); none matching 21 ms; the worst case,
  20,000 files logged one by one, all watched, 1.08 s.
- **Dispatcher** (existing, per event): 2,100 events offered to one series 5.1 s on PostgreSQL 16 (0.57 s SQLite), 60 runs
  started (60 an hour), each 15-s sweep while the rest wait 0.31 s. Wiki `features/project-files` § Automations.

## Imports from Google Drive and Dropbox (files-imports-*)

`tests/files-imports-scale.test.ts` (task #1453, Files D3) against a fake Google Drive on loopback, into a real restic
repository on local disk (8 vCPU / 8 GB E2B). Run with `KARMAX_IMPORT_BENCH_OUT=<dir>` to record, and
`KARMAX_IMPORT_BIG_BYTES=5368709120` for the 5 GiB file (the suite streams 96 MiB).

- **10,000 small files in 100 folders** ([files-imports-tree-2026-12-14.json](files-imports-tree-2026-12-14.json)): 41.8 s
  with the provider's rate limit lifted (239 files/s: the engine), **51 versions**; a re-run skips all 10,000 in 2.7 s
  without one download. 10,103 provider requests, so at Drive's cap in production (10 requests/s per account) **≈ 17 min**:
  a tree of small files is bound by the cap, not by tavya.
- **One 5 GiB file** ([files-imports-big-file-2026-12-14.json](files-imports-big-file-2026-12-14.json)): 59.5 s (86 MiB/s),
  10 Range requests of 512 MiB streamed into a resumable upload; **the process's memory peaked 306 MiB above its start**
  (96 MiB: 313 MiB, 700 MiB: 327 MiB — flat in the file's size). Read back whole, SHA-256 equal.

## Desktop sync engine (files-sync-engine-*)

`benchmarks/files-sync-engine.ts` (task #1460, F3 — wiki `features/project-files` § Desktop sync (macOS)): the Rust
sync engine through its CLI (`desktop/sync`, what the File Provider extension calls) against a real gateway with real
restic data on local disk (8 vCPU / 8 GB E2B). `npx tsx benchmarks/files-sync-engine.ts --files 100000 --rows 10000 --big-gib 5 --out …`.

- **A folder of 100,000 files** ([files-sync-engine-2026-12-17.json](files-sync-engine-2026-12-17.json)): every page
  (50 × 2,000) in **4.1 s** with a new engine, 2.8 s again (ids kept); the slowest page 160 ms. The server answers a page
  in 20–28 ms once the folder's tree is cached (1.1 s for the first). The CLI holds all 100,000 items it prints (114 MB);
  the extension hands each page to macOS and keeps none.
- **Before the server read only the page** ([files-sync-engine-2026-12-14.json](files-sync-engine-2026-12-14.json)): 38 s,
  pages of 130 ms rising to 2.5–19 s, because every page built, sorted and tagged the whole folder (fixed: the tree is
  sorted once per version and a page is a binary search, `treePage` in src/world/project-files.ts).
- **10,000 log rows** (one version adding 10,000 files to a folder Finder listed): applied in **0.77 s**, no folder
  listed again, 9 MB peak; a pull with nothing new 5 ms.
- **A 5 GiB file**: the first 1 MiB in **41 ms** (28 ms again), the last 1 MiB in 43 ms, 64 MiB from its middle in
  0.81 s (79 MiB/s, so the whole file would take ≈ 65 s); the engine's memory 6 MB. Uploading it (resumable) took
  129 s (40 MiB/s).

## tavya in File Explorer (files-explorer-windows-*)

`tavya-files.exe bench` (task #1550, F4 — wiki `features/project-files` § Desktop sync (Windows)): the Cloud Files layer
over the sync engine on GitHub Actions' Windows runner (4 vCPU, Windows 10.0.26100), against the engine's **in-memory**
tavya, so it measures what Windows and the layer add (the server's share is the section above). Files are used from
another process, as Explorer and apps use them. desktop.yml runs it on request (`benchmark`, or `[bench]` in a pull
request's title), once as is and once with Defender's real-time scanning off.
[files-explorer-windows-2026-12-17.json](files-explorer-windows-2026-12-17.json):

| | real-time scan on | off |
|---|---|---|
| **A folder of 100,000 files**, first open | **89 s** (engine 8.4 s, Windows making placeholders 80 s, the layer's index 0.7 s) | 82 s |
| the same folder again | 86 ms | 81 ms |
| **10,000 log rows** (new files in a folder open here), signal → placeholders | **5.9 s** | 4.8 s |
| **A 5 GiB file**: first 1 MiB / last 1 MiB | **50 ms** / 77 ms | 106 ms / 3 ms |
| 64 MiB from its middle | 1.76 s (36 MiB/s) | 1.42 s (45 MiB/s) |
| on disk afterwards / provider's peak memory | 73 MiB / 172 MiB | 77 MiB / 176 MiB |

- A big folder's first listing is Windows' own cost: creating 100,000 placeholder files took 54–80 s on different
  runners (~0.5–0.8 ms each), with or without real-time scanning; listing it again is instant. Handing Windows each page
  as it was read (to overlap the engine's 8 s) hung the listing and was reverted: Windows wants the real total.
- Reads: Windows asks for the next pages while the first are still arriving; each fetching 8 MiB ahead fetched the same
  bytes several times (14 MiB/s, run 50048977389). Read-ahead now stops where a download of that file in flight begins.

## WebDAV over Files (webdav-*)

`scripts/bench-webdav.ts` (task #1458, Files F1): the gateway in its own process (`scripts/bench-files-resumable-server.ts`)
over the pramana-shaped corpus (`bench-files-drive-writer.ts --build-only --bytes 0.001`: 1.6M files, the 100k-file
folder, the 5 GiB file at full size), each WebDAV operation beside the same one through Files' own API; 8 vCPU / 8 GB E2B.
[webdav-2026-12-17.json](webdav-2026-12-17.json):

- **PROPFIND depth 1 of the 100,000-file folder**: first byte **0.10–0.12 s** warm (5.3 s cold: a new server loads the
  1.7M-blob index), all 78 MB of XML in **1.6–1.9 s**, server memory +30–180 MB; Files' JSON listing of the same folder
  0.25–0.30 s (7.6 MB). The first version read it in 20 pages of 5,000 and took ~4 s (Files lists the folder for each);
  now the first page, then the rest in one read.
- **After review (bounded pages)** ([webdav-propfind-paged-2026-12-17.json](webdav-propfind-paged-2026-12-17.json)): the rest
  of the folder is read a page of 10,000 at a time (a read `after` a name is always a page now), so 11 reads of Files:
  first byte unchanged (0.11–0.33 s warm), whole answer **2.7–2.9 s** in steady runs (each page costs about one Files
  listing of the folder, ~0.14 s), server memory +0–340 MB. Some runs stalled for seconds, and Files' own whole listing
  stalled with them (to 2–9 s): not GC (one pause over 300 ms), not the search indexer (throttled): Files' reader at this
  size, reported separately.
- **Locks and dead properties at size** ([webdav-store-2026-12-17.json](webdav-store-2026-12-17.json)): 100,000 property
  rows; a 50-file folder's properties moved by index in 39 ms (SQLite) / 68 ms (PostgreSQL 16, `Index Scan using
  idx_dav_properties_tree`), where the read it replaced (every row of the project) took 159 / 105 ms alone and grew with
  the project.
- **1 MiB at the end of the 5 GiB file**: 0.11–0.15 s warm (0.30–0.43 s the first) against 0.10–0.14 s through files/raw.
- **PUT 2 GiB** (one request): 28.0 s (73 MiB/s), server memory **+252 MB**, no temporary disk; Files' resumable upload of
  the same bytes 26.1 s (78.5 MiB/s). [4 GiB on a fresh repository](webdav-put4g-2026-12-17.json): 50.3 s (81 MiB/s),
  **+303 MB** — flat in the file's size. (A first version piped the PUT through `fetch` and grew 2.4 GB: no backpressure.)
- **PUT 10 KB**: median **243 ms** (p90 246) against 217 ms for Files' upload + change: WebDAV's own checks (the file,
  its folder) add ~26 ms.

Interoperability: [webdav-interop-2026-12-14.json](webdav-interop-2026-12-14.json) (litmus 0.13 all groups in data and
Git; rclone v1.69.1 copy, sync, check, lsjson, mount). Wiki `features/project-files` § WebDAV.

## Camera backup in the phone apps (camera-backup-*)

[camera-backup-2026-12-14.json](camera-backup-2026-12-14.json), from `tsx benchmarks/camera-backup.ts --photos 1000` (wiki `features/project-files` § Camera backup): the apps' own engines — Android's Java (`mobile/android/app/src/main/java/io/tavya/app/backup`) and iOS's Swift (`mobile/ios/CameraBackupCore`) — as command-line programs against a tavya in the same process (SQLite, a real restic repository, loopback: the "fast link"), on an 8-vCPU / 8 GB E2B sandbox. 1,000 photos of 2–3 MiB (2.4 GiB of random bytes, as HEIC/JPEG are: incompressible), three resumable uploads at a time, written in batches of 20.

| | Android engine (Java) | iOS engine (Swift) |
|---|---|---|
| 1,000 photos | 93.9 s: **10.7 photos/s, 26.6 MiB/s** | 99.2 s: **10.1 photos/s, 25.4 MiB/s** |
| Client memory, peak | 77 MiB Java heap in use (-Xmx256m) | 53 MiB resident |
| Server resident memory | +163 MiB while it ran | +64 MiB |
| The same 1,000 again, nothing changed | 158 ms, no request | 27 ms, no request |
| 200 MiB video killed at 100 MiB, then resumed | resumed sending 100 MiB: **0 bytes again** | 100 MiB: **0 bytes again** |

What bounds it: each photo is one tus creation and one part (each part waits ~0.2 s on restic's shared lock and ends with an anchor snapshot: wiki `features/project-files` § Resumable uploads), so small photos are bound by the server's per-part cost, not the link. tests/camera-backup.test.ts's harder kill (the process halted mid-stream by the JVM, the dead connection's last bytes landing after the restart asked for the offset) re-sent one 8 MiB part, the bound.

## Files round trip on a hosted copy (scripts/files-roundtrip)

`files-roundtrip-<date>.md`: a world's 20,000-file save, Files' native restic writer on top of it (a 2.5 GiB
resumable upload, edits, deletes, Versions, Trash, writers beside a world save), prune, `restic check --read-data`
(0.19.1) after each, and a new task restoring every byte; on a throwaway server with each commit's own stack, branch
against master. Each run's logs are in `files-roundtrip-<date>/<mode>-<sha12>/`. Wiki `planned/files-drive` § Staging round trip.

- [files-roundtrip-2026-12-17.md](files-roundtrip-2026-12-17.md) — every step passed at 985c2eb0d; three `restic check --read-data` exit 0; 22,969 files restored byte-identical (task #1555).

## Git mirror cache below a repository's size (git-mirror-cache-*)

`benchmarks/git-mirror-cache.ts` (task #1607): two local origins of 150 MiB, a cache cap of 100 MiB (below either, as
tavya.io's 2 GiB cap was below its two 2.1 GB mirrors on 2026-12-19), 20 alternating reads pinned to a commit while one
branch moves; E2B 8 vCPU, `file://` origins (no network). [git-mirror-cache-2026-12-19.json](git-mirror-cache-2026-12-19.json),
before = master `f75fe2104`, after = this change. Wiki `ops/deriver` § Git mirrors.

| | read p50 | p95 | reads that cloned | `ls-remote` |
|---|---|---|---|---|
| before | 17.4 s | 17.8 s | 20 / 20 | 20 |
| after | 17 ms | 17.4 s (each repository's first clone) | 2 / 20 | 2 |

## Autonomy decide() latency (autonomy-decide-*)

`benchmarks/autonomy-decide.ts` (task #1609): one person with 200 exceptions, 20,000 warm calls (tables cached) and 5,000
cold ones (cache cleared before each call, so every call reads the table and the task chain from the store); E2B 8 vCPU,
Node 22. Targets p50 < 50 µs, p95 < 2 ms. Wiki `features/autonomy`.

| | warm p50 | warm p95 | cold p50 | cold p95 |
|---|---|---|---|---|
| [PostgreSQL](autonomy-decide-postgres.json) | 17 µs | 30 µs | 1.0 ms | 1.9 ms |
| [SQLite in memory](autonomy-decide-sqlite.json) | 21 µs | 34 µs | 333 µs | 498 µs |

Phase 4 (task #1668, same E2B 8 vCPU machine, two rounds each; base = the phase-3 branch `a4082ff5c` run with this
harness minus its organization surfaces, 2026-12-21; phase 4 after its review round, 2026-12-22). The JSON files above
are phase 4's round 2. p50 / p95 in µs:

| | base PG | phase 4 PG | base SQLite | phase 4 SQLite |
|---|---|---|---|---|
| person only, `quietWarm` | 71.2/123 · 70.2/119 | 71.8/122 · 73.4/129 | 52.2/83 · 48.3/78 | 51.3/82 · 51.2/83 |
| vault use (own item), warm | 8.0/11 · 8.0/18 | 8.2/20 · 8.9/15 | 7.7/10 · 7.4/10 | 7.7/10 · 8.8/14 |
| lending (permission), warm | 22.1/38 · 21.9/33 | 22.8/43 · 23.1/46 | 21.9/43 · 21.4/32 | 24.6/52 · 22.5/33 |
| org card spend, warm / cold | – | 30.4/61 · 29.8/48 / 2,543/4,291 · 2,434/3,807 | – | 29.7/60 · 29.8/53 / 1,347/3,769 · 1,349/4,196 |
| org vault use, warm / cold | – | 9.5/13 · 10.4/19 / 2,269/3,656 · 2,128/3,199 | – | 9.9/16 · 9.5/18 / 1,077/2,118 · 1,019/1,797 |
| project app act, warm / cold | – | 34.5/54 · 35.4/62 / 2,473/4,006 · 2,536/4,030 | – | 34.7/66 · 36.5/70 / 1,372/3,726 · 1,322/4,162 |

The person-only path is unchanged within noise: run to run, `quietWarm` moves ±5 µs on this machine. Phase 4 before
and after its review round, run alternately three times, gave PG 73.6 · 78.9 · 70.2 against 72.9 · 80.3 · 72.2 and
SQLite 47.9 · 54.8 · 49.7 against 53.0 · 48.8 · 52.5. An organization surface cold reads the organization's and the
project's tables and the judges besides the person's (about +0.5–1 ms on PostgreSQL over a personal surface's cold call).

## Native writer memory (restic-native-write-memory-*)

`benchmarks/restic-native-write-memory.ts`: N large native writes at once, each into its own restic repository, through
a store that uploads like R2 did on the round trip (~13 MiB/s per connection, ~60 MiB/s for the host's link), sampling
the process's RSS and Node's ArrayBuffer bytes every 25 ms; once with the process-wide write budget
(`KARMAX_RESTIC_NATIVE_WRITE_MB`, default 256) and once with it out of the way (`=1000000`). Wiki `planned/files-drive`
§ Native writer memory. In `restic-native-write-memory-2026-12-17/` (task #1555; E2B, 8 vCPU, Node 22):

- [10x256mib-budget.json](restic-native-write-memory-2026-12-17/10x256mib-budget.json) — 10 × 256 MiB with the budget: peak RSS 945 MiB, ArrayBuffers 363 MiB, budget peak 256 MiB, 56 MiB/s.
- [10x256mib-no-budget.json](restic-native-write-memory-2026-12-17/10x256mib-no-budget.json) — the same without it: peak RSS 2,163 MiB, ArrayBuffers 894 MiB, 1,374 MiB counted, 56 MiB/s.
- [20x128mib-budget.json](restic-native-write-memory-2026-12-17/20x128mib-budget.json) — 20 × 128 MiB with the budget: peak RSS 1,231 MiB, ArrayBuffers 400 MiB, 54 MiB/s.
- [20x128mib-no-budget.json](restic-native-write-memory-2026-12-17/20x128mib-no-budget.json) — the same without it: peak RSS 2,393 MiB, ArrayBuffers 1,565 MiB, 54 MiB/s.

## Merging newer data into a copy saved in parts (integrate-parts-*)

`benchmarks/integrate-parts.ts` (task #1706, pramana#231): before Review, newer published data is merged into a world's
copy of a resource saved in parts (`integratePublished` → `mergeParts`). Shape of the incident: 165 parts with its file
distribution, every part saved again since the fork (54 with real changes), and a world holding one 13-file part of its
own; real restic, local worktree worlds, E2B 8 vCPU. File counts scaled by `--scale`; the cost is per part and per file
(each host comparison walks every tree of the part), not per byte. Before: master `d7e88ae2`, which compared every
changed part on the host; after: parts the world does not hold take the newer snapshot without a comparison.

| scale | files | before | after |
|---|---|---|---|
| 0.1 | 169,450 | [164.7 s, 165 host comparisons](integrate-parts-0.1-before-2026-12-22.json) | [1.79 s, 0](integrate-parts-0.1-after-2026-12-22.json) |
| 0.01 | 17,012 | [37.6 s, 165 host comparisons](integrate-parts-0.01-before-2026-12-22.json) | [0.87 s, 0](integrate-parts-0.01-after-2026-12-22.json) |

## Console memory: attaching photos and Screenshot cards (console-memory-*)

`benchmarks/console-memory.sh` runs `benchmarks/console-memory.cjs` (task #1878, "Aw, Snap!" on a phone attaching a camera photo
and on a laptop taking a Screenshot of a selection) for master's console and the working tree's: the shipped console in Chromium
against the fake API, a phone and a laptop profile, real camera photos (12 to 108 MP, HEIC), the tab's renderer and GPU
resident memory sampled every 10 ms. `benchmarks/console-memory-report.mjs` turns its runs and the memory-capped ones (the
same in `docker run --memory`, counting OOM kills) into [console-memory-2026-12-30.md](console-memory-2026-12-30.md)
(chart: [svg](console-memory-2026-12-30.svg), [png](console-memory-2026-12-30.png); runs: [json](console-memory-2026-12-30.json)).

## Console reads under load (console-reads-*)

`benchmarks/console-reads.ts` (task #1895) runs every read an open console makes, on the real hosted gateway and PostgreSQL, one at a time and as a herd of consoles loading at once. `--queries` counts statements per read, and `--profile <read>` shows where CPU goes. Results and before/after: [console-reads-2026-12-31.md](console-reads-2026-12-31.md).
