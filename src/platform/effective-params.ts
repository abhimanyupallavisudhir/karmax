import { isDeepStrictEqual } from 'node:util';
import type { AgentSpec, FieldSpec, TaskInput } from '../domain/types.js';
import type { WorkflowManifest } from '../contrib/manifests.js';
import { computerOf, type ComputerSpec } from '../domain/computer.js';
import type { ValueMap } from './params.js';

/**
 * What a task's run actually uses, field by field, and where each value comes
 * from (GET /api/tasks/:id/params → `effective`; the Parameters tab). A started
 * task's values are its run's, recorded when it first started (`basis:
 * 'start'`) and kept by every later run of it: a default changed since does
 * not reach it, so such a value says what the defaults give now instead
 * (`source: 'start'`, `now`). A task not started
 * yet, or one whose start record is gone, shows what it would get now.
 */

/** Where a value comes from: the task's own, its project's Task defaults, its
 *  organization's, the built-in default (a field's, the repository's branch, a
 *  hosted policy), or its run's start when the defaults have changed since. */
export type ParamSource = 'task' | 'project' | 'organization' | 'default' | 'start';

export interface EffectiveParam {
  /** The value the run uses (absent: the field has none). */
  value?: unknown;
  source: ParamSource;
  /** Only with `source: 'start'`: what the defaults would give a task starting now. */
  now?: { value?: unknown; source: Exclude<ParamSource, 'start'> };
}

export interface EffectiveTaskParams {
  /** start: the run's values, recorded at its start; now: what it would get now. */
  basis: 'start' | 'now';
  fields: Record<string, EffectiveParam>;
}

/** The start record a task keeps (kv `task-start-params:<id>`, domain/task-start.ts):
 *  its first run's field values as `inputParamValues` read them from its input. */
export { startParamsKey } from '../domain/task-start.js';

/** An empty value at a layer means "not set here" (params.ts `pick`). */
export function isSet(value: unknown): boolean {
  return !(value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0));
}

/**
 * The field values a run's input carries, by each field's `bind` — the
 * inverse of `assembleTaskInput`. The prompt is left out: it is the task's own
 * and the start of its conversation. `multiPr` reads as the run reads it: a
 * switch, off when absent.
 */
export function inputParamValues(manifest: WorkflowManifest, input: TaskInput): ValueMap {
  const out: ValueMap = {};
  for (const field of manifest.params) {
    const value = fieldValue(field, input);
    if (value !== undefined) out[field.name] = value;
  }
  return out;
}

function fieldValue(field: FieldSpec, input: TaskInput): unknown {
  const project = (input.project ?? {}) as unknown as Record<string, unknown>;
  switch (field.bind) {
    case 'top': return (input as unknown as Record<string, unknown>)[field.name];
    case 'project': return field.name === 'multiPr' ? project.multiPr === true : project[field.name];
    case 'computer': return computerOf(input.project);
    case 'profile': return field.role ? input.agents?.[field.role as keyof NonNullable<TaskInput['agents']>] : undefined;
    case 'confirm': return input.confirm;
    case 'responder': return input.responder;
    default: return undefined;
  }
}

/** What decides a value's source: the task's own values, the project's and
 *  the organization's Task defaults rows, and what a task would get now. */
export interface SourceLayers {
  own: ValueMap;
  project: ValueMap;
  organization: ValueMap;
  /** Every field as a task resolving now would get it (resolveTaskParams). */
  now: ValueMap;
  /** Sources decided elsewhere than the settings rows: agents (Agent profiles), the Computer (execution policy). */
  sources?: Record<string, Exclude<ParamSource, 'start'>>;
}

/** The source of `field`'s value now, from the layers that set it. A layer's
 *  value the platform overrode (a hosted remote policy) is no longer its. */
export function nowSource(field: FieldSpec, layers: SourceLayers): Exclude<ParamSource, 'start'> {
  const decided = layers.sources?.[field.name];
  if (decided) return decided;
  if (isSet(layers.own[field.name])) return 'task';
  const now = layers.now[field.name];
  for (const [layer, values] of [['project', layers.project], ['organization', layers.organization]] as const) {
    if (!isSet(values[field.name])) continue;
    return field.type === 'agent' || field.type === 'computer' || sameValue(field, values[field.name], now) ? layer : 'default';
  }
  return 'default';
}

/**
 * Each field's effective value and source. `run`: the run's values (from its
 * start record) — absent for a task not started or whose record is gone, which
 * then shows what it would get now. A field the run still takes edits for
 * (`editable`) is the task's own once it is edited, like any own value.
 */
export function effectiveParams(manifest: WorkflowManifest, layers: SourceLayers, run?: ValueMap): EffectiveTaskParams {
  const fields: Record<string, EffectiveParam> = {};
  for (const field of manifest.params) {
    const source = nowSource(field, layers);
    const now = layers.now[field.name];
    if (!run || source === 'task' || field.bind === 'prompt') {
      fields[field.name] = { ...(isSet(now) ? { value: now } : {}), source };
      continue;
    }
    const value = run[field.name];
    const shown = isSet(value) ? { value } : {};
    fields[field.name] = sameValue(field, value, now ?? field.default)
      ? { ...shown, source }
      : { ...shown, source: 'start', now: { ...(isSet(now) ? { value: now } : {}), source } };
  }
  return { basis: run ? 'start' : 'now', fields };
}

/** Whether two values of `field` are the same setting: an agent by its
 *  harness and model, a computer by what it sets, anything else exactly. */
export function sameValue(field: FieldSpec, a: unknown, b: unknown): boolean {
  if (field.type === 'agent') {
    const left = (a ?? {}) as Partial<AgentSpec>;
    const right = (b ?? {}) as Partial<AgentSpec>;
    return (left.provider ?? undefined) === (right.provider ?? undefined) && (left.model ?? undefined) === (right.model ?? undefined);
  }
  if (field.type === 'computer') return isDeepStrictEqual(clean(a as ComputerSpec), clean(b as ComputerSpec));
  if (!isSet(a) && !isSet(b)) return true;
  return isDeepStrictEqual(clean(a), clean(b));
}

/** A value without its undefined keys (stored JSON has none). */
function clean(value: unknown): unknown {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}
