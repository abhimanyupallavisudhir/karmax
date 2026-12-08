// Avatars in the full console shell (wiki features/avatars), with trusted
// Chromium input:
// - the task form's Avatar row, at its bottom: ticking it reveals Callable by
//   (the project by default), "Forks can be Avatars", and makes "Save as
//   authorized agent" the primary button and ⌘/Ctrl+Enter (Run task stays, plain;
//   Save draft, the same save, goes);
// - saving says what an Avatar risks first, once "Don't show this again" is
//   ticked never again, and auto-save never makes one;
// - a task saved as an Avatar rests in the list as ✦ Avatar with a Fork button.
// Run: node web/avatars.browser.test.cjs [screenshot-dir]
const assert = require('node:assert/strict');
const { fakeConsole, launch } = require('../tests/helpers/fake-console.cjs');

(async () => {
  const shots = process.argv[2];
  const browser = await launch();
  try {
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1280, height: 900 } });
    const errors = [];
    const project = { id: 'p', organizationId: 'o', name: 'Workspace', config: {} };
    const atlas = { id: 'av', projectId: 'p', num: 2, title: 'Atlas', workflow: 'software-dev', tags: [],
      params: { prompt: 'You are Atlas, my release delegate.', draft: true, avatar: { callableBy: ['@project'] } } };
    const schema = [{ name: 'software-dev', params: [{ name: 'prompt', type: 'text', label: 'Prompt', scopes: ['task'], bind: 'prompt' }],
      stages: [{ key: 'do', label: 'Working' }] }];
    const saves = [];
    await fakeConsole(context, { project, tasks: [atlas], schema, async api(p, request) {
      const method = request.method();
      if (p === '/api/projects/p/avatars') return { availability: { organization: true, project: 'inherit', effective: true },
        avatars: [{ id: 'av', num: 2, name: 'Atlas', callable: true, callableBy: ['@project'], forksMayBeAvatars: false }] };
      if (p === '/api/projects/p/tasks' && method === 'POST') { saves.push(request.postDataJSON()); return { id: 'draft_new', projectId: 'p', params: {} }; }
      if (p === '/api/tasks/draft_new/params' && method === 'PATCH') { saves.push(request.postDataJSON()); return { id: 'draft_new' }; }
      if (p.startsWith('/api/tasks/draft_new/')) return { id: 'draft_new' };
    } });
    context.setDefaultTimeout(8000);
    const page = await context.newPage();
    page.on('pageerror', (error) => { errors.push(error.message); console.error('page:', error.message); });
    const avatarSaves = () => saves.filter((save) => (save.params || {}).avatar);

    await page.goto('http://console.test/org/workspace?q=is:avatar');
    // ── the list: a task saved as an Avatar rests as ✦ Avatar, with Fork ──
    const row = page.locator('.task-row[data-draft="av"]');
    await row.waitFor();
    assert.match(await row.innerText(), /✦ Authorized agent/);
    assert.equal(await row.locator('[data-fork-avatar="av"]').count(), 1);
    assert.equal(await row.locator('[data-queue]').count(), 0, 'an authorized agent is forked, not run, from its row');
    if (shots) await row.screenshot({ path: `${shots}/avatar-row.png` });

    // ── the form: the Avatar row at the bottom ──
    await page.evaluate(() => document.activeElement?.blur());
    await page.keyboard.press('Shift+N');
    await page.locator('#tf-page').waitFor();
    await page.locator('#tf-page textarea[data-field="prompt"]').fill('Review release notes like I would');
    const avatar = page.locator('#tf-avatar');
    assert.equal(await page.locator('.tf-avatar-options').isHidden(), true);
    assert.equal(await page.locator('#tf-save-avatar').isHidden(), true);
    assert.match(await page.locator('.tf-avatar .risk-chip').innerText(), /At your own risk/);
    await avatar.check();
    assert.equal(await page.locator('.tf-avatar-options').isVisible(), true);
    assert.equal(await page.locator('.tf-avatar-callers').inputValue(), '@project');
    assert.equal(await page.locator('#tf-save-avatar').isVisible(), true);
    // Saved, not run: Save as authorized agent is the primary button with the keyboard hint; Run task stays, plain.
    const primaryOf = async (selector) => /\bprimary\b/.test(await page.locator(selector).getAttribute('class'));
    assert.equal((await page.locator('#tf-save-avatar').innerText()).split('\n')[0].trim(), 'Save as authorized agent');
    assert.equal(await primaryOf('#tf-save-avatar'), true);
    assert.equal(await page.locator('#tf-save-avatar .kbd').isVisible(), true);
    assert.equal(await page.locator('#tf-queue').isVisible(), true, 'Run task stays available');
    assert.equal(await primaryOf('#tf-queue'), false);
    assert.equal(await page.locator('#tf-queue .kbd').isHidden(), true);
    assert.equal(await page.locator('#tf-draft').isHidden(), true, 'Save draft is the same save');
    assert.equal(await page.locator('.tf-foot button.primary:visible').count(), 1);
    if (shots) { await page.waitForTimeout(400); await page.locator('.tf-foot').screenshot({ path: `${shots}/avatar-form-foot.png` }); }
    // Unticked, the task runs again by default.
    await avatar.uncheck();
    assert.equal(await primaryOf('#tf-queue'), true);
    assert.equal(await page.locator('#tf-queue .kbd').isVisible(), true);
    assert.equal(await page.locator('#tf-save-avatar').isHidden(), true);
    assert.equal(await page.locator('#tf-draft').isVisible(), true);
    await avatar.check();
    await page.locator('#tf-avatar-forks').check();
    // Forked as: every role until some are unticked; the last one cannot be.
    const role = (value) => page.locator(`.tf-avatar-roles input[value="${value}"]`);
    for (const value of ['do', 'responder', 'confirm', 'agent']) assert.equal(await role(value).isChecked(), true);
    for (const value of ['do', 'responder', 'agent']) await role(value).uncheck();
    await role('confirm').click();
    assert.equal(await role('confirm').isChecked(), true, 'the last role stays');
    await role('responder').check();
    // Auto-save never makes an Avatar on its own.
    await page.waitForTimeout(1200);
    assert.equal(avatarSaves().length, 0, 'auto-save keeps the setting until it is acknowledged');
    await page.locator('.tf-avatar').scrollIntoViewIfNeeded();
    if (shots) await page.locator('.tf-avatar').screenshot({ path: `${shots}/avatar-form-row.png` });

    // ── ⌘/Ctrl+Enter saves it (never runs it), saying first what it risks; Cancel keeps it unsaved ──
    await page.locator('#tf-page textarea[data-field="prompt"]').focus();
    await page.keyboard.press('ControlOrMeta+Enter');
    const notice = page.locator('.avatar-notice');
    await notice.waitFor();
    assert.match(await notice.innerText(), /Authorized agents automatically grant their authorizations to their future forks\./);
    assert.match(await notice.innerText(), /prompt injection/);
    if (shots) await page.screenshot({ path: `${shots}/avatar-notice.png` });
    await notice.getByRole('button', { name: 'Cancel' }).click();
    await notice.waitFor({ state: 'detached' });
    assert.equal(avatarSaves().length, 0);
    assert.equal(await page.locator('#tf-page').count(), 1, 'cancelling stays in the form');

    // ── acknowledged (and never again), it saves as an Avatar without running ──
    await page.keyboard.press('ControlOrMeta+Enter');
    await notice.waitFor();
    await notice.getByLabel('Don’t show this again').check();
    await notice.getByRole('button', { name: 'Make it an authorized agent' }).click();
    await page.locator('#tf-page').waitFor({ state: 'detached' });
    const saved = avatarSaves().at(-1);
    assert.deepEqual(saved.params.avatar, { callableBy: ['@project'], forksMayBeAvatars: true, roles: ['responder', 'confirm'] });
    assert.notEqual(saved.draft, false, 'saved without running');
    assert.equal(await page.evaluate(() => localStorage.getItem('tavya.avatarNoticeDismissed')), '1');
    await page.locator('.toast', { hasText: 'Saved as authorized agent' }).waitFor();

    // ── a second Avatar: no dialog any more ──
    await page.keyboard.press('Shift+N');
    await page.locator('#tf-page').waitFor();
    await page.locator('#tf-page textarea[data-field="prompt"]').fill('A second delegate');
    await page.locator('#tf-avatar').check();
    const before = avatarSaves().length;
    await page.locator('#tf-save-avatar').click();
    await page.locator('#tf-page').waitFor({ state: 'detached' });
    assert.equal(await page.locator('.avatar-notice').count(), 0);
    assert.equal(avatarSaves().length, before + 1);

    assert.deepEqual(errors, []);
    console.log('PASS: Avatar row, risk notice with Don’t show this again, Save as Avatar without running, resting ✦ Avatar rows');
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exitCode = 1; });
