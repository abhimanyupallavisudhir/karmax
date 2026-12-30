// #1852: what Chrome on Linux shows for an ask's push — its answers as the
// notification's buttons — drawn by Chromium's own notification popups (not a
// mock) from the real service worker (web/service-worker.js) and the server's
// real message (pushMessage with itemAnswers), delivered through DevTools'
// ServiceWorker.deliverPushMessage. Needs Xvfb and ImageMagick:
//   xvfb-run -a -s "-screen 0 1280x800x24" npx tsx scripts/push-buttons-shot.mts <out dir> [messages.json [name]]
// Writes <out dir>/push-chrome-linux.png, or <name>.png for the messages a test wrote (tests/site-request-shots.browser.test.ts).
// TAVYA_SHOT_DARK=1 asks Chromium for its dark notifications.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { chromium } from 'playwright';
import { pushMessage } from '../src/collaboration/push-delivery.js';
import { alertText } from '../src/domain/alert-text.js';
import { itemAnswers } from '../src/domain/ask-answers.js';

const WEB = path.resolve('web');
const out = path.resolve(process.argv[2] || '.');
fs.mkdirSync(out, { recursive: true });
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'push-shot-'));
const route = (p: string, body: unknown = {}) => ({ method: 'POST' as const, path: p, body });
function message(num: number, title: string, kind: any, urgency: any, event: any, item: any) {
  const task = { id: `task_${num}`, num, title, projectId: 'proj' };
  const answers = itemAnswers(task.id, item, { confirm: true }).map(({ route: _r, ...a }) => a);
  return pushMessage({ inbox: { id: `inbox_${num}`, organizationId: 'org', userId: 'u', eventSeq: 1, taskId: task.id, kind, urgency,
    unread: true, actionable: true, createdAt: 0 }, task, alert: alertText({ kind, task, event, siteName: 'tavya' }) },
  { organization: { name: 'Northwind', slug: 'northwind' }, project: { name: 'Launch' }, siteName: 'tavya', answers, item: item.id, itemTitle: item.title });
}
const SAMPLES = [
  message(1731, 'Book the venue for the offsite', 'approval-requested', 'critical', { type: 'credential.approval-requested', payload: { itemType: 'login' } },
    { id: 'credential:vreq_1', kind: 'credential', requestId: 'vreq_1', section: 'you', title: 'Use your Hall & Co. login', mayDecide: true, open: true,
      actions: [{ label: 'Allow', primary: true, route: route('/x', { action: 'task' }) }, { label: 'Deny', route: route('/x', { action: 'deny' }) }] }),
  // A payment: a notification can never say how much or to whom, so Pay stays on the task (Deny goes from here).
  message(1738, 'Order the venue deposit', 'approval-requested', 'critical', { type: 'spend.approval-requested' },
    { id: 'spend:sreq_1', kind: 'spend', requestId: 'sreq_1', section: 'you', title: 'Pay $6.85 to Hall & Co.', mayDecide: true, open: true,
      actions: [{ label: 'Approve', primary: true, route: route('/x/approve') }, { label: 'Deny', route: route('/x/deny') }] }),
  message(1852, 'Answer asks straight from notifications', 'review-requested', 'normal', { type: 'task.review-requested' },
    { id: 'review:task_1852', kind: 'review', requestId: 'task_1852', section: 'you', title: 'Review and finish', mayDecide: true, open: true }),
  message(1744, 'Refresh the landing page', 'escalated', 'critical', { type: 'task.escalated', payload: { headline: 'Which hero image?' } },
    { id: 'form:m:0', kind: 'question', section: 'you', title: 'Which hero image?', mayDecide: true, open: true,
      form: JSON.stringify({ label: 'Which hero image?', options: [{ label: 'Skyline', recommended: true }, 'Workshop'] }) }),
];
const ALL: ReturnType<typeof message>[] = process.argv[3] ? JSON.parse(fs.readFileSync(path.resolve(process.argv[3]), 'utf8')) : SAMPLES;
const NAME = process.argv[4] || 'push-chrome-linux';
const DARK = process.env.TAVYA_SHOT_DARK === '1';
const server = http.createServer((req, res) => {
  const url = new URL(req.url!, 'http://localhost');
  if (url.pathname === '/') { res.setHeader('content-type', 'text/html'); return res.end('<title>tavya</title><body>tavya</body>'); }
  const file = path.join(WEB, url.pathname === '/brand/icon-192.png' ? 'brand/diamond/icon-192.png' : url.pathname);
  if (fs.existsSync(file) && fs.statSync(file).isFile()) {
    res.setHeader('content-type', file.endsWith('.js') ? 'text/javascript' : file.endsWith('.png') ? 'image/png' : 'application/octet-stream');
    return res.end(fs.readFileSync(file));
  }
  res.setHeader('content-type', 'application/json');
  if (url.pathname === '/api/push/open-tags') return res.end(JSON.stringify({ tags: ALL.map((m) => m.tag) }));
  res.end('{}');
});
await new Promise<void>((done) => server.listen(4917, done));
const context = await chromium.launchPersistentContext(profile, { headless: false, viewport: { width: 900, height: 600 },
  args: [...(DARK ? ['--force-dark-mode'] : []), '--disable-features=NativeNotifications,SystemNotifications', '--window-position=0,0', '--window-size=900,600', '--host-resolver-rules=MAP tavya.io 127.0.0.1:4917', '--unsafely-treat-insecure-origin-as-secure=http://tavya.io'] });
await context.grantPermissions(['notifications'], { origin: 'http://tavya.io' });
const page = context.pages()[0] ?? await context.newPage();
await page.goto('http://tavya.io/');
const cdp = await context.newCDPSession(page);
const regs: Array<{ registrationId: string; isDeleted: boolean }> = [];
cdp.on('ServiceWorker.workerRegistrationUpdated', (e: { registrations: typeof regs }) => regs.push(...e.registrations));
await cdp.send('ServiceWorker.enable');
await page.evaluate(async () => { await (globalThis as any).navigator.serviceWorker.register('/service-worker.js'); await (globalThis as any).navigator.serviceWorker.ready; });
await page.waitForTimeout(500);
const reg = regs.find((r) => !r.isDeleted);
const parts: string[] = [];
// One at a time, each expanded (critical: it stays), cropped from the screen's corner.
for (const [i, m] of ALL.entries()) {
  await cdp.send('ServiceWorker.deliverPushMessage', { origin: 'http://tavya.io', registrationId: reg!.registrationId, data: JSON.stringify({ ...m, urgency: 'critical' }) });
  await page.waitForTimeout(1500);
  execSync(`import -window root ${profile}/s${i}.png && convert ${profile}/s${i}.png -crop 372x260+908+540 +repage -fuzz 5% -trim +repage -bordercolor '${DARK ? '#1f2329' : '#e9eef3'}' -border 16 ${profile}/n${i}.png`);
  parts.push(`${profile}/n${i}.png`);
  await page.evaluate(async () => { for (const n of await (await (globalThis as any).navigator.serviceWorker.ready).getNotifications()) n.close(); });
  await page.waitForTimeout(800);
}
execSync(`convert ${parts.join(' ')} -background '${DARK ? '#1f2329' : '#e9eef3'}' -gravity center -append -resize 200% ${out}/${NAME}.png`);
await context.close();
server.close();
fs.rmSync(profile, { recursive: true, force: true });
