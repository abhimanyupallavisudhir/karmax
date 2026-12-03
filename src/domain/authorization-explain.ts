/** Shared by both tool surfaces (src/agent/tools.ts, src/platform/mcp.ts). */
/** `my_authorization`'s explain arguments as `/api/authorization/explain`'s query; undefined when none is given. */
export function explainQuery(args: Record<string, unknown> | undefined): string | undefined {
  if (!args?.capability && !args?.avatar_id && !args?.request) return undefined;
  const query = new URLSearchParams();
  for (const [arg, param] of [['capability', 'capability'], ['task_id', 'task'], ['project_id', 'projectId'], ['avatar_id', 'avatar'],
    ['request', 'request'], ['verb', 'verb']] as const)
    if (typeof args[arg] === 'string' && args[arg]) query.set(param, String(args[arg]));
  return query.toString();
}
