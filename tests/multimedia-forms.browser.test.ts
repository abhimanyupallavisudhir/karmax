import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { Browser } from 'playwright';
import { launchChromium, openConsole } from './helpers/browser.js';
import { projectFilesFixture } from './helpers/project-files-fixture.js';
import { materializeFileAttachments } from '../src/agent/files.js';
import { MemoryWorldProvider } from '../src/world/memory.js';
import { sniffMedia } from '../src/domain/media-sniff.js';
import type { Message } from '../src/domain/types.js';

// A form answered with a photo and a voice note reaches its agent (task #1693,
// wiki features/form-media § Answers): in the real console, on the real
// gateway, a photo is picked and a note recorded on Chromium's fake
// microphone; each uploads at once, typed by its bytes; the answer names their
// paths and what was said, and the turn that reads it finds both files at
// those paths in its world. The workflow is a recorder, so the message checked
// is the one the agent would be given. Only the speech-to-text service is
// stood in for (it is a vendor's).

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
let browser: Browser;
beforeAll(async () => { browser = await launchChromium({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] }); });
afterAll(async () => { await browser?.close(); });

/** A real PNG, 64×48, one colour. */
function png(): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf: Buffer) => { let c = 0xffffffff; for (const byte of buf) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(64, 0); ihdr.writeUInt32BE(48, 4); ihdr[8] = 8; ihdr[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(64 * 3, 0x80)]);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(Buffer.concat(Array(48).fill(row)))), chunk('IEND', Buffer.alloc(0))]);
}

const CLAIM = { title: 'Damaged parcel', fields: [{ name: 'photo', label: 'Photo of the box', type: 'photo' }, { name: 'note', label: 'What happened?', type: 'voice' }] };

it('a photo and a voice note reach the agent: at the paths the answer names, with what was said', async () => {
  const signals: Message[] = [];
  let store!: Awaited<ReturnType<typeof projectFilesFixture>>['store'];
  const client = { workflow: { getHandle: (id: string) => ({
    query: async (name: string) => name === 'view' ? (await store.getTask(id))?.lastView ?? [] : [],
    describe: async () => ({ runId: 'run', status: { name: 'RUNNING' } }),
    signal: async (_name: string, message: Message) => {
      signals.push(message);
      const view = (await store.getTask(id))!.lastView!;
      await store.saveView(id, { ...view, messages: [...view.messages, message] });
    },
  }) } };
  const f = await projectFilesFixture(cleanups, { client });
  store = f.store;
  const task = await store.createTask({ projectId: f.project.id, title: 'Parcel claim', workflow: 'software-dev', workflowVersion: '1.30.0',
    params: { prompt: 'File the claim for order 4417.' } });
  const ask = `The courier needs proof.\n\n\`\`\`form\n${JSON.stringify(CLAIM)}\n\`\`\``;
  await store.saveView(task.id, { taskId: task.id, title: task.title, workflow: 'software-dev', stage: 'do', status: 'waiting',
    waitingFor: { kind: 'human', summary: 'Needs input' }, state: {}, prs: [],
    messages: [{ id: 'm0', role: 'user', text: 'File the claim for order 4417.', ts: Date.now() - 60_000 },
      { id: 'ask-3', role: 'agent', text: ask, ts: Date.now() - 30_000, asks: true }],
    actions: [{ name: 'followUp', kind: 'signal', label: 'Send', enabled: true }] } as never);

  const { context, page, errors, step } = await openConsole(browser);
  cleanups.push(() => context.close());
  // tavya's own speech-to-text is the recognizer (the browser's needs Google's servers); its vendor is stood in for.
  await context.addInitScript({ content: 'delete window.webkitSpeechRecognition; delete window.SpeechRecognition;' });
  await page.route('**/api/meta', async (route) => route.fulfill({ response: await route.fetch(), json: { ...(await (await route.fetch()).json()), serverDictation: true } }));
  await page.route('**/api/speech/transcriptions**', (route) => route.fulfill({ json: route.request().method() === 'GET' ? { ready: true } : { text: 'The corner was crushed' } }));
  await page.goto(`${f.server.url}/projects/site-builder`);
  await page.waitForURL(/\/site-builder/);
  const base = new URL(page.url()).pathname.replace(/\/$/, '');
  await page.goto(`${f.server.url}${base}/tasks/${task.num}`);
  const form = page.locator('#ck-thread form.ask-form.live');

  await step('the photo uploads at once, checked by its bytes', async () => {
    await form.waitFor();
    // Text dressed as a photo is turned away by the server.
    await form.locator('input.ask-file').setInputFiles({ name: 'box.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('not a picture at all') });
    await page.locator('.toast.err', { hasText: 'This is not a photo' }).waitFor();
    await expect.poll(() => form.locator('.ask-file-chip').count()).toBe(0);
    await form.locator('input.ask-file').setInputFiles({ name: 'IMG_4417.JPG', mimeType: 'image/jpeg', buffer: png() });
    await form.locator('.ask-file-chip:not([data-state])', { hasText: 'IMG_4417.JPG' }).waitFor();
  });

  await step('the voice note records and is read as words', async () => {
    await form.locator('[data-voice="record"]').click();
    await form.locator('.ask-voice[data-state="recording"]').waitFor();
    await page.waitForTimeout(3000);
    await form.locator('[data-voice="stop"]').click();
    await expect.poll(() => form.locator('.ask-transcript').inputValue(), { timeout: 20_000 }).toContain('crushed');
    await form.locator('.ask-submit').click();
  });

  await step('the answer names the files and what was said; the turn finds them there', async () => {
    await expect.poll(() => signals.length, { timeout: 30_000 }).toBe(1);
    const sent = signals[0]!;
    expect(sent.text).toMatch(/^> Re: Question · form:ask-3:0 · asked /);
    expect(sent.text).toContain('- Photo of the box: .karmax-injection/answers/ask-3-0/photo.png');
    // Its transcript came through dictation: marked as said for the agent (wiki features/push-and-voice § Marked for agents).
    expect(sent.text).toMatch(/- What happened\?: \[narrated:\] “The corner was crushed” \(\.karmax-injection\/answers\/ask-3-0\/note\.webm, 0:0\d\)/);
    expect(sent.files!.map((file) => [file.name, file.mediaType, file.answer])).toEqual([
      ['photo.png', 'image/png', 'ask-3-0'], ['note.webm', 'audio/webm', 'ask-3-0']]);
    // As a turn assembles its prompt: each file written where the answer said.
    const world = await new MemoryWorldProvider().create({ taskId: task.id, base: 'main' });
    cleanups.push(() => world.destroy());
    const prompt = (await materializeFileAttachments(world, [sent])).map((message) => message.text).join('\n\n');
    const root = world.handle.root;
    expect(prompt).toContain(`- photo.png: ${root}/.karmax-injection/answers/ask-3-0/photo.png`);
    expect(prompt).toContain(`- note.webm: ${root}/.karmax-injection/answers/ask-3-0/note.webm`);
    expect(fs.readFileSync(path.join(root, '.karmax-injection/answers/ask-3-0/photo.png')).equals(png())).toBe(true);
    const voice = fs.readFileSync(path.join(root, '.karmax-injection/answers/ask-3-0/note.webm'));
    expect(sniffMedia(voice)).toMatchObject({ kind: 'audio', mediaType: 'audio/webm' });
    expect(errors).toEqual([]);
  });
}, 120_000);
