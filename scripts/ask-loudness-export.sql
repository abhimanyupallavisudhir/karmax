-- Ask loudness (wiki features/ask-loudness, reports/ask-loudness-2026-12): every ask
-- of the last :days days that could reach a person, what answered it, and what tavya
-- knew of the task's live flow then, read-only, as one JSON document.
--   psql -U temporal -d karmax -X -A -t -v days=30 -f scripts/ask-loudness-export.sql > export.json
-- then: npx tsx scripts/ask-loudness-report.ts export.json
-- It holds ids, times, asks' words and agents' later messages: keep the output private
-- (never in a repository).
SET default_transaction_read_only = on;
BEGIN READ ONLY;
WITH since AS (SELECT (extract(epoch FROM now()) * 1000 - :days::bigint * 86400000)::bigint AS ts),
asks AS (
  -- Requests (cards), questions (escalations, Needs-input waits), unreached asks.
  SELECT e.seq, e."taskId", e.type, e.ts, e.payload::jsonb p FROM events e, since
  WHERE e.ts >= since.ts AND (e.type LIKE '%approval-requested' OR e.type IN ('mcp.elicitation-requested', 'connection.requested',
    'task.escalated', 'ask.unreached', 'spend.requested'))
  UNION ALL
  SELECT seq, "taskId", type, ts, p FROM (
    SELECT e.seq, e."taskId", e.type, e.ts, e.payload::jsonb p,
      row_number() OVER (PARTITION BY e."taskId", md5(e.payload::jsonb->>'waitingDetail') ORDER BY e.seq) n
    FROM events e, since WHERE e.ts >= since.ts AND e.type = 'view.updated' AND e.payload::jsonb->>'waitingFor' = 'human'
      AND e.payload::jsonb->>'waitingDetail' IS NOT NULL AND coalesce(e.payload::jsonb->>'stage', '') NOT IN ('review', 'merge')
      AND coalesce(e.payload::jsonb->>'waitingReason', '') <> 'error' AND coalesce(e.payload::jsonb->>'status', '') <> 'blocked') w WHERE n = 1
), ask_tasks AS (SELECT DISTINCT "taskId" id FROM asks),
closers AS (
  SELECT e.seq, e."taskId", e.type, e.ts, e.payload::jsonb p FROM events e JOIN ask_tasks a ON a.id = e."taskId", since
  WHERE e.ts >= since.ts AND (e.type LIKE '%resolved' OR e.type LIKE '%dismissed' OR e.type IN ('ask.withdrawn', 'avatar.decision-missing',
    'avatar.decision-called', 'spend.released', 'spend.fill-reported'))
), msgs AS (
  -- Every message on those tasks: a person's answer (who, when), and what the agent said next (words, for lapse signs).
  SELECT e.seq, e."taskId", e.ts, e.payload::jsonb->'message'->>'role' role, e.payload::jsonb->'message'->>'author' author,
    left(e.payload::jsonb->'message'->>'text', 2000) text
  FROM events e JOIN ask_tasks a ON a.id = e."taskId", since WHERE e.ts >= since.ts AND e.type = 'conversation.message'
), acts AS (
  -- A person acting anywhere in tavya (presence proxy): their messages.
  SELECT e.ts, e.payload::jsonb->'message'->>'author' author FROM events e, since
  WHERE e.ts >= since.ts AND e.type = 'conversation.message' AND e.payload::jsonb->'message'->>'author' LIKE 'user:%'
), device AS (
  -- The person's browser or computer used for the task: the agent's person_browser / use_person_computer calls.
  -- (Matched as text: some activity payloads are not valid jsonb.)
  SELECT e.ts, e."taskId", substring(e.payload FROM '"title":"([^"]*)"') title FROM events e JOIN ask_tasks a ON a.id = e."taskId", since
  WHERE e.ts >= since.ts AND e.type = 'agent.activity' AND e.payload ~ '"phase":"(started|completed)"'
    AND e.payload ~ '"title":"[^"]*(person_browser|use_person_computer)"'
), records AS (
  SELECT 'vault' src, r->>'id' id, r->>'status' status, r->'resolution'->>'by' by, (r->'resolution'->>'at')::bigint at
    FROM kv, jsonb_array_elements(kv.v::jsonb) r WHERE kv.k LIKE 'vault:requests:%'
  UNION ALL SELECT 'permission', v::jsonb->>'id', v::jsonb->>'status', v::jsonb->'resolution'->>'by', (v::jsonb->'resolution'->>'at')::bigint
    FROM kv WHERE k LIKE 'permission:request:%'
  UNION ALL SELECT 'elicitation', v::jsonb->>'id', CASE WHEN v::jsonb ? 'decidedBy' THEN 'decided' END, v::jsonb->>'decidedBy', (v::jsonb->>'decidedAt')::bigint
    FROM kv WHERE k LIKE 'mcp-elicitation:%'
  UNION ALL SELECT 'connection', v::jsonb->>'id', v::jsonb->>'status', CASE WHEN v::jsonb->>'grantedBy' IS NOT NULL THEN v::jsonb->>'grantedBy' END, (v::jsonb->>'updatedAt')::bigint
    FROM kv WHERE k LIKE 'service-connection:%'
  UNION ALL SELECT 'relay', v::jsonb->>'id', v::jsonb->>'status', v::jsonb->>'resolvedBy', (v::jsonb->>'resolvedAt')::bigint
    FROM kv WHERE k LIKE 'relay:request:%'
  UNION ALL SELECT 'spend', id, status, "resolvedBy", coalesce("approvedAt", "updatedAt") FROM payment_spend_requests
)
SELECT json_build_object(
  'since', (SELECT ts FROM since), 'now', (extract(epoch FROM now()) * 1000)::bigint,
  'tasks', (SELECT json_agg(json_build_object('id', t.id, 'num', t.num, 'projectId', t."projectId", 'organizationId', pr."organizationId",
      'parentTaskId', t."parentTaskId", 'createdBy', t."createdBy"))
    FROM tasks t JOIN projects pr ON pr.id = t."projectId"),
  'asks', (SELECT json_agg(json_build_object('seq', seq, 'taskId', "taskId", 'type', type, 'ts', ts, 'payload',
      (SELECT jsonb_object_agg(key, CASE WHEN jsonb_typeof(value) = 'string' THEN to_jsonb(left(value #>> '{}', 4000)) ELSE value END)
        FROM jsonb_each(p) WHERE key IN ('requestId', 'kind', 'mode', 'itemType', 'itemId', 'urgency', 'audience', 'recipients', 'avatarRecipients',
          'connectionId', 'site', 'addSite', 'funding', 'want', 'ask', 'why', 'detail', 'waitingDetail', 'stage', 'expiresInMinutes', 'headline',
          'authorizerRoute', 'avatar', 'ownerUserId', 'amount', 'merchant', 'status', 'item', 'title', 'quiet', 'via', 'cardId'))) ORDER BY seq) FROM asks),
  'closers', (SELECT json_agg(json_build_object('seq', seq, 'taskId', "taskId", 'type', type, 'ts', ts, 'requestId', coalesce(p->>'requestId', p->'subject'->>'id'),
      'action', p->>'action', 'item', p->>'item', 'by', p->>'by') ORDER BY seq) FROM closers),
  'messages', (SELECT json_agg(json_build_object('seq', seq, 'taskId', "taskId", 'ts', ts, 'role', role, 'author', author, 'text', text) ORDER BY seq) FROM msgs),
  'acts', (SELECT json_agg(json_build_object('ts', ts, 'author', author) ORDER BY ts) FROM acts),
  'device', (SELECT json_agg(json_build_object('ts', ts, 'taskId', "taskId", 'title', title) ORDER BY ts) FROM device),
  'relayLog', (SELECT json_agg(json_build_object('owner', split_part(k, ':', 3), 'taskId', v::jsonb->>'taskId', 'first', (v::jsonb->>'first')::bigint,
      'last', (v::jsonb->>'last')::bigint, 'connections', (v::jsonb->>'connections')::bigint, 'refused', (v::jsonb->>'refused')::bigint))
    FROM kv WHERE k LIKE 'relay:log:%'),
  'browserLog', (SELECT json_agg(json_build_object('owner', split_part(k, ':', 3), 'ts', (v::jsonb->>'ts')::bigint, 'taskId', v::jsonb->>'taskId',
      'outcome', v::jsonb->>'outcome', 'action', v::jsonb->>'action')) FROM kv WHERE k LIKE 'person-browser:log:%'),
  'records', (SELECT json_agg(json_build_object('src', src, 'id', id, 'status', status, 'by', by, 'at', at)) FROM records WHERE id IS NOT NULL),
  'timeZones', (SELECT json_object_agg("userId", "timeZone") FROM user_preferences WHERE coalesce("timeZone", '') <> ''),
  'devices', (SELECT json_agg(json_build_object('userId', "userId", 'createdAt', "createdAt", 'kind', kind)) FROM push_subscriptions),
  'pushSends', (SELECT json_agg(json_build_object('userId', "userId", 'at', at, 'urgency', urgency, 'kind', kind, 'test', test, 'openedAt', "openedAt",
      'dismissedAt', "dismissedAt", 'outcome', outcome)) FROM push_sends),
  'receipts', (SELECT json_agg(json_build_object('userId', "userId", 'urgency', urgency, 'surface', surface, 'outcome', outcome, 'at', at)) FROM alert_receipts)
);
ROLLBACK;
