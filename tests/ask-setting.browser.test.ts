// Settings → Agents → Ask: its ⓘ says where the Ask tavya button sends what
// you type, and what each choice is (the owner, 2026-12-27, #1804): the CEO, a
// long-running coordinator; a quick task, a fast cheap assistant that answers
// and can start tasks (`create_task` is one of Ask's own tools, ASK_TOOL_NAMES).
// The real hosted gateway and console. Tapping the ⓘ (a phone has no hover)
// shows the same words, one line each; the Ask box's ⓘ says the same of the CEO.
//
// ASK_TIP_SHOTS=<dir> also saves the tip at desktop and phone width.
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright';
import { hostedGateway, launchChromium, signIn, type HostedGateway } from './helpers/browser.js';
import { ASK_TOOL_NAMES } from '../src/agent/computerless.js';

declare const getComputedStyle: (node: unknown) => { whiteSpace: string };
const SHOTS = process.env.ASK_TIP_SHOTS;
const TIP = [
  'Where the Ask tavya button sends what you type.',
  'CEO: your organization’s long-running coordinator. It can do any work and remembers every Ask.',
  'Quick task: a fast, cheap assistant that answers and can start tasks for you.',
].join('\n');

let browser: Browser, g: HostedGateway;
beforeAll(async () => { browser = await launchChromium(); g = await hostedGateway(); }, 60_000);
afterAll(async () => { await g?.close(); await browser?.close(); });

async function settings(viewport = { width: 1280, height: 860 }) {
  const phone = viewport.width < 600;
  const context = await browser.newContext({ viewport, ...(phone ? { isMobile: true, hasTouch: true, deviceScaleFactor: 2 } : {}) });
  await signIn(context, g.url, 'olive@example.com', 'correct horse battery staple');
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${g.url}/acme-labs/settings#settings-agents`);
  await page.locator('#organization-ask #ask-target').waitFor();
  return { context, page, errors };
}

async function shoot(page: Page, name: string) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.waitForTimeout(300);
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
}

it('says where Ask tavya sends what you type, and what the CEO and a quick task are', async () => {
  // What the tip claims of a quick task is what its agent can do.
  expect(ASK_TOOL_NAMES).toContain('create_task');
  const { organization } = await g.owner({ name: 'Olive Owner', email: 'olive@example.com', password: 'correct horse battery staple', organization: 'Acme Labs' });
  expect(organization.slug).toBe('acme-labs');

  const { context, page, errors } = await settings();
  const dot = page.locator('#organization-ask .setting-label .info-dot');
  expect(await page.locator('#organization-ask .setting-label').innerText()).toMatch(/^Ask/);
  // Only these words: no glossary sentence sending the reader back to Settings.
  expect(await dot.getAttribute('title')).toBe(TIP);
  expect(await dot.getAttribute('aria-label')).toBe(TIP);
  // Tapped, it shows the same words, one line each.
  await dot.click();
  const toast = page.locator('.toast .toast-text', { hasText: 'Where the Ask tavya button' });
  await toast.waitFor();
  expect(await toast.innerText()).toBe(TIP);
  expect(await toast.evaluate((node) => getComputedStyle(node).whiteSpace)).toBe('pre-line');
  await page.locator('#organization-ask').evaluate((row) => (row as unknown as { scrollIntoView(o: object): void }).scrollIntoView({ block: 'center' }));
  await shoot(page, 'ask-tip-desktop');

  // The Ask box's ⓘ says the same of the CEO.
  await page.keyboard.press('Escape');
  await page.locator('#rail-ask').click();
  const dialog = page.locator('dialog.ask-dialog');
  await dialog.waitFor();
  expect(await dialog.locator('.ask-where .info-dot').getAttribute('title'))
    .toBe('Goes to your organization’s CEO, its long-running coordinator. It remembers every Ask.');
  expect(errors).toEqual([]);
  await context.close();

  // At phone width the lines wrap inside the toast.
  const phone = await settings({ width: 390, height: 844 });
  await phone.page.locator('#organization-ask .setting-label .info-dot').tap();
  const phoneToast = phone.page.locator('.toast .toast-text', { hasText: 'Where the Ask tavya button' });
  await phoneToast.waitFor();
  const box = await phone.page.locator('.toast', { hasText: 'Where the Ask tavya button' }).boundingBox();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(391);
  await phone.page.locator('#organization-ask').evaluate((row) => (row as unknown as { scrollIntoView(o: object): void }).scrollIntoView({ block: 'center' }));
  await shoot(phone.page, 'ask-tip-phone');
  expect(phone.errors).toEqual([]);
  await phone.context.close();
}, 90_000);
