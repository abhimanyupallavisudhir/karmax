// A started task's Parameters page shows every field of its task form, with
// the value its run uses and where that value comes from (wiki
// features/task-parameters), end to end: real Temporal, worker, gateway and
// identity; a software-dev task its mock agent keeps waiting; the real console
// in Chromium. The owner could not tell whether a task (#1337) could open
// several pull requests: it inherited "Allow several branches per task" from
// its organization's Task defaults, and its page said nothing of it.
// KARMAX_SHOTS=<dir> also saves desktop and phone screenshots.
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
import { bootHarness, type Harness } from './helpers/harness.js';
import { IdentityService } from '../src/auth/identity.js';
import { findFreePortFrom } from '../src/util/ports.js';
import { taskPath } from '../src/domain/console-links.js';

const SHOTS = process.env.KARMAX_SHOTS;
let h: Harness, gateway: Awaited<ReturnType<Harness['startGateway']>>, identity: IdentityService, browser: Browser;
let url = '', cookie = '';

beforeAll(async () => {
  const port = await findFreePortFrom(49410);
  identity = await IdentityService.open(':memory:', { baseURL: `http://127.0.0.1:${port}` });
  h = await bootHarness('mock', undefined, { apiAuthorization: true });
  gateway = await h.startGateway({ identity, port });
  url = gateway.url;
  const setup = await fetch(`${url}/api/setup`, { method: 'POST', headers: { 'content-type': 'application/json', origin: url },
    body: JSON.stringify({ name: 'Ada', email: 'ada@example.test', password: 'correct horse battery staple' }) });
  expect(setup.status).toBe(200);
  cookie = setup.headers.get('set-cookie')!.match(/better-auth\.session_token=[^;]+/)![0];
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
}, 120_000);

afterAll(async () => {
  await browser?.close().catch(() => {});
  await gateway?.close();
  await h?.stop();
  await identity?.close();
});

const api = async (method: string, route: string, body?: unknown) => {
  const response = await fetch(`${url}${route}`, { method, headers: { cookie, origin: url, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${text}`);
  return text ? JSON.parse(text) : undefined;
};

async function openParameters(address: string, viewport: { width: number; height: number }): Promise<Page> {
  const context = await browser.newContext({ viewport, serviceWorkers: 'block' });
  const [name, value] = cookie.split('=');
  await context.addCookies([{ name: name!, value: value!, url }]);
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  await page.goto(`${url}${address}`);
  // The run's values have loaded once a source mark is drawn.
  await page.locator('#tp-params [data-row="multiPr"] .pf-src').waitFor();
  return page;
}

it('shows every task-form field with the value its run uses and where it comes from', async () => {
  const organization = (await api('GET', '/api/organizations'))[0];
  // A project with a repository: without one, a task ignores "Allow several
  // branches" and its Parameters leave it out (task #1351).
  const project = await h.store.createProject('Params', { repos: [await h.makeRepo('params')], defaultBase: 'main', defaultTarget: 'main' }, organization.id);
  // The organization allows several branches (as tavya's did on 2026-12-07) and
  // lets an external system land pull requests; the project hands a failing
  // command to the agent; the task names its own Responder.
  await api('PUT', `/api/organizations/${organization.id}/settings/__common__`, { values: { multiPr: true, landingAuthority: 'external' } });
  await api('PUT', `/api/settings/project/${project.id}/__common__`, { values: { onCommandFailure: 'agent' } });
  const task = await api('POST', `/api/projects/${project.id}/tasks`, { workflow: 'software-dev', title: 'Parameters page',
    params: { prompt: 'Look around\n@pause :: input -- Which one?', responder: { kind: 'human', audience: ['@creator'] } } });
  for (let i = 0; i < 120; i++) {
    const view = await api('GET', `/api/tasks/${task.id}`).catch(() => undefined);
    if (view?.waitingFor?.kind === 'human') break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  // Task defaults change after it started: its run keeps what it started with.
  await api('PUT', `/api/organizations/${organization.id}/settings/__common__`, { values: { multiPr: true, landingAuthority: 'karmax' } });

  const address = taskPath(task, project, organization, 'parameters');
  const page = await openParameters(address, { width: 1280, height: 900 });
  const row = (name: string) => page.locator(`#tp-params [data-row="${name}"]`).first();
  const source = async (name: string) => (await row(name).locator('.pf-src').first().textContent().catch(() => null))?.trim() ?? null;

  // Every field the task form has for software-dev: its declared task fields
  // (the per-repository branches only appear, as in the form, with several
  // repositories), its wiki context, triggers, authorized agent, co-ordinator and
  // long-running rows, and the Task defaults its run takes them from.
  const schema = (await api('GET', '/api/schema')).find((workflow: { name: string }) => workflow.name === 'software-dev');
  const formFields = schema.params.filter((field: { scopes: string[]; name: string }) => field.scopes.includes('task') && field.name !== 'repoBranches')
    .map((field: { name: string }) => field.name);
  for (const name of [...formFields, 'remote', 'landingAuthority', '__context', '__triggers', '__avatar', '__coordinator', 'longRunning'])
    expect(await row(name).count(), `${name} is on the page`).toBe(1);
  // Same order as the form: prompt, agent, Responder, Review route, Computer, then where it lands.
  const order = await page.locator('#tp-params [data-row]').evaluateAll((rows) => rows.map((element) => element.getAttribute('data-row')));
  const at = (name: string) => order.indexOf(name);
  expect(at('prompt')).toBeLessThan(at('agent:do'));
  expect(at('agent:do')).toBeLessThan(at('responder'));
  expect(at('responder')).toBeLessThan(at('confirm'));
  expect(at('confirm')).toBeLessThan(at('computer'));
  expect(at('computer')).toBeLessThan(at('command'));
  expect(at('command')).toBeLessThan(at('base'));
  expect(at('target')).toBeLessThan(at('multiPr'));
  expect(at('multiPr')).toBeLessThan(at('__triggers'));

  // Several branches: on, inherited from the organization, fixed once started.
  expect(await row('multiPr').locator('input[type="checkbox"]').isChecked()).toBe(true);
  expect(await row('multiPr').locator('input[type="checkbox"]').isDisabled()).toBe(true);
  expect(await source('multiPr')).toBe('from organization');
  expect(await row('multiPr').locator('.pf-lock').getAttribute('title')).toBe('Fixed once the task started');
  expect(await row('multiPr').locator('.pf-src').getAttribute('title')).toBe('Set in the organization’s Task defaults');
  // From the project's Task defaults.
  expect(await row('onCommandFailure').locator('select option:checked').textContent()).toBe('Hand it to the agent');
  expect(await source('onCommandFailure')).toBe('from project');
  // The run's value, though the organization changed it since.
  expect(await row('landingAuthority').locator('select option:checked').textContent()).toBe('External system');
  expect(await source('landingAuthority')).toBe('fixed at start');
  expect(await row('landingAuthority').locator('.pf-src').getAttribute('title')).toBe('Fixed when the task started. Task defaults now: tavya');
  // Built-in defaults; the task's own Responder has no mark.
  expect(await source('remote')).toBe('default');
  expect(await source('base')).toBe('default');
  expect(await source('responder')).toBeNull();
  expect(await row('command').locator('input').inputValue()).toBe('');
  // The wiki pages its agent reads, by default.
  expect(await row('__context').locator('.pc-chip').allTextContents()).toEqual(['[[proj:tag:default]]', '[[org:tag:default]]']);
  expect(await row('__triggers').textContent()).toContain('None');
  // Still changeable: no lock, saved with the rest.
  for (const name of ['agent:do', 'target', 'computer', 'responder', 'confirm', 'longRunning'])
    expect(await row(name).locator('.pf-lock').count(), `${name} stays editable`).toBe(0);
  // A tap on a mark says where it is set, with a link there.
  await row('multiPr').locator('.pf-src').click();
  const toast = page.locator('.toast').filter({ hasText: 'Task defaults' }).last();
  expect(await toast.locator('a.toast-action').getAttribute('href')).toBe(`/${organization.slug}/settings#settings-defaults`);

  if (SHOTS) {
    fs.mkdirSync(SHOTS, { recursive: true });
    // The page scrolls inside its own pane: tall windows show it whole.
    const desktop = await openParameters(address, { width: 1280, height: 2000 });
    await desktop.screenshot({ path: path.join(SHOTS, 'parameters-desktop.png') });
    const phone = await openParameters(address, { width: 390, height: 3400 });
    await phone.screenshot({ path: path.join(SHOTS, 'parameters-phone.png') });
  }
  await api('POST', `/api/tasks/${task.id}/cancel`, {}).catch(() => {});
}, 180_000);
