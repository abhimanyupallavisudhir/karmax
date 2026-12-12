-- OpenCode turns on tavya's production database, for production.py (read-only).
-- psql -d karmax -v days=30 -f production.sql   (writes /tmp/opencode-prompts.tsv and /tmp/opencode-events.tsv)
SET default_transaction_read_only = on;
\pset format unaligned
\pset fieldsep '\t'
\pset tuples_only on
\set since '(extract(epoch from now())*1000)::bigint - ' :days '::bigint*86400000'
-- Each OpenCode turn's prompt, with the model and effort its request was billed under.
\o /tmp/opencode-prompts.tsv
SELECT e."taskId", e.ts,
  (SELECT u.provider || '|' || coalesce(u.metadata::jsonb->>'model', '') || '|' || coalesce(u.metadata::jsonb->>'effort', '')
     FROM usage_events u WHERE u."taskId" = e."taskId" AND u.kind = 'agent.request'
      AND u."startedAt" BETWEEN e.ts - 2000 AND e.ts + 10000 ORDER BY u."startedAt" LIMIT 1),
  (SELECT t."projectId" FROM tasks t WHERE t.id = e."taskId")
FROM events e WHERE e.type = 'turn.prompt' AND e.payload LIKE '%"provider":"opencode"%' AND e.ts > :since ORDER BY e.ts;
-- Those tasks' activity (one row per event; long fields cut).
\o /tmp/opencode-events.tsv
SELECT e."taskId", e.ts, e.type, coalesce(e.payload::jsonb->>'id', ''), coalesce(e.payload::jsonb->>'kind', ''),
  coalesce(e.payload::jsonb->>'phase', ''), replace(replace(left(coalesce(e.payload::jsonb->>'title', ''), 80), E'\t', ' '), E'\n', ' '),
  coalesce(e.payload::jsonb->>'turnId', ''),
  replace(replace(left(coalesce(e.payload::jsonb->>'detail', CASE WHEN e.type = 'turn.result' THEN e.payload ELSE '' END), 300), E'\t', ' '), E'\n', ' ')
FROM events e
WHERE e."taskId" IN (SELECT DISTINCT "taskId" FROM events WHERE type = 'turn.prompt' AND payload LIKE '%"provider":"opencode"%' AND ts > :since)
  AND e.ts > :since AND e.type IN ('agent.activity', 'turn.prompt', 'turn.result')
ORDER BY e."taskId", e.seq;
\o
