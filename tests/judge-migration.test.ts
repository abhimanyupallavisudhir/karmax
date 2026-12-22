import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store/db.js';
import { AuthorizationService, organizationScope, projectScope } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { WorldRegistry } from '../src/world/registry.js';
import { JUDGE_KEY, JUDGE_TEMPLATE_ID, judgeAvatarPrompt } from '../src/domain/judge.js';
import { AUTONOMY_KEY, autonomyAvatarPrompt } from '../src/domain/autonomous-projects.js';
import { beforeMemoryWording } from '../src/domain/memory-tools.js';
import { JUDGE_MIGRATION_KEY, retireJudgeRoutes } from '../src/platform/judge-migration.js';
import { projectJudge } from '../src/platform/judge.js';

/**
 * The boot migration that makes the store Authorizer approve only (owner,
 * 2026-12-02; wiki features/avatars § The judge): every Responder or Review
 * route forking it becomes a plain agent — never a person, even where the
 * route it replaced was one — and every judge keeps approving as it did.
 */
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

async function fixture() {
  const contentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-judge-migration-'));
  dirs.push(contentDir);
  const store = await Store.create(':memory:');
  await store.claimPersonalOrganization('owner');
  await store.setOrganizationMembership('org_personal', 'dev', 'member');
  const authorization = await AuthorizationService.create(store);
  await authorization.grant('system:test', { principalId: 'user:owner', scopeKey: organizationScope('org_personal'), profileId: 'superadmin' });
  const tokens = new TokenAuthority(store);
  const tokenFor = async (userId: string, projectId?: string) => (await tokens.mintPrincipal(
    `user:${userId}`, await authorization.capabilities(`user:${userId}`, projectId, 'org_personal'), projectId, undefined, 'org_personal')).token;
  const client = { workflow: {
    getHandle: (id: string) => ({ executeUpdate: async () => ({}), signal: async () => undefined, terminate: async () => undefined,
      cancel: async () => undefined, describe: async () => ({ status: { name: 'TERMINATED' } }), result: async () => undefined,
      query: async () => (await store.getTask(id))?.lastView ?? [] }),
    start: async () => ({}),
  } } as any;
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization, contentDir, worlds: new WorldRegistry() });
  const project = async (name: string) => {
    const created = await store.createProject(name);
    await store.setProjectMembership(created.id, { kind: 'user', userId: 'dev' }, 'member');
    await authorization.grant('system:test', { principalId: 'user:dev', scopeKey: projectScope(created.id), profileId: 'developer' });
    return created;
  };
  return { store, api, tokenFor, project, owner: await tokenFor('owner') };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

const PERSON = { kind: 'human', audience: ['@maintainers'] };
const PERSON_REVIEW = { layers: [{ kind: 'human', audience: ['@creator'] }] };
const AGENT = { kind: 'agent' };
const AGENT_REVIEW = { layers: [{ kind: 'agent', maxRevisions: 3 }] };
const forking = (taskId: string, prompt: string) => ({ kind: 'agent', resumeFrom: { taskId, role: 'do' }, prompt });
/** The store Authorizer's prompt as it was installed until 2026-12-02. */
// As stored before 2026-12-02, so in the words from before Memory was named.
const OLD_PROMPT = beforeMemoryWording(judgeAvatarPrompt('project')).replace(
  'You decide requests for the people of this project, with its authority: its tasks\' agents ask for permissions, authorization, vault credentials and app connections, and you decide each as its owner would.',
  'You decide for the people of this project, with its authority: you answer the questions its tasks\' agents ask, review their work and decide their requests — for permissions, authorization, vault credentials, app connections — as its owner would.');

/**
 * A project's store Authorizer as the code before 2026-12-02 left it: its duties
 * (default all), its Authorizer roles, its prompt, and the Task defaults its
 * Answers and Reviews switches wrote over `before`, remembered in its record.
 */
async function oldJudge(f: Fixture, projectId: string, before: Record<string, unknown>,
  duties: Record<string, boolean> = { approves: true, answers: true, reviews: true }) {
  const judge = await f.api.runStoreTask(f.owner, projectId, JUDGE_TEMPLATE_ID);
  await f.store.patchTaskParams(judge.id, { judge: duties, avatar: { callableBy: ['@project'], roles: ['responder', 'confirm'] }, prompt: OLD_PROMPT });
  const set = { responder: forking(judge.id, 'You answer for the people of this project.'),
    confirm: { layers: [forking(judge.id, 'You review this project\'s work before it lands.')] } };
  const routes: Record<string, unknown> = {};
  const common: Record<string, unknown> = { ...before };
  for (const key of ['responder', 'confirm'] as const) {
    if (!duties[key === 'responder' ? 'answers' : 'reviews']) continue;
    routes[key] = { had: Object.hasOwn(before, key), ...(Object.hasOwn(before, key) ? { before: before[key] } : {}), set: set[key] };
    common[key] = set[key];
  }
  await f.store.setSettings(projectId, '__common__', common);
  await f.store.kvSet(JUDGE_KEY(projectId), JSON.stringify({ taskId: judge.id, active: true, routes }));
  return { judge, set };
}

describe('the store Authorizer approves only: the boot migration', () => {
  it('a project whose routes were people gets agents, never its people back; an agent route the Authorizer replaced comes back', async () => {
    const f = await fixture();
    const shop = await f.project('Shop');
    const ownReviewer = { layers: [{ kind: 'agent', prompt: 'Check the numbers twice.', maxRevisions: 2 }] };
    const { judge } = await oldJudge(f, shop.id, { responder: PERSON, confirm: ownReviewer, otherAttempts: 'keep' });
    // A project whose Responder was a person, Review route unset (inherited: a person).
    const studio = await f.project('Studio');
    const { judge: studioJudge } = await oldJudge(f, studio.id, { responder: PERSON });

    const report = (await retireJudgeRoutes(f.store, () => undefined))!;
    expect(report.failures).toEqual([]);
    // Shop: the person does not come back; its own agent Reviewer does.
    expect(await f.store.getSettings(shop.id, '__common__')).toEqual({ responder: AGENT, confirm: ownReviewer, otherAttempts: 'keep' });
    // Studio: neither the person nor the inherited person's Review.
    expect(await f.store.getSettings(studio.id, '__common__')).toEqual({ responder: AGENT, confirm: AGENT_REVIEW });
    expect(report.settings).toEqual(expect.arrayContaining([
      expect.objectContaining({ scopeKey: shop.id, key: 'responder', to: AGENT }),
      expect.objectContaining({ scopeKey: shop.id, key: 'confirm', to: ownReviewer, restored: true }),
      expect.objectContaining({ scopeKey: studio.id, key: 'responder', to: AGENT }),
      expect.objectContaining({ scopeKey: studio.id, key: 'confirm', to: AGENT_REVIEW }),
    ]));
    expect(report.settings).toHaveLength(4);

    // The judges approve as before, only that; an untouched prompt takes the current words; the record keeps no routes.
    for (const [project, avatar] of [[shop, judge], [studio, studioJudge]] as const) {
      const stored = (await f.store.getTask(avatar.id))!;
      expect(stored.params).toMatchObject({ judge: { approves: true }, avatar: { callableBy: ['@project'], roles: ['confirm'] }, prompt: judgeAvatarPrompt('project') });
      expect(JSON.parse((await f.store.kvGet(JUDGE_KEY(project.id)))!)).toEqual({ taskId: avatar.id, active: true });
    }
    // A developer's new task can be made again (against defaults forking it, it was refused).
    await f.api.createTask(await f.tokenFor('dev', shop.id), { projectId: shop.id, prompt: 'Ship it', draft: true });
    // Once: the next boot does nothing, and the record says what changed.
    expect(await retireJudgeRoutes(f.store)).toBeUndefined();
    expect(JSON.parse((await f.store.kvGet(JUDGE_MIGRATION_KEY))!)).toMatchObject({ settings: report.settings, judges: report.judges });
  });

  it('an autonomous project from before the store (no record, no switches): agents, and the judge keeps approving', async () => {
    const f = await fixture();
    const lab = await f.project('Lab');
    const autonomy = await f.api.makeAutonomous(f.owner, lab.id, 'project', { mayLoosen: true });
    // As it was before the store: no judge record, no `judge`, routes forking it in autonomous words, the old prompt.
    const avatar = autonomy.avatarTaskId;
    const { judge: _j, ...params } = (await f.store.getTask(avatar))!.params;
    const oldAutonomyPrompt = beforeMemoryWording(autonomyAvatarPrompt('project')).replace("you decide its agents' requests — for permissions, authorization, vault credentials, app connections —",
      'you answer questions, review work and decide requests — for permissions, authorization, vault credentials —');
    await f.store.updateTaskParams(avatar, { ...params, prompt: oldAutonomyPrompt, avatar: { callableBy: ['@everyone'], roles: ['responder', 'confirm'] } });
    await f.store.kvDelete(JUDGE_KEY(lab.id));
    await f.store.setSettings(lab.id, '__common__', { responder: forking(avatar, 'No human works on this project.'),
      confirm: { layers: [forking(avatar, 'No human reviews this project.')] } });
    expect(await f.store.kvGet(AUTONOMY_KEY(lab.id))).toBeTruthy();

    const report = (await retireJudgeRoutes(f.store, () => undefined))!;
    expect(await f.store.getSettings(lab.id, '__common__')).toEqual({ responder: AGENT, confirm: AGENT_REVIEW });
    const stored = (await f.store.getTask(avatar))!;
    expect(stored.params.judge).toBeUndefined(); // still the legacy judge: approving, as it always did
    expect(stored.params.avatar).toEqual({ callableBy: ['@everyone'], roles: ['confirm'] });
    expect(stored.params.prompt).toBe(autonomyAvatarPrompt('project'));
    expect(report.judges).toEqual([expect.objectContaining({ taskId: avatar, after: { approves: true }, promptUpdated: true })]);
    // Its developers' tasks can be made again, and it is still the judge that approves their requests.
    await f.api.createTask(await f.tokenFor('dev', lab.id), { projectId: lab.id, prompt: 'Merge', draft: true });
    expect(await projectJudge(f.store, lab.id)).toMatchObject({ task: { id: avatar }, duties: { approves: true }, active: true, legacy: true });
  });

  it('a judge that only answered is left doing nothing (reported); a Review step of a person someone added stays; other scopes and unfinished tasks move too', async () => {
    const f = await fixture();
    const shop = await f.project('Shop');
    const dev = await f.tokenFor('dev', shop.id);
    const draft = await f.api.createTask(dev, { projectId: shop.id, prompt: 'Later', draft: true });
    const done = await f.api.createTask(dev, { projectId: shop.id, prompt: 'Earlier', draft: true });
    const { judge, set } = await oldJudge(f, shop.id, {}, { approves: false, answers: true, reviews: false });
    // Someone put a person before the Authorizer's Review step by hand, in the organization's Task defaults.
    await f.store.setSettings('organization:org_personal', '__common__', { confirm: { layers: [PERSON_REVIEW.layers[0], set.confirm.layers[0]] } });
    // A draft made while it answered and reviewed carries the routes; a finished task keeps its history.
    for (const task of [draft, done]) {
      await f.store.patchTaskParams(task.id, { responder: set.responder });
      await f.store.setIntentConfirmer(task.intentId ?? task.id, 'confirm', set.confirm);
    }
    await f.store.saveView(done.id, { taskId: done.id, title: done.title, workflow: done.workflow, stage: 'done', status: 'done',
      messages: [], actions: [], state: {} } as any);
    // Before the migration such a draft could not even be queued: the Authorizer no longer answers or reviews.
    await expect(f.api.queueTask(dev, draft.id)).rejects.toThrow(/can't be forked as a (Responder|Reviewer)/);

    const report = (await retireJudgeRoutes(f.store, () => undefined))!;
    expect(report.failures).toEqual([]);
    expect(await f.store.getSettings(shop.id, '__common__')).toEqual({ responder: AGENT });
    expect(await f.store.getSettings('organization:org_personal', '__common__'))
      .toEqual({ confirm: { layers: [PERSON_REVIEW.layers[0], AGENT_REVIEW.layers[0]] } });
    expect(report.judges).toEqual([expect.objectContaining({ taskId: judge.id, after: { approves: false }, dormant: true })]);
    expect((await f.store.getTask(judge.id))!.params.judge).toEqual({ approves: false });

    expect((await f.store.getTask(draft.id))!.params).toMatchObject({ responder: AGENT, confirm: AGENT_REVIEW });
    expect(report.tasks.filter((change) => change.taskId === draft.id).map((change) => change.key).sort()).toEqual(['confirm', 'responder']);
    expect((await f.store.getTask(done.id))!.params.responder).toEqual(set.responder);
    await f.api.queueTask(dev, draft.id);
  });
});
