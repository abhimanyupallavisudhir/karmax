import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import { bootHarness, type Harness } from './helpers/harness.js';
import { consoleRequest, launchChromium, openConsole } from './helpers/browser.js';

/**
 * Reply on a Status item, end to end (wiki features/task-status § Reply): the
 * agent writes its card with update_status and asks; in the shipped console a
 * person opens Reply under an item of the card, types and sends; the message
 * lands in the conversation with the item's quote, and the agent's next turn
 * is handed exactly the text that names the item — section and id — which the
 * mock agent echoes back (@heardlast). Real gateway, Temporal worker, store
 * and console; only the model is the mock.
 */
describe('Status item Reply (real gateway, mock agent)', () => {
  let h: Harness;
  let url: string;
  let browser: Browser;

  beforeAll(async () => {
    h = await bootHarness('mock');
    url = (await h.startGateway()).url;
    // Agent turns run in this process and reach the gateway the way a world's platform tools do.
    process.env.KARMAX_GATEWAY_URL = url;
    browser = await launchChromium();
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
    await h?.stop();
  });

  it('sends a reply from under a card item; the agent is handed the item\'s section and id', async () => {
    const repo = await h.makeRepo('status-reply');
    const { page, errors, step, context } = await openConsole(browser);
    try {
      const project = await consoleRequest(context, url, 'POST', '/api/projects', { name: 'Status reply',
        config: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false } });
      const items = [
        { id: 'q-db', section: 'answers', title: 'Which database?', body: 'Postgres, because the hosted install already runs it.\n\nMore below.' },
        { id: 'plan', section: 'info', title: 'Plan', body: 'Two steps.' },
        { id: 'build', title: 'Build the reply box', status: 'working' },
      ];
      const prompt = [`@tool update_status ${JSON.stringify({ task_id: '__SELF_TASK__', items })}`, '@pause :: input -- Anything to change?'].join('\n');
      const created = await consoleRequest(context, url, 'POST', `/api/projects/${project.id}/tasks`, { workflow: 'software-dev',
        // The mock, by name: never a login or key this machine happens to have.
        params: { 'agent:do': { provider: 'mock' }, prompt } });
      const taskId = created.id ?? created.taskId;
      await step('the agent writes its card and asks', () => expect.poll(async () => (await h.store.getTask(taskId))?.lastView?.waitingFor?.kind,
        { timeout: 30_000 }).toBe('human'));

      await step('open the task', () => page.goto(`${url}/personal/status-reply?q=`));
      await page.locator('.task-row').filter({ hasText: '@tool update_status' }).locator('.row-link').click();
      const card = page.locator('#task-status');
      await step('the card shows the agent\'s items', () => card.locator('[data-todo-id="q-db"]').waitFor());

      // Reply under the item, in the card.
      await card.locator('[data-todo-id="q-db"]').hover();
      await card.locator('[data-status-reply="q-db"]').click();
      const box = card.locator('[data-todo-id="q-db"] .status-reply-box');
      await box.locator('textarea').fill('Use SQLite for now.\n@heardlast');
      await box.locator('textarea').press('Control+Enter');
      const sentAt = Date.now();
      await step('the item says Sent', () => card.locator('[data-todo-id="q-db"] .status-reply-sent').waitFor());

      // Replying follows the item, which marks it seen for this person: the
      // console's next read of the task folds a seen item under "1 seen" (and
      // the agent may move the task meanwhile). The Sent mark must survive
      // that read — it once folded away with the item, and the person never
      // saw it. Wait for the console to show the item as seen: crossed out in
      // place, or folded.
      // A function, not a string: the console's CSP forbids eval, which polling a string needs.
      // It runs in the page, whose DOM this file's types do not know.
      const seenState = await step('the console shows the item as seen', async () => (await page.waitForFunction(() => {
        const doc = (globalThis as unknown as { document: { querySelector(selector: string): unknown } }).document;
        const folded = !!doc.querySelector('#task-status [data-status-fold="seen:answers"]');
        const struck = !!doc.querySelector('#task-status [data-todo-id="q-db"].done');
        return folded || struck ? {
          folded,
          sentOnScreen: !!doc.querySelector('#task-status .todo-list:not(.todo-done-list) > [data-todo-id="q-db"] .status-reply-sent'),
        } : null;
      }, undefined, { timeout: 30_000, polling: 'raf' })).jsonValue());
      // Sent lasts 8 s from the send, and the read comes a quarter of a second after it.
      expect(Date.now() - sentAt, 'the console re-read the task before the Sent mark ended').toBeLessThan(8_000);
      expect(seenState, 'Sent stays under the replied item, unfolded, once it is seen').toEqual({ folded: false, sentOnScreen: true });
      // Once the mark ends, the item settles under "seen" like any seen item.
      await step('the item folds once Sent ends', () => card.locator('[data-status-fold="seen:answers"]').waitFor({ timeout: 20_000 }));
      expect(await card.locator('.status-reply-sent').count()).toBe(0);

      // In the conversation: the quote of the item, then the words.
      const said = page.locator('.msg.user', { hasText: 'Use SQLite for now.' });
      await step('the reply is in the conversation', () => said.locator('.status-quote[data-status-item="q-db"]').waitFor());
      expect(await said.locator('.status-quote-title').innerText()).toBe('Which database?');
      expect(await said.innerText()).not.toContain('Re: Status');

      // What the agent was handed: the text naming the item, exactly as sent.
      const expected = '> Re: Status · answers · q-db — Which database?\n> Postgres, because the hosted install already runs it. More below.\n\nUse SQLite for now.\n@heardlast';
      const stored = async () => {
        const task = await h.store.getTask(taskId);
        return (task?.lastView?.messages ?? []).map((message: { role: string; text: string }) => `${message.role}: ${message.text}`);
      };
      await step('the agent heard it', () => expect.poll(async () => (await stored()).some((text) => text.includes('heard last: > Re: Status · answers · q-db')),
        { timeout: 30_000 }).toBe(true));
      const messages = await stored();
      expect(messages).toContain(`user: ${expected}`);
      expect(messages.find((text) => text.startsWith('agent: ') && text.includes('heard last:'))).toContain(`heard last: ${expected}`);
      // The main message box was never involved.
      expect(await page.locator('.followup-input').inputValue()).toBe('');
      expect(errors).toEqual([]);
    } finally { await context.close(); }
  }, 90_000);
});
