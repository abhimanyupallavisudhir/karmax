-- #1853 (wiki features/time-limited-asks § Resend): how often a person answered a code
-- ask (a one-time code, a phone prompt) by typing that they wanted it sent again, in the
-- last :days days, all organizations. Aggregates only: no words, tasks or people leave
-- the database. Read-only; run as
--   psql -At -d karmax -v days=30 -f scripts/resend-asks-count.sql
-- A code ask: an agent's pause or escalate_to_human whose input names a code field or a
-- time limit or reads as one (the words looksLikeOneTimeCode and #1784's export use). Its
-- replies: a person's messages in that task within an hour after it. A resend reply: one
-- whose words (after any quoted head) say "resend", "send (it) again", "new code" or
-- that it never came ("didn't get", "didn't receive", "no code came").
WITH since AS (SELECT (extract(epoch FROM now())::bigint * 1000 - :days::bigint * 86400000) AS ts),
asks AS (
  SELECT e."taskId", e.ts FROM events e, since
  WHERE e.type = 'agent.activity' AND e.ts >= since.ts AND e.payload LIKE '%"phase":"started"%'
    AND e.payload::jsonb->>'title' IN ('mcp__karmax_control__pause', 'mcp__karmax_control__escalate_to_human', 'pause', 'escalate_to_human')
    AND e.payload ~* '(\\"type\\": ?\\"(code|otp|one-time-code)\\"|expires_in_minutes|one[- ]time (pass ?)?code|\motp\M|passcode|(verification|security|sign[- ]?in|login|2fa|sms|text(ed)?|[0-9]+[- ]digit) code|code (we|google|they|it) (sent|texted)|texted (you|a code)|approve .{0,40}(phone|app)|3-?d ?secure)'
), replies AS (
  SELECT e."taskId", e.ts, regexp_replace(coalesce(e.payload::jsonb->'message'->>'text', ''), '^(>[^\n]*\n)+\n?', '') AS words
  FROM events e, since
  WHERE e.type = 'conversation.message' AND e.ts >= since.ts AND e."taskId" IN (SELECT "taskId" FROM asks)
    AND e.payload::jsonb->'message'->>'author' LIKE 'user:%'
), paired AS (
  SELECT r.*, (SELECT max(a.ts) FROM asks a WHERE a."taskId" = r."taskId" AND a.ts <= r.ts AND r.ts - a.ts <= 3600000) AS asked
  FROM replies r
), marked AS (
  SELECT *, words ~* '(re-?send|send (it |that |the code |a new code |me a new code )?again|send (me )?a new (code|one)|new code|didn''?t (get|receive|come|arrive)|did not (get|receive|come|arrive)|never (got|came|arrived)|no (code|text|sms|e-?mail|message|prompt)( has)? (came|come|arrived))' AS resend
  FROM paired WHERE asked IS NOT NULL
)
SELECT json_build_object(
  'days', :days,
  'codeAsks', (SELECT count(*) FROM asks),
  'codeAskTasks', (SELECT count(DISTINCT "taskId") FROM asks),
  'codeAsksAnswered', (SELECT count(DISTINCT ("taskId", asked)) FROM marked),
  'personReplies', (SELECT count(*) FROM marked),
  'resendReplies', (SELECT count(*) FROM marked WHERE resend),
  'asksWithResendReply', (SELECT count(DISTINCT ("taskId", asked)) FROM marked WHERE resend),
  'tasksWithResendReply', (SELECT count(DISTINCT "taskId") FROM marked WHERE resend),
  'shortResendReplies', (SELECT count(*) FROM marked WHERE resend AND length(words) <= 40));
