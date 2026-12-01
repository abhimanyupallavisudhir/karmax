// Ask by someone who may not create tasks across the organization (wiki
// features/computerless-tasks § Ask): it goes to a project of their own as a
// quick task, and what they attach is uploaded there, where it can be read.
// (The other Ask journeys: tests/computerless.browser.test.ts.)
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import { organizationScope, projectScope } from '../src/platform/authorization.js';
import { policyVersions } from '../src/launch/legal.js';
import { hostedOnboardingKey } from '../src/gateway/hosted-onboarding.js';
import { hostedGateway, launchChromium, openConsole, signIn, type HostedGateway } from './helpers/browser.js';

let browser: Browser, g: HostedGateway;
const PASSWORD = 'correct horse battery staple 42';

beforeAll(async () => {
  browser = await launchChromium();
  g = await hostedGateway();
}, 60_000);
afterAll(async () => { await g?.close(); await browser?.close(); });

it('a person who works on one project asks there: the file they attach is uploaded there and goes with the question', async () => {
  const { organization } = await g.owner({ name: 'Ada', email: 'ada@example.test', password: PASSWORD, organization: 'Shops Inc' });
  await g.store.ensureOrganizationCoordinatorProject(organization.id);
  const shop = await g.store.createProject('Shop', {}, organization.id);
  await g.store.setOrganizationPlan(organization.id, 'team');
  const member = await g.identity.createUser({ name: 'Mo', email: 'mo@example.test', password: PASSWORD });
  await g.store.setOrganizationMembership(organization.id, member.id, 'member');
  await g.authorization.grant('system:test', { principalId: `user:${member.id}`, scopeKey: organizationScope(organization.id), profileId: 'viewer' });
  await g.authorization.grant('system:test', { principalId: `user:${member.id}`, scopeKey: projectScope(shop.id), profileId: 'developer' });
  await g.store.recordPolicyAcceptance({ userId: member.id, context: 'signup', versions: policyVersions('signup') });
  await g.store.kvSet(hostedOnboardingKey(member.id, organization.id), JSON.stringify({ display: 'closed' }));

  const { page, errors, step, context } = await openConsole(browser, { ip: '192.0.2.91', viewport: { width: 1280, height: 900 } });
  try {
    await signIn(context, g.url, 'mo@example.test', PASSWORD);
    await page.goto(`${g.url}/${organization.slug}/shop`);
    const dialog = page.locator('dialog.ask-dialog[open]');
    await step('the file uploads into their project', async () => {
      await page.locator('#rail-ask').click();
      await dialog.waitFor();
      const uploaded = page.waitForRequest((request) => request.method() === 'POST' && new URL(request.url()).pathname === '/api/files');
      await dialog.locator('input[type="file"]').setInputFiles({ name: 'stock.csv', mimeType: 'text/csv', buffer: Buffer.from('sku,count\nA1,3\n') });
      expect(new URL((await uploaded).url()).searchParams.get('projectId')).toBe(shop.id);
      await dialog.locator('.file-chip:not([data-upload])', { hasText: 'stock.csv' }).waitFor();
    });
    await step('the question is a quick task there, carrying the file', async () => {
      // (No engine here to start it: what reaches the server is the point.)
      const asked = page.waitForRequest((request) => request.method() === 'POST' && /\/api\/(organizations|projects)\/[^/]+\/(ask|tasks)$/.test(new URL(request.url()).pathname));
      await dialog.locator('textarea').fill('What is low on stock?');
      await dialog.locator('textarea').press('ControlOrMeta+Enter');
      const request = await asked;
      expect(new URL(request.url()).pathname).toBe(`/api/projects/${shop.id}/tasks`);
      expect(request.postDataJSON()).toMatchObject({ ownAuthority: true, params: { prompt: 'What is low on stock?', computer: { provider: 'none' },
        files: [expect.objectContaining({ name: 'stock.csv', mediaType: 'text/csv' })] } });
    });
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
}, 120_000);
