/** The platform MCP server's tools for one harness, comma-separated: set for a
 * harness that caps its tool declarations (Antigravity, `harnessTools`); unset,
 * the server lists every tool. */
export const PLATFORM_MCP_TOOLS_ENV = 'KARMAX_MCP_TOOLS';

export function platformMcpTools(env: NodeJS.ProcessEnv = process.env): ReadonlySet<string> | undefined {
  const listed = env[PLATFORM_MCP_TOOLS_ENV];
  return listed ? new Set(listed.split(',').filter(Boolean)) : undefined;
}
