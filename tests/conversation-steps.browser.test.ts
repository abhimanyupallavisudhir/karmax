// A running turn's work, end to end on the real gateway: a page opened fresh
// shows what one open all along does, and work a page has not read is named,
// never dropped (nonvf #2: the turn seemed to begin 11 minutes late).
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright';
import type { Message, TaskView } from '../src/domain/types.js';
import { consoleRequest, hostedGateway, launchChromium, openConsole, signIn, type HostedGateway } from './helpers/browser.js';

let browser: Browser, g: HostedGateway;
const PASSWORD = 'correct horse battery staple 42';
const shots = process.env.KARMAX_SCREENSHOT_DIR;
const MIN = 60_000;

beforeAll(async () => {
  browser = await launchChromium();
  g = await hostedGateway();
}, 60_000);
afterAll(async () => { await g?.close(); await browser?.close(); });

it('shows a running turn from its own start, and names the steps it has not read', async () => {
  const { organization } = await g.owner({ name: 'Ada', email: 'ada@example.test', password: PASSWORD, organization: 'Acme' });
  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.67', viewport: { width: 1280, height: 860 } });
  try {
    await signIn(context, g.url, 'ada@example.test', PASSWORD);
    const project = await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Website' });
    const T0 = Date.now() - 3 * 60 * MIN;
    const at = (minutes: number) => T0 + minutes * MIN;
    const create = async (title: string, messages: Message[], running: string | undefined) => {
      const task = await g.store.createTask({ projectId: project.id, title, workflow: 'software-dev', workflowVersion: '1.30.0', params: { prompt: title } });
      await g.store.numberTask(task.id);
      await g.store.saveView(task.id, { taskId: task.id, title, workflow: 'software-dev', stage: 'do', status: running ? 'active' : 'waiting',
        ...(running ? { agentTurn: { role: 'do', turnId: running, state: 'running' } } : { waitingFor: { kind: 'human' } }),
        messages, transcripts: [{ role: 'do', label: 'Do agent', messages }], actions: [], state: {}, updatedAt: 1 } as unknown as TaskView);
      const event = (turnId: string, ts: number, id: string, phase: string, extra: Record<string, unknown> = {}) =>
        g.store.appendEvent({ type: 'agent.activity', taskId: task.id, ts,
          payload: { id, kind: 'command', phase, title: `step ${id}`, role: 'do', attempt: 1, turnId, ...extra } });
      const turn = (turnId: string, ts: number, phase: string) =>
        event(turnId, ts, 'turn', phase, { kind: 'turn', title: phase === 'started' ? 'Agent started working' : 'Agent finished' });
      return { task, event, turn, num: (await g.store.getTask(task.id))!.num, url: '' };
    };
    const open = async (target: Page, num: number | undefined) => {
      await target.goto(`${g.url}/acme/website/tasks/${num}/checkin`);
      await target.locator('#ck-thread .fold-head').first().waitFor();
      await expect.poll(() => target.getByText('Loading conversation history').count()).toBe(0);
    };
    // What the thread says, with each row's time of day.
    const rows = (target: Page) => target.locator('#ck-thread').evaluate((thread) => [...thread.querySelectorAll('[data-conversation-key]')]
      .filter((row) => !row.matches('.conv-fold')).map((row) => `${row.querySelector('time')?.dateTime ?? ''} ${(row.matches('.fold-earlier') ? row : row.querySelector('.activity-title'))?.textContent?.trim() ?? ''}`.trim()));

    // As nonvf #2: 12 steps, one of them 1,000 output updates.
    const chatty = await create('Chatty', [{ id: 'm0', role: 'user', text: 'Please rewrite it.', ts: at(0), author: 'ada' } as unknown as Message], 't1');
    await chatty.turn('t1', at(0.1), 'started');
    for (let s = 1; s <= 5; s++) await chatty.event('t1', at(s), `s${s}`, 'completed');
    await chatty.event('t1', at(11), 'noisy', 'started');
    for (let u = 0; u < 1000; u++) await chatty.event('t1', at(11) + u * 100, 'noisy', 'updated', { detail: 'the same first 1600 characters' });
    await chatty.event('t1', at(13), 'noisy', 'completed', { detail: 'done' });
    for (let s = 6; s <= 10; s++) await chatty.event('t1', at(8 + s), `s${s}`, 'completed');

    await step('a turn whose updates outnumber the window opens whole, from its start', async () => {
      await open(page, chatty.num);
      expect(await page.locator('#ck-thread .fold-count').last().innerText()).toBe('12 steps');
      expect(await page.locator('#ck-thread [data-earlier-steps]').count()).toBe(0);
      const shown = await rows(page);
      expect(shown.find((row) => row.includes('Agent started working'))).toContain(new Date(at(0.1)).toISOString());
      expect(shown.some((row) => row.includes('step s1'))).toBe(true);
      if (shots) await page.screenshot({ path: path.join(shots, 'steps-chatty.png') });
    });

    // 450 steps running, after an ended turn of 100.
    const long = await create('Long', [
      { id: 'm0', role: 'user', text: 'First request.', ts: at(0), author: 'ada' },
      { id: 'a1', role: 'agent', text: 'First answer.', ts: at(41) },
      { id: 'u2', role: 'user', text: 'Second request.', ts: at(60), author: 'ada' },
    ] as unknown as Message[], 't2');
    await long.turn('t1', at(1), 'started');
    for (let s = 1; s <= 100; s++) await long.event('t1', at(2) + s * 1000, `a${s}`, 'completed');
    await long.turn('t1', at(40), 'completed');
    await long.turn('t2', at(61), 'started');
    for (let s = 1; s <= 450; s++) await long.event('t2', at(62) + s * 10_000, `b${s}`, 'completed');

    await step('a turn longer than the window starts at its own start, and says how many steps came before', async () => {
      await open(page, long.num);
      const folds = page.locator('#ck-thread details.conv-fold');
      expect(await folds.count()).toBe(2);
      // The ended turn, none of it read: its own duration and number of steps.
      expect(await folds.nth(0).locator('.fold-label').textContent()).toBe('Worked 39 min'); // off screen: skipped rows have no innerText
      expect(await folds.nth(0).locator('.fold-count').textContent()).toBe('101 steps');
      expect(await folds.nth(1).locator('.fold-count').innerText()).toBe('451 steps');
      const started = `${new Date(at(61)).toISOString()} Agent started working`;
      await expect.poll(() => rows(page)).toContain(started);
      const work = await rows(page);
      const start = work.indexOf(started);
      expect(work[start + 1]).toBe('Show 150 earlier steps');
      expect(work[start + 2]).toContain('step b151');
      if (shots) {
        await folds.nth(1).locator('.fold-head').scrollIntoViewIfNeeded();
        await page.locator('#ck-thread').evaluate((thread) => { thread.scrollTop = 0; });
        await page.screenshot({ path: path.join(shots, 'steps-window.png') });
      }
    });

    await step('a page open all along shows the same as one opened fresh', async () => {
      const live = await context.newPage();
      const growing = await create('Growing', [{ id: 'm0', role: 'user', text: 'Go.', ts: at(0), author: 'ada' } as unknown as Message], 't1');
      await growing.turn('t1', at(1), 'started');
      await growing.event('t1', at(1.5), 's0', 'completed');
      await open(live, growing.num);
      const send = async (from: number, to: number) => { for (let s = from; s <= to; s++) {
        await growing.event('t1', at(2) + s * 1000, `s${s}`, 'started');
        for (let u = 0; u < 3; u++) await growing.event('t1', at(2) + s * 1000 + u, `s${s}`, 'updated', { detail: `out ${u}` });
        await growing.event('t1', at(2) + s * 1000 + 500, `s${s}`, 'completed');
      } };
      await send(1, 140); // 700 events, 142 steps: more than a page used to keep
      const count = () => live.locator('#ck-thread .fold-count').last().innerText();
      await expect.poll(count, { timeout: 20_000 }).toBe('142 steps');
      await open(page, growing.num);
      expect(await rows(page)).toEqual(await rows(live));
      expect((await rows(live)).some((row) => row.includes('step s0'))).toBe(true);
      // Past what it draws on every event, it goes back to a window, saying how
      // much came before, and still counts and dates all of it.
      await send(141, 420);
      await expect.poll(count, { timeout: 20_000 }).toBe('422 steps');
      await live.locator('#ck-thread [data-earlier-steps]').waitFor();
      await open(page, growing.num);
      expect(await page.locator('#ck-thread .fold-count').last().innerText()).toBe('422 steps');
      const [kept, fresh] = [await rows(live), await rows(page)];
      expect(kept.filter((row) => row.includes('Agent started working'))).toEqual(fresh.filter((row) => row.includes('Agent started working')));
      expect(kept.filter((row) => row.includes('step ')).length).toBeLessThanOrEqual(400);
      expect(fresh).toContain('Show 121 earlier steps');
      await live.close();
    });

    await step('work from before the turns it was told of is read with the messages around it', async () => {
      // One message, then 700 turns of 2 steps: a page is told of the newest 300 turns at a time.
      const many = await create('Many turns', [{ id: 'm0', role: 'user', text: 'Keep watch.', ts: at(0), author: 'ada' }] as unknown as Message[], undefined);
      for (let t = 0; t < 700; t++) {
        await many.turn(`t${t}`, at(1) + t * 10_000, 'started');
        await many.event(`t${t}`, at(1) + t * 10_000 + 5_000, `c${t}`, 'completed');
      }
      const reads: string[] = [];
      page.on('request', (request) => { if (request.url().includes('/events?turns=')) reads.push(request.url()); });
      await open(page, many.num);
      await expect.poll(() => page.locator('#ck-thread .fold-count').last().innerText()).toBe('1400 steps');
      expect(await page.locator('#ck-thread .fold-label').last().innerText()).toBe('Worked 1 h 57 min');
      expect(reads).toHaveLength(2);
    });

    await step('earlier steps are read in place, and the fold stays open', async () => {
      await open(page, long.num);
      const running = page.locator('#ck-thread details.conv-fold').nth(1);
      await running.locator('[data-earlier-steps]').click();
      await expect.poll(() => running.locator('[data-earlier-steps]').count()).toBe(0);
      expect(await running.evaluate((fold) => (fold as unknown as { open: boolean }).open)).toBe(true);
      expect(await running.locator('.fold-count').innerText()).toBe('451 steps');
      expect(await running.getByText('step b1', { exact: true }).count()).toBe(1);
      // Opening work none of which was read reads it.
      const ended = page.locator('#ck-thread details.conv-fold').nth(0);
      await ended.locator('.fold-head').click();
      await ended.getByText('step a100', { exact: true }).waitFor();
      expect(await ended.evaluate((fold) => (fold as unknown as { open: boolean }).open)).toBe(true);
      expect(await ended.locator('.fold-label').innerText()).toBe('Worked 39 min');
      expect(await ended.locator('.fold-count').innerText()).toBe('101 steps');
    });
    // nonvf #2, attempt 3: the model ended its turn with no reply, and the page
    // folded away its steps, showing only tavya's "The agent finished its turn".
    await step('a turn that ended without a word shows its work; one that answered folds it', async () => {
      const detail = 'The agent finished its turn. Send a follow-up, or open the PR if the work is truly complete.';
      const ended = async (title: string, messages: Message[]) => {
        const made = await create(title, messages, undefined);
        await g.store.saveView(made.task.id, { ...(await g.store.getTask(made.task.id))!.lastView!, waitingFor: { kind: 'human', detail },
          actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true }], updatedAt: 2 } as TaskView);
        await made.turn('t1', at(1), 'started');
        for (let s = 1; s <= 17; s++) await made.event('t1', at(1) + s * 1000, `w${s}`, 'completed');
        await made.turn('t1', at(11), 'completed');
        await open(page, made.num);
        return page.locator('#ck-thread details.conv-fold').last();
      };
      const asked = { id: 'm0', role: 'user', text: 'Look through this paper.', ts: at(0), author: 'ada' } as unknown as Message;
      const silent = await ended('Silent', [asked]);
      // The wait, said by no message, is its Needs-you item on the Status card (no card in the conversation).
      await page.locator('.todo-item[data-todo-id="question:wait"]').first().waitFor();
      expect(await page.locator('#ck-thread .input-request').count()).toBe(0);
      expect(await silent.evaluate((fold) => (fold as unknown as { open: boolean }).open)).toBe(true);
      expect(await silent.getByText('step w17', { exact: true }).isVisible()).toBe(true);
      if (shots) await page.screenshot({ path: path.join(shots, 'steps-silent.png') });
      const answered = await ended('Answered', [asked, { id: 'a1', role: 'agent', text: 'It does not.', ts: at(11) } as Message]);
      expect(await answered.evaluate((fold) => (fold as unknown as { open: boolean }).open)).toBe(false);
    });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 240_000);
