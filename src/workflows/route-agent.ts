import { patched } from '@temporalio/workflow';
import type { AgentSpec } from './contract.js';

/** Patch: a route's agent that forks someone without naming a provider is kept. */
export const ROUTE_FORK_WITHOUT_PROVIDER = 'route-fork-without-provider-v1';

/**
 * The agent spec a Responder route or a Review layer calls its agent in with,
 * or undefined for the role's default agent. A spec naming a provider is that
 * agent; one that only forks someone (`resumeFrom`, no provider: the project's
 * default agent — as the project's authorized agent's routes are, wiki features/avatars §
 * The judge) is that fork, so it acts for the authorized agent it forks. Executions from
 * before the patch dropped such a spec, fork and all (task #1137).
 */
export function routeAgentSpec(spec: Partial<AgentSpec>): AgentSpec | undefined {
  if (spec.provider) return { ...spec, provider: spec.provider } as AgentSpec;
  if (spec.resumeFrom?.taskId && patched(ROUTE_FORK_WITHOUT_PROVIDER)) return spec as AgentSpec;
  return undefined;
}
