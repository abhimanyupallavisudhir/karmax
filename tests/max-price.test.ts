// A max price limits a task only when someone set it on purpose (owner,
// 2026-12-18; wiki features/compute-routing § Max price): a person on the task
// form, a Task default, or an agent's create_task/params. Never a price tavya
// worked out, nor a copy onto a fork, attempt or sub-task (pramana #231: a
// price the form had quoted, re-quoted on a resize and kept by a heuristic,
// held a 250 GB task to $0.36/h for two weeks).
import { describe, expect, it } from 'vitest';
import { isMaxPriceSetter, maxPriceSetter, ownMaxPrice, unsetMaxPrices, withoutMaxPrice } from '../src/domain/computer.js';
import { childComputer, childPriceBy } from '../src/platform/agent-params.js';
import { storeBackends } from './helpers/store-backends.js';

const person = { kind: 'user', userId: 'u1' };
const who = { by: 'user:u2', label: 'Bea', at: 5 };
const agent = { by: 'task:task_parent', label: 'Task #12', at: 6 };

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

  it('counts a person or an agent, and nothing else, as a setter', () => {
    expect(isMaxPriceSetter(who)).toBe(true);
    expect(isMaxPriceSetter(agent)).toBe(true);
    for (const value of [undefined, null, {}, { by: '' }, { by: 'auto' }, { by: 'user:' }, 'user:u1'])
      expect(isMaxPriceSetter(value)).toBe(false);
  });

  it('enforces a task\'s own price only with its setter', () => {
    expect(ownMaxPrice({ computer: { maxPriceMicrosPerHour: 200_000 }, _maxPriceBy: who })).toBe(200_000);
    expect(ownMaxPrice({ computer: { maxPriceMicrosPerHour: 200_000 }, _maxPriceBy: agent })).toBe(200_000);
    // #231 as it was: the price the form had quoted, no setter.
    expect(ownMaxPrice({ computer: { cpu: 8, diskGb: 250, maxPriceMicrosPerHour: 357_000 } })).toBeUndefined();
    expect(ownMaxPrice({ computer: { cpu: 8 }, _maxPriceBy: who })).toBeUndefined();
    expect(ownMaxPrice({ computer: { maxPriceMicrosPerHour: 'cheap' }, _maxPriceBy: who })).toBeUndefined();
  });

  it('gives a sub-task no price of its parent\'s; one its creator sets is the creator\'s', () => {
    const parent = { computer: { cpu: 4, diskGb: 80, maxPriceMicrosPerHour: 100_000 }, _maxPriceBy: { by: 'user:u1', label: 'Ann', at: 1 } };
    expect(childComputer(parent, undefined)).toEqual({ cpu: 4, diskGb: 80 });
    expect(childComputer(parent, { maxPriceMicrosPerHour: 50_000 })).toEqual({ cpu: 4, diskGb: 80, maxPriceMicrosPerHour: 50_000 });
    expect(childPriceBy({ cpu: 4, maxPriceMicrosPerHour: 50_000 }, agent)).toEqual(agent);
    expect(childPriceBy({ cpu: 4 }, agent)).toBeUndefined();
  });

  it('finds every stored price nobody set', () => {
    const rows = [
      { id: 'quoted', params: { computer: { cpu: 8, maxPriceMicrosPerHour: 357_000 } } },
      { id: 'typed', params: { computer: { maxPriceMicrosPerHour: 1_000_000_000 }, _maxPriceBy: who } },
      { id: 'agent', params: { computer: { maxPriceMicrosPerHour: 300_000 }, _maxPriceBy: agent } },
      { id: 'zero', params: { computer: { maxPriceMicrosPerHour: 0 } } },
      { id: 'none', params: { computer: { cpu: 2 } } },
    ];
    expect(unsetMaxPrices(rows)).toEqual(new Map([['quoted', 357_000], ['zero', 0]]));
  });

  it('drops the price and only the price from a Computer', () => {
    expect(withoutMaxPrice({ cpu: 8, maxPriceMicrosPerHour: 1 })).toEqual({ cpu: 8 });
    expect(withoutMaxPrice({ maxPriceMicrosPerHour: 1 })).toBeUndefined();
  });
});

describe.each(storeBackends)('the max price a task runs under ($name)', ({ open }) => {
  it('is its own when someone set it, else its Task default read now; never a price it started with', async () => {
    const { saveProjectComputer } = await import('../src/platform/computer-settings.js');
    const store = await open();
    const p = await store.createProject(`Live price ${Math.random()}`, {});
    await store.setOrganizationMembership(p.organizationId ?? 'org_personal', 'u1', 'member');
    const make = (title: string, params: Record<string, unknown>) => store.createTask({
      projectId: p.id, title, workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: title, ...params }, createdBy: person as never } as never);
    const price = async (id: string) => (await store.effectiveTaskConfig(p.id, id)).maxPriceMicrosPerHour;

    const typed = await make('typed', { computer: { cpu: 8, maxPriceMicrosPerHour: 200_000 }, _maxPriceBy: who });
    const quoted = await make('quoted', { computer: { cpu: 8, diskGb: 250, maxPriceMicrosPerHour: 357_000 } });
    expect(await price(typed.id)).toBe(200_000);
    expect(await price(quoted.id)).toBeUndefined();
    expect((await store.effectiveTaskConfig(p.id, quoted.id)).resources).toMatchObject({ cpu: 8 });

    // A price in the settings it started with is not a limit; its size still is.
    await store.claimTaskStart(quoted.id, { computer: { cpu: 8, diskGb: 250, maxPriceMicrosPerHour: 357_000 } }, 'run' as never);
    expect(await price(quoted.id)).toBeUndefined();

    // A Task default is read as it is now, also by a task already running.
    await saveProjectComputer(store, (await store.getProject(p.id))!, { maxPriceMicrosPerHour: 100_000 }, { hosted: false });
    expect(await price(quoted.id)).toBe(100_000);
    expect(await price(typed.id)).toBe(200_000);
    await saveProjectComputer(store, (await store.getProject(p.id))!, {}, { hosted: false });
    expect(await price(quoted.id)).toBeUndefined();

    // Removing its own takes effect at once: the next read has none (pramana #231's case).
    await store.patchTaskParams(typed.id, { computer: { cpu: 8 }, _maxPriceBy: null });
    expect(await price(typed.id)).toBeUndefined();
    await store.close();
  });
});

describe.each(storeBackends)('the one-time clean-up ($name)', ({ open }) => {
  it('clears every price nobody set, after a dry run that changes nothing, and records each in the audit log', async () => {
    const store = await open({ hosted: true });
    const p = await store.createProject(`Max price ${Math.random()}`, { worldProvider: 'any' });
    await store.setOrganizationMembership(p.organizationId ?? 'org_personal', 'u1', 'member');
    const make = (title: string, params: Record<string, unknown>) => store.createTask({
      projectId: p.id, title, workflow: 'just-do', workflowVersion: '1.0.0', params: { prompt: title, ...params }, createdBy: person as never } as never);
    const quoted = await make('quoted', { computer: { cpu: 8, maxPriceMicrosPerHour: 357_000 }, triggers: [{ kind: 'dependency', tasks: ['task_x'] }] });
    const bare = await make('bare', { computer: { maxPriceMicrosPerHour: 332_000 } });
    const typed = await make('typed', { computer: { maxPriceMicrosPerHour: 200_000 }, _maxPriceBy: who });
    const byAgent = await make('agent', { computer: { maxPriceMicrosPerHour: 300_000 }, _maxPriceBy: agent });
    const plain = await make('plain', { computer: { cpu: 2 } });
    const organizationId = (await store.getProject(p.id))!.organizationId ?? 'org_personal';
    const params = async (id: string) => (await store.getTask(id))!.params;

    const dry = await store.clearUnsetMaxPrices({ dryRun: true });
    expect(Object.fromEntries([...dry].filter(([id]) => [quoted.id, bare.id, typed.id, byAgent.id, plain.id].includes(id))))
      .toEqual({ [quoted.id]: { price: 357_000, organizationId }, [bare.id]: { price: 332_000, organizationId } });
    expect((await params(quoted.id)).computer).toEqual({ cpu: 8, maxPriceMicrosPerHour: 357_000 });

    const cleared = await store.clearUnsetMaxPrices();
    expect([...cleared.keys()].sort()).toEqual([...dry.keys()].sort());
    expect((await params(quoted.id)).computer).toEqual({ cpu: 8 });
    expect((await params(quoted.id)).triggers).toEqual([{ kind: 'dependency', tasks: ['task_x'] }]);
    expect((await params(bare.id)).computer ?? undefined).toBeUndefined();
    expect((await params(typed.id)).computer).toEqual({ maxPriceMicrosPerHour: 200_000 });
    expect((await params(byAgent.id)).computer).toEqual({ maxPriceMicrosPerHour: 300_000 });
    expect((await params(plain.id)).computer).toEqual({ cpu: 2 });
    const audit = (await store.auditRecentByActionPrefix('task.max-price.cleared'))
      .map((entry) => (typeof entry.detail === 'string' ? JSON.parse(entry.detail) : entry.detail))
      .filter((detail) => [quoted.id, bare.id].includes(detail.taskId));
    expect(audit.sort((a, b) => a.taskId.localeCompare(b.taskId))).toEqual([
      { taskId: quoted.id, maxPriceMicrosPerHour: 357_000, reason: 'nobody set it' },
      { taskId: bare.id, maxPriceMicrosPerHour: 332_000, reason: 'nobody set it' },
    ].sort((a, b) => a.taskId.localeCompare(b.taskId)));
    // Again: nothing left to clear.
    expect((await store.clearUnsetMaxPrices()).size).toBe(0);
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
