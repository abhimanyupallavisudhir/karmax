// Dictation where the browser has no recognizer (wiki features/push-and-voice
// § Server-side dictation): Chromium with Web Speech removed, as in the desktop
// app's Electron and in Firefox. The microphone is a fake stream the test
// speaks into (a tone switched on and off); the console cuts it into phrases at
// each pause and posts them to the real gateway, which transcribes them through
// a stubbed OpenRouter on the organization's credit. Words land phrase by
// phrase, "…" shows while one is on its way, "stop listening" ends it, a
// refusal shows one toast, and a blip or an outage only delays the words.
// Screens: KARMAX_SHOTS=<dir> npx vitest run tests/server-dictation.browser.test.ts
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { devices, type Browser, type BrowserContext, type Page } from 'playwright';
import { saveIncludedModel } from '../src/agent/included-model.js';
import { computeCredit, startComputeTrial } from '../src/world/managed-compute.js';
import { consoleRequest, hostedGateway, launchChromium, openConsole, signIn, type HostedGateway } from './helpers/browser.js';

let browser: Browser, g: HostedGateway, openRouter: http.Server;
const PASSWORD = 'correct horse battery staple 42';
const SHOTS = process.env.KARMAX_SHOTS;
const shot = async (page: Page, name: string, clip: string) => {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.locator(clip).first().screenshot({ path: path.join(SHOTS, `${name}.png`) });
};

/** What the stubbed recognizer hears, phrase by phrase, and what it was sent. */
const transcripts: string[] = [];
const received: Array<{ format: string; bytes: number; language?: string }> = [];
let usage = 0;
/** How long each transcription takes, so "…" can be seen. */
const DELAY_MS = 700;
let delayMs = DELAY_MS;

/** In the page: a microphone the test speaks into; no Web Speech, or (`webSpeech`)
 * one that counts the sessions started and types what the test says it heard;
 * `app`: the Android app's native side (Capacitor) with its speech plugin. */
function fakeMicrophone(options?: { webSpeech?: boolean; app?: boolean }) {
  const w = globalThis as any;
  w.__speech = [];
  w.__plugin = [];
  if (options?.webSpeech && !options.app) {
    w.SpeechRecognition = w.webkitSpeechRecognition = class {
      started = false; onresult: any; onend: any; onerror: any; lang = ''; interimResults = false; continuous = true;
      constructor() { w.__speech.push(this); }
      start() { this.started = true; }
      stop() { if (!this.started) return; this.started = false; this.onend?.(); }
      hear(text: string) { this.onresult?.({ results: [Object.assign([{ transcript: text }], { isFinal: true })] }); }
    };
  } else {
    Object.defineProperty(w, 'SpeechRecognition', { value: undefined, configurable: true });
    Object.defineProperty(w, 'webkitSpeechRecognition', { value: undefined, configurable: true });
  }
  if (options?.app) {
    const listeners: Record<string, Array<(data: any) => void>> = {};
    const call = (method: string, result: unknown = undefined) => async () => { w.__plugin.push(method); return result; };
    const SpeechRecognition = {
      checkPermissions: call('checkPermissions', { speechRecognition: 'granted' }), requestPermissions: call('requestPermissions', { speechRecognition: 'granted' }),
      start: call('start'), stop: call('stop'),
      addListener: async (event: string, listener: (data: any) => void) => { (listeners[event] ??= []).push(listener); return { remove: async () => {} }; },
    };
    w.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android', isPluginAvailable: (name: string) => name === 'SpeechRecognition', Plugins: { SpeechRecognition } };
  }
  w.__mic = { opened: 0, live: 0 };
  w.navigator.mediaDevices.getUserMedia = async () => {
    const context = new w.AudioContext();
    const tone = context.createOscillator();
    tone.frequency.value = 220;
    const gain = context.createGain();
    gain.gain.value = 0;
    const out = context.createMediaStreamDestination();
    tone.connect(gain).connect(out);
    tone.start();
    w.__voice = (on: boolean) => { gain.gain.setValueAtTime(on ? 0.4 : 0, context.currentTime); if (!on) w.__voiceOffAt = performance.now(); };
    w.__mic.opened++; w.__mic.live++;
    for (const track of out.stream.getTracks()) {
      const stop = track.stop.bind(track);
      track.stop = () => { if (track.readyState === 'live') w.__mic.live--; stop(); };
    }
    return out.stream;
  };
}

beforeAll(async () => {
  openRouter = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const send = (status: number, value: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
      const body = raw ? JSON.parse(raw) : undefined;
      if (req.url === '/models?output_modalities=transcription') return send(200, { data: [] });
      if (req.url!.startsWith('/keys')) {
        if (req.method === 'POST') return send(201, { data: { hash: 'h1' }, key: 'sk-or-h1' });
        return send(200, { data: { usage, limit: null } });
      }
      if (req.url === '/audio/transcriptions') {
        received.push({ format: body.input_audio.format, bytes: Buffer.from(body.input_audio.data, 'base64').length, language: body.language });
        usage += 0.0004;
        return setTimeout(() => send(200, { text: transcripts.shift() ?? '', usage: { cost: 0.0004, seconds: 1.2 } }), delayMs);
      }
      send(404, { error: { message: `no route ${req.url}` } });
    });
  });
  await new Promise<void>((resolve) => openRouter.listen(0, '127.0.0.1', () => resolve()));
  process.env.KARMAX_OPENROUTER_API_URL = `http://127.0.0.1:${(openRouter.address() as AddressInfo).port}`;
  browser = await launchChromium({ args: ['--autoplay-policy=no-user-gesture-required'] });
  g = await hostedGateway(async ({ store, broker }) => { await saveIncludedModel(store, broker, { managementKey: 'mgmt-key' }); return {}; });
}, 60_000);
afterAll(async () => {
  await g?.close(); await browser?.close();
  delete process.env.KARMAX_OPENROUTER_API_URL;
  await new Promise((resolve) => openRouter?.close(resolve));
});

it('dictates phrase by phrase through the server where the browser has no recognizer, on the credit, and ends on "stop listening"', async () => {
  const { user, organization } = await g.owner({ name: 'Ada', email: 'ada@example.test', password: PASSWORD, organization: 'Acme' });
  await startComputeTrial(g.store, organization.id, user.id);
  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.91', viewport: { width: 1280, height: 860 } });
  await context.addInitScript(fakeMicrophone);
  try {
    await signIn(context, g.url, 'ada@example.test', PASSWORD);
    await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Website' });
    const prompt = page.locator('#tf-body textarea[data-field="prompt"]');
    const mic = page.locator('#tf-body [data-mic="prompt"]');
    const speak = async (ms: number) => {
      await page.evaluate('window.__voice(true)');
      await page.waitForTimeout(ms);
      await page.evaluate('window.__voice(false)');
    };

    await step('the mic is there although the browser recognizes no speech', async () => {
      await page.goto(`${g.url}/acme/website`);
      expect(await page.evaluate('typeof window.SpeechRecognition + typeof window.webkitSpeechRecognition')).toBe('undefinedundefined');
      await page.locator('#expand-task').click();
      await mic.waitFor();
      expect(await mic.getAttribute('aria-label')).toBe('Dictate');
    });

    await step('a phrase is sent at the pause after it, "…" shows while it is transcribed, then its words', async () => {
      transcripts.push('Fix the login page.', 'And its footer.', 'Stop listening.');
      await prompt.click();
      await mic.click();
      expect(await mic.getAttribute('aria-pressed')).toBe('true');
      await expect.poll(() => page.evaluate('window.__mic.live')).toBe(1);
      await speak(900);
      await expect.poll(() => mic.evaluate((button) => button.classList.contains('transcribing')), { timeout: 5_000 }).toBe(true);
      await shot(page, 'server-dictation-transcribing', '#tf-body .prompt-field');
      await expect.poll(() => prompt.inputValue(), { timeout: 5_000 }).toBe('Fix the login page.');
      expect(await mic.evaluate((button) => button.classList.contains('transcribing'))).toBe(false);
      expect(received).toHaveLength(1);
      expect(received[0]).toMatchObject({ format: 'webm', language: 'en' });
      expect(received[0]!.bytes).toBeGreaterThan(500);
    });

    await step('the next phrase follows it; listening goes on between phrases', async () => {
      await page.waitForTimeout(400);
      await speak(700);
      await expect.poll(() => prompt.inputValue(), { timeout: 5_000 }).toBe('Fix the login page. And its footer.');
      expect(await mic.getAttribute('aria-pressed')).toBe('true');
      expect(await page.evaluate('window.__mic.opened')).toBe(1);
      await shot(page, 'server-dictation-words', '#tf-body .prompt-field');
    });

    await step('"stop listening" ends it, is never typed, and lets go of the microphone', async () => {
      await page.waitForTimeout(400);
      await speak(600);
      await expect.poll(() => mic.getAttribute('aria-pressed'), { timeout: 5_000 }).toBe('false');
      expect(await prompt.inputValue()).toBe('Fix the login page. And its footer.');
      await expect.poll(() => page.evaluate('window.__mic.live')).toBe(0);
      expect(received).toHaveLength(3);
    });

    await step('a phrase said just before the mic is tapped off still lands', async () => {
      transcripts.push('Today.');
      await prompt.press('End');
      await mic.click();
      await expect.poll(() => page.evaluate('window.__mic.live')).toBe(1);
      await page.evaluate('window.__voice(true)');
      await page.waitForTimeout(600);
      await mic.click(); // mid-word
      await page.evaluate('window.__voice(false)');
      expect(await mic.getAttribute('aria-pressed')).toBe('false');
      await expect.poll(() => prompt.inputValue(), { timeout: 5_000 }).toBe('Fix the login page. And its footer. Today.');
      await expect.poll(() => page.evaluate('window.__mic.live')).toBe(0);
    });

    await step('silence is never sent', async () => {
      const sent = received.length;
      await mic.click();
      await page.waitForTimeout(2_600); // past the idle restart
      await mic.click();
      expect(received).toHaveLength(sent);
    });

    await step('what it cost is on the organization\'s credit', async () => {
      await expect.poll(async () => (await computeCredit(g.store, organization.id)).usedMicros, { timeout: 5_000 }).toBeGreaterThan(0);
      expect((await computeCredit(g.store, organization.id)).heldMicros).toBe(0);
    });

    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});

// A blip delays words, never loses them (task #1136): each phrase is kept in
// the page until it is transcribed. A dropped request is sent again, a limit
// (429) is waited out as Retry-After says, and offline the mic records on and
// sends what was said once the connection is back; "needs a connection" is
// said only after a few seconds offline, and never ends dictation.
it('a dropped request, a 429 and an offline flap delay the words, never lose them or end dictation', async () => {
  const { user, organization } = await g.owner({ name: 'Cy', email: 'cy@example.test', password: PASSWORD, organization: 'Cyan' });
  await startComputeTrial(g.store, organization.id, user.id);
  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.93', viewport: { width: 1280, height: 860 } });
  await context.addInitScript(fakeMicrophone);
  try {
    await signIn(context, g.url, 'cy@example.test', PASSWORD);
    await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Shop' });
    const prompt = page.locator('#tf-body textarea[data-field="prompt"]');
    const mic = page.locator('#tf-body [data-mic="prompt"]');
    const offlineToast = page.locator('.toast', { hasText: 'Dictation needs a connection' });
    const speak = async (ms: number) => {
      await page.evaluate('window.__voice(true)');
      await page.waitForTimeout(ms);
      await page.evaluate('window.__voice(false)');
    };
    // The endpoint as a bad network and a busy server see it: the first request dropped, the second limited.
    const answers: string[] = [];
    await page.route('**/api/speech/transcriptions**', async (route) => {
      const n = answers.length + 1;
      if (n === 1) { answers.push('dropped'); return route.abort('connectionreset'); }
      if (n === 2) {
        answers.push('429');
        return route.fulfill({ status: 429, headers: { 'retry-after': '1', 'content-type': 'application/json' }, body: JSON.stringify({ error: 'Too many requests' }) });
      }
      answers.push('sent');
      return route.continue();
    });
    await page.goto(`${g.url}/cyan/shop`);
    await page.locator('#expand-task').click();
    await mic.waitFor();
    await prompt.click();
    await mic.click();
    await expect.poll(() => page.evaluate('window.__mic.live')).toBe(1);

    await step('a dropped request and a 429: the phrase is sent again, its words land, dictation goes on', async () => {
      transcripts.push('Add a size chart.');
      await speak(800);
      await expect.poll(() => prompt.inputValue(), { timeout: 10_000 }).toBe('Add a size chart.');
      expect(answers).toEqual(['dropped', '429', 'sent']);
      expect(await mic.getAttribute('aria-pressed')).toBe('true');
      expect(await page.locator('.toast').count()).toBe(0);
    });

    await step('a short offline flap: what was said meanwhile lands once back, and nothing is said', async () => {
      transcripts.push('And a returns link.');
      await context.setOffline(true);
      await page.waitForTimeout(300);
      await speak(800);
      await page.waitForTimeout(1_000);
      expect(await prompt.inputValue()).toBe('Add a size chart.');
      await context.setOffline(false);
      await expect.poll(() => prompt.inputValue(), { timeout: 10_000 }).toBe('Add a size chart. And a returns link.');
      expect(await mic.getAttribute('aria-pressed')).toBe('true');
      await page.waitForTimeout(5_000);
      expect(await offlineToast.count()).toBe(0);
    });

    await step('offline for longer: said once, the mic stays on, and the words land once back', async () => {
      transcripts.push('Below the price.');
      await context.setOffline(true);
      await page.waitForTimeout(300);
      await speak(800);
      await expect.poll(() => offlineToast.count(), { timeout: 8_000 }).toBe(1);
      expect(await page.locator('.toast.err').count()).toBe(0);
      expect(await mic.getAttribute('aria-pressed')).toBe('true');
      expect(await page.evaluate('window.__mic.live')).toBe(1);
      await context.setOffline(false);
      await expect.poll(() => prompt.inputValue(), { timeout: 10_000 }).toBe('Add a size chart. And a returns link. Below the price.');
      expect(await mic.evaluate((button) => button.classList.contains('offline'))).toBe(false);
    });

    await step('the person still ends it, and the microphone is let go', async () => {
      await mic.click();
      expect(await mic.getAttribute('aria-pressed')).toBe('false');
      await expect.poll(() => page.evaluate('window.__mic.live')).toBe(0);
    });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 90_000);

it('says once that the credit is spent, and stops', async () => {
  await g.owner({ name: 'Bo', email: 'bo@example.test', password: PASSWORD, organization: 'Broke' });
  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.92', viewport: { width: 1280, height: 860 } });
  await context.addInitScript(fakeMicrophone);
  try {
    await signIn(context, g.url, 'bo@example.test', PASSWORD);
    const organization = (await g.store.listOrganizations()).find((entry) => entry.name === 'Broke')!;
    await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Site' });
    const mic = page.locator('#tf-body [data-mic="prompt"]');
    await step('Out of credits: one short toast, the mic off and let go', async () => {
      const sent = received.length;
      await page.goto(`${g.url}/broke/site`);
      await page.locator('#expand-task').click();
      await mic.click();
      await expect.poll(() => page.evaluate('window.__mic.live')).toBe(1);
      for (const ms of [700, 700]) {
        await page.evaluate('window.__voice(true)'); await page.waitForTimeout(ms); await page.evaluate('window.__voice(false)');
        await page.waitForTimeout(900);
      }
      await expect.poll(() => page.locator('.toast.err', { hasText: 'Out of credits to dictate' }).count()).toBe(1);
      await expect.poll(() => mic.getAttribute('aria-pressed')).toBe('false');
      await expect.poll(() => page.evaluate('window.__mic.live')).toBe(0);
      expect(received).toHaveLength(sent); // refused before OpenRouter heard anything
      await shot(page, 'server-dictation-out-of-credit', 'body');
    });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});

// ── Android: tavya's transcription instead of Web Speech (task #1384) ─────────
// Android's recognizer, behind Chrome's Web Speech and the phone app's plugin,
// ends at every pause and plays its start tone at each restart: a tone every
// few seconds while someone stops to think. So on Android dictation records and
// the server transcribes, though the browser has Web Speech; Web Speech takes
// over for the session only when tavya's cannot be used.

const PIXEL = devices['Pixel 7'];
const ANDROID_CHROME = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36';

/** A phone: Chrome 158 on Android as Chrome itself emulates one, client hints included
 * (Playwright's user agent alone leaves navigator.userAgentData saying Linux). */
async function androidPhone(ip: string, options: { app?: boolean } = {}): Promise<{ context: BrowserContext; page: Page; errors: string[] }> {
  const context = await browser.newContext({ ...PIXEL, userAgent: ANDROID_CHROME, serviceWorkers: 'block', extraHTTPHeaders: { 'x-forwarded-for': ip } });
  context.setDefaultTimeout(10_000);
  await context.addInitScript(fakeMicrophone, { webSpeech: true, app: options.app ?? false });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setUserAgentOverride', { userAgent: ANDROID_CHROME, platform: 'Linux armv81', userAgentMetadata: {
    brands: [{ brand: 'Chromium', version: '158' }, { brand: 'Google Chrome', version: '158' }], fullVersion: '158.0.0.0',
    platform: 'Android', platformVersion: '15.0.0', architecture: '', model: 'Pixel 7', mobile: true } });
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('dialog', (dialog) => { void dialog.accept(); });
  return { context, page, errors };
}
/** Ask (the phone's top bar), its box and its mic. */
async function openAsk(page: Page) {
  await page.locator('.mobile-bar #mobile-ask').tap();
  const dialog = page.locator('dialog.ask-dialog');
  await dialog.waitFor();
  return { box: dialog.locator('textarea'), mic: dialog.locator('[data-mic]') };
}
const speakFor = async (page: Page, ms: number) => {
  await page.evaluate('window.__voice(true)');
  await page.waitForTimeout(ms);
  await page.evaluate('window.__voice(false)');
};

it('on Chrome for Android, dictation goes through tavya\'s transcription: no Web Speech session starts, and the words come from the server', async () => {
  const { user, organization } = await g.owner({ name: 'Dee', email: 'dee@example.test', password: PASSWORD, organization: 'Droid' });
  await startComputeTrial(g.store, organization.id, user.id);
  const { context, page, errors } = await androidPhone('192.0.2.94');
  try {
    await signIn(context, g.url, 'dee@example.test', PASSWORD);
    await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'App' });
    await page.goto(`${g.url}/droid/app`);
    expect(await page.evaluate('navigator.userAgentData.platform')).toBe('Android');
    expect(await page.evaluate('typeof window.webkitSpeechRecognition')).toBe('function'); // Chrome has Web Speech…
    const { box, mic } = await openAsk(page);
    const sent = received.length;
    transcripts.push('Check the deploy.', 'Then merge it.', 'Stop listening.');
    await mic.tap();
    expect(await mic.getAttribute('aria-pressed')).toBe('true');
    await expect.poll(() => page.evaluate('window.__mic.live')).toBe(1);
    await speakFor(page, 900);
    await expect.poll(() => box.inputValue(), { timeout: 5_000 }).toBe('Check the deploy.');
    // A long pause to think: still one recorder, still listening, nothing started again (no tone).
    await page.waitForTimeout(3_000);
    await speakFor(page, 700);
    await expect.poll(() => box.inputValue(), { timeout: 5_000 }).toBe('Check the deploy. Then merge it.');
    expect(await page.evaluate('window.__mic.opened')).toBe(1);
    await shot(page, 'android-dictation', 'dialog.ask-dialog');
    await page.waitForTimeout(400);
    await speakFor(page, 600);
    await expect.poll(() => mic.getAttribute('aria-pressed'), { timeout: 5_000 }).toBe('false');
    await expect.poll(() => page.evaluate('window.__mic.live')).toBe(0);
    // …but not one Web Speech session was made, and the words came from the stubbed provider.
    expect(await page.evaluate('window.__speech.length')).toBe(0);
    expect(received.length - sent).toBe(3);
    expect(await page.locator('.toast').count()).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});

it('in the Android app, dictation goes through tavya\'s transcription too, never the phone\'s recognizer', async () => {
  const { user, organization } = await g.owner({ name: 'Eve', email: 'eve@example.test', password: PASSWORD, organization: 'Eden' });
  await startComputeTrial(g.store, organization.id, user.id);
  const { context, page, errors } = await androidPhone('192.0.2.95', { app: true });
  try {
    await signIn(context, g.url, 'eve@example.test', PASSWORD);
    await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Notes' });
    await page.goto(`${g.url}/eden/notes`);
    const { box, mic } = await openAsk(page);
    transcripts.push('Book the venue.');
    await mic.tap();
    await expect.poll(() => page.evaluate('window.__mic.live')).toBe(1);
    await speakFor(page, 800);
    await expect.poll(() => box.inputValue(), { timeout: 5_000 }).toBe('Book the venue.');
    await mic.tap();
    await expect.poll(() => page.evaluate('window.__mic.live')).toBe(0);
    expect(await page.evaluate('window.__plugin')).toEqual([]); // the plugin was never asked to listen
    // An app built before its manifest let the WebView record: the mic is refused
    // there, and the app's own recognizer goes on, unannounced (nothing was said yet).
    await page.evaluate(`navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('Permission denied', 'NotAllowedError'); }`);
    await mic.tap();
    await expect.poll(() => page.evaluate('window.__plugin.includes("start")')).toBe(true);
    expect(await mic.getAttribute('aria-pressed')).toBe('true');
    expect(await page.locator('.toast').count()).toBe(0);
    await mic.tap();
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});

it('on Android, out of credits: Web Speech takes over before a word is lost, said once, with Add credits', async () => {
  await g.owner({ name: 'Flo', email: 'flo@example.test', password: PASSWORD, organization: 'Flat' });
  const organization = (await g.store.listOrganizations()).find((entry) => entry.name === 'Flat')!;
  const { context, page, errors } = await androidPhone('192.0.2.96');
  try {
    await signIn(context, g.url, 'flo@example.test', PASSWORD);
    await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Site' });
    await page.goto(`${g.url}/flat/site`);
    const { box, mic } = await openAsk(page);
    const sent = received.length;
    await mic.tap();
    const notice = page.locator('.toast', { hasText: 'Out of credits: using your browser’s dictation.' });
    await expect.poll(() => notice.count()).toBe(1);
    expect(await notice.innerText()).not.toContain('Say your last words again');
    expect(await notice.locator('.toast-action').innerText()).toBe('Add credits');
    expect(await page.locator('.toast.err').count()).toBe(0);
    await shot(page, 'android-dictation-out-of-credit', 'body');
    // Web Speech listens on; the microphone the server's recorder opened is let go.
    expect(await page.evaluate('window.__speech.length')).toBe(1);
    expect(await page.evaluate('window.__speech[0].started')).toBe(true);
    await expect.poll(() => page.evaluate('window.__mic.live')).toBe(0);
    expect(await mic.getAttribute('aria-pressed')).toBe('true');
    await page.evaluate('window.__speech[0].hear("Pay the invoice")');
    expect(await box.inputValue()).toBe('Pay the invoice');
    await mic.tap();
    expect(await mic.getAttribute('aria-pressed')).toBe('false');
    expect(received).toHaveLength(sent); // nothing reached the provider
    expect(await notice.count()).toBe(1);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});

it('on Android, transcription down past its retries: Web Speech takes over, the lost phrase is asked for again, and the next tap starts with Web Speech', async () => {
  const { user, organization } = await g.owner({ name: 'Gus', email: 'gus@example.test', password: PASSWORD, organization: 'Gale' });
  await startComputeTrial(g.store, organization.id, user.id);
  const { context, page, errors } = await androidPhone('192.0.2.97');
  try {
    await signIn(context, g.url, 'gus@example.test', PASSWORD);
    await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Blog' });
    let failures = 0;
    await page.route('**/api/speech/transcriptions**', (route) => route.request().method() === 'POST'
      ? (failures++, route.fulfill({ status: 502, contentType: 'application/json', body: '{"error":"OpenRouter failed (502)"}' })) : route.continue());
    await page.goto(`${g.url}/gale/blog`);
    const { box, mic } = await openAsk(page);
    await mic.tap();
    await expect.poll(() => page.evaluate('window.__mic.live')).toBe(1);
    await speakFor(page, 800);
    const notice = page.locator('.toast', { hasText: 'Using your browser’s dictation for now. Say your last words again.' });
    await expect.poll(() => notice.count(), { timeout: 20_000 }).toBe(1);
    expect(failures).toBe(4);
    expect(await page.evaluate('window.__speech.length')).toBe(1);
    expect(await mic.getAttribute('aria-pressed')).toBe('true');
    await page.evaluate('window.__speech[0].hear("Publish the draft")');
    expect(await box.inputValue()).toBe('Publish the draft');
    await mic.tap();
    await mic.tap(); // the next session goes straight to Web Speech: no recorder, no lost words
    expect(await page.evaluate('window.__speech.length')).toBe(2);
    await page.waitForTimeout(300);
    expect(await page.evaluate('window.__mic.opened')).toBe(1);
    await mic.tap();
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 40_000);

it('desktop Chrome keeps Web Speech where tavya\'s transcription is available', async () => {
  const { user, organization } = await g.owner({ name: 'Hal', email: 'hal@example.test', password: PASSWORD, organization: 'Halo' });
  await startComputeTrial(g.store, organization.id, user.id);
  const { page, errors, context } = await openConsole(browser, { ip: '192.0.2.98', viewport: { width: 1280, height: 860 } });
  await context.addInitScript(fakeMicrophone, { webSpeech: true });
  try {
    await signIn(context, g.url, 'hal@example.test', PASSWORD);
    await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Docs' });
    await page.goto(`${g.url}/halo/docs`);
    await page.locator('#expand-task').click();
    const mic = page.locator('#tf-body [data-mic="prompt"]');
    await mic.click();
    expect(await page.evaluate('window.__speech.length')).toBe(1);
    expect(await page.evaluate('window.__mic.opened')).toBe(0);
    await mic.click();
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});

// How long after a phrase ends its words appear, on a phone as Lighthouse
// throttles one (4× slower CPU, 150 ms round trips, 1.6 Mb/s down, 750 kb/s
// up), the provider answering in 250 ms (AssemblyAI's p90 through OpenRouter,
// wiki features/push-and-voice § Which model). Split into: the pause that ends
// the phrase and its encoding (voice off → request sent), the request (sent →
// answered: upload, gateway, provider), and drawing (answered → in the field).
// Run: KARMAX_DICTATION_LATENCY=1 npx vitest run tests/server-dictation.browser.test.ts -t latency
// (writes benchmarks/results/dictation-latency-<date>.json)
it.runIf(process.env.KARMAX_DICTATION_LATENCY)('latency: end of a phrase to its words, on a throttled phone', async () => {
  const { user, organization } = await g.owner({ name: 'Ivy', email: 'ivy@example.test', password: PASSWORD, organization: 'Ivory' });
  await startComputeTrial(g.store, organization.id, user.id);
  const { context, page, errors } = await androidPhone('192.0.2.99');
  delayMs = 250;
  try {
    await signIn(context, g.url, 'ivy@example.test', PASSWORD);
    await consoleRequest(context, g.url, 'POST', `/api/organizations/${organization.id}/projects`, { name: 'Lab' });
    // The pause that ends a phrase, as shipped and shorter: app.js is served with SERVER_SPEECH.pauseMs set.
    let pauseMs = 0, served = 0;
    await page.route(/\/app\.js(\?|$)/, async (route) => {
      const response = await route.fetch();
      served++;
      await route.fulfill({ response, body: (await response.text()).replace(/pauseMs: \d+,/, `pauseMs: ${pauseMs},`) });
    });
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 150, downloadThroughput: 1.6e6 / 8, uploadThroughput: 750e3 / 8 });
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    const runs: Array<{ pauseMs: number; phrases: Array<{ cut: number; request: number; draw: number; total: number }> }> = [];
    for (const pause of [700, 500]) {
      pauseMs = pause;
      await page.goto(`${g.url}/ivory/lab`);
      const { mic } = await openAsk(page);
      expect(served).toBeGreaterThan(0);
      served = 0;
      await page.evaluate(() => {
        const w = globalThis as any;
        w.__shownAt = [];
        w.document.addEventListener('input', (event: any) => { if (event.target.closest?.('dialog.ask-dialog')) w.__shownAt.push(w.performance.now()); }, true);
      });
      await mic.tap();
      await expect.poll(() => page.evaluate('window.__mic.live')).toBe(1);
      const phrases = [];
      for (let i = 0; i < 6; i++) {
        transcripts.push(`Phrase ${i}.`);
        const shown = await page.evaluate('window.__shownAt.length') as number;
        await speakFor(page, 1_500);
        await expect.poll(() => page.evaluate('window.__shownAt.length'), { timeout: 10_000 }).toBeGreaterThan(shown);
        phrases.push(await page.evaluate(() => {
          const w = globalThis as any;
          const off = w.__voiceOffAt, shownAt = w.__shownAt.at(-1);
          const request = (w.performance.getEntriesByType('resource') as Array<{ name: string; startTime: number; responseEnd: number }>)
            .filter((entry) => entry.name.includes('/api/speech/transcriptions') && entry.startTime > off).at(0)!;
          return { cut: request.startTime - off, request: request.responseEnd - request.startTime, draw: shownAt - request.responseEnd, total: shownAt - off };
        }));
        await page.waitForTimeout(1_000);
      }
      await mic.tap();
      await expect.poll(() => page.evaluate('window.__mic.live')).toBe(0);
      runs.push({ pauseMs, phrases });
    }
    const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;
    const middle = (phrases: typeof runs[number]['phrases'], key: 'cut' | 'request' | 'draw' | 'total') => Math.round(median(phrases.map((phrase) => phrase[key])));
    const summary = runs.map(({ pauseMs, phrases }) => ({ pauseMs, cut: middle(phrases, 'cut'), request: middle(phrases, 'request'),
      draw: middle(phrases, 'draw'), total: middle(phrases, 'total'), max: Math.round(Math.max(...phrases.map((phrase) => phrase.total))) }));
    // benchmarks/results/dictation-latency-<date>.json: what the wiki's numbers come from.
    fs.writeFileSync(path.join('benchmarks', 'results', `dictation-latency-${new Date().toISOString().slice(0, 10)}.json`), `${JSON.stringify({
      profile: 'Pixel 7, Chrome 158 UA + client hints; CPU 4x slower; 150 ms RTT, 1.6 Mb/s down, 750 kb/s up', providerMs: 250,
      unit: 'ms, median of 6 phrases of 1.5 s; cut = voice off → request sent, request = sent → answered, draw = answered → in the field',
      summary, runs }, null, 2)}\n`);
    for (const run of summary) expect(run.total).toBeLessThan(run.pauseMs + 2_000);
    expect(errors).toEqual([]);
  } finally {
    delayMs = DELAY_MS;
    await context.close();
  }
}, 120_000);
