/**
 * Links to a task's tabs are resolved when its agent's words are saved (wiki features/browser-extension § Tab links):
 * an open tab of this task becomes its Show tab link, anything else plain text with a note naming the right link.
 */
import { describe, expect, it } from 'vitest';
import { resolveTabLinks, tabLink } from '../src/domain/tab-links.js';

const address = 'https://tavya.io/personal/admin-docs/tasks/12';
// admin-docs #12's ask, word for word (2026-12-27 09:46 UTC).
const TELLO = 'Please open [Tello checkout](https://tavya.io/personal/admin-docs/tasks/12#tab-1), enter card ending 8390 privately and click **Finalize Order** once if the total is still **$6.85**. Tell me when it’s done';
const checkout = { page: 1, title: 'Checkout | Tello', site: 'tello.com' };

describe('tab links in what an agent writes', () => {
  it('keeps admin-docs #12’s link when its tab is open, and leaves it plain text with a note when it is not', () => {
    expect(resolveTabLinks(TELLO, { address, tabs: [checkout] })).toEqual({ text: TELLO, notes: [] });
    const closed = resolveTabLinks(TELLO, { address, tabs: [{ page: 2, site: 'tello.com' }] });
    expect(closed.text).toBe(TELLO.replace('[Tello checkout](https://tavya.io/personal/admin-docs/tasks/12#tab-1)', 'Tello checkout'));
    expect(closed.notes).toEqual([expect.stringContaining(`names tab 1, which is not open, so it shows as plain text; this task's open tab is [tello.com](${address}#tab-2)`)]);
    const none = resolveTabLinks(TELLO, { address, tabs: [] });
    expect(none.text).not.toContain('#tab-');
    expect(none.notes[0]).toContain('no tab open');
  });

  it('understands what agents naturally write: a path, a bare #tab-N, a bare URL, the console’s sub-pages', () => {
    const tabs = [checkout];
    expect(resolveTabLinks('[pay here](/personal/admin-docs/tasks/12#tab-1)', { address, tabs }).text).toBe(`[pay here](${address}#tab-1)`);
    expect(resolveTabLinks('[pay here](#tab-1)', { address, tabs }).text).toBe(`[pay here](${address}#tab-1)`);
    expect(resolveTabLinks('[](#tab-1)', { address, tabs }).text).toBe(tabLink(address, checkout));
    expect(resolveTabLinks('Open #tab-1 to pay.', { address, tabs }).text).toBe(`Open ${tabLink(address, checkout)} to pay.`);
    expect(resolveTabLinks(`Open ${address}#tab-1 now`, { address, tabs }).text).toBe(`Open ${tabLink(address, checkout)} now`);
    expect(resolveTabLinks(`[x](${address}/status#tab-1)`, { address, tabs }).text).toBe(`[x](${address}#tab-1)`);
  });

  it('another task’s tab is never a button here; code is left as written', () => {
    const other = resolveTabLinks('[the tab](https://tavya.io/personal/admin-docs/tasks/13#tab-1)', { address, tabs: [checkout] });
    expect(other.text).toBe('the tab');
    expect(other.notes[0]).toContain('another task');
    const code = 'Run `open #tab-1` or\n```\n#tab-1\n```';
    expect(resolveTabLinks(code, { address, tabs: [] })).toEqual({ text: code, notes: [] });
    expect(resolveTabLinks('no links here', { address, tabs: [] })).toEqual({ text: 'no links here', notes: [] });
  });
});

describe('a console with no fixed origin', () => {
  it('reads its task address as a path', () => {
    const path = '/personal/admin-docs/tasks/12';
    expect(resolveTabLinks(`[pay](${path}#tab-1)`, { address: path, tabs: [checkout] })).toEqual({ text: `[pay](${path}#tab-1)`, notes: [] });
    expect(resolveTabLinks('[pay](/personal/admin-docs/tasks/13#tab-1)', { address: path, tabs: [checkout] }).text).toBe('pay');
  });
});
