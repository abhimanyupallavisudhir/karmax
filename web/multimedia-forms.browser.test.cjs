// Multimedia agent forms (task #1693, wiki features/form-media § Media and
// § Answers): pictures as options, picked with a click or a digit; a photo and
// a recording as answers, uploaded at once and sent with the answer as files
// at their stable path, the recording's words read through dictation; a draft
// approved or edited; a spot marked; hold to talk (Space) answering by voice;
// and the phone layout. Chromium's fake microphone records; dictation is
// tavya's own (/api/speech/transcriptions), answered here.
// Run: node web/multimedia-forms.browser.test.cjs   (MMF_SCREENSHOTS=<dir> also saves screenshots)
const assert = require('node:assert/strict');
const zlib = require('node:zlib');
const shots = process.env.MMF_SCREENSHOTS;
if (shots) require('node:fs').mkdirSync(shots, { recursive: true });
const { fakeConsole, launch } = require('../tests/helpers/fake-console.cjs');

// A plain PNG of one colour, w×h: a real picture for the cards and the spot.
function png(w, h, [r, g, b]) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const body = Buffer.concat([Buffer.from(type), data]); const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body)); return Buffer.concat([len, body, sum]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(w * 3).map((_, i) => [r, g, b][i % 3])]);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(Array.from({ length: h }, () => row)))), chunk('IEND', Buffer.alloc(0))]);
}
const MEDIA = { 'cards/splits.png': png(360, 480, [250, 220, 200]), 'cards/sunrise.png': png(360, 480, [120, 60, 30]), 'shots/checkout.png': png(400, 300, [240, 240, 245]) };

const T0 = Date.now() - 3600_000;
const fence = (spec) => `\`\`\`form\n${JSON.stringify(spec)}\n\`\`\``;
const CARDS = { label: 'Which card should runners share after a 5K?', options: [{ label: 'Splits', media: 'cards/splits.png' }, { label: 'Sunrise', media: 'cards/sunrise.png', recommended: true }] };
const CLAIM = { title: 'Damaged parcel', fields: [{ name: 'photo', label: 'Photo of the box', type: 'photo' }, { name: 'note', label: 'What happened?', type: 'voice' }], submit: 'Send to the claim' };
const DRAFT = { fields: [{ name: 'reply', label: 'Reply to Leo', type: 'draft', default: 'Hi Leo,\n\nI refunded the duplicate **$24**.' }], submit: 'Send edited' };
const SPOT = { title: 'Checkout', fields: [{ name: 'tax', label: 'Click where the tax is wrong', type: 'spot', media: 'shots/checkout.png' }, { name: 'note', label: 'Anything else?', optional: true }] };

(async () => {
  const browser = await launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--unsafely-treat-insecure-origin-as-secure=http://console.test'] });
  let failures = 0;
  const step = async (name, run) => {
    try { await run(); console.log(`ok - ${name}`); } catch (error) { failures++; console.log(`not ok - ${name}\n  ${error.stack || error}`); }
  };
  const project = { id: 'p', organizationId: 'o', name: 'Stride', config: {} };
  const task = { id: 't', projectId: 'p', num: 7, title: '5K share cards', workflow: 'software-dev', params: {}, tags: [], lastView: { stage: 'do', status: 'waiting' } };
  const open = async (form, { width = 1280, prose = 'I’d use the sunrise. You can read the finish time at a glance.', urgency = 'high' } = {}) => {
    const messages = [{ id: 'm0', role: 'user', text: 'Make the share cards', ts: T0, author: 'user:u' },
      { id: 'ask-3', role: 'agent', text: `${prose}\n\n${fence(form)}`, ts: T0 + 1000, asks: true }];
    const item = { id: 'form:ask-3:0', kind: 'question', owner: 'you', section: 'you', title: form.title || form.label, done: false, createdBy: 'system:asks',
      createdAt: T0, updatedAt: T0, form: JSON.stringify(form), messageId: 'ask-3', mayDecide: true, open: true, wait: true };
    const view = { taskId: 't', projectId: 'p', stage: 'do', status: 'waiting', workflow: 'software-dev', messages, todos: { items: [item], reviewsForYou: [] },
      waitingFor: { kind: 'human', urgency }, actions: [{ name: 'followUp', label: 'Send', enabled: true }] };
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width, height: width < 600 ? 844 : 900 }, ...(width < 600 ? { isMobile: true, hasTouch: true } : {}) });
    await context.grantPermissions(['microphone'], { origin: 'http://console.test' });
    // tavya's own transcription is the recognizer here (the browser's needs Google's servers).
    await context.addInitScript(() => { delete window.webkitSpeechRecognition; delete window.SpeechRecognition; });
    const sent = [], uploads = [], media = [];
    let uploaded = 0;
    await fakeConsole(context, { project, tasks: [task], async api(p, request) {
      if (p === '/api/meta') return { siteName: 'Fixture', hostLocal: true, consoleRevision: 'one', agent: { provider: 'mock' }, worldProviders: [], serverDictation: true,
        messageForms: require('../tests/helpers/fake-console.cjs').messageFormPolicy() };
      if (p === '/api/speech/transcriptions') return request.method() === 'GET' ? { ready: true } : { text: 'The box was crushed' };
      if (p === '/api/files' && request.method() === 'POST') {
        const headers = request.headers();
        const name = decodeURIComponent(headers['x-file-name']);
        uploads.push({ name, accept: headers['x-file-accept'], type: headers['content-type'], bytes: request.postDataBuffer()?.length || 0 });
        const ext = headers['x-file-accept'] === 'audio' ? 'webm' : 'png';
        return { id: String(++uploaded).padStart(64, 'a'), name: `${name.replace(/\.[^.]+$/, '')}.${ext}`, mediaType: ext === 'webm' ? 'audio/webm' : 'image/png', bytes: 1234 };
      }
      const asked = /^\/api\/tasks\/t\/status\/([^/]+)\/attachment$/.exec(p);
      if (asked) {
        const { target } = request.postDataJSON();
        media.push(target);
        return { kind: 'open', url: `http://console.test/media/${target}`, external: false, name: target.split('/').pop(), mediaType: 'image/png' };
      }
      if (request.method() !== 'GET') {
        const body = request.postDataJSON();
        sent.push({ path: p, body });
        const message = { id: `u${sent.length}`, role: 'user', author: 'user:u', text: body.text, ts: Date.now(), ...(body.files ? { files: body.files } : {}) };
        messages.push(message);
        return { message, role: 'do' };
      }
      if (p === '/api/tasks/t') return view;
      if (p === '/api/tasks/t/todos' || p === '/api/tasks/t/status') return view.todos;
      if (p.endsWith('/events')) return [];
      return undefined;
    } });
    await context.route('http://console.test/media/**', (route) => {
      const ref = new URL(route.request().url()).pathname.slice('/media/'.length);
      return MEDIA[ref] ? route.fulfill({ contentType: 'image/png', body: MEDIA[ref] }) : route.fulfill({ status: 404, body: 'gone' });
    });
    context.setDefaultTimeout(8000);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto('http://console.test/org/stride/tasks/7');
    await page.locator('#ck-thread form.ask-form.live').waitFor();
    const answers = () => sent.filter((s) => /\/(signal|messages)$/.test(s.path)).map((s) => s.body);
    return { context, page, errors, sent, uploads, media, answers };
  };

  await step('picture options: the question is the media, picked by a click or a digit', async () => {
    const { context, page, errors, media, answers } = await open(CARDS);
    const card = page.locator('#ck-thread .msg.ask-msg');
    // Chips (urgency, project, kind), the question as the heading, then the agent's line, then the pictures.
    assert.deepEqual((await card.locator('.ask-chip').allInnerTexts()).map((t) => t.trim()), ['Urgent', 'Stride', 'Question']);
    assert.equal((await card.locator('.ask-q').innerText()).trim(), CARDS.label);
    await card.locator('.ask-card img').nth(1).waitFor();
    assert.deepEqual([...new Set(media)].sort(), ['cards/splits.png', 'cards/sunrise.png'], 'each picture read through its ask, by the path the agent named');
    assert.match(await card.locator('.ask-card').nth(1).innerText(), /Sunrise[\s\S]*Recommended/);
    // Side by side on a desktop.
    const [a, b] = await card.locator('.ask-card').evaluateAll((els) => els.map((el) => el.getBoundingClientRect().top));
    assert.equal(Math.round(a), Math.round(b), 'cards side by side');
    if (shots) await page.screenshot({ path: `${shots}/desktop-image-options.png` });
    // A digit picks: 2 is Sunrise, sent at once as the answer to its ask.
    await page.locator('body').click({ position: { x: 5, y: 5 } }).catch(() => {});
    await page.keyboard.press('2');
    await page.waitForFunction(() => document.querySelectorAll('#ck-thread .msg.user').length > 1);
    assert.equal(answers().at(-1).text, '> Re: Question · form:ask-3:0\n\nSunrise');
    assert.deepEqual(errors, []);
    await context.close();
  });

  await step('picture options on a phone: swiped, the hold-to-talk bar at the bottom', async () => {
    const { context, page, errors } = await open(CARDS, { width: 390 });
    const card = page.locator('#ck-thread .msg.ask-msg');
    await card.locator('.ask-card img').first().waitFor();
    const lane = await card.locator('.ask-cards').evaluate((el) => ({ scroll: getComputedStyle(el).overflowX, wide: el.scrollWidth > el.clientWidth }));
    assert.equal(lane.scroll, 'auto');
    assert.ok(lane.wide, 'the cards scroll sideways');
    const hold = await card.locator('.ask-talk-hold').boundingBox();
    assert.ok(hold.width > 300, 'the hold button spans the phone');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, 'nothing wider than the phone');
    if (shots) await page.screenshot({ path: `${shots}/phone-image-options.png` });
    // A tap on a card picks it.
    await card.locator('.ask-pick').first().click();
    await page.waitForFunction(() => document.querySelectorAll('#ck-thread .msg.user').length > 1);
    assert.deepEqual(errors, []);
    await context.close();
  });

  await step('hold Space to talk: what is said, and the recording, answer the question', async () => {
    const { context, page, errors, uploads, answers } = await open(CARDS);
    await page.locator('#ck-thread .ask-talk').waitFor();
    await page.locator('body').click({ position: { x: 5, y: 5 } }).catch(() => {});
    await page.keyboard.down(' ');
    await page.waitForFunction(() => document.querySelector('#ck-thread .ask-talk')?.dataset.state === 'recording');
    await page.waitForTimeout(3000);
    if (shots) await page.screenshot({ path: `${shots}/desktop-holding-to-talk.png` });
    await page.keyboard.up(' ');
    await page.waitForFunction(() => document.querySelectorAll('#ck-thread .msg.user').length > 1, null, { timeout: 15000 });
    const answer = answers().at(-1);
    assert.equal(uploads.at(-1).accept, 'audio');
    // What was said is marked for the agent (features/push-and-voice § Marked for agents), after the head.
    assert.match(answer.text, /^> Re: Question · form:ask-3:0\n\n\[narrated:\] /);
    assert.match(answer.text, /The box was crushed/, 'the transcript is the answer');
    assert.equal(answer.files.length, 1);
    assert.equal(answer.files[0].answer, 'ask-3-0', 'the recording goes to the ask’s folder');
    assert.deepEqual(errors, []);
    await context.close();
  });

  await step('Esc cancels a talk: nothing is sent', async () => {
    const { context, page, answers } = await open(CARDS);
    await page.locator('#ck-thread .ask-talk-hold').click();
    await page.waitForFunction(() => document.querySelector('#ck-thread .ask-talk')?.dataset.state === 'recording');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.querySelector('#ck-thread .ask-talk')?.dataset.state === 'idle');
    await page.waitForTimeout(300);
    assert.equal(answers().length, 0);
    await context.close();
  });

  await step('a photo and a voice note: uploaded, typed by the server, sent with paths and the transcript', async () => {
    const { context, page, errors, uploads, answers } = await open(CLAIM, { prose: 'The courier needs proof for the claim on order #4417.', urgency: 'normal' });
    const form = page.locator('#ck-thread form.ask-form.live');
    // Its own fields take the photo and the recording: no Hold to talk beside them.
    assert.equal(await page.locator('#ck-thread .ask-talk').count(), 0);
    // Sending without them says what is missing.
    await form.locator('.ask-submit').click();
    await form.locator('.ask-error').waitFor();
    assert.match(await form.locator('.ask-error').innerText(), /Add a photo/);
    await form.locator('input.ask-file').setInputFiles({ name: 'IMG_4417.JPG', mimeType: 'image/jpeg', buffer: MEDIA['shots/checkout.png'] });
    await form.locator('.ask-file-chip:not([data-state])').waitFor();
    assert.equal(uploads[0].accept, 'image', 'a photo field takes only pictures, which the server checks by their bytes');
    assert.equal(uploads[0].name, 'photo.JPG', 'named after its field');
    await form.locator('[data-voice="record"]').click();
    await page.waitForFunction(() => document.querySelector('.ask-voice')?.dataset.state === 'recording');
    await page.waitForTimeout(3000);
    await form.locator('[data-voice="stop"]').click();
    await page.waitForFunction(() => document.querySelector('.ask-voice')?.dataset.state === 'recorded');
    await page.waitForFunction(() => document.querySelector('.ask-transcript')?.value.includes('crushed'), null, { timeout: 15000 });
    if (shots) await page.screenshot({ path: `${shots}/desktop-photo-voice.png` });
    // ⌘/Ctrl+Enter sends from inside the form.
    await form.locator('.ask-transcript').focus();
    await page.keyboard.press('Control+Enter');
    await page.waitForFunction(() => document.querySelectorAll('#ck-thread .msg.user').length > 1, null, { timeout: 15000 });
    const answer = answers().at(-1);
    assert.equal(uploads.at(-1).accept, 'audio');
    assert.match(answer.text, /- Photo of the box: \.karmax-injection\/answers\/ask-3-0\/photo\.png/);
    // The transcript, as dictation wrote it, is marked as said; the photo is not.
    assert.match(answer.text, /- What happened\?: \[narrated:\] “The box was crushed” \(\.karmax-injection\/answers\/ask-3-0\/note\.webm, 0:0\d\)/);
    assert.match(answer.text, /- Photo of the box: \.karmax-injection/);
    assert.deepEqual(answer.files.map((file) => [file.name, file.answer]), [['photo.png', 'ask-3-0'], ['note.webm', 'ask-3-0']]);
    assert.deepEqual(errors, []);
    await context.close();
  });

  await step('a draft: Looks good approves it; Edit sends the text as edited', async () => {
    {
      const { context, page, answers } = await open(DRAFT, { prose: 'Here is my reply to Leo.', urgency: 'normal' });
      const form = page.locator('#ck-thread form.ask-form.live');
      assert.match(await form.locator('.ask-draft-paper').innerText(), /refunded the duplicate \$24/);
      await form.locator('.ask-approve').click();
      await page.waitForFunction(() => document.querySelectorAll('#ck-thread .msg.user').length > 1);
      assert.equal(answers().at(-1).text, '> Re: Question · form:ask-3:0\n\n- Reply to Leo: approved as drafted');
      await context.close();
    }
    const { context, page, answers } = await open(DRAFT, { prose: 'Here is my reply to Leo.', urgency: 'normal' });
    const form = page.locator('#ck-thread form.ask-form.live');
    await form.locator('[data-draft="edit"]').first().click();
    await form.locator('.ask-draft-text').fill('Hi Leo,\n\nRefunded: $24.');
    if (shots) await page.screenshot({ path: `${shots}/desktop-draft-editing.png` });
    await form.locator('.ask-send-edit').click();
    await page.waitForFunction(() => document.querySelectorAll('#ck-thread .msg.user').length > 1);
    assert.equal(answers().at(-1).text, '> Re: Question · form:ask-3:0\n\n- Reply to Leo: edited\n\n  Hi Leo,\n  \n  Refunded: $24.');
    await context.close();
  });

  await step('a spot: a click marks it, a click on the mark takes it back', async () => {
    const { context, page, answers } = await open(SPOT, { prose: 'Two weeks into the new pricing.', urgency: 'normal' });
    const spot = page.locator('#ck-thread .ask-spot');
    await spot.locator('img').waitFor();
    const box = await spot.locator('img').boundingBox();
    await page.mouse.click(box.x + box.width * 0.25, box.y + box.height * 0.5);
    await spot.locator('.ask-pin').waitFor();
    await spot.locator('.ask-pin').click();
    assert.equal(await spot.locator('.ask-pin').count(), 0);
    await page.mouse.click(box.x + box.width * 0.75, box.y + box.height * 0.2);
    await page.locator('#ck-thread form.ask-form.live .ask-submit').click();
    await page.waitForFunction(() => document.querySelectorAll('#ck-thread .msg.user').length > 1);
    assert.match(answers().at(-1).text, /- Click where the tax is wrong: \(75%, 20%\) from the top left of shots\/checkout\.png/);
    await context.close();
  });

  await browser.close();
  if (failures) { console.log(`${failures} failed`); process.exit(1); }
})().catch((error) => { console.error(error); process.exit(1); });
