/**
 * A task's choice of project data (wiki features/resource-storage § A task
 * chooses its data): for each data resource, all of it at setup (as always),
 * none of it, or these paths. Anything but "all" gives the task that resource
 * on demand: its listing, the paths chosen, and `tavya-data` for the rest.
 *
 * Stored in a task's params as `data`, keyed by resource id:
 * `{ "res_…": "none", "res_…": ["ocr", "mt/2024", "README.md"] }`. A resource
 * it does not name comes whole, unless the resource is itself on demand.
 */
import { credentialResource, snapshotResource } from './resource-drivers.js';
import type { ResourceAttachment } from './types.js';

export type DataChoice = 'all' | 'none' | string[];
export type TaskData = Record<string, DataChoice>;

/** The params field. */
export const TASK_DATA_PARAM = 'data';

/**
 * An agent that creates a task without choosing gets resources up to this size
 * whole and larger ones on demand. A wrong "none" costs the child one
 * `tavya-data get` of what it needs; a wrong "all" of a large resource costs
 * its whole restore (a 204 GB resource: ~18 minutes and ~8.5k storage requests
 * per sub-task) and may not fit its disk. Decimal, as sizes are shown
 * (`dataBytes`): "over 1 GB" means what it says.
 */
export const AGENT_TASK_WHOLE_DATA_MAX_BYTES = 1e9;

/** `params.data` as create_task and create_sub_task describe it to agents. */
export const TASK_DATA_TOOL_TEXT = '"data" chooses what the task gets of each data resource (by name): "all", "none" (on demand: its agent fetches '
  + 'what it needs with tavya-data get), or the paths to fetch at setup, e.g. {"corpus": ["texts/vol2", "texts/index.json"]} (the rest on '
  + `demand; a part fetched only in part is read-only). Left out, a task an agent creates gets resources over ${dataBytes(AGENT_TASK_WHOLE_DATA_MAX_BYTES)} `
  + 'as "none" and smaller ones "all": give a small task only the data it needs. The result lists what it gets of each.';

/** Whether a task can choose how much of a resource it gets: a folder of data
 * saved as snapshots (a single file or a secret always comes as it is). */
export function choosableResource(attachment: ResourceAttachment): boolean {
  return snapshotResource(attachment) && !credentialResource(attachment) && attachment.target.kind === 'path'
    && attachment.source.shape !== 'file';
}

/** A path inside a resource, as a choice or `tavya-data get` names it:
 * relative, normalized, no `..`. Undefined when it is not one. */
export function dataPath(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const parts = value.trim().replace(/\\/g, '/').split('/').filter((part) => part && part !== '.');
  if (!parts.length || parts.some((part) => part === '..' || /[\0\n\r]/.test(part) || part.length > 255)) return undefined;
  return parts.join('/');
}

/** One resource's choice, read leniently from stored params (undefined: none made). */
export function dataChoiceOf(params: Record<string, unknown> | undefined, attachmentId: string): DataChoice | undefined {
  const data = params?.[TASK_DATA_PARAM];
  if (!data || typeof data !== 'object' || Array.isArray(data)) return undefined;
  const value = (data as Record<string, unknown>)[attachmentId];
  if (value === 'all' || value === 'none') return value;
  if (Array.isArray(value)) return [...new Set(value.map(dataPath).filter((entry): entry is string => !!entry))].sort();
  return undefined;
}

/** Whether a task with this choice gets the resource on demand. */
export function onDemandChoice(choice: DataChoice | undefined): boolean {
  return choice !== undefined && choice !== 'all';
}

export class TaskDataError extends Error {}

/**
 * A `data` value as a caller wrote it (resources by name or id), checked and
 * keyed by id. Refuses a resource the project lacks, one that cannot be
 * chosen, and a value that is not "all", "none" or a list of paths.
 */
export function normalizeTaskData(raw: unknown, attachments: ResourceAttachment[]): TaskData | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw))
    throw new TaskDataError('data must map each resource (its name or id) to "all", "none" or a list of paths');
  const choosable = attachments.filter(choosableResource);
  const known = () => choosable.map((attachment) => attachment.name).join(', ') || 'none';
  const out: TaskData = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const attachment = attachments.find((candidate) => candidate.id === key) ?? attachments.find((candidate) => candidate.name === key);
    if (!attachment) throw new TaskDataError(`data: this project has no resource "${key}" (its data resources: ${known()})`);
    if (!choosableResource(attachment)) throw new TaskDataError(`data: "${attachment.name}" always comes whole (only folders of data can be chosen)`);
    if (value === 'all' || value === 'none') { out[attachment.id] = value; continue; }
    if (!Array.isArray(value)) throw new TaskDataError(`data.${attachment.name} must be "all", "none" or a list of paths inside it`);
    const paths: string[] = [];
    for (const entry of value) {
      const clean = dataPath(entry);
      if (!clean) throw new TaskDataError(`data.${attachment.name}: ${JSON.stringify(entry)} is not a path inside the resource`);
      paths.push(clean);
    }
    // A path inside another chosen path adds nothing.
    const sorted = [...new Set(paths)].sort();
    out[attachment.id] = sorted.length ? sorted.filter((entry) => !sorted.some((other) => other !== entry && entry.startsWith(`${other}/`))) : 'none';
  }
  return Object.keys(out).length ? out : undefined;
}

/** What an agent's task gets of each resource it did not choose for (see
 * {@link AGENT_TASK_WHOLE_DATA_MAX_BYTES}): `bytes` is each resource's size. */
export function agentDefaultData(attachments: ResourceAttachment[], chosen: TaskData | undefined,
  bytes: (attachment: ResourceAttachment) => number): { data: TaskData | undefined; defaulted: string[] } {
  const data: TaskData = { ...chosen };
  const defaulted: string[] = [];
  for (const attachment of attachments.filter(choosableResource)) {
    if (Object.hasOwn(data, attachment.id)) continue;
    data[attachment.id] = !attachment.onDemand && bytes(attachment) <= AGENT_TASK_WHOLE_DATA_MAX_BYTES ? 'all' : 'none';
    defaulted.push(attachment.id);
  }
  return { data: Object.keys(data).length ? data : undefined, defaulted };
}

/** A choice in words: "all", "none", "ocr, mt/2024". */
export function choiceText(choice: DataChoice): string {
  return typeof choice === 'string' ? choice : choice.join(', ');
}

/** One line per resource a task chose for, as create_task and create_sub_task
 * report them: `raw_data: none (204 GB, default for agent-created tasks)`. */
export function describeTaskData(attachments: ResourceAttachment[], data: TaskData | undefined, defaulted: string[],
  bytes: (attachment: ResourceAttachment) => number): string[] {
  const lines: string[] = [];
  for (const attachment of attachments.filter(choosableResource)) {
    const choice = data?.[attachment.id] ?? (attachment.onDemand ? 'none' : 'all');
    const notes = [dataBytes(bytes(attachment)), ...(defaulted.includes(attachment.id) ? ['default for agent-created tasks'] : [])];
    lines.push(`${attachment.name}: ${choiceText(choice)} (${notes.join(', ')})`);
  }
  return lines;
}

/** Bytes as people read them (decimal units, as `tavya-data` prints them). */
export function dataBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = Math.max(0, bytes); let unit = 0;
  while (value >= 1000 && unit < units.length - 1) { value /= 1000; unit++; }
  return `${unit ? value.toFixed(value < 10 ? 1 : 0).replace(/\.0$/, '') : value} ${units[unit]}`;
}
