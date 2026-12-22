// Importing the launcher of tavya's browser (src/relay/local-browser.mjs) must not change anything in
// the process: the CLI's config imports it for tavyaConfigDir, and the extension's driver
// (browser-extension/driver.js) is shared, so a debugger set at import would route every later
// chrome.debugger call of that process to the launcher's (empty) tabs. Only a launched browser sets it.
import { expect, it } from 'vitest';
// @ts-expect-error plain ES module of the extension, no types
import * as driver from '../browser-extension/driver.js';

it('importing the launcher leaves the extension driver on chrome.debugger', async () => {
  await import('../src/relay/local-browser.mjs');
  const calls: string[] = [];
  (globalThis as any).chrome = { debugger: { sendCommand: async (_target: unknown, method: string) => { calls.push(method); return {}; } } };
  try {
    await driver.send(1, 'Page.enable');
    expect(calls).toEqual(['Page.enable']);
  } finally { delete (globalThis as any).chrome; }
});
