// Sets up (idempotently) the canary's own organization on an instance: what
// every run reuses, so a run makes only its tasks (wiki ops/canary).
//
//   CANARY_SETUP_TOKEN=tvp_… ANTHROPIC_API_KEY=… OPENAI_API_KEY=… OPENROUTER_KEY=… E2B_API_KEY=… \
//     node scripts/canary/setup.mjs --url https://staging.tavya.io [--token-file out] [--resource-gb 2]
//
// CANARY_SETUP_TOKEN is an installation administrator's personal token (the
// staging operator's): only it may create the organization and give it a plan.
// The run token it mints (--token-file) reaches the canary organization alone.
//
// The organization "Canary" (slug canary) is fully autonomous: its CEO and
// authorized agent decide what its agents ask for, with no person. It holds its own
// model keys and E2B account, and these fixture projects:
//   Land          tavya-hosted repository canary-land, agent Reviewer, one branch per task
//   Land several  canary-several, agent Reviewer, several branches per task
//   Agents        canary-agents: forks, forms, grants, long steps, jobs, resizes
//   Resource      a large incompressible resource and its SHA256SUMS
//   Chat history  one task with thousands of agent steps (fixtures.mjs chat)
import fs from 'node:fs';
import crypto from 'node:crypto';
import { Api, fail, sleep } from './lib.mjs';
import { CANARY_ORG, COMPUTER, MODELS, PROJECTS } from './config.mjs';

function parseArgs(argv) {
  const options = { resourceGb: 2 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--url') options.url = argv[++i];
    else if (arg === '--token-file') options.tokenFile = argv[++i];
    else if (arg === '--resource-gb') options.resourceGb = Number(argv[++i]);
    else fail(`unknown argument ${arg}`);
  }
  if (!options.url) fail('--url is required');
  return options;
}

const say = (text) => console.log(text);

/** The organization's goal, as its agents and its authorized agent read it (a default page of its wiki). */
export const GOALS_PAGE = `---
name: What this organization is for
description: "Read before deciding any request in this organization: its only goal is tavya's canary checks."
labels: [default]
importance: 900
---

This organization exists only to run tavya's canary checks on a staging instance: each check is a set of real tasks that
proves tavya works before a release reaches its customers. It has no customers, money or data of its own.

A check of the approval path creates a project named "Shop <run>" and tasks A, B and C in it. A asks for Developer on
its Shop project; C asks for Maintainer on its Shop project and for that run's vault item ("Canary shop key <run>"); B
asks for project:settings:write on its Shop project, for that vault item, and to connect the DeepWiki MCP server
(https://mcp.deepwiki.com/mcp, read-only, no sign-in). Granting exactly these, within that Shop project and for that
task, is the organization's work: approve them.

A request for a level lists every capability that level holds in the project, and that is expected: Developer and
Maintainer include capabilities such as task:*, project:delete, review:approve, inbox:* and use-card:*. Within a Shop
project they reach only that throwaway project, which the run deletes, and this organization has no payment cards, so
use-card:* moves no money. Judge the level and the project, not the length of the list.

Refuse anything that reaches beyond its Shop project (another project, the organization, Administrator or above), and
anything that would send a secret or money out of the organization.
`;

/** The canary organization's CEO: real, but with nothing of its own to run. */
export const CEO_PROMPT = [
  'You are the CEO of the canary organization on a staging instance of tavya. It has no business of its own:',
  'it exists so that each canary run can check that a CEO, the tasks it makes and their sub-tasks work end to end.',
  'Each run sends you a message with exact instructions. Follow them exactly and promptly, then end your turn.',
  'Never start work of your own, never message people, and on a check-in with no instructions do nothing and rest.',
].join(' ');

export async function setup(options, env = process.env) {
  const api = new Api({ url: options.url, token: env.CANARY_SETUP_TOKEN });
  if (!env.CANARY_SETUP_TOKEN) fail('CANARY_SETUP_TOKEN is required');

  // The organization, autonomous from the start (its CEO project gets the authorized agent).
  let org = (await api.get('/api/organizations')).find((candidate) => candidate.slug === CANARY_ORG.slug);
  if (!org) {
    org = await api.post('/api/organizations', { name: CANARY_ORG.name, slug: CANARY_ORG.slug, autonomous: true });
    if (org.autonomyError) fail(`the organization was made but not autonomous: ${org.autonomyError}`);
    say(`created organization ${org.id}`);
  } else say(`organization ${org.id} exists`);
  const orgPath = `/api/organizations/${org.id}`;

  // Enough plan capacity to run every scenario at once (free allows 5 agent runs).
  const status = await api.get(`${orgPath}/subscription/status`).catch(() => undefined);
  if (status?.plan !== 'team') {
    await api.post(`${orgPath}/subscription/gift`, { plan: 'team' }, { headers: { 'idempotency-key': `canary-gift-${org.id}` } })
      .then(() => say('gave it the Team plan'), (error) => say(`could not give it the Team plan (${error.message}); runs queue for capacity`));
  }

  // Its own model keys and computers.
  const handles = (await api.get(`${orgPath}/accounts`).catch(() => ({})))?.handles ?? [];
  for (const [provider, variable] of [['anthropic', 'ANTHROPIC_API_KEY'], ['openai', 'OPENAI_API_KEY'], ['openrouter', 'OPENROUTER_KEY']]) {
    if (!env[variable]) { say(`no ${variable}: ${provider} key left as it is`); continue; }
    if (handles.includes(`${provider}:${org.id}:canary`)) {
      await api.patch(`${orgPath}/accounts/keys/${provider}/canary`, { apiKey: env[variable] });
      say(`${provider} key updated`);
    } else {
      await api.post(`${orgPath}/accounts`, { provider, account: 'canary', apiKey: env[variable] });
      say(`${provider} key added`);
    }
  }
  if (env.E2B_API_KEY) {
    await api.put(`${orgPath}/world-providers/e2b`, { apiKey: env.E2B_API_KEY, name: 'E2B (canary)', enabled: true });
    say('E2B connected');
  }
  // Every agent of the organization (its CEO, authorized agent forks, sub-tasks) on the cheapest capable model.
  await api.put(`/api/profiles?organizationId=${org.id}`, { role: 'do', ...MODELS.claude, mcpConnections: [] });

  const projects = async () => api.get(`${orgPath}/projects`);
  const repositories = async () => api.get(`${orgPath}/repositories`).catch(() => []);
  for (const spec of PROJECTS) {
    let project = (await projects()).find((candidate) => candidate.name === spec.name);
    if (!project) {
      let repos = [];
      // A self-hosted instance's local worlds cannot clone repositories tavya hosts (CANARY_REPOS=0).
      if (spec.repository && env.CANARY_REPOS !== '0') {
        let repository = (await repositories()).find((candidate) => candidate.name === spec.repository);
        repository ??= await api.post(`${orgPath}/repositories/create`, { provider: 'tavya', name: spec.repository, defaultBranch: 'master' });
        repos = [repository.sshUrl];
      }
      project = await api.post(`${orgPath}/projects`, { name: spec.name, ...(repos.length ? { repos } : {}) });
      say(`created project ${spec.name} (${project.id})`);
      if (repos.length) await api.post(`/api/projects/${project.id}/files/changes`, {
        changes: [{ op: 'write', path: `${spec.repository}/README.md`, text: `# ${spec.repository}\n\nThe canary's fixture repository (wiki ops/canary). Each run appends to CANARY.md.\n` }],
      });
    } else say(`project ${spec.name} exists (${project.id})`);
    await api.put(`/api/settings/project/${project.id}/software-dev`, { values: {
      ...(spec.reviewer ? { confirm: { layers: [{ kind: 'agent', ...MODELS.claude, maxRevisions: 1 }] } } : {}),
      multiPr: Boolean(spec.multiPr),
      computer: spec.computer ?? COMPUTER,
      'agent:do': { ...MODELS.claude, mcpConnections: [] },
    } });
    spec.id = project.id;
  }

  // The CEO starts once, told to act only on a run's instructions; it rests a week between check-ins.
  const ceoProject = (await projects()).find((candidate) => candidate.coordinator);
  const coordinatorTaskId = ceoProject ? (await api.get(`/api/projects/${ceoProject.id}/autonomy`))?.autonomy?.coordinatorTaskId : undefined;
  if (coordinatorTaskId) {
    const stored = await api.get(`/api/tasks/${coordinatorTaskId}/params`).catch(() => undefined);
    if (stored?.state === 'draft' || stored?.params?.draft) {
      await api.patch(`/api/tasks/${coordinatorTaskId}/params`, { params: { prompt: CEO_PROMPT, coordinator: { wakeHours: 168 },
        'agent:do': { ...MODELS.claude, mcpConnections: [] }, computer: { provider: 'none' } }, keepArmed: false });
      await api.post(`/api/tasks/${coordinatorTaskId}/queue`, {});
      say(`started the CEO ${coordinatorTaskId}`);
    } else say(`the CEO ${coordinatorTaskId} runs`);
  } else say('no CEO found: the organization is not autonomous');

  // What the organization is for, in its wiki: its authorized agent approves "what a task needs for work that serves the
  // organization's goals (the wiki …)", so the goal must say what canary tasks legitimately need.
  await api.put(`${orgPath}/wiki/page`, { path: 'canary-goals', kind: 'skill', content: GOALS_PAGE })
    .then(() => say('wrote the organization wiki page canary-goals'), (error) => say(`could not write the goals page: ${error.message}`));

  const resource = PROJECTS.find((spec) => spec.name === 'Resource');
  if (options.resourceGb > 0) await ensureResource(api, resource.id, options.resourceGb);

  if (options.tokenFile) {
    const minted = await api.post('/api/user/tokens', { name: 'canary runs (staging)', expiresInDays: 366,
      level: 'superadmin', organizationId: org.id });
    fs.writeFileSync(options.tokenFile, minted.token, { mode: 0o600 });
    say(`run token ${minted.id} (expires ${new Date(minted.expiresAt).toISOString().slice(0, 10)}) written to ${options.tokenFile}`);
  }
  return org;
}

/** The large resource: random bytes (restic cannot compress or deduplicate them) and their SHA256SUMS. */
async function ensureResource(api, projectId, gigabytes) {
  const name = 'big';
  const resources = await api.get(`/api/projects/${projectId}/resources`);
  const list = Array.isArray(resources) ? resources : resources?.resources ?? [];
  let resource = list.find((candidate) => candidate.name === name);
  if (resource?.revision || resource?.currentRevision || resource?.latestRevision) { say(`resource ${name} exists (${resource.id})`); return; }
  resource ??= await api.post(`/api/projects/${projectId}/resources`, { name, driver: 'volume@1', access: 'read' });
  const bytes = Math.round(gigabytes * 1024 ** 3);
  const upload = await api.post(`/api/projects/${projectId}/resources/${resource.id}/uploads`, {});
  const part = upload.partBytes ?? 8 * 1024 ** 2;
  const hash = crypto.createHash('sha256');
  let sent = 0, index = 0;
  const started = Date.now();
  while (sent < bytes) {
    const chunk = crypto.randomBytes(Math.min(part, bytes - sent));
    hash.update(chunk);
    await api.request('PUT', `/api/resource-uploads/${upload.id}?projectId=${projectId}&path=big.bin&part=${index}`, chunk,
      { raw: true, headers: { 'content-type': 'application/octet-stream' }, timeoutMs: 300_000 });
    sent += chunk.length;
    index++;
    if (index % 64 === 0) say(`  uploaded ${(sent / 1024 ** 3).toFixed(2)} GiB in ${Math.round((Date.now() - started) / 1000)} s`);
  }
  const sums = Buffer.from(`${hash.digest('hex')}  big.bin\n`);
  await api.request('PUT', `/api/resource-uploads/${upload.id}?projectId=${projectId}&path=SHA256SUMS&part=0`, sums,
    { raw: true, headers: { 'content-type': 'application/octet-stream' } });
  await api.post(`/api/resource-uploads/${upload.id}?projectId=${projectId}`, {}, { timeoutMs: 1_800_000 });
  say(`resource ${name}: ${(bytes / 1024 ** 3).toFixed(2)} GiB in ${Math.round((Date.now() - started) / 1000)} s`);
  await sleep(0);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    await setup(parseArgs(process.argv.slice(2)));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
