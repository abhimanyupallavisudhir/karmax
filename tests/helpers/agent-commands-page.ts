// The command layer the tavya extension and tavya's browser on a person's computer share
// (browser-extension/lib/commands.js), on a real Chromium page, over the same CDP calls chrome.debugger makes:
// one tab, the task's only page, judged by the policy `policy` holds. For tests of what agents' actions do in a page.
import http from 'node:http';
import { chromium, type Browser, type CDPSession, type Page } from 'playwright';
// @ts-expect-error plain ES modules of the extension, no types
import * as driver from '../../browser-extension/driver.js';
// @ts-expect-error plain ES module of the extension, no types
import { agentCommands } from '../../browser-extension/lib/commands.js';

export const TAB = 1;
const EVENTS = ['Page.fileChooserOpened', 'Page.frameStoppedLoading', 'Page.frameStartedLoading', 'Page.loadEventFired', 'Page.windowOpen',
  'Page.javascriptDialogOpening', 'Page.javascriptDialogClosed', 'Page.downloadWillBegin', 'Fetch.requestPaused', 'Input.dragIntercepted'];

export interface CommandsPage {
  browser: Browser; page: Page; cdp: CDPSession; origin: string;
  /** The person's policy, as tavya sent it: change it between commands. */
  policy: Record<string, unknown>;
  /** The host's large files (tavya's browser on a person's computer: src/relay/transfers.mjs); none, as in the extension, by default. */
  files?: { receive(files: unknown[], asked: unknown): Promise<unknown>; path(file: unknown, asked: unknown): Promise<string> };
  /** Serve `html` (with `head` first) at a new address and open it in the tab; the snapshot of it. */
  open(html: string, head?: string): Promise<string>;
  /** Serve a response at `path` (for links and downloads). */
  serve(path: string, respond: (res: http.ServerResponse) => void): void;
  run(name: string, args?: Record<string, unknown>, approved?: Record<string, unknown>): Promise<any>;
  close(): Promise<void>;
}

export const uidIn = (snapshot: string, line: RegExp): string => {
  const found = snapshot.split('\n').find((l) => line.test(l))?.match(/uid=(\d+)/)?.[1];
  if (!found) throw new Error(`no ${line} in\n${snapshot}`);
  return found;
};

export async function commandsPage(): Promise<CommandsPage> {
  const pages = new Map<string, (res: http.ServerResponse) => void>();
  const server = http.createServer((req, res) => {
    const respond = pages.get(req.url ?? '');
    if (respond) return respond(res);
    res.writeHead(404); res.end('not found');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const browser = await chromium.launch();
  const page = await browser.newPage();
  // Playwright would dismiss a dialog nobody listens for: this one is the command layer's to answer.
  page.on('dialog', () => {});
  const cdp = await page.context().newCDPSession(page);
  const task = { id: 'task_commands', num: 1786 };
  const self: CommandsPage = {
    browser, page, cdp, origin, policy: { otherSites: 'allow', ordinaryActions: 'allow', sites: {} },
    serve: (path, respond) => { pages.set(path, respond); },
    async open(html, head = '') {
      const at = `/p${pages.size}`;
      pages.set(at, (res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(`<!doctype html><title>Page</title>${head}${html}`); });
      await page.goto(`${origin}${at}`);
      return (await self.run('take_snapshot')).snapshot as string;
    },
    run: (name, args = {}, approved) => commands.run({ name, args, task, ...(approved ? { approved } : {}) }),
    // The driver goes back to chrome.debugger for the next test file in this worker (it shares the module).
    async close() { driver.useDebugger(undefined); driver.tabs.clear(); await browser.close(); server.close(); },
  };
  // The driver's state is its module's: another test file's tab in this worker is not this one.
  driver.tabs.clear();
  driver.useDebugger({ attach: async () => {}, detach: async () => {}, sendCommand: (_target: unknown, method: string, params: object) => cdp.send(method as any, params) });
  const commands = agentCommands({
    cdp: driver,
    settings: async () => ({ policy: self.policy, consoleHosts: [], server: 'https://tavya.test' }),
    sensitiveSites: async () => ({ categories: {} }),
    stopped: async () => false,
    record: async () => {},
    pages: {
      open: async () => ({ tabId: TAB, pageId: 1 }),
      get: async () => { await driver.attach(TAB); return { tabId: TAB, pageId: 1 }; },
      list: async () => [{ tabId: TAB, pageId: 1, selected: true }],
      close: async () => {},
      show: async () => {},
    },
    blockDownload: () => {},
    taskOf: async () => task.id,
    get files() { return self.files; },
  });
  for (const event of EVENTS) cdp.on(event as any, (params: unknown) => commands.onEvent(TAB, event, params));
  return self;
}
