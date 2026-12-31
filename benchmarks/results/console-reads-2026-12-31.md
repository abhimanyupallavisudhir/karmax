# Console reads under load: 2026-12-31 (task #1895)

Production showed multi-second p95s on every route in bursts. Split around deploys, the bursts come from each deploy's hand-off. Between deploys, the slow reads were per-project loops: For-me counts sent 1,218 statements for 150 projects. The fix reads capabilities, tasks, tags and inbox events for every project at once, and caches SQL translation.

The numbers come from `KARMAX_BENCH_POSTGRES_URL=… npx tsx benchmarks/console-reads.ts --tasks N --projects N --runs 8 --herd 20 --json <file>`. It runs on the real hosted gateway and store, on PostgreSQL 18. Before is master `45029bd8c`; after is the #1895 branch. Times are ms, median of 8 runs; "CPU" is the gateway process's CPU per call.

| | 3,500 tasks / 30 projects | 6,000 tasks / 150 projects |
| --- | --- | --- |
| For-me counts p50 (CPU) | 139 (91) → 35 (25) | 551 (274) → 61 (39) |
| Organization list p50 | 153 → 39 | 554 → 65 |
| Inbox p50 | 77 → 26 | 80 → 28 |
| `/api/projects` p50 | 23 → 9 | 93 → 17 |
| One task-page load, gateway CPU | 425 → 262 | 867 → 301 |
| 20 consoles at once: last read (CPU) | 7.0 s (8.6 s) → 4.5 s (5.8 s) | 16.2 s (18.0 s) → 5.0 s (6.4 s) |

Runs:
- [console-reads-postgres-3500-30-before-2026-12-31.json](console-reads-postgres-3500-30-before-2026-12-31.json)
- [console-reads-postgres-3500-30-after-2026-12-31.json](console-reads-postgres-3500-30-after-2026-12-31.json)
- [console-reads-postgres-6000-150-before-2026-12-31.json](console-reads-postgres-6000-150-before-2026-12-31.json)
- [console-reads-postgres-6000-150-after-2026-12-31.json](console-reads-postgres-6000-150-after-2026-12-31.json)

The wiki has production's numbers between deploys and around them: ops/performance-history § Host-wide tails.
