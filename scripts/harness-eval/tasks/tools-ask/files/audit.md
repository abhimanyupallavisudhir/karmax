# tavya.io disk audit (2026-12-02 21:18 UTC)

`df /`: 280 GiB used before cleanup, 130 GiB after.

## Done (regenerable)
- App release images 54 → 2 (running + rollback): 148.5 → 8.3 GiB
- `karmax-prebuild:latest`, unused: 1.8 → 0 GiB
- App build cache: 7.9 → 2.9 GiB
- System journal capped at 1 GB: 1.9 → 1.0 GiB

## Data (cannot be regenerated; nothing deleted)
- D1 — old local object store `KARMAX_HOME/objects`, 5.2 GiB. The R2 rollback until 2026-11-01; nothing written since the cutover on 2026-10-02.
- D2 — operator backups `manual-20261002T204352Z` (8.8 GiB) and `incident-20260919-*` (3.7 GiB) in `/opt/karmax/deploy/backups`. From before the off-host WAL-G backups (2026-10-12); never pruned by design.
- D3 — agent transcripts `KARMAX_HOME/config-homes`, 21 GiB, growing ≤0.4 GiB/day. Native session histories behind resume and Fork from here.
- D4 — task events (PostgreSQL `events`), 3.8 GiB, the fastest-growing table.

Growth: ~1–1.5 GiB/day in all; the 80% alert would return around March–April 2027 if nothing else changes.
