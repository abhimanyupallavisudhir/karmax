-- #1546: what the push replay (scripts/push-replay.ts) needs about one person's
-- last 7 days, read-only, as one JSON document. psql -v user=<user id> -v days=7.
-- It holds ids, times and the asks' payloads: keep the output private.
WITH orgs AS (
  SELECT "organizationId" id FROM organization_memberships WHERE "userId" = :'user'
), projects_ AS (
  SELECT p.id, p."organizationId" FROM projects p JOIN orgs ON orgs.id = p."organizationId"
), since AS (SELECT (extract(epoch FROM now()) * 1000 - :days * 86400000)::bigint AS ts),
ev AS (
  SELECT e.seq, e."taskId", e.type, e.ts, e.payload::jsonb p,
    lag(coalesce(e.payload::jsonb->>'waitingFor', '') || '/' || coalesce(e.payload::jsonb->>'status', '') || '/' || coalesce(e.payload::jsonb->>'stage', ''))
      OVER (PARTITION BY e."taskId", e.type ORDER BY e.seq) prev
  FROM events e JOIN tasks t ON t.id = e."taskId" JOIN projects_ pr ON pr.id = t."projectId", since
  WHERE e.ts >= since.ts AND (e.type IN ('task.escalated', 'task.mentioned', 'view.updated', 'connection.requested', 'mcp.elicitation-requested', 'ask.withdrawn')
    OR e.type LIKE '%approval-requested' OR e.type LIKE '%resolved' OR e.type LIKE '%review-requested')
), kept AS (
  SELECT seq, "taskId", type, ts, (SELECT jsonb_object_agg(key, CASE WHEN jsonb_typeof(value) = 'string' THEN to_jsonb(left(value #>> '{}', 300)) ELSE value END)
    FROM jsonb_each(p) WHERE key IN ('audience', 'recipients', 'urgency', 'ask', 'waitingFor', 'waitingDetail', 'waitingUntil', 'status', 'stage', 'requestId',
      'toolkit', 'mode', 'connectionId', 'itemType', 'ownerProjectId', 'detail', 'text', 'by', 'reason', 'decision', 'outcome', 'itemId', 'how')) payload
  FROM ev WHERE type <> 'view.updated' OR prev IS DISTINCT FROM coalesce(p->>'waitingFor', '') || '/' || coalesce(p->>'status', '') || '/' || coalesce(p->>'stage', '')
), acts AS (
  -- The person acting in tavya (a message, a decision, a vote, a stop): they were at a page then.
  SELECT e.ts, e."taskId" FROM events e, since WHERE e.ts >= since.ts AND e.payload LIKE '%' || :'user' || '%'
    AND (e.type IN ('conversation.message', 'task.cancel-requested', 'task.transition-requested', 'task.confirmation-voted') OR e.type LIKE '%resolved')
)
SELECT json_build_object(
  'user', :'user', 'since', (SELECT ts FROM since),
  'organizations', (SELECT json_agg(id) FROM orgs),
  'projects', (SELECT json_agg(json_build_object('id', id, 'organizationId', "organizationId")) FROM projects_),
  'tasks', (SELECT json_agg(json_build_object('id', t.id, 'projectId', t."projectId", 'num', t.num, 'parentTaskId', t."parentTaskId", 'createdBy', t."createdBy"::json))
    FROM tasks t JOIN projects_ pr ON pr.id = t."projectId"),
  'events', (SELECT json_agg(json_build_object('seq', seq, 'taskId', "taskId", 'type', type, 'ts', ts, 'payload', payload) ORDER BY seq) FROM kept),
  'activity', (SELECT json_agg(json_build_object('ts', ts, 'taskId', "taskId") ORDER BY ts) FROM acts)
);
