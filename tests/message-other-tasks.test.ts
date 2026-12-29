import { expect, it, onTestFinished, vi } from 'vitest';
import { AuthorizationService, projectScope } from '../src/platform/authorization.js';
import { SHIPPED_BUILTIN_PROFILES } from '../src/platform/builtin-profile-history.js';
import { allows } from '../src/platform/capabilities.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { Store } from '../src/store/db.js';

// A Developer's task agent could message only its own tasks and its sub-task
// tree: asking the agent of a teammate's task in the same project (to agree an
// interface, hand over a finding, ask it to rebase) was refused for want of
// task:conversation:message. Developers — people and their agents alike — now
// hold it for every task of their projects; the task's lifecycle stays its owner's.
it('a Developer\'s agent messages any task of its project, and does nothing else to it', async () => {
  const store = await Store.create(':memory:');
  onTestFinished(async () => store.close());
  const authz = await AuthorizationService.create(store);
  const project = await store.createProject('Shared');
  const elsewhere = await store.createProject('Elsewhere');
  for (const [principalId, profileId] of [['user:dev', 'developer'], ['user:viewer', 'viewer']] as const)
    await authz.grant('root', { principalId, scopeKey: projectScope(project.id), profileId });
  const create = (projectId: string, title: string) => store.createTask({ projectId, title,
    workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: title } as any });
  const mine = await create(project.id, 'Mine');
  const theirs = await create(project.id, 'Theirs');
  const foreign = await create(elsewhere.id, 'Foreign');
  const view = { title: 'x', workflow: 'software-dev', stage: 'do', status: 'active', messages: [], actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }], state: {}, updatedAt: 1 };
  for (const task of [theirs, foreign]) await store.saveView(task.id, { ...view, taskId: task.id } as any);

  const tokens = new TokenAuthority(store);
  // How an agent's token is minted: its role's ceiling, attenuated by the
  // authority of the person whose task it is.
  const agentOf = async (principal: string) => (await tokens.mint({ taskId: mine.id, profileId: 'do', role: 'do', principal,
    projectId: project.id, ceiling: ['task:*', 'project:*'], grantorCaps: await authz.capabilities(principal, project.id) })).token;
  const signal = vi.fn(async () => undefined);
  const api = new KarmaxApi({ store, client: { workflow: { getHandle: () => ({ signal }) } } as any, taskQueue: 'test', tokens });

  const developer = await agentOf('user:dev');
  const { message } = await api.messageAgent(developer, theirs.id, 'Let us agree the API shape');
  expect(signal).toHaveBeenCalledWith('followUp', message, undefined);
  // Said as that task, so the agent reading it knows who to answer.
  expect(message).toMatchObject({ text: 'Let us agree the API shape', author: `task:${mine.id}`, authorLabel: `Task #${mine.num}` });
  // Only messages: another task's settings and lifecycle stay its owner's.
  const may = async (token: string, capability: string, taskId: string, projectId = project.id) =>
    (await tokens.check(token, capability, { projectId, taskId })).ok;
  expect(await may(developer, 'task:signal', theirs.id)).toBe(false);
  expect(await may(developer, 'task:edit', theirs.id)).toBe(false);
  // Never across projects, and never for a Viewer's agent.
  await expect(api.messageAgent(developer, foreign.id, 'hi')).rejects.toThrow();
  await expect(api.messageAgent(await agentOf('user:viewer'), theirs.id, 'hi')).rejects.toThrow(/task:conversation:message/);
  expect(signal).toHaveBeenCalledTimes(1);

  // People hold exactly what their agents do.
  expect(allows(await authz.capabilities('user:dev', project.id), 'task:conversation:message')).toBe(true);
  expect(allows(await authz.capabilities('user:viewer', project.id), 'task:conversation:message')).toBe(false);
});

it('an untouched stored Developer profile gains messaging; a customized one is kept', async () => {
  const store = await Store.create(':memory:');
  onTestFinished(async () => store.close());
  const previous = [...SHIPPED_BUILTIN_PROFILES].reverse().find((version) => version.id === 'developer'
    && !version.capabilities.includes('task:conversation:message'))!;
  await store.setAuthorizationProfile('global', { ...previous, capabilities: [...previous.capabilities], builtin: true } as any);
  expect(allows((await (await AuthorizationService.create(store)).profile('developer'))!.capabilities, 'task:conversation:message')).toBe(true);

  const custom = previous.capabilities.filter((capability) => capability !== 'diagnostic:read');
  await store.setAuthorizationProfile('global', { ...previous, capabilities: custom, builtin: true } as any);
  expect((await (await AuthorizationService.create(store)).profile('developer'))!.capabilities).toEqual(custom);
});

// pramana#113: every agent of a person's task tree acts under that person's
// delegation, so its token names them as its human subject. A parent's agent
// messaging its sub-task was therefore said as the person ("Abhimanyu: …"),
// which made the person a speaker the sub-task's reply then mentioned, and
// answered the person's own mentions there as though they had spoken.
it("an agent acting for a person speaks as its task, never as the person", async () => {
  const store = await Store.create(':memory:');
  onTestFinished(async () => store.close());
  const authz = await AuthorizationService.create(store);
  const project = await store.createProject('Shared');
  await authz.grant('root', { principalId: 'user:owner', scopeKey: projectScope(project.id), profileId: 'developer' });
  const create = (title: string) => store.createTask({ projectId: project.id, title,
    workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: title } as any });
  const parent = await create('Parent');
  const child = await create('Child');
  await store.saveView(child.id, { title: 'Child', workflow: 'software-dev', stage: 'do', status: 'active',
    messages: [], actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }], state: {}, updatedAt: 1, taskId: child.id } as any);
  const tokens = new TokenAuthority(store);
  const person = (await tokens.mintPrincipal('user:owner', await authz.capabilities('user:owner', project.id), project.id)).token;
  // How a task the person queued mints its agent's token.
  const delegation = (await tokens.delegateHuman(person, { taskId: parent.id, projectId: project.id }))!;
  const agent = (await tokens.mint({ taskId: parent.id, profileId: 'do', role: 'do', principal: 'user:owner',
    projectId: project.id, ceiling: ['task:*', 'project:*'], grantorCaps: await authz.capabilities('user:owner', project.id),
    delegationId: delegation.id })).token;
  const signal = vi.fn(async () => undefined);
  const api = new KarmaxApi({ store, client: { workflow: { getHandle: () => ({ signal }) } } as any, taskQueue: 'test', tokens });
  const discharge = vi.spyOn(store, 'dischargeMentions');

  const asTask = { author: `task:${parent.id}`, authorLabel: `Task #${parent.num}` };
  expect((await api.messageAgent(agent, child.id, 'Rebase on my branch')).message).toMatchObject(asTask);
  expect((await api.postTaskMessage(agent, child.id, { text: 'Use the new schema', to: ['agent:do'] })).message).toMatchObject(asTask);
  expect(discharge).not.toHaveBeenCalled();
  // The person, speaking themselves, is still the person.
  expect((await api.postTaskMessage(person, child.id, { text: 'Ship it', to: ['agent:do'] })).message)
    .toMatchObject({ author: 'user:owner' });
  expect(discharge).toHaveBeenCalledWith(child.id, 'owner');
});

// #1494: #1456 messaged "task 2" (the CEO, #2 of another project) and was told only "no task 2".
it('a task number with no project to read it in says how to name one (tests/task-ref.test.ts: across projects)', async () => {
  const store = await Store.create(':memory:');
  onTestFinished(async () => store.close());
  const api = new KarmaxApi({ store, client: { workflow: { getHandle: () => ({ signal: vi.fn() }) } } as any, taskQueue: 'test', tokens: new TokenAuthority(store) });
  for (const id of ['2', '#2']) {
    await expect(api.messageAgent('token', id, 'hi')).rejects.toThrow('Task #2: which project? Name it as <project>#2 (or <organization>/<project>#2), or by its id.');
  }
  await expect(api.messageAgent('token', 'task_gone', 'hi')).rejects.toThrow(/^There is no task task_gone\.$/);
});

// tavya-error 98e52be33b8bfc42 (2026-12-28): ceo#2 (project CEO) asked #1795 (project tavya) for status updates, and
// #1795 could not answer: by id "token is scoped to selected projects …", as `ceo#2` "There is no task #2 in project
// ceo". A task's agent may answer a task that wrote to it, of any project of its organization: only messages, only that
// task (the `answer-task` rule, src/platform/authz/rules/answer-task.ts).
it('a task answers a task of another project that wrote to it — only that task, only messages, only in its organization', async () => {
  const store = await Store.create(':memory:');
  onTestFinished(async () => store.close());
  const authz = await AuthorizationService.create(store);
  const ceo = await store.createProject('CEO', {}, 'org_personal', { coordinator: true });
  const work = await store.createProject('Work');
  for (const project of [ceo, work]) await authz.grant('root', { principalId: 'user:owner', scopeKey: projectScope(project.id), profileId: 'developer' });
  const create = (projectId: string, title: string) => store.createTask({ projectId, title,
    workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: title } as any });
  const sender = await create(ceo.id, 'CEO');
  const stranger = await create(ceo.id, 'Another task of the CEO project');
  const mine = await create(work.id, 'Mine');
  const view = { title: 'x', workflow: 'software-dev', stage: 'do', status: 'active', messages: [], actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }], state: {}, updatedAt: 1 };
  for (const task of [sender, stranger, mine]) await store.saveView(task.id, { ...view, taskId: task.id } as any);
  const tokens = new TokenAuthority(store);
  const agent = async (taskId: string, projectIds: string[]) => (await tokens.mint({ taskId, profileId: 'do', role: 'do', principal: 'user:owner',
    ...(projectIds.length === 1 ? { projectId: projectIds[0] } : { projectIds }), ceiling: ['task:*', 'project:*'],
    grantorCaps: await authz.capabilities('user:owner', projectIds[0]!) })).token;
  const signal = vi.fn(async () => undefined);
  const api = new KarmaxApi({ store, client: { workflow: { getHandle: () => ({ signal }) } } as any, taskQueue: 'test', tokens });
  const ceoAgent = await agent(sender.id, [ceo.id, work.id]);
  const myAgent = await agent(mine.id, [work.id]);

  // Nothing said to it yet: its project fence holds.
  await expect(api.messageAgent(myAgent, sender.id, 'hello')).rejects.toThrow(/scoped to project/);
  const asked = (await api.messageAgent(ceoAgent, mine.id, 'Status updates, please')).message!;
  expect(asked).toMatchObject({ author: `task:${sender.id}`, authorLabel: `Task ceo#${sender.num}` });

  // Now it answers: by id, and by the label it read.
  for (const ref of [sender.id, `ceo#${sender.num}`]) {
    const { message } = await api.messageAgent(myAgent, ref, `Done (${ref})`);
    expect(message).toMatchObject({ text: `Done (${ref})`, author: `task:${mine.id}`, authorLabel: `Task work#${mine.num}` });
  }
  // Through the route the agent's tool calls too (POST /api/tasks/:id/messages with `to`).
  expect((await api.postTaskMessage(myAgent, sender.id, { text: 'And to its agent', to: ['agent:do'] })).message).toMatchObject({ author: `task:${mine.id}` });
  // Only that task: another of its project is still out of reach, and named by number, still not there.
  await expect(api.messageAgent(myAgent, stranger.id, 'hi')).rejects.toThrow(/scoped to project/);
  await expect(api.messageAgent(myAgent, `ceo#${stranger.num}`, 'hi')).rejects.toThrow(/There is no task/);
  // Only messages: it still cannot read or steer the task that wrote to it.
  for (const capability of ['task:read', 'task:signal', 'task:edit'])
    expect((await tokens.check(myAgent, capability, { projectId: ceo.id, taskId: sender.id })).ok).toBe(false);
  // The engine says why (my_authorization's explain).
  const decision = await (api as any).authz.authorize(myAgent, { kind: 'answer-task', taskId: sender.id });
  expect(decision.allow).toBe(true);
  expect(JSON.stringify(decision.reasons)).toMatch(/wrote to/);
  expect((await (api as any).authz.authorize(myAgent, { kind: 'answer-task', taskId: stranger.id })).allow).toBe(false);

  // Never out of its organization, whoever wrote.
  const away = await store.createOrganization({ name: 'Away', ownerUserId: 'owner' });
  const outside = await create((await store.createProject('Outside', {}, away.id)).id, 'Outside');
  await store.saveView(outside.id, { ...view, taskId: outside.id } as any);
  const { noteTaskWrote } = await import('../src/platform/task-answers.js');
  await noteTaskWrote(store, mine.id, outside.id);
  await expect(api.messageAgent(myAgent, outside.id, 'hi')).rejects.toThrow();
  // A viewer's agent, which may not message even its own task, answers nobody.
  await authz.grant('root', { principalId: 'user:viewer', scopeKey: projectScope(work.id), profileId: 'viewer' });
  const viewerAgent = (await tokens.mint({ taskId: mine.id, profileId: 'do', role: 'do', principal: 'user:viewer', projectId: work.id,
    ceiling: ['task:*', 'project:*'], grantorCaps: await authz.capabilities('user:viewer', work.id) })).token;
  await expect(api.messageAgent(viewerAgent, sender.id, 'hi')).rejects.toThrow();
});

// tavya-error a2e49cc983e5471b (2026-12-29): #1573 (project tavya) answered task #2 of another project, which had
// written to it, with a screenshot: message_agent uploads what an agent attaches to a task it may answer but not read
// into its own project (src/agent/attach-files.ts), and the send then refused it as "image attachment is not available
// in this project", a 500. What its sender may read travels with the message into the recipient's project; what it
// may not read anywhere is still refused, as the sender's error (400).
it('an answer to a task of another project carries the pictures and files its sender attached', async () => {
  const store = await Store.create(':memory:');
  onTestFinished(async () => store.close());
  const authz = await AuthorizationService.create(store);
  const ceo = await store.createProject('CEO', {}, 'org_personal', { coordinator: true });
  const work = await store.createProject('Work');
  const secret = await store.createProject('Secret');
  for (const project of [ceo, work]) await authz.grant('root', { principalId: 'user:owner', scopeKey: projectScope(project.id), profileId: 'developer' });
  const create = (projectId: string, title: string) => store.createTask({ projectId, title,
    workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: title } as any });
  const sender = await create(ceo.id, 'CEO');
  const mine = await create(work.id, 'Mine');
  const view = { title: 'x', workflow: 'software-dev', stage: 'do', status: 'active', messages: [], actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }], state: {}, updatedAt: 1 };
  for (const task of [sender, mine]) await store.saveView(task.id, { ...view, taskId: task.id } as any);
  const tokens = new TokenAuthority(store);
  const agent = async (taskId: string, projectIds: string[]) => (await tokens.mint({ taskId, profileId: 'do', role: 'do', principal: 'user:owner',
    ...(projectIds.length === 1 ? { projectId: projectIds[0] } : { projectIds }), ceiling: ['task:*', 'project:*'],
    grantorCaps: await authz.capabilities('user:owner', projectIds[0]!) })).token;
  const signal = vi.fn(async () => undefined);
  const api = new KarmaxApi({ store, client: { workflow: { getHandle: () => ({ signal }) } } as any, taskQueue: 'test', tokens });
  const myAgent = await agent(mine.id, [work.id]);
  await api.messageAgent(await agent(sender.id, [ceo.id, work.id]), mine.id, 'Send me the screenshot');

  // What the tool uploaded, as POST /api/attachments?projectId=<its own project> and /api/files keep it.
  const hash = (seed: string) => seed.repeat(64);
  const shot = { id: hash('a'), mediaType: 'image/png', bytes: 2048 };
  const log = { id: hash('b'), name: 'log.txt', mediaType: 'text/plain', bytes: 100 };
  await store.grantAttachment(shot.id, work.id);
  await store.grantAttachment(log.id, work.id);
  expect(await store.attachmentAllowed(shot.id, ceo.id)).toBe(false);

  const { message } = await api.messageAgent(myAgent, sender.id, 'Here it is', undefined, { images: [shot as any], files: [log as any] });
  expect(message).toMatchObject({ text: 'Here it is', author: `task:${mine.id}`, images: [shot], files: [log] });
  // Readable where it went: the recipient's agent is shown the picture and given the file.
  expect(await store.attachmentAllowed(shot.id, ceo.id)).toBe(true);
  expect(await store.attachmentAllowed(log.id, ceo.id)).toBe(true);
  // The route with recipients (POST /api/tasks/:id/messages with `to`) carries a file across too.
  const more = { id: hash('c'), name: 'more.txt', mediaType: 'text/plain', bytes: 10 };
  await store.grantAttachment(more.id, work.id);
  expect((await api.postTaskMessage(myAgent, sender.id, { text: 'And this', to: ['agent:do'], files: [more as any] })).message)
    .toMatchObject({ files: [more] });
  expect(await store.attachmentAllowed(more.id, ceo.id)).toBe(true);

  // Only what the sender may read: a picture of a project it cannot read is the sender's error, and goes nowhere.
  const hidden = { id: hash('d'), mediaType: 'image/png', bytes: 10 };
  await store.grantAttachment(hidden.id, secret.id);
  const refused = await api.messageAgent(myAgent, sender.id, 'Not mine', undefined, { images: [hidden as any] }).catch((error) => error);
  expect(refused).toMatchObject({ message: 'image attachment is not available in this project', status: 400 });
  const hiddenFile = { id: hash('e'), name: 'secret.txt', mediaType: 'text/plain', bytes: 10 };
  await store.grantAttachment(hiddenFile.id, secret.id);
  await expect(api.postTaskMessage(myAgent, sender.id, { text: 'Nor this', to: ['agent:do'], files: [hiddenFile as any] }))
    .rejects.toMatchObject({ status: 400, message: 'file attachment is not available in this project: secret.txt' });
  expect(await store.attachmentAllowed(hidden.id, ceo.id)).toBe(false);
  expect(await store.attachmentAllowed(hiddenFile.id, ceo.id)).toBe(false);
});
