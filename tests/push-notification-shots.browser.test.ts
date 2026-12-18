// #1546: what a phone's notification shade and a desktop's notifications show,
// before and after: the "after" words come from the real code (alertText,
// pushMessage) for fictional tasks; the "before" words are what the old code
// made of the same asks (the task's title over "#N · approval requested", or
// the first line of an agent's message). The shade and toasts are drawn in
// HTML after Chrome on Android's and on a desktop's own layouts.
// Screens: KARMAX_SHOTS=<dir> npx vitest run tests/push-notification-shots.browser.test.ts
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import { launchChromium } from './helpers/browser.js';
import { pushMessage } from '../src/collaboration/push-delivery.js';
import { alertText } from '../src/domain/alert-text.js';
import type { InboxItem } from '../src/domain/types.js';

const SHOTS = process.env.KARMAX_SHOTS;
let browser: Browser;
beforeAll(async () => { browser = await launchChromium(); });
afterAll(async () => { await browser?.close(); });

const organization = { id: 'org', name: 'Northwind', slug: 'northwind' };
const project = { id: 'proj', name: 'Launch', organizationId: 'org' };

/** One ask: what its push says now (the real code). */
function now(num: number, title: string, kind: InboxItem['kind'], urgency: InboxItem['urgency'], event: { type: string; payload?: Record<string, unknown> }) {
  const task = { id: `task_${num}`, num, title, projectId: 'proj' };
  const alert = alertText({ kind, task, event, siteName: 'tavya' });
  return pushMessage({ inbox: { id: `inbox_${num}`, organizationId: 'org', userId: 'u', eventSeq: 1, taskId: task.id, kind, urgency,
    unread: true, actionable: true, createdAt: 0 }, task, alert }, { organization, project, siteName: 'tavya' });
}

interface Shown { title: string; body: string; when: string }
const BEFORE: Shown[] = [
  { title: 'Plan the Q1 launch', body: '#2 · approval requested', when: '1 h' },
  { title: 'Build the demo site', body: '#31 · I created the demo organization and invited the…', when: '4 h' },
  { title: 'Connect the shared calendar', body: '#9 · The browser is ready: sign in on the page th…', when: '4 h' },
  { title: 'Connect the shared calendar', body: '#9 · approval requested', when: '5 h' },
  { title: 'Beta-user outreach', body: '#46 · Turn on browsing through your computer so…', when: '15 h' },
  { title: 'Publish the browser extension', body: '#56 · escalated', when: '1 d' },
  { title: 'Publish the browser extension', body: '#56 · escalated', when: '1 d' },
  { title: 'Publish the browser extension', body: '#56 · escalated', when: '1 d' },
];
const AFTER = [
  { ...now(2, 'Plan the Q1 launch', 'approval-requested', 'high', { type: 'connection.requested', payload: { toolkit: 'mcp:gmailmcp.googleapis.com' } }), when: '1 h' },
  { ...now(46, 'Beta-user outreach', 'approval-requested', 'high', { type: 'relay.approval-requested' }), when: '15 h' },
  { ...now(56, 'Publish the browser extension', 'escalated', 'critical', { type: 'task.escalated', payload: { headline: 'Send the store’s SMS code', detail: 'Google texted a code to +1 415 555 0100' } }), when: '1 d' },
];

const ICON = `data:image/png;base64,${fs.readFileSync(path.resolve('web/brand/diamond/icon-192.png')).toString('base64')}`;
const esc = (text: string) => text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

function shade(items: Shown[], heading: string): string {
  return `<section class="phone"><div class="status"><span>9:41</span><span>▾ ◢ ▮</span></div><h1>${esc(heading)}</h1>
    ${items.map((item) => `<article class="note"><div class="head"><img class="small" src="${ICON}"><span>Chrome · tavya.io · ${esc(item.when)}</span><span class="chev">⌄</span></div>
      <div class="row"><div class="text"><b>${esc(item.title)}</b><p>${esc(item.body)}</p></div><img class="large" src="${ICON}"></div></article>`).join('')}
  </section>`;
}
function toasts(items: Shown[], heading: string): string {
  return `<section class="desk"><h1>${esc(heading)}</h1>${items.map((item) => `<article class="toast"><img src="${ICON}"><div><b>${esc(item.title)}</b><p>${esc(item.body)}</p>
    <small>Google Chrome · tavya.io</small></div><span class="x">×</span></article>`).join('')}</section>`;
}
const STYLE = `
  body { margin: 0; font-family: 'Roboto', 'Segoe UI', system-ui, sans-serif; background: #e9eef3; display: flex; gap: 28px; padding: 24px; align-items: flex-start; }
  h1 { font: 600 15px system-ui; color: #445; margin: 6px 4px 12px; letter-spacing: .02em; }
  .phone { width: 380px; background: #1f2328; border-radius: 28px; padding: 14px 12px 20px; box-shadow: 0 10px 30px #0003; }
  .phone h1 { color: #c8ccd2; }
  .status { display: flex; justify-content: space-between; color: #dfe3e8; font: 500 13px system-ui; padding: 2px 10px 8px; }
  .note { background: #2d3238; color: #eef1f4; border-radius: 22px; padding: 12px 14px; margin: 6px 0; }
  .head { display: flex; align-items: center; gap: 6px; font-size: 12px; color: #aeb5bd; }
  .head .chev { margin-left: auto; }
  .small { width: 16px; height: 16px; border-radius: 50%; }
  .row { display: flex; gap: 10px; align-items: center; margin-top: 4px; }
  .text { flex: 1; min-width: 0; }
  .text b { display: block; font-size: 15px; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .text p { margin: 2px 0 0; font-size: 14px; color: #c9ced4; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .large { width: 40px; height: 40px; border-radius: 10px; }
  .desk { width: 380px; }
  .toast { display: flex; gap: 12px; padding-right: 34px !important; background: #fbfbfc; border: 1px solid #d5dae0; border-radius: 10px; padding: 12px 14px; margin: 8px 0; box-shadow: 0 6px 18px #0002; position: relative; }
  .toast img { width: 36px; height: 36px; border-radius: 8px; }
  .toast b { font-size: 14px; color: #1b1f24; } .toast p { margin: 2px 0 4px; font-size: 13px; color: #3c434b; } .toast small { color: #6b737c; font-size: 11px; }
  .toast .x { position: absolute; right: 10px; top: 6px; color: #889; }
`;

it('says what is wanted, once per task, in the shade and on the desktop', async () => {
  // The real words: an action, then the task; no repeats; no codes, numbers or contact details.
  expect(AFTER.map((item) => [item.title, item.body])).toEqual([
    ['Connect Gmail for #2', 'Plan the Q1 launch'],
    ['Approve browsing for #46', 'Beta-user outreach'],
    ['Send the store’s SMS code', '#56 · Publish the browser extension'],
  ]);
  expect(new Set(AFTER.map((item) => item.tag)).size).toBe(AFTER.length);
  expect(JSON.stringify(AFTER)).not.toMatch(/555|\+1|escalated|approval requested/);
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  const page = await browser.newPage({ viewport: { width: 860, height: 980 }, deviceScaleFactor: 2 });
  try {
    await page.setContent(`<style>${STYLE}</style>${shade(BEFORE, 'Before: 8 notifications')}${shade(AFTER, 'After: 3, one per task')}`);
    await page.screenshot({ path: path.join(SHOTS, 'push-shade-before-after.png'), fullPage: true });
    // Answered on another device: its notification closes everywhere.
    await page.setViewportSize({ width: 860, height: 400 });
    await page.setContent(`<style>${STYLE}</style>${shade(AFTER, 'After: 3 asks waiting')}${shade(AFTER.slice(1), 'Answered #2 on the laptop: gone')}`);
    await page.screenshot({ path: path.join(SHOTS, 'push-shade-closed-on-answer.png'), fullPage: true });
    await page.setViewportSize({ width: 860, height: 620 });
    await page.setContent(`<style>${STYLE}</style>${toasts(BEFORE.slice(0, 4), 'Before (desktop)')}${toasts(AFTER, 'After (desktop)')}`);
    await page.screenshot({ path: path.join(SHOTS, 'push-desktop-before-after.png'), fullPage: true });
  } finally { await page.close(); }
});
