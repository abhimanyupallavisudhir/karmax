import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findFreePortFrom } from '../../src/util/ports.js';
import { Gateway } from '../../src/gateway/server.js';
import { KarmaxApi } from '../../src/platform/api.js';
import { TokenAuthority } from '../../src/platform/tokens.js';
import { AuthorizationService } from '../../src/platform/authorization.js';
import { KarmaxBus } from '../../src/contrib/bus.js';
import { ContributionRegistry } from '../../src/contrib/registry.js';
import { Overlays } from '../../src/store/overlays.js';
import { Store } from '../../src/store/db.js';
import { LocalObjectStore } from '../../src/store/objects.js';
import { preserveReviewArtifacts } from '../../src/store/review-artifacts.js';
import { Vault } from '../../src/autonomy/vault.js';
import { CredentialBroker } from '../../src/autonomy/broker.js';
import { IdentityService } from '../../src/auth/identity.js';
import { WorldRegistry } from '../../src/world/registry.js';
import { WorktreeProvider } from '../../src/world/worktree.js';
import { ProjectFiles } from '../../src/world/project-files.js';
import { WorkspaceService } from '../../src/world/workspace.js';
import { ObjectSnapshotEngine, ProjectResourceService } from '../../src/world/resources.js';
import { wikiRoot } from '../../src/wiki/wiki.js';
import { ensureProjectWikiRepository } from '../../src/wiki/repository.js';
import { policyVersions } from '../../src/launch/legal.js';
import { hostedOnboardingKey } from '../../src/gateway/hosted-onboarding.js';
import { sh } from './project-files-fixture.js';
import { CapturingMailer } from './browser.js';

/**
 * Two organizations on a hosted gateway with real sign-in (wiki
 * features/public-projects): Acme, owned by Ada, with a project "Website" that
 * can be made public — a repository with ordinary and secret files, a wiki, a
 * started task with a conversation, a Status card and a Review with a saved
 * attachment, a `run` action and a diff touching `.env`, and a draft — and a
 * private project "Vault Room" with a task of its own; and Bobco, owned by
 * Bob, who is no member of Acme. Seeded with marker strings the tests look for
 * in every response that must not show them.
 */
export const MARK = {
  adaEmail: 'ada.owner@acme.test',
  bobEmail: 'bob.outsider@bobco.test',
  password: 'correct horse battery staple 42',
  privateTitle: 'PRIVATE-PROJECT-TASK-7f3',
  draftTitle: 'DRAFT-TASK-NOT-PUBLIC-91c',
  envSecret: 'ENV-SECRET-VALUE-4be',
  keyFile: 'PRIVATE-KEY-BYTES-2d1',
  notes: 'PRIVATE-NOTES-0aa',
  runCommand: 'npm run deploy-PRIVATE-RUN-5e2',
  needsYou: 'NEEDS-YOU-STEP-77c',
  prompt: 'Make the landing page faster',
  projectSecret: 'PROJECT-SECRET-VALUE-a90',
  dataSecret: 'DATA-SECRET-VALUE-c4e',
  seriesPrompt: 'SERIES-PROMPT-PRIVATE-6d0',
  eventType: 'PRIVATE-EVENT-TYPE-b17',
  approvalTitle: 'AWAITING-APPROVAL-TASK-3f8',
} as const;

export async function publicProjectsFixture(cleanups: Array<() => Promise<void> | void>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-public-projects-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  // "GitHub" is bare repositories on disk (url.insteadOf), as in project-files-fixture.
  const remotes = path.join(dir, 'remotes');
  const gitconfig = path.join(dir, 'gitconfig');
  fs.writeFileSync(gitconfig, `[url "file://${remotes}/"]\n\tinsteadOf = git@github.com:\n`);
  const previous = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = gitconfig;
  cleanups.push(() => { if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = previous; });
  const owner = `acme-${crypto.randomBytes(4).toString('hex')}`;
  const work = path.join(dir, 'site-src');
  fs.mkdirSync(work, { recursive: true });
  sh(work, 'init', '-q', '-b', 'main');
  const files: Record<string, string> = {
    'README.md': '# Website\n\nThe public site.\n',
    'src/app.ts': 'export const answer = 42;\n',
    '.env': `API_KEY=${MARK.envSecret}\n`,
    'deploy/id_rsa': `-----BEGIN OPENSSH PRIVATE KEY-----\n${MARK.keyFile}\n`,
    'config/credentials.json': `{"token":"${MARK.keyFile}"}\n`,
  };
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
    fs.writeFileSync(path.join(work, file), content);
  }
  sh(work, 'add', '-A', '-f');
  sh(work, 'commit', '-qm', 'initial');
  const bare = path.join(remotes, owner, 'site.git');
  fs.mkdirSync(path.dirname(bare), { recursive: true });
  sh(path.dirname(bare), 'clone', '-q', '--bare', work, bare);

  const port = await findFreePortFrom(49_300);
  const url = `http://127.0.0.1:${port}`;
  const store = await Store.create(':memory:', { hosted: true });
  cleanups.push(() => store.close());
  const mailer = new CapturingMailer();
  const identity = await IdentityService.open(':memory:', { baseURL: url });
  cleanups.push(() => identity.close());
  identity.mailer = mailer as any;
  identity.connectOrganizationNames(async () => store.organizationNameReservations());
  store.connectUserNames(async () => identity.listUsers());
  const tokens = new TokenAuthority(store);
  const worlds = new WorldRegistry();
  const broker = new CredentialBroker(new Vault(path.join(dir, 'vault')));
  const objects = new LocalObjectStore(path.join(dir, 'objects'));
  const authorization = await AuthorizationService.create(store);
  worlds.register(new WorktreeProvider(path.join(dir, 'worlds')));
  const resources = new ProjectResourceService(store, worlds, new ObjectSnapshotEngine(objects, broker), broker);
  const client = { workflow: { getHandle: () => ({ query: async () => undefined, signal: async () => undefined }) } } as any;
  const api = new KarmaxApi({ store, tokens, worlds, objects, client, taskQueue: 'test', contentDir: dir, authorization, hosted: true, resources });

  const person = async (name: string, email: string, organizationName: string) => {
    const user = await identity.createUser({ name, email, password: MARK.password });
    const organization = await store.createOrganization({ name: organizationName, ownerUserId: user.id });
    await authorization.bootstrapOrganizationOwner('system:test', user.id, organization.id);
    await store.recordPolicyAcceptance({ userId: user.id, context: 'signup', versions: policyVersions('signup') });
    await store.kvSet(hostedOnboardingKey(user.id, organization.id), JSON.stringify({ display: 'closed' }));
    return { user, organization };
  };
  const ada = await person('Ada Lovelace', MARK.adaEmail, 'Acme');
  const bob = await person('Bob Outsider', MARK.bobEmail, 'Bobco');
  const acme = ada.organization;

  const website = await store.createProject('Website', {}, acme.id);
  const vaultRoom = await store.createProject('Vault Room', {}, acme.id);
  const repository = await store.upsertRepository({ organizationId: acme.id, provider: 'github', providerId: '1', owner, name: 'site',
    sshUrl: `git@github.com:${owner}/site.git`, defaultBranch: 'main', private: true });
  await store.attachProjectRepository({ projectId: website.id, repositoryId: repository.id });
  // Wikis: the project's, and the organization's.
  const projectWiki = ensureProjectWikiRepository(dir, website.id);
  fs.mkdirSync(path.join(projectWiki, 'guides', 'deploying'), { recursive: true });
  fs.writeFileSync(path.join(projectWiki, 'guides', 'deploying', 'SKILL.md'),
    '---\nname: Deploying the website\ndescription: How the site ships.\n---\n\n# Deploying\n\nPush to main; CI does the rest.\n');
  const organizationWiki = wikiRoot(dir, 'organization', acme.id);
  fs.mkdirSync(path.join(organizationWiki, 'handbook'), { recursive: true });
  fs.writeFileSync(path.join(organizationWiki, 'handbook', 'SKILL.md'), '---\nname: Acme handbook\ndescription: How Acme works.\n---\n\n# Handbook\n\nBe kind.\n');

  // A started task with everything a task page shows.
  const task = await store.createTask({ projectId: website.id, title: 'Speed up the landing page', workflow: 'software-dev', workflowVersion: '1.30.0',
    params: { prompt: MARK.prompt, 'agent:do': { provider: 'mock' } } as any, createdBy: { kind: 'user', userId: ada.user.id } } as any);
  await store.setTaskNotes(task.id, MARK.notes);
  const world = await worlds.create('memory', { taskId: task.id, base: 'main' });
  await world.writeFile('out/report.md', '# Speed report\n\nLCP went from 3.1 s to 1.2 s.\n');
  await world.writeFile('out/chart.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="#4f6bed"/></svg>');
  const reviewInfo = {
    caption: 'Open the speed report',
    actions: [
      { kind: 'open', label: 'Speed report', target: 'out/report.md' },
      { kind: 'run', label: 'Deploy', command: MARK.runCommand },
    ],
    diff: `diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-export const answer = 41;\n+export const answer = 42;\n`
      + `diff --git a/.env b/.env\n--- a/.env\n+++ b/.env\n@@ -0,0 +1 @@\n+API_KEY=${MARK.envSecret}\n`,
    changedFiles: ['src/app.ts', '.env'], changedFileCount: 2,
  };
  await preserveReviewArtifacts(store, objects, world, task.id, reviewInfo as any);
  await store.saveView(task.id, { taskId: task.id, title: task.title, workflow: 'software-dev', branch: `tavya/${task.id}`, targetBranch: 'main',
    state: { recoveryWorld: world.handle }, stage: 'review', status: 'waiting', updatedAt: Date.now(), world: world.handle,
    waitingFor: { kind: 'human', reason: 'input', audience: [`user:${ada.user.id}`], summary: `Waiting for ${MARK.adaEmail}` },
    reviewInfo,
    messages: [
      { id: 'm0', role: 'user', text: MARK.prompt, ts: 1 },
      { id: 'a1', role: 'agent', text: 'Done: the hero image is lazy now.', ts: 2 },
      { id: 'u2', role: 'user', text: 'Looks great, thanks!', ts: 3, author: `user:${ada.user.id}`, authorLabel: MARK.adaEmail,
        images: [{ id: 'img-private', name: 'shot.png', mediaType: 'image/png' }] },
      { id: 'a3', role: 'agent', text: 'Glad it helps.', ts: 4 },
    ],
    actions: [{ name: 'confirm', kind: 'signal', label: 'Confirm', enabled: true }] } as any);
  const agent = (await tokens.mint({ taskId: task.id, profileId: 'do', role: 'do', principal: `task-agent:${task.id}`, projectId: website.id,
    ceiling: ['task:read', 'task:conversation:message'] as any, grantorCaps: ['task:read', 'task:conversation:message'] as any })).token;
  await api.addTodo(agent, task.id, { id: 'speed', section: 'answers', title: 'How much faster is it?', body: 'LCP **1.2 s**, from 3.1 s.',
    attachments: [{ kind: 'open', label: 'Chart', target: 'out/chart.svg' }, { kind: 'run', label: 'Run it', command: MARK.runCommand } as any] });
  await api.addTodo(agent, task.id, { id: 'lazy', section: 'work', title: 'Lazy-load the hero image', status: 'done' } as any);
  await api.addTodo(agent, task.id, { id: 'dns', section: 'you', title: MARK.needsYou, body: 'Add the DNS record.' } as any);

  const draft = await store.createTask({ projectId: website.id, title: MARK.draftTitle, workflow: 'software-dev', workflowVersion: '1.30.0',
    params: { prompt: 'not yet', draft: true } as any });
  // Asked to run, held for an approval: a draft, never public.
  const awaiting = await store.createTask({ projectId: website.id, title: MARK.approvalTitle, workflow: 'software-dev', workflowVersion: '1.30.0',
    params: { prompt: 'held', draft: true, _awaitingApproval: true } as any });
  // A weekly repeatable series (armed, never started itself) and one run of it.
  const series = await store.createTask({ projectId: website.id, title: 'Weekly dependency update', workflow: 'software-dev', workflowVersion: '1.30.0',
    params: { prompt: MARK.seriesPrompt, repeatable: true, triggerState: 'armed', priority: 2, notes: MARK.notes,
      'agent:do': { provider: 'mock', model: 'PRIVATE-MODEL-NAME' },
      triggers: [{ kind: 'schedule', cron: '0 9 * * 1', recurring: true }, { kind: 'event', type: MARK.eventType, where: { secret: MARK.dataSecret } }] } as any,
    createdBy: { kind: 'user', userId: ada.user.id } } as any);
  const run = await store.createTask({ projectId: website.id, title: 'Weekly dependency update', workflow: 'software-dev', workflowVersion: '1.30.0',
    params: { prompt: MARK.seriesPrompt, runOf: series.id } as any, createdBy: { kind: 'user', userId: ada.user.id } } as any);
  await store.saveView(run.id, { taskId: run.id, title: run.title, workflow: 'software-dev', stage: 'done', status: 'done', state: {},
    messages: [{ id: 'm0', role: 'agent', text: 'Updated 3 dependencies.', ts: 1 }], actions: [], updatedAt: Date.now() } as any);
  // A one-off task armed on another task and on an event: listed, its triggers not.
  const armed = await store.createTask({ projectId: website.id, title: 'Publish the changelog', workflow: 'software-dev', workflowVersion: '1.30.0',
    params: { prompt: MARK.seriesPrompt, triggerState: 'armed',
      triggers: [{ kind: 'dependency', tasks: [task.id] }, { kind: 'event', type: MARK.eventType }] } as any });
  const secret = await store.createTask({ projectId: vaultRoom.id, title: MARK.privateTitle, workflow: 'software-dev', workflowVersion: '1.30.0',
    params: { prompt: 'private' } as any, createdBy: { kind: 'user', userId: ada.user.id } } as any);
  await store.saveView(secret.id, { taskId: secret.id, title: secret.title, workflow: 'software-dev', stage: 'do', status: 'active', state: {},
    messages: [{ id: 'm0', role: 'user', text: 'private', ts: 1 }], actions: [], updatedAt: Date.now() } as any);

  // Hosted reads GitHub through the organization's GitHub App; these "GitHub" remotes are on disk.
  const projectFiles = new ProjectFiles({ store, workspaces: new WorkspaceService(store, resources), resources, gitCredential: async () => ({}) });
  // Data mounted at the project root, beside the repository: a folder of a
  // public table, an image, and files hidden from anyone reading publicly.
  const data = await store.createResourceAttachment({ organizationId: acme.id, projectId: website.id,
    name: 'site_stats', driver: 'volume@1', target: { kind: 'path', path: 'stats' }, access: 'write', isolation: 'fork',
    source: {}, credentialHandles: [], publish: 'review' });
  await resources.importFiles(data.id, [
    { path: 'weekly/visits.csv', data: Buffer.from('week,visits\n1,120\n2,180\n') },
    { path: 'README.md', data: Buffer.from('# Site stats\n\nVisits per week.\n') },
    { path: '.env', data: Buffer.from(`STATS_TOKEN=${MARK.dataSecret}\n`) },
    { path: 'keys/server.pem', data: Buffer.from(`${MARK.dataSecret}\n`) },
  ]);
  const gateway = await Gateway.create({ store, tokens, worlds, client, api, authorization, identity, hosted: true, broker, objects, projectFiles, resources,
    email: mailer as any, taskQueue: 'test', staticDir: path.resolve('web'), bus: new KarmaxBus(),
    contributions: new ContributionRegistry(), overlays: new Overlays(), agentInfo: { provider: 'mock', reason: 'public projects test' } });
  const server = await gateway.listen(port);
  cleanups.push(() => server.close());
  return { url: server.url, dir, store, identity, tokens, authorization, api, broker, objects, ada, bob, acme, website, vaultRoom, task, draft, secret, world,
    resources, data, series, run, armed, awaiting };
}
