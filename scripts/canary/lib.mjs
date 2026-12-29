// The canary suite's plumbing (scripts/canary/canary.mjs): an API client for a
// deployed tavya, scenario steps that say exactly where a run failed, waits on
// tasks, and the run's report. Dependency-free on purpose, like smoke.mjs:
// Deploy runs it from a sparse checkout of `scripts` with nothing installed.
import crypto from 'node:crypto';

export class CanaryFailure extends Error {}
export const fail = (message) => { throw new CanaryFailure(message); };
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const randomCode = (length = 10) => Array.from(crypto.randomBytes(length), (byte) => String.fromCharCode(97 + (byte % 26))).join('');
export const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');
/** The console's slug of a name (src/cli/refs.ts slug). */
export const slug = (name) => String(name).toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'x';

/**
 * One deployed tavya, as a person with a personal token sees it. No Origin
 * header: the gateway's same-origin check passes a request without one. A
 * request is never retried on an HTTP answer — a 5xx during a canary run is a
 * finding — only when the connection itself failed, and only for reads; each
 * such retry is counted in the report.
 */
export class Api {
  constructor({ url, token, fetchImpl = fetch, timeoutMs = 60_000 }) {
    this.base = url.replace(/\/+$/, '');
    this.token = token;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.retries = 0;
    this.requests = 0;
  }

  async request(method, route, body, { expect = [200, 201, 204], timeoutMs = this.timeoutMs, raw = false, headers = {} } = {}) {
    const attempts = method === 'GET' ? 3 : 1;
    for (let attempt = 1; ; attempt++) {
      this.requests++;
      let response;
      try {
        response = await this.fetch(`${this.base}${route}`, {
          method, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
          headers: { accept: 'application/json', 'user-agent': 'tavya-canary', authorization: `Bearer ${this.token}`,
            ...(body !== undefined && !raw ? { 'content-type': 'application/json' } : {}), ...headers },
          body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
        });
      } catch (error) {
        if (attempt < attempts) { this.retries++; await sleep(2_000 * attempt); continue; }
        fail(`${method} ${route} did not answer: ${error?.cause?.message ?? error.message}`);
      }
      const text = await response.text();
      let json;
      try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
      if (expect && !expect.includes(response.status))
        fail(`${method} ${route} answered ${response.status}: ${(json?.error ?? text).toString().slice(0, 300)}`);
      return { status: response.status, json, text };
    }
  }
  async get(route, options) { return (await this.request('GET', route, undefined, options)).json; }
  async post(route, body = {}, options) { return (await this.request('POST', route, body, options)).json; }
  async put(route, body = {}, options) { return (await this.request('PUT', route, body, options)).json; }
  async patch(route, body = {}, options) { return (await this.request('PATCH', route, body, options)).json; }
  async del(route, body, options) { return (await this.request('DELETE', route, body, options)).json; }
}

/** The fields of a task view the canary reads, with everything a failure needs to say where it stood. */
export function describeView(view) {
  if (!view) return 'no view';
  const waiting = view.waitingFor ? `, waiting for ${view.waitingFor.kind}${view.waitingFor.reason ? `/${view.waitingFor.reason}` : ''}`
    + `${view.waitingFor.summary ? ` (${String(view.waitingFor.summary).slice(0, 160)})` : ''}` : '';
  return `stage ${view.stage}, status ${view.status}${waiting}${view.error ? `, error: ${String(view.error).slice(0, 300)}` : ''}`;
}

/** Agent messages of a view or conversation, newest last; tavya's own setup notices are not the agent's. */
export const agentMessages = (messages) => (messages ?? []).filter((message) => message?.role === 'agent'
  && !String(message?.text ?? '').startsWith('Setup warning:'));
/** The task's agent is done with its turn: it waits for a person, a Review or its Finish, or it is finished. Not a
 * queue (agentSlot, credential, retry), a job or a timer: those resume the same turn's work. */
export const turnIsOver = (view) => view && view.status !== 'active' && (['review', 'done'].includes(view.stage)
  || ['human', 'confirm', 'parent'].includes(view.waitingFor?.kind) || view.status === 'blocked');
export const textOf = (message) => String(message?.text ?? '');

/**
 * One scenario of one run: its steps, the tasks it made (for links and
 * cleanup), and helpers over the API. A step that throws ends the scenario
 * there; the report names it.
 */
export class Scenario {
  constructor({ id, title, api, run, log }) {
    this.id = id;
    this.title = title;
    this.api = api;
    this.run = run;
    this.log = log;
    this.steps = [];
    this.tasks = [];
    this.cleanups = [];
    this.notes = [];
  }

  /** A named step: its time, and on failure its message. */
  async step(name, body) {
    const started = Date.now();
    const entry = { name, ok: false, ms: 0 };
    this.steps.push(entry);
    try {
      const detail = await body();
      entry.ok = true;
      entry.ms = Date.now() - started;
      if (typeof detail === 'string' && detail) entry.detail = detail.slice(0, 300);
      this.log(`  ok    ${this.id} › ${name} (${Math.round(entry.ms / 1000)} s)${entry.detail ? ` — ${entry.detail}` : ''}`);
      return detail;
    } catch (error) {
      entry.ms = Date.now() - started;
      entry.error = String(error?.message ?? error).slice(0, 2000);
      this.log(`  FAIL  ${this.id} › ${name} (${Math.round(entry.ms / 1000)} s) — ${entry.error}`);
      throw error;
    }
  }

  note(text) { this.notes.push(text); }
  /** Undone when the run ends, newest first. `keep`: not after a failure, so its links still show what happened
   * (the next run's sweep removes it a day later). */
  cleanup(what, undo, { keep = false } = {}) { this.cleanups.push({ what, undo, keep }); }

  /** Remember a task this scenario made or met, for the report's links and for cleanup. */
  track(task, { label, project, cancel = true } = {}) {
    if (!task?.id || this.tasks.some((known) => known.id === task.id)) return task;
    this.tasks.push({ id: task.id, num: task.num, label: label ?? task.title ?? task.id, url: this.run.taskUrl(task, project), cancel });
    return task;
  }

  async view(taskId) { return this.api.get(`/api/tasks/${encodeURIComponent(taskId)}?messages=200`); }
  async conversation(taskId, role = 'do') {
    return (await this.api.get(`/api/tasks/${encodeURIComponent(taskId)}/conversation?role=${encodeURIComponent(role)}`))?.messages ?? [];
  }

  /**
   * Poll a task until `done(view, messages)` answers something truthy. A task
   * that failed or was cancelled, or (`failOnHuman`) waits on a person outside
   * Review when the predicate expected otherwise, fails at once with where it stood.
   */
  async waitFor(taskId, what, done, { timeoutMs = 10 * 60_000, intervalMs = 5_000, failOnHuman = false } = {}) {
    const deadline = Date.now() + timeoutMs;
    let view;
    for (;;) {
      view = await this.view(taskId);
      const answer = await done(view, view?.messages ?? []);
      if (answer) return answer;
      if (view?.status === 'blocked' && view.waitingFor?.reason === 'error')
        fail(`${what}: the task stopped on an error (${describeView(view)}${view.waitingFor.detail ? `: ${String(view.waitingFor.detail).slice(0, 400)}` : ''})`);
      if (['failed', 'cancelled'].includes(view?.status) || ['failed', 'cancelled'].includes(view?.stage))
        fail(`${what}: the task ${view.status === 'failed' || view.stage === 'failed' ? 'failed' : 'was cancelled'} (${describeView(view)})`);
      if (failOnHuman && view?.waitingFor?.kind === 'human' && view.stage !== 'review')
        fail(`${what}: the task waits for a person instead (${describeView(view)})`);
      if (Date.now() > deadline) fail(`${what}: not within ${Math.round(timeoutMs / 60_000)} min (${describeView(view)})`);
      await sleep(intervalMs);
    }
  }

  /** The first agent message after `after` messages that satisfies `test`; fails if the agent finished saying something else. */
  async waitForReply(taskId, what, test, { after = 0, timeoutMs = 10 * 60_000, role = 'do' } = {}) {
    let said = '';
    return this.waitFor(taskId, what, async (view) => {
      const replies = agentMessages(role === 'do' ? view?.messages : await this.conversation(taskId, role)).slice(after);
      const found = replies.find((message) => test(textOf(message), message));
      if (found) return found;
      if (replies.length) said = textOf(replies.at(-1));
      // Its turn is over and it said something else: waiting longer changes nothing.
      if (replies.length && turnIsOver(view))
        fail(`${what}: the agent said ${JSON.stringify(said.slice(0, 400))} (${describeView(view)})`);
      return undefined;
    }, { timeoutMs });
  }

  async message(taskId, text) {
    return this.api.post(`/api/tasks/${encodeURIComponent(taskId)}/signal`, { signal: 'followUp', text, role: 'do' });
  }
}

/** Whether a quarantine entry covers this result. An entry with `when` (a regular expression) covers only a
 * failure whose message matches it, so the scenario still catches every other way of failing; without it, the
 * whole scenario. */
export function isQuarantined(result, quarantine = {}) {
  const entry = quarantine[result.id];
  if (!entry) return false;
  if (!entry.when) return true;
  const step = result.steps?.find((candidate) => !candidate.ok);
  return result.status === 'failed' && new RegExp(entry.when).test(String(step?.error ?? result.error ?? ''));
}

/** Results a quarantine entry speaks of: those it covers, and passing ones (their entry can come out). */
const quarantineNoted = (result, quarantine) => isQuarantined(result, quarantine) || (quarantine[result.id] && result.status === 'passed');

/** The canary's verdict on a whole run, from its scenarios' results. */
export function summarize(results, quarantine = {}) {
  const gating = results.filter((result) => !isQuarantined(result, quarantine));
  const failed = gating.filter((result) => result.status === 'failed');
  const skipped = results.filter((result) => result.status === 'skipped');
  const passed = gating.filter((result) => result.status === 'passed');
  const quarantined = results.filter((result) => quarantineNoted(result, quarantine));
  const retried = results.filter((result) => result.retried);
  const state = failed.length ? 'failure' : 'success';
  const parts = [`${passed.length}/${gating.length} passed`];
  if (failed.length) parts.push(`failed: ${failed.map((result) => `${result.id} at "${result.failedStep}"`).join(', ')}`);
  if (quarantined.length) parts.push(`quarantined: ${quarantined.map((result) => `${result.id} (${result.status === 'passed' ? 'passed: can come out' : result.status})`).join(', ')}`);
  if (skipped.length) parts.push(`skipped: ${skipped.map((result) => result.id).join(', ')}`);
  if (retried.length) parts.push(`retried once: ${retried.map((result) => `${result.id} (${result.retried.flake})`).join(', ')}`);
  return { state, description: parts.join('; '), failed, passed, quarantined, skipped, retried };
}

const money = (usd) => `$${usd < 0.1 ? usd.toFixed(3) : usd.toFixed(2)}`;
const minutes = (ms) => `${(ms / 60_000).toFixed(1)} min`;

/** The run's report in Markdown: verdict first, then one row per scenario with its step and links. */
export function markdownReport({ url, revision, startedAt, endedAt, results, quarantine = {}, cost, overhead, verdict }) {
  const lines = [];
  lines.push(`### Canary ${verdict.state === 'success' ? 'passed' : 'FAILED'} on ${url}${revision ? ` at \`${revision.slice(0, 12)}\`` : ''}`);
  lines.push('');
  lines.push(`${verdict.description}. ${minutes(endedAt - startedAt)}${cost ? `, ${money(cost.totalUsd)} (models ${money(cost.modelUsd)}, computers ${money(cost.computeUsd)})` : ''}.`);
  lines.push('');
  for (const result of verdict.failed) {
    const step = result.steps.find((candidate) => !candidate.ok);
    lines.push(`**${result.id}** failed at **${result.failedStep}**: ${step?.error ?? result.error ?? 'unknown'}`);
    for (const task of result.tasks) lines.push(`- ${task.label}: ${task.url}`);
    lines.push('');
  }
  lines.push('| Scenario | Result | Step | Time | Cost | Tasks |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  for (const result of results) {
    const mark = result.status === 'passed' ? '✅' : result.status === 'skipped' ? '⏭️' : '❌';
    const q = (quarantineNoted(result, quarantine) ? ` (quarantined: ${quarantine[result.id].reason})` : '')
      + (result.retried ? ` (retried once: ${result.retried.flake})` : '');
    const step = result.status === 'passed' ? `${result.steps.length} steps` : result.status === 'skipped' ? result.error ?? '' : result.failedStep;
    const tasks = [...(result.retried?.tasks ?? []), ...result.tasks].map((task) => `[${task.num ? `#${task.num}` : task.label}](${task.url})`).join(' ');
    lines.push(`| ${result.id} | ${mark} ${result.status}${q} | ${String(step).replace(/\|/g, '\\|')} | ${minutes(result.ms)} | ${result.cost ? money(result.cost.totalUsd) : ''} | ${tasks} |`);
  }
  if (overhead) lines.push(`| CEO and Authorizer | ${overhead.tasks} tasks of this run |  |  | ${money(overhead.totalUsd)} |  |`);
  const notes = results.flatMap((result) => result.notes.map((note) => `- ${result.id}: ${note}`));
  if (notes.length) lines.push('', '**Notes**', ...notes);
  return `${lines.join('\n')}\n`;
}

/** The failed step's message of a result, where a known shape is looked for. */
const failureOf = (result) => String(result.steps?.find((step) => !step.ok)?.error ?? result.error ?? '');

/**
 * Failures of a known shape that test nothing of tavya: a model's or provider's own shortfall, or staging's capacity
 * (wiki ops/canary § Flakes). A scenario that fails so is run once more, with new tasks, and the retry is recorded in
 * the report, the commit status and a workflow warning; a second failure, or one of any other shape, fails the run,
 * and so opens a repair task. Each is as narrow as the evidence that names it: a stall of tavya's own never matches.
 * The cost of the rule: a real bug that fails only sometimes, in one of these shapes, can pass on its retry (#1380's
 * depended on a Reviewer choosing revise, and would not have matched any of them).
 */
export const KNOWN_FLAKES = [
  { id: 'host-load', why: 'staging\'s host held a turn without a computer for its load (#1306): staging\'s capacity, not the commit',
    test: (result) => /waiting for agentSlot|Waiting for host (load|memory)/i.test(failureOf(result)) },
  { id: 'provider', why: 'the model provider answered overloaded, rate-limited or with a server error',
    test: (result) => /\b(Anthropic|OpenAI|OpenRouter)\b[^.]{0,40}\b(429|5\d\d)\b|overloaded_error|rate[ _-]?limit/i.test(failureOf(result)) },
  { id: 'never-tried', why: 'the agent never called get_credential, so nothing of tavya was tried (#1240)',
    test: (result) => result.id === 'job-grant' && /the agent never called get_credential/.test(failureOf(result)) },
  { id: 'paused-itself', why: 'B\'s agent paused itself instead of reporting (#1407)',
    test: (result) => result.id === 'avatar-chain' && /B's agent paused itself without reporting/.test(failureOf(result)) },
  { id: 'prompt-copy', why: 'the CEO\'s agent did not pass A\'s prompt on whole (#1417)',
    test: (result) => result.id === 'avatar-chain' && /the CEO's agent did not pass it on whole/.test(failureOf(result)) },
  // The fork's own setup, native session fork and session start all happened, and then its model said nothing (#1732).
  // A missing session.forked or session.started is tavya's fork, and is not this.
  { id: 'model-silent', why: 'the fork\'s session started and its model then said nothing (#1732)',
    async test(result, api) {
      if (!result.id.startsWith('fork-') || result.failedStep !== 'fork at the first turn' || !/the fork's answer: not within/.test(failureOf(result))) return false;
      const fork = result.tasks.find((task) => task.label.startsWith('fork of '));
      if (!fork) return false;
      const events = await api.get(`/api/tasks/${fork.id}/events?since=0&limit=1000`).catch(() => undefined);
      const list = Array.isArray(events) ? events : events?.events ?? [];
      const started = list.findIndex((event) => event?.type === 'session.started');
      return list.some((event) => event?.type === 'session.forked') && started >= 0
        && !list.slice(started).some((event) => event?.type === 'agent.activity' && event.payload?.kind === 'message');
    } },
];

/** The known flake a failed result is, or undefined. */
export async function knownFlake(result, api, flakes = KNOWN_FLAKES) {
  if (result.status !== 'failed') return undefined;
  for (const flake of flakes) if (await flake.test(result, api)) return flake;
  return undefined;
}
