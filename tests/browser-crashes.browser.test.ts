import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser } from 'playwright';
import { hostedGateway, type HostedGateway } from './helpers/browser.js';
import { configureErrorReports, ERROR_EVENT_TYPE, ERROR_REPORTS_KEY, errorReporter } from '../src/platform/error-reports.js';
import { readCrashReports, REPORTING_ENDPOINTS } from '../src/platform/browser-crashes.js';

// A console tab that dies ("Aw, Snap!") is counted (task #1878). The owner's
// tabs crashed attaching a phone photo and drawing a screenshot of a
// selection, and nothing recorded either: a renderer that runs out of memory
// takes every script of the page with it. Chrome reports it itself, to the
// endpoint the page named in `Reporting-Endpoints`, with what the page said it
// was doing (`window.crashReport`, web/app.js `doing`).
//
// Chrome sends crash reports only from a secure origin, and Playwright's
// headless shell sends none: this runs the full Chromium against the gateway
// behind a TLS proxy, as tavya.io is behind Caddy.

declare const window: any;

let h: HostedGateway;
let proxy: https.Server;
let origin: string;
let browser: Browser;
let reportsProject: string;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'karmax-crash-reports-'));

beforeAll(async () => {
  h = await hostedGateway();
  configureErrorReports(h.store, { role: 'gateway' });
  reportsProject = (await h.store.createProject('tavya')).id;
  await h.store.kvSet(ERROR_REPORTS_KEY, JSON.stringify({ projectId: reportsProject }));
  spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=tavya.test',
    '-keyout', path.join(dir, 'tls.key'), '-out', path.join(dir, 'tls.crt')], { stdio: 'ignore' });
  const gateway = new URL(h.url);
  proxy = https.createServer({ key: fs.readFileSync(path.join(dir, 'tls.key')), cert: fs.readFileSync(path.join(dir, 'tls.crt')) }, (req, res) => {
    const upstream = http.request({ host: gateway.hostname, port: gateway.port, method: req.method, path: req.url, headers: req.headers }, (answer) => {
      res.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.pipe(res);
    });
    upstream.on('error', () => { res.writeHead(502); res.end(); });
    req.pipe(upstream);
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  origin = `https://tavya.test:${(proxy.address() as AddressInfo).port}`;
  browser = await chromium.launch({ channel: 'chromium', headless: true,
    args: ['--no-sandbox', '--ignore-certificate-errors', '--host-resolver-rules=MAP tavya.test 127.0.0.1'] });
}, 60_000);

afterAll(async () => {
  await browser?.close();
  proxy?.close();
  await h?.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const crashBugs = async () => {
  await errorReporter()!.flush();
  return (await h.store.listProjectEvents(reportsProject))
    .filter((event) => event.type === ERROR_EVENT_TYPE && (event.payload as any).detail?.reportedBy?.startsWith('browser (Reporting API'));
};

describe('a console tab that crashes is counted', () => {
  it('every console page names the endpoint', async () => {
    for (const page of ['/', '/inbox', '/personal/tavya/tasks/12'])
      expect((await fetch(`${h.url}${page}`)).headers.get('reporting-endpoints'), page).toBe(REPORTING_ENDPOINTS);
  });

  it('Chrome reports a tab that died, with what it was doing, and it is counted on its bug', async () => {
    const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block' });
    const page = await context.newPage();
    await page.goto(`${origin}/personal/tavya/tasks/12?token=secret#m1`);
    // What web/app.js says while it draws a screenshot (`doing`).
    expect(await page.evaluate(async () => {
      await window.crashReport.initialize(256);
      window.crashReport.set('doing', 'drawing a screenshot');
      return true;
    })).toBe(true);
    const cdp = await context.newCDPSession(page);
    void cdp.send('Page.crash').catch(() => undefined);
    let bugs: Awaited<ReturnType<typeof crashBugs>> = [];
    for (let i = 0; i < 60 && !bugs.length; i++) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      bugs = await crashBugs();
    }
    await context.close();
    expect(bugs).toHaveLength(1);
    const payload = bugs[0]!.payload as any;
    expect(payload.kind).toBe('console');
    expect(payload.where).toBe('browser crash in a task');
    expect(payload.error ?? payload.message ?? JSON.stringify(payload)).toContain('while drawing a screenshot');
    expect(payload.detail).toEqual(expect.objectContaining({ doing: 'drawing a screenshot', topLevel: true, visibility: 'visible',
      // The address without its query or fragment, which may carry a token.
      url: `${origin}/personal/tavya/tasks/12` }));
    expect(payload.detail.userAgent).toMatch(/Chrome\//);
  }, 60_000);

  it('anything else posted there is answered and not counted', async () => {
    const before = (await crashBugs()).length;
    for (const body of ['not json', '{"type":"crash"}', JSON.stringify([{ type: 'deprecation', body: {} }]), '[]']) {
      const res = await fetch(`${h.url}/api/browser-reports`, { method: 'POST', headers: { 'content-type': 'application/reports+json' }, body });
      expect(res.status, body).toBe(204);
    }
    expect((await crashBugs()).length).toBe(before);
  });
});

describe('reading crash reports', () => {
  const crash = (body: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    ({ type: 'crash', age: 4_000, url: 'https://tavya.io/personal/tavya/tasks/1878?x=1', user_agent: 'Chrome/153', body, ...extra });

  it('keeps the few fields it knows, bounded', () => {
    const [report] = readCrashReports([crash({ reason: 'oom', is_top_level: true, visibility_state: 'hidden',
      crash_report_api: { doing: 'making a picture small', other: 'x'.repeat(10_000) } })], 10_000)!;
    expect(report).toEqual({ reason: 'oom', url: 'https://tavya.io/personal/tavya/tasks/1878', userAgent: 'Chrome/153', crashedAt: 6_000,
      topLevel: true, visibility: 'hidden', doing: 'making a picture small' });
    // A reason Chrome may add later, a page elsewhere, a long label.
    expect(readCrashReports([crash({ reason: 'gremlins', crash_report_api: { doing: 'y'.repeat(500) } }, { url: 'javascript:alert(1)' })], 10_000)![0])
      .toEqual(expect.objectContaining({ reason: 'other', url: null, doing: 'y'.repeat(120), visibility: null, topLevel: null }));
  });

  it('reads at most ten from one request, and nothing that is not a list', () => {
    expect(readCrashReports(Array.from({ length: 100 }, () => crash({})))).toHaveLength(10);
    expect(readCrashReports({ type: 'crash' })).toBeNull();
    expect(readCrashReports([{ type: 'intervention', body: {} }, null, 3])).toEqual([]);
  });
});
