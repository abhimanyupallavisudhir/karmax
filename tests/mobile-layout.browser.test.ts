// The console on a phone: nothing runs off the side of the page, no model's
// name is cut off, and an open organization list stays on top of the links
// beneath it — against a real hosted gateway holding the invented demo
// organization (Harbor Studio, tests/helpers/demo-organization.ts).
//
// Without KARMAX_MOBILE_AUDIT it walks the main views once at 360 px and fails
// on page-level horizontal scroll, on a model name the picker cuts off, and on
// an organization list the keyboard closes or covers. With it, the audit:
//   KARMAX_MOBILE_AUDIT=/tmp/mobile-audit npx vitest run tests/mobile-layout.browser.test.ts
// walks every view at 360 and 390 px in light and dark, writes a screenshot of
// each and report.json / report.md listing what it finds: horizontal overflow
// (the page's, and elements cut off at the screen's edge), text clipped with an
// ellipsis whose full text is nowhere to read, controls something else covers,
// and tap targets under 40 px.
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser, BrowserContext, Page } from 'playwright';
import { hostedGateway, launchChromium, type HostedGateway } from './helpers/browser.js';
import { DEMO, seedDemoOrganization, type DemoOrganization } from './helpers/demo-organization.js';
import { paintedAndStill, serveDemoFiles } from './helpers/demo-console.js';

// Page-side code below runs in the browser; the test project has no DOM types.
declare const document: any, getComputedStyle: any, innerWidth: number, innerHeight: number;
type Element = any;

const OUT = process.env.KARMAX_MOBILE_AUDIT ? path.resolve(process.env.KARMAX_MOBILE_AUDIT) : '';
const WIDTHS = OUT ? [360, 390] : [360];
const THEMES: Array<'light' | 'dark'> = OUT ? ['light', 'dark'] : ['light'];
const HEIGHT = 760;

let browser: Browser, g: HostedGateway, demo: DemoOrganization, seeded: BrowserContext;
const taskIds: Record<string, string> = {};

const ANALYTICS = 'Which analytics provider should we use?';
const CHECKOUT = 'Fix the flaky checkout test';
const OFFSITE = 'Book the team offsite in Lisbon, under €4,000';

/** A task's address by its title. */
const taskPath = (project: string, title: string, tab = '') =>
  `/${DEMO.slug}/${demo.projects[project]!.slug}/tasks/${demo.tasks[title]}${tab ? `/${tab}` : ''}`;

beforeAll(async () => {
  browser = await launchChromium();
  g = await hostedGateway();
  seeded = await browser.newContext();
  demo = await seedDemoOrganization(g, seeded);
  for (const project of Object.values(demo.projects))
    for (const task of await g.store.listTasks(project.id)) taskIds[task.title] = task.id;
  // What a phone has to fit besides plain prose: a table, a long code line, a long link, a form.
  const analytics = taskIds[ANALYTICS]!;
  const now = Date.now();
  await g.store.saveView(analytics, { taskId: analytics, title: ANALYTICS, workflow: 'software-dev', stage: 'do', status: 'waiting',
    waitingFor: { kind: 'human', audience: ['@creator'] }, state: {}, updatedAt: now,
    actions: [{ name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true, args: [{ name: 'text', type: 'text', label: 'Message', required: true }] }],
    participants: [{ key: 'do', label: 'Agent', role: 'do', state: 'idle', messages: 2 }],
    messages: [{ id: 'm0', role: 'user', text: ANALYTICS, ts: now - 30 * 60_000 },
    { id: 'a1', role: 'agent', ts: now - 5 * 60_000, text: 'I compared three for the shop: Plausible, PostHog and Simple Analytics.' },
    { id: 'a2', role: 'agent', ts: Date.now() - 60_000, text: [
      'Pricing at our traffic (about 180k page views a month):',
      '',
      '| Provider | Plan | Monthly price | Cookie banner needed | Data stored in |',
      '|---|---|---|---|---|',
      '| Plausible | Growth 200k | €19 | No | Germany (Hetzner) |',
      '| PostHog | Free tier | €0 | Yes | United States or Frankfurt |',
      '| Simple Analytics | Starter | €15 | No | Netherlands |',
      '',
      '```sh',
      'curl -X POST https://plausible.io/api/event -H "User-Agent: Mozilla/5.0" -H "Content-Type: application/json" --data \'{"name":"pageview","url":"https://shop.harbor.example/products/linen-shirt","domain":"shop.harbor.example"}\'',
      '```',
      '',
      'Their docs: https://plausible.io/docs/events-api-reference-and-integrations-with-very-long-paths/and-more',
      '',
      '```form',
      JSON.stringify({ title: 'Analytics provider', fields: [
        { name: 'provider', label: 'Which provider?', type: 'choice', options: ['Plausible', 'PostHog', 'Simple Analytics'] },
        { name: 'note', label: 'Anything else?', type: 'paragraph', optional: true }] }),
      '```',
    ].join('\n') }] } as any);
  // A Status card with every section.
  // Written by the task's agent, as its card is.
  const offsite = taskIds[OFFSITE]!;
  const caps = ['task:read', 'task:conversation:message'] as any;
  const agent = (await g.tokens.mint({ taskId: offsite, profileId: 'do', role: 'do', principal: `task-agent:${offsite}`,
    projectId: demo.projects.Operations!.id, ceiling: caps, grantorCaps: caps } as any)).token;
  const status = async (title: string, item: Record<string, unknown>) => {
    const response = await seeded.request.post(`${g.url}/api/tasks/${taskIds[title]}/status`, { data: item, headers: { authorization: `Bearer ${agent}` } });
    if (!response.ok()) throw new Error(`status ${item.id}: HTTP ${response.status()} ${await response.text()}`);
  };
  await status(OFFSITE, { id: 'venue', section: 'work', title: 'Book the Lisbon venue for 14–16 May', status: 'working', body: 'Holding the quote until Friday.' });
  await status(OFFSITE, { id: 'flights', section: 'work', title: 'Flights for twelve people', status: 'todo' });
  await status(OFFSITE, { id: 'budget', section: 'answers', title: 'Does it fit the €4,000 budget?', body: 'Yes: €3,640 all in, €360 to spare.' });
  await status(OFFSITE, { id: 'catering', section: 'info', title: 'Catering is included', body: 'Breakfast and lunch each day; dinners are not.' });
  await status(OFFSITE, { id: 'card', section: 'you', title: 'Add the company card to the venue’s portal', body: 'Sign in at the venue’s portal and add the card ending 4242.' });
}, 90_000);
afterAll(async () => { await seeded?.close(); await g?.close(); await browser?.close(); });

/** A phone signed in as the demo organization's owner (or, `desktop`, a computer's window). */
async function phone(width: number, theme: 'light' | 'dark' = 'light', desktop = false) {
  const context = await browser.newContext({ viewport: { width, height: desktop ? 800 : HEIGHT }, deviceScaleFactor: desktop ? 1 : 2,
    isMobile: !desktop, hasTouch: !desktop,
    serviceWorkers: 'block', colorScheme: theme, storageState: await seeded.storageState(), locale: 'en-US', timezoneId: 'Europe/Lisbon' });
  context.setDefaultTimeout(15_000);
  // Address confirmed, nothing waiting on setup: the banners a new account sees are not what is audited.
  await context.route('**/api/session', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), emailDelivery: false } });
  });
  await context.route('**/api/projects/*/readiness?*', (route) => route.fulfill({ json: {} }));
  await context.route('**/api/tasks/*/resources/inventory', (route) => route.fulfill({ json: { entries: [] } }));
  await context.route('**/api/tasks/*/resources?*', (route) => route.fulfill({ json: [] }));
  await serveDemoFiles(context, demo.projects.Research!.id);
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  return { context, page, errors };
}

const go = async (page: Page, route: string, ready: string) => {
  await page.goto(`${g.url}${route}`);
  await page.locator(ready).first().waitFor();
};
const openDrawer = async (page: Page) => {
  if (!await page.locator('#mobile-menu').isVisible()) return; // a computer's sidebar is always there
  await page.locator('#mobile-menu').click();
  await page.locator('#rail.mobile-open').waitFor();
  await paintedAndStill(page);
};
const openTaskForm = async (page: Page) => {
  await go(page, `/${DEMO.slug}/website`, '.task-row, [data-task-id]');
  await openDrawer(page);
  await page.locator('#rail-new-task').click();
  await page.locator('.task-form-page .model-field').first().waitFor();
  // Every folded part of the form open: its agent, computer, data and triggers.
  await page.evaluate(() => document.querySelectorAll('.task-form-page details:not([open])').forEach((d: any) => { d.open = true; }));
};

/** Each view: get the page to it; the inspection and the shot follow. */
const VIEWS: Record<string, (page: Page) => Promise<void>> = {
  'for-me': (page) => go(page, `/${DEMO.slug}`, '.task-row, [data-task-id]'),
  'task-list': (page) => go(page, `/${DEMO.slug}/website`, '.task-row, [data-task-id]'),
  'task-conversation': (page) => go(page, taskPath('Website', ANALYTICS), '.followup-box'),
  'task-composer-typing': async (page) => {
    await go(page, taskPath('Website', ANALYTICS), '.followup-box .followup-input');
    await page.locator('.followup-box .followup-input').first().fill('Plausible please — and keep the cookie banner off on every page of the shop, including checkout.');
  },
  'task-review': (page) => go(page, taskPath('Website', CHECKOUT), '.review-card, .tp-content'),
  'task-status': (page) => go(page, taskPath('Operations', OFFSITE, 'status'), '.todo-item, .status-card, .tp-content'),
  'task-status-card': (page) => go(page, taskPath('Operations', OFFSITE), '.followup-box, .tp-content'),
  'task-parameters': (page) => go(page, taskPath('Website', ANALYTICS, 'parameters'), '.tp-content'),
  'task-menu': async (page) => {
    await go(page, taskPath('Website', ANALYTICS), '.tp-head');
    const more = page.locator('.tp-head [aria-haspopup="menu"], .tp-head .tp-more, .tp-head button[aria-label="More"]').first();
    if (await more.count()) { await more.click(); await paintedAndStill(page); }
  },
  'task-tools-menu': async (page) => {
    await go(page, taskPath('Website', ANALYTICS), '.tp-bar #find-in-conversation');
    const more = page.locator('#task-tools-more');
    if (await more.isVisible()) { await more.click(); await page.locator('.tp-more-menu').waitFor(); }
  },
  'task-form': openTaskForm,
  'model-picker': async (page) => {
    await openTaskForm(page);
    await page.locator('.model-field > input').first().click();
    await page.locator('.mf-menu:not([hidden])').waitFor();
  },
  'ask-dialog': async (page) => {
    await go(page, `/${DEMO.slug}`, '.task-row, [data-task-id]');
    await page.locator('#mobile-ask').click();
    await page.locator('dialog.ask-dialog[open]').waitFor();
  },
  sidebar: async (page) => { await go(page, `/${DEMO.slug}`, '.task-row, [data-task-id]'); await openDrawer(page); },
  'organization-switcher': async (page) => {
    await go(page, `/${DEMO.slug}`, '.task-row, [data-task-id]');
    await openDrawer(page);
    await page.locator('#org-switcher input').click();
    await page.locator('#org-switcher .combo-menu:not([hidden])').waitFor();
  },
  'files-list': (page) => go(page, `/${DEMO.slug}/research/files/research`, '#files-body .files-row'),
  'files-grid': async (page) => {
    await go(page, `/${DEMO.slug}/research/files/research`, '#files-body .files-row');
    await page.locator('#files-layout button[data-layout="grid"]').click();
    await page.locator('#files-body .files-grid').waitFor();
  },
  'files-branch-menu': async (page) => {
    await go(page, `/${DEMO.slug}/research/files/research`, '#files-body .files-row');
    await page.locator('#files-view').click();
    await page.locator('#files-view-menu').waitFor();
  },
  'files-row-menu': async (page) => {
    await go(page, `/${DEMO.slug}/research/files/research`, '#files-body .files-row');
    await page.locator('#files-body .files-row .files-more').first().click();
    await page.locator('.files-menu').waitFor();
  },
  tooltip: async (page) => {
    await openTaskForm(page);
    // A tap on ⓘ shows its tip (a phone has no hover for the title).
    await page.locator('.task-form-page .info-dot:visible').first().tap();
    await page.locator('.toast').first().waitFor();
  },
  'share-dialog': async (page) => {
    await go(page, taskPath('Website', ANALYTICS), '#share-task-conversation');
    // On a narrow phone Share may be in the toolbar's ⋯.
    if (!await page.locator('#share-task-conversation').isVisible()) {
      await page.locator('#task-tools-more').click();
      await page.locator('.tp-more-menu [role="menuitem"]', { hasText: 'Share' }).click();
    } else await page.locator('#share-task-conversation').click();
    await page.locator('dialog[open], .modal-overlay').first().waitFor();
  },
  'files-preview-long-path': async (page) => {
    await go(page, `/${DEMO.slug}/research/files/research/interviews/2026-11-21 Inês.md`, '#files-address');
    await page.locator('#files-address').evaluate((address: Element) => { address.scrollLeft = address.scrollWidth; });
  },
  'files-preview': (page) => go(page, `/${DEMO.slug}/research/files/research/interviews/summary.md`, '#main'),
  insights: (page) => go(page, `/${DEMO.slug}/insights`, '#main > *'),
  memory: (page) => go(page, `/${DEMO.slug}/website/memory`, '#main > *'),
  'project-settings': (page) => go(page, `/${DEMO.slug}/website/settings`, '.settings-layout'),
  'organization-settings': (page) => go(page, `/${DEMO.slug}/settings`, '.settings-layout'),
  profile: (page) => go(page, '/profile', '.settings-layout'),
  'profile-vault': (page) => go(page, '/profile#vault', '.settings-layout'),
  'profile-agents': (page) => go(page, '/profile#agents', '.authorizer-row:not(.authorizer-head)'),
  toast: async (page) => {
    // An error long enough to wrap, from a request that fails.
    await page.context().route('**/api/organization-directory', (route) => route.fulfill({ status: 503,
      json: { error: 'Could not reach the organization directory: the request timed out after 30 seconds — try again in a minute' } }));
    await go(page, `/${DEMO.slug}`, '.task-row, [data-task-id]');
    await openDrawer(page);
    await page.locator('#org-switcher input').click();
    await page.locator('.toast').first().waitFor();
    await page.context().unroute('**/api/organization-directory');
  },
  // Last: these leave the window as short as the keyboard made it.
  'model-picker-keyboard': async (page) => {
    await VIEWS['model-picker']!(page);
    const { width } = page.viewportSize()!;
    await page.setViewportSize({ width, height: 420 });
    // As a phone's browser does when its keyboard rises: the focused field scrolled into view.
    await page.evaluate(() => document.activeElement?.scrollIntoView({ block: 'start' }));
    await page.waitForTimeout(300);
  },
  'organization-switcher-keyboard': async (page) => {
    await VIEWS['organization-switcher']!(page);
    const { width } = page.viewportSize()!;
    await page.setViewportSize({ width, height: 420 });
    await page.evaluate(() => document.dispatchEvent(new Event('scroll')));
    await page.waitForTimeout(1_500);
  },
};

/** Views shown by a toast: waiting for every animation to finish would wait out the toast's own countdown. */
const TRANSIENT = new Set(['toast', 'tooltip']);
const settled = (page: Page, view: string) => TRANSIENT.has(view) ? page.waitForTimeout(400) : paintedAndStill(page);

/** The views CI checks for page-level horizontal scroll at 360 px. */
const MAIN_VIEWS = ['for-me', 'task-list', 'task-conversation', 'task-review', 'task-status', 'task-form', 'model-picker',
  'files-list', 'project-settings', 'organization-settings', 'profile', 'profile-vault', 'profile-agents', 'organization-switcher'];

interface Finding { kind: 'page-overflow' | 'cut-off' | 'ellipsis' | 'covered' | 'small-target'; element: string; text?: string; detail: string }

/** What is wrong on the page as drawn (runs in the page). */
function inspect(): { pageOverflow: number; findings: Finding[] } {
  const findings: Finding[] = [];
  const width = innerWidth, height = innerHeight;
  const describe = (el: Element) => {
    const id = el.id ? `#${el.id}` : '';
    const cls = typeof el.className === 'string' && el.className.trim() ? `.${el.className.trim().split(/\s+/).slice(0, 3).join('.')}` : '';
    const parent = el.parentElement;
    const pcls = parent && typeof parent.className === 'string' && parent.className.trim() ? `.${parent.className.trim().split(/\s+/)[0]}` : '';
    return `${pcls ? `${pcls} > ` : ''}${el.tagName.toLowerCase()}${id}${cls}`;
  };
  const text = (el: Element) => (el.innerText || el.value || el.getAttribute?.('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 90);
  const visible = (el: Element) => {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    // Inside a closed <details> (content-visibility), hidden or transparent.
    if (el.checkVisibility && !el.checkVisibility({ contentVisibilityAuto: true, opacityProperty: true, visibilityProperty: true })) return false;
    const style = getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) > 0.05;
  };
  // An ancestor that scrolls sideways makes what runs past the screen reachable; one that clips it hides it.
  const sideways = (el: Element) => {
    for (let at = el.parentElement; at && at !== document.body; at = at.parentElement) {
      const overflow = getComputedStyle(at).overflowX;
      if ((overflow === 'auto' || overflow === 'scroll') && at.scrollWidth > at.clientWidth) return 'scrolls';
      if (overflow === 'hidden' || overflow === 'clip') {
        const r = at.getBoundingClientRect();
        if (r.right <= width + 1 && r.left >= -1) return 'clipped';
      }
    }
    return '';
  };
  const scroller = document.scrollingElement;
  const pageOverflow = Math.max(scroller.scrollWidth - scroller.clientWidth, document.body.scrollWidth - document.body.clientWidth, 0);
  if (pageOverflow > 1) findings.push({ kind: 'page-overflow', element: 'html', detail: `page scrolls sideways by ${pageOverflow}px` });
  const all = [...document.querySelectorAll('body *')].filter((el: Element) => !el.closest('svg') && visible(el));
  for (const el of all) {
    const r = el.getBoundingClientRect();
    if (r.bottom < 0 || r.top > height) continue;
    const style = getComputedStyle(el);
    if (style.position === 'fixed' && (r.right <= 0 || r.left >= width)) continue; // parked off screen on purpose (a closed drawer)
    // Cut off at the screen's edge, and not inside something that scrolls sideways.
    if ((r.right > width + 1 || r.left < -1) && el.children.length === 0 && text(el) && !sideways(el).startsWith('scrolls')) {
      const offscreenAncestor = el.closest('.rail:not(.mobile-open), [aria-hidden="true"], [hidden]');
      if (!offscreenAncestor) findings.push({ kind: 'cut-off', element: describe(el), text: text(el), detail: `spans ${Math.round(r.left)}–${Math.round(r.right)} of ${width}px` });
    }
    // An ellipsis (or a line clamp) hiding text with nowhere to read the rest.
    const clamped = style.webkitLineClamp && style.webkitLineClamp !== 'none' && el.scrollHeight > el.clientHeight + 1;
    const ellipsed = style.textOverflow === 'ellipsis' && style.overflowX !== 'visible' && el.scrollWidth > el.clientWidth + 1;
    if (clamped || ellipsed) {
      const full = text(el);
      const titled = [el, el.parentElement, el.parentElement?.parentElement].some((at: Element) => at && ((at.title || '').includes(full.slice(0, 20)) || (at.getAttribute('aria-label') || '').includes(full.slice(0, 20))));
      findings.push({ kind: 'ellipsis', element: describe(el), text: full, detail: `${clamped ? 'line-clamped' : 'ellipsis'}${titled ? ' (full text only on hover: title)' : ' (full text nowhere)'}` });
    }
  }
  // The pinned layer an element is drawn in: its nearest fixed or sticky box, or an open dialog or menu.
  const layer = (el: Element) => {
    for (let at = el; at && at !== document.body; at = at.parentElement) {
      if (at.matches('dialog[open], [role="listbox"], [role="menu"], [role="dialog"], [popover], .mf-sheet-spacer')) return at;
      const position = getComputedStyle(at).position;
      if (position === 'fixed' || position === 'sticky') return at;
    }
    return null;
  };
  // Controls: covered by something else, or too small for a thumb.
  const controls = all.filter((el: Element) => el.matches('a[href], button, input:not([type="hidden"]), select, textarea, summary, [role="button"], [role="option"], [role="tab"], [role="menuitem"], [role="checkbox"], [role="switch"]'));
  for (const el of controls) {
    const r = el.getBoundingClientRect();
    if (r.bottom <= 0 || r.top >= height || r.right <= 0 || r.left >= width) continue;
    if (getComputedStyle(el).pointerEvents === 'none') continue;
    const x = Math.min(width - 1, Math.max(0, r.left + r.width / 2)), y = Math.min(height - 1, Math.max(0, r.top + r.height / 2));
    // Scrolled out of its scrolling box's view: not on screen, so neither covered nor a target now.
    let scrolledAway = false;
    for (let at = el.parentElement; at && at !== document.body; at = at.parentElement) {
      const style = getComputedStyle(at);
      if (!/(auto|scroll|hidden|clip)/.test(`${style.overflowX} ${style.overflowY}`)) continue;
      const box = at.getBoundingClientRect();
      if (x < box.left || x > box.right || y < box.top || y > box.bottom) { scrolledAway = true; break; }
    }
    if (scrolledAway) continue;
    const top = document.elementFromPoint(x, y);
    if (top && top !== el && !el.contains(top) && !top.contains(el) && !top.closest('label')?.contains(el)) {
      // A bar pinned over the page (a header, a footer, a dialog, an open menu) covers what scrolls beneath it on
      // purpose: only something in the same layer covering it is an overlap.
      if (layer(top) === layer(el)) findings.push({ kind: 'covered', element: describe(el), text: text(el), detail: `covered by ${describe(top)}` });
      continue;
    }
    // An inline link in running text is exempt (WCAG 2.5.8), and so is a caret beside its own input, which
    // a tap on the input opens as well (tabindex -1: not a control of its own).
    const inline = el.matches('a') && getComputedStyle(el).display === 'inline' && el.closest('p, li, td, .md, .msg-body, .msg-text');
    const caret = (el.getAttribute('tabindex') === '-1' || /caret/.test(el.className)) && el.parentElement?.querySelector(':scope > input');
    if (inline || caret) continue;
    // What a finger hits, not what is drawn: the control, its label, and any box around the mark.
    const label = el.labels?.[0] ?? el.closest('label');
    const hits = (px: number, py: number) => {
      const at = document.elementFromPoint(px, py);
      return !!at && (el.contains(at) || at === el || (label && label.contains(at)));
    };
    const extent = (dx: number, dy: number) => {
      let n = 0;
      for (let step = 1; step <= 30; step++) if (hits(x + dx * step, y + dy * step)) n = step; else break;
      return n;
    };
    const across = Math.min(Math.max(r.width, extent(-1, 0) + extent(1, 0) + 1), 999);
    const tall = Math.min(Math.max(r.height, extent(0, -1) + extent(0, 1) + 1), 999);
    if (tall < 40 || across < 40)
      findings.push({ kind: 'small-target', element: describe(el), text: text(el), detail: `${Math.round(across)}×${Math.round(tall)}px` });
  }
  return { pageOverflow, findings };
}

/** One touch size (web/styles.css § One touch size): what must be at least 40 px each way on a touch screen. */
const TOUCH_CONTROLS = ['.tab', '.segmented button', '.ins-seg button', '.settings-nav a', '.btn.sm', '.btn.tool', '.icon-btn',
  '.info-dot', '.search-box .search-x', '.toast-dismiss', '.tex-toggle', '.mf-chart', 'select', '.combo > input', '.files-view-button',
  '.tf-template', ':is(button, a[href], summary, label):is(.chip, [class*="-chip"])', '.pc-chip-x', '.mcp-chip > button', '.authz-scope-chip button'].join(', ');
/** Those on screen a finger cannot hit across 40×40 px (runs in the page): the box, or what of the screen around its centre answers as it. */
function smallTouchControls(selector: string) {
  const small: string[] = [];
  for (const el of document.querySelectorAll(selector)) {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height || r.bottom <= 0 || r.top >= innerHeight || r.right <= 0 || r.left >= innerWidth) continue;
    if (el.checkVisibility && !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const top = document.elementFromPoint(x, y);
    if (!top || !(el === top || el.contains(top) || top.closest('label')?.contains(el))) continue; // under something else, or scrolled out of its box
    const hits = (px: number, py: number) => { const at = document.elementFromPoint(px, py); return !!at && (at === el || el.contains(at)); };
    const extent = (dx: number, dy: number) => { let n = 0; for (let step = 1; step <= 30; step++) if (hits(x + dx * step, y + dy * step)) n = step; else break; return n; };
    const across = Math.max(r.width, extent(-1, 0) + extent(1, 0) + 1), tall = Math.max(r.height, extent(0, -1) + extent(0, 1) + 1);
    if (across < 39.5 || tall < 39.5) small.push(`${el.tagName.toLowerCase()}.${String(el.className).trim().split(/\s+/).join('.')} "${(el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 30)}" ${Math.round(across)}×${Math.round(tall)}`);
  }
  return small;
}

/** Model names the open picker cuts off (runs in the page). */
const truncatedModelNames = () => [...document.querySelectorAll('.mf-menu:not([hidden]) .mf-row-name')]
  .filter((el: Element) => el.scrollWidth > el.clientWidth + 1 || el.getBoundingClientRect().right > innerWidth + 1)
  .map((el: Element) => el.textContent.trim());

describe('the console on a phone', () => {
  it('scrolls no main view sideways, and shows every model name in full at 360 px', async () => {
    const { context, page, errors } = await phone(360);
    try {
      for (const name of MAIN_VIEWS) {
        await VIEWS[name]!(page);
        await paintedAndStill(page);
        const { pageOverflow } = await page.evaluate(inspect);
        expect(pageOverflow, `${name} scrolls sideways`).toBeLessThanOrEqual(1);
        if (name === 'model-picker') {
          expect(await page.locator('.mf-menu:not([hidden]) .mf-row-name').count()).toBeGreaterThan(5);
          expect(await page.evaluate(truncatedModelNames), 'model names cut off').toEqual([]);
        }
      }
      expect(errors).toEqual([]);
    } finally { await context.close(); }
  }, 120_000);

  it('keeps an open organization list on top when the keyboard opens and the directory loads', async () => {
    for (const width of [360, 390]) {
      const { context, page, errors } = await phone(width);
      try {
        // The directory answers late, so the list is redrawn after it opened.
        await context.route('**/api/organization-directory', async (route) => {
          await new Promise((resolve) => setTimeout(resolve, 800));
          await route.continue();
        });
        // The keyboard rises (interactive-widget=resizes-content), the page scrolls the field into view, the directory arrives.
        await VIEWS['organization-switcher-keyboard']!(page);
        const rows = await page.evaluate(() => [...document.querySelectorAll('#org-switcher .combo-menu [role="option"]')].map((option: Element) => {
          const r = option.getBoundingClientRect();
          const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return { name: option.textContent.trim(), onTop: !!top && option.contains(top), inside: r.left >= 0 && r.right <= innerWidth };
        }));
        expect(rows.map((row) => row.name)).toContain(DEMO.organization);
        expect(rows.filter((row) => !row.onTop || !row.inside), `org rows under something at ${width}px`).toEqual([]);
        expect(errors).toEqual([]);
      } finally { await context.close(); }
    }
  }, 60_000);

  it('keeps the [[ Memory list open when the keyboard changes height', async () => {
    const { context, page, errors } = await phone(360);
    try {
      await go(page, taskPath('Website', ANALYTICS), '.followup-box .followup-input');
      const box = page.locator('.followup-box .followup-input').first();
      await box.click();
      await box.pressSequentially('See [[');
      await page.locator('.wiki-mention-menu').waitFor();
      await page.setViewportSize({ width: 360, height: 420 });
      await page.waitForTimeout(300);
      const menu = await page.evaluate(() => {
        const el = document.querySelector('.wiki-mention-menu');
        const r = el?.getBoundingClientRect();
        return r && { top: r.top, bottom: r.bottom };
      });
      expect(menu, 'the list closed').toBeTruthy();
      expect(menu!.top).toBeGreaterThanOrEqual(0);
      expect(menu!.bottom).toBeLessThanOrEqual(420);
      expect(errors).toEqual([]);
    } finally { await context.close(); }
  }, 60_000);

  // The approved phone layouts (task #1747): the task toolbar's ⋯, the model list as a bottom sheet.
  // The phone task toolbar is priority+ (task #1879): every tool an icon, as many as
  // fit on its one row, Details first (the only way to the side panel and its
  // attempts); only what does not fit goes into ⋯, which is gone when nothing is left over.
  const toolbar = (page: Page) => page.evaluate(() => {
    const bar = document.querySelector('.tp-bar');
    const shown = [...bar.querySelectorAll(':is(a, button, select)')]
      .filter((el: Element) => el.getClientRects().length > 0)
      .map((el: Element) => { const r = el.getBoundingClientRect(); return { name: (el.getAttribute('aria-label') || el.textContent.trim()).replace(/,.*/, ''), width: r.width, height: r.height, top: r.top, bottom: r.bottom, right: r.right }; });
    return { shown, names: shown.map((tool: any) => tool.name), scrolls: bar.scrollWidth > bar.clientWidth + 1, right: bar.getBoundingClientRect().right };
  });
  const oneRowOfThumbs = (bar: Awaited<ReturnType<typeof toolbar>>) => {
    expect(bar.shown.filter((tool) => tool.width < 40 || tool.height < 40), 'toolbar buttons under 40 px').toEqual([]);
    expect(bar.shown.filter((tool) => tool.top >= bar.shown[0]!.bottom), 'tools on a second row').toEqual([]);
    expect(bar.shown.filter((tool) => tool.right > bar.right + 1), 'tools past the edge').toEqual([]);
    expect(bar.scrolls).toBe(false);
  };
  const items = (page: Page) => page.locator('.tp-more-menu [role="menuitem"]');

  it('shows a 390 px phone every task tool that fits, Details among them, and no ⋯ when all fit', async () => {
    const { context, page, errors } = await phone(390);
    try {
      await go(page, taskPath('Website', ANALYTICS), '.tp-bar #find-in-conversation');
      await paintedAndStill(page);
      const bar = await toolbar(page);
      expect(bar.names).toEqual(['Chat', 'Status', 'Parameters', 'Find', 'Share', 'Fork', 'Save as template', 'Details']);
      oneRowOfThumbs(bar);
      expect(await page.locator('#task-tools-more').isVisible(), 'nothing left over, no ⋯').toBe(false);
      // Details opens the side panel (attempts, branches, sub-tasks…) in one tap.
      await page.locator('#tp-rail-toggle').click();
      await page.locator('#tp-rail').waitFor({ state: 'visible' });
      await page.locator('.tp-col').dispatchEvent('pointerdown');
      await page.locator('#tp-rail').waitFor({ state: 'hidden' });
      // The other tabs keep Details in the bar too.
      await page.locator('.tp-views .tab[data-tasktab="status"]').click();
      await page.locator('#status-tab').waitFor();
      expect((await toolbar(page)).names).toEqual(['Chat', 'Status', 'Parameters', 'Details']);
      expect(await page.locator('#task-tools-more').isVisible()).toBe(false);
      expect(errors).toEqual([]);
    } finally { await context.close(); }
    // A computer keeps every tool in the bar, with its label, and no ⋯.
    const desk = await phone(1280, 'light', true);
    try {
      await go(desk.page, taskPath('Website', ANALYTICS), '.tp-bar #local-checkout');
      await paintedAndStill(desk.page);
      expect((await toolbar(desk.page)).names).toEqual(['Chat', 'Status', 'Parameters', 'Find', 'Share', 'Fork', 'Work locally', 'Save as template', 'Full screen', 'Details']);
      expect(await desk.page.locator('.tp-bar.tools-compact').count()).toBe(0);
    } finally { await desk.context.close(); }
  }, 60_000);

  it('puts what does not fit a 320 px phone\'s toolbar into ⋯, least needed first, keeping Details', async () => {
    const { context, page, errors } = await phone(320);
    try {
      await go(page, taskPath('Website', ANALYTICS), '.tp-bar #find-in-conversation');
      await paintedAndStill(page);
      const bar = await toolbar(page);
      oneRowOfThumbs(bar);
      expect(bar.names.slice(0, 4)).toEqual(['Chat', 'Status', 'Parameters', 'Find']);
      expect(bar.names.slice(-2)).toEqual(['Details', 'More']);
      await page.locator('#task-tools-more').click();
      const menu = await items(page).allTextContents();
      expect(menu.length, 'something overflowed').toBeGreaterThan(0);
      // Nothing lost, nothing twice: the bar and ⋯ together hold every tool, in the bar's order.
      expect([...bar.names.slice(3, -2), ...menu]).toEqual(['Find', 'Share', 'Fork', 'Save as template']);
      await items(page).filter({ hasText: 'Share' }).click();
      await page.locator('dialog[open], .modal-overlay').first().waitFor();
      await page.keyboard.press('Escape');
      // Wider again (a phone turned on its side), the tools come back out of ⋯.
      await page.setViewportSize({ width: 430, height: HEIGHT });
      await page.waitForFunction(() => !document.querySelector('.tp-bar.tools-overflow'));
      expect((await toolbar(page)).names).toEqual(['Chat', 'Status', 'Parameters', 'Find', 'Share', 'Fork', 'Save as template', 'Details']);
      expect(errors).toEqual([]);
    } finally { await context.close(); }
  }, 60_000);

  it('opens the model list as a bottom sheet above the form\'s buttons and the keyboard', async () => {
    // iOS keeps the window's height under the keyboard: only visualViewport shrinks. Stand in for it.
    const { context, page, errors } = await phone(390);
    await page.addInitScript(() => {
      // The window's own size until the test raises a keyboard (sets height).
      const fake: any = new EventTarget();
      let height: number | undefined;
      Object.defineProperties(fake, {
        height: { get: () => height ?? (globalThis as any).innerHeight, set: (value: number) => { height = value; } },
        width: { get: () => (globalThis as any).innerWidth }, offsetTop: { value: 0 }, scale: { value: 1 } });
      Object.defineProperty(globalThis, 'visualViewport', { value: fake, configurable: true });
    });
    const sheet = () => page.evaluate(() => {
      const field = document.querySelector('.model-field.mf-sheet');
      if (!field) return null;
      const box = field.getBoundingClientRect(), input = field.querySelector('input').getBoundingClientRect();
      const rows = [...field.querySelectorAll('.mf-row')].filter((row: Element) => { const r = row.getBoundingClientRect(); return r.bottom > box.top && r.top < box.bottom; });
      const run = document.querySelector('#tf-queue')?.getBoundingClientRect();
      const onTop = (x: number, y: number) => field.contains(document.elementFromPoint(x, y));
      return { left: box.left, right: box.right, top: box.top, bottom: box.bottom, height: box.height, inputBottom: input.bottom,
        firstRowTop: rows[0]?.getBoundingClientRect().top ?? 0, rowsOnTop: rows.every((row: Element) => { const r = row.getBoundingClientRect(); return onTop(r.left + 20, Math.max(r.top, box.top) + 4); }),
        runCovered: !run || !document.elementFromPoint(run.left + run.width / 2, run.top + run.height / 2)?.closest('.tf-foot'),
        active: document.activeElement === field.querySelector('input') };
    });
    try {
      await openTaskForm(page);
      await page.locator('.model-field > input').first().click();
      await page.locator('.mf-menu:not([hidden])').waitFor();
      await paintedAndStill(page);
      const open = await sheet();
      expect(open, 'not a sheet').toBeTruthy();
      expect([open!.left, open!.right, open!.bottom]).toEqual([0, 390, HEIGHT]);
      expect(open!.height).toBeLessThanOrEqual(HEIGHT * 0.7 + 1);
      expect(open!.inputBottom, 'search on top').toBeLessThanOrEqual(open!.firstRowTop);
      expect(open!.rowsOnTop && open!.runCovered && open!.active).toBe(true);
      // The keyboard rises: 340 px of the screen are left above it.
      await page.evaluate(() => { const vv: any = (globalThis as any).visualViewport; vv.height = 340; vv.dispatchEvent(new Event('resize')); });
      const typing = await sheet();
      expect(typing!.bottom).toBe(340);
      expect(typing!.height).toBeLessThanOrEqual(340 * 0.7 + 1);
      expect(typing!.rowsOnTop).toBe(true);
      // The keyboard still drives it: type to search, arrows, Enter picks; Esc closes.
      const input = page.locator('.model-field > input').first();
      await input.pressSequentially('sonnet');
      await input.press('ArrowDown');
      const picked = await page.locator('.mf-sheet .mf-row.active .mf-row-name').textContent();
      await input.press('Enter');
      expect(await sheet()).toBeNull();
      expect(await input.inputValue()).toMatch(/sonnet/i);
      expect(picked).toMatch(/sonnet/i);
      await input.click();
      await page.locator('.mf-sheet').waitFor();
      await input.press('Escape');
      expect(await sheet()).toBeNull();
      expect(await page.locator('.mf-sheet-spacer').count()).toBe(0);
      expect(errors).toEqual([]);
    } finally { await context.close(); }
    // A computer keeps the drop-down under its field.
    const desk = await phone(1280, 'light', true);
    try {
      await openTaskForm(desk.page);
      await desk.page.locator('.model-field > input').first().click();
      await desk.page.locator('.mf-menu:not([hidden])').waitFor();
      expect(await desk.page.evaluate(() => [document.querySelectorAll('.mf-sheet, .mf-sheet-spacer').length,
        getComputedStyle(document.querySelector('.mf-menu:not([hidden])')).position])).toEqual([0, 'absolute']);
    } finally { await desk.context.close(); }
  }, 60_000);

  // Task #1748: the Files bar's path starts on a whole name, and the branch picker reads in full.
  /** What the Files bar draws: the path's pieces as shown, the picker's name, the second line's tools. */
  const filesBar = (page: Page) => page.evaluate(() => {
    const address = document.querySelector('#files-address'), glass = document.querySelector('#files-search-open');
    const box = address.getBoundingClientRect(), pad = parseFloat(getComputedStyle(address).paddingRight);
    const from = glass ? glass.getBoundingClientRect().right : box.left + parseFloat(getComputedStyle(address).paddingLeft);
    const pieces = [...document.querySelectorAll('#files-address .files-crumbs > *')]
      .filter((el: Element) => getComputedStyle(el).display !== 'none')
      // Each one's text: its padding may sit under the search button, as the first name's always did.
      .map((el: Element) => { const r = el.getBoundingClientRect(), style = getComputedStyle(el);
        return { text: el.textContent.trim(), left: r.left + parseFloat(style.paddingLeft), right: r.right - parseFloat(style.paddingRight), cut: el.scrollWidth > el.clientWidth + 1 }; });
    // A piece the search button or the box's edge covers, in part or in whole.
    const hidden = pieces.filter((piece: any) => piece.left < from - 0.5 || piece.right > box.right - pad + 0.5).map((piece: any) => piece.text);
    const name = document.querySelector('#files-view .files-view-name');
    // The middle of each, to say which line it is on.
    const top = (selector: string) => { const el = document.querySelector(selector); if (!el || getComputedStyle(el).display === 'none') return null; const r = el.getBoundingClientRect(); return Math.round((r.top + r.bottom) / 2); };
    return { pieces: pieces.map((piece: any) => piece.text), cut: pieces.filter((piece: any) => piece.cut).map((piece: any) => piece.text), hidden,
      name: name?.textContent, nameCut: !!name && name.scrollWidth > name.clientWidth + 1,
      tops: { view: top('#files-view'), usage: top('#files-usage .files-usage'), share: top('#files-share:not([hidden])') },
      usageCut: [...document.querySelectorAll('#files-usage .files-usage-text')].some((el: Element) => el.scrollWidth > el.clientWidth + 1 || el.getBoundingClientRect().right > innerWidth),
      usageBar: Math.round(document.querySelector('#files-usage .plan-meter')?.getBoundingClientRect().width ?? 0) };
  });
  const LONG_PATH = 'research/interviews/2026 customer research programme/wholesale and boutique accounts/follow-up calls after the pricing change/summary.md';

  it('starts a path too long for its box on a whole name, the folders above under "…"', async () => {
    for (const theme of ['light', 'dark'] as const) for (const width of [360, 390]) {
      const { context, page, errors } = await phone(width, theme);
      try {
        for (const file of ['research/interviews/summary.md', 'research/interviews/2026-11-21 Inês.md']) {
          await go(page, `/${DEMO.slug}/research/files/${file}`, '#files-address .files-crumbs');
          await paintedAndStill(page);
          const bar = await filesBar(page);
          expect(bar.hidden, `${theme} ${width} ${file}: pieces of the path covered`).toEqual([]);
          expect(bar.cut, `${theme} ${width} ${file}: names cut`).toEqual([]);
          expect(bar.pieces[0], `${theme} ${width} ${file}`).toBe('…');
          expect(bar.pieces.at(-1)).toBe(file.split('/').at(-1));
        }
        // "…" lists the folders above, root first; each one goes there.
        await page.locator('.files-crumbs-more').click();
        const items = page.locator('.files-menu [role="menuitem"]');
        expect((await items.allTextContents()).slice(0, 2)).toEqual(['research', 'research']);
        await items.nth(1).click();
        await page.waitForURL(/\/research\/files\/research$/);
        await page.locator('#files-body .files-row').first().waitFor();
        expect(errors).toEqual([]);
      } finally { await context.close(); }
    }
    // A computer: a path that fits shows whole; one that does not (its box sits between the picker and the tools) folds the same way.
    const desk = await phone(1280, 'light', true);
    try {
      await go(desk.page, `/${DEMO.slug}/research/files/research`, '#files-address .files-crumbs');
      await paintedAndStill(desk.page);
      expect((await filesBar(desk.page)).pieces).toEqual(['research', '/', 'research']);
      for (const file of ['research/interviews/summary.md', LONG_PATH]) {
        await go(desk.page, `/${DEMO.slug}/research/files/${file}`, '#files-address .files-crumbs');
        await paintedAndStill(desk.page);
        const bar = await filesBar(desk.page);
        expect(bar.hidden, `desktop ${file}: pieces of the path covered`).toEqual([]);
        expect(bar.cut).toEqual([]);
        expect(bar.pieces[0]).toBe('…');
        expect(bar.pieces.at(-1)).toBe('summary.md');
      }
    } finally { await desk.context.close(); }
    // On a phone, a last name too long on its own ends in "…" after it.
    const narrow = await phone(360);
    try {
      await go(narrow.page, `/${DEMO.slug}/research/files/research/${'very-long-file-name-'.repeat(4)}.md`, '#files-address .files-crumbs');
      await paintedAndStill(narrow.page);
      const bar = await filesBar(narrow.page);
      expect(bar.hidden).toEqual([]);
      expect(bar.pieces).toEqual(['…', '/', `${'very-long-file-name-'.repeat(4)}.md`]);
      expect(await narrow.page.locator('.files-crumbs.clipped > .files-crumb:last-child').evaluate((el: Element) => getComputedStyle(el).textOverflow)).toBe('ellipsis');
    } finally { await narrow.context.close(); }
  }, 120_000);

  it('names the default branches in full beside the file\'s tools on a phone; the storage meter keeps its bar and figure', async () => {
    for (const width of [390, 360]) {
      const { context, page, errors } = await phone(width);
      // A meter with a figure as long as a real one.
      await context.route('**/storage-usage*', (route) => route.fulfill({ json: { organization: { usedBytes: 1_340_000_000, quotaBytes: 5_000_000_000, state: 'ok' }, projects: [] } }));
      try {
        await go(page, `/${DEMO.slug}/research/files/research/interviews/summary.md`, '#files-view .files-view-name');
        await page.locator('#files-usage .files-usage').waitFor();
        await paintedAndStill(page);
        const preview = await filesBar(page);
        expect(preview.name).toBe('Default branches');
        expect(preview.nameCut, `${width}: the picker's name cut`).toBe(false);
        expect(preview.tops.share, `${width}: the file's tools beside the picker`).toBe(preview.tops.view);
        // The meter, whole, beside them when it fits, else on the next line.
        expect([preview.usageCut, preview.usageBar], `${width}: the meter`).toEqual([false, 44]);
        await go(page, `/${DEMO.slug}/research/files/research`, '#files-body .files-row');
        await paintedAndStill(page);
        const list = await filesBar(page);
        expect(list.nameCut, `${width}: the picker's name cut in a folder`).toBe(false);
        expect([list.usageCut, list.usageBar]).toEqual([false, 44]);
        expect(errors).toEqual([]);
      } finally { await context.close(); }
    }
  }, 60_000);

  it('gives every tab, small button, drop-down and chip a 40 px touch target on a touch screen', async () => {
    const { context, page, errors } = await phone(390);
    try {
      const small: string[] = [];
      for (const name of ['for-me', 'task-list', 'task-conversation', 'task-status', 'task-parameters', 'task-form', 'model-picker',
        'files-preview', 'insights', 'organization-settings', 'profile']) {
        await VIEWS[name]!(page);
        await paintedAndStill(page);
        small.push(...(await page.evaluate(smallTouchControls, TOUCH_CONTROLS)).map((control) => `${name}: ${control}`));
      }
      expect(small, 'touch targets under 40 px').toEqual([]);
      expect(errors).toEqual([]);
    } finally { await context.close(); }
  }, 120_000);

  // KARMAX_DESKTOP_COMPARE=<dir>: every view on a computer, drawn by the console as committed at
  // KARMAX_DESKTOP_BASE (default HEAD) and as it is now, side by side in <dir>/{base,now}/ to diff.
  it.runIf(!!process.env.KARMAX_DESKTOP_COMPARE)('draws every view on a computer as the base revision does', async () => {
    const out = path.resolve(process.env.KARMAX_DESKTOP_COMPARE!);
    const { execFileSync } = await import('node:child_process');
    const base = process.env.KARMAX_DESKTOP_BASE || 'HEAD';
    const committed = (file: string) => execFileSync('git', ['show', `${base}:web/${file}`], { maxBuffer: 64 << 20 });
    // Both served the same way, so only their content differs.
    const working = { 'app.js': fs.readFileSync(path.resolve('web/app.js')), 'styles.css': fs.readFileSync(path.resolve('web/styles.css')) };
    const now = new Date();
    for (const theme of ['light', 'dark'] as const) for (const [variant, files] of [['now', working], ['base', { 'app.js': committed('app.js'), 'styles.css': committed('styles.css') }], ['now-again', working]] as const) {
      const desktop = !process.env.KARMAX_COMPARE_PHONE;
      const { context, page } = await phone(desktop ? 1280 : Number(process.env.KARMAX_COMPARE_PHONE) || 360, theme, desktop);
      await page.clock.setFixedTime(now);
      if (files) for (const [file, body] of Object.entries(files))
        await context.route(`**/${file}*`, (route) => route.fulfill({ body, contentType: file.endsWith('.css') ? 'text/css' : 'text/javascript' }));
      try {
        const only = process.env.KARMAX_MOBILE_VIEWS?.split(',');
        for (const [name, open] of Object.entries(VIEWS)) {
          if (only && !only.includes(name)) continue;
          if (desktop && ['organization-switcher', 'organization-switcher-keyboard', 'toast', 'model-picker', 'tooltip', 'task-composer-typing'].includes(name)) continue; // a caret or a toast's timer
          try { await open(page); await settled(page, name); } catch { continue; }
          await page.mouse.move(0, 0);
          fs.mkdirSync(path.join(out, variant), { recursive: true });
          await page.screenshot({ path: path.join(out, variant, `${theme}-${name}.png`), animations: 'disabled', caret: 'hide' });
        }
      } finally { await context.close(); }
    }
  }, 600_000);

  it.runIf(!!OUT)('audits every view at 360 and 390 px, light and dark', async () => {
    const report: Array<{ view: string; width: number; theme: string; pageOverflow: number; findings: Finding[] }> = [];
    for (const theme of THEMES) for (const width of WIDTHS) {
      const { context, page } = await phone(width, theme);
      try {
        const only = process.env.KARMAX_MOBILE_VIEWS?.split(',');
        for (const [name, open] of Object.entries(VIEWS)) {
          if (only && !only.includes(name)) continue;
          try {
            await open(page);
            await settled(page, name);
          } catch (error: any) {
            report.push({ view: name, width, theme, pageOverflow: 0, findings: [{ kind: 'cut-off', element: '(view)', detail: `could not open: ${String(error?.message ?? error).split('\n')[0]}` }] });
            continue;
          }
          const found = await page.evaluate(inspect);
          report.push({ view: name, width, theme, ...found });
          fs.mkdirSync(path.join(OUT, theme), { recursive: true });
          await page.screenshot({ path: path.join(OUT, theme, `${name}-${width}.png`) });
        }
      } finally { await context.close(); }
    }
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 1));
    const lines = ['# Mobile audit', '', '| View | Width | Theme | Kind | Element | Text | Detail |', '|---|---|---|---|---|---|---|'];
    for (const entry of report) for (const finding of entry.findings)
      lines.push(`| ${entry.view} | ${entry.width} | ${entry.theme} | ${finding.kind} | \`${finding.element}\` | ${(finding.text ?? '').replace(/\|/g, '\\|')} | ${finding.detail} |`);
    fs.writeFileSync(path.join(OUT, 'report.md'), `${lines.join('\n')}\n`);
  }, 600_000);
});
