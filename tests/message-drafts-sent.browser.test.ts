import { afterAll, describe, expect, it } from 'vitest';
import type { Locator } from 'playwright';
import { closeConsoleBrowser, consolePage, type ApiCall } from './helpers/console-page.js';

/**
 * A picture sent once is never sent again by itself (ceo #2, 2026-12). A message
 * box keeps its draft — text and attachments — until a send goes through
 * (#1063, #1129); the send must take the attachments out of it too, in this
 * page, in storage, and so after a reload. The real console, a scripted /api.
 * (What reached the CEO again was the server's replay: tests/replayed-images.test.ts.)
 */

const IMAGE = { id: 'a'.repeat(64), mediaType: 'image/png', bytes: 68 };
// A 1×1 PNG, as a person pastes a screenshot.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC';

// What a browser hands the page when a copied image is pasted (in-page JavaScript: the tests have no DOM types).
const PASTE = `globalThis.pasteImage ??= (el, base64) => {
  const data = new DataTransfer();
  data.items.add(new File([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))], 'screenshot.png', { type: 'image/png' }));
  el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
}`;
const paste = async (target: Locator) => {
  await target.page().evaluate(PASTE);
  await target.evaluate((el, b64) => (globalThis as any).pasteImage(el, b64), PNG);
};

/** The drafts this browser keeps, as stored. */
const storedDrafts = (ui: Awaited<ReturnType<typeof consolePage>>) => ui.run<Record<string, any>>(`Object.fromEntries(
  Object.keys(localStorage).filter((k) => k.startsWith('tavya.draft.')).map((k) => [k, JSON.parse(localStorage.getItem(k))]))`);

afterAll(() => closeConsoleBrowser());

describe('a sent message takes its attachments out of the draft', () => {
  it("a task's message box: the next message, and the next after a reload, carry no picture", async () => {
    const signals: any[] = [];
    const ui = await consolePage({ api: ({ method, path, body }: ApiCall) => {
      if (method === 'POST' && path.startsWith('/api/attachments')) return IMAGE;
      if (method === 'POST' && path === '/api/tasks/task/signal') { signals.push(body); return {}; }
      return undefined;
    } });
    const open = () => ui.run(`
      Object.assign(S, { user: { id: 'owner' }, projects: [{ id: 'project', organizationId: 'org' }], projectId: 'project',
        taskEvents: [], sessions: {}, meta: {}, selected: 'task', taskTab: 'checkin' });
      S.view = { taskId: 'task', stage: 'do', status: 'active', actions: [{ name: 'followUp', enabled: true }],
        transcripts: [{ role: 'do', messages: [{ role: 'assistant', text: 'Working.' }] }] };
      refreshTask = async () => {}; refreshTasks = async () => {};
      renderTaskPage = () => {
        patchTaskPage(document.getElementById('main'), checkinTab(S.view));
        wireFollowups(S.view); wireCheckinSidebar(S.view);
      };
      renderTaskPage();
    `);
    const send = async (text: string) => {
      const count = signals.length;
      await ui.page.locator('.followup-input').fill(text);
      await ui.page.locator('.followup-send').click();
      await expect.poll(() => signals.length).toBe(count + 1);
      return signals.at(-1);
    };
    await open();
    await paste(ui.page.locator('.followup-input'));
    await ui.page.locator('.followup-box .composer-chips .img-chip:not([data-upload])').waitFor();
    expect(await send('What does Google mean by this?')).toMatchObject({ signal: 'followUp', images: [IMAGE] });

    await expect.poll(() => ui.page.locator('.followup-box .composer-chips .img-chip').count()).toBe(0);
    expect(await storedDrafts(ui)).toEqual({});
    const next = await send('And now?');
    expect(next.text).toBe('And now?');
    expect(next.images).toBeUndefined();
    expect(next.files).toBeUndefined();

    await ui.reload();
    await open();
    expect(await ui.page.locator('.followup-box .composer-chips .img-chip').count()).toBe(0);
    const afterReload = await send('Still there?');
    expect(afterReload.images).toBeUndefined();
    expect(ui.errors).toEqual([]);
    await ui.close();
  });

  it('Ask: the next Ask, and the next after a reload, carry no picture', async () => {
    const asks: any[] = [];
    const ui = await consolePage({ api: ({ method, path, body }: ApiCall) => {
      if (method === 'POST' && path.startsWith('/api/attachments')) return IMAGE;
      if (method === 'GET' && path === '/api/organizations/org/ask-settings') return { target: 'ceo', canAsk: true, projectId: 'ceo' };
      if (method === 'POST' && path === '/api/organizations/org/ask') { asks.push(body); return { id: 'task_ceo', projectId: 'ceo' }; }
      return undefined;
    } });
    const open = async () => {
      await ui.run(`
        Object.assign(S, { user: { id: 'owner' }, organizationId: 'org', organizations: [{ id: 'org', slug: 'org' }],
          projects: [{ id: 'ceo', organizationId: 'org' }], projectId: 'ceo', meta: {} });
        spaNavigate = async () => {}; focusWhenReady = () => {};
        askTavya();
      `);
      return ui.page.locator('dialog.ask-dialog[open]');
    };
    const ask = async (dialog: Locator, text: string) => {
      const count = asks.length;
      await dialog.locator('textarea').fill(text);
      await dialog.locator('button[value="submit"]').click();
      await expect.poll(() => asks.length).toBe(count + 1);
      await dialog.waitFor({ state: 'detached' });
      return asks.at(-1);
    };
    let dialog = await open();
    await paste(dialog.locator('textarea'));
    await dialog.locator('.composer-chips .img-chip:not([data-upload])').waitFor();
    expect(await ask(dialog, 'Why this error?')).toMatchObject({ prompt: 'Why this error?', images: [IMAGE] });

    dialog = await open();
    expect(await dialog.locator('.composer-chips .img-chip').count()).toBe(0);
    expect(await storedDrafts(ui)).toEqual({});
    expect((await ask(dialog, 'Something else')).images).toBeUndefined();

    await ui.reload();
    dialog = await open();
    expect(await dialog.locator('.composer-chips .img-chip').count()).toBe(0);
    expect((await ask(dialog, 'And after a reload')).images).toBeUndefined();
    expect(ui.errors).toEqual([]);
    await ui.close();
  });
});
