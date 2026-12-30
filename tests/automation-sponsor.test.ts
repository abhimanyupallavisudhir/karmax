import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { storeBackends } from './helpers/store-backends.js';
import type { Store } from '../src/store/db.js';
import { AuthorizationService } from '../src/platform/authorization.js';
import { KarmaxApi } from '../src/platform/api.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { WorldRegistry } from '../src/world/registry.js';
import { WorktreeProvider } from '../src/world/worktree.js';
import { Vault } from '../src/autonomy/vault.js';
import { CredentialBroker } from '../src/autonomy/broker.js';
import { ProfileResolver } from '../src/agent/profiles.js';
import { makeCoreActivities } from '../src/activities/core.js';
import { GithubEvents, recoverySeriesKey } from '../src/integrations/github-events.js';
import { REPAIR_TEMPLATE_ID, STORE_TASKS } from '../src/domain/task-store.js';
import { sponsoredBy } from '../src/domain/automation-sponsor.js';
import { SPONSOR_BACKFILL_KEY, SPONSOR_REFRESH_KEY, automationSponsor, sponsorAutomations,
  type SponsorReport } from '../src/platform/automation-sponsor.js';

/**
 * A task tavya makes for nobody must still be some person's (wiki
 * features/events-and-automations § Who an automation is for). forecasting #6,
 * a "Repair GitHub workflow" run of the series tavya installed with the project,
 * was reviewed by an agent and then waited 13 hours at Merge for its owner,
 * told "the task creator cannot merge" though it had none. Now the series is
 * its sponsor's: it merges as them, asks them, and is otherwise quiet for them.
 */
const RECOVERY = 'system:github-recovery';
const SLUG = 'acme/widgets';
let dirs: string[] = [];
const tmp = () => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-sponsor-')); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true }); dirs = []; });

/** Acme: Olga owns the organization (first), Pia owns the Site project, Bo is a member. */
async function people(store: Store) {
  const organization = await store.createOrganization({ name: 'Acme', ownerUserId: 'olga' });
  await store.setOrganizationMembership(organization.id, 'pia', 'member');
  await store.setOrganizationMembership(organization.id, 'bo', 'member');
  const site = await store.createProject('Site', {}, organization.id);
  await store.setProjectMembership(site.id, { kind: 'user', userId: 'pia' }, 'owner');
  const bare = await store.createProject('Bare', {}, organization.id);
  return { organization, site, bare };
}

async function platform(store: Store) {
  const authorization = await AuthorizationService.create(store);
  const tokens = new TokenAuthority(store);
  const broker = new CredentialBroker(new Vault(path.join(tmp(), 'vault')));
  const client = { workflow: { getHandle: () => ({ signal: async () => undefined, query: async () => undefined }),
    start: async () => ({}) } } as any;
  const api = new KarmaxApi({ store, client, taskQueue: 'test', tokens, authorization, broker, worlds: new WorldRegistry(), contentDir: tmp() });
  const events = new GithubEvents({ api, store, tokens });
  const system = async (projectId: string, organizationId: string) =>
    (await tokens.mintPrincipal('system:triggers', ['*'], projectId, 60_000, organizationId)).token;
  return { authorization, tokens, broker, api, events, system };
}

/** The series as tavya installed it before sponsors: for nobody, made with the installer's authority. */
async function oldSeries(store: Store, projectId: string, withVia: boolean, armed = true) {
  const repair = STORE_TASKS.find((entry) => entry.id === REPAIR_TEMPLATE_ID)!.task;
  return store.createTask({ projectId, title: repair.title, workflow: 'software-dev', workflowVersion: '1.30.0',
    params: { ...repair.params, prompt: repair.prompt, template: REPAIR_TEMPLATE_ID, ...(armed ? { triggerState: 'armed' } : { draft: true }),
      _authorization: { level: 'developer', scope: 'projects', principal: RECOVERY, projectIds: [projectId], capabilities: ['task:read'] } },
    ...(withVia ? { createdVia: { kind: 'system', principal: RECOVERY } } : {}) });
}

/** What a task's workflow publishes: its view, and the view.updated event its inbox is made from. */
async function publish(store: Store, taskId: string, v: { stage: string; status: string; waitingFor?: { kind: string; audience?: string[]; detail?: string } }) {
  await store.saveView(taskId, { taskId, title: 'Repair', workflow: 'software-dev', messages: [], actions: [], state: {}, agents: {},
    updatedAt: Date.now(), ...v } as never);
  await store.appendEvent({ taskId, type: 'view.updated', ts: Date.now(), payload: { stage: v.stage, status: v.status,
    waitingFor: v.waitingFor?.kind ?? null, waitingDetail: v.waitingFor?.detail ?? null } });
}

describe.each(storeBackends)('who an automation tavya installs is for ($name)', ({ open }) => {
  it('is whoever made the project, else the project\'s owner, else the organization\'s, and never someone who left', async () => {
    const store = await open();
    const { organization, site, bare } = await people(store);
    expect(await automationSponsor(store, site.id, 'bo')).toBe('bo');
    expect(await automationSponsor(store, site.id)).toBe('pia');
    expect(await automationSponsor(store, bare.id)).toBe('olga');
    // Someone outside the organization never sponsors anything.
    expect(await automationSponsor(store, site.id, 'stranger')).toBe('pia');
    await store.removeOrganizationMembership(organization.id, 'pia');
    expect(await automationSponsor(store, site.id)).toBe('olga');
  });

  it('installs the repair series for its sponsor, with its own bounded authority, without subscribing them', async () => {
    const store = await open();
    const { organization, site } = await people(store);
    const { events } = await platform(store);
    await events.ensureRecoveryTask(site.id, organization.id, { causedBy: 'bo' });
    const series = (await store.getTask((await store.kvGet(recoverySeriesKey(site.id)))!))!;
    expect(series.createdBy).toEqual({ kind: 'user', userId: 'bo' });
    expect(series.createdVia).toEqual({ kind: 'system', principal: RECOVERY });
    // Its authority is still tavya's, not a permission of Bo's made on his behalf.
    expect(series.params._authorization).toMatchObject({ principal: RECOVERY });
    expect((series.params._authorization as { delegationId?: string }).delegationId).toBeUndefined();
    expect(await store.subscribersFor(series.id)).toEqual([]);
    expect(await store.taskSponsoredBy(series)).toBe(RECOVERY);
    expect(await store.taskCreatorUserId(series.id)).toBe('bo');
  });

  it('takes whom a task is for only from the platform, never from a caller\'s arguments', async () => {
    const store = await open();
    const { organization, site } = await people(store);
    const { api, authorization, tokens } = await platform(store);
    await authorization.grant('system:test', { principalId: 'user:bo', scopeKey: `project:${site.id}`, profileId: 'developer' });
    const bo = (await tokens.mintPrincipal('user:bo', await authorization.capabilities('user:bo', site.id, organization.id),
      site.id, undefined, organization.id)).token;
    // As the HTTP route and MCP pass a request through: an extra createdBy naming the owner.
    const task = await api.createTask(bo, { projectId: site.id, title: 'Mine', prompt: 'x', draft: true,
      createdBy: { kind: 'user', userId: 'olga' } } as never);
    expect((await store.getTask(task.id))!.createdBy).toEqual({ kind: 'user', userId: 'bo' });
  });

  it('keeps routine runs out of the sponsor\'s inbox (no For me, no ring) and asks them when it needs them', async () => {
    const store = await open();
    const { organization, site } = await people(store);
    const { events, api, system, authorization } = await platform(store);
    await events.ensureRecoveryTask(site.id, organization.id);
    const seriesId = (await store.kvGet(recoverySeriesKey(site.id)))!;
    const { startedTaskId } = await api.fireTriggeredTask(await system(site.id, organization.id), seriesId, 'clone');
    const run = (await store.getTask(startedTaskId))!;
    expect(run.params.runOf).toBe(seriesId);
    expect(run.createdBy).toEqual({ kind: 'user', userId: 'pia' });
    expect(await store.taskSponsoredBy(run)).toBe(RECOVERY);
    expect(await store.subscribersFor(run.id)).toEqual([]);
    const inbox = () => store.listInbox('pia', organization.id);
    const deliveries = async () => (await store.db.prepare(`SELECT COUNT(*) AS n FROM delivery_outbox
      WHERE inboxId IN (SELECT id FROM inbox WHERE userId=?)`).get('pia') as { n: number }).n;

    // Working, then done: routine, and not hers to hear about.
    await publish(store, run.id, { stage: 'do', status: 'active' });
    await publish(store, run.id, { stage: 'done', status: 'done' });
    expect(await inbox()).toEqual([]);
    expect(Number(await deliveries())).toBe(0);

    // A Merge only she can confirm asks her: For me, and her devices ring.
    const second = (await store.getTask((await api.fireTriggeredTask(await system(site.id, organization.id), seriesId, 'clone')).startedTaskId))!;
    await publish(store, second.id, { stage: 'merge', status: 'waiting', waitingFor: { kind: 'human', audience: ['user:olga', '@creator'],
      detail: 'pia, who this task is for, cannot merge these pull requests on GitHub. Ask a listed project member with GitHub merge access to authorize the merge.' } });
    const asks = await inbox();
    expect(asks).toEqual([expect.objectContaining({ taskId: second.id, actionable: true })]);
    expect(Number(await deliveries())).toBeGreaterThan(0);

    // The contrast: a series Pia installed herself keeps telling her how its runs end.
    await authorization.grant('system:test', { principalId: 'user:pia', scopeKey: `project:${site.id}`, profileId: 'maintainer' });
    const own = await store.createTask({ projectId: site.id, title: 'Mine', workflow: 'software-dev', workflowVersion: '1.30.0',
      params: { prompt: 'x', runOf: seriesId }, createdBy: { kind: 'user', userId: 'bo' }, createdVia: { kind: 'system', principal: 'system:triggers' } });
    expect(await store.subscribersFor(own.id)).toEqual([{ kind: 'user', userId: 'bo' }]);
    await publish(store, own.id, { stage: 'done', status: 'done' });
    expect((await store.listInbox('bo', organization.id)).map((item) => item.kind)).toEqual(['update']);
  });

  // The back-fill on production: 128 series in 35 organizations, all made for nobody.
  it('gives every series tavya made for nobody its sponsor once, keeps the report, and re-sponsors one whose sponsor left', async () => {
    const store = await open();
    const { organization, site, bare } = await people(store);
    const recent = await oldSeries(store, site.id, true);
    const older = await oldSeries(store, bare.id, false);
    // Turned off by its project: the back-fill still finds it (a full scan, once).
    const off = await oldSeries(store, site.id, true, false);
    // What it must leave alone: a series a person installed, and the runs (history).
    const personal = await store.createTask({ projectId: site.id, title: 'Repair failed deploys', workflow: 'software-dev', workflowVersion: '1.30.0',
      params: { prompt: 'x', template: REPAIR_TEMPLATE_ID, triggers: [{ kind: 'event', type: 'github.workflow.failed', recurring: true }] },
      createdBy: { kind: 'user', userId: 'bo' } });
    const pastRun = await store.createTask({ projectId: site.id, title: 'Repair GitHub workflow CI', workflow: 'software-dev', workflowVersion: '1.30.0',
      params: { prompt: 'x', template: REPAIR_TEMPLATE_ID, runOf: recent.id }, createdVia: { kind: 'system', principal: 'system:triggers' } });

    const first = await sponsorAutomations(store);
    expect(first.backfilled).toEqual(expect.arrayContaining([
      { taskId: recent.id, projectId: site.id, to: 'pia', as: 'project owner' },
      { taskId: older.id, projectId: bare.id, to: 'olga', as: 'organization owner' },
      { taskId: off.id, projectId: site.id, to: 'pia', as: 'project owner' },
    ]));
    expect(first.backfilled).toHaveLength(3);
    expect(first).toMatchObject({ responsored: [], unsponsored: [], failures: [] });
    expect((await store.getTask(recent.id))!.createdBy).toEqual({ kind: 'user', userId: 'pia' });
    const backfilledOlder = (await store.getTask(older.id))!;
    expect(backfilledOlder.createdBy).toEqual({ kind: 'user', userId: 'olga' });
    // The older one gains the truthful record of who made it.
    expect(backfilledOlder.createdVia).toEqual({ kind: 'system', principal: RECOVERY });
    expect(await store.subscribersFor(older.id)).toEqual([]);
    expect((await store.getTask(personal.id))!.createdBy).toEqual({ kind: 'user', userId: 'bo' });
    expect((await store.getTask(pastRun.id))!.createdBy).toBeUndefined();
    expect(JSON.parse((await store.kvGet(SPONSOR_BACKFILL_KEY))!) as SponsorReport).toMatchObject({ backfilled: first.backfilled });

    // Idempotent: nothing more to do, and the back-fill's report is kept as it was.
    // Later boots read only armed tasks: no scan of every task's params on the startup path.
    const scan = vi.spyOn(store, 'tasksWhoseParamsMention');
    const kept = await store.kvGet(SPONSOR_BACKFILL_KEY);
    expect(await sponsorAutomations(store)).toMatchObject({ backfilled: [], responsored: [], failures: [] });
    expect(await store.kvGet(SPONSOR_BACKFILL_KEY)).toBe(kept);
    expect(await store.kvGet(SPONSOR_REFRESH_KEY)).toBeUndefined();

    // Pia leaves: the next boot gives her series to the organization's owner, once.
    await store.removeOrganizationMembership(organization.id, 'pia');
    const refreshed = await sponsorAutomations(store);
    expect(refreshed.responsored).toEqual([{ taskId: recent.id, projectId: site.id, from: 'pia', to: 'olga', as: 'organization owner' }]);
    expect((await store.getTask(recent.id))!.createdBy).toEqual({ kind: 'user', userId: 'olga' });
    expect(JSON.parse((await store.kvGet(SPONSOR_REFRESH_KEY))!)).toMatchObject({ responsored: refreshed.responsored });
    expect(await sponsorAutomations(store)).toMatchObject({ backfilled: [], responsored: [] });
    expect(await store.kvGet(SPONSOR_BACKFILL_KEY)).toBe(kept);
    // The turned-off one waits: landing never acts as someone who left, and turning it back on is a person's act.
    expect((await store.getTask(off.id))!.createdBy).toEqual({ kind: 'user', userId: 'pia' });
    expect(scan).not.toHaveBeenCalled();
  });

  it('lands a sponsored run its agent reviewed as the sponsor, and never names a creator that does not exist', async () => {
    const store = await open();
    const { organization, site } = await people(store);
    /** Who handed GitHub each landing (a direct merge or the merge queue). */
    const puts: string[] = [];
    const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const method = init.method ?? 'GET';
      if (method === 'GET') return Response.json({ number: 5, node_id: 'PR_node', html_url: `https://github.test/${SLUG}/pull/5`,
        state: 'open', merged: false, head: { ref: 'tavya/repair', sha: 'reviewed-head' }, base: { ref: 'main' } });
      if (method === 'PUT' && url.pathname.endsWith('/merge')) {
        puts.push(new Headers(init.headers).get('authorization') ?? '');
        return Response.json({ merged: true, sha: 'merge-sha', message: 'merged' });
      }
      // Green and mergeable: nothing but who merges stands in the way.
      if (url.pathname === '/graphql' && String(JSON.parse(String(init.body)).query).includes('PullRequestReadiness'))
        return Response.json({ data: { repository: { pullRequest: { id: 'PR_node', url: `https://github.test/${SLUG}/pull/5`, state: 'OPEN',
          isDraft: false, merged: false, headRefOid: 'reviewed-head', baseRefOid: 'base-head', viewerCanEnableAutoMerge: false,
          viewerCanMergeAsAdmin: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [] } } } } } });
      // The repository's merge queue takes it, from whoever lands it.
      if (url.pathname === '/graphql' && String(JSON.parse(String(init.body)).query).includes('enqueuePullRequest')) {
        puts.push(new Headers(init.headers).get('authorization') ?? '');
        return Response.json({ data: { enqueuePullRequest: { mergeQueueEntry: { id: 'queue-1' } } } });
      }
      return Response.json({ message: 'not found' }, { status: 404 });
    }) as typeof fetch;
    const canMerge = new Set(['pia', 'olga']);
    const app = {
      activeUserAccountId: async (userId: string) => `${userId}-account`,
      repositoryPermission: async (userId: string) => ({ slug: SLUG, permission: canMerge.has(userId) ? 'write' : 'read', canMerge: canMerge.has(userId) }),
      userAccessToken: async (userId: string) => `${userId}-token`,
    };
    const dir = tmp();
    const worlds = new WorldRegistry();
    worlds.register(new WorktreeProvider(path.join(dir, 'worlds')));
    const core = makeCoreActivities({ store, worlds, adapters: new Map(), profiles: new ProfileResolver(store, 'mock'),
      broker: new CredentialBroker(new Vault(path.join(dir, 'vault'))), githubPr: { apiBase: 'https://api.github.test', fetch: fetcher },
      contentDir: path.join(dir, 'content'), githubApp: app as any });
    const series = await oldSeries(store, site.id, true);
    const runFor = async (sponsor?: string) => store.createTask({ projectId: site.id, title: 'Repair GitHub workflow Deploy production',
      workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: 'x', template: REPAIR_TEMPLATE_ID, runOf: series.id },
      ...(sponsor ? { createdBy: { kind: 'user' as const, userId: sponsor } } : {}), createdVia: { kind: 'system', principal: 'system:triggers' } });
    const land = (taskId: string) => core.mergeGithubPrs({ id: taskId, kind: 'worktree', branch: 'tavya/repair', base: 'main',
      repo: dir, root: dir } as any, [{ repo: 'widgets', slug: SLUG, number: 5, url: `https://github.test/${SLUG}/pull/5`,
      state: 'open', headSha: 'reviewed-head' }]);

    // forecasting #6 as it was: for nobody, its Review an agent's (no person voted).
    const nobody = await land((await runFor()).id);
    expect(nobody).toMatchObject({ status: 'needs-authorizer', eligibleUserIds: ['pia'] });
    expect(nobody.detail).toMatch(/^This task is for nobody who can merge these pull requests\./);
    expect(nobody.detail).not.toMatch(/creator/i);
    expect(puts).toEqual([]);

    // Sponsored, it lands by itself, as Pia, with nobody asked.
    await sponsorAutomations(store);
    const sponsored = await runFor('pia');
    expect(sponsoredBy(sponsored, (await store.getTask(series.id))!)).toBe(RECOVERY);
    const landed = await land(sponsored.id);
    expect(landed, landed.detail).toMatchObject({ status: 'queued', actorUserId: 'pia' });
    expect(puts).toEqual(['Bearer pia-token']);

    // A sponsor who cannot merge on GitHub is named, and the members who can are asked.
    const bos = await runFor('bo');
    const refused = await land(bos.id);
    expect(refused).toMatchObject({ status: 'needs-authorizer', eligibleUserIds: ['pia'] });
    expect(refused.detail).toMatch(/^bo, who this task is for, cannot merge these pull requests on GitHub\. Ask a listed project member/);

    // A sponsor who left the organization: their GitHub account merges nothing for it.
    await store.removeOrganizationMembership(organization.id, 'pia');
    const left = await land(sponsored.id);
    expect(left).toMatchObject({ status: 'needs-authorizer' });
    expect(left.detail).toMatch(/^pia, who this task is for, has left the organization\./);
    expect(puts).toEqual(['Bearer pia-token']);
    const [required] = (await store.eventsOfTypes(sponsored.id, ['github.merge.authorization-required']));
    expect(required?.payload).toMatchObject({ taskFor: 'pia', taskForLeft: true });
  });
});
