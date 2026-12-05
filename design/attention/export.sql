-- One organization's rows for scripts/attention-from-export.ts (read-only): the
-- events that raise and answer touches over the last 37 days (30 recorded, 7 to
-- learn what each task waited on), its projects and tasks, the request records
-- that say who decided, and "you" to-do items (names live in the identity database). On the production host:
--   ssh … "sudo -n docker exec -i karmax-postgresql-1 psql -U temporal -d karmax -At" < export.sql > attention-export.json
\set O 'org_personal'
WITH p AS (SELECT id FROM projects WHERE COALESCE("organizationId", 'org_personal') = :'O'),
t AS (SELECT id FROM tasks WHERE "projectId" IN (SELECT id FROM p)),
since AS (SELECT (extract(epoch FROM now()) * 1000)::bigint - 37::bigint * 86400000 AS ts)
SELECT json_build_object(
 'exportedAt', (extract(epoch FROM now()) * 1000)::bigint,
 'organizationId', :'O',
 'projects', (SELECT json_agg(json_build_object('id', id, 'organizationId', "organizationId", 'name', name, 'createdAt', "createdAt", 'config', '{}', 'ord', ord))
   FROM projects WHERE id IN (SELECT id FROM p)),
 'tasks', (SELECT json_agg(json_build_object('id', id, 'projectId', "projectId", 'listId', "listId", 'title', title, 'workflow', workflow,
   'workflowVersion', "workflowVersion", 'createdAt', "createdAt", 'ord', ord, 'completedAt', "completedAt", 'num', num, 'parentTaskId', "parentTaskId",
   -- Only what the record reads of params: whether it is a conversation, and who reviews it.
   'params', json_strip_nulls(json_build_object('computer', params::json->'computer', 'coordinator', params::json->'coordinator', 'confirm', params::json->'confirm'))::text))
   FROM tasks WHERE id IN (SELECT id FROM t)),
 'events', (SELECT json_agg(json_build_object('seq', seq, 'taskId', "taskId", 'type', type, 'ts', ts, 'payload', payload) ORDER BY seq) FROM events
   WHERE "taskId" IN (SELECT id FROM t) AND ts >= (SELECT ts FROM since) AND type IN ('view.updated', 'conversation.message', 'task.transition-requested',
   'task.confirmation-voted', 'review.updated', 'permission.approval-requested', 'authorization.approval-requested', 'credential.approval-requested',
   'repository-access.approval-requested', 'mcp.elicitation-requested', 'connection.requested', 'spend.approval-requested', 'permission.approval-resolved',
   'authorization.approval-resolved', 'credential.approval-resolved', 'repository-access.approval-resolved', 'mcp.elicitation-resolved',
   'connection.resolved', 'spend.approval-resolved')),
 -- Request records (who decided): permission, authorization, vault, repository access, app connections, MCP questions.
 'kv', (SELECT json_agg(json_build_object('k', k, 'v', v)) FROM kv WHERE k LIKE 'permission:request:' || :'O' || ':%'
   OR k = 'authorization:requests:' || :'O' OR k = 'vault:requests:' || :'O' OR k LIKE 'repository-access:request:' || :'O' || ':%'
   OR (k LIKE 'service-connection:%' AND v::json->>'organizationId' = :'O') OR (k LIKE 'mcp-elicitation:%' AND v::json->>'organizationId' = :'O')),
 'spend', (SELECT json_agg(s) FROM payment_spend_requests s WHERE "taskId" IN (SELECT id FROM t)),
 'todos', (SELECT json_agg(json_build_object('taskId', "taskId", 'id', id, 'text', text, 'owner', owner, 'done', done, 'doneBy', "doneBy", 'doneAt', "doneAt",
   'createdBy', "createdBy", 'createdAt', "createdAt", 'updatedAt', "updatedAt", 'deletedAt', "deletedAt")) FROM task_todos WHERE "taskId" IN (SELECT id FROM t) AND owner = 'you')
);
