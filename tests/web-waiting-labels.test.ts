import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const app = readFileSync(fileURLToPath(new URL('../web/app.js', import.meta.url)), 'utf8');

function extractFunction(name: string): string {
  const start = app.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`${name} not found`);
  const open = app.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < app.length; i++) {
    if (app[i] === '{') depth++;
    else if (app[i] === '}' && --depth === 0) return app.slice(start, i + 1);
  }
  throw new Error(`${name} is unterminated`);
}

function extractConst(name: string): string {
  const start = app.indexOf(`const ${name} =`);
  if (start < 0) throw new Error(`${name} not found`);
  return app.slice(start, app.indexOf(';', start) + 1);
}

const context = vm.createContext({
  esc: (value: unknown) => String(value),
  pipeline: () => '',
  fmtReset: (at: number) => `at ${at}`,
  liveRoleFor: () => 'do',
  organizationById: () => ({ features: [] }),
  globalRoute: () => '/org/settings',
  // `cancelling` holds the tasks whose cancel click has not yet been reflected by
  // the server; the list patcher reads it through pendingCancellationView().
  S: { tasks: [], cancelling: new Set<string>() },
});
vm.runInContext(
  [
    extractFunction('listState'),
    extractFunction('patchLifecycleView'),
    extractFunction('patchTaskListFromEvent'),
    extractFunction('pendingCancellationView'),
    extractFunction('waitingLabel'),
    extractFunction('accountWaitReason'),
    extractFunction('machineWhy'),
    extractFunction('waitingText'),
    extractFunction('waitDeadline'),
    extractConst('WORK_STATUS'),
    extractConst('RUN_NOW_TIP'),
    extractFunction('workStatusKey'),
    extractFunction('workStatusText'),
    extractFunction('presenceDetail'),
    extractConst('ACCOUNT_PROVIDER_LABELS'),
    extractFunction('storageFull'),
    extractFunction('setupFixes'),
    extractFunction('setupFix'),
    extractFunction('setupFixHtml'),
    extractFunction('fixesHtml'),
    extractConst('SUBSCRIPTION_LOGINS'),
    extractConst('PLAN_FLAGS'),
    extractConst('featureOn'),
    extractConst('ALL_API_KEY_PROVIDERS'),
    extractConst('apiKeyProviders'),
    extractConst('INSTALLATION_PLACES'),
    extractConst('PROVIDER_BILLING'),
    extractFunction('addAccountHref'),
    extractFunction('addLoginFix'),
    extractFunction('providerBillingFix'),
    extractFunction('namedPlaces'),
    extractFunction('waitTitle'),
    extractFunction('conversationWaitNotice'),
    extractFunction('recheckHtml'),
    extractFunction('offersAccountRecheck'),
    extractConst('accountWaitKey'),
    extractConst('accountRechecks'),
    extractFunction('humanWaitDetail'),
    extractFunction('conversationTextKey'),
    extractFunction('conversationInputRequest'),
    extractConst('PARKED_WAITS'),
    extractFunction('stoppedHold'),
    extractFunction('taskStatus'),
    extractFunction('stageLabel'),
    extractFunction('statusTone'),
    extractFunction('statusHtml'),
    extractFunction('viewStatusHtml'),
    extractFunction('needsYou'),
    extractFunction('landingResolve'),
    extractFunction('rowTime'),
    extractFunction('fmtWhen'),
    extractFunction('rowWhen'),
    extractFunction('runSubRow'),
    extractFunction('runPageRow'),
    extractFunction('conversationPresence'),
    // Its computer being set up: the phase under way (web/app.js liveSetup).
    ...['setupStep', 'setupEnded', 'setupCause', 'setupPhaseText', 'liveSetup', 'liveSetupText'].map(extractFunction),
  ].join('\n'),
  context,
);

const stageLabel = context.stageLabel as (view: Record<string, any>) => string;
const waitDeadline = context.waitDeadline as (until: number) => string;
const waitingText = context.waitingText as (wait: Record<string, any>) => string;
const workStatusText = context.workStatusText as (status: string, until?: number, untilReset?: boolean) => string;
const workStatusKey = context.workStatusKey as (status: string, untilReset?: boolean) => string;
const WORK_STATUS = vm.runInContext('WORK_STATUS', context) as Record<string, [string, string]>;
const conversationWaitNotice = context.conversationWaitNotice as (view: Record<string, any>) => string;
const humanWaitDetail = context.humanWaitDetail as (view: Record<string, any>) => string;
const conversationInputRequest = context.conversationInputRequest as (
  view: Record<string, any>,
  entries: Array<Record<string, any>>,
) => string;
const runSubRow = context.runSubRow as (run: Record<string, any>) => string;
const runPageRow = context.runPageRow as (run: Record<string, any>) => string;
const conversationPresence = context.conversationPresence as (
  view: Record<string, any>,
  turn: Record<string, any>,
) => { label: string; tone: string };
const patchTaskListFromEvent = context.patchTaskListFromEvent as (event: Record<string, any>) => boolean;

describe('waiting labels in task summaries', () => {
  it('shows the public input stage while retaining other pipeline stages', () => {
    expect(stageLabel({
      stage: 'do',
      status: 'waiting',
      state: { humanPauseOrigin: 'do' },
      waitingFor: { kind: 'human', detail: 'The agent finished its turn.' },
    })).toBe('Needs you: an answer');
    expect(stageLabel({
      stage: 'review',
      status: 'waiting',
      state: {},
      waitingFor: { kind: 'human', detail: 'Review this proposal.' },
    })).toBe('Needs you: an answer');
    expect(stageLabel({
      stage: 'merge',
      status: 'waiting',
      state: {},
      waitingFor: {
        kind: 'human',
        summary: 'GitHub Actions approval required',
        detail: 'GitHub returned action_required for CI run 410.',
      },
    })).toBe('Needs you: GitHub Actions approval required');
    // A turn parked on its credential is not working (task 384 read "working"
    // for hours behind an exhausted login).
    expect(stageLabel({
      stage: 'do',
      status: 'waiting',
      state: {},
      waitingFor: { kind: 'account', provider: 'claude', detail: 'Every allowed credential needs attention — sign in again or add one' },
    })).toBe('Needs a Claude account');
    const reset = Date.now() + 60_000;
    expect(stageLabel({
      stage: 'do',
      status: 'waiting',
      state: {},
      waitingFor: { kind: 'account', provider: 'codex', earliestResetAt: reset },
    })).toBe(`Waiting for Codex quota until ${waitDeadline(reset)}`);
    expect(stageLabel({
      stage: 'do',
      status: 'waiting',
      state: {},
      waitingFor: { kind: 'agentSlot', provider: 'claude', detail: 'Starting agent' },
    })).toBe('Working');
    expect(stageLabel({
      stage: 'merge',
      status: 'waiting',
      state: { mergeGranted: false },
      waitingFor: { kind: 'github', detail: 'Waiting for CI while retaining the front landing spot.' },
    })).toBe('Landing');
  });

  it.each([
    'GitHub Actions action required',
    'GitHub Actions failure needs inspection',
    'GitHub Actions inspection unavailable',
  ])('preserves the structured status %s despite misleading diagnostic text', (summary) => {
    const detail = 'tests/billing.test.ts: expected "recent account payments have failed"; requires approval';
    // A wait on a person reads "Needs you: <why>" (CC-7).
    expect(waitingText({ kind: 'human', summary, detail })).toBe(`Needs you: ${summary}`);
    expect(stageLabel({ stage: 'merge', status: 'waiting', state: {},
      waitingFor: { kind: 'human', summary, detail } })).toBe(`Needs you: ${summary}`);
    expect(waitingText({ kind: 'human', detail })).toBe('Needs you: an answer');
  });

  it('projects verbose workflow details to short wait labels', () => {
    expect(waitingText({
      kind: 'agentSlot',
    })).toBe('Waiting for agent');
    expect(waitingText({
      kind: 'agentSlot',
      detail: 'Starting agent',
    })).toBe('Waiting for agent');
    expect(waitingText({
      kind: 'agentSlot',
      detail: 'Waiting for host capacity to run the agent',
    })).toBe('Waiting for agent');
    expect(waitingText({
      kind: 'shell',
      detail: '2 background jobs still running',
    })).toBe('Waiting for command');
    expect(waitingText({
      kind: 'mergeSlot',
      detail: 'Waiting to merge into main',
    })).toBe('Waiting to merge');
    expect(waitingText({
      kind: 'github',
      detail: 'Waiting for CI on the exact pull-request head while this task retains the front landing slot.',
    })).toBe('Waiting for CI');
    expect(waitingText({
      kind: 'human',
      detail: 'A long internal explanation of the decision needed',
    })).toBe('Needs you: an answer');
    expect(waitingText({
      kind: 'human',
      summary: '  GitHub Actions billing\n action required  ',
      detail: 'A long provider annotation and full failed-job inspection',
    })).toBe('Needs you: GitHub Actions billing action required');
    expect(waitingText({
      kind: 'responder',
      detail: 'The response agent is answering the working agent',
    })).toBe('Waiting for responder');
    // Noon today: "a minute from now" is tomorrow when the suite runs at 23:59.
    const soon = new Date().setHours(12, 0, 0, 0);
    const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    // A job wait names its deadline: the agent resumes by then even if the job hangs.
    expect(waitingText({ kind: 'job', detail: 'Waiting for job-0123abcd', until: soon }))
      .toBe(`Waiting for job until ${clock(soon)}`);
    expect(waitingText({ kind: 'job', detail: 'Waiting for job-0123abcd' })).toBe('Waiting for job');
    // A job the agent named is shown by its name.
    expect(waitingText({ kind: 'job', detail: 'Waiting for job-0123abcd', summary: 'render', until: soon }))
      .toBe(`Waiting for render until ${clock(soon)}`);
    expect(waitingText({ kind: 'job', summary: 'render, test suite' })).toBe('Waiting for render, test suite');
    // A timed pause reads like every other wait with a deadline.
    expect(waitingText({ kind: 'timer', until: soon }))
      .toBe(`Waiting until ${clock(soon)}`);
    expect(waitingText({ kind: 'timer' })).toBe('Waiting');
    // An agent that paused for an answer needs input, and says when it carries on without one.
    expect(waitingText({ kind: 'human', detail: 'Which region?', until: soon }))
      .toBe(`Needs you: an answer until ${clock(soon)}`);
    // A pause may end on another day; a bare clock time would read as today.
    const later = soon + 3 * 86_400_000;
    const day = new Date(later).toLocaleDateString([], { weekday: 'short' });
    expect(waitingText({ kind: 'timer', until: later })).toContain(day);
  });

  // Task 433 read "working" for nine hours while its agent had paused itself
  // until the next morning; nothing was working, and nothing said when it would resume.
  it('shows a pause the agent chose instead of "working"', () => {
    const until = Date.now() + 525 * 60_000;
    const timer = { kind: 'timer', detail: 'Waiting 525 min', until };
    expect(stageLabel({ stage: 'do', status: 'waiting', state: {}, waitingFor: timer }))
      .toBe(waitingText(timer));
    const job = { kind: 'job', detail: 'Waiting for job-5a1d7bab', until };
    expect(stageLabel({ stage: 'do', status: 'waiting', state: {}, waitingFor: job }))
      .toBe(waitingText(job));
    expect(stageLabel({ stage: 'do', status: 'active', state: {}, waitingFor: timer })).toBe('Working');
    const ask = { kind: 'human', detail: 'Which region?', audience: ['@creator'], until };
    expect(stageLabel({ stage: 'do', status: 'waiting', state: {}, waitingFor: ask }))
      .toBe(`Needs you: an answer until ${waitDeadline(until)}`);
  });

  // legibench3#18 read "working" through 23 minutes of identical infrastructure
  // failures; between attempts nothing runs, and the chip says when it will.
  it('shows when a stage that failed on infrastructure runs again, in any stage', () => {
    const until = Date.now() + 10 * 60_000;
    const retry = { kind: 'retry', detail: 'Retry 5 of 5', until };
    expect(waitingText(retry)).toBe(`Retrying at ${waitDeadline(until)}`);
    expect(waitingText({ kind: 'retry' })).toBe('Retrying');
    // A full provider limit says what it waits for, and why in a few words (pramana#231).
    expect(waitingText({ kind: 'retry', summary: 'Waiting for a machine',
      detail: "Hetzner refused a 8-CPU, 16 GB server: tavya's Hetzner account has no 8 CPUs free. tavya waits until there is room, or runs the task elsewhere.", until }))
      .toBe(`Waiting for a machine · Hetzner at its CPU limit, trying at ${waitDeadline(until)}`);
    // Refused, with room elsewhere: where it moves, within the minute (core.ts movingTo).
    expect(waitingText({ kind: 'retry', summary: 'Waiting for a machine',
      detail: "Hetzner refused a 8-CPU, 16 GB server: tavya's Hetzner account has no 8 CPUs free. tavya waits until there is room, or runs the task elsewhere. Moving to Google Cloud." }))
      .toBe('Waiting for a machine · Hetzner at its CPU limit · moving to Google Cloud');
    // A provider's limit and a max price are two facts: the price limits only the others.
    expect(waitingText({ kind: 'retry', summary: 'Waiting for a machine', ahead: 2,
      detail: "Every computer this task can use at up to $0.357/h is full (Hetzner (tavya's): Hetzner refused a new server: the Hetzner account's limit on public IP addresses, counted across all its projects, is full; this project has 3 servers; Agent37 (tavya's): All 4 of tavya's Agent37 machines are in use). Waiting for one to free up, or run on AWS (tavya's) at $0.61/h." }))
      .toBe('Waiting for a machine · Hetzner, Agent37 full; others above max $0.357/h · 2 ahead');
    expect(waitingText({ kind: 'retry', summary: 'Waiting for a machine',
      detail: "Every computer this task can use at up to $0.357/h is full (Hetzner (tavya's): Hetzner refused a new server: the Hetzner account's limit on public IP addresses, counted across all its projects, is full; this project has 3 servers). Waiting for one to free up, or run on AWS (tavya's) at $0.61/h." }))
      .toBe('Waiting for a machine · Hetzner at its IP limit; others above max $0.357/h');
    expect(waitingText({ kind: 'retry', summary: 'Waiting for a machine',
      detail: 'No computer this task can use costs up to $0.2/h. Waiting for one, or run on Fly.io (tavya\'s) at $0.3/h.' }))
      .toBe('Waiting for a machine · all above max $0.2/h');
    expect(waitingText({ kind: 'retry', summary: 'Waiting for a machine', until }))
      .toBe(`Waiting for a machine, trying at ${waitDeadline(until)}`);
    for (const stage of ['setup', 'do', 'review', 'merge'])
      expect(stageLabel({ stage, status: 'waiting', state: {}, waitingFor: retry })).toBe(waitingText(retry));
    context.S.tasks = [{ id: 'task-1', lastView: { stage: 'do', status: 'active' } }];
    expect(patchTaskListFromEvent({ taskId: 'task-1', type: 'view.updated',
      payload: { stage: 'do', status: 'waiting', agentTurn: null, waitingFor: 'retry', waitingUntil: until } })).toBe(true);
    expect(stageLabel(context.S.tasks[0].lastView)).toBe(`Retrying at ${waitDeadline(until)}`);
  });

  // Likewise a turn that ended to wait on other tasks: the chip names them.
  it('names the tasks a parked agent waits on', () => {
    for (const [kind, label] of [['subtask', 'Waiting for sub-tasks'], ['collaboration', 'Waiting for collaborator'], ['parent', 'Waiting for parent']]) {
      expect(stageLabel({ stage: 'do', status: 'waiting', state: {}, waitingFor: { kind } })).toBe(label);
    }
    // A sub-task asking its parent says when it carries on without an answer.
    const until = new Date().setHours(12, 0, 0, 0);
    expect(stageLabel({ stage: 'do', status: 'waiting', state: {}, waitingFor: { kind: 'parent', detail: 'Which region?', until } }))
      .toBe(`Waiting for parent until ${waitDeadline(until)}`);
    // A child held at Review for its parent is still in review.
    expect(stageLabel({ stage: 'review', status: 'waiting', state: {}, waitingFor: { kind: 'parent' } })).toBe('Review');
    // Work still running inside the turn, or about to start one, is working.
    for (const kind of ['agentSlot', 'subagent', 'shell']) {
      expect(stageLabel({ stage: 'do', status: 'waiting', state: {}, waitingFor: { kind } })).toBe('Working');
    }
  });

  // "Waiting for credential" once covered every login wait, including turns the
  // quota scheduler had found no quota for while the login itself looked free.
  it('names why a turn waits for a model login, and whose', () => {
    const reset = Date.now() + 3_600_000;
    const label = (waitingFor: Record<string, unknown>) => waitingText({ kind: 'account', provider: 'claude', ...waitingFor });
    expect(label({ reason: 'quota', earliestResetAt: reset })).toBe(`Waiting for Claude quota until ${waitDeadline(reset)}`);
    expect(label({ reason: 'quota' })).toBe('Waiting for Claude quota');
    expect(waitingText({ kind: 'account', provider: 'codex', reason: 'quota' })).toBe('Waiting for Codex quota');
    expect(label({ reason: 'held', until: reset })).toBe(`Held for higher-priority work until ${waitDeadline(reset)}`);
    // #1378: held where a login has quota, but a login out of quota resets sooner: it waits for that login.
    expect(label({ reason: 'held', until: reset, untilReset: true })).toBe(`Waiting for a Claude login · ~${waitDeadline(reset)}`);
    expect(label({ detail: 'Held until a login resets', until: reset })).toBe(`Waiting for a Claude login · ~${waitDeadline(reset)}`);
    expect(waitingText({ kind: 'account', provider: 'openrouter', reason: 'held', untilReset: true })).toBe('Waiting for an OpenRouter login');
    expect(label({ reason: 'slot' })).toBe('Waiting for a free Claude login');
    expect(label({ reason: 'planning' })).toBe('Queued for Claude');
    expect(label({ reason: 'login', detail: 'No claude credential — add one, or stop this agent' })).toBe('Needs a Claude account');
    // An OpenCode turn names the model's vendor (the coordinator's answer), not the harness.
    expect(waitingText({ kind: 'account', provider: 'openrouter', reason: 'login', detail: 'No openrouter credential — add one, or stop this agent' }))
      .toBe('Needs an OpenRouter account');
    expect(waitingText({ kind: 'account', provider: 'openrouter', reason: 'login',
      detail: 'Your openrouter account is switched off for this task — turn it on, or stop this agent' })).toBe('OpenRouter is switched off');
    // Views published before the coordinator gave a reason read it from their detail.
    expect(label({ detail: 'Held for higher-priority work' })).toBe('Held for higher-priority work');
    expect(label({ detail: 'Waiting for a free slot on an allowed account' })).toBe('Waiting for a free Claude login');
    expect(label({ detail: 'Provider usage limit reached; the task resumes automatically when quota resets' })).toBe('Waiting for Claude quota');
    expect(label({})).toBe('Waiting for Claude');
    expect(waitingText({ kind: 'account' })).toBe('Waiting for a model login');
    for (const reason of ['quota', 'held', 'slot', 'planning', 'login', undefined])
      expect(label({ reason })).not.toMatch(/credential/i);
  });

  // The Queues page's Agent work row for such a turn, and its tooltip (#1378).
  it('says a held row waits for a login to reset when that is what it waits for', () => {
    const reset = Date.now() + 3_600_000;
    expect(workStatusText('held', reset, true)).toBe(`Login resets ~${waitDeadline(reset)}`);
    expect(workStatusText('held', reset)).toBe(`Held until ${waitDeadline(reset)}`);
    expect(WORK_STATUS[workStatusKey('held', true)]?.[1]).toMatch(/login it may use resets/);
    expect(workStatusKey('quota', true)).toBe('quota');
  });

  it('offers Run now on a turn waiting for a login to reset, as on any held turn', () => {
    const html = conversationWaitNotice({ taskId: 't1', status: 'waiting',
      waitingFor: { kind: 'account', provider: 'claude', reason: 'held', untilReset: true, until: Date.now() + 3_600_000 } });
    expect(html).toContain('Waiting for a Claude login · ~');
    expect(html).toContain('data-run-now="t1"');
  });

  it('keeps an actionable admission failure in the conversation', () => {
    expect(conversationWaitNotice({
      agentTurn: { state: 'waiting-slot' },
      waitingFor: {
        kind: 'agentSlot',
        detail: 'Free allows 1 organization user, but this organization has 2.',
      },
    })).toContain('Free allows 1 organization user, but this organization has 2.');
    // A wait for quota says what it waits for and until when, once, and links adding another login.
    const reset = Date.now() + 3_600_000;
    expect(conversationWaitNotice({ waitingFor: { kind: 'account', provider: 'claude', reason: 'quota', earliestResetAt: reset,
      detail: 'Out of quota until a login resets' } })).toBe(`<div class="msg system wait-notice" role="status">Waiting for Claude quota until ${waitDeadline(reset)}`
      + ' <a class="btn sm setup-fix" data-spa href="/org/settings?add=claude#account-add" title="Connect another Claude subscription or API key: work uses it while this one is used up">Add a login</a></div>');
    // A login that needs a person keeps its explanation.
    expect(conversationWaitNotice({ waitingFor: { kind: 'account', provider: 'claude', reason: 'login',
      detail: 'Every allowed credential needs attention — sign in again or add one' } })).toContain('sign in again');
    // A plain wait says nothing beyond the header's label.
    expect(conversationWaitNotice({ agentTurn: { state: 'waiting-slot' }, waitingFor: { kind: 'agentSlot' } })).toBe('');
    expect(conversationWaitNotice({ agentTurn: { state: 'running' } })).toBe('');
  });

  it('retains the concrete question for a targeted human hold', () => {
    expect(humanWaitDetail({
      status: 'waiting',
      waitingFor: { kind: 'human', detail: '  Choose the release window.  ' },
    })).toBe('Choose the release window.');
    expect(humanWaitDetail({
      status: 'waiting',
      waitingFor: { kind: 'agentSlot', detail: 'Internal queue detail' },
    })).toBe('');
    expect(humanWaitDetail({
      status: 'active',
      waitingFor: { kind: 'human', detail: 'Stale question' },
    })).toBe('');
  });

  it('does not repeat the visible final agent reply as an input request', () => {
    const view = {
      status: 'waiting',
      waitingFor: {
        kind: 'human',
        detail: 'The tests pass.\r\nPlease choose a release window.',
      },
    };
    expect(conversationInputRequest(view, [
      { type: 'message', message: { role: 'user', text: 'Check the release.' } },
      { type: 'activity', activity: { kind: 'message', title: 'The tests pass.\nPlease choose a release window.' } },
      { type: 'activity', activity: { kind: 'turn', title: 'Agent finished working' } },
    ])).toBe('');
  });

  it('keeps a separate targeted question in the conversation', () => {
    const view = {
      status: 'waiting',
      waitingFor: { kind: 'human', detail: 'Choose the release window.' },
    };
    expect(conversationInputRequest(view, [
      { type: 'message', message: { role: 'agent', text: 'The release build is ready.' } },
    ])).toBe('Choose the release window.');
    expect(conversationInputRequest(view, [])).toBe('Choose the release window.');
  });

  it('keeps ordinary and legacy merge-stage labels intact', () => {
    expect(stageLabel({ stage: 'do', state: {} })).toBe('Working');
    expect(stageLabel({ stage: 'do', status: 'active', waitingFor: { kind: 'human' }, state: {} })).toBe('Working');
    expect(stageLabel({ stage: 'merge', state: { mergeGranted: false } })).toBe('Landing');
    expect(stageLabel({ stage: 'setup', state: { draft: true } })).toBe('Draft');
  });

  it('keeps repeatable-run summaries on their stable stage', () => {
    const run = {
      id: 'run-1',
      title: 'Scheduled task',
      createdAt: 0,
      lastView: {
        stage: 'do',
        status: 'waiting',
        state: {},
        waitingFor: { kind: 'agentSlot', detail: 'Starting agent' },
      },
    };
    // A passing wait inside a stage (an agent slot) still reads as working.
    expect(runSubRow(run)).toMatch(/<span class="status working">.*?>Working<\/span>/);
    expect(runPageRow(run)).toMatch(/<span class="status working">.*?>Working<\/span>/);
  });

  it('uses the truthful startup state in agent conversations', () => {
    expect(conversationPresence(
      { agentTurn: { role: 'do', state: 'waiting-slot' } },
      { role: 'do' },
    ).label).toBe('Starting agent');
    expect(conversationPresence(
      {
        agentTurn: { role: 'do', state: 'waiting-slot' },
        waitingFor: { detail: 'Waiting for host capacity to start agent' },
      },
      { role: 'do' },
    ).label).toBe('Waiting for progress');
  });

  it('keeps authoritative wait details in compact live task updates', () => {
    context.S.tasks = [{
      id: 'task-1',
      lastView: { stage: 'do', status: 'active' },
    }];
    expect(patchTaskListFromEvent({
      taskId: 'task-1',
      type: 'view.updated',
      payload: {
        stage: 'do',
        status: 'waiting',
        waitingFor: 'agentSlot',
        waitingDetail: 'Starting agent',
        waitingProvider: 'codex',
        waitingResetAt: null,
        agentTurn: null,
      },
    })).toBe(true);

    const view = context.S.tasks[0].lastView;
    expect(view.waitingFor).toEqual({
      kind: 'agentSlot',
      detail: 'Starting agent',
      provider: 'codex',
    });
    expect(stageLabel(view)).toBe('Working');

    expect(patchTaskListFromEvent({
      taskId: 'task-1',
      type: 'view.updated',
      payload: {
        stage: 'merge',
        status: 'waiting',
        waitingFor: 'human',
        waitingDetail: 'GitHub annotation: Actions is disabled for this repository. Full evidence follows.',
        waitingSummary: 'GitHub Actions is disabled',
        waitingProvider: null,
        waitingResetAt: null,
        agentTurn: null,
      },
    })).toBe(true);
    expect(context.S.tasks[0].lastView.waitingFor).toEqual({
      kind: 'human',
      detail: 'GitHub annotation: Actions is disabled for this repository. Full evidence follows.',
      summary: 'GitHub Actions is disabled',
    });
    expect(stageLabel(context.S.tasks[0].lastView)).toBe('Needs you: GitHub Actions is disabled');

    // A new question on the same hold is a new label, not a duplicate frame.
    expect(patchTaskListFromEvent({
      taskId: 'task-1', type: 'view.updated',
      payload: { stage: 'merge', status: 'waiting', waitingFor: 'human', waitingSummary: 'Approve the deploy?' },
    })).toBe(true);
    expect(stageLabel(context.S.tasks[0].lastView)).toBe('Needs you: Approve the deploy?');
  });

  it('keeps a pause deadline in compact live task updates', () => {
    const until = new Date();
    until.setHours(23, 45, 0, 0);
    context.S.tasks = [{ id: 'task-1', lastView: { stage: 'do', status: 'active' } }];
    const pause = (payload: Record<string, unknown>) => patchTaskListFromEvent({ taskId: 'task-1', type: 'view.updated',
      payload: { stage: 'do', status: 'waiting', agentTurn: null, ...payload } });
    expect(pause({ waitingFor: 'timer', waitingUntil: until.getTime() })).toBe(true);
    expect(stageLabel(context.S.tasks[0].lastView)).toBe(`Waiting until ${waitDeadline(until.getTime())}`);
    expect(pause({ waitingFor: 'job', waitingUntil: until.getTime() + 60_000 })).toBe(true);
    expect(stageLabel(context.S.tasks[0].lastView)).toMatch(/^Waiting for job until /);
    expect(pause({ waitingFor: 'job', waitingSummary: 'render', waitingUntil: until.getTime() })).toBe(true);
    expect(stageLabel(context.S.tasks[0].lastView)).toMatch(/^Waiting for render until /);
    expect(pause({ waitingFor: 'human', waitingDetail: 'Which region?', waitingUntil: until.getTime() })).toBe(true);
    expect(stageLabel(context.S.tasks[0].lastView)).toBe(`Needs you: an answer until ${waitDeadline(until.getTime())}`);
  });
});

describe('settings places a message names', () => {
  const namedPlaces = context.namedPlaces as (text: string) => Array<{ label: string; href: string }>;
  it('links Early access in Advanced, also where a message still says People', () => {
    const early = [{ label: 'Early access', href: '/org/settings#settings-early-access' }];
    expect(namedPlaces('Turn it on in Settings → Advanced → Early access.')).toEqual(early);
    expect(namedPlaces('Turn it on in Settings → People → Early access.')).toEqual(early);
    expect(namedPlaces('Turn it on in Organization settings → Early access.')).toEqual(early);
    // The operator's Installation → Early access is not the organization's switch.
    expect(namedPlaces('Moved in Installation → Early access.')).toEqual([]);
    expect(namedPlaces('Invite them in Settings → People.')).toEqual([{ label: 'Members', href: '/org/settings#settings-people' }]);
  });
});
