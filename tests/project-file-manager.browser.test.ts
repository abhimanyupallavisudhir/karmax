import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Browser, Page } from 'playwright';
import { WorldRegistry } from '../src/world/registry.js';
import { WorktreeProvider } from '../src/world/worktree.js';
import type { WorldHandle } from '../src/world/types.js';
import { launchChromium, openConsole } from './helpers/browser.js';
import { projectFilesFixture, sh } from './helpers/project-files-fixture.js';

// The Files page as a file manager (wiki features/project-files), in the
// shipped console against a real gateway: in the default view every change is
// a commit pushed to a bare "GitHub" remote; in a task's view it lands in the
// task's real worktree world, whose terminal opens in the folder shown.
// Screens land in design/files/ when SHOTS=1.

declare const document: any, window: any, DataTransfer: any, File: any, ClipboardEvent: any, DragEvent: any;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
let browser: Browser;
beforeAll(async () => { browser = await launchChromium(); });
afterAll(async () => { await browser?.close(); });
const shots = process.env.SHOTS === '1' ? path.join(import.meta.dirname, '..', 'design', 'files') : '';
const mod = process.platform === 'darwin' ? 'Meta' : 'Control';

async function setup() {
  const f = await projectFilesFixture(cleanups);
  const bare = path.join(f.remotes, f.owner, 'site.git');
  const { page, errors, step, context } = await openConsole(browser, { viewport: { width: 1280, height: 860 } });
  cleanups.push(() => context.close());
  const shoot = async (name: string) => { if (shots) { fs.mkdirSync(shots, { recursive: true }); await page.screenshot({ path: path.join(shots, `${name}.png`) }); } };
  const rows = () => page.locator('#files-body .files-row .files-name').allInnerTexts();
  const tree = (ref = 'main') => sh(bare, 'ls-tree', '-r', '--name-only', ref).trim().split('\n');
  const show = (file: string) => sh(bare, 'show', `main:${file}`);
  // `/projects/<slug>` redirects to the organization's address, dropping the rest: learn it once.
  let base = '';
  const open = async (where: string, query = '') => {
    if (!base) {
      await page.goto(`${f.server.url}/projects/site-builder/files`);
      await page.locator('.files-row[data-name="site-wiki"]').waitFor();
      base = new URL(page.url()).pathname;
    }
    await page.goto(`${f.server.url}${base}${where ? `/${where.split('/').map(encodeURIComponent).join('/')}` : ''}${query}`);
  };
  // Every error toast the page shows, as it shows it (they fade).
  const toastErrors: string[] = [];
  await page.exposeFunction('reportToastError', (text: string) => { toastErrors.push(text); });
  await page.addInitScript(() => {
    new (window as any).MutationObserver((records: any[]) => {
      for (const record of records) for (const added of record.addedNodes)
        if (added.classList?.contains('toast') && added.classList.contains('err')) (window as any).reportToastError(added.textContent);
    }).observe(document, { childList: true, subtree: true });
  });
  return { ...f, bare, page, errors, step, context, shoot, rows, tree, show, open, toastErrors };
}

/** Answer the console's name prompt. */
async function answer(page: Page, value: string) {
  const input = page.locator('dialog.text-prompt .text-prompt-value');
  await input.waitFor();
  await input.fill(value);
  await input.press('Enter');
  await input.waitFor({ state: 'detached' });
}

it('manages a branch’s files: new, edit, upload, copy, cut, paste, rename, delete — each a commit', async () => {
  const s = await setup();
  const { page, step } = s;

  await step('a repository folder offers the tools; the project root does not', async () => {
    await s.open('');
    await page.locator('.files-row[data-name="site-wiki"]').waitFor();
    expect(await page.locator('#files-new-file').count()).toBe(0);
    await s.open('site');
    await page.locator('.files-row', { hasText: 'README.md' }).waitFor();
    await page.locator('#files-new-file').waitFor();
    await page.locator('#files-new-folder').waitFor();
    await page.locator('#files-upload').waitFor();
  });

  await step('T makes a text file and opens it to edit; ⌘S commits it', async () => {
    await page.evaluate(() => document.activeElement?.blur());
    await page.keyboard.press('Shift+T');
    await answer(page, 'notes.md');
    await page.waitForURL(/\/files\/site\/notes\.md$/);
    const area = page.locator('#files-edit-area');
    await area.waitFor();
    await area.type('# Notes\n\nWritten in Files.\n');
    expect(await page.locator('#files-edit-state').innerText()).toBe('Edited');
    await s.shoot('manager-editor');
    await area.press(`${mod}+s`);
    await page.locator('.files-rendered h1', { hasText: 'Notes' }).waitFor();
    expect(s.show('notes.md')).toBe('# Notes\n\nWritten in Files.\n');
    expect(sh(s.bare, 'log', '-1', '--format=%s', 'main').trim()).toBe('Update notes.md');
  });

  await step('e edits an existing file; Esc leaves without saving', async () => {
    await s.open('site/src/app.ts');
    await page.locator('.files-lc', { hasText: 'answer' }).waitFor();
    await page.keyboard.press('Shift+E');
    const area = page.locator('#files-edit-area');
    await area.waitFor();
    expect(await area.inputValue()).toBe('export const answer = 42;\n');
    await area.fill('export const answer = 43;\n');
    await page.locator('#files-edit-save').click();
    await page.locator('.files-lc', { hasText: '43' }).waitFor();
    expect(s.show('src/app.ts')).toBe('export const answer = 43;\n');
    await page.keyboard.press('Shift+E');
    await area.waitFor();
    await area.press('Escape');
    await area.waitFor({ state: 'detached' });
  });

  await step('F makes a folder; files and a folder upload into it', async () => {
    await s.open('site');
    await page.locator('.files-row', { hasText: 'README.md' }).waitFor();
    await page.keyboard.press('Shift+F');
    await answer(page, 'incoming');
    await page.locator('.files-row', { hasText: 'incoming' }).waitFor();
    expect(s.tree()).toContain('incoming/.gitkeep');
    await page.locator('.files-link', { hasText: 'incoming' }).click();
    await page.waitForURL(/\/files\/site\/incoming$/);
    await page.locator('.files-row', { hasText: '.gitkeep' }).waitFor();
    const files = page.waitForEvent('filechooser');
    await page.keyboard.press('Shift+U');
    await page.locator('.files-menu button', { hasText: /^Files/ }).click();
    await (await files).setFiles([{ name: 'one.txt', mimeType: 'text/plain', buffer: Buffer.from('one\n') },
      { name: 'two.txt', mimeType: 'text/plain', buffer: Buffer.from('two\n') }]);
    await page.locator('.files-row', { hasText: 'two.txt' }).waitFor();
    expect(s.show('incoming/one.txt')).toBe('one\n');
    // A folder, through the Upload menu.
    const local = fs.mkdtempSync(path.join(os.tmpdir(), 'files-upload-'));
    cleanups.push(() => fs.rmSync(local, { recursive: true, force: true }));
    fs.mkdirSync(path.join(local, 'photos', 'raw'), { recursive: true });
    fs.writeFileSync(path.join(local, 'photos', 'a.txt'), 'a\n');
    fs.writeFileSync(path.join(local, 'photos', 'raw', 'b.txt'), 'b\n');
    await page.locator('#files-upload').click();
    const folder = page.waitForEvent('filechooser');
    await page.locator('.files-menu button', { hasText: 'A folder' }).click();
    await (await folder).setFiles(path.join(local, 'photos'));
    await page.locator('.files-row', { hasText: 'photos' }).waitFor();
    expect(s.show('incoming/photos/raw/b.txt')).toBe('b\n');
  });

  await step('a drop uploads, and so does pasting files', async () => {
    await page.evaluate(() => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(['dropped\n'], 'dropped.txt', { type: 'text/plain' }));
      document.querySelector('#files-body').dispatchEvent(new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }));
    });
    await page.locator('.files-row', { hasText: 'dropped.txt' }).waitFor();
    await page.evaluate(() => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(['pasted\n'], 'pasted.txt', { type: 'text/plain' }));
      document.body.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }));
    });
    await page.locator('.files-row', { hasText: 'pasted.txt' }).waitFor();
    expect(s.show('incoming/dropped.txt')).toBe('dropped\n');
    expect(s.show('incoming/pasted.txt')).toBe('pasted\n');
  });

  await step('select with ⌘-click and Shift-click, copy with ⌘C, paste elsewhere with ⌘V', async () => {
    await page.locator('.files-link', { hasText: 'one.txt' }).click({ modifiers: [mod] });
    await page.locator('.files-link', { hasText: 'two.txt' }).click({ modifiers: ['Shift'] });
    expect(await page.locator('.files-row.selected .files-name').allInnerTexts()).toEqual(['one.txt', 'pasted.txt', 'two.txt']);
    await s.shoot('manager-selection');
    await page.keyboard.press(`${mod}+c`);
    await s.open('site/docs');
    await page.locator('.files-row', { hasText: 'guide.md' }).waitFor();
    await page.keyboard.press(`${mod}+v`);
    await page.locator('.files-row', { hasText: 'two.txt' }).waitFor();
    expect(s.tree()).toEqual(expect.arrayContaining(['docs/one.txt', 'docs/pasted.txt', 'docs/two.txt', 'incoming/one.txt']));
    // Pasting again here makes copies, never overwrites.
    await page.keyboard.press(`${mod}+v`);
    await page.locator('.files-row', { hasText: 'one copy.txt' }).waitFor();
  });

  await step('⌘X then ⌘V moves; F2 renames; Delete deletes', async () => {
    await page.locator('.files-link', { hasText: 'guide.md' }).focus();
    await page.keyboard.press(`${mod}+x`);
    await page.locator('.files-row.cut', { hasText: 'guide.md' }).waitFor();
    await s.open('site/incoming');
    await page.locator('.files-row', { hasText: 'photos' }).waitFor();
    await page.keyboard.press(`${mod}+v`);
    await page.locator('.files-row', { hasText: 'guide.md' }).waitFor();
    expect(s.tree()).toContain('incoming/guide.md');
    expect(s.tree()).not.toContain('docs/guide.md');
    await page.locator('.files-link', { hasText: 'guide.md' }).focus();
    await page.keyboard.press('F2');
    await answer(page, 'handbook.md');
    await page.locator('.files-row', { hasText: 'handbook.md' }).waitFor();
    expect(sh(s.bare, 'log', '-1', '--format=%s', 'main').trim()).toBe('Rename guide.md to handbook.md');
    await page.locator('.files-link', { hasText: 'handbook.md' }).focus();
    await page.keyboard.press('Delete');
    await page.locator('.files-row', { hasText: 'handbook.md' }).waitFor({ state: 'detached' });
    expect(s.tree()).not.toContain('incoming/handbook.md');
  });

  await step('an upload with a secret and a database asks where each goes', async () => {
    await s.open('site');
    await page.locator('.files-row', { hasText: 'README.md' }).waitFor();
    const files = page.waitForEvent('filechooser');
    await page.keyboard.press('Shift+U');
    await page.locator('.files-menu button', { hasText: /^Files/ }).click();
    await (await files).setFiles([{ name: '.env', mimeType: 'text/plain', buffer: Buffer.from('API_KEY=s3cret\n') },
      { name: 'notes-2.txt', mimeType: 'text/plain', buffer: Buffer.from('plain\n') },
      { name: 'cache.sqlite', mimeType: 'application/octet-stream', buffer: Buffer.alloc(2048, 1) }]);
    const dialog = page.locator('dialog.files-upload-dialog');
    await dialog.waitFor();
    const chosen = async () => dialog.locator('.files-upload-row').evaluateAll((rows: any[]) => rows.map((row) =>
      [row.querySelector('.files-name').textContent, row.querySelector('[aria-pressed="true"]')?.dataset.keep]));
    expect(await chosen()).toEqual([['.env', 'secret'], ['notes-2.txt', 'git'], ['cache.sqlite', 'data']]);
    expect(await dialog.locator('.files-upload-row', { hasText: '.env' }).locator('.files-upload-meta').innerText()).toContain('Holds environment variables');
    await s.shoot('manager-upload-dialog');
    // Leave the notes out, then upload the rest.
    await dialog.locator('.files-upload-row', { hasText: 'notes-2.txt' }).locator('.files-upload-skip').click();
    expect(await dialog.locator('.files-upload-go').innerText()).toBe('Upload 2');
    await dialog.locator('.files-upload-go').click();
    await page.locator('.files-row.mount-data', { hasText: 'cache.sqlite' }).waitFor();
    expect(s.tree().some((file) => /\.env$|cache\.sqlite|notes-2/.test(file))).toBe(false);
    const secrets = (await s.store.listResourceAttachments(s.project.id, true)).filter((resource) => resource.driver === 'secret@1').map((resource) => resource.name);
    expect(secrets).toContain('site/.env:API_KEY');
  });

  await step('a data file is edited and saved as a new version', async () => {
    await s.open('site/data/raw/pages/a.txt');
    await page.locator('.files-lc', { hasText: 'alpha' }).waitFor();
    await page.keyboard.press('Shift+E');
    const area = page.locator('#files-edit-area');
    await area.waitFor();
    await area.fill('alpha, edited in Files\n');
    await area.press(`${mod}+s`);
    await page.locator('.files-lc', { hasText: 'edited in Files' }).waitFor();
  });

  await step('a row’s menu (right-click) and the folder’s menu', async () => {
    await s.open('site/incoming');
    await page.locator('.files-link', { hasText: 'one.txt' }).click({ button: 'right' });
    expect(await page.locator('.files-menu button').allInnerTexts()).toEqual(expect.arrayContaining([expect.stringContaining('Rename')]));
    await s.shoot('manager-menu');
    await page.keyboard.press('Escape');
    await page.locator('.files-menu').waitFor({ state: 'detached' });
  });
  expect(s.errors).toEqual([]);
  expect(s.toastErrors).toEqual([]);
}, 180_000);

it('changes a task’s world and opens its terminal in the folder shown', async () => {
  const s = await setup();
  const { page, step } = s;
  const task = await s.store.createTask({ projectId: s.project.id, title: 'Rework the docs', workflow: 'software-dev', workflowVersion: '1.0.0', params: { prompt: 'x' } });
  const worlds = new WorldRegistry();
  worlds.register(new WorktreeProvider(path.join(s.dir, 'task-worlds')));
  const world = await worlds.create('worktree', { taskId: task.id, repos: [s.site.work], base: 'main' });
  world.handle.meta = { projectId: s.project.id };
  const handle = await s.store.registerWorld(world.handle, s.project.id) as WorldHandle;
  await s.store.setWorldState(handle, 'ready');
  await s.store.saveView(task.id, { taskId: task.id, title: task.title, workflow: 'software-dev', stage: 'do', status: 'active', messages: [], actions: [], world: handle } as any);
  const root = handle.root;

  await step('a new folder in the task’s view is made in its world', async () => {
    await s.open('', `?task=${task.num}`);
    await page.locator('.files-row', { hasText: 'README.md' }).waitFor();
    await page.locator('#files-new-folder').click();
    await answer(page, 'drafts');
    await page.locator('.files-row', { hasText: 'drafts' }).waitFor();
    expect(fs.statSync(path.join(root, 'drafts')).isDirectory()).toBe(true);
    expect(s.tree()).not.toContain('drafts/.gitkeep');
  });

  await step('pasting from the default view copies into the world', async () => {
    await s.open('site/src');
    await page.locator('.files-row', { hasText: 'app.ts' }).waitFor();
    await page.locator('.files-link', { hasText: 'app.ts' }).focus();
    await page.keyboard.press(`${mod}+c`);
    await s.open('drafts', `?task=${task.num}`);
    await page.locator('.files-status', { hasText: 'Empty folder' }).waitFor();
    await page.locator('#files-new-file').waitFor();
    await page.keyboard.press(`${mod}+v`);
    await page.locator('.files-row', { hasText: 'app.ts' }).waitFor();
    expect(fs.readFileSync(path.join(root, 'drafts/app.ts'), 'utf8')).toBe('export const answer = 42;\n');
  });

  await step('Ctrl+` opens a shell in that folder', async () => {
    await page.evaluate(() => document.activeElement?.blur());
    await page.keyboard.press('Control+`');
    const screen = page.locator('#files-term #term-out');
    await screen.waitFor();
    await page.locator('.files-term-where', { hasText: '/drafts' }).waitFor();
    await screen.click();
    await page.keyboard.type('pwd && ls\n');
    await page.waitForFunction((dir) => document.querySelector('#term-out')?.textContent?.includes(dir), path.join(root, 'drafts'));
    await page.waitForFunction(() => /app\.ts/.test(document.querySelector('#term-out')?.textContent || ''));
    await s.shoot('manager-terminal');
    // It stays open while you move about the folders.
    await page.keyboard.press('Escape');
    await page.locator('.files-crumb', { hasText: 'site-builder' }).click();
    await page.locator('.files-row', { hasText: 'drafts' }).waitFor();
    await page.locator('#files-term #term-out').waitFor();
    expect(await page.locator('#term-out').innerText()).toContain('app.ts');
    await page.locator('#files-term-close').click();
    await page.locator('#files-term').waitFor({ state: 'detached' });
  });

  await step('the default view has no terminal: no machine stands behind a branch', async () => {
    await s.open('site');
    await page.locator('#files-new-file').waitFor();
    expect(await page.locator('#files-terminal').count()).toBe(0);
  });

  await step('the task’s page links to its Files and Wiki', async () => {
    await page.goto(`${s.server.url}/personal/site-builder/tasks/${task.num}/checkin`);
    const files = page.locator('#task-files');
    await files.waitFor();
    expect(await files.getAttribute('href')).toBe(`/personal/site-builder/files?task=${task.num}`);
    expect(await page.locator('#task-wiki').getAttribute('href')).toBe(`/personal/site-builder/wiki?task=${task.num}`);
    await s.shoot('manager-task-bar');
    await files.click();
    await page.waitForURL(new RegExp(`/files\\?task=${task.num}$`));
    await page.locator('.files-row', { hasText: 'drafts' }).waitFor();
  });
  expect(s.errors).toEqual([]);
  expect(s.toastErrors).toEqual([]);
}, 120_000);

// Focus is never lost (wiki features/project-files § Keyboard): what a change
// made or left next has it once the folder is drawn again.
it('keeps the focus after a new folder, a paste, an upload, a rename and a delete; Shift+letters stay commands', async () => {
  const s = await setup();
  const { page, step } = s;
  const focusIs = (name: string) => page.waitForFunction((n) => document.activeElement?.closest?.('#files-body .files-row')?.dataset.name === n, name);

  await step('Shift+F with a row focused makes a folder (no jump to a name), and the new folder has the focus', async () => {
    await s.open('site');
    await page.locator('.files-row', { hasText: 'README.md' }).waitFor();
    await page.keyboard.press('ArrowDown');
    await focusIs('data');
    await page.keyboard.press('Shift+F');
    await answer(page, 'drafts');
    await page.locator('.files-row[data-name="drafts"]').waitFor();
    await focusIs('drafts');
  });

  await step('a paste focuses what was pasted', async () => {
    await s.open('site/src');
    await page.locator('.files-row[data-name="app.ts"]').waitFor();
    await page.keyboard.press('ArrowDown');
    await page.keyboard.type('ap');
    await focusIs('app.ts');
    await page.keyboard.press(`${mod}+c`);
    await s.open('site/drafts');
    await page.locator('.files-row[data-name=".gitkeep"]').waitFor();
    await page.keyboard.press(`${mod}+v`);
    await page.locator('.files-row[data-name="app.ts"]').waitFor();
    await focusIs('app.ts');
  });

  await step('an upload focuses what was uploaded', async () => {
    const files = page.waitForEvent('filechooser');
    await page.keyboard.press('Shift+U');
    await page.locator('.files-menu button', { hasText: /^Files/ }).click();
    await (await files).setFiles([{ name: 'zeta.txt', mimeType: 'text/plain', buffer: Buffer.from('z\n') }]);
    await page.locator('.files-row[data-name="zeta.txt"]').waitFor();
    await focusIs('zeta.txt');
  });

  await step('a rename keeps the renamed row focused', async () => {
    await page.keyboard.press('F2');
    await answer(page, 'alpha.txt');
    await page.locator('.files-row[data-name="alpha.txt"]').waitFor();
    await focusIs('alpha.txt');
    await s.shoot('keys-focus');
  });

  await step('a delete moves the focus to the next row, else the previous', async () => {
    // .gitkeep, alpha.txt, app.ts
    await page.keyboard.press('Delete');
    await page.locator('.files-row[data-name="alpha.txt"]').waitFor({ state: 'detached' });
    await focusIs('app.ts');
    await page.keyboard.press('Delete');
    await page.locator('.files-row[data-name="app.ts"]').waitFor({ state: 'detached' });
    await focusIs('.gitkeep');
  });

  await step('in the editor ← and → move the caret, never to another file', async () => {
    await s.open('site/README.md');
    await page.locator('.files-rendered h1', { hasText: 'Site' }).waitFor();
    await page.keyboard.press('Shift+E');
    const area = page.locator('#files-edit-area');
    await area.waitFor();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('j');
    expect(new URL(page.url()).pathname).toMatch(/\/README\.md$/);
    await area.press('Escape');
    await area.waitFor({ state: 'detached' });
  });
  expect(s.errors).toEqual([]);
  expect(s.toastErrors).toEqual([]);
}, 120_000);

// A capital that starts a name costs nothing (CEO 2026-12-11): a Shift+letter
// command in the list waits out the run's pause, and typing on makes it a name.
it('Thesis⏎, Notes⏎ and Uploads⏎ open what they name and start nothing; Shift+F after a pause is New folder', async () => {
  const s = await setup();
  const { page, step } = s;
  for (const [file, body] of Object.entries({ 'shelf/thesis.pdf': '%PDF-1.4\n', 'shelf/notes.md': '# Notes\n', 'shelf/uploads/.keep': '' })) {
    fs.mkdirSync(path.dirname(path.join(s.site.work, file)), { recursive: true });
    fs.writeFileSync(path.join(s.site.work, file), body);
  }
  sh(s.site.work, 'add', '-A');
  sh(s.site.work, 'commit', '-qm', 'shelf');
  sh(s.site.work, 'push', '-q', s.bare, 'main');
  const files = s.tree();
  let pickers = 0;
  page.on('filechooser', () => { pickers++; });
  const shelf = async () => {
    await s.open('site/shelf');
    await page.locator('.files-row[data-name="thesis.pdf"]').waitFor();
    await page.keyboard.press('ArrowDown');
  };
  const nothingOpen = async () => {
    expect(await page.locator('dialog[open], .files-menu').count()).toBe(0);
    expect(await page.evaluate(() => document.querySelector('#modal-root')!.childElementCount + document.querySelector('#overlay-root')!.childElementCount)).toBe(0);
  };

  await step('Thesis⏎ opens thesis.pdf (Shift+T was New file)', async () => {
    await shelf();
    await page.keyboard.type('Thesis');
    await page.keyboard.press('Enter');
    await page.waitForURL(/\/shelf\/thesis\.pdf$/);
    await page.waitForTimeout(1200);
    await nothingOpen();
  });

  await step('Notes⏎ opens notes.md (Shift+N was New task)', async () => {
    await shelf();
    await page.keyboard.type('Notes');
    await page.keyboard.press('Enter');
    await page.waitForURL(/\/shelf\/notes\.md$/);
    await page.waitForTimeout(1200);
    await nothingOpen();
  });

  await step('Uploads⏎ opens the uploads folder (Shift+U was Upload): no picker', async () => {
    await shelf();
    await page.keyboard.type('Uploads');
    await page.keyboard.press('Enter');
    await page.waitForURL(/\/shelf\/uploads$/);
    await page.waitForTimeout(1200);
    await nothingOpen();
  });

  await step('Shift+F, then a pause, is New folder; what is typed then goes into its name', async () => {
    await shelf();
    await page.keyboard.press('Shift+F');
    const prompt = page.locator('dialog.text-prompt');
    await prompt.waitFor();
    expect(await prompt.getAttribute('aria-label')).toBe('New folder');
    await page.keyboard.type('x');
    expect(await prompt.locator('.text-prompt-value').inputValue()).toBe('x');
    await page.keyboard.press('Escape');
    await prompt.waitFor({ state: 'detached' });
  });

  expect(pickers).toBe(0);
  expect(s.tree()).toEqual(files);

  await step('a lone Shift+T opens New file once its pause is over, and Enter then acts in the prompt', async () => {
    await shelf();
    await page.keyboard.press('Shift+T');
    await page.waitForTimeout(1300);
    const prompt = page.locator('dialog.text-prompt');
    await prompt.waitFor();
    expect(await prompt.getAttribute('aria-label')).toBe('New file');
    await page.keyboard.press('Enter');
    await prompt.waitFor({ state: 'detached' });
    await page.waitForURL(/\/shelf\/untitled\.txt$/);
    expect(s.tree()).toContain('shelf/untitled.txt');
  });
  expect(s.errors).toEqual([]);
  expect(s.toastErrors).toEqual([]);
}, 120_000);
