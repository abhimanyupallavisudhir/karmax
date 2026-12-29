import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { Browser } from 'playwright';
import { bootHarness, type Harness } from './helpers/harness.js';
import { consoleRequest, launchChromium, openConsole } from './helpers/browser.js';

/**
 * Files an agent attaches to the tasks it creates, end to end (wiki
 * features/message-attachments § Agents attach files): a (mock) agent makes a
 * real PDF and PNG in its world and creates a task with create_task and a
 * sub-task with create_sub_task, giving `files`. Each new task's first turn is
 * handed them as a person's are (its model gets the picture as a picture; the
 * PDF's path is in its message, copied into its world), and the console shows
 * them on the new task exactly as on one a person made. Real Temporal, worker,
 * gateway, store and console; only the model is the mock. SHOTS=1 writes the
 * screens to design/agent-attachments/.
 */
const shots = process.env.SHOTS === '1' ? path.join(import.meta.dirname, '..', 'design', 'agent-attachments') : '';

describe('an agent attaching files to the tasks it creates (real Temporal + gateway, mock agent)', () => {
  let h: Harness;
  let url: string;
  let browser: Browser;
  const previous = process.env.KARMAX_GATEWAY_URL;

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
    if (previous === undefined) delete process.env.KARMAX_GATEWAY_URL; else process.env.KARMAX_GATEWAY_URL = previous;
  });

  it('hands the new task’s first turn the picture and the PDF, and shows them on it as on a person’s task', async () => {
    const repo = await h.makeRepo('agent-attachments');
    const { page, errors, step, context } = await openConsole(browser, { viewport: { width: 1280, height: 860 } });
    try {
      // The evidence the agent makes: a chart (a real PNG) and a one-page report (a real PDF), drawn by the browser.
      const draw = await context.newPage();
      await draw.setViewportSize({ width: 480, height: 300 });
      await draw.setContent(`<body style="margin:0;font:600 18px system-ui;background:#fff"><div style="padding:20px 24px">Sign-ups per week</div>
        <svg width="480" height="230" viewBox="0 0 480 230">${[60, 95, 80, 140, 170, 210].map((value, i) =>
          `<rect x="${32 + i * 72}" y="${210 - value}" width="44" height="${value}" rx="4" fill="#3b6fd8"/>`).join('')}
          <line x1="20" y1="210" x2="460" y2="210" stroke="#999"/></svg></body>`);
      const chart = await draw.screenshot({ type: 'png' });
      await draw.setContent('<body style="font:16px Georgia;padding:48px"><h1>Q4 sign-ups</h1><p>Sign-ups grew every week but one.</p></body>');
      const report = await draw.pdf({ format: 'A5' });
      await draw.close();
      const write = (file: string, bytes: Buffer) => `@run mkdir -p $(dirname ${file}) && printf %s ${bytes.toString('base64')} | base64 -d > ${file}`;

      const project = await consoleRequest(context, url, 'POST', '/api/projects', { name: 'Agent attachments',
        config: { repos: [repo], defaultBase: 'main', defaultTarget: 'main', openGithubPr: false } });
      // The new tasks' own agents report what they were handed: the message's text (its files named in it) and its pictures.
      const childPrompt = 'Read the chart and the report.\n@heardlast\n@heardimages\n@pause :: input -- Anything else?';
      const prompt = [
        write('chart.png', chart), write('evidence/q4-report.pdf', report),
        `@tool create_task ${JSON.stringify({ project_id: project.id, title: 'Summarise the Q4 evidence', prompt: childPrompt,
          params: { 'agent:do': { provider: 'mock' } }, files: ['chart.png', 'evidence/q4-report.pdf'] })}`,
        `@tool create_sub_task ${JSON.stringify({ title: 'Check the chart', prompt: childPrompt, params: { agent_do: { provider: 'mock' } }, files: ['chart.png'] })}`,
        '@pause :: input -- Waiting on the summary.',
      ].join('\n');
      const created = await consoleRequest(context, url, 'POST', `/api/projects/${project.id}/tasks`, { workflow: 'software-dev', title: 'Collect the Q4 evidence',
        params: { 'agent:do': { provider: 'mock' }, prompt } });
      const parentId = created.id ?? created.taskId;

      const childOf = async (title: string) => (await h.store.listTasks(project.id)).find((task) => task.title === title);
      const summary = await step('create_task makes the task', () => expect.poll(() => childOf('Summarise the Q4 evidence'), { timeout: 60_000 }).toBeTruthy()
        .then(() => childOf('Summarise the Q4 evidence')));
      const sub = await step('create_sub_task makes the sub-task when the turn ends', () => expect.poll(() => childOf('Check the chart'), { timeout: 60_000 }).toBeTruthy()
        .then(() => childOf('Check the chart')));
      expect(sub!.parentTaskId).toBe(parentId);
      expect(summary!.parentTaskId).toBeFalsy();

      for (const [task, files] of [[summary!, ['chart.png', 'q4-report.pdf']], [sub!, ['chart.png']]] as Array<[NonNullable<typeof summary>, string[]]>) {
        // Its record carries them as a person-created task's does: the picture an image, the PDF a file.
        const images = task.params.images as Array<{ id: string; mediaType: string; bytes: number }>;
        const attached = (task.params.files ?? []) as Array<{ name: string; mediaType: string; bytes: number }>;
        expect(images).toEqual([expect.objectContaining({ mediaType: 'image/png', bytes: chart.length })]);
        expect(attached.map((file) => [file.name, file.mediaType])).toEqual(files.includes('q4-report.pdf') ? [['q4-report.pdf', 'application/pdf']] : []);
        // Its first turn is handed them: the picture to its model as a picture, the PDF copied into its world, its path in the message.
        // (It asks the agent that made it: a sub-task its parent, a created task its creator's agent.)
        await step(`${task.title}: its first turn hears them`, () => expect.poll(async () => (await h.store.getTask(task.id))?.lastView?.waitingFor?.kind,
          { timeout: 60_000 }).toMatch(/^(human|parent)$/));
        const view = (await h.store.getTask(task.id))!.lastView!;
        const said = view.messages.filter((message) => message.role === 'agent').map((message) => message.text).join('\n');
        expect(said).toContain(`heard images: image/png ${images[0]!.id}`);
        if (files.includes('q4-report.pdf')) expect(said).toMatch(/- q4-report\.pdf: \S+\/\.karmax-injection\/attachments\/[a-f0-9]{64}-q4-report\.pdf \(application\/pdf, \d+ bytes\)/);
        expect(view.messages[0]).toMatchObject({ role: 'user', images: [expect.objectContaining({ id: images[0]!.id })] });
      }

      // The console shows them on the new task as on one a person made: the picture in its first message, the PDF as a file chip.
      const address = await consoleRequest(context, url, 'GET', `/api/tasks/${summary!.id}/address`);
      await step('open the task the agent created', () => page.goto(`${url}${address.path}`));
      const first = page.locator('.msg.user').first();
      await step('its picture shows', () => first.locator('.msg-images img').waitFor());
      await expect.poll(() => first.locator('.msg-images img').evaluate((img) => (img as unknown as { complete: boolean; naturalWidth: number }).complete && (img as unknown as { naturalWidth: number }).naturalWidth)).toBe(480);
      await step('its PDF is a file chip', () => first.locator('.msg-files').getByText('q4-report.pdf').waitFor());
      if (shots) {
        fs.mkdirSync(shots, { recursive: true });
        await page.locator('.msg').first().evaluate((element) => element.scrollIntoView({ block: 'start' }));
        await page.screenshot({ path: path.join(shots, 'agent-created-task.png') });
        await first.screenshot({ path: path.join(shots, 'agent-created-task-message.png') });
      }
      expect(errors).toEqual([]);
    } finally {
      await context.close();
    }
  }, 240_000);
});
