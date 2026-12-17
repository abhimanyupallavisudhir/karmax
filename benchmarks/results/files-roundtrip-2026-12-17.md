# Files round trip on a hosted copy — 2026-12-17

Task #1555, for #1342 (Files → Drive). The proof that data written by Files'
native restic writer survives a real hosted deployment, and what it costs
against master. Script and how to re-run it:
[scripts/files-roundtrip/README.md](../../scripts/files-roundtrip/README.md).

## Where it ran

- A throwaway Hetzner cx43 (8 vCPU, 16 GB, fsn1), deleted afterwards. Not
  staging: staging deploys only master commits, and a branch there would fail
  every master Deploy as "diverged" and hold Promote.
- Each commit's own turnkey stack (`deploy/karmax up`: PostgreSQL, Temporal,
  the app with its activity worker, Caddy), `KARMAX_INSTANCE=roundtrip-<name>`,
  `KARMAX_OBJECT_STORE=s3` on a new Cloudflare R2 bucket (EU) whose token could
  reach that bucket only. No staging or production secrets on the server.
- Worlds: the rehearsal's E2B stand-in (E2B's released envd in containers, 6 GiB
  each, auto-resume). Agents: the mock agent. Restic in the worlds and on the host
  for `restic check`: **restic 0.19.1** (go1.26.4, linux/amd64), the pinned
  release, its digest checked.
- Commits: **branch 985c2eb0d** (final), branch 40d084439 (before the two
  performance fixes), **master 748043e4a** (the baseline).

## Results — every step

| Step | branch 985c2eb0d | branch 40d084439 | master 748043e4a |
| --- | --- | --- | --- |
| A1 world writes 20,000 files of 1–50 KB in 400 folders, 3 of 30–80 MiB, one of 1,200 MiB | passed | passed | passed |
| A2 world save (restic in the world, then the version) | passed, 31.5 s | passed, 38.5 s | passed, 30.9 s |
| A3 the world's manifest read through Files | passed | passed | passed |
| M1 one small edit through Files | passed, 2.6 s | passed, 2.2 s | passed, 10.6 s |
| M2 one-request upload of 400 MiB | passed, 11.3 s | passed, 19.5 s | passed, 16.6 s |
| M3 2.5 GiB upload | passed: tus, 5 parts, 59.9 s (42.7 MiB/s), write 2.2 s | passed: 113.5 s (22.6 MiB/s), write 2.1 s | refused as expected: 413 "Files over 512 MB" |
| M4 the 2.5 GiB file read back whole (sha256) | passed | passed | NOT RUN (no such file) |
| M5 1 MiB range read at offset 2,200,000,123 | passed, 0.58 s, 206 | passed, 0.35 s | NOT RUN |
| M6 usage meter moved | passed, +2.69 GB | passed, +2.69 GB | NOT RUN (master has no meter) |
| B1 24 edits + 80 deletes (a folder among them) in one batch | passed, 6.8 s | passed, 7.9 s | NOT RUN (native writer) |
| B2 Versions: a file edited twice lists both; the earlier read back and restored | passed | passed | NOT RUN |
| B3 Trash: a file and a 50-file folder restored, bytes identical | passed | passed | NOT RUN |
| B4 `restic check --read-data` after the Trash restore | **exit 0**, 24 s | **exit 0**, 22 s | NOT RUN |
| B5 Delete forever (10 items), then `restic check --read-data` | **exit 0**, 17 s | **exit 0**, 17 s | NOT RUN |
| C1 a 600 MiB tus upload + write, an edit and two writers of 20 files each, all while task B's world save writes to the same repository | passed, no errors; all in the current version | passed, no errors | NOT RUN |
| D1 Delete older versions (forget + prune now), then `restic check --read-data` | **exit 0**, 18 s; prune deleted 11 | **exit 0**, 20 s | **exit 0**, 11 s |
| E1 a NEW task restores the data; sha256 of every file, the count, deleted files gone | passed: 22,969/22,969 match, 0 missing/extra/mismatched, 79 deleted files gone | passed (same) | passed: 20,006/20,006 |

Master's log lists its 9 NOT RUN steps twice (15 lines; a client bug fixed in
985c2eb0d). Every run's files are listed under [Logs](#logs) below.

## Logs

Every file each run wrote, as saved on the server. The `restic check` logs, the
app logs and the install logs were first written as `*.log`, which the
repository ignores, so they reached Git only after review, renamed to `.txt`
(the `log` fields in `numbers.json` were renamed to match; nothing else
changed). `run.sh` and `roundtrip.ts` now write these names. Timing runs make no
`restic check`; master's run reaches only D1's.

| | `branch-985c2eb0d580` | `branch-40d084439fd1` | `master-748043e4ad55` | `timing-branch-985c2eb0d580` | `timing-branch-40d084439fd1` | `timing-master-748043e4ad55` |
| --- | --- | --- | --- | --- | --- | --- |
| Step log (passed / FAILED / NOT RUN) | [log.txt](files-roundtrip-2026-12-17/branch-985c2eb0d580/log.txt) | [log.txt](files-roundtrip-2026-12-17/branch-40d084439fd1/log.txt) | [log.txt](files-roundtrip-2026-12-17/master-748043e4ad55/log.txt) | [log.txt](files-roundtrip-2026-12-17/timing-branch-985c2eb0d580/log.txt) | [log.txt](files-roundtrip-2026-12-17/timing-branch-40d084439fd1/log.txt) | [log.txt](files-roundtrip-2026-12-17/timing-master-748043e4ad55/log.txt) |
| Each step's result | [steps.json](files-roundtrip-2026-12-17/branch-985c2eb0d580/steps.json) | [steps.json](files-roundtrip-2026-12-17/branch-40d084439fd1/steps.json) | [steps.json](files-roundtrip-2026-12-17/master-748043e4ad55/steps.json) | [steps.json](files-roundtrip-2026-12-17/timing-branch-985c2eb0d580/steps.json) | [steps.json](files-roundtrip-2026-12-17/timing-branch-40d084439fd1/steps.json) | [steps.json](files-roundtrip-2026-12-17/timing-master-748043e4ad55/steps.json) |
| Numbers | [numbers.json](files-roundtrip-2026-12-17/branch-985c2eb0d580/numbers.json) | [numbers.json](files-roundtrip-2026-12-17/branch-40d084439fd1/numbers.json) | [numbers.json](files-roundtrip-2026-12-17/master-748043e4ad55/numbers.json) | [numbers.json](files-roundtrip-2026-12-17/timing-branch-985c2eb0d580/numbers.json) | [numbers.json](files-roundtrip-2026-12-17/timing-branch-40d084439fd1/numbers.json) | [numbers.json](files-roundtrip-2026-12-17/timing-master-748043e4ad55/numbers.json) |
| `restic check --read-data` after B3 | [restic-check-after-trash-restore.txt](files-roundtrip-2026-12-17/branch-985c2eb0d580/restic-check-after-trash-restore.txt) | [restic-check-after-trash-restore.txt](files-roundtrip-2026-12-17/branch-40d084439fd1/restic-check-after-trash-restore.txt) | — | — | — | — |
| `restic check --read-data` after B5 | [restic-check-after-delete-forever.txt](files-roundtrip-2026-12-17/branch-985c2eb0d580/restic-check-after-delete-forever.txt) | [restic-check-after-delete-forever.txt](files-roundtrip-2026-12-17/branch-40d084439fd1/restic-check-after-delete-forever.txt) | — | — | — | — |
| `restic check --read-data` after D1 | [restic-check-after-prune.txt](files-roundtrip-2026-12-17/branch-985c2eb0d580/restic-check-after-prune.txt) | [restic-check-after-prune.txt](files-roundtrip-2026-12-17/branch-40d084439fd1/restic-check-after-prune.txt) | [restic-check-after-prune.txt](files-roundtrip-2026-12-17/master-748043e4ad55/restic-check-after-prune.txt) | — | — | — |
| `restic version` | [restic-version.txt](files-roundtrip-2026-12-17/branch-985c2eb0d580/restic-version.txt) | [restic-version.txt](files-roundtrip-2026-12-17/branch-40d084439fd1/restic-version.txt) | [restic-version.txt](files-roundtrip-2026-12-17/master-748043e4ad55/restic-version.txt) | [restic-version.txt](files-roundtrip-2026-12-17/timing-branch-985c2eb0d580/restic-version.txt) | [restic-version.txt](files-roundtrip-2026-12-17/timing-branch-40d084439fd1/restic-version.txt) | [restic-version.txt](files-roundtrip-2026-12-17/timing-master-748043e4ad55/restic-version.txt) |
| App revision and storage settings | [app-env.txt](files-roundtrip-2026-12-17/branch-985c2eb0d580/app-env.txt) | [app-env.txt](files-roundtrip-2026-12-17/branch-40d084439fd1/app-env.txt) | [app-env.txt](files-roundtrip-2026-12-17/master-748043e4ad55/app-env.txt) | [app-env.txt](files-roundtrip-2026-12-17/timing-branch-985c2eb0d580/app-env.txt) | [app-env.txt](files-roundtrip-2026-12-17/timing-branch-40d084439fd1/app-env.txt) | [app-env.txt](files-roundtrip-2026-12-17/timing-master-748043e4ad55/app-env.txt) |
| App memory every 0.5 s | [rss.tsv](files-roundtrip-2026-12-17/branch-985c2eb0d580/rss.tsv) | [rss.tsv](files-roundtrip-2026-12-17/branch-40d084439fd1/rss.tsv) | [rss.tsv](files-roundtrip-2026-12-17/master-748043e4ad55/rss.tsv) | [rss.tsv](files-roundtrip-2026-12-17/timing-branch-985c2eb0d580/rss.tsv) | [rss.tsv](files-roundtrip-2026-12-17/timing-branch-40d084439fd1/rss.tsv) | [rss.tsv](files-roundtrip-2026-12-17/timing-master-748043e4ad55/rss.tsv) |
| App container log | [app-log.txt](files-roundtrip-2026-12-17/branch-985c2eb0d580/app-log.txt) | [app-log.txt](files-roundtrip-2026-12-17/branch-40d084439fd1/app-log.txt) | [app-log.txt](files-roundtrip-2026-12-17/master-748043e4ad55/app-log.txt) | [app-log.txt](files-roundtrip-2026-12-17/timing-branch-985c2eb0d580/app-log.txt) | [app-log.txt](files-roundtrip-2026-12-17/timing-branch-40d084439fd1/app-log.txt) | [app-log.txt](files-roundtrip-2026-12-17/timing-master-748043e4ad55/app-log.txt) |
| Stack install log | [stack-up.txt](files-roundtrip-2026-12-17/branch-985c2eb0d580/stack-up.txt) | [stack-up.txt](files-roundtrip-2026-12-17/branch-40d084439fd1/stack-up.txt) | [stack-up.txt](files-roundtrip-2026-12-17/master-748043e4ad55/stack-up.txt) | [stack-up.txt](files-roundtrip-2026-12-17/timing-branch-985c2eb0d580/stack-up.txt) | [stack-up.txt](files-roundtrip-2026-12-17/timing-branch-40d084439fd1/stack-up.txt) | [stack-up.txt](files-roundtrip-2026-12-17/timing-master-748043e4ad55/stack-up.txt) |

## Timing — branch vs master, 3 rounds each, same server, medians

`run.sh <mode> <sha> --timing-rounds 3`: a new project per round (world save,
new-task restore, one small edit, a 400 MiB upload).

| | master 748043e4a | branch 40d084439 | branch 985c2eb0d |
| --- | --- | --- | --- |
| World save, 20,004 files / 1.95 GB | 28.8 s | 33.5 s | 30.3 s |
| New-task restore of that save | 6.5 s | 5.8 s | 6.5 s |
| One small edit through Files | 10.2 s | 2.5 s | 2.5 s |
| 400 MiB write after its upload | 15.7 s | 19.0 s | 9.6 s |

Rounds: [master](files-roundtrip-2026-12-17/timing-master-748043e4ad55/log.txt),
[branch 40d08](files-roundtrip-2026-12-17/timing-branch-40d084439fd1/log.txt),
[branch 985c2](files-roundtrip-2026-12-17/timing-branch-985c2eb0d580/log.txt).

The branch's world save stays ~1.5 s (5%) slower than master: it writes the
file-activity log of 20,000 changes. The restic save in the world itself takes
as long as master's (measured with temporary timing logs, not committed).

## Storage and memory (branch 985c2eb0d)

- **Repository vs raw:** after the world save, 1,705,119,333 bytes in 105
  objects for 1,950,604,347 raw bytes (0.874). Master: 1,705,149,191 in 104.
- **Objects written:** 400 MiB upload → 30 objects (419.5 MB); 2.5 GiB upload →
  190 objects (2.686 GB). Prune listings count tombstones: deleted objects stay
  for `KARMAX_OBJECT_DELETE_DELAY_DAYS` (30).
- **App memory** (sum of the app container's processes' RSS, sampled every
  0.5 s): ~0.8 GB idle, 1.81 GB peak during the world save, **1.97 GB peak
  during the 2.5 GiB upload**, flat for its whole length (no growth with size).
  Master's peak (no big upload): 1.79 GB.

## What the run found, and the fixes (each with a test that fails without it)

1. **c5ccd53db** — the promote, discard and Review-inspection routes now hold the
   task's world (`holdingTaskWorld`), so a park can't pause the sandbox under a
   running save. Test: `tests/resource-review-workflow.test.ts` "holds its world"
   (SQLite and PostgreSQL).
2. **83ebb35c7** — the native writer uploaded 2 packs at once; now 5, restic's
   own `s3.connections` default. R2 from this server: 12–15 MiB/s on one
   connection, 56–67 MiB/s on six. The 2.5 GiB upload went from 22.6 to 42.7
   MiB/s; the 400 MiB write from 19.0 to 9.6 s. Cost: up to five 16 MiB packs
   in memory during a write. Test: `tests/restic-native-writer.test.ts` "as many
   connections".
3. **20c158885** — the file-activity diff read ~425 folders from the store one
   request each (4.6–6.8 s of the world save); it now reads a level of folders
   in a few requests. Test: `tests/restic-native.test.ts` "few store reads"
   (422 reads before, ≤ 8 after).

Not changed, reported: a publication of more than 20,000 changes is logged
folded into folder rows (`FILE_ACTIVITY_ROWS_MAX`), so a world-saved file's
Versions start at its next change: after a Files edit its world original is not
listed (B2 records this). Proposal in wiki `planned/files-drive`.
