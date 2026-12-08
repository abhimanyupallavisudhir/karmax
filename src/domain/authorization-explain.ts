/** Shared by both tool surfaces (src/agent/tools.ts, src/platform/mcp.ts). */
/** `my_authorization`'s explain arguments as `/api/authorization/explain`'s query; undefined when none is given. */
export function explainQuery(args: Record<string, unknown> | undefined): string | undefined {
  // `authorized_agent_id` is the documented name; `avatar_id`, its old one, still works.
  const agent = args?.authorized_agent_id ?? args?.avatar_id;
  if (!args || (!args.capability && !agent && !args.request)) return undefined;
  const query = new URLSearchParams();
  if (typeof agent === 'string' && agent) query.set('avatar', agent);
  for (const [arg, param] of [['capability', 'capability'], ['task_id', 'task'], ['project_id', 'projectId'],
    ['request', 'request'], ['verb', 'verb']] as const)
    if (typeof args[arg] === 'string' && args[arg]) query.set(param, String(args[arg]));
  return query.toString();
}
