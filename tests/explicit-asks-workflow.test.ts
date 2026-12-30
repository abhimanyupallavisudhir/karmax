import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bootHarness, Harness } from './helpers/harness.js';
import { git } from '../src/world/git.js';

// #1119 (2026-11-30), on real Temporal, activities and Git with the mock agent:
// a Do turn waits for an answer only when the agent asked explicitly; any other
// turn that opens no pull request is its report, reviewed like one with no
// changes. "Process submissions" and the like used to reach their person as
// Needs input every run, whoever reviewed them.

// `@incomplete`: the mock ends its turn without open_pr or signal_completion,
// as a real agent that just reports does (it opens a PR otherwise).
const view = (handle: any) => handle.query('view') as Promise<any>;
const neededInput = (current: any) => current.stage === 'do' && ['human', 'responder'].includes(current.waitingFor?.kind);

describe('a Do turn that asks nothing goes to Review (#1119)', () => {
  let h: Harness;
  beforeAll(async () => { h = await bootHarness('mock'); }, 60_000);
  afterAll(async () => { await h?.stop(); });

  async function start(name: string, prompt: string, confirm: unknown) {
    const repo = await h.makeRepo(name);
    const token = (await h.tokens.mint({
      taskId: `t-${name}`, profileId: 'do', principal: 'user:a',
      ceiling: ['create-task', 'edit-task', 'read-task', 'signal-task', 'review:approve'],
      grantorCaps: ['create-task', 'edit-task', 'read-task', 'signal-task', 'review:approve'],
    })).token;
    const project = await h.store.createProject(`Asks ${name}`, { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false });
    const task = await h.api.createTask(token, { projectId: project.id, workflow: 'software-dev', prompt, params: { confirm } });
    const handle = h.client.workflow.getHandle(task.id);
    // Every view the task publishes, to show it never waited as Needs input.
    // One query at a time, and stop() waits for the last, so none is left
    // retrying against a client the harness has closed.
    const seen: any[] = [];
    let inFlight: Promise<unknown> = Promise.resolve();
    let busy = false;
    const watch = setInterval(() => {
      if (busy) return;
      busy = true;
      inFlight = view(handle).then((current) => { seen.push(current); }, () => undefined).finally(() => { busy = false; });
    }, 100);
    return { repo, task, handle, seen, stop: async () => { clearInterval(watch); await inFlight; } };
  }

  it('auto-confirm completes a report with no changes, asking nobody', async () => {
    const run = await start('auto', '@incomplete\n@say Processed 3 submissions; nothing to change.', { layers: [] });
    try {
      expect((await run.handle.result()).stage).toBe('done');
    } finally { await run.stop(); }
    expect(run.seen.some(neededInput)).toBe(false);
    const final = await view(run.handle);
    expect(final.messages.at(-1).text).toBe('Processed 3 submissions; nothing to change.');
    // Nothing was proposed, so nothing landed.
    expect((await git(run.repo, ['log', '--oneline', 'main'])).stdout.trim().split('\n')).toHaveLength(1);
  });

  it('auto-confirm lands what a report committed, as a PR would', async () => {
    const run = await start('auto-changes', '@run echo "3 processed" > report.txt && git add report.txt && git commit -qm "Process submissions"\n@incomplete\n@say Processed 3 submissions.', { layers: [] });
    try {
      expect((await run.handle.result()).stage).toBe('done');
    } finally { await run.stop(); }
    expect(run.seen.some(neededInput)).toBe(false);
    expect((await git(run.repo, ['show', 'main:report.txt'])).stdout).toContain('3 processed');
  });

  it('a person reviewing sees the report in Review, not as Needs input', async () => {
    const run = await start('human', '@incomplete\n@say Processed 3 submissions.', { layers: [{ kind: 'human', audience: ['user:a'] }] });
    try {
      await expect.poll(async () => {
        const current = await view(run.handle);
        return current.stage === 'review' && current.waitingFor?.kind;
      }, { timeout: 30_000 }).toBe('human');
    } finally { await run.stop(); }
    expect(run.seen.some(neededInput)).toBe(false);
    const review = await view(run.handle);
    expect(review.actions.find((action: any) => action.name === 'confirm')).toMatchObject({ label: 'Finish', tip: 'End the task' });
    await run.handle.signal('confirm');
    expect((await run.handle.result()).stage).toBe('done');
  });

  it('an explicit ask waits until answered, then the report goes to Review', async () => {
    const run = await start('ask', '@pause :: input -- Which dataset should I process?', { layers: [] });
    try {
      await expect.poll(async () => (await view(run.handle)).waitingFor, { timeout: 30_000 })
        .toMatchObject({ kind: 'human', detail: 'Which dataset should I process?' });
      const asked = await view(run.handle);
      expect(asked.stage).toBe('do');
      // No deadline: only the answer ends it.
      expect(asked.waitingFor.until).toBeUndefined();
      await run.handle.signal('followUp', { id: 'answer', role: 'user', ts: Date.now(), text: '@incomplete\n@say Processed the 2025 dataset.' });
      expect((await run.handle.result()).stage).toBe('done');
    } finally { await run.stop(); }
    expect((await view(run.handle)).messages.at(-1).text).toBe('Processed the 2025 dataset.');
  });

  it('a question form in the final message is an ask', async () => {
    const form = 'Which database?\\n```form\\n{"label": "Which database?", "options": ["Postgres", "SQLite"]}\\n```';
    const run = await start('form', `@incomplete\n@say ${form}`, { layers: [] });
    try {
      await expect.poll(async () => neededInput(await view(run.handle)), { timeout: 30_000 }).toBe(true);
    } finally { await run.stop(); }
    await run.handle.signal('cancel');
    expect((await run.handle.result()).stage).toBe('cancelled');
  });
  // tavya-error bc2171db88797086 (2026-12-18): an agent paused 24 h for an
  // answer that then reached it mid-turn; it worked on and called open_pr
  // ("pull request requested"), yet the task slept the 24 h on the earlier
  // pause and no pull request opened. The last ending the turn chose stands.
  it('open_pr after a pause in the same turn goes to Review at once, not after the pause', async () => {
    const run = await start('pause-then-pr', '@run echo multi > accounts.txt && git add accounts.txt && git commit -qm "Accounts"\n@pause 1440\n@openpr Accounts', { layers: [] });
    try {
      await expect.poll(async () => {
        const current = await view(run.handle);
        return current.waitingFor?.kind === 'timer' ? 'slept on the pause' : current.stage;
      }, { timeout: 30_000 }).toBe('done');
    } finally { await run.stop(); }
    expect((await git(run.repo, ['show', 'main:accounts.txt'])).stdout).toContain('multi');
    expect(run.seen.some((current) => current.waitingFor?.kind === 'timer')).toBe(false);
  }, 60_000);
});
