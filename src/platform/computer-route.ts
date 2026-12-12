import { applyComputer, isAnyProvider, isCloudProvider, isComputerless, type ComputerSpec } from '../domain/computer.js';
import type { Project, ProjectConfig } from '../domain/types.js';
import type { Store } from '../store/db.js';
import { ComputeRouter, type RoutePreview, type RouterConnections } from '../world/compute-router.js';
import { setupDataNeed } from '../world/data-disk.js';
import { reachesTavya } from '../world/tavya-reach.js';
import { fillAutoSize, fitAutoFill } from '../world/auto-size.js';

/**
 * The computer quote (wiki features/compute-routing § Quote): where a task
 * would run if it started now and what an hour of it takes from the compute
 * credit. Nothing is reserved: a form shows the quote and starts the task with
 * it (`computerQuote`); at start the route is asked again, and if it now costs
 * more than the quote the start is refused (409) with the new one, so a person
 * has always seen what they start. What it started with becomes the task's
 * price ceiling (Computer.maxPriceMicrosPerHour), which routing, restores and
 * moves keep to: a ceiling, not a pin, because the quoted provider may be full
 * by the time the task gets a machine and a cheaper one may have room.
 */

/** What a person saw: the account and the most an hour of it takes from the credit. */
export interface ComputeQuote { provider: string; priceMicrosPerHour: number }

/** The start was refused: the computer now costs more than the quote. */
export class ComputeQuoteChanged extends Error {
  readonly status = 409;
  constructor(readonly route: RoutePreview, readonly quoted: ComputeQuote) {
    super(`The computer now costs more than shown: ${route.quote ? `up to ${dollars(route.quote.priceMicrosPerHour)} an hour` : 'none fits'}, `
      + `not ${dollars(quoted.priceMicrosPerHour)}. Check the new price and start it again.`);
    this.name = 'ComputeQuoteChanged';
  }
}
const dollars = (micros: number) => `$${(micros / 1e6).toFixed(3).replace(/0$/, '')}`;

/** A quote from a request, or undefined when none was sent. */
export function readQuote(raw: unknown): ComputeQuote | undefined {
  if (raw == null) return undefined;
  const value = raw as Record<string, unknown>;
  const price = Number(value.priceMicrosPerHour);
  if (typeof raw !== 'object' || !Number.isSafeInteger(price) || price < 0)
    throw Object.assign(new Error('computerQuote must be {provider, priceMicrosPerHour} with a whole number of micros'), { status: 400 });
  return { provider: String(value.provider ?? ''), priceMicrosPerHour: price };
}

export interface ComputerRouteDeps {
  store: Store;
  providerConnections?: RouterConnections & object;
  hosted?: boolean;
}

/** The quote for a task of `config` (the effective config: the project's
 * with the task's own Computer over it) in `project`. `task`: an existing
 * task, whose world's provider it stays on when it can. */
export async function computerRoute(deps: ComputerRouteDeps, project: Project, config: Partial<ProjectConfig>,
  task?: { taskId: string; worldKind?: string }): Promise<RoutePreview> {
  const provider = config.worldProvider ?? 'worktree';
  // No computer, or this machine: nothing to route and nothing to pay.
  if (isComputerless(provider) || !isCloudProvider(provider))
    return { provider, funding: 'own', reason: isComputerless(provider) ? 'no computer' : 'this machine', next: [], rejected: [],
      priceMicrosPerHour: 0, quote: { provider, priceMicrosPerHour: 0 } };
  if (!deps.providerConnections || !('list' in deps.providerConnections) || !('managedConnections' in deps.providerConnections))
    return { provider, funding: 'own', reason: 'No computer is connected: connect one under Settings → Computers.', next: [], rejected: [] };
  const organizationId = project.organizationId ?? 'org_personal';
  const tavyaNeed = await reachesTavya(deps.store, project.id);
  const dataNeed = await setupDataNeed(deps.store, project.id, {});
  const more = { ...(tavyaNeed ? { reachesTavya: tavyaNeed } : {}), ...(dataNeed ? { holdsData: dataNeed } : {}) };
  const router = new ComputeRouter(deps.store, deps.providerConnections);
  const prefer = task?.worldKind && isCloudProvider(task.worldKind) && !isAnyProvider(task.worldKind) ? task.worldKind : undefined;
  // Sizes nobody set: Auto's, as a new world (or this task's world) gets them.
  const sized = await fillAutoSize(deps.store, { project, taskId: task?.taskId ?? '', config,
    world: task ? await deps.store.currentWorld(task.taskId) : undefined, limits: () => router.limits(organizationId, provider) });
  const preview = await router.preview(organizationId, sized.config, { more: { ...more, ...(sized.auto ? { auto: sized.auto.dimensions } : {}) },
    ...(prefer ? { prefer } : {}), ...(task ? { taskId: task.taskId, worldId: task.taskId } : {}) });
  if (!sized.auto) return preview;
  // Auto's sizes as the account it would run on gives them (its most, where it allows less).
  const where = isCloudProvider(preview.provider) && !isAnyProvider(preview.provider) ? await router.limits(organizationId, preview.provider) : undefined;
  return { ...preview, auto: fitAutoFill(sized, where).auto! };
}

/** A task's own Computer as it starts with `quote`: refused (409) if its
 * computer now costs more, else with the quote as its ceiling unless it sets
 * one of its own. `base`: its project's effective config. */
export async function quotedComputer(deps: ComputerRouteDeps, project: Project, base: Partial<ProjectConfig>,
  own: ComputerSpec | undefined, quote: ComputeQuote, task?: { taskId: string; worldKind?: string }): Promise<ComputerSpec | undefined> {
  const effective = applyComputer(base, own);
  if (!isCloudProvider(effective.worldProvider)) return own;
  const route = await computerRoute(deps, project, effective, task);
  // Nothing fits at all: the start fails as it would have, saying why.
  if (!route.quote) return own;
  if (route.quote.priceMicrosPerHour > quote.priceMicrosPerHour) throw new ComputeQuoteChanged(route, quote);
  if (effective.maxPriceMicrosPerHour != null) return own;
  return { ...own, maxPriceMicrosPerHour: quote.priceMicrosPerHour };
}
