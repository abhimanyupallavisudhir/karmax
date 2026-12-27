#!/usr/bin/env node
// The canary suite: real tasks on a deployed tavya before Promote may take its
// commit to production (wiki ops/canary). Real workflow engine, real agents on
// the cheapest capable model of each harness, real E2B computers, in the
// canary organization setup.mjs made.
//
//   CANARY_TOKEN=tvp_… node scripts/canary/canary.mjs --url https://staging.tavya.io \
//     [--revision <sha>] [--only a,b] [--report canary.json] [--status <sha>] [--max-computers 10] [--timeout 25]
//
// Scenarios run at once, at most --max-computers computers between them (E2B's
// team is shared with production). A scenario that fails fails the run, unless
// quarantine.json lists it, or its failure is of a known shape that tests
// nothing of tavya (KNOWN_FLAKES in lib.mjs): that one runs once more, with new
// tasks, and the retry is in the report, the commit status Promote reads and a
// workflow warning. The run's cost includes what the organization's CEO and
// Authorizer spent on it. The verdict is the commit status
// canary/staging (--status, with GH_TOKEN and GITHUB_REPOSITORY), pending while
// it runs. Every task a run makes is cancelled and archived after it, and the
// projects it made are deleted.
//
// Exit codes: 0 passed, 1 a scenario failed, 2 the run could not be judged
// (the instance changed or was unreachable, or the canary is not set up).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Api, CanaryFailure, Scenario, describeView, fail, isQuarantined, knownFlake, markdownReport, sleep, slug, summarize } from './lib.mjs';
import { CANARY_ORG, CHAT_FIXTURE_TITLE, MAX_COMPUTERS, PROJECTS } from './config.mjs';
import { SCENARIOS, projectTasks } from './scenarios.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export const CONTEXT = 'canary/staging';

export function parseArgs(argv) {
  const options = { maxComputers: MAX_COMPUTERS, timeoutMinutes: 25 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--url') options.url = argv[++i];
    else if (arg === '--revision') options.revision = argv[++i].toLowerCase();
    else if (arg === '--only') options.only = argv[++i].split(',').map((id) => id.trim()).filter(Boolean);
    else if (arg === '--skip') options.skip = argv[++i].split(',').map((id) => id.trim()).filter(Boolean);
    else if (arg === '--report') options.report = argv[++i];
    else if (arg === '--status') options.status = argv[++i].toLowerCase();
    else if (arg === '--max-computers') options.maxComputers = Number(argv[++i]);
    else if (arg === '--timeout') options.timeoutMinutes = Number(argv[++i]);
    else fail(`unknown argument ${arg}`);
  }
  if (!options.url) fail('--url is required');
  return options;
}

export function readQuarantine(file = path.join(here, 'quarantine.json')) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')).scenarios ?? {}; } catch { return {}; }
}

/** A short id for this run, in task titles and project names. */
const runIdOf = (revision) => `${new Date().toISOString().slice(5, 16).replace(/[-:T]/g, '')}${revision ? `-${revision.slice(0, 7)}` : ''}`;

/** Computers as a counted resource: a scenario waits until its share is free. */
class Pool {
  constructor(size) { this.free = size; this.waiting = []; }
  async take(count) {
    while (count > this.free) await new Promise((resolve) => this.waiting.push(resolve));
    this.free -= count;
  }
  give(count) { this.free += count; for (const wake of this.waiting.splice(0)) wake(); }
}

async function recordStatus(env, sha, state, description, log) {
  if (!sha || !env.GH_TOKEN || !env.GITHUB_REPOSITORY) return;
  const target = env.GITHUB_RUN_ID ? `${env.GITHUB_SERVER_URL ?? 'https://github.com'}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : undefined;
  const response = await fetch(`${env.GITHUB_API_URL ?? 'https://api.github.com'}/repos/${env.GITHUB_REPOSITORY}/statuses/${sha}`, {
    method: 'POST',
    headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${env.GH_TOKEN}`, 'content-type': 'application/json',
      'x-github-api-version': '2022-11-28', 'user-agent': 'tavya-canary' },
    body: JSON.stringify({ state, context: CONTEXT, description: description.slice(0, 140), ...(target ? { target_url: target } : {}) }),
  }).catch((error) => ({ ok: false, status: error.message }));
  if (!response.ok) log(`could not record ${CONTEXT} on ${sha}: ${response.status}`);
}

/** What the run reuses: the organization, its fixture projects, its CEO and the long conversation. */
async function fixtures(api, url) {
  const org = (await api.get('/api/organizations')).find((candidate) => candidate.slug === CANARY_ORG.slug);
  if (!org) fail(`no organization "${CANARY_ORG.slug}" on ${url}: run scripts/canary/setup.mjs`);
  const projects = await api.get(`/api/organizations/${org.id}/projects`);
  const byName = new Map(projects.map((project) => [project.name, project]));
  for (const spec of PROJECTS) if (!byName.has(spec.name)) fail(`the canary organization has no project "${spec.name}": run scripts/canary/setup.mjs`);
  const ceoProject = projects.find((project) => project.coordinator);
  if (!ceoProject) fail('the canary organization has no CEO project');
  const autonomy = (await api.get(`/api/projects/${ceoProject.id}/autonomy`))?.autonomy;
  if (!autonomy?.coordinatorTaskId) fail('the canary organization is not autonomous: run scripts/canary/setup.mjs');
  const ceo = await api.get(`/api/tasks/${autonomy.coordinatorTaskId}`).then((view) => ({ id: autonomy.coordinatorTaskId, num: view?.num, view }));
  const listed = await api.get(`/api/projects/${byName.get('Chat history').id}/tasks`).catch(() => []);
  const chatFixture = (Array.isArray(listed) ? listed : listed?.tasks ?? []).find((task) => task.title === CHAT_FIXTURE_TITLE);
  return { org, byName, ceoProject, ceo, avatarTaskId: autonomy.avatarTaskId, chatFixture };
}

export async function runCanary(options, env = process.env, log = console.log) {
  const startedAt = Date.now();
  const token = env.CANARY_TOKEN?.trim();
  if (!token) fail('CANARY_TOKEN is required');
  const api = new Api({ url: options.url, token });
  const quarantine = readQuarantine(options.quarantineFile);
  const runId = runIdOf(options.revision);
  const scenarios = SCENARIOS.filter((scenario) => (!options.only || options.only.includes(scenario.id))
    && !(options.skip ?? []).includes(scenario.id));
  if (options.only) for (const id of options.only) if (!SCENARIOS.some((scenario) => scenario.id === id)) fail(`no scenario ${id}`);

  const ready = await api.get('/api/health/ready');
  if (options.revision && ready?.revision !== options.revision) fail(`${options.url} serves ${ready?.revision ?? 'an unreported commit'}, not ${options.revision}`);
  const fixture = await fixtures(api, options.url);
  await sweep(api, fixture.org, log).catch((error) => log(`Could not sweep earlier runs: ${error.message}`));
  await recordStatus(env, options.status, 'pending', `running ${scenarios.length} scenarios`, log);
  log(`Canary ${runId} on ${options.url}${options.revision ? ` at ${options.revision.slice(0, 12)}` : ''}: ${scenarios.map((scenario) => scenario.id).join(', ')}`);

  const ctx = {
    api, runId, url: options.url, org: fixture.org, ceo: fixture.ceo, ceoProject: fixture.ceoProject, chatFixture: fixture.chatFixture,
    avatarTaskId: fixture.avatarTaskId,
    project: (name) => fixture.byName.get(name) ?? fail(`no fixture project ${name}`),
    deleteProject: async (project) => {
      for (let attempt = 0; attempt < 5; attempt++) {
        const reply = await api.request('DELETE', `/api/projects/${project.id}`, { confirmName: project.name }, { expect: null });
        if (reply.status < 300 || reply.status === 404) return;
        await sleep(10_000);
      }
    },
    browser: options.browser,
  };
  const taskUrl = (task, project) => `${api.base}/${fixture.org.slug}/${slug(project?.name ?? '')}/tasks/${task.num ?? task.id}`;
  const pool = new Pool(Math.max(1, options.maxComputers));
  const deadline = startedAt + options.timeoutMinutes * 60_000;

  const overheadBefore = await organizationUsage(api, fixture, startedAt);
  /** One attempt at a scenario: its own tasks, steps and cleanup. */
  const attempt = async (spec) => {
    const s = new Scenario({ id: spec.id, title: spec.title, api, run: { taskUrl }, log });
    const result = { id: spec.id, title: spec.title, covers: spec.covers ?? [], status: 'passed', steps: s.steps, tasks: s.tasks, notes: s.notes, ms: 0 };
    await pool.take(spec.computers ?? 0);
    const began = Date.now();
    try {
      let timer;
      await Promise.race([spec.run(s, ctx), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new CanaryFailure(`the run's ${options.timeoutMinutes} minutes ran out`)), Math.max(0, deadline - Date.now()));
      })]).finally(() => clearTimeout(timer));
    } catch (error) {
      result.status = 'failed';
      result.error = String(error?.message ?? error);
      result.failedStep = s.steps.find((step) => !step.ok)?.name ?? 'start';
      if (!s.steps.some((step) => !step.ok)) s.steps.push({ name: result.failedStep, ok: false, ms: 0, error: result.error });
      // Where each of its tasks stood, for the report.
      for (const task of s.tasks) {
        const view = await api.get(`/api/tasks/${task.id}`).catch(() => undefined);
        task.state = describeView(view);
        task.label = `${task.label} (${task.state})`;
      }
    } finally {
      result.ms = Date.now() - began;
      pool.give(spec.computers ?? 0);
    }
    result.cost = await costOf(api, s.tasks.filter((task) => task.cancel !== false));
    await cleanUp(api, s, log, result.status === 'failed');
    return result;
  };

  const results = await Promise.all(scenarios.map((spec) => withFlakeRetry({ spec, attempt, api, quarantine, deadline, env, log })));

  // A run is of one commit: one staging moved under is no verdict.
  const after = await api.get('/api/health/ready').catch(() => undefined);
  const moved = options.revision && after?.revision !== options.revision;
  const verdict = summarize(results, quarantine);
  // What the organization's own CEO and Authorizer spent on the run (avatar-chain's CEO turn, its decide calls).
  const overheadAfter = await organizationUsage(api, fixture, startedAt);
  const overhead = overheadBefore && overheadAfter ? { modelUsd: overheadAfter.modelUsd - overheadBefore.modelUsd,
    computeUsd: overheadAfter.computeUsd - overheadBefore.computeUsd, tasks: overheadAfter.tasks } : undefined;
  if (overhead) overhead.totalUsd = overhead.modelUsd + overhead.computeUsd;
  const cost = [...results.map((result) => result.cost), overhead].reduce((sum, part) => ({ modelUsd: sum.modelUsd + (part?.modelUsd ?? 0),
    computeUsd: sum.computeUsd + (part?.computeUsd ?? 0), known: sum.known && Boolean(part) }), { modelUsd: 0, computeUsd: 0, known: true });
  cost.totalUsd = cost.modelUsd + cost.computeUsd;
  const endedAt = Date.now();
  const report = { url: options.url, revision: options.revision, runId, startedAt, endedAt, results, quarantine, cost: cost.known ? cost : undefined, overhead, verdict,
    requests: api.requests, networkRetries: api.retries };
  if (moved) { verdict.state = 'error'; verdict.description = `${options.url} moved to ${after?.revision ?? 'an unknown commit'} during the run; not judged`; }
  const markdown = markdownReport(report);
  log(`\n${markdown}`);
  if (options.report) fs.writeFileSync(options.report, `${JSON.stringify(report, null, 2)}\n`);
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, markdown);
  const minutes = ((endedAt - startedAt) / 60_000).toFixed(0);
  await recordStatus(env, options.status, verdict.state, `${verdict.description} (${minutes} min${cost.known ? `, $${cost.totalUsd.toFixed(2)}` : ''})`, log);
  return report;
}

/**
 * A scenario's result: its first attempt's, unless that failed in a known shape that tests nothing of tavya
 * (KNOWN_FLAKES), when it is the second attempt's, which records the first (`retried`), its cost included. Never a
 * third, and never for a quarantined failure (it decides nothing) or once the run's time is up.
 */
export async function withFlakeRetry({ spec, attempt, api, quarantine = {}, deadline = Infinity, env = {}, log = () => undefined, now = Date.now }) {
  const first = await attempt(spec);
  const flake = first.status === 'failed' && !isQuarantined(first, quarantine) && now() < deadline
    ? await knownFlake(first, api).catch(() => undefined) : undefined;
  if (!flake) return first;
  log(`  RETRY ${spec.id}: ${flake.why}`);
  const second = await attempt(spec);
  second.retried = { flake: flake.id, why: flake.why, failedStep: first.failedStep, error: first.error, tasks: first.tasks, ms: first.ms };
  second.ms += first.ms;
  second.cost = first.cost && second.cost ? { modelUsd: first.cost.modelUsd + second.cost.modelUsd, computeUsd: first.cost.computeUsd + second.cost.computeUsd,
    totalUsd: first.cost.totalUsd + second.cost.totalUsd } : undefined;
  second.notes.unshift(`failed at "${first.failedStep}" as a known flake (${flake.why}), so it ran once more: ${String(first.error).slice(0, 300)}`);
  if (env.GITHUB_ACTIONS) log(`::warning title=Canary retried ${spec.id}::${flake.why}; it ${second.status === 'passed' ? 'passed' : 'failed again'} on its retry`);
  return second;
}

/**
 * What the canary organization's standing tasks have spent, with the tasks of its CEO project made since `since`
 * (the Authorizer's decide calls): the run's share is the difference across it. Those tasks are no scenario's own,
 * so the scenarios' costs left them out (until #1790, about a third of a run's model tokens).
 */
async function organizationUsage(api, fixture, since) {
  const ids = [fixture.ceo.id, fixture.avatarTaskId].filter(Boolean);
  const made = (await projectTasks(api, fixture.ceoProject.id)).filter((task) => Number(task.createdAt) >= since && !ids.includes(task.id));
  const cost = await costOf(api, [...ids, ...made.map((task) => task.id)].map((id) => ({ id })));
  return cost && { ...cost, tasks: made.length };
}

/** What a scenario's tasks cost, from tavya's own records (GET /api/tasks/:id/usage). */
async function costOf(api, tasks) {
  let modelUsd = 0, computeUsd = 0;
  for (const task of tasks) {
    const reply = await api.request('GET', `/api/tasks/${task.id}/usage`, undefined, { expect: null }).catch(() => undefined);
    if (reply?.status !== 200) return undefined;
    modelUsd += Number(reply.json?.modelUsd) || 0;
    computeUsd += Number(reply.json?.computeUsd) || 0;
  }
  return { modelUsd, computeUsd, totalUsd: modelUsd + computeUsd };
}

/**
 * Cancel what the scenario made, then its own cleanups, newest first. After a
 * pass its tasks are archived too; after a failure they stay in the lists, and
 * what a cleanup marks `keep` stays a day, so the report's links show it.
 */
async function cleanUp(api, s, log, failed) {
  for (const task of s.tasks.filter((candidate) => candidate.cancel !== false)) {
    await api.request('POST', `/api/tasks/${task.id}/signal`, { signal: 'cancel' }, { expect: null }).catch(() => undefined);
    if (!failed) await api.request('POST', `/api/tasks/${task.id}/archive`, { archived: true }, { expect: null }).catch(() => undefined);
  }
  for (const { what, undo, keep } of s.cleanups.reverse()) {
    if (failed && keep) { s.note(`kept ${what} for a day, for its evidence`); continue; }
    try { await undo(); } catch (error) { log(`  could not clean up ${what} of ${s.id}: ${error.message}`); }
  }
}

/** What earlier runs left: chain projects a day old (kept after a failure, or a run that died), their tasks, and their
 * organization vault items ("Canary shop key …"). */
export async function sweep(api, org, log, now = Date.now()) {
  const old = (at) => now - Number(at ?? now) > 24 * 60 * 60_000;
  const items = await api.get(`/api/vault/items?organizationId=${org.id}`);
  for (const item of (Array.isArray(items) ? items : items?.items ?? []).filter((candidate) => /^Canary shop key \d/.test(candidate.label) && old(candidate.provenance?.at))) {
    const reply = await api.request('DELETE', `/api/vault/items/${item.id}?organizationId=${org.id}`, undefined, { expect: null }).catch(() => undefined);
    log(`Swept ${item.label} from an earlier run (${reply?.status ?? 'no answer'})`);
  }
  const projects = await api.get(`/api/organizations/${org.id}/projects`);
  for (const project of projects.filter((candidate) => /^Shop \d/.test(candidate.name) && old(candidate.createdAt))) {
    const tasks = await api.get(`/api/projects/${project.id}/tasks`).catch(() => []);
    for (const task of Array.isArray(tasks) ? tasks : tasks?.tasks ?? [])
      await api.request('POST', `/api/tasks/${task.id}/signal`, { signal: 'cancel' }, { expect: null }).catch(() => undefined);
    const reply = await api.request('DELETE', `/api/projects/${project.id}`, { confirmName: project.name }, { expect: null }).catch(() => undefined);
    log(`Swept ${project.name} from an earlier run (${reply?.status ?? 'no answer'})`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
    if (process.env.CANARY_BROWSER !== '0') {
      const { openBrowser } = await import('./browser.mjs');
      options.browser = await openBrowser(options.url, process.env.CANARY_TOKEN).catch((error) => {
        console.log(`No browser for the Chat check: ${error.message}`);
        return undefined;
      });
    }
    const report = await runCanary(options);
    await options.browser?.close();
    process.exit(report.verdict.state === 'success' ? 0 : report.verdict.state === 'failure' ? 1 : 2);
  } catch (error) {
    await options?.browser?.close().catch(() => undefined);
    const message = error instanceof CanaryFailure ? error.message : String(error?.stack ?? error);
    console.error(`The canary could not run: ${message}`);
    if (options?.status) await recordStatus(process.env, options.status, 'error', `could not run: ${message}`, console.log);
    process.exit(2);
  }
}
