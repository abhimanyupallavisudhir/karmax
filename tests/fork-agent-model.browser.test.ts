import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { findFreePortFrom } from '../src/util/ports.js';
import { Gateway } from '../src/gateway/server.js';
import { Store } from '../src/store/db.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { AuthorizationService } from '../src/platform/authorization.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { WorldRegistry } from '../src/world/registry.js';
import { KarmaxApi } from '../src/platform/api.js';
import { seedProfiles } from '../src/agent/profiles.js';

/**
 * A fork starts on the agent it forks — its harness, model and effort — never
 * on the project's default (#1339: a fork of #1269, OpenCode running Gemini 4
 * Neon at xhigh, opened its form on Claude Opus 5.5 and stayed there until the
 * owner changed it). Every way of forking: the task page's Fork button, "Fork
 * from here" on the main agent's and on a called-in agent's message, and the
 * API with nothing named. The field holds the source's model from the first
 * paint on; a model no longer offered is replaced by the closest one, and the
 * form says so.
 */
const GEMINI = { provider: 'opencode', model: 'openrouter/google/gemini-4-neon', effort: 'xhigh' };
const GEMINI_REF = 'opencode:openrouter/google/gemini-4-neon:xhigh';
const CODEX = { provider: 'codex', model: 'gpt-6-sol', effort: 'high' };

describe('a fork opens on its source agent', () => {
  const T = Date.now() - 3_600_000;
  let dir: string;
  let priorHome: string | undefined;
  let store: Store;
  let api: KarmaxApi;
  let running: { url: string; close: () => Promise<void> };
  let browser: Browser;
  let page: Page;
  let projectId: string;
  let source: { id: string; num?: number | null };
  const errors: string[] = [];
  let pageAuth: string | undefined; // how this console signs its API calls

  beforeAll(async () => {
    priorHome = process.env.KARMAX_HOME;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fork-model-'));
    process.env.KARMAX_HOME = dir;
    store = await Store.create(':memory:');
    const tokens = new TokenAuthority(store);
    const authorization = await AuthorizationService.create(store);
    const worlds = new WorldRegistry();
    const project = await store.createProject('Forks');
    projectId = project.id;
    await seedProfiles(store, 'mock');
    const client = { workflow: { getHandle: () => ({ query: async () => [] }), start: async () => ({}) } } as any;
    api = new KarmaxApi({ store, tokens, worlds, client, authorization, taskQueue: 'test', contentDir: dir });
    source = await store.createTask({ projectId: project.id, title: 'Gemini source', workflow: 'software-dev', workflowVersion: '1.0.0',
      params: { prompt: 'Begin.', 'agent:do': GEMINI,
        _authorization: { level: 'maintainer', scope: 'projects', projectIds: [project.id], capabilities: [] } } });
    await store.saveView(source.id, { taskId: source.id, status: 'done', stage: 'done', branch: `tavya/${source.id}`, targetBranch: 'main',
      actions: [], state: {}, agents: { do: GEMINI },
      participants: [{ key: 'do', label: 'Agent', role: 'do', spec: GEMINI, state: 'idle', messages: 2 },
        { key: 'agent-1', label: 'Agent 1', role: 'agent', spec: CODEX, state: 'idle', messages: 1 }],
      messages: [
        { id: 'm0', role: 'user', text: 'Begin.', ts: T },
        { id: 'a1', role: 'agent', author: 'do', text: 'Gemini answered.', ts: T + 60_000, sourceActivity: { turnId: 't-a1', id: 'said-a1', attempt: 1 } },
        { id: 'u2', role: 'user', text: '@Agent 1 check it.', ts: T + 120_000, to: ['agent:agent-1'] },
        { id: 'b3', role: 'agent', author: 'agent-1', text: 'Codex checked.', ts: T + 180_000, sourceActivity: { turnId: 't-b3', id: 'said-b3', attempt: 1 } },
      ] } as any);
    await store.kvSet(`session:${source.id}:do`, 'ses_gemini');
    await store.kvSet(`sessionmeta:${source.id}:do`, JSON.stringify({ home: '', ...GEMINI }));
    await store.kvSet(`session:${source.id}:agent-1`, 'codex-thread');
    await store.kvSet(`sessionmeta:${source.id}:agent-1`, JSON.stringify({ home: '', ...CODEX }));
    await store.setTaskArchived(source.id, true);
    const gateway = await Gateway.create({ store, tokens, worlds, client, api, authorization, bus: new KarmaxBus(),
      contributions: new ContributionRegistry(), overlays: new Overlays(), taskQueue: 'test', staticDir: path.resolve('web'),
      agentInfo: { provider: 'mock', reason: 'fork model test' } });
    running = await gateway.listen(await findFreePortFrom(49015));
    browser = await chromium.launch({ headless: true });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await running?.close();
    await store?.close();
    if (priorHome === undefined) delete process.env.KARMAX_HOME;
    else process.env.KARMAX_HOME = priorHome;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Every value the main agent's model field shows, frame by frame from the
  // moment it exists: a flash of the default would be among them.
  const catalog = (opencode: unknown[]) => page.route('**/api/models?**', (route) => route.fulfill({ json: { providers: { opencode } } }));
  beforeEach(async () => {
    await page?.close();
    for (const draft of (await store.listTasks(projectId)).filter((t) => t.params.draft)) await store.deleteTask(draft.id);
    page = await browser.newPage();
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('request', (request) => { pageAuth = request.headers().authorization ?? pageAuth; });
    await page.addInitScript(`
      const seen = window.modelFieldSeen = [];
      const look = () => {
        const input = document.querySelector('#tf-body .agent-field[data-agent="do"] .af-ref');
        if (input && seen.at(-1) !== input.value) seen.push(input.value);
      };
      new MutationObserver(look).observe(document, { subtree: true, childList: true, attributes: true });
      const frame = () => { look(); requestAnimationFrame(frame); };
      requestAnimationFrame(frame);
    `);
    await catalog([{ id: GEMINI.model, displayName: 'Gemini 4 Neon', effort: ['low', 'medium', 'high', 'xhigh'] },
      { id: 'openrouter/google/gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', effort: ['low', 'medium', 'high', 'xhigh'] }]);
  });
  const field = () => page.locator('#tf-body .agent-field[data-agent="do"] .af-ref');
  const note = () => page.locator('#tf-body .agent-field[data-agent="do"] .af-model-note');
  const seen = () => page.evaluate('window.modelFieldSeen') as Promise<string[]>;
  const drafts = async () => (await store.listTasks(projectId)).filter((t) => t.params.draft);
  // KARMAX_SCREENSHOTS=<dir>: the form's agent block as people see it.
  const shot = async (name: string) => {
    if (!process.env.KARMAX_SCREENSHOTS) return;
    await page.waitForTimeout(400);
    await page.locator('#tf-body .agent-field[data-agent="do"]').screenshot({ path: path.join(process.env.KARMAX_SCREENSHOTS, name) });
  };
  const openSource = async () => {
    const models = page.waitForResponse((response) => response.url().includes('/api/models?'));
    await page.goto(`${running.url}/personal/forks/tasks/${source.num}`);
    await models;
    await page.locator('#ck-thread .msg-text').first().waitFor();
    await page.evaluate('window.modelFieldSeen.length = 0');
  };
  const forkButton = async () => {
    await openSource();
    await page.locator('#fork-task-agent').click();
    await page.locator('#tf-body .af-resume-chosen .af-resume-source').waitFor();
  };
  const forkAt = async (text: string) => {
    await openSource();
    const row = page.locator('#ck-thread .msg', { hasText: text });
    await row.hover();
    const made = page.waitForResponse((response) => response.url().endsWith('/fork-agent'));
    await row.locator('.msg-fork').click();
    await page.locator('.fork-menu').getByRole('menuitem', { name: 'New task' }).click();
    const draft = await (await made).json();
    await field().waitFor();
    return draft;
  };

  it("the task page's Fork button (how #1269 was forked): Gemini at xhigh from the first frame, never Claude", async () => {
    await forkButton();
    expect(await field().inputValue()).toBe(GEMINI_REF);
    expect(await seen()).toEqual([GEMINI_REF]);
    expect(await note().count()).toBe(0);
    expect(await page.locator('#tf-body .agent-field[data-agent="do"] .mf-face').innerText()).toMatch(/OpenCode[\s\S]*Gemini 4 Neon[\s\S]*xhigh/);
    await shot('fork-button-model.png');
    // It stays the person's to change: a cross-provider fork is still allowed.
    await page.locator('#tf-body textarea[data-field="prompt"]').fill('carry on');
    await field().fill('codex:gpt-6-sol:high');
    await field().press('Enter');
    await expect.poll(async () => (await drafts())[0]?.params['agent:do'], { timeout: 10_000 })
      .toMatchObject({ provider: 'codex', model: 'gpt-6-sol', effort: 'high', resumeFrom: { taskId: source.id, role: 'do' } });
    expect(errors).toEqual([]);
  });

  it('a pick in the form takes the picked agent, and clearing the source gives the field back', async () => {
    await forkButton();
    // Cleared, the source takes its model along: the field holds the agent it inherits.
    await page.locator('#tf-body .agent-field[data-agent="do"] .af-resume-clear').click();
    expect(await field().inputValue()).not.toContain('gemini');
    // Picked again in the form: the source's agent at once.
    await page.locator('#tf-body .agent-field[data-agent="do"] .af-resume-pick').click();
    await page.locator('#pk-search').fill('Gemini source');
    const row = page.locator('.pick-row', { hasText: 'Gemini source' }).first();
    await row.click();
    await page.locator('.pick-row[data-role="do"]').first().click();
    await page.locator('#tf-body .af-resume-chosen .af-resume-source').waitFor();
    await expect.poll(() => field().inputValue()).toBe(GEMINI_REF);
    expect(errors).toEqual([]);
  });

  it("Fork from here at the main agent's reply: that turn's agent, and the source's grants as the Fork button brings them", async () => {
    const draft = await forkAt('Gemini answered.');
    expect(draft.params['agent:do']).toMatchObject({ ...GEMINI, resumeFrom: { taskId: source.id, role: 'do', at: 'a1' } });
    expect(await field().inputValue()).toBe(GEMINI_REF);
    expect(await seen()).toEqual([GEMINI_REF]);
    const reauthorize = page.locator('#tf-body .af-resume-chosen .af-resume-reauthorize');
    expect(await reauthorize.isChecked()).toBe(true);
    expect(await page.locator('#tf-authorization .authz-level-select').inputValue()).toBe('maintainer');
    await expect.poll(async () => (await store.getTask(draft.id))?.params._authorization, { timeout: 10_000 })
      .toMatchObject({ level: 'maintainer' });
    expect(errors).toEqual([]);
  });

  it("Fork from here at a called-in agent's message (Agent 1): that agent, on its own harness", async () => {
    const draft = await forkAt('Codex checked.');
    expect(draft.params['agent:do']).toMatchObject({ ...CODEX, resumeFrom: { taskId: source.id, role: 'agent-1', at: 'b3' } });
    expect(await field().inputValue()).toBe('codex:gpt-6-sol:high');
    expect(await seen()).toEqual(['codex:gpt-6-sol:high']);
    expect(errors).toEqual([]);
  });

  it('a model this organization no longer has: the closest one, said plainly', async () => {
    await page.unroute('**/api/models?**');
    await catalog([{ id: 'openrouter/google/gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', effort: ['low', 'medium', 'high'] },
      { id: 'openrouter/openai/gpt-6.2-sol', displayName: 'GPT-6.2 Sol', effort: ['low', 'medium', 'high', 'xhigh', 'max'] }]);
    await forkButton();
    expect(await field().inputValue()).toBe('opencode:openrouter/google/gemini-4-hydrogen:high');
    expect(await seen()).toEqual(['opencode:openrouter/google/gemini-4-hydrogen:high']);
    expect(await note().innerText()).toBe('Gemini 4 Neon isn’t available here, so this fork uses Gemini 4 Hydrogen · high.');
    await shot('fork-model-unavailable.png');
    // Changed by hand, the note has nothing more to say.
    await field().fill('codex:gpt-6-sol:high');
    await field().press('Enter');
    expect(await note().count()).toBe(0);
    expect(errors).toEqual([]);
  });

  it('the API and CLI (fork-agent, a task naming only its source): the source agent is stored', async () => {
    await openSource();
    // As this console calls the API (`tavya fork` and fork_agent call the same routes).
    const call = (route: string, body: object) => page.evaluate(async ({ route, body, auth }) => {
      const res = await fetch(route, { method: 'POST', headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) }, body: JSON.stringify(body) });
      return { status: res.status, json: await res.json() as any };
    }, { route, body, auth: pageAuth });
    const fork = async (body: object) => {
      const made = await call(`/api/tasks/${source.id}/fork-agent`, { draft: true, ...body });
      expect(made.status, JSON.stringify(made.json)).toBe(200);
      return made.json.params['agent:do'];
    };
    expect(await fork({})).toEqual({ ...GEMINI, resumeFrom: { taskId: source.id, role: 'do' } });
    expect(await fork({ role: 'agent-1' })).toMatchObject({ ...CODEX, resumeFrom: { taskId: source.id, role: 'agent-1' } });
    // A caller's own choice still wins; an effort alone keeps the source's model.
    expect(await fork({ provider: 'claude' })).toEqual({ provider: 'claude', resumeFrom: { taskId: source.id, role: 'do' } });
    expect(await fork({ effort: 'high' })).toMatchObject({ ...GEMINI, effort: 'high' });
    // A task created with only a source (POST /api/tasks, create_task).
    const raw = await call(`/api/projects/${projectId}/tasks`, { workflow: 'software-dev', draft: true,
      params: { prompt: 'Go on.', 'agent:do': { resumeFrom: { taskId: source.id, role: 'do' } } } });
    expect(raw.status, JSON.stringify(raw.json)).toBe(200);
    expect(raw.json.params['agent:do']).toEqual({ ...GEMINI, resumeFrom: { taskId: source.id, role: 'do' } });
  });
});
