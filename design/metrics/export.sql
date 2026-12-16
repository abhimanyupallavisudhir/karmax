-- One organization's rows for scripts/metrics-from-export.ts (read-only): what the
-- metrics projector reads over the last 51 days (44 recorded — 30 reported, 14 before them for
-- the thresholds' first comparisons — and 7 to learn each
-- task's state) plus what the attention record reads (design/attention/export.sql),
-- so both run exactly as production will. On the production host:
--   ssh … "sudo -n docker exec -i karmax-postgresql-1 psql -U temporal -d karmax -At" < export.sql > metrics-export.json
\set O 'org_personal'
WITH p AS (SELECT id FROM projects WHERE COALESCE("organizationId", 'org_personal') = :'O'),
t AS (SELECT id FROM tasks WHERE "projectId" IN (SELECT id FROM p)),
since AS (SELECT (extract(epoch FROM now()) * 1000)::bigint - 51::bigint * 86400000 AS ts)
SELECT json_build_object(
 'exportedAt', (extract(epoch FROM now()) * 1000)::bigint,
 'organizationId', :'O',
 'projects', (SELECT json_agg(json_build_object('id', id, 'organizationId', "organizationId", 'name', name, 'createdAt', "createdAt", 'config', '{}',
   'ord', ord, 'coordinator', coordinator)) FROM projects WHERE id IN (SELECT id FROM p)),
 'tasks', (SELECT json_agg(json_build_object('id', id, 'projectId', "projectId", 'listId', "listId", 'title', title, 'workflow', workflow,
   'workflowVersion', "workflowVersion", 'createdAt', "createdAt", 'ord', ord, 'completedAt', "completedAt", 'num', num, 'parentTaskId', "parentTaskId",
   'lastView', json_build_object('pr', "lastView"::json->'pr', 'prs', "lastView"::json->'prs')::text,
   'params', json_strip_nulls(json_build_object('computer', params::json->'computer', 'coordinator', params::json->'coordinator', 'confirm', params::json->'confirm'))::text))
   FROM tasks WHERE id IN (SELECT id FROM t)),
 'events', (SELECT json_agg(json_build_object('seq', seq, 'taskId', "taskId", 'type', type, 'ts', ts, 'payload', payload) ORDER BY seq) FROM events
   WHERE "taskId" IN (SELECT id FROM t) AND ts >= (SELECT ts FROM since) AND type IN (
   -- metrics (src/platform/metrics.ts METRIC_EVENT_TYPES)
   'view.updated', 'world.resized', 'world.hibernated', 'world.auto-sized', 'github.ci.rerun-requested', 'github.ci.target-red', 'github.ci.elsewhere-red',
   'github.ci.repair-requested', 'github.ci.validation-current',
   -- attention (src/platform/attention.ts ATTENTION_EVENT_TYPES)
   'conversation.message', 'task.transition-requested', 'task.confirmation-voted', 'review.updated', 'permission.approval-requested',
   'authorization.approval-requested', 'credential.approval-requested', 'repository-access.approval-requested', 'mcp.elicitation-requested',
   'connection.requested', 'spend.approval-requested', 'permission.approval-resolved', 'authorization.approval-resolved',
   'credential.approval-resolved', 'repository-access.approval-resolved', 'mcp.elicitation-resolved', 'connection.resolved', 'spend.approval-resolved',
   -- setup time (wiki features/metrics § Setup time)
   'setup.ended')),
 -- Setup runs recorded as steps before setup.ended (MetricsLedger.setupHistory): each setup step's first and last event, which is
 -- all the step tables' triggers need to time it again in the replay's store.
 'setupSteps', (SELECT json_agg(json_build_object('seq', e.seq, 'taskId', e."taskId", 'type', e.type, 'ts', e.ts, 'payload', e.payload) ORDER BY e.seq)
   FROM events e WHERE e.seq IN (SELECT s.first FROM agent_steps s JOIN agent_turns u ON u."taskId" = s."taskId" AND u.turn = s.turn
       WHERE u.role = 'setup' AND u."taskId" IN (SELECT id FROM t) AND u."startedAt" >= (SELECT ts FROM since)
     UNION SELECT s.last FROM agent_steps s JOIN agent_turns u ON u."taskId" = s."taskId" AND u.turn = s.turn
       WHERE u.role = 'setup' AND u."taskId" IN (SELECT id FROM t) AND u."startedAt" >= (SELECT ts FROM since))),
 -- Default-branch runs (every delivery is a project event), and releases (installation-wide).
 'projectEvents', (SELECT json_agg(json_build_object('id', id, 'organizationId', "organizationId", 'projectId', "projectId", 'source', source,
   'type', type, 'eventKey', "eventKey", 'occurredAt', "occurredAt", 'receivedAt', "receivedAt", 'origin', origin, 'hops', hops,
   'payload', CASE WHEN type = 'tavya.deployed' THEN json_build_object('revision', payload::json->'revision')::text
     ELSE json_build_object('repository', json_build_object('id', payload::json->'repository'->'id', 'full_name', payload::json->'repository'->'full_name',
       'default_branch', payload::json->'repository'->'default_branch'),
       'workflow_run', json_build_object('id', payload::json->'workflow_run'->'id', 'name', payload::json->'workflow_run'->'name',
       'head_branch', payload::json->'workflow_run'->'head_branch', 'event', payload::json->'workflow_run'->'event',
       'conclusion', payload::json->'workflow_run'->'conclusion', 'updated_at', payload::json->'workflow_run'->'updated_at',
       'created_at', payload::json->'workflow_run'->'created_at', 'head_sha', payload::json->'workflow_run'->'head_sha',
       'html_url', payload::json->'workflow_run'->'html_url'))::text END) ORDER BY "receivedAt")
   FROM project_events WHERE "receivedAt" >= (SELECT ts FROM since)
     AND ((type = 'github.workflow_run.completed' AND "projectId" IN (SELECT id FROM p)) OR type = 'tavya.deployed')),
 'admissions', (SELECT json_agg(a) FROM usage_admissions a WHERE "organizationId" = :'O' AND kind = 'agent' AND "createdAt" >= (SELECT ts FROM since)),
 'usage', (SELECT json_agg(u) FROM usage_events u WHERE "organizationId" = :'O' AND kind IN ('agent.tokens', 'world.active', 'world.disk')
   AND "startedAt" >= (SELECT ts FROM since) - 7::bigint * 86400000),
 -- Request records (who decided), as for the attention export.
 'kv', (SELECT json_agg(json_build_object('k', k, 'v', v)) FROM kv WHERE k LIKE 'permission:request:' || :'O' || ':%'
   OR k = 'authorization:requests:' || :'O' OR k = 'vault:requests:' || :'O' OR k LIKE 'repository-access:request:' || :'O' || ':%'
   OR (k LIKE 'service-connection:%' AND v::json->>'organizationId' = :'O') OR (k LIKE 'mcp-elicitation:%' AND v::json->>'organizationId' = :'O')),
 'spend', (SELECT json_agg(s) FROM payment_spend_requests s WHERE "taskId" IN (SELECT id FROM t)),
 'todos', (SELECT json_agg(json_build_object('taskId', "taskId", 'id', id, 'text', text, 'owner', owner, 'done', done, 'doneBy', "doneBy", 'doneAt', "doneAt",
   'createdBy', "createdBy", 'createdAt', "createdAt", 'updatedAt', "updatedAt", 'deletedAt', "deletedAt")) FROM task_todos WHERE "taskId" IN (SELECT id FROM t) AND owner = 'you')
);
