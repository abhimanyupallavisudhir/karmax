import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Browser, Page, Route } from 'playwright';
import { launchChromium, openConsole } from './helpers/browser.js';
import { projectFilesFixture } from './helpers/project-files-fixture.js';
import { materializeFileAttachments } from '../src/agent/files.js';
import { MemoryWorldProvider } from '../src/world/memory.js';
import type { Message } from '../src/domain/types.js';

// A file over a message's limits, attached in the console (wiki
// features/message-attachments): no cap is met. It uploads resumably into the
// project's Files (Attachments/<date>/<name>) with its chip's progress, the
// message carries a reference whose chip opens it in Files, and the agent's
// prompt names its path and size and how to fetch it, never its bytes. The
// new-task form and the message box, on a computer and a phone. Real Chromium,
// real gateway, real data repository; the workflow is a recorder, so the
// message checked is the one the agent would be given. Screens land in
// design/message-attachments/ when SHOTS=1.

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
let browser: Browser;
beforeAll(async () => { browser = await launchChromium(); });
afterAll(async () => { await browser?.close(); });
const shots = process.env.SHOTS === '1' ? path.join(import.meta.dirname, '..', 'design', 'message-attachments') : '';
const MiB = 1024 * 1024;

async function setup(device: { viewport: { width: number; height: number }; isMobile?: boolean; hasTouch?: boolean }) {
  const signals: Message[] = [];
  // The task's workflow: its view is the stored one; a message sent to it is recorded and shown, as the workflow would.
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
  const task = await store.createTask({ projectId: f.project.id, title: 'Edit the launch video', workflow: 'software-dev', workflowVersion: '1.27.0',
    params: { prompt: 'Edit the launch video.' } });
  await store.saveView(task.id, { taskId: task.id, title: task.title, workflow: 'software-dev', stage: 'do', status: 'waiting',
    waitingFor: { kind: 'human', summary: 'Needs input' }, state: {}, prs: [],
    messages: [{ id: 'm0', role: 'user', text: 'Edit the launch video.', ts: Date.now() - 60_000 },
      { id: 'a1', role: 'agent', text: 'Send me the raw footage.', ts: Date.now() - 30_000 }],
    actions: [{ name: 'followUp', kind: 'signal', label: 'Send', enabled: true }] } as never);
  const console = await openConsole(browser, device);
  cleanups.push(() => console.context.close());
  const { page } = console;
  await page.goto(`${f.server.url}/projects/site-builder`);
  await page.waitForURL(/\/site-builder/);
  const base = new URL(page.url()).pathname.replace(/\/$/, '');
  const local = fs.mkdtempSync(path.join(os.tmpdir(), 'message-attachments-'));
  cleanups.push(() => fs.rmSync(local, { recursive: true, force: true }));
  /** A file of `size` bytes, sparse: no disk spent on it. */
  const file = (name: string, size: number) => {
    const at = path.join(local, name);
    const fd = fs.openSync(at, 'w');
    fs.writeSync(fd, Buffer.from(`${name}\n`));
    fs.ftruncateSync(fd, size);
    fs.closeSync(fd);
    return at;
  };
  /** Holds every part after the first until `release()`, so a chip's progress can be seen. */
  const holdParts = async (target: Page) => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    let parts = 0;
    let reached!: () => void;
    const holding = new Promise<void>((resolve) => { reached = resolve; });
    await target.route('**/files/uploads/*', async (route: Route) => {
      if (route.request().method() === 'PATCH' && ++parts === 2) { reached(); await gate; }
      await route.continue().catch(() => undefined);
    });
    return { holding, release: () => open() };
  };
  const shoot = async (name: string) => {
    if (!shots) return;
    fs.mkdirSync(shots, { recursive: true });
    await page.screenshot({ path: path.join(shots, `${name}.png`) });
  };
  return { ...f, ...console, signals, task, base, file, holdParts, shoot };
}

/** The agent's prompt for these messages, as a turn assembles it. */
async function agentPrompt(messages: Message[]): Promise<{ text: string; root: string }> {
  const world = await new MemoryWorldProvider().create({ taskId: 'prompt', base: 'main' });
  cleanups.push(() => world.destroy());
  return { text: (await materializeFileAttachments(world, messages)).map((message) => message.text).join('\n\n'), root: world.handle.root };
}

for (const device of [
  { name: 'desktop', viewport: { width: 1280, height: 860 } },
  { name: 'phone', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true },
]) {
  it(`${device.name}: a file over 25 MB goes into the project's Files, and the message carries a reference the agent fetches`, async () => {
    const s = await setup(device);
    const { page, step } = s;
    const day = new Date().toISOString().slice(0, 10);
    const raw = s.file('raw footage.mov', 30 * MiB + 7);
    const notes = s.file('notes.txt', 200);

    await step('the message box: the large file’s chip shows its progress while it uploads into Files', async () => {
      await page.goto(`${s.server.url}${s.base}/tasks/${s.task.num}`);
      const input = page.locator('.followup-input');
      await input.waitFor();
      const parts = await s.holdParts(page);
      await page.locator('.followup-box input[type=file]').setInputFiles([raw, notes]);
      await parts.holding;
      const pending = page.locator('.followup-box .file-chip[data-upload]', { hasText: 'raw footage.mov' });
      await pending.waitFor();
      expect(await pending.locator('.file-chip-size').innerText()).toBe('30 MB');
      expect(Number(await pending.locator('[role="progressbar"]').getAttribute('aria-valuenow'))).toBeGreaterThan(0);
      await input.fill('Here is the raw footage, and my notes.');
      await s.shoot(`${device.name}-uploading`);
      // Send waits for it.
      await page.locator('.followup-send').click();
      await page.waitForTimeout(300);
      expect(s.signals).toEqual([]);
      parts.release();
    });

    let sent!: Message;
    await step('sent: the reference and the small file, the big one’s chip opening it in Files', async () => {
      await expect.poll(() => s.signals.length, { timeout: 60_000 }).toBe(1);
      sent = s.signals[0]!;
      expect(sent.text).toBe('Here is the raw footage, and my notes.');
      const [big, small] = sent.files!;
      expect(big).toMatchObject({ name: 'raw footage.mov', bytes: 30 * MiB + 7,
        data: { projectId: s.project.id, path: `Attachments/${day}/raw footage.mov` } });
      expect(small).toMatchObject({ name: 'notes.txt', bytes: 200 });
      expect(small!.data).toBeUndefined();
      // Its bytes are the file's, in Files, whole.
      const stored = Buffer.from(await (await s.get(big!.data!.path, await s.tokenFor(['repository:read', 'project:settings:read']), true)).arrayBuffer());
      expect(stored.equals(fs.readFileSync(raw))).toBe(true);
      const said = page.locator('.msg.user', { hasText: 'Here is the raw footage' });
      const chip = said.locator('a', { hasText: 'raw footage.mov' });
      await chip.waitFor();
      expect(decodeURIComponent(new URL(await chip.getAttribute('href') ?? '', s.server.url).pathname))
        .toMatch(new RegExp(`^/[^/]+/site-builder/files/Attachments/${day}/raw footage\\.mov$`));
      await said.scrollIntoViewIfNeeded();
      await s.shoot(`${device.name}-sent`);
      // Opened, it is the file in Files.
      await chip.click();
      await page.locator('.files-preview, .files-file, #files-body', { hasText: 'raw footage.mov' }).first().waitFor();
    });

    await step('the agent is told where it is, its size and how to fetch it, and is given only the small file', async () => {
      const big = sent.files![0]!;
      const { text, root } = await agentPrompt([sent]);
      expect(text).toContain(`Here is the raw footage, and my notes.\n\nAttached files (durable copies in the task world; inspect with normal tools):\n- notes.txt: ${root}/.karmax-injection/attachments/`);
      expect(text).toContain(`Attached files kept in the project's Files (too big to copy here with every message; fetch one only if you need it, with the command given; a cut-off fetch resumes when run again):\n- raw footage.mov: \`Attachments/${day}/raw footage.mov\` in project ${s.project.id} (30 MB, ${30 * MiB + 7} bytes, video/quicktime): \`${root}/.karmax-injection/bin/tavya-data get 'Attachments/${day}/raw footage.mov'\``);
      expect(fs.existsSync(path.join(root, '.karmax-injection/attachments', `${big.id}-raw footage.mov`))).toBe(false);
      expect(s.errors).toEqual([]);
    });

    await step('the new-task form: a large file is a reference there too, and the tip names no cap', async () => {
      await page.goto(`${s.server.url}${s.base}`);
      await page.locator(device.isMobile ? '#mobile-new-task, #expand-task' : '#expand-task').first().click();
      const prompt = page.locator('#tf-body textarea[data-field="prompt"]');
      await prompt.waitFor();
      await prompt.fill('Cut a trailer from this.');
      await page.locator('#tf-files').setInputFiles(raw);
      // Beside the first one sent today, under a free name.
      await page.locator('#tf-chips .file-chip:not([data-upload])', { hasText: 'raw footage (1).mov' }).waitFor({ timeout: 60_000 });
      expect(await page.locator('#tf-body .prompt-attach-row .info-dot, #tf-body .prompt-attach-row [title]').evaluateAll((tips) =>
        tips.map((tip) => tip.getAttribute('title') ?? '').join(' '))).not.toMatch(/25 MB|50 MB/);
      await page.locator('#tf-draft').click();
      await expect.poll(async () => (await s.store.listTasks(s.project.id)).find((task) => task.params?.prompt === 'Cut a trailer from this.')?.params?.files,
        { timeout: 15_000 }).toEqual([expect.objectContaining({ name: 'raw footage (1).mov', data: expect.objectContaining({ path: `Attachments/${day}/raw footage (1).mov` }) })]);
      expect(s.errors).toEqual([]);
    });
  }, 240_000);
}
