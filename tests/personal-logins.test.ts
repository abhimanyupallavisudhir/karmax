import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeCoreActivities } from '../src/activities/core.js';
import { ProfileResolver } from '../src/agent/profiles.js';
import type { TurnInput } from '../src/agent/types.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { ConfigHomeManager } from '../src/autonomy/config-homes.js';
import { loginPlan } from '../src/autonomy/login-plan.js';
import { Vault } from '../src/autonomy/vault.js';
import { INSTALLATION_SCOPE } from '../src/autonomy/vault-keys.js';
import { missingCredential } from '../src/coordinators/account.js';
import { personalLoginText } from '../src/domain/personal-logins.js';
import { actingPerson, taskPerson } from '../src/platform/acting-person.js';
import { credPolicyKey } from '../src/platform/credential-sources.js';
import { shownCredential } from '../src/platform/credentials.js';
import { claimLogin, loginUse, loginUseKey, moveLoginUse, personCredentials, setLoginUse, settleLoginUse, storedLogins } from '../src/platform/login-use.js';
import { LOGIN_USE_MIGRATION_KEY, migrateLoginUse } from '../src/platform/login-use-migration.js';
import { defaultAgentProfile, projectReadiness } from '../src/platform/readiness.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { Store } from '../src/store/db.js';
import { WorldRegistry } from '../src/world/registry.js';
import { MemoryWorldProvider } from '../src/world/memory.js';

/**
 * A personal subscription login runs only its own person's turns (wiki
 * features/personal-logins): the list a turn may lease from, and the check
 * made again just before it spends one, over real delegations.
 */
let dir: string, store: Store, configHomes: ConfigHomeManager, broker: CredentialBroker, tokens: TokenAuthority;
const HOST_HOMES = ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'XDG_DATA_HOME'] as const;
const savedEnv = Object.fromEntries(HOST_HOMES.map((name) => [name, process.env[name]]));
const NAMES = [{ id: 'jane', name: 'Jane' }, { id: 'bob', name: 'Bob' }, { id: 'olivia', name: 'Olivia' }];
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'personal-logins-'));
  // This machine's own sign-ins are not part of these tests.
  for (const name of HOST_HOMES) process.env[name] = path.join(dir, 'host', name, 'home');
  store = await Store.create(':memory:', { hosted: true });
  store.connectUserNames(() => NAMES);
  configHomes = new ConfigHomeManager(path.join(dir, 'homes'));
  broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
  tokens = new TokenAuthority(store);
});
afterEach(async () => {
  for (const name of HOST_HOMES) if (savedEnv[name] === undefined) delete process.env[name]; else process.env[name] = savedEnv[name];
  await store.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const jwt = (plan: string) => ['e30', Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_plan_type: plan } })).toString('base64url'), 'x'].join('.');
function signIn(organizationId: string, account = 'main', plan: string | undefined = undefined, provider: 'claude' | 'codex' = 'claude') {
  const home = configHomes.ensure(provider, account, organizationId);
  if (provider === 'claude') fs.writeFileSync(path.join(home, '.credentials.json'),
    JSON.stringify({ claudeAiOauth: { accessToken: `token-${account}`, expiresAt: Date.now() + 3600_000, ...(plan ? { subscriptionType: plan } : {}) } }));
  else fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ tokens: { access_token: 'a', ...(plan ? { id_token: jwt(plan) } : {}) } }));
  return `login:${organizationId}:${provider}:${account}`;
}

/** Jane and Bob in Acme (Olivia's); Jane also in Side (hers), where Bob is not. */
async function team() {
  // Seats are a plan's (tests/subscriptions.test.ts), not this file's.
  (store as { hosted: boolean }).hosted = false;
  const acme = await store.createOrganization({ name: 'Acme', ownerUserId: 'olivia' });
  await store.setOrganizationMembership(acme.id, 'jane', 'member');
  await store.setOrganizationMembership(acme.id, 'bob', 'member');
  const side = await store.createOrganization({ name: 'Side', ownerUserId: 'jane' });
  const project = await store.createProject('Web', {}, acme.id);
  const sideProject = await store.createProject('Hobby', {}, side.id);
  (store as { hosted: boolean }).hosted = true;
  return { acme, side, project, sideProject };
}

/** A task authorized by `person` with a real delegation, as createTask records it. */
async function taskFor(person: string, projectId: string, options: { principal?: string; createdBy?: any; params?: any; parentTaskId?: string } = {}) {
  const task = await store.createTask({ projectId, title: `For ${person}`, workflow: 'software-dev', workflowVersion: '1.0.0',
    createdBy: options.createdBy ?? { kind: 'user', userId: person }, ...(options.parentTaskId ? { parentTaskId: options.parentTaskId } : {}),
    params: { prompt: 'work', ...options.params } as any });
  const { token } = await tokens.mintPrincipal(`user:${person}`, ['*']);
  const delegation = await tokens.delegateHuman(token, { taskId: task.id, projectId });
  await store.patchTaskParams(task.id, { _authorization: { capabilities: ['task:*'], principal: options.principal ?? `user:${person}`, delegationId: delegation!.id } });
  return task;
}

function activities(adapters = new Map<any, any>()) {
  const worlds = new WorldRegistry();
  worlds.register(new MemoryWorldProvider());
  return { worlds, core: makeCoreActivities({ store, worlds, adapters, configHomes, broker, profiles: new ProfileResolver(store, 'claude') }) };
}
const order = (task: { id: string; projectId: string }, extra: Record<string, unknown> = {}) => activities().core.resolveCredentialOrder({
  taskId: task.id, projectId: task.projectId, provider: 'claude', role: 'do',
  task: { taskId: task.id, projectId: task.projectId, agents: { do: { provider: 'claude' } } } as any, ...extra });

describe('whose turns a login may run', () => {
  it('a teammate’s task can’t use a personal login; its person’s can, also one an agent made for them', async () => {
    const { acme, project } = await team();
    const login = signIn(acme.id, 'jane', 'max');
    await setLoginUse(store, login, 'personal', 'jane');

    const janes = await taskFor('jane', project.id);
    expect(await order(janes)).toEqual([login]);
    expect(await order(await taskFor('bob', project.id))).toEqual([`missing:${acme.id}:claude:personal:jane`]);

    // An agent acting for Jane made this one: it carries her delegation, whoever its principal names.
    const agent = await tokens.mint({ taskId: janes.id, profileId: 'do', principal: 'user:jane', projectId: project.id, ceiling: ['*'], grantorCaps: ['*'],
      delegationId: ((await store.getTask(janes.id))!.params as any)._authorization.delegationId });
    const made = await store.createTask({ projectId: project.id, title: 'Made by her agent', workflow: 'software-dev', workflowVersion: '1.0.0',
      createdBy: { kind: 'task-agent', taskId: janes.id, role: 'do' } as any, params: { prompt: 'work' } as any });
    const delegation = await tokens.delegateHuman(agent.token, { taskId: made.id, projectId: project.id });
    await store.patchTaskParams(made.id, { _authorization: { capabilities: ['task:*'], principal: `task:${janes.id}`, delegationId: delegation!.id } });
    expect(await order(made)).toEqual([login]);
    // Bob's agent makes one too: still Bob's, though it was created "by" Jane's task's agent.
    expect(await order(await taskFor('bob', project.id, { createdBy: { kind: 'task-agent', taskId: janes.id, role: 'do' } })))
      .toEqual([`missing:${acme.id}:claude:personal:jane`]);

    // A sub-task acts with its parent's authority, so for its person.
    const sub = async (parent: string) => store.createTask({ projectId: project.id, title: 'Sub', workflow: 'software-dev', workflowVersion: '1.0.0',
      parentTaskId: parent, params: { prompt: 'part', _authorization: { profileId: 'inherited-child', principal: `task:${parent}`, capabilities: [] } } as any });
    expect(await order(await sub(janes.id))).toEqual([login]);
    expect(await order(await sub((await taskFor('bob', project.id)).id))).toEqual([`missing:${acme.id}:claude:personal:jane`]);
  });

  it('who created a task is not whom it acts for: a draft made for Jane and started by Bob is Bob’s', async () => {
    const { acme, project } = await team();
    await setLoginUse(store, signIn(acme.id), 'personal', 'jane');
    const ceo = await taskFor('bob', project.id, { createdBy: { kind: 'user', userId: 'jane' } });
    expect(await taskPerson(store, ceo.id)).toBe('bob');
    expect(await order(ceo)).toEqual([`missing:${acme.id}:claude:personal:jane`]);
  });

  it('each of a task’s agents counts as whoever authorized it', async () => {
    const { acme, project } = await team();
    const login = signIn(acme.id);
    await setLoginUse(store, login, 'personal', 'jane');
    const task = await taskFor('jane', project.id);
    const bobs = ((await store.getTask((await taskFor('bob', project.id)).id))!.params as any)._authorization;
    await store.patchTaskParams(task.id, { _agentAuthorization: { 'confirm-2': { ...bobs, requested: {} } } });
    const as = (participant: string) => order(task, { role: 'confirm', participant,
      task: { taskId: task.id, projectId: project.id, agents: { confirm: { provider: 'claude' } } } });
    expect(await as('confirm')).toEqual([login]);
    expect(await as('confirm-2')).toEqual([`missing:${acme.id}:claude:personal:jane`]);
  });

  it('an Avatār acts for no person: not its maker’s, its caller’s or an autonomous project’s owner’s login', async () => {
    const { acme, project } = await team();
    const login = signIn(acme.id);
    await setLoginUse(store, login, 'personal', 'jane');
    await store.setProjectMembership(project.id, { kind: 'user', userId: 'jane' }, 'owner');
    const avatar = await taskFor('jane', project.id, { params: { avatar: { callableBy: ['@project'] } } });
    const fork = await store.createTask({ projectId: project.id, title: 'CEO', workflow: 'software-dev', workflowVersion: '1.0.0',
      createdBy: { kind: 'user', userId: 'jane' }, params: { prompt: 'run it', 'agent:do': { provider: 'claude', resumeFrom: { taskId: avatar.id, role: 'do' } },
        _authorization: { capabilities: ['task:*'], principal: `avatar:${avatar.id}` } } as any });
    const agents = { do: { provider: 'claude', resumeFrom: { taskId: avatar.id, role: 'do' } } } as any;
    expect(await actingPerson(store, { taskId: fork.id, projectId: project.id, role: 'do', agents })).toBeUndefined();
    expect(await order(fork, { task: { taskId: fork.id, projectId: project.id, agents } })).toEqual([`missing:${acme.id}:claude:nobody:jane`]);
    // Nor do the tasks it makes, sub-tasks or not.
    const made = await store.createTask({ projectId: project.id, title: 'Made by the CEO', workflow: 'software-dev', workflowVersion: '1.0.0',
      createdBy: { kind: 'avatar', avatarId: avatar.id } as any, params: { prompt: 'x', _authorization: { capabilities: [], principal: `avatar:${avatar.id}` } } as any });
    const sub = await store.createTask({ projectId: project.id, title: 'Sub', workflow: 'software-dev', workflowVersion: '1.0.0', parentTaskId: fork.id,
      params: { prompt: 'x', _authorization: { profileId: 'inherited-child', principal: `task:${fork.id}`, capabilities: [] } } as any });
    expect([await taskPerson(store, made.id), await taskPerson(store, sub.id)]).toEqual([undefined, undefined]);
    // A team plan and an API key still run it.
    await setLoginUse(store, login, 'team', 'jane');
    expect(await order(fork, { task: { taskId: fork.id, projectId: project.id, agents } })).toEqual([login]);
  });

  it('a person’s login runs their tasks in every organization they belong to, where that one has none of its own', async () => {
    const { acme, side, project, sideProject } = await team();
    const login = signIn(side.id, 'mine', 'max');
    await setLoginUse(store, login, 'personal', 'jane');
    const janes = await taskFor('jane', project.id);
    expect(await order(await taskFor('jane', sideProject.id))).toEqual([login]);
    expect(await order(janes)).toEqual([login]);
    expect(await order(await taskFor('bob', project.id))).toEqual([`missing:${acme.id}:claude`]);

    // Switched off where it lives, it is off everywhere; or just here.
    await store.kvSet(credPolicyKey.organization(side.id), JSON.stringify({ off: [login] }));
    expect(await order(janes)).toEqual([`missing:${acme.id}:claude`]);
    await store.kvDelete(credPolicyKey.organization(side.id));
    await store.kvSet(credPolicyKey.organization(acme.id), JSON.stringify({ off: [login] }));
    expect(await order(janes)).toEqual([`missing:${acme.id}:claude`]);
    await store.kvDelete(credPolicyKey.organization(acme.id));

    // An organization that brought its own accounts keeps its work on them.
    await broker.registerHandle(`anthropic:${acme.id}:work`, 'sk-test', INSTALLATION_SCOPE);
    expect(await order(janes)).toEqual([`key:handle:anthropic:${acme.id}:work`]);
    await broker.deleteHandle(`anthropic:${acme.id}:work`);

    // It stops with her membership, of either organization.
    expect(await order(janes)).toEqual([login]);
    await store.removeOrganizationMembership(acme.id, 'jane');
    expect(await order(janes)).toEqual([`missing:${acme.id}:claude`]);
  });

  it('a team plan runs everyone’s tasks in its organization, and nobody’s in another', async () => {
    const { acme, side, project, sideProject } = await team();
    const login = signIn(acme.id, 'company', 'team');
    await setLoginUse(store, login, 'team', 'jane');
    expect(await order(await taskFor('bob', project.id))).toEqual([login]);
    expect(await order(await taskFor('jane', project.id))).toEqual([login]);
    // Not even its own person's elsewhere.
    expect(await order(await taskFor('jane', sideProject.id))).toEqual([`missing:${side.id}:claude`]);
  });

  it('API keys stay shared, and never travel with a person', async () => {
    const { acme, side, project, sideProject } = await team();
    await broker.registerHandle(`anthropic:${side.id}:mine`, 'sk-test', INSTALLATION_SCOPE);
    expect(await order(await taskFor('jane', project.id))).toEqual([`missing:${acme.id}:claude`]);
    expect(await order(await taskFor('jane', sideProject.id))).toEqual([`key:handle:anthropic:${side.id}:mine`]);
    await broker.registerHandle(`anthropic:${acme.id}:work`, 'sk-test', INSTALLATION_SCOPE);
    expect(await order(await taskFor('bob', project.id))).toEqual([`key:handle:anthropic:${acme.id}:work`]);
    // A login keeps switching such a key off by default (someone switches it on): someone's personal login
    // must not start spending it.
    await setLoginUse(store, signIn(acme.id), 'personal', 'jane');
    await broker.registerHandle(`claude:${acme.id}:old`, 'sk-test', INSTALLATION_SCOPE);
    const keys = await order(await taskFor('bob', project.id));
    expect(keys).not.toContain(`key:handle:claude:${acme.id}:old`);
  });

  it('a leased login is checked again just before the turn spends it', async () => {
    const { acme, side, project } = await team();
    const login = signIn(acme.id, 'jane');
    await setLoginUse(store, login, 'personal', 'jane');
    const ran: TurnInput[] = [];
    const { core, worlds } = activities(new Map([['claude', { provider: 'claude',
      async runTurn(input: TurnInput) { ran.push(input); return { termination: { kind: 'success', status: 'end_turn' }, output: 'done' }; } }]]));
    (store as { hosted: boolean }).hosted = false; // a turn there takes a seat of the plan
    const run = async (person: string, home: string) => {
      const task = await taskFor(person, project.id);
      const world = await worlds.create('memory', { taskId: task.id, base: 'main' });
      return core.runAgentTurn({ taskId: task.id, role: 'do', agentTurnId: `${task.id}#1`, agentSlotGranted: true, worldHandle: world.handle,
        messages: [{ id: 'm', role: 'user', text: 'go', ts: 0 }], accountConfigHome: home, accountCredentialKind: 'login',
        task: { taskId: task.id, projectId: project.id, title: 't', prompt: 'go', project: {}, workflow: 'software-dev', agents: { do: { provider: 'claude' } } } } as any);
    };
    await expect(run('bob', configHomes.ensure('claude', 'jane', acme.id))).rejects.toThrow(/someone else's personal one/);
    expect(ran).toHaveLength(0);
    await run('jane', configHomes.ensure('claude', 'jane', acme.id));
    expect(ran).toHaveLength(1);
    // Hers elsewhere too; another organization's team plan never.
    signIn(side.id, 'mine');
    await setLoginUse(store, `login:${side.id}:claude:mine`, 'personal', 'jane');
    await run('jane', configHomes.ensure('claude', 'mine', side.id));
    expect(ran).toHaveLength(2);
    await setLoginUse(store, `login:${side.id}:claude:mine`, 'team', 'jane');
    await expect(run('jane', configHomes.ensure('claude', 'mine', side.id))).rejects.toThrow(/not available to this organization/);
  });

  it('runs its person\'s own tasks where it is kept though they are no member (an operator), and no one else\'s there', async () => {
    const { acme, project } = await team();
    const login = signIn(acme.id);
    await setLoginUse(store, login, 'personal', 'operator');
    // A draft made for Olivia, which the operator started.
    expect(await order(await taskFor('operator', project.id, { createdBy: { kind: 'user', userId: 'olivia' } }))).toEqual([login]);
    expect(await order(await taskFor('olivia', project.id))).toEqual([`missing:${acme.id}:claude:personal:operator`]);
  });

  it('a login nobody recorded is its organization owner’s, and nobody’s without one (hosted)', async () => {
    const { acme, project } = await team();
    const login = signIn(acme.id);
    expect(await order(await taskFor('olivia', project.id))).toEqual([login]);
    expect(await order(await taskFor('bob', project.id))).toEqual([`missing:${acme.id}:claude:personal:olivia`]);
    const orphan = await store.createOrganization({ name: 'Orphan' });
    signIn(orphan.id);
    expect((await personCredentials({ store, configHomes, broker }, orphan.id, 'bob')).usable).toEqual([]);
    // A self-hosted installation nobody signed in to has one user: its operator.
    (store as { hosted: boolean }).hosted = false;
    expect((await personCredentials({ store, configHomes, broker }, orphan.id, undefined)).usable.map((c) => c.account)).toEqual(['main']);
  });
});

describe('what a plan says it is', () => {
  it('reads Claude’s and ChatGPT’s plan, and never guesses an unknown one', () => {
    const at = (provider: 'claude' | 'codex', plan?: string) => { signIn('org', `p-${plan}`, plan, provider);
      return loginPlan({ provider, home: configHomes.ensure(provider, `p-${plan}`, 'org') }); };
    for (const name of ['pro', 'max']) expect(at('claude', name)).toEqual({ name, shared: false });
    for (const name of ['team', 'enterprise']) expect(at('claude', name)).toEqual({ name, shared: true });
    for (const name of ['plus', 'pro', 'go']) expect(at('codex', name)).toEqual({ name, shared: false });
    for (const name of ['team', 'business', 'enterprise', 'edu', 'self_serve_business_usage_based']) expect(at('codex', name)).toEqual({ name, shared: true });
    for (const name of [undefined, 'constructor', 'galaxy']) { expect(at('claude', name)).toBeUndefined(); expect(at('codex', name)).toBeUndefined(); }
    expect(loginPlan({ provider: 'opencode', home: dir, modelProvider: 'xai' })).toEqual({ name: 'supergrok', shared: false });
    expect(loginPlan({ provider: 'opencode', home: dir, modelProvider: 'github-copilot' })).toBeUndefined();
  });

  it('a new login is its person’s from the start, and only their word makes a team plan of it (each seat is one person’s)', async () => {
    const decide = async (plan: { name: string; shared: boolean } | undefined, choice?: 'personal' | 'team') => {
      const key = `login:o:claude:${Math.random()}`;
      expect(await claimLogin(store, key, 'jane', { exists: false, ...(choice ? { choice } : {}) })).toBe(true);
      expect(JSON.parse((await store.kvGet(loginUseKey(key)))!)).toMatchObject({ kind: 'personal', userId: 'jane' });
      await settleLoginUse(store, key, plan);
      const record = JSON.parse((await store.kvGet(loginUseKey(key)))!);
      expect(record).toMatchObject({ userId: 'jane' });
      expect(record.signingIn).toBeUndefined();
      return record.kind;
    };
    expect(await decide({ name: 'team', shared: true })).toBe('personal');
    expect(await decide({ name: 'team', shared: true }, 'team')).toBe('team');
    expect(await decide({ name: 'max', shared: false }, 'team')).toBe('personal');
    expect(await decide({ name: 'team', shared: true }, 'personal')).toBe('personal');
    expect(await decide(undefined)).toBe('personal');
    expect(await decide(undefined, 'team')).toBe('team');
  });

  it('never moves a login to someone else, and never shares a plan for one person whatever its record says', async () => {
    const key = 'login:o:claude:x';
    await claimLogin(store, key, 'jane', { exists: false });
    // Two people naming a new login the same at once: the second is told to pick another.
    expect(await claimLogin(store, key, 'bob', { exists: false })).toBe(false);
    await settleLoginUse(store, key, undefined);
    await claimLogin(store, key, 'bob', { exists: true, choice: 'team' });
    await settleLoginUse(store, key, { name: 'team', shared: true });
    expect(JSON.parse((await store.kvGet(loginUseKey(key)))!)).toMatchObject({ kind: 'personal', userId: 'jane' });
    await moveLoginUse(store, key, 'login:o:claude:y');
    expect(await store.kvGet(loginUseKey(key))).toBeUndefined();
    expect(JSON.parse((await store.kvGet(loginUseKey('login:o:claude:y')))!)).toMatchObject({ userId: 'jane' });

    const { acme } = await team();
    const login = signIn(acme.id, 'main', 'max');
    await setLoginUse(store, login, 'team', 'jane');
    expect(await loginUse(store, storedLogins(configHomes, acme.id)[0]!, acme.id)).toMatchObject({ kind: 'personal', userId: 'jane' });
  });
});

it('another organization’s pages never name a person’s login, nor show what is left of it', () => {
  expect(shownCredential('login:org_side:claude:mine', 'org_acme')).toBe('elsewhere:claude');
  expect(shownCredential('login:claude:mine', 'org_acme')).toBe('elsewhere:claude');
  expect(shownCredential('login:org_acme:codex:work', 'org_acme')).toBe('login:org_acme:codex:work');
  expect(shownCredential('login:claude:mine', 'org_personal')).toBe('login:claude:mine');
  expect(shownCredential('key:handle:anthropic:org_acme:k', 'org_acme')).toBe('key:handle:anthropic:org_acme:k');
});

it('the quota scheduler’s arrivals say whom each acts for: nobody, an Avatār’s', async () => {
  const { acme, project } = await team();
  await taskFor('jane', project.id);
  await taskFor('bob', project.id, { principal: 'avatar:x' });
  expect((await store.rootTaskArrivals(acme.id, 0)).map((arrival) => arrival.person)).toEqual(expect.arrayContaining(['jane', undefined]));
});

describe('what a teammate is told', () => {
  const claude = [{ provider: 'claude' as const, model: 'claude-opus-5-5' }];

  it('says whose it is and what to do, in the same words before and after the task is made', async () => {
    const { acme, project } = await team();
    await setLoginUse(store, signIn(acme.id), 'personal', 'jane');
    const ask = async (person: string | undefined, agents: any[] = claude) => (await projectReadiness({ store, hosted: true, configHomes, broker },
      { organizationId: acme.id, projectId: project.id, person }, agents)).agents;
    expect(await ask('jane')).toMatchObject([{ ready: true }]);
    const [bobs] = await ask('bob');
    expect(bobs).toMatchObject({ ready: false, need: { provider: 'claude', personal: { message: 'Add your own Claude account (Jane\'s is personal)' } } });
    // An agent forking an Avatār, beside one that doesn't.
    expect(await ask('jane', [...claude, { ...claude[0], nobody: true }])).toMatchObject([{ ready: true },
      { ready: false, need: { personal: { nobody: true, message: expect.stringMatching(/^Add an API key or a team plan: Jane's is personal/) } } }]);

    const need = missingCredential(await order(await taskFor('bob', project.id)))!;
    expect(need).toEqual({ provider: 'claude', personal: ['jane'] });
    expect(personalLoginText(need, ['Jane'])).toBe(bobs!.need!.personal!.message);
    expect(personalLoginText({ provider: 'github-copilot', personal: ['jane', 'olivia'] }, ['Jane', 'Olivia']))
      .toBe('Add your own GitHub Copilot account (Jane\'s and Olivia\'s are personal)');
    expect(personalLoginText(need)).toBe('Add your own Claude account (the one here is personal)');
    // What was said before still reads the same.
    expect(missingCredential(['missing:org:claude'])).toEqual({ provider: 'claude' });
    expect(missingCredential(['missing:org:claude:off'])).toEqual({ provider: 'claude', off: true });
    expect(missingCredential(['missing:org:opencode-fork'])).toBeUndefined();
    expect(missingCredential(['missing:org:claude:nobody:a%3Ab,c'])).toEqual({ provider: 'claude', personal: ['a:b', 'c'], nobody: true });
  });

  it('a login it may use but that is switched off is still "turn it on"', async () => {
    const { acme, project } = await team();
    const login = signIn(acme.id);
    await setLoginUse(store, login, 'personal', 'jane');
    await store.kvSet(credPolicyKey.project(project.id), JSON.stringify({ off: [login] }));
    expect(await order(await taskFor('jane', project.id))).toEqual([`missing:${acme.id}:claude:off`]);
    expect((await projectReadiness({ store, hosted: true, configHomes, broker }, { organizationId: acme.id, projectId: project.id, person: 'jane' }, claude)).agents[0])
      .toMatchObject({ ready: false, need: { off: 'project' } });
  });

  it('a default agent is one its person can run', async () => {
    const { acme, project } = await team();
    await setLoginUse(store, signIn(acme.id), 'personal', 'jane');
    const scope = (person: string) => ({ organizationId: acme.id, projectId: project.id, person });
    expect((await defaultAgentProfile({ store, hosted: true, configHomes, broker }, 'do', scope('jane'), 'claude')).included).toBeUndefined();
    expect((await projectReadiness({ store, hosted: true, configHomes, broker }, scope('bob'))).agentLogin).toBe(false);
    expect((await projectReadiness({ store, hosted: true, configHomes, broker }, scope('jane'))).agentLogin).toBe(true);
  });
});

describe('logins from before they were personal', () => {
  const request = (organizationId: string, userId: string, ts: number, p = `/api/organizations/${organizationId}/accounts/connect`) => store.appendAudit({ ts,
    principalId: `user:${userId}`, action: 'http.post.credential:write', scopeKey: `organization:${organizationId}`,
    detail: { path: p, humanSubject: { kind: 'user', userId } } });

  it('each becomes personal: whoever added it, else the only one who ever did, else the owner; once', async () => {
    const { acme, side } = await team();
    const made = (organizationId: string, account: string) => Math.round(fs.statSync(configHomes.ensure('claude', account, organizationId)).birthtimeMs);
    // Acme: two people added logins; the audit log's request made each one's home.
    signIn(acme.id, 'janes', 'max'); signIn(acme.id, 'company', 'team');
    const at = made(acme.id, 'janes');
    await request(acme.id, 'jane', at - 300);
    await request(acme.id, 'bob', at - 3 * 86_400_000);
    await request(acme.id, 'bob', at, `/api/organizations/${acme.id}/accounts/usage/recheck`);
    // Side: one person ever signed one in, long before this home (a restored host).
    signIn(side.id, 'old');
    await request(side.id, 'jane', at - 30 * 86_400_000);
    // Nobody recorded, an owner; and neither.
    const quiet = await store.createOrganization({ name: 'Quiet', ownerUserId: 'olivia' });
    const orphan = await store.createOrganization({ name: 'Orphan' });
    signIn(quiet.id, 'q'); signIn(orphan.id, 'o');
    // Already the person's own (added since): kept.
    await setLoginUse(store, signIn(quiet.id, 'new'), 'team', 'bob');

    const report = await migrateLoginUse({ store, configHomes });
    expect(report).toMatchObject({ logins: 5, by: { signIn: 3, owner: 1, nobody: 1 } });
    const record = async (key: string) => JSON.parse((await store.kvGet(loginUseKey(key)))!);
    expect(await record(`login:${acme.id}:claude:janes`)).toMatchObject({ kind: 'personal', userId: 'jane', source: 'migration' });
    // A team plan too: its person makes it the organization's again.
    expect(await record(`login:${acme.id}:claude:company`)).toMatchObject({ kind: 'personal', userId: 'jane' });
    expect(await record(`login:${side.id}:claude:old`)).toMatchObject({ kind: 'personal', userId: 'jane' });
    expect(await record(`login:${quiet.id}:claude:q`)).toMatchObject({ kind: 'personal', userId: 'olivia' });
    expect(await record(`login:${quiet.id}:claude:new`)).toMatchObject({ kind: 'team', userId: 'bob' });
    expect((await record(`login:${orphan.id}:claude:o`)).userId).toBeUndefined();
    expect((await store.auditSince(0, 100)).filter((row) => row.action === 'logins.made-personal')).toHaveLength(1);

    // Once: a switch made since is kept.
    await setLoginUse(store, `login:${acme.id}:claude:company`, 'team', 'jane');
    expect(await migrateLoginUse({ store, configHomes })).toBeUndefined();
    expect(await record(`login:${acme.id}:claude:company`)).toMatchObject({ kind: 'team' });
  });

  it('two people who added logins, and no request that made this one: its organization’s owner’s', async () => {
    const { acme } = await team();
    signIn(acme.id, 'main');
    await request(acme.id, 'jane', 1_000);
    await request(acme.id, 'bob', 2_000);
    expect(await migrateLoginUse({ store, configHomes })).toMatchObject({ by: { signIn: 0, owner: 1 } });
    expect(JSON.parse((await store.kvGet(loginUseKey(`login:${acme.id}:claude:main`)))!).userId).toBe('olivia');
  });

  it('lists the organizations where turns ran on a login that was not their person’s in the last 30 days', async () => {
    const { acme, side, project, sideProject } = await team();
    const spend = async (task: { id: string; projectId: string }, organizationId: string, account: string, startedAt = Date.now()) =>
      store.recordUsage({ id: `usage-${Math.random()}`, organizationId, projectId: task.projectId, taskId: task.id, kind: 'agent.tokens', quantity: 10, unit: 'token',
        provider: 'claude', costMicros: 0, startedAt, endedAt: startedAt, metadata: { account } } as any);
    const janes = await taskFor('jane', project.id), bobs = await taskFor('bob', project.id);
    await spend(janes, acme.id, `login:${acme.id}:claude:main`);
    await spend(bobs, acme.id, `key:handle:anthropic:${acme.id}:work`);
    await spend(bobs, acme.id, `login:${acme.id}:claude:main`, Date.now() - 40 * 86_400_000);
    await spend(await taskFor('jane', sideProject.id), side.id, `login:${side.id}:claude:main`);
    // Hers, in her own organization and here: nobody else's turns on it.
    for (const id of [acme.id, side.id]) await setLoginUse(store, signIn(id), 'personal', 'jane');
    const shared = async () => (await migrateLoginUse({ store, configHomes }))!.shared;
    expect(await shared()).toEqual([]);
    await store.kvDelete(LOGIN_USE_MIGRATION_KEY);
    await spend(bobs, acme.id, `login:${acme.id}:claude:main`);
    expect(await shared()).toEqual([{ organizationId: acme.id, people: ['bob', 'jane'], onOthers: ['bob'], nobody: false }]);
    // One person only, but on a login someone else signed in (an operator, for them).
    await setLoginUse(store, `login:${side.id}:claude:main`, 'personal', 'olivia');
    await store.kvDelete(LOGIN_USE_MIGRATION_KEY);
    expect((await shared()).find((row) => row.organizationId === side.id)).toEqual({ organizationId: side.id, people: ['jane'], onOthers: ['jane'], nobody: false });
  });
});
