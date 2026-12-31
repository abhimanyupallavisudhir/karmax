# Task page first paint: 2026-12-31 (pramana#335, task #1894)

A large task page stayed blank for minutes before it drew. These are the before/after numbers for the fix: a boot shell before any script runs, a shell that never waits long on its fill-in reads, a task route that doesn't wait on list reads, and the newest messages first (40,000 characters).

## Browser: `task-page-load-2026-12-31.json`

From `node benchmarks/task-page-load.cjs --profile laptop|phone --latency p50|p95|stall --runs 3`:
- The real console is served over HTTP/2 with brotli, with no cache.
- A fake API answers after production's measured 7-day p50/p95, or with the Status read never answering (`stall`).
- The task is the size of #335: 56 messages, about 200 KB of Markdown, a 300-step window and 10 Status items.
- The phone profile is Slow 4G with 4× CPU throttling.

Times are ms from navigation, median of 3 runs: first paint / console drawn / newest messages drawn.

| | Before | After |
| --- | ---: | ---: |
| Laptop, p50 reads | 1068 / 1042 / 1591 | 60 / 1023 / 1125 |
| Laptop, p95 reads | 9016 / 8982 / 10024 | 60 / 3788 / 4287 |
| Laptop, Status read never answers | 1068 / 1038 / 1599 | 104 / 1007 / 1113 |
| Phone, p50 reads | 8572 / 8522 / 12463 | 2576 / 8552 / 9303 |
| Phone, p95 reads | 16396 / 16344 / 19577 | 2584 / 11149 / 12227 |

The task's first read went from 265 KB to 68 KB. On the phone, the longest main-thread task went from 1000 to 324 ms, and total blocking time from 2862 to 631 ms.

## Server: `task-page-server-postgres-2026-12-31.json`

From `KARMAX_BENCH_POSTGRES_URL=… npx tsx benchmarks/task-page-server.ts --runs 30`: every read the page makes, against the real gateway and store on PostgreSQL, for a #335-sized task. p95 in ms:

| Read | p95 (ms) |
| --- | ---: |
| view | 31 |
| events | 24 |
| status | 27 |
| attempts | 17 |
| widgets | 10 |
| sessions | 11 |
| explanations | 10 |
| earlier transcript | 11 |

No read reaches 1 s, and there is no slow query to index.

## Screenshots: `task-page-load-2026-12-31/`

Each screen is captured on laptop and phone, in light and dark (`<screen>-<laptop|phone>-<light|dark>.png`):

| Screen | What it shows | Files |
| --- | --- | --- |
| `boot` | The boot shell, before the console's script runs. | `boot-laptop-light.png`, `boot-laptop-dark.png`, `boot-phone-light.png`, `boot-phone-dark.png` |
| `boot-slow` | *Still loading…* with Try again, after 10 s. | `boot-slow-laptop-light.png`, `boot-slow-laptop-dark.png`, `boot-slow-phone-light.png`, `boot-slow-phone-dark.png` |
| `boot-failed` | *Couldn't load*: the console's script failed after its one reload. Laptop, light only. | `boot-failed-laptop-light.png` |
| `task` | The drawn task page. The "Reconnecting" chip is the fake API, which has no WebSocket. | `task-laptop-light.png`, `task-laptop-dark.png`, `task-phone-light.png`, `task-phone-dark.png` |
