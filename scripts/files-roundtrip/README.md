# Files round trip on a hosted copy

The proof, before a release, that data written by Files' native restic writer
survives a real hosted deployment: a world saves a pramana-like folder, Files
writes on top of it (a 2.5 GiB resumable upload, edits, deletes, Versions,
Trash, concurrent writers beside a world save), versions are pruned, `restic
check --read-data` (the pinned 0.19.1) passes after each of those, and a new
task restores everything and checks every byte. Results of a run:
[benchmarks/results/files-roundtrip-2026-12-17.md](../../benchmarks/results/files-roundtrip-2026-12-17.md).

It runs on a throwaway server, never on staging: staging deploys only master
commits (`deploy.yml`, `deploy/karmax update`), and putting a branch there
would fail every master Deploy as "diverged" and hold Promote.

## What runs where

| Piece | What it is |
| --- | --- |
| `stack.sh up <sha>` | `<sha>`'s own turnkey stack (`deploy/karmax up`: PostgreSQL, Temporal, the app with its activity worker, Caddy) as Compose project `karmax-rt`; object store S3 (an R2 bucket), `KARMAX_INSTANCE=roundtrip-<name>`; name `roundtrip.invalid` with a certificate from a private CA made here (no DNS). |
| Worlds | The rehearsal's E2B stand-in (`scripts/rehearsal/fake-e2b.ts`): one container per sandbox running E2B's released envd, 6 GiB each, `--auto-resume` as E2B's own sandboxes (karmax makes them with `autoResume`), the instance's name in `/etc/hosts` and the CA trusted. Restic runs inside them as on E2B. |
| Agents | The mock agent (`KARMAX_AGENT_PROVIDER=mock`): tasks are `@write`/`@run` directives; no model account. |
| `run.sh <branch\|master> <sha>` | Installs the stack fresh, fetches restic 0.19.1 (digests from `src/world/restic-release.json`), samples the app container's memory every 0.5 s, runs `roundtrip.ts`, keeps the app's log. |
| `roundtrip.ts` | The steps, all through the HTTP API as the first administrator. Each is passed, FAILED or NOT RUN (a step whose prerequisite failed is never counted as passed). Writes `steps.json`, `numbers.json`, `log.txt`, `restic-check-*.txt`, `restic-version.txt`. |
| `world-gen.py`, `world-b.py`, `world-verify.py` | What runs in the worlds (sent through the mock agent's `@write`, so no backslashes). |

## Running it

On an Ubuntu server with Docker (classic image store), as root, with a clone of
this repository in `/opt/rt/src` and an S3 key that reaches only the test
bucket in `/opt/rt/secrets/s3_access_key_id` and `s3_secret_access_key`:

```bash
export RT_S3_ENDPOINT=https://<account>.eu.r2.cloudflarestorage.com RT_S3_BUCKET=<test bucket>
/opt/rt/src/scripts/files-roundtrip/run.sh branch <sha>          # this branch
/opt/rt/src/scripts/files-roundtrip/run.sh master <master sha>   # the baseline (what master can do)
/opt/rt/src/scripts/files-roundtrip/stack.sh down
```

A quick dry run: `--small-files 400 --world-big-mb 20 --upload-big-bytes 104857600 --upload-mid-bytes 20971520 --concurrent-bytes 41943040` (about 2.5 minutes).

## Steps

- **setup**: administrator, organization (a gifted Team plan: 100 GB), mock agent profile, the E2B stand-in as the organization's provider, a project with writable data `pram` (`resources/pram`, publish at Review) and a small one for the verifier's expectations (`rtmeta`).
- **A1–A3**: a task's world writes 20,000 files of 1–50 KB in 400 folders (60% JSON text, 40% binary), three of 30–80 MiB and one of 1,200 MiB, with a manifest (sha256, size, path); the world save (`POST /api/tasks/:id/resources/:rid/promote`: restic in the world, then the version); the manifest read back through Files; the repository's objects and bytes listed in the bucket.
- **M1–M6** (both branch and master): one small edit; a 400 MiB one-request upload; a 2.5 GiB upload (branch: tus in 512 MiB parts; master: its one request, refused); the whole file read back (sha256); a 1 MiB range read past 2 GiB; the usage meter.
- **B1–B5** (branch): 50 edits and 80 deletes (a folder among them) in one batch; Versions of a file edited twice (both listed, the earlier read back and restored; whether the world-saved original is listed too is recorded: a publication of more than 20,000 changes is logged folded into folders, so its files' histories start at their next change); Trash: a file and the folder restored, bytes identical; `restic check --read-data`; Delete forever, `restic check --read-data`.
- **C1** (branch): task B changes its world's copy (3,000 files added, 100 changed, a folder deleted) and publishes it while, at once, a 600 MiB tus upload with its write, an edit and two writers of 20 files each go through Files; everything must be in the current version.
- **D1**: Delete older versions (forget, then prune now), `restic check --read-data`.
- **E1**: a new task restores the data in its world and checks the sha256 and size of every file against the expected manifest, the count, and that every deleted file is gone; the restore's time is its `world.resource-restored` event.

`restic check` runs on the host with a read grant (`POST /api/projects/:id/resources/:rid/read-grant`), through the app's repository server (reads redirected to the bucket), `--no-lock` because a read grant may not write locks.
