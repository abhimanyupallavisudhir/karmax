# Files save latency — where the time goes (task #1579, 2026-12-18)

`POST /api/projects/:id/files/changes` of one small text file into a data resource,
before any change. Release 7c8e9026 (master 0015128aa).

## How it was measured
- **Every step timed in the code** (`src/util/phases.ts`): the gateway, Files' change
  planner, the resource service, the restic engine, the native writer and its lock,
  each repository object, **every S3 request** and **every database query**. A save
  answers with a `Server-Timing` header and logs its steps when it takes over 1 s.
- **Locally against an R2-like store**: PostgreSQL 16.16, versitygw (S3) behind
  `scripts/latency-proxy.mjs`, which adds 50 ± 10 ms of round trip and R2's own
  per-request service time as measured from tavya.io's app container (below), drawn
  log-normally per request. 4,088 world checkpoints seeded, as production has.
  `scripts/bench-files-save.ts --profile r2 --rtt 50 --jitter 10 --runs 60 --sizes 200,1500,8000,65536,1048576`
  → `files-save-before-r2.json`. 8 vCPU, 8 GB.
- **On tavya.io, read-only** (task #1580): R2 and PostgreSQL round trips from the app
  container, the quota check's queries with `EXPLAIN ANALYZE`, sizes from write-time
  tables. No project was written to on production for this report.

## Production facts
| | p50 | p95 |
|---|---|---|
| R2 PUT, 1 KB | ~750 ms | ~900 ms |
| R2 DELETE | ~540 ms | ~670 ms |
| R2 GET (whole object) | ~190 ms | ~280 ms |
| R2 ranged GET | ~110 ms | ~160 ms |
| R2 HEAD | ~155 ms | ~217 ms |
| TCP / TLS to R2 | 10 ms / 50 ms | |
| PostgreSQL query | 0.3–0.4 ms | |
| Quota check (`retainedBytesIn`) | ~240 ms a call | 4 calls a save ≈ 1 s |

The quota check is slow on production because two of its queries scan and parse the
JSON manifest of **every** world checkpoint (4,088 rows, ~2 KB each): ~95 + ~138 ms
each time, and a save checks the quota once per object it stores (4×).

**Sizes tavya.io sees** (write-time tables, no scan): the activity log only started
on 18 Dec, so sizes come from the search index's file entries: data files p50 64 KiB,
p90 1.7 MB, p95 3.6 MB (84 % under 1 MiB); Git files p50 23 KB. A person's save holds
one file at p90. So "a small edit" = one file of 0.2–64 KB; the benchmark covers
200 B to 1 MiB.

## Per-step times, an edit of an existing file (n = 40)
Client: **p50 3.64 s, p95 3.98 s** (tavya.io: 2–5 s). Steps nest; "share" is of the
whole request at p50.

| Step | p50 ms | p95 ms | share |
|---|---|---|---|
| **R2 PUTs (4 objects in 3 sequential stages)** | **2,970** | **3,322** | **82 %** |
| — packs (data + tree, in parallel) | 1,662 | 1,829 | 45 % |
| — index file (after the packs) | 792 | 935 | 22 % |
| — snapshot (after the index) | 822 | 908 | 22 % |
| R2 GETs (8 a save) | 1,100 | 1,268 | 30 % |
| — 6 ranged reads of trees this process wrote itself | 714 | 811 | 20 % |
| — 2 reads of the current snapshot | 388 | 505 | 11 % |
| Version check of the file (`expect`): reads trees | 550 | 658 | 15 % |
| Lock (restic's protocol: write, wait 200 ms, re-read) | 336 | 418 | 9 % |
| Database (160 queries) | 308 | 336 | 8 % |
| Tree edit along the path | 244 | 300 | 7 % |
| Revision row + activity log (one transaction) | 6 | 12 | 0.2 % |
| Request handling (access, body, parse, shares, audit) | ~6 | ~12 | 0.2 % |

(R2 GET time sits inside the version check, the base snapshot and the tree edit, so
the rows overlap.) A new file (n = 13): p50 3.70 s, p95 4.29 s, the same steps.

**The biggest share: R2 PUTs, ~82 %.** restic's format writes a save as packs → index
→ snapshot, each stored before the next is written (so a crash never leaves an index
naming a missing pack or a snapshot naming unindexed blobs, which makes `prune`
refuse the repository). At R2's ~750 ms a PUT that is ≈ 2.25 s at p50 and ≈ 2.7 s at
p95 **on its own**. Second: reading back from R2 what the process had just written
(1.1 s + 0.55 s of the version check), which is pure waste.

On production the database share is larger than here: the quota check alone costs
~1 s a save (above), against ~0.1 s locally.

## The first write in a new project (n = 5)
Client: **p50 8.56 s, p95 9.39 s** (tavya.io: 10 s).

| Step | p50 ms | p95 ms |
|---|---|---|
| Create the repository (`restic init` + a second, fast key: two restic processes, scrypt, 5 R2 PUTs) | 5,293 | 5,962 |
| The save itself (as above) | 3,206 | 3,419 |

## Can a small save be under 1 s p95 on tavya.io?
**Not while the answer waits for R2 to store the save.** Three sequential PUT stages
cost ≈ 2.7 s at p95; even all four objects in parallel (which gives up restic's crash
ordering) is one PUT stage whose p95 is the slowest of four, ≈ 1.0–1.1 s, before
anything else.

What can be cut without touching any guarantee (estimates from the steps above):
1. **Keep what a save wrote** (its trees and snapshot) in memory, so the next save and
   the version check stop reading them back from R2: −1.1 to −1.6 s.
2. **One quota check a save**, and a checkpoint total kept at write time instead of
   parsing every checkpoint's manifest: −0.7 to −0.9 s on tavya.io.
3. **The lock without restic's 200 ms wait**: lock records are database rows, so
   "nothing else holds it, then write mine" can be one serialised database step; the
   restic binary's own locks go through the same step. −0.2 to −0.3 s.
4. **Create a new repository natively** (config and key written by tavya, no restic
   process, no scrypt at restic's slow setting): first write −4 to −5 s.

With 1–3 a small edit is ≈ 2.3 s p50 / ≈ 2.8 s p95: R2's three PUTs and little else.

**To get under 1 s** the save has to become durable somewhere faster than R2 first:
5. **Stage small objects in PostgreSQL** (option S): a save's pack(s), index and
   snapshot under ~1 MiB are written as content in their `resource_repository_files`
   rows (in the same order, each committed before the next), the version is recorded,
   the answer is sent, and a background step copies them to R2 and clears the content.
   The repository server and the native reader's whole-file reads already serve a row's
   content when it has one (its ranged read needs the same check), so worlds, `restic check` and restores read them unchanged. Expected:
   ≈ 0.15–0.3 s p95.
   - Same format, a version per write, Trash, the activity log, quotas, Latest links:
     unchanged.
   - Trade-off: for the seconds until it is copied, a save lives only in PostgreSQL,
     beside the revision row that names it (if the database is lost, both are lost
     today too). If R2 is down, staged rows wait and are retried; past a cap (e.g.
     256 MB staged) saves go back to waiting for R2.
   - Limits: only tavya's managed storage (a customer's own S3 bucket keeps today's
     path), and files over ~1 MiB still upload before the answer.
</content>

---

# After (same benchmark, same day)

`files-save-after-safe-r2.json` (cuts 1–4) and `files-save-after-r2.json` (cuts 1–4 and
the one-round-trip writer below). Same store model, PostgreSQL 16, 8 vCPU.

| Save | Before p50 / p95 | Cuts 1–4 | + one round trip |
|---|---|---|---|
| Edit of one existing file (n = 60) | 3.64 / 3.98 s | 2.59 / 2.80 s | **0.95 / 1.13 s** |
| A new file (n = 20) | 3.70 / 4.29 s | 2.59 / 3.01 s | **0.94 / 1.08 s** |
| First write in a new project (n = 5) | 8.56 / 9.39 s | 4.67 / 4.71 s | **2.26 / 2.33 s** |

By size, an edit's p50/p95 (s): 200 B 0.95/1.17, 1.5 KB 0.94/1.13, 8 KB 0.94/1.00,
64 KiB 0.95/0.99, 1 MiB 1.03/1.22.

**One round trip (cut 6).** A repository file is seen — by the repository server, restic
and the native reader — through its database row, not its object. So the writer stores
a version's index and snapshot while its packs upload, and records the rows in restic's
order (every pack, then the index, then the snapshot) once all are stored. If a pack
fails, nothing staged is recorded; its objects are deleted with the pending writes
nothing names. This keeps restic's crash ordering as anyone can observe it, and changes
nothing that is kept. A new repository's key and config are stored at once the same way
(config recorded last).

Steps of an edit now (p50 ms): the slowest of the 3–4 PUTs at once 892; database 320
(138 queries, nearly all overlapping the PUTs); lock 3; revision row + activity log 6;
request handling ~6. Nothing is read from R2.

**Why p95 is still ~1.1 s.** One R2 PUT from tavya.io is ~750 ms p50 / ~900 ms p95,
and the save waits for the slowest of its 3–4 parallel PUTs (a data pack and a tree pack
— restic keeps one blob type per pack — the index and the snapshot). R2's Local Uploads
would not help: tavya's bucket is in the EU jurisdiction, where it is not supported, and
the host (Leipzig) is in the bucket's region already. Under 1 s p95 needs the save to
be durable before R2 has it: option S above, asked of the CEO.

**Pinned:** `tests/files-native-writes.test.ts` "keeps a small edit within its budget"
(150 ms on every storage write, 60 ms on every read: no reads, no lock wait, one round
trip, answered within 0.4 s; it takes ~170 ms now and failed on the code before).

## On tavya.io, before (release 7c8e9026, 2026-12-18 ~14:30 UTC)

`scripts/measure-files-save-live.ts --project proj_mxt27x9jb308c6ae0b --fresh --runs 30`
→ `files-save-tavya-before.json`: one throwaway project ("files-save-measure (task #1579)",
left for a person to delete), saves one at a time, 0.3 s apart, from this task's computer.

| Save | p50 | p95 |
|---|---|---|
| First write in the new project (n = 1) | 11.56 s | — |
| Edit of one small file (n = 30, 200 B–64 KiB) | 5.03 s | 6.14 s |
| A new file (n = 10) | 5.65 s | 8.02 s |

These are client times: they include this computer's way to tavya.io (a reused connection
~0.16 s, a new one ~0.47 s), and production's host was busy (load ~5–6 on 8 CPUs). The
release measured has no Server-Timing yet, so no per-step split on production before;
the steps are the local ones above, with production's own quota check (~1 s a save,
task #1580) on top. After the deploy the same script reads each answer's Server-Timing.

## Final local run (checkpoint columns filled as a boot fills them)

`files-save-after-r2.json` re-run after `bench-files-save` filled `deltaBytes`/`deltaLocation` as
the boot migration does (the run above had read the manifests, the fallback path):
database 320 → 60 ms a save. **Edit p50 0.90 s, p95 1.00 s; new file p50 0.88 s, p95 1.02 s;
first write p50 2.20 s, p95 2.32 s.**

## At pramana scale (`files-drive-b1-task1579.json`)

`scripts/bench-files-drive-writer.ts --scale 1 --bytes 0.01` (1.6M files, every folder, index
of 1.7M blobs; local disk store, as B1 measured it): a 10 KB write three folders down
**17–21 ms warm** (B1: 220 ms); into the 100k-file folder 0.88–0.97 s (its 34 MB tree is
rewritten, as before: 1.1 s); 300 parallel uploads → 2 versions; 2 GiB at 123 MiB/s;
`restic check --read-data` ok on all 644 packs. A write's time does not grow with the
resource: only with the folders on its path.

## On tavya.io, after (release 8a51c667, 2026-12-18 ~21:20 UTC)

#1579 merged in 568488a1 and reached tavya.io with 8a51c667 (`deploy/production` success
21:16:50 UTC; readiness reports `revision` 8a51c667). Same throwaway project as the before run
(`proj_mxt27x9jb308c6ae0b`, left for a person to delete), same script, same computer, saves one
at a time 0.3 s apart, 200 B–64 KiB:

- run 1: `scripts/measure-files-save-live.ts --project proj_mxt27x9jb308c6ae0b --runs 30 --label tavya-after`
  → `files-save-tavya-after.json` (21:22 UTC, five minutes after the deploy);
- run 2, the same three minutes later, with each save's steps kept (`samples`, new in the script)
  → `files-save-tavya-after-2.json` (21:26 UTC).

The first write in a new project was not re-measured on tavya.io (it happens once per project,
and this task may not make projects): locally 8.56 → 2.20 s p50.

### Before / after (client time from this task's computer)

| Save | Before p50 / p95 | After, run 1 | After, run 2 |
|---|---|---|---|
| Edit of one small file (n = 30) | 5.03 / 6.14 s | **1.52 / 2.87 s** | 1.41 / 2.80 s |
| A new file (n = 10) | 5.65 / 8.02 s | **1.84 / 3.67 s** | 1.30 / 2.10 s |
| First write in a new project | 11.56 s (n = 1) | not measured here | (local: 8.56 → 2.20 s) |
| Server time of an edit (`total`) | — | 1.15 / 2.53 s | 1.12 / 2.33 s |

An edit is **3.3× faster at p50 and 2.1× at p95**. The client time is the server's plus
~0.3–0.4 s of this computer's way to tavya.io (TLS, the upload).

### Where an edit's time goes now (Server-Timing, ms; run 1 · run 2)

| Step | Local before (n = 40) p50 / p95 | tavya.io after, p50 / p95 | share of server p50 |
|---|---|---|---|
| Whole request (`total`) | 3,640 / 3,980 (client) | 1,148 / 2,527 · 1,122 / 2,330 | 100 % |
| **R2 stage: all of a version's files at once (`native.finish`)** | 2,970 / 3,322 (3 sequential stages) | **799 / 1,206 · 771 / 1,223** | **~70 %** |
| — `repo.put.data` (data + tree packs) | 1,662 / 1,829 | 713 / 1,035 · 727 / 1,155 | in parallel |
| — `repo.put.index` | 792 / 935 | 694 / 870 · 678 / 817 | in parallel |
| — `repo.put.snapshots` | 822 / 908 | 714 / 923 · 700 / 1,038 | in parallel |
| — waiting for index + snapshot after the packs (`flush.staged`) | — | 40 / 216 · 0 / 209 | |
| — recording index, then snapshot rows (`repo.record.*`) | — | 7+5 / 129+283 · 5+4 / 28+26 | |
| R2 GETs (reading back) | 1,100 / 1,268 | **0** (none) | 0 % |
| Version check (`files.check-version`) | 550 / 658 | 6 / 17 · 7 / 47 | 0.5 % |
| Lock (`native.lock`) | 336 / 418 | 7 / 28 · 7 / 25 | 0.6 % |
| Revision row + activity log, one transaction (`data.revision`) | 6 / 12 | 28 / 128 · 17 / 144 | 2 % |
| Usage row (`data.usage`) | — | 5 / 24 · 4 / 60 | 0.4 % |
| Audit rows (`keep.audit` + `gw.audit`) | — | 4+4 / 22+12 · 2+2 / 19+14 | 0.6 % |
| Access check (`gw.access`) | ~6 (all request handling) | 59 / 131 · 59 / 309 | 5 % |
| Reading the request body (`gw.body`) | — | 48 / 137 · 45 / 125 | 4 % |
| **Database: queries a save** | 160 (138 after) | **518** | |
| — their summed time (`db`, includes waiting for a pool connection; overlaps the PUTs) | 308 / 336 | **543 / 2,135 · 520 / 1,671** | |
| — transactions (`db.tx`, 11 a save) | — | 93 / 740 · 56 / 426 | |

A new file has the same steps (run 1: total 1,488 / 3,108, `native.finish` 879 / 1,231,
`db` 1,004 / 2,393; run 2: 1,012 / 1,801, 740 / 792, 455 / 1,326).

**The biggest share: the one R2 round trip, ~0.78 s of ~1.13 s at p50 (~70 %).** It is one PUT
stage now, as designed: the 3 objects upload at once (`s3.PUT` sums to ~1.9 s over 3 requests),
the save waits for the slowest, and nothing is read back. Its p95 (1.2 s) is the slowest of three
PUTs, as the local model predicted (1.0–1.1 s).

### Is a small edit under 1 s p95 on tavya.io? No: 2.3–2.5 s on the server, 2.8–2.9 s at the client

Even its p50 (1.12–1.15 s) is above 1 s. Two reasons:

1. **The R2 PUT is the floor**: one PUT from the host is ~0.75 s p50 / ~0.9 s p95 and a save
   waits for the slowest of three (0.77 s p50, 1.2 s p95 measured). Below that needs the save
   durable before R2 has it — staging small objects in PostgreSQL (**option S**, still the CEO's
   decision; expected ≈ 0.15–0.3 s p95 locally).
2. **The tail on production is the database, not R2.** A save makes **518 queries** on tavya.io
   against 138 locally, and their time includes waiting for a pool connection. In run 2's 30
   edits (`samples`), every save over 1.5 s on the server had `db` ≥ 0.87 s (up to 2.3 s,
   transactions up to 0.66 s), while its R2 stage stayed 0.75–0.93 s in four of six. Typical
   saves: ~0.2–0.4 s outside the R2 stage. So option S alone would bring p50 to ~0.35–0.45 s but
   leave a p95 of ~1–1.5 s; the query count (what makes 380 more queries a save on production
   than locally is not yet known: Server-Timing counts queries per request, not per step) and
   the pool's waits have to come down too.

The quota check is no longer visible (`data.usage` 5 ms; the per-object quota reads are
inside the R2 stage), and the lock, version check and read-backs are gone (≈ 2 s of the 3.6 s
locally before).
