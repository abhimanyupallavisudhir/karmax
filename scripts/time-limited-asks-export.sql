-- #1784 (wiki features/time-limited-asks § Measure): every ask an agent made in the last
-- :days days, in every organization, that could be time-limited (a code, a phone
-- prompt, a 3-D Secure check), and when a person next wrote in that task: one JSON
-- document for scripts/time-limited-asks-report.ts. Read-only; run as
--   psql -At -v days=30 -f scripts/time-limited-asks-export.sql > asks.json
-- It holds the asks' words (phone numbers, sites): keep the output private, never commit it.
WITH since AS (SELECT (extract(epoch FROM now())::bigint * 1000 - :days::bigint * 86400000) AS ts),
asks AS (
  SELECT e."taskId", e.ts, e.payload::jsonb->>'title' AS tool, e.payload::jsonb->>'detail' AS input
  FROM events e, since
  WHERE e.type = 'agent.activity' AND e.ts >= since.ts AND e.payload LIKE '%"phase":"started"%'
    AND e.payload::jsonb->>'title' IN ('mcp__karmax_control__pause', 'mcp__karmax_control__escalate_to_human', 'pause', 'escalate_to_human')
    AND e.payload ~* '(code|otp|passcode|sms|texted|phone|3-?d secure|3ds|authenticator|verif)'
), answers AS (
  SELECT e."taskId", e.ts FROM events e, since
  WHERE e.type = 'conversation.message' AND e.ts >= since.ts AND e."taskId" IN (SELECT "taskId" FROM asks)
    AND e.payload::jsonb->'message'->>'author' LIKE 'user:%'
)
SELECT json_build_object('days', :days, 'exportedAt', extract(epoch FROM now())::bigint * 1000,
  'asks', coalesce((SELECT json_agg(json_build_object('taskId', "taskId", 'ts', ts, 'tool', tool, 'input', input) ORDER BY ts) FROM asks), '[]'),
  'answers', coalesce((SELECT json_agg(json_build_object('taskId', "taskId", 'ts', ts) ORDER BY ts) FROM answers), '[]'));
