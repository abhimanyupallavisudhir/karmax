// A task's max price is only what someone set (owner, 2026-12-07; wiki
// features/compute-routing § Max price): never the price a form showed. These
// cover who set it, and the one-time clean-up of the prices that were only
// the shown one (pramana #230: an armed fork whose shown $0.332/h could never
// be met once its project's data grew to 204 GB).
import { describe, expect, it } from 'vitest';
import { QUOTED_MAX_PRICE_SINCE, maxPriceSetter, pricesSeen, quotedMaxPrices, withoutMaxPrice, type MaxPriceRow } from '../src/domain/computer.js';
import { childPriceBy } from '../src/platform/agent-params.js';
import { storeBackends } from './helpers/store-backends.js';

const since = QUOTED_MAX_PRICE_SINCE;
const person = { kind: 'user', userId: 'u1' };
const agent = { kind: 'task-agent', taskId: 'parent', role: 'do' };
const who = { by: 'user:u2', label: 'Bea', at: 5 };

describe('who set a max price', () => {
  it('keeps the setter while the price is unchanged, names the editor of a new one, and has none without a price', () => {
    const before = { price: 100_000, setter: { by: 'user:u1', label: 'Ann', at: 1 } };
    expect(maxPriceSetter(before, 100_000, who)).toEqual(before.setter);
    expect(maxPriceSetter(before, 120_000, who)).toEqual(who);
    expect(maxPriceSetter(before, undefined, who)).toBeUndefined();
    expect(maxPriceSetter(undefined, 90_000, who)).toEqual(who);
    // A price nobody is recorded for stays unattributed while it is unchanged.
    expect(maxPriceSetter({ price: 100_000 }, 100_000, who)).toBeUndefined();
  });

  it('gives a sub-task its parent\'s setter for the parent\'s price, else the one who chose another', () => {
    const parent = { computer: { cpu: 4, maxPriceMicrosPerHour: 100_000 }, _maxPriceBy: { by: 'user:u1', label: 'Ann', at: 1 } };
    expect(childPriceBy(parent, { cpu: 4, maxPriceMicrosPerHour: 100_000 }, who)).toEqual(parent._maxPriceBy);
    expect(childPriceBy(parent, { cpu: 4, maxPriceMicrosPerHour: 50_000 }, who)).toEqual(who);
    expect(childPriceBy(parent, { cpu: 4 }, who)).toBeUndefined();
  });
});

describe('which stored max prices were only the shown price', () => {
  const row = (id: string, over: Partial<MaxPriceRow> = {}, price: number | null = 332_000): MaxPriceRow => ({
    id, createdAt: since + 1000, createdBy: person,
    params: { prompt: 'x', ...(price != null ? { computer: { maxPriceMicrosPerHour: price } } : {}) }, ...over });

  it('clears a console person\'s task since the quote shipped, like the armed fork pramana #230', () => {
    // #230: a fork of #137 made in the form, armed on a dependency; its own Computer only the shown price.
    const fork = row('230', { createdAt: Date.UTC(2026, 11, 4, 23, 11), params: { prompt: 'x', computer: { maxPriceMicrosPerHour: 332_000 },
      triggers: [{ kind: 'dependency', tasks: ['task_x'] }], triggerState: 'armed', 'agent:do': { resumeFrom: { taskId: 'task_137', role: 'do' } } } });
    const own = row('own', {}, 0);
    const sized = row('sized', { params: { computer: { cpu: 8, diskGb: 70, maxPriceMicrosPerHour: 332_000 } } });
    expect(quotedMaxPrices([fork, own, sized])).toEqual(new Map([['230', 332_000], ['own', 0], ['sized', 332_000]]));
  });

  it('leaves every price the quote could not have set', () => {
    const rows = [
      row('before', { createdAt: since - 1 }),
      row('cli', { createdVia: { kind: 'cli', grantId: 'g', name: 'laptop' } }),
      row('agent', { createdBy: agent }),
      row('recorded', { params: { computer: { maxPriceMicrosPerHour: 332_000 }, _maxPriceBy: who } }),
      row('none', {}, null),
    ];
    expect(quotedMaxPrices(rows)).toEqual(new Map());
  });

  it('clears the copies its sub-tasks took of a cleared price, to any depth, and nothing else', () => {
    const rows = [
      row('p'),
      row('child', { parentTaskId: 'p', createdBy: agent }),
      row('grandchild', { parentTaskId: 'child', createdBy: agent }),
      row('chose', { parentTaskId: 'p', createdBy: agent }, 500_000),
      row('kept-parent', { createdBy: agent }),
      row('child-of-kept', { parentTaskId: 'kept-parent', createdBy: agent }),
    ];
    expect([...quotedMaxPrices(rows).keys()].sort()).toEqual(['child', 'grandchild', 'p']);
  });

  it('leaves a price changed since creation — #1297\'s Allow or Run on, an edit — that its events show', () => {
    // #230 stopped at $0.332/h, then its owner pressed "Allow $0.352/h": the price is theirs.
    const allowed = row('allowed', {}, 352_000);
    const unchanged = row('unchanged');
    const seen: Record<string, number[]> = {
      allowed: pricesSeen("This task's max price, $0.332/h, is below every computer that can take it: the cheapest is Hetzner (tavya's) at $0.352/h."),
      unchanged: pricesSeen('Every computer this task can use at up to $0.332/h is full (Hetzner (tavya\'s): $0.352/h, above $0.332/h).'),
    };
    const child = row('child', { parentTaskId: 'allowed', createdBy: agent }, 352_000);
    expect(quotedMaxPrices([allowed, unchanged, child], since, (id) => seen[id] ?? [])).toEqual(new Map([['unchanged', 332_000]]));
  });

  it('reads the max price a task\'s recorded text names, and nothing else', () => {
    expect(pricesSeen("This task's max price, $0.332/h, is below every computer that can take it: the cheapest is Hetzner (tavya's) at $0.352/h "
      + "(…). Run on Google Cloud (tavya's) at $0.536/h to start now, or allow $0.352/h to wait for Hetzner (tavya's).")).toEqual([332_000]);
    expect(pricesSeen('Its max price ($0.1/h) is below every computer that can take it.')).toEqual([100_000]);
    expect(pricesSeen('Every computer this task can use at up to $0.085/h is full (AWS: $0.19/h, above $0.085/h).')).toEqual([85_000, 85_000]);
    expect(pricesSeen('Waiting for a machine: cheapest that fits at $0.2/h')).toEqual([]);
  });

  it('drops the price and only the price from a Computer', () => {
    expect(withoutMaxPrice({ cpu: 8, maxPriceMicrosPerHour: 1 })).toEqual({ cpu: 8 });
    expect(withoutMaxPrice({ maxPriceMicrosPerHour: 1 })).toBeUndefined();
  });
});

describe.each(storeBackends)('the one-time clean-up ($name)', ({ open }) => {
  it('clears quoted max prices, keeps the rest, and records each in the audit log', async () => {
    const store = await open({ hosted: true });
    const p = await store.createProject(`Max price ${Math.random()}`, { worldProvider: 'any' });
    await store.setOrganizationMembership(p.organizationId ?? 'org_personal', 'u1', 'member');
    const make = (title: string, params: Record<string, unknown>, extra: Record<string, unknown> = {}) => store.createTask({
      projectId: p.id, title, workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: title, ...params }, createdBy: person as never, ...extra } as never);
    const older = await make('older', { computer: { maxPriceMicrosPerHour: 90_000 } });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const from = Date.now();
    const fork = await make('fork', { computer: { maxPriceMicrosPerHour: 332_000 }, triggers: [{ kind: 'dependency', tasks: [older.id] }] });
    const sized = await make('sized', { computer: { cpu: 8, maxPriceMicrosPerHour: 332_000 } });
    const child = await make('child', { computer: { cpu: 8, maxPriceMicrosPerHour: 332_000 } }, { parentTaskId: sized.id, createdBy: { kind: 'task-agent', taskId: sized.id, role: 'do' } });
    const typedLater = await make('recorded', { computer: { maxPriceMicrosPerHour: 200_000 }, _maxPriceBy: who });
    // Stopped at the shown $0.332/h, then raised with "Allow $0.352/h" (#1297): kept.
    const allowed = await make('allowed', { computer: { maxPriceMicrosPerHour: 352_000 } });
    await store.appendEvent({ taskId: allowed.id, type: 'view.updated', ts: Date.now(), payload: { error:
      "This task's max price, $0.332/h, is below every computer that can take it: the cheapest is Hetzner (tavya's) at $0.352/h." } });
    // Waited at its own, unchanged price: cleared.
    await store.appendEvent({ taskId: fork.id, type: 'world.routed', ts: Date.now(), payload: { reason:
      'Every computer this task can use at up to $0.332/h is full', rejected: [{ provider: 'hetzner', reason: '$0.352/h, above $0.332/h' }] } });
    const viaCli = await make('cli', { computer: { maxPriceMicrosPerHour: 100_000 } }, { createdVia: { kind: 'cli', grantId: 'g', name: 'laptop' } });

    const cleared = await store.clearQuotedMaxPrices(from);
    expect(Object.fromEntries(cleared)).toEqual({ [child.id]: 332_000, [fork.id]: 332_000, [sized.id]: 332_000 });
    const params = async (id: string) => (await store.getTask(id))!.params;
    expect((await params(fork.id)).computer ?? undefined).toBeUndefined();
    expect((await params(fork.id)).triggers).toEqual([{ kind: 'dependency', tasks: [older.id] }]);
    expect((await params(sized.id)).computer).toEqual({ cpu: 8 });
    expect((await params(child.id)).computer).toEqual({ cpu: 8 });
    expect((await params(older.id)).computer).toEqual({ maxPriceMicrosPerHour: 90_000 });
    expect((await params(typedLater.id)).computer).toEqual({ maxPriceMicrosPerHour: 200_000 });
    expect((await params(viaCli.id)).computer).toEqual({ maxPriceMicrosPerHour: 100_000 });
    expect((await params(allowed.id)).computer).toEqual({ maxPriceMicrosPerHour: 352_000 });
    const audit = await store.auditRecentByActionPrefix('task.max-price.cleared');
    expect(audit.map((entry) => (typeof entry.detail === "string" ? JSON.parse(entry.detail) : entry.detail)).sort((a, b) => a.taskId.localeCompare(b.taskId)))
      .toEqual([fork.id, sized.id, child.id].sort().map((taskId) => ({ taskId, maxPriceMicrosPerHour: 332_000 })));
    // Again: nothing left to clear.
    expect((await store.clearQuotedMaxPrices(from)).size).toBe(0);
    await store.close();
  });
});

describe.each(storeBackends)('a max price as a Task default ($name)', ({ open }) => {
  it('is every task\'s unless its project or the task sets its own', async () => {
    const { saveOrganizationComputer, saveProjectComputer, computerDefaults } = await import('../src/platform/computer-settings.js');
    const store = await open();
    const p = await store.createProject(`Default price ${Math.random()}`, {});
    const organizationId = p.organizationId ?? 'org_personal';
    await saveOrganizationComputer(store, organizationId, { maxPriceMicrosPerHour: 300_000 }, { hosted: false });
    expect((await store.effectiveProjectConfig((await store.getProject(p.id))!)).maxPriceMicrosPerHour).toBe(300_000);
    await saveProjectComputer(store, (await store.getProject(p.id))!, { maxPriceMicrosPerHour: 100_000 }, { hosted: false });
    const project = (await store.getProject(p.id))!;
    expect((await store.effectiveProjectConfig(project)).maxPriceMicrosPerHour).toBe(100_000);
    expect((await computerDefaults(store, organizationId, project)).project).toMatchObject({
      own: { maxPriceMicrosPerHour: 100_000 }, inherited: { maxPriceMicrosPerHour: 300_000 } });
    // Cleared on the project: the organization's again; cleared there: none.
    await saveProjectComputer(store, project, {}, { hosted: false });
    expect((await store.effectiveProjectConfig((await store.getProject(p.id))!)).maxPriceMicrosPerHour).toBe(300_000);
    await saveOrganizationComputer(store, organizationId, {}, { hosted: false });
    expect((await store.effectiveProjectConfig((await store.getProject(p.id))!)).maxPriceMicrosPerHour).toBeUndefined();
    await store.close();
  });
});
