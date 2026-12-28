// Voice input and Web Push in the console (wiki features/push-and-voice),
// against a real hosted gateway: a mic in the new-task prompt and the task's
// message box only where the browser recognises speech; dictation fills the
// field (interim words first) and stays editable; ⌘/Ctrl+⇧S toggles it. Push:
// the person's Notify column beside Email (#1673: one setting for every OS
// notification), and "Notify this device", which asks for the
// browser's permission only when switched on and registers the device with the
// server — the browser's speech and push services are stand-ins here.
// Screens: KARMAX_SHOTS=<dir> npx vitest run tests/push-and-voice.browser.test.ts
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright';
import { PushDeliveryAdapter, vaultVapidKeys } from '../src/collaboration/push-delivery.js';
import { BrowserDeliveryAdapter, DeliveryDispatcher } from '../src/collaboration/delivery.js';
import { consoleRequest, hostedGateway, launchChromium, openConsole, signIn, type HostedGateway } from './helpers/browser.js';

let browser: Browser, g: HostedGateway;
/** Past the few seconds offline after which dictation says it needs a connection. */
const DICTATION_NOTICE_WAIT = 5_500;
const PASSWORD = 'correct horse battery staple 42';
const SHOTS = process.env.KARMAX_SHOTS;
const shot = async (page: Page, name: string, clip?: string) => {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  const target = path.join(SHOTS, `${name}.png`);
  if (clip) await page.locator(clip).first().screenshot({ path: target }); else await page.screenshot({ path: target });
};

/** The browser's speech recognition and push service, driven by the test. */
function fakeBrowser({ speech, push }: { speech: boolean; push: boolean }) {
  // Runs in the page (addInitScript): the page's globals, untyped here.
  const w = globalThis as any;
  if (speech) {
    w.__speech = [];
    w.SpeechRecognition = w.webkitSpeechRecognition = class {
      started = false; onresult: any; onend: any; onerror: any; lang = ''; interimResults = false; continuous = true;
      constructor() { w.__speech.push(this); }
      start() { this.started = true; }
      stop() { if (!this.started) return; this.started = false; this.onend?.(); }
      /** The browser's own end of a recognizer, at a pause in speech. */
      end(error?: string) { if (!this.started) return; if (error) this.onerror?.({ error }); this.started = false; this.onend?.(); }
      hear(parts: Array<[string, boolean]>) {
        const results = parts.map(([transcript, isFinal]) => Object.assign([{ transcript }], { isFinal }));
        this.onresult?.({ results });
      }
    };
  } else {
    Object.defineProperty(w, 'SpeechRecognition', { value: undefined, configurable: true });
    Object.defineProperty(w, 'webkitSpeechRecognition', { value: undefined, configurable: true });
  }
  if (!push) { Object.defineProperty(w, 'PushManager', { value: undefined, configurable: true }); return; }
  let permission = 'default';
  const state = w.__push = { asked: 0, subscription: null as any };
  Object.defineProperty(w.Notification, 'permission', { get: () => permission, configurable: true });
  w.Notification.requestPermission = async () => { state.asked++; permission = 'granted'; return 'granted'; };
  // The RFC 8291 example's browser keys: a real P-256 point the server accepts.
  const keys = { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' };
  const registration = { pushManager: {
    getSubscription: async () => state.subscription,
    subscribe: async (options: any) => {
      state.subscription = { endpoint: 'https://fcm.googleapis.com/fcm/send/this-laptop', options,
        toJSON: () => ({ endpoint: 'https://fcm.googleapis.com/fcm/send/this-laptop', expirationTime: null, keys }),
        unsubscribe: async () => { state.subscription = null; return true; } };
      return state.subscription;
    },
  } };
  Object.defineProperty(w.navigator, 'serviceWorker', { configurable: true, value: {
    getRegistration: async () => registration, register: async () => registration, ready: Promise.resolve(registration),
    addEventListener() {},
  } });
  w.PushManager = function PushManager() {};
}

let stopped = false, pumping: Promise<void> | undefined;
beforeAll(async () => {
  browser = await launchChromium();
  g = await hostedGateway(({ store, broker }) => {
    // The push services, faked: Google takes every message; Apple refuses ours (a bad VAPID JWT).
    const fetcher = (async (url: string) => new Response(null, { status: url.includes('apple') ? 403 : 201 })) as unknown as typeof fetch;
    const push = new PushDeliveryAdapter({ store, keys: vaultVapidKeys(broker), fetcher, publicUrl: 'https://tavya.example', siteName: async () => 'tavya' });
    // The outbox's dispatcher, as production runs it: a level's Test is a real ask that goes through it (#1596).
    const dispatcher = new DeliveryDispatcher(store, { browser: new BrowserDeliveryAdapter(), push });
    pumping = (async () => { while (!stopped) { await dispatcher.drain().catch(() => undefined); await new Promise((resolve) => setTimeout(resolve, 100)); } })();
    return { pushKeys: vaultVapidKeys(broker), deliveryChannels: ['browser', 'push'], pushTest: (userId: string, urgency: 'low' | 'normal' | 'high' | 'critical') => push.test(userId, urgency) };
  });
}, 60_000);
afterAll(async () => { stopped = true; await pumping; await g?.close(); await browser?.close(); });

it('dictates into the new-task prompt and the message box, editable, and hides the mic where speech is unsupported', async () => {
  const { user, organization } = await g.owner({ name: 'Ada', email: 'ada@example.test', password: PASSWORD, organization: 'Acme' });
  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.81', viewport: { width: 1280, height: 860 } });
  await context.addInitScript(fakeBrowser, { speech: true, push: false });
  try {
    await signIn(context, g.url, 'ada@example.test', PASSWORD);
    const project = await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Website' });
    const prompt = page.locator('#tf-body textarea[data-field="prompt"]');
    const mic = page.locator('#tf-body [data-mic="prompt"]');
    const recognizer = (index = -1) => `window.__speech.at(${index})`;

    await step('the prompt has a mic, an icon with its tooltip', async () => {
      await page.goto(`${g.url}/acme/website`);
      await page.locator('#expand-task').click();
      await mic.waitFor();
      expect(await mic.getAttribute('aria-label')).toBe('Dictate');
      expect(await mic.getAttribute('title')).toMatch(/^Dictate \((Ctrl\+⇧S|⌘⇧S)\)$/);
      expect((await mic.innerText()).trim()).toBe('');
    });

    await step('speech fills the field where the caret is, interim words first', async () => {
      await prompt.click();
      await page.keyboard.type('Fix');
      await mic.click();
      expect(await mic.getAttribute('aria-pressed')).toBe('true');
      expect(await prompt.getAttribute('placeholder')).toBe('Listening… say “stop listening” to end');
      await page.evaluate(`${recognizer()}.hear([['the log', false]])`);
      expect(await prompt.inputValue()).toBe('Fix the log');
      await shot(page, 'mic-new-task-listening', '#tf-body .prompt-field');
      await page.evaluate(`${recognizer()}.hear([['the login page', true]])`);
      expect(await prompt.inputValue()).toBe('Fix the login page');
    });

    await step('a pause does not end it: the next words follow what was heard, until the mic is tapped', async () => {
      const recognizers = await page.evaluate('window.__speech.length') as number;
      await page.evaluate(`${recognizer()}.end('no-speech')`);
      expect(await mic.getAttribute('aria-pressed')).toBe('true');
      expect(await prompt.getAttribute('placeholder')).toBe('Listening… say “stop listening” to end');
      expect(await page.evaluate('window.__speech.length')).toBe(recognizers + 1);
      expect(await page.evaluate(`${recognizer()}.started`)).toBe(true);
      // A desktop browser keeps one recognizer listening across sentences; its results join.
      expect(await page.evaluate(`${recognizer()}.continuous`)).toBe(true);
      await page.evaluate(`${recognizer()}.hear([['and its', true], [' footer', false]])`);
      expect(await prompt.inputValue()).toBe('Fix the login page and its footer');
      await mic.click();
      expect(await mic.getAttribute('aria-pressed')).toBe('false');
      expect(await page.evaluate(`${recognizer()}.started`)).toBe(false);
      expect(await prompt.getAttribute('placeholder')).not.toMatch(/^Listening/);
      expect(await prompt.inputValue()).toBe('Fix the login page and its footer');
    });

    await step('what was heard is editable and saved like typing', async () => {
      await prompt.press('End');
      await page.keyboard.type(' today');
      const draft = async () => (await g.store.listTasks(project.id)).find((task) => task.params?.draft && !task.params?.coordinator); // not the project's CEO
      await expect.poll(async () => (await draft())?.params?.prompt, { timeout: 10_000 }).toBe('Fix the login page and its footer today');
    });

    await step('⌘/Ctrl+⇧S starts and stops dictation from the field', async () => {
      await prompt.focus();
      await page.keyboard.press('Control+Shift+S');
      expect(await mic.getAttribute('aria-pressed')).toBe('true');
      expect(await page.evaluate(`${recognizer()}.started`)).toBe(true);
      await page.keyboard.press('Control+Shift+S');
      expect(await mic.getAttribute('aria-pressed')).toBe('false');
      expect(await page.evaluate(`${recognizer()}.started`)).toBe(false);
    });

    await step('typing takes over from the mic', async () => {
      await mic.click();
      await page.evaluate(`${recognizer()}.hear([['and', false]])`);
      await page.keyboard.type('!');
      expect(await mic.getAttribute('aria-pressed')).toBe('false');
      expect(await prompt.inputValue()).toBe('Fix the login page and its footer today and!');
    });

    await step('a microphone the browser cannot use ends it, saying why', async () => {
      await mic.click();
      await page.evaluate(`${recognizer()}.end('not-allowed')`);
      await page.locator('.toast', { hasText: 'Allow the microphone for this site to dictate.' }).waitFor();
      expect(await mic.getAttribute('aria-pressed')).toBe('false');
    });

    await step('saying “stop listening” ends it, and is never typed; the same words mid-sentence are text', async () => {
      await prompt.fill('');
      await mic.click();
      expect(await mic.getAttribute('title')).toMatch(/^Stop dictating \((Ctrl\+⇧S|⌘⇧S)\) · or say “stop listening”$/);
      await page.evaluate(`${recognizer()}.hear([['Ship it today stop listening', false]])`);
      expect(await prompt.inputValue()).toBe('Ship it today');
      await page.evaluate(`${recognizer()}.hear([['Ship it today stop listening to the radio', false]])`);
      expect(await prompt.inputValue()).toBe('Ship it today stop listening to the radio');
      await page.waitForTimeout(1_000);
      expect(await mic.getAttribute('aria-pressed')).toBe('true');
      await page.evaluate(`${recognizer()}.hear([['Ship it today stop listening to the radio.', true], [' Stop listening.', true]])`);
      expect(await mic.getAttribute('aria-pressed')).toBe('false');
      expect(await page.evaluate(`${recognizer()}.started`)).toBe(false);
      expect(await prompt.inputValue()).toBe('Ship it today stop listening to the radio.');
    });

    await step('a stop said without a final result takes effect once the speaker pauses on it', async () => {
      await prompt.press('End');
      await mic.click();
      await page.evaluate(`${recognizer()}.hear([['Then merge, stop listening', false]])`);
      expect(await prompt.inputValue()).toBe('Ship it today stop listening to the radio. Then merge');
      await expect.poll(() => mic.getAttribute('aria-pressed'), { timeout: 3_000 }).toBe('false');
      expect(await prompt.inputValue()).toBe('Ship it today stop listening to the radio. Then merge');
    });

    await step('Chrome on Android, which repeats words in a continuous recognizer, gets one per sentence', async () => {
      // Chrome on Android says so in its user agent and its client hints alike.
      await page.evaluate(`Object.defineProperty(navigator, 'userAgent', { configurable: true, get: () => 'Mozilla/5.0 (Linux; Android 15; Pixel 9) Chrome/140.0 Mobile Safari/537.36' });
        Object.defineProperty(navigator, 'userAgentData', { configurable: true, get: () => ({ platform: 'Android', mobile: true, brands: [] }) })`);
      await prompt.fill('');
      await mic.click();
      expect(await page.evaluate(`${recognizer()}.continuous`)).toBe(false);
      await page.evaluate(`${recognizer()}.hear([['Ship it', true]]); ${recognizer()}.end()`);
      await page.evaluate(`${recognizer()}.hear([['on Friday', false]])`);
      expect(await prompt.inputValue()).toBe('Ship it on Friday');
      await mic.click();
      expect(await mic.getAttribute('aria-pressed')).toBe('false');
      await shot(page, 'mic-new-task', '#tf-body .prompt-field');
      await page.locator('#tf-close').click();
    });

    const task = await g.store.createTask({ projectId: project.id, title: 'Ship the login page', workflow: 'software-dev', workflowVersion: '1.30.0',
      params: { prompt: 'Ship the login page' }, createdBy: { kind: 'user', userId: user.id } });
    await g.store.saveView(task.id, { taskId: task.id, title: task.title, workflow: 'software-dev', stage: 'do', status: 'waiting',
      waitingFor: { kind: 'human' }, actions: [{ name: 'followUp', label: 'Send', enabled: true }], state: {}, updatedAt: 2,
      messages: [{ id: 'm0', role: 'user', text: 'Ship the login page', ts: 1 }, { id: 'a1', role: 'agent', text: 'Which provider should sign people in?', ts: 2 }],
      participants: [{ key: 'do', label: 'Agent', role: 'do', state: 'idle', messages: 1 }] } as any);

    await step('the task\'s message box has one too', async () => {
      await page.goto(`${g.url}/acme/website/tasks/${task.num}`);
      const box = page.locator('.followup-box[data-role="do"]');
      const boxMic = box.locator('[data-mic]');
      await boxMic.waitFor();
      await boxMic.click();
      await page.evaluate(`${recognizer()}.hear([['GitHub, and keep email as a fallback', false]])`);
      expect(await box.locator('.followup-input').inputValue()).toBe('GitHub, and keep email as a fallback');
      await shot(page, 'mic-message-box-listening', '.ck-compose');
      await page.evaluate(`${recognizer()}.end()`);
      expect(await boxMic.getAttribute('aria-pressed')).toBe('true');
      // Sending takes what the box shows and ends dictation: nothing more is written into the emptied box.
      const listening = await page.evaluate('window.__speech.length') as number;
      await box.locator('.followup-send').click();
      await expect.poll(() => boxMic.getAttribute('aria-pressed')).toBe('false');
      expect(await page.evaluate(`${recognizer()}.started`)).toBe(false);
      await page.evaluate(`${recognizer()}.hear([['late words', false]])`);
      expect(await box.locator('.followup-input').inputValue()).not.toContain('late words');
      expect(await page.evaluate('window.__speech.length')).toBe(listening);
    });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }

  const plain = await openConsole(browser, { ip: '192.0.2.82', viewport: { width: 1280, height: 860 } });
  await plain.context.addInitScript(fakeBrowser, { speech: false, push: false });
  try {
    await signIn(plain.context, g.url, 'ada@example.test', PASSWORD);
    await plain.step('no mic where the browser cannot recognise speech', async () => {
      await plain.page.goto(`${g.url}/acme/website`);
      await plain.page.locator('#expand-task').click();
      await plain.page.locator('#tf-body textarea[data-field="prompt"]').waitFor();
      expect(await plain.page.locator('[data-mic]').count()).toBe(0);
      const task = (await g.store.listTasks((await g.store.listProjects()).find((p) => p.name === 'Website')!.id))
        .find((entry) => entry.title === 'Ship the login page')!;
      await plain.page.goto(`${g.url}/acme/website/tasks/${task.num}`);
      await plain.page.locator('.followup-box[data-role="do"] .followup-input').waitFor();
      expect(await plain.page.locator('[data-mic]').count()).toBe(0);
    });
    expect(plain.errors).toEqual([]);
  } finally {
    await plain.context.close();
  }
}, 120_000);

// The owner dictates most messages, and transcription hears sound-alikes
// ("impregnation" for "implementation"). What is sent from a box tavya's
// dictation wrote into reaches agents headed [narrated:] (wiki
// features/push-and-voice § Marked for agents); what is typed is not; Profile →
// Mark dictation (on by default, on every device) turns it off. People
// see a small mic on the message, not the mark.
it('marks what was dictated [narrated:] for agents, not what was typed, unless the person turns it off', async () => {
  const { user, organization } = await g.owner({ name: 'Bo', email: 'bo@example.test', password: PASSWORD, organization: 'Narrators' });
  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.85', viewport: { width: 1280, height: 860 } });
  await context.addInitScript(fakeBrowser, { speech: true, push: false });
  try {
    await signIn(context, g.url, 'bo@example.test', PASSWORD);
    const project = await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Site' });
    const task = await g.store.createTask({ projectId: project.id, title: 'Ship the login page', workflow: 'software-dev', workflowVersion: '1.30.0',
      params: { prompt: 'Ship the login page' }, createdBy: { kind: 'user', userId: user.id } });
    await g.store.saveView(task.id, { taskId: task.id, title: task.title, workflow: 'software-dev', stage: 'do', status: 'waiting',
      waitingFor: { kind: 'human' }, actions: [{ name: 'followUp', label: 'Send', enabled: true }], state: {}, updatedAt: 2,
      messages: [{ id: 'm0', role: 'user', text: '[narrated:] Ship the log in page', ts: 1 }, { id: 'a1', role: 'agent', text: 'Which provider should sign people in?', ts: 2 }],
      participants: [{ key: 'do', label: 'Agent', role: 'do', state: 'idle', messages: 1 }] } as any);
    // There is no workflow behind this gateway: what the box sends is caught here.
    const sent: string[] = [];
    await page.route(`**/api/tasks/${task.id}/{signal,messages}`, async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      sent.push(route.request().postDataJSON().text);
      await route.fulfill({ json: {} });
    });
    const box = page.locator('.followup-box[data-role="do"]');
    const input = box.locator('.followup-input');
    const mic = box.locator('[data-mic]');
    const recognizer = 'window.__speech.at(-1)';
    // Sent once the page has it back: the box empties (its draft goes).
    const send = async () => {
      const count = sent.length;
      await box.locator('.followup-send').click();
      await expect.poll(() => sent.length).toBe(count + 1);
      await expect.poll(() => input.inputValue()).toBe('');
      return sent.at(-1);
    };

    await step('people see a small mic on a dictated message, not its mark', async () => {
      await page.goto(`${g.url}/narrators/site/tasks/${task.num}`);
      const said = page.locator('.msg.user').first();
      await said.locator('.narrated-mark').waitFor();
      expect(await said.locator('.narrated-mark').getAttribute('title')).toBe('Dictated');
      expect(await said.locator('.msg-text').innerText()).toBe('Ship the log in page');
      await shot(page, 'narrated-message', '.msg.user');
    });

    await step('dictated, then edited by hand: sent marked', async () => {
      await mic.click();
      await page.evaluate(`${recognizer}.hear([['use GitHub and keep email', true]])`);
      await mic.click();
      await input.press('End');
      await page.keyboard.type(' as a fallback');
      expect(await send()).toBe('[narrated:] use GitHub and keep email as a fallback');
    });

    await step('typed: sent as written, though the box was dictated into before', async () => {
      await input.click();
      await page.keyboard.type('Ship it on Friday');
      expect(await send()).toBe('Ship it on Friday');
    });

    await step('a draft dictated and kept over a reload is still marked when sent', async () => {
      await mic.click();
      await page.evaluate(`${recognizer}.hear([['merge the impregnation', true]])`);
      await mic.click();
      await page.reload();
      await expect.poll(() => input.inputValue()).toBe('merge the impregnation');
      expect(await send()).toBe('[narrated:] merge the impregnation');
    });

    await step('Profile: Mark dictation, on by default, with what it does on hover', async () => {
      await page.goto(`${g.url}/profile#preferences`);
      const toggle = page.locator('#profile-preferences #profile-mark-dictated');
      await page.locator('label.setting-row[for="profile-mark-dictated"]').waitFor();
      expect(await toggle.isChecked()).toBe(true);
      const row = page.locator('label.setting-row[for="profile-mark-dictated"]');
      expect((await row.locator('.setting-label').innerText()).trim()).toMatch(/^Mark dictation\b/);
      expect(await row.innerHTML()).toContain('Agents see [narrated:] before messages you dictate, so they read past mis-heard words.');
      await shot(page, 'narrated-profile-setting', '#profile-preferences');
      await row.click();
      await expect.poll(async () => (await g.store.userPreferences(user.id)).dismissed).toContain('mark-dictated:off');
      expect(await toggle.isChecked()).toBe(false);
    });

    await step('turned off: a dictated message is sent as said, unmarked', async () => {
      await page.goto(`${g.url}/narrators/site/tasks/${task.num}`);
      await mic.click();
      await page.evaluate(`${recognizer}.hear([['deploy it tonight', true]])`);
      await mic.click();
      expect(await send()).toBe('deploy it tonight');
    });

    await step('turned on again (it follows the person to every device): marked again', async () => {
      await page.goto(`${g.url}/profile#preferences`);
      await page.locator('label.setting-row[for="profile-mark-dictated"]').click();
      await expect.poll(async () => (await g.store.userPreferences(user.id)).dismissed).not.toContain('mark-dictated:off');
      await page.goto(`${g.url}/narrators/site/tasks/${task.num}`);
      await mic.click();
      await page.evaluate(`${recognizer}.hear([['deploy it tonight', true]])`);
      await mic.click();
      expect(await send()).toBe('[narrated:] deploy it tonight');
    });
    await step('the new-task prompt: dictated and run, its agent reads it marked; its title is what was said', async () => {
      // No workflow behind this gateway: starting is caught here; the prompt as saved is the server's.
      await page.route('**/api/tasks/*/queue', (route) => route.fulfill({ json: {} }));
      await page.goto(`${g.url}/narrators/site`);
      await page.locator('#expand-task').click();
      const prompt = page.locator('#tf-body textarea[data-field="prompt"]');
      await page.locator('#tf-body [data-mic="prompt"]').click();
      await page.evaluate(`${recognizer}.hear([['fix the log in page', true]])`);
      await page.locator('#tf-body [data-mic="prompt"]').click();
      expect(await prompt.inputValue()).toBe('fix the log in page');
      const draft = async () => (await g.store.listTasks(project.id)).find((entry) => entry.params?.prompt?.includes('fix the log in page'));
      await expect.poll(async () => (await draft())?.params?.prompt, { timeout: 10_000 }).toBe('fix the log in page'); // a draft is as written
      await page.locator('#tf-queue').click();
      await expect.poll(async () => (await draft())?.params?.prompt, { timeout: 10_000 }).toBe('[narrated:] fix the log in page');
      expect((await draft())?.title).toBe('fix the log in page');
    });

    await step('Ask: what was dictated is asked marked', async () => {
      const asked: string[] = [];
      // Ask starts a task (or tells the CEO): caught here, answered with the task already made.
      const answer = async (route: any) => {
        const body = route.request().postDataJSON();
        if (route.request().method() !== 'POST' || !(route.request().url().endsWith('/ask') || body?.params?.computer?.provider === 'none')) return route.fallback();
        asked.push(body.prompt ?? body.params.prompt);
        await route.fulfill({ json: { id: task.id, num: task.num, projectId: project.id } });
      };
      await page.route('**/api/organizations/*/ask', answer);
      await page.route('**/api/projects/*/tasks', answer);
      await page.goto(`${g.url}/narrators/site`);
      await page.locator('#rail-ask').click();
      const dialog = page.locator('dialog.ask-dialog');
      await dialog.locator('[data-mic="ask"]').click();
      await page.evaluate(`${recognizer}.hear([['what waits on me', true]])`);
      await dialog.locator('button[value="submit"]').click();
      await expect.poll(() => asked.length).toBe(1);
      expect(asked[0]).toBe('[narrated:] what waits on me');
    });

    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 120_000);

// The owner's report (task #1136): dictating on Chrome for Android, the mic
// went off mid-sentence and said "Dictation needs a connection". Chrome's
// recognizer is Google's servers: it ends a session at every pause, on silence
// (`no-speech`), when it drops one (`aborted`) and on any network hiccup
// (`network`). Dictation must go on through all of them until the person ends
// it, keeping every word once, and say it needs a connection only when the
// phone stays offline, then go on by itself once it is back. (Since task #1384
// Chrome on Android dictates through tavya's transcription where the
// installation has it; this gateway has none, so Web Speech, as on any
// installation without an OpenRouter key and after a hand-over.)
it('keeps dictating through silence, the browser\'s aborts and network blips, and waits out an outage, without losing or repeating words', async () => {
  await g.owner({ name: 'Cy', email: 'cy@example.test', password: PASSWORD, organization: 'Cyan' });
  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.83', viewport: { width: 1280, height: 860 } });
  await context.addInitScript(fakeBrowser, { speech: true, push: false });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgent', { configurable: true,
      get: () => 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36' });
    Object.defineProperty(navigator, 'userAgentData', { configurable: true, get: () => ({ platform: 'Android', mobile: true, brands: [] }) });
  });
  try {
    await signIn(context, g.url, 'cy@example.test', PASSWORD);
    const organization = (await g.store.listOrganizations()).find((entry) => entry.name === 'Cyan')!;
    await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Shop' });
    const prompt = page.locator('#tf-body textarea[data-field="prompt"]');
    const mic = page.locator('#tf-body [data-mic="prompt"]');
    const recognizers = () => page.evaluate('window.__speech.length') as Promise<number>;
    const live = () => page.evaluate('window.__speech.at(-1).started') as Promise<boolean>;
    const hear = (text: string, final: boolean) => page.evaluate(`window.__speech.at(-1).hear([[${JSON.stringify(text)}, ${final}]])`);
    const end = (error?: string) => page.evaluate(`window.__speech.at(-1).end(${error ? JSON.stringify(error) : ''})`);
    const offlineToast = page.locator('.toast', { hasText: 'Dictation needs a connection' });

    await page.goto(`${g.url}/cyan/shop`);
    await page.locator('#expand-task').click();
    await mic.waitFor();
    await prompt.click();
    await mic.click();
    expect(await mic.getAttribute('aria-pressed')).toBe('true');

    await step('a network error mid-sentence: the words heard stay, the next recognizer follows, nothing is said', async () => {
      await hear('Add a size chart', false);
      const before = await recognizers();
      await end('network');
      await expect.poll(recognizers).toBe(before + 1);
      expect(await live()).toBe(true);
      expect(await mic.getAttribute('aria-pressed')).toBe('true');
      await hear('to every product page', true);
      expect(await prompt.inputValue()).toBe('Add a size chart to every product page');
    });

    await step('silence and the browser\'s own aborts, again and again, never end it', async () => {
      await end();
      for (const error of ['no-speech', 'no-speech', 'aborted', 'no-speech', 'aborted']) {
        const before = await recognizers();
        await end(error);
        await expect.poll(recognizers, { timeout: 5_000 }).toBe(before + 1);
        expect(await mic.getAttribute('aria-pressed')).toBe('true');
      }
      await hear('and a returns link', true);
      expect(await prompt.inputValue()).toBe('Add a size chart to every product page and a returns link');
    });

    await step('a short offline flap: no message; the next recognizer waits for the connection, then follows', async () => {
      await end();
      await context.setOffline(true);
      const before = await recognizers();
      await end('network');
      await page.waitForTimeout(1_500);
      expect(await recognizers()).toBe(before); // no recognizer (and no beep) per second while offline
      expect(await mic.getAttribute('aria-pressed')).toBe('true');
      await context.setOffline(false);
      await expect.poll(recognizers).toBe(before + 1);
      expect(await live()).toBe(true);
      await page.waitForTimeout(DICTATION_NOTICE_WAIT);
      expect(await offlineToast.count()).toBe(0);
      await hear('below the price', true);
      expect(await prompt.inputValue()).toBe('Add a size chart to every product page and a returns link below the price');
    });

    await step('offline for longer: said once, the mic stays on, and dictation goes on once back online', async () => {
      await end();
      await context.setOffline(true);
      const before = await recognizers();
      await end('network');
      await expect.poll(() => offlineToast.count(), { timeout: 8_000 }).toBe(1);
      expect(await page.locator('.toast.err', { hasText: 'Dictation needs a connection' }).count()).toBe(0);
      expect(await mic.getAttribute('aria-pressed')).toBe('true');
      expect(await mic.evaluate((button) => button.classList.contains('offline'))).toBe(true);
      await shot(page, 'mic-waiting-for-connection', '#tf-body .prompt-field');
      await context.setOffline(false);
      await expect.poll(recognizers).toBe(before + 1);
      expect(await mic.evaluate((button) => button.classList.contains('offline'))).toBe(false);
      await hear('Thanks', true);
      expect(await prompt.inputValue()).toBe('Add a size chart to every product page and a returns link below the price Thanks');
      expect(await offlineToast.count()).toBe(1);
    });

    await step('the words are in the draft, and the person still ends it', async () => {
      await mic.click();
      expect(await mic.getAttribute('aria-pressed')).toBe('false');
      expect(await live()).toBe(false);
    });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 120_000);

it('keeps dictating in Ask through a network error', async () => {
  await g.owner({ name: 'Di', email: 'di@example.test', password: PASSWORD, organization: 'Dune' });
  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.84', viewport: { width: 1280, height: 860 } });
  await context.addInitScript(fakeBrowser, { speech: true, push: false });
  try {
    await signIn(context, g.url, 'di@example.test', PASSWORD);
    await step('Ask: a network error is not the end of it', async () => {
      await page.goto(`${g.url}/dune`);
      await page.locator('#rail-ask').click();
      const ask = page.locator('dialog.ask-dialog textarea');
      const mic = page.locator('dialog.ask-dialog [data-mic="ask"]');
      await mic.click();
      await page.evaluate(`window.__speech.at(-1).hear([['What waits on me', false]])`);
      const before = await page.evaluate('window.__speech.length') as number;
      await page.evaluate(`window.__speech.at(-1).end('network')`);
      await expect.poll(() => page.evaluate('window.__speech.length')).toBe(before + 1);
      await page.evaluate(`window.__speech.at(-1).hear([['today?', true]])`);
      expect(await ask.inputValue()).toBe('What waits on me today?');
      expect(await mic.getAttribute('aria-pressed')).toBe('true');
      expect(await page.locator('.toast', { hasText: 'connection' }).count()).toBe(0);
    });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 60_000);

it('turns push on for this device from the notification settings, asking permission only then', async () => {
  const { user, organization } = await g.owner({ name: 'Bea', email: 'bea@example.test', password: PASSWORD, organization: 'Bureau' });
  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.83', viewport: { width: 1280, height: 900 } });
  await context.addInitScript(fakeBrowser, { speech: true, push: true });
  try {
    await signIn(context, g.url, 'bea@example.test', PASSWORD);
    // Her phone already has push on.
    const phone = await g.store.savePushSubscription(user.id, { endpoint: 'https://fcm.googleapis.com/fcm/send/bea-phone',
      keys: { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' },
      label: 'Chrome on Android' });
    const toggle = page.locator('#push-this-device');
    const card = page.locator('#notifications-card');

    await step('Notify first, beside Email, and the device switch, off', async () => {
      await page.goto(`${g.url}/profile#notifications`);
      await toggle.waitFor();
      expect(await toggle.isChecked()).toBe(false);
      const heads = await card.locator('.notify-head > span').allInnerTexts();
      expect(heads.map((text) => text.split('\n')[0]!.trim()).slice(1, 5)).toEqual(['Notify', 'Email', 'Sound', 'In app']);
      // The person's defaults: high and critical notify.
      await expect.poll(() => card.locator('[data-notify="critical:notify"]').isChecked()).toBe(true);
      expect(await card.locator('[data-notify="normal:notify"]').isChecked()).toBe(false);
      expect(await page.evaluate('window.__push.asked')).toBe(0);
    });

    await step('switching it on asks the browser, subscribes, and registers the device', async () => {
      await toggle.click();
      await expect.poll(async () => (await g.store.listPushSubscriptions(user.id)).length).toBe(2);
      expect(await page.evaluate('window.__push.asked')).toBe(1);
      const device = (await g.store.listPushSubscriptions(user.id)).find((entry) => entry.id !== phone.id);
      expect(device).toMatchObject({ endpoint: 'https://fcm.googleapis.com/fcm/send/this-laptop', label: expect.stringMatching(/ on |Chrome|Browser/) });
      // Subscribed with the installation's VAPID key.
      const applicationServerKey = await page.evaluate('btoa(String.fromCharCode(...window.__push.subscription.options.applicationServerKey)).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "")');
      expect(applicationServerKey).toBe((await vaultVapidKeys(g.broker)()).publicKey);
      await expect.poll(() => toggle.isChecked()).toBe(true);
    });

    await step('the Notify column saves per level, on the server', async () => {
      await card.locator('[data-notify="normal:notify"]').check();
      await expect.poll(async () => (await g.store.getDeliveryPreferences(user.id, organization.id)).pushUrgencies?.normal).toBe(true);
      // Her other devices are listed under this one, each removable.
      await expect.poll(() => card.locator('.push-device .setting-label').allInnerTexts()).toEqual(['Chrome on Android']);
      await shot(page, 'push-settings', '#notifications-card');
    });

    // #1546: quiet at night is on unless turned off; critical still rings (ring-policy.ts).
    await step('quiet at night is on by default and turns off from its switch', async () => {
      const quiet = card.locator('#notify-quiet-hours');
      await expect.poll(() => quiet.isChecked()).toBe(true);
      await card.getByRole('button', { name: 'Notifications wait from 22:00 to 08:00 your time. Critical still comes.' }).waitFor();
      await quiet.uncheck();
      await expect.poll(async () => (await g.store.getDeliveryPreferences(user.id, organization.id)).quietHours).toBe(false);
      await quiet.check();
      await expect.poll(async () => (await g.store.getDeliveryPreferences(user.id, organization.id)).quietHours).toBe(true);
    });

    // #1494: FCM took an alert for each of the owner's devices; neither showed it, and nothing said so.
    await step('each device says what its last alert did, and a level\'s Test rings them all', async () => {
      await g.store.recordPushSends(user.id, [{ deviceId: phone.id, kind: 'web', service: 'fcm.googleapis.com', outcome: 'accepted', status: 201 }],
        { at: Date.now() - 120_000, inboxId: 'inbox_x', taskId: 'task_x' });
      const mac = await g.store.savePushSubscription(user.id, { endpoint: 'https://web.push.apple.com/bea-mac',
        keys: { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' },
        label: 'Safari on Mac' });
      expect((await consoleRequest<any[]>(context, g.url, 'GET', '/api/user/push-subscriptions')).find((device) => device.id === phone.id)?.lastSend)
        .toMatchObject({ outcome: 'accepted', service: 'fcm.googleapis.com', status: 201 });
      const phoneRow = card.locator('.push-device', { hasText: 'Chrome on Android' });
      // A level's Test rings its devices too, where that level is pushed.
      const test = card.locator('[data-notify-test="critical"]');
      expect(await test.getAttribute('title')).toBe('Send a test critical ask to yourself');
      // It is a real ask (#1596): the arrival path shows it, the outbox pushes it.
      await test.click();
      await page.locator('.toast', { hasText: 'Not sent to Safari on Mac (refused (403)).' }).waitFor();
      await expect.poll(() => phoneRow.locator('.push-last-send').innerText()).toMatch(/^Test alert .+ · taken by Google$/);
      expect(await phoneRow.locator('.push-last-send').getAttribute('title')).toMatch(/Google took the alert for this device\. If it didn’t show, check/);
      const macRow = card.locator('.push-device', { hasText: 'Safari on Mac' });
      await expect.poll(() => macRow.locator('.push-last-send.warn').innerText()).toMatch(/^Test alert .+ · refused \(403\)$/);
      expect((await g.store.listPushSends(user.id)).filter((send) => send.test).map((send) => send.outcome).sort()).toEqual(['accepted', 'accepted', 'refused']);
      if (SHOTS) { await page.waitForTimeout(600); await shot(page, 'push-test-alert', '#notifications-card'); }
      // A level that does not notify tests this browser alone.
      await card.locator('[data-notify-test="low"]').click();
      await page.locator('.toast', { hasText: 'low notifications are silent here.' }).waitFor();
      expect((await g.store.listPushSends(user.id)).filter((send) => send.test)).toHaveLength(3);
      await card.getByRole('button', { name: 'Stop notifying Safari on Mac' }).click();
      await expect.poll(async () => (await g.store.listPushSubscriptions(user.id)).map((entry) => entry.id)).not.toContain(mac.id);
    });

    await step('another device can be removed from here', async () => {
      await card.getByRole('button', { name: 'Stop notifying Chrome on Android' }).click();
      await expect.poll(async () => (await g.store.listPushSubscriptions(user.id)).map((entry) => entry.id)).not.toContain(phone.id);
      await expect.poll(() => card.locator('.push-device').count()).toBe(0);
    });

    await step('switching it off forgets the device', async () => {
      await toggle.click();
      await expect.poll(async () => (await g.store.listPushSubscriptions(user.id)).length).toBe(0);
      await expect.poll(() => page.evaluate('window.__push.subscription')).toBeNull();
      await expect.poll(() => toggle.isChecked()).toBe(false);
    });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }

  const plain = await openConsole(browser, { ip: '192.0.2.84', viewport: { width: 1280, height: 900 } });
  await plain.context.addInitScript(fakeBrowser, { speech: false, push: false });
  try {
    await signIn(plain.context, g.url, 'bea@example.test', PASSWORD);
    await plain.step('where the browser cannot be notified, its switch says so, and the column stays', async () => {
      await plain.page.goto(`${g.url}/profile#notifications`);
      await plain.page.locator('#notifications-card [data-notify="critical:notify"]').waitFor();
      await plain.page.locator('#push-this-device').waitFor();
      expect(await plain.page.locator('#push-this-device').isDisabled()).toBe(true);
      expect(await plain.page.locator('#push-device-row .setting-value').innerText()).toMatch(/^Not available here/);
    });
    expect(plain.errors).toEqual([]);
  } finally {
    await plain.context.close();
  }
}, 120_000);

// #1456: an agent asked its owner critically and nothing rang (no device had
// push on). The next time they open tavya, one banner says so, with push on
// this device a tap away; dismissed or acted on, it does not come back.
it('tells the person, once, that an urgent ask could not alert them, with push here one tap away', async () => {
  const { user, organization } = await g.owner({ name: 'Abe', email: 'abe@example.test', password: PASSWORD, organization: 'Alerts' });
  const project = (await g.store.listProjects()).find((entry) => entry.organizationId === organization.id)
    ?? await g.store.createProject('Store listing', {}, organization.id);
  const ask = async (title: string) => {
    const task = await g.store.createTask({ projectId: project.id, title, workflow: 'software-dev', workflowVersion: '1.30.0',
      params: { prompt: title }, createdBy: { kind: 'user', userId: user.id } });
    await g.store.appendEvent({ taskId: task.id, type: 'task.mentioned', ts: Date.now(),
      payload: { recipients: ['@creator'], by: 'do', text: 'Open g.co/verify on your phone now', urgency: 'critical' } });
    return task;
  };
  const first = await ask('Publish the browser extension');
  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.85', viewport: { width: 1280, height: 860 } });
  await context.addInitScript(fakeBrowser, { speech: false, push: true });
  try {
    await signIn(context, g.url, 'abe@example.test', PASSWORD);
    const banner = page.locator('#alert-banner');
    await step('the banner names the ask, and offers push here', async () => {
      await page.goto(`${g.url}/`);
      await banner.waitFor();
      expect(await banner.innerText()).toMatch(/asked you urgently, and nothing could alert you: no device of yours has notifications on\./);
      expect(await banner.locator('a').first().getAttribute('href')).toContain(String((await g.store.getTask(first.id))?.num ?? ''));
      await shot(page, 'urgent-ask-not-alerted', '#alert-banner');
    });
    await step('Notify this device registers it, and the banner goes', async () => {
      await banner.getByRole('button', { name: 'Notify this device', exact: true }).click();
      await expect.poll(async () => (await g.store.listPushSubscriptions(user.id)).length).toBe(1);
      await expect.poll(() => banner.count()).toBe(0);
      expect(await g.store.missedAlert(user.id, organization.id)).toBeUndefined();
    });
    await step('with a device, a new critical ask pushes and shows no banner', async () => {
      await ask('Verify the store account');
      await page.reload();
      await page.locator('#rail').waitFor();
      await page.waitForTimeout(500);
      expect(await banner.count()).toBe(0);
    });
    await step('without one again, the next miss shows it again; dismissed, it stays gone', async () => {
      for (const device of await g.store.listPushSubscriptions(user.id)) await g.store.deletePushSubscription(user.id, device.id);
      await ask('Pay the registration fee');
      await page.reload();
      await banner.waitFor();
      await banner.getByRole('button', { name: 'Dismiss' }).click();
      await expect.poll(() => g.store.missedAlert(user.id, organization.id)).toBeUndefined();
      await page.reload();
      await page.locator('#rail').waitFor();
      await page.waitForTimeout(500);
      expect(await banner.count()).toBe(0);
    });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});

// #1473: nobody had ever turned push on. The banner is also the web's one
// offer: the first time an ask arrives in a browser without push (never on
// page load), once per browser, the permission prompt only on a tap.
it('offers push here the first time an ask arrives, once, and never on page load', async () => {
  const { user, organization } = await g.owner({ name: 'Cleo', email: 'cleo@example.test', password: PASSWORD, organization: 'Offer' });
  const project = (await g.store.listProjects()).find((entry) => entry.organizationId === organization.id)
    ?? await g.store.createProject('Site', {}, organization.id);
  const ask = async (title: string, urgency = 'normal') => {
    const task = await g.store.createTask({ projectId: project.id, title, workflow: 'software-dev', workflowVersion: '1.30.0',
      params: { prompt: title }, createdBy: { kind: 'user', userId: user.id } });
    await g.store.appendEvent({ taskId: task.id, type: 'task.mentioned', ts: Date.now(),
      payload: { recipients: ['@creator'], by: 'do', text: 'Which domain should I use?', urgency } });
    return task;
  };
  await ask('Waiting before the page opened');
  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.86', viewport: { width: 1280, height: 860 } });
  await context.addInitScript(fakeBrowser, { speech: false, push: true });
  const banner = page.locator('#alert-banner');
  try {
    await signIn(context, g.url, 'cleo@example.test', PASSWORD);
    await step('opening tavya with an ask already waiting offers nothing', async () => {
      await page.goto(`${g.url}/`);
      await page.locator('#rail').waitFor();
      await page.waitForTimeout(800);
      expect(await banner.count()).toBe(0);
      expect(await page.evaluate('window.__push.asked')).toBe(0);
    });
    await step('an ask arriving: the offer names it, without asking the browser yet', async () => {
      await ask('Pick a domain');
      await banner.waitFor();
      expect(await banner.getAttribute('data-reason')).toBe('ask');
      expect(await banner.innerText()).toMatch(/needs you\. Get alerts here when you’re away\?/);
      expect(await page.evaluate('window.__push.asked')).toBe(0);
      await shot(page, 'push-offer-web', '#alert-banner');
    });
    await step('Notify this device asks the browser and registers it', async () => {
      await banner.getByRole('button', { name: 'Notify this device', exact: true }).click();
      await expect.poll(async () => (await g.store.listPushSubscriptions(user.id)).length).toBe(1);
      expect(await page.evaluate('window.__push.asked')).toBe(1);
      await expect.poll(() => banner.count()).toBe(0);
    });
    await step('offered once: without push again, the next ask offers nothing', async () => {
      for (const device of await g.store.listPushSubscriptions(user.id)) await g.store.deletePushSubscription(user.id, device.id);
      await page.reload();
      await page.locator('#rail').waitFor();
      await ask('Another question');
      await page.waitForTimeout(1500);
      expect(await banner.count()).toBe(0);
    });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});

// Safari on an iPhone gives Web Push only to a site added to the Home Screen
// (iOS 16.4+); a plain tab has no PushManager. Nothing offers a push it cannot
// deliver there: one line says how to get it.
it('tells an iPhone Safari tab to add tavya to the Home Screen instead of offering push', async () => {
  const { user, organization } = await g.owner({ name: 'Ivy', email: 'ivy@example.test', password: PASSWORD, organization: 'Phone' });
  const project = (await g.store.listProjects()).find((entry) => entry.organizationId === organization.id)
    ?? await g.store.createProject('Site', {}, organization.id);
  const iphone = (standalone: boolean) => {
    const w = globalThis as any;
    Object.defineProperty(w.navigator, 'userAgent', { configurable: true,
      value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1' });
    Object.defineProperty(w.navigator, 'standalone', { configurable: true, value: standalone });
    // A Safari tab has no Notification API either.
    if (!standalone) Object.defineProperty(w, 'Notification', { configurable: true, value: undefined });
  };
  const tab = await openConsole(browser, { ip: '192.0.2.87', viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  await tab.context.addInitScript(fakeBrowser, { speech: false, push: false });
  await tab.context.addInitScript(iphone, false);
  try {
    await signIn(tab.context, g.url, 'ivy@example.test', PASSWORD);
    await tab.step('Profile: the line, no switch', async () => {
      await tab.page.goto(`${g.url}/profile#notifications`);
      const line = tab.page.locator('#push-home-screen');
      await line.waitFor();
      expect(await line.innerText()).toMatch(/^Add tavya to your Home Screen to get alerts/);
      expect(await tab.page.locator('#push-this-device').count()).toBe(0);
      await line.scrollIntoViewIfNeeded();
      await shot(tab.page, 'push-iphone-tab-profile', '#notifications-card');
    });
    await tab.step('an ask arriving: the banner says the same, with no push button', async () => {
      await tab.page.goto(`${g.url}/`);
      await tab.page.locator('#app .body').waitFor();
      const task = await g.store.createTask({ projectId: project.id, title: 'Approve the spend', workflow: 'software-dev', workflowVersion: '1.30.0',
        params: { prompt: 'x' }, createdBy: { kind: 'user', userId: user.id } });
      await g.store.appendEvent({ taskId: task.id, type: 'task.mentioned', ts: Date.now(),
        payload: { recipients: ['@creator'], by: 'do', text: 'May I spend $12?', urgency: 'high' } });
      const banner = tab.page.locator('#alert-banner');
      await banner.waitFor();
      expect(await banner.innerText()).toMatch(/Add tavya to your Home Screen to get alerts/);
      expect(await banner.getByRole('button', { name: 'Notify this device', exact: true }).count()).toBe(0);
      await shot(tab.page, 'push-iphone-tab-banner');
    });
    expect(tab.errors).toEqual([]);
  } finally {
    await tab.context.close();
  }

  // Added to the Home Screen (iOS 16.4+): PushManager exists, and the switch is there.
  const home = await openConsole(browser, { ip: '192.0.2.88', viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  await home.context.addInitScript(fakeBrowser, { speech: false, push: true });
  await home.context.addInitScript(iphone, true);
  try {
    await signIn(home.context, g.url, 'ivy@example.test', PASSWORD);
    await home.step('from the Home Screen: the switch, no line', async () => {
      await home.page.goto(`${g.url}/profile#notifications`);
      await home.page.locator('#push-this-device').waitFor();
      expect(await home.page.locator('#push-home-screen').count()).toBe(0);
    });
    expect(home.errors).toEqual([]);
  } finally {
    await home.context.close();
  }
});
