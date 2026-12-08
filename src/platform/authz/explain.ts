/**
 * A decision in words, for the one who asked (`GET /api/authorization/explain`,
 * the `explain_authorization` tool, and every refusal the engine gives).
 *
 * Rules write their steps with references — `{user:<id>}`, `{task:<id>}`,
 * `{project:<id>}`, `{organization:<id>}`, `{avatar:<id>}` — and this fills
 * them in as the reader may see them: a person by name; a task, project or
 * authorized agent only when the reader may read it, else "a task you can't see"
 * (the #1102 rule: a refusal never reveals a resource its reader can't see).
 */
import type { Decision } from './decision.js';
import type { AuthorizationEngine } from './engine.js';
import type { Principal } from './principal.js';

const REF = /\{(user|task|project|organization|avatar):([^}]+)\}/g;

/** Fill in a step's references as `reader` may see them. */
export async function renderText(engine: AuthorizationEngine, reader: Principal | undefined, text: string): Promise<string> {
  const store = engine.store;
  const refs = [...text.matchAll(REF)];
  if (!refs.length) return text;
  const seen = new Map<string, string>();
  for (const [whole, kind, id] of refs) {
    if (seen.has(whole) || !id) continue;
    seen.set(whole, await name(engine, reader, kind!, id, store));
  }
  return text.replace(REF, (whole) => seen.get(whole) ?? whole);
}

async function readable(engine: AuthorizationEngine, reader: Principal | undefined, capability: string,
  scope: { projectId?: string; taskId?: string; organizationId?: string }): Promise<boolean> {
  if (!reader?.bearer) return false;
  return engine.can(reader.bearer, capability, scope).catch(() => false);
}

async function name(engine: AuthorizationEngine, reader: Principal | undefined, kind: string, id: string,
  store: AuthorizationEngine['store']): Promise<string> {
  if (!store) return kind === 'user' ? 'a person' : `a ${kind}`;
  switch (kind) {
    case 'user':
      if (reader?.person === id && reader.kind === 'person') return 'you';
      return (await store.userDisplayName(id).catch(() => undefined)) ?? 'a person';
    case 'organization': {
      const organization = await store.getOrganization(id).catch(() => undefined);
      return organization && await readable(engine, reader, 'organization:read', { organizationId: id }) ? organization.name : 'an organization you can\'t see';
    }
    case 'project': {
      const project = await store.getProject(id).catch(() => undefined);
      return project && await readable(engine, reader, 'project:read', { projectId: id }) ? `project ${project.name}` : 'a project you can\'t see';
    }
    case 'task': case 'avatar': {
      const task = await store.getTask(id).catch(() => undefined);
      if (reader?.taskId === id) return kind === 'avatar' ? `Authorized agent ${task?.title ?? id}` : `this task${task?.num != null ? ` (#${task.num})` : ''}`;
      if (!task || !(await readable(engine, reader, 'task:read', { taskId: id }))) return kind === 'avatar' ? 'an authorized agent you can\'t see' : 'a task you can\'t see';
      return kind === 'avatar' ? `Authorized agent ${task.title}` : `Task ${task.num != null ? `#${task.num}` : id}`;
    }
    default: return id;
  }
}

/** The decision path in words: each step, then the outcome and — refused — who can allow it. */
export async function explain(engine: AuthorizationEngine, reader: Principal | undefined, decision: Decision): Promise<{
  allow: boolean; text: string; steps: Array<{ rule: string; ok: boolean; text: string }>; missing?: string; whoCanGrant?: string;
}> {
  const steps = await Promise.all(decision.reasons.map(async (reason) =>
    ({ rule: reason.rule, ok: reason.ok, text: await renderText(engine, reader, reason.text) })));
  const whoCanGrant = decision.allow ? undefined : decision.whoCanGrantText;
  const path = steps.map((s) => s.text).filter(Boolean).join('; ');
  const text = `${capitalize(path)}${path ? ' ' : ''}→ ${decision.allow ? 'allowed' : `refused${whoCanGrant ? `; ${whoCanGrant} can allow it` : ''}`}.`;
  return { allow: decision.allow, text, steps,
    ...(decision.missing && !decision.allow ? { missing: decision.missing.capability ?? decision.missing.text } : {}),
    ...(whoCanGrant ? { whoCanGrant } : {}) };
}

/** A refusal as a 403's message: what failed and who can. */
export async function refusalMessage(engine: AuthorizationEngine, reader: Principal | undefined, decision: Decision): Promise<string> {
  const failed = decision.reasons.filter((reason) => !reason.ok).map((reason) => reason.text).join('; ');
  // A summary may name who can in its own words ("only {grantors} can approve use of …").
  if (decision.summary?.includes('{grantors}') && decision.whoCanGrantText)
    return `${capitalize(await renderText(engine, reader, decision.summary.replace('{grantors}', decision.whoCanGrantText)))}.`;
  const summary = decision.summary?.includes('{grantors}') ? undefined : decision.summary;
  const what = await renderText(engine, reader, summary ?? (failed || decision.missing?.text || 'not allowed'));
  return `${capitalize(what)}.${decision.whoCanGrantText ? ` ${decision.whoCanGrantText} can.` : ''}`.replace('..', '.');
}

const capitalize = (text: string) => text ? text[0]!.toUpperCase() + text.slice(1) : text;
