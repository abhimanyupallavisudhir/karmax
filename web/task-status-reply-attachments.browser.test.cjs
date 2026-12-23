// Real browser: pictures and files in a Status item's Reply (wiki
// features/task-status § Reply). The reply box takes them as the message box
// does — pasted, dropped, or picked with its paperclip — through the
// composer's own wiring: a chip at once with its upload's progress, a ✕, the
// same limits and errors. They are kept in the reply's draft with its text, so
// closing the box (even mid-upload) and opening it again keeps them. Sent, the
// reply is the same follow-up as the message box's, its quote at the head, so
// the agent receives the attachments exactly as it would from the box (the
// agent's side end to end: tests/task-status-reply.browser.test.ts).
// SCREENSHOT_DIR=<dir> also writes screenshots.
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = __dirname;

const item = (over) => ({ section: 'work', owner: over.section === 'you' ? 'you' : 'agent', done: false, createdBy: 'agent', createdByLabel: 'Agent', createdAt: 1, updatedAt: 1, changedAt: 1, ...over });
// A 1×1 PNG, what a stored attachment reads back as.
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  try {
    const errors = [];
    const signals = [];
    const uploads = [];
    const kept = {}; // resumable uploads into data, by id
    // Uploads wait at this gate while it is closed, so a chip's progress can be seen.
    let gate = null;
    const hold = () => { let open; gate = new Promise((resolve) => { open = resolve; }); return () => { gate = null; open(); }; };
    const record = { id: 't1', projectId: 'p1', num: 1697, title: 'Attachments in Status replies', workflow: 'software-dev', attemptNumber: 1, tags: [],
      params: { prompt: 'x' }, lastView: { taskId: 't1', stage: 'do', status: 'waiting' } };
    const messages = [{ id: 'm0', role: 'user', text: 'Which logo?', ts: Date.now() - 3600000 }];
    const followUp = { name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true, args: [{ name: 'text' }] };
    const todos = { items: [
      item({ id: 'q-logo', title: 'Which logo should we use?', section: 'answers', body: 'The round one, in the brand colour.', unseen: true }),
      item({ id: 'card', title: 'Attachments in Status replies', status: 'working' }),
      item({ id: 'shipped', title: 'Paste into a reply', status: 'done', unseen: true, body: 'Pictures and files, like the message box.' }),
    ], reviewsForYou: [], now: { text: 'Wiring the reply box', at: Date.now(), state: 'do/waiting/human' } };
    const view = () => ({ taskId: 't1', num: 1697, title: record.title, workflow: 'software-dev', state: {}, branch: 'tavya/t1', targetBranch: 'master',
      editableParams: [], agents: {}, worldAvailable: true, stage: 'do', status: 'waiting', waitingFor: { kind: 'human', summary: 'Needs input' },
      actions: [followUp], messages, todos });
    const serve = async (target) => {
      target.on('pageerror', (e) => { errors.push(e.message); console.error('pageerror:', e.message); });
      await target.route('**/*', async (route) => {
        const request = route.request();
        const url = new URL(request.url());
        const p = url.pathname;
        if (p.startsWith('/api/')) {
          let data = [];
          if (request.method() === 'POST' && (p === '/api/attachments' || p === '/api/files')) {
            // As the gateway stores an upload: content-addressed, so the same bytes are the same reference.
            const bytes = request.postDataBuffer()?.length ?? 0;
            const mediaType = request.headers()['content-type'];
            uploads.push({ kind: p.slice(5), projectId: url.searchParams.get('projectId'), bytes });
            if (gate) await gate;
            data = p === '/api/files'
              ? { id: `file-${bytes}`, name: decodeURIComponent(request.headers()['x-file-name']), mediaType, bytes }
              : { id: `image-${bytes}`, mediaType, bytes };
            return route.fulfill({ json: data }).catch(() => {});
          }
          // A large file: a resumable upload into the project's Attachments, then its reference (wiki features/message-attachments).
          if (request.method() === 'POST' && p === '/api/projects/p1/attachments/uploads') {
            const id = `up${Object.keys(kept).length + 1}`;
            kept[id] = { size: Number(request.headers()['upload-length']), offset: 0, name: Buffer.from(request.headers()['upload-metadata'].split(',')[0].split(' ')[1], 'base64').toString() };
            uploads.push({ kind: 'data', projectId: 'p1', bytes: kept[id].size });
            return route.fulfill({ status: 201, headers: { location: `/api/projects/p1/files/uploads/${id}`, 'upload-offset': '0', 'tus-resumable': '1.0.0' }, body: '' });
          }
          const part = p.match(/^\/api\/projects\/p1\/files\/uploads\/(up\d+)$/);
          if (part && request.method() === 'PATCH') {
            kept[part[1]].offset += request.postDataBuffer()?.length ?? 0;
            return route.fulfill({ status: 204, headers: { 'upload-offset': String(kept[part[1]].offset), 'tus-resumable': '1.0.0' }, body: '' });
          }
          if (request.method() === 'POST' && p === '/api/projects/p1/attachments') {
            const upload = kept[JSON.parse(request.postData()).upload];
            const filePath = `Attachments/2026-12-23/${upload.name}`;
            return route.fulfill({ json: { id: `data-${upload.size}`, name: upload.name, mediaType: 'application/octet-stream', bytes: upload.offset,
              data: { projectId: 'p1', path: filePath, place: 'r1', version: 'v1' } } });
          }
          if (p.startsWith('/api/attachments/')) return route.fulfill({ body: PIXEL, contentType: 'image/png' });
          if (p === '/api/tasks/t1') data = view();
          else if (p.endsWith('/signal')) {
            const body = JSON.parse(request.postData());
            signals.push(body);
            const message = { id: `m${messages.length}`, role: 'user', text: body.text, ts: Date.now(), images: body.images, files: body.files };
            messages.push(message);
            data = { ok: true, message, role: 'do' };
          } else if (p.includes('/status')) data = {};
          else if (p.endsWith('/attempts')) data = { intentId: 'i1', principalAttemptId: 't1', attempts: [record] };
          else if (p.endsWith('/merge-eligibility')) data = { eligible: true };
          else if (p.endsWith('/sessions')) data = {};
          else if (p.endsWith('/widgets')) data = [];
          else if (p.includes('/defaults/')) data = { task: { inherited: {} } };
          else if (p.includes('explanation-settings')) data = { effective: { enabled: false } };
          else if (p.endsWith('/credentials')) data = { credentials: [], task: { own: {}, enabled: [] } };
          else if (p.endsWith('/accounts')) data = { logins: [] };
          return route.fulfill({ json: data });
        }
        const file = path.join(root, p === '/' ? 'index.html' : p);
        if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return route.abort();
        let body = fs.readFileSync(file, 'utf8');
        if (p === '/app.js') body = body.replace(/^boot\(\)\.catch\(.*$/m,
          'window.replyTest = { S, openTask, refreshTask }; installLinkRouter(); bindKeys();');
        return route.fulfill({ body, contentType: file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html' });
      });
      await boot(target);
    };
    // The console loaded afresh (a reload: what this browser stored stays).
    const boot = async (target) => {
      await target.goto('http://reply.test/');
      await target.waitForFunction(() => window.replyTest);
      await target.evaluate(async (record) => {
        const { S, openTask } = window.replyTest;
        document.querySelector('#app').innerHTML = '<main id="main" style="height:100vh;display:flex;flex-direction:column"></main>';
        S.user = { id: 'u1' };
        S.tasks = [record]; S.projects = [{ id: 'p1', slug: 'tavya', name: 'tavya', organizationId: 'o1', config: {} }];
        S.projectId = 'p1'; S.organizationId = 'o1'; S.organizations = [{ id: 'o1', slug: 'personal' }]; S.tags = [];
        S.meta = { workflows: [], hosted: true }; S.schema = [{ name: 'software-dev', params: [] }];
        await openTask('t1');
      }, record);
    };
    const shot = async (name, target) => {
      if (!process.env.SCREENSHOT_DIR) return;
      fs.mkdirSync(process.env.SCREENSHOT_DIR, { recursive: true });
      await target.screenshot({ path: path.join(process.env.SCREENSHOT_DIR, name) });
    };
    // What a browser hands the page: a copied picture pasted, a file dropped.
    const paste = (target, name = 'image.png', color = '#c33') => target.evaluate(async (el, [name, color]) => {
      const canvas = Object.assign(document.createElement('canvas'), { width: 64, height: 48 });
      const g = canvas.getContext('2d');
      g.fillStyle = color; g.fillRect(0, 0, 64, 48);
      const png = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      const clip = new DataTransfer();
      clip.items.add(new File([png], name, { type: 'image/png' }));
      el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: clip, bubbles: true, cancelable: true }));
    }, [name, color]);
    const drop = (target, name, text) => target.evaluate((el, [name, text]) => {
      const drag = new DataTransfer();
      drag.items.add(new File([text], name, { type: 'text/plain' }));
      el.dispatchEvent(new DragEvent('drop', { dataTransfer: drag, bubbles: true, cancelable: true }));
    }, [name, text]);
    const draftOf = (target, itemId) => target.evaluate((key) => JSON.parse(localStorage.getItem(key) || 'null'), `tavya.draft.u1:t1/status:${itemId}`);
    const settled = (target, scope) => target.waitForFunction((scope) => !document.querySelector(`${scope} [data-upload]`), scope);

    const page = await browser.newPage({ viewport: { width: 1400, height: 860 } });
    await serve(page);
    const activeIs = (selector) => page.evaluate((selector) => !!document.activeElement?.matches(selector), selector);
    const card = page.locator('#task-status');
    await card.waitFor();

    // The box: one line, a paperclip beside Send and ✕ — the same icon the card's attachments show.
    await card.locator('[data-todo-id="q-logo"]').hover();
    await card.locator('[data-status-reply="q-logo"]').click();
    const box = card.locator('[data-todo-id="q-logo"] .status-reply-box');
    await box.waitFor();
    const field = box.locator('textarea');
    const clip = box.locator('.status-reply-attach');
    assert.equal(await clip.getAttribute('aria-label'), 'Attach files');
    assert.match(await clip.getAttribute('title'), /^Attach files of any size, or drop or paste them here$/);
    assert.equal(await box.locator('button').count(), 2, 'Send and ✕ stay the only buttons');
    assert.equal(await box.locator('input[type=file][multiple]').count(), 1);
    const row = async () => Promise.all(['textarea', '.status-reply-attach', '.status-reply-send', '.status-reply-close']
      .map((selector) => box.locator(selector).boundingBox()));
    const oneRow = (rects) => rects.every((rect) => Math.abs(rect.y + rect.height - (rects[0].y + rects[0].height)) <= 3);
    assert.ok(oneRow(await row()), 'text, paperclip, Send and ✕ on one line');
    assert.ok((await box.boundingBox()).height <= 34, `still one line tall (${(await box.boundingBox()).height}px)`);
    assert.equal(await box.locator('.composer-chips').isVisible(), false, 'no chip row until something is attached');

    // Paste a picture: its chip at once, uploading (a ring), then its thumbnail.
    await field.fill('This one.');
    let release = hold();
    await paste(field);
    const uploading = box.locator('.img-chip[data-upload]');
    await uploading.waitFor();
    assert.equal(await uploading.locator('[role="progressbar"]').count(), 1, 'its progress shows');
    assert.equal(await field.inputValue(), 'This one.', 'a picture is not pasted as text');
    release();
    await box.locator('.img-chip:not([data-upload]) img').waitFor();
    assert.deepEqual(uploads.at(-1), { kind: 'attachments', projectId: 'p1', bytes: uploads.at(-1).bytes });
    // Drop a file onto the box; pick one with the paperclip.
    await drop(field, 'notes.txt', 'notes for the agent\n');
    await box.locator('.file-chip', { hasText: 'notes.txt' }).waitFor();
    await box.locator('input[type=file]').setInputFiles({ name: 'plan.md', mimeType: 'text/markdown', buffer: Buffer.from('# Plan\n') });
    await box.locator('.file-chip', { hasText: 'plan.md' }).waitFor();
    await settled(page, '#task-status');
    assert.deepEqual(uploads.slice(-2).map((upload) => upload.kind), ['files', 'files']);
    assert.ok(oneRow(await row()), 'the chips go under the text: the row stays as it was');
    const chipsBox = await box.locator('.composer-chips').boundingBox();
    assert.ok(chipsBox.y >= (await field.boundingBox()).y + (await field.boundingBox()).height - 1, 'chips below the text');
    // No size limit: a file over 25 MB goes into the project's Files, as from the message box, its chip opening it there.
    await box.locator('input[type=file]').setInputFiles({ name: 'huge.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(26 * 1024 * 1024) });
    const huge = box.locator('.file-chip:not([data-upload])', { hasText: 'huge.bin' });
    await huge.waitFor();
    assert.equal(uploads.at(-1).kind, 'data');
    assert.equal(await huge.locator('a.file-chip-name').getAttribute('href'), '/personal/tavya/files/Attachments/2026-12-23/huge.bin');
    await huge.locator('.file-chip-x').click();
    await huge.waitFor({ state: 'detached' });
    // ✕ takes one off.
    await box.locator('.file-chip', { hasText: 'plan.md' }).locator('.file-chip-x').click();
    await box.locator('.file-chip', { hasText: 'plan.md' }).waitFor({ state: 'detached' });
    const draft = await draftOf(page, 'q-logo');
    assert.equal(draft.text, 'This one.');
    assert.deepEqual(draft.images.map((ref) => ref.mediaType), ['image/png']);
    assert.deepEqual(draft.files.map((ref) => ref.name), ['notes.txt']);
    assert.equal(draft.projectId, 'p1');
    await shot('after-1-desktop-card.png', card);

    // Closed and opened again, it keeps them — and one still uploading when it closed lands in it.
    release = hold();
    await paste(field, 'second.png', '#36c');
    await box.locator('.img-chip[data-upload]').waitFor();
    await field.press('Escape');
    await box.waitFor({ state: 'detached' });
    release();
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('tavya.draft.u1:t1/status:q-logo')).images.length === 2);
    await card.locator('[data-status-reply="q-logo"]').click();
    await box.waitFor();
    assert.equal(await box.locator('.img-chip img').count(), 2);
    assert.equal(await box.locator('.file-chip').count(), 1);
    assert.equal(await field.inputValue(), 'This one.');
    await box.locator('.img-chip-x').nth(1).click();
    assert.equal(await box.locator('.img-chip').count(), 1);
    // A reload keeps them too: the box opens again with its text and chips.
    await boot(page);
    await card.locator('[data-todo-id="q-logo"]').hover();
    await card.locator('[data-status-reply="q-logo"]').click();
    await box.locator('.img-chip img').waitFor();
    assert.equal(await box.locator('.img-chip').count(), 1);
    assert.deepEqual(await box.locator('.file-chip-name').allInnerTexts(), ['notes.txt']);
    assert.equal(await field.inputValue(), 'This one.');
    assert.ok(await box.locator('.img-chip img').evaluate((img) => img.complete && img.naturalWidth > 0), 'its picture read back from the server');

    // Send: the follow-up the message box sends, the item's quote at its head, with the attachments.
    await field.press('Control+Enter');
    await card.locator('[data-todo-id="q-logo"] .status-reply-sent').waitFor();
    const fromCard = signals.at(-1);
    assert.equal(fromCard.text, '> Re: Status · answers · q-logo — Which logo should we use?\n> The round one, in the brand colour.\n\nThis one.');
    assert.equal(fromCard.images.length, 1);
    assert.deepEqual(fromCard.files.map((ref) => ref.name), ['notes.txt']);
    assert.equal(await draftOf(page, 'q-logo'), null, 'sent: the draft goes, attachments too');
    // The conversation shows them under the quote, as any message's.
    const said = page.locator('.msg.user', { hasText: 'This one.' });
    await said.locator('.msg-images img').waitFor();
    await said.locator('.msg-files', { hasText: 'notes.txt' }).waitFor();
    // The message box, the same picture and file: the same follow-up but for its words.
    const input = page.locator('.followup-input');
    await input.fill('This one.');
    await paste(input);
    await drop(input, 'notes.txt', 'notes for the agent\n');
    await page.locator('.followup-box .file-chip', { hasText: 'notes.txt' }).waitFor();
    await settled(page, '.followup-box');
    await page.locator('.followup-send').click();
    await page.waitForFunction((count) => window.replyTest && document.querySelectorAll('.msg.user').length >= count, 3);
    const fromBox = signals.at(-1);
    assert.notEqual(fromBox, fromCard);
    assert.deepEqual({ ...fromCard, text: '' }, { ...fromBox, text: '' }, 'the same signal, images and files');

    // Attachments alone are a reply too: the quote, then nothing.
    await card.locator('[data-todo-id="card"]').hover();
    await card.locator('[data-status-reply="card"]').click();
    const workBox = card.locator('[data-todo-id="card"] .status-reply-box');
    await paste(workBox.locator('textarea'));
    await workBox.locator('.img-chip:not([data-upload])').waitFor();
    await workBox.locator('.status-reply-send').click();
    await card.locator('[data-todo-id="card"] .status-reply-sent').waitFor();
    assert.equal(signals.at(-1).text, '> Re: Status · work · card — Attachments in Status replies');
    assert.equal(signals.at(-1).images.length, 1);
    // Nothing written and nothing attached: Send does nothing.
    const sentCount = signals.length;
    await card.locator('[data-todo-id="card"]').hover();
    await card.locator('[data-status-reply="card"]').click();
    await workBox.locator('.status-reply-send').click();
    assert.equal(signals.length, sentCount);
    await workBox.locator('.status-reply-close').click();

    // A send while a picture still uploads waits for it, then carries it.
    await card.locator('[data-todo-id="q-logo"]').hover();
    await card.locator('[data-status-reply="q-logo"]').click();
    await field.fill('And this.');
    release = hold();
    await paste(field, 'late.png', '#3a3');
    await box.locator('.img-chip[data-upload]').waitFor();
    await field.press('Control+Enter');
    assert.equal(await box.getAttribute('aria-busy'), 'true');
    assert.equal(signals.length, sentCount, 'not sent before its upload');
    release();
    await card.locator('[data-todo-id="q-logo"] .status-reply-sent').waitFor();
    assert.equal(signals.at(-1).images.length, 1, 'the late picture went with it');

    // In the Status tab: the same box, the same attachments.
    await card.locator('[data-todo-open="q-logo"]').click();
    const pane = page.locator('#status-tab');
    const foot = pane.locator('[data-todo-id="q-logo"] .todo-detail-foot');
    await foot.locator('[data-status-reply="q-logo"]').click();
    const tabBox = pane.locator('[data-todo-id="q-logo"] > .status-reply-box');
    await tabBox.waitFor();
    assert.ok(await activeIs('#status-tab .status-reply-input'));
    await tabBox.locator('textarea').fill('Or this one, with the notes.');
    await paste(tabBox.locator('textarea'));
    await drop(tabBox, 'notes.txt', 'notes for the agent\n');
    await tabBox.locator('.file-chip', { hasText: 'notes.txt' }).waitFor();
    await settled(page, '#status-tab');
    await shot('after-2-desktop-tab.png', pane);
    await tabBox.locator('.status-reply-send').click();
    await pane.locator('[data-todo-id="q-logo"] .status-reply-sent').waitFor();
    assert.equal(signals.at(-1).images.length, 1);
    assert.deepEqual(signals.at(-1).files.map((ref) => ref.name), ['notes.txt']);
    await page.close();

    // On a phone: the Status tab's box, its paperclip a full touch target on the same line; the picker attaches.
    const phone = await browser.newContext({ viewport: { width: 360, height: 760 }, hasTouch: true, isMobile: true });
    const mobile = await phone.newPage();
    await serve(mobile);
    await mobile.locator('#status-peek').tap();
    const sheet = mobile.locator('#status-tab');
    await sheet.waitFor();
    const shipped = sheet.locator('[data-todo-id="shipped"]');
    await shipped.locator('.todo-ov-title').tap();
    await shipped.locator('.todo-detail-foot [data-status-reply="shipped"]').tap();
    const phoneBox = shipped.locator('> .status-reply-box');
    await phoneBox.waitFor();
    const phoneClip = await phoneBox.locator('.status-reply-attach').boundingBox();
    assert.equal(Math.round(phoneClip.width), 36, 'a touch target as big as Send');
    const phoneRow = await Promise.all(['textarea', '.status-reply-attach', '.status-reply-send', '.status-reply-close'].map((s) => phoneBox.locator(s).boundingBox()));
    assert.ok(oneRow(phoneRow), 'one line on a phone too');
    assert.ok(phoneRow[3].x + phoneRow[3].width <= 360, 'inside the screen');
    await phoneBox.locator('textarea').fill('Ship it with these.');
    await phoneBox.locator('input[type=file]').setInputFiles([
      { name: 'photo.png', mimeType: 'image/png', buffer: PIXEL },
      { name: 'log.txt', mimeType: 'text/plain', buffer: Buffer.from('all green\n') },
    ]);
    await phoneBox.locator('.file-chip', { hasText: 'log.txt' }).waitFor();
    await phoneBox.locator('.img-chip:not([data-upload]) img').waitFor();
    await shipped.scrollIntoViewIfNeeded();
    await shot('after-3-phone-tab.png', mobile);
    await phoneBox.locator('.status-reply-send').tap();
    await shipped.locator('.status-reply-sent').waitFor();
    assert.equal(signals.at(-1).text, '> Re: Status · work · shipped — Paste into a reply\n> Pictures and files, like the message box.\n\nShip it with these.');
    assert.equal(signals.at(-1).images.length, 1);
    assert.deepEqual(signals.at(-1).files.map((ref) => ref.name), ['log.txt']);
    await phone.close();

    assert.deepEqual(errors, []);
    console.log('task Status reply attachments browser test: ok');
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exit(1); });
