// The page a tab of agents shows where tavya stopped its navigation (lib/commands.js, Fetch.requestPaused): tavya's
// own words in place of Chrome's "This page has been blocked by Chrome" (ERR_BLOCKED_BY_CLIENT), which blamed Chrome
// and said nothing of why or what to do (indike #96). It names the site and why; a site waiting to be lent links to
// the task's Status in tavya, where the request is decided. It holds no control an agent could press: no button, no
// form, no script (its CSP allows none), and agents cannot act on it at all (checkPage refuses its target first).
// Its one link is the person's: commands.js opens it in a tab of theirs, never in the agents' window.

/** The response headers of a held page: HTML, no script, no frame of it elsewhere, never cached. */
export const HELD_HEADERS = [
  { name: 'Content-Type', value: 'text/html; charset=utf-8' },
  { name: 'Content-Security-Policy', value: "default-src 'none'; style-src 'unsafe-inline'; img-src data:; frame-ancestors 'none'; form-action 'none'; base-uri 'none'" },
  { name: 'Cache-Control', value: 'no-store' },
  { name: 'X-Content-Type-Options', value: 'nosniff' },
];

import { cameFromWords, signInAddress } from './policy.js';

const escape = (text) => String(text ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/**
 * What a held page says: `{title, line, came?, link?}`.
 * - waiting (`ask`, `check`): the site is the person's to lend (`reason` `signed-in`, or `sso` through `via`);
 *   `came`: where it came from (`from`, a site agents may use; `redirect`: a server's redirect, to `url`), in the ask's words;
 * - blocked: tavya itself (`category: 'tavya'`), or a site the person keeps from agents.
 * `link` (the task's Status in tavya) only while waiting: a blocked site has nothing to decide.
 */
export function heldWords({ access, site, reason, via, category, link, from, redirect, url }) {
  const name = site || 'this site';
  if (access === 'ask' || access === 'check') {
    const line = reason === 'sso' && via
      ? `Waiting for your OK to let agents sign in to ${name} with your ${via} account.`
      : `Waiting for your OK to let agents use ${name} as you.`;
    const came = reason !== 'sso' && site && from && from !== site ? cameFromWords(from, redirect === true && signInAddress(url), name) : undefined;
    return { title: `Waiting for your OK · ${name}`, line, ...(came ? { came } : {}), ...(link ? { link } : {}) };
  }
  if (category === 'tavya') return { title: 'Not open to agents', line: 'Agents never use tavya itself.' };
  return { title: `Not open to agents · ${name}`, line: `${name} is closed to agents.` };
}

/** The held page itself (HTML), light or dark as the person's browser is. */
export function heldPage(verdict) {
  const words = heldWords(verdict);
  const after = (verdict.access === 'ask' || verdict.access === 'check')
    ? 'Once allowed, this tab goes on by itself.'
    : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark"><meta name="referrer" content="no-referrer"><title>${escape(words.title)}</title><style>
:root{color-scheme:light dark;--paper:#f8f8f9;--surface:#fff;--ink:#18181b;--ink-3:#686872;--line:#e4e4e8;--accent:#5454d4;--mark:#e8962a}
@media (prefers-color-scheme:dark){:root{--paper:#0f0f12;--surface:#16161a;--ink:#ececef;--ink-3:#8d8d98;--line:#26262c;--accent:#8e95ff}}
*{box-sizing:border-box}html,body{margin:0;height:100%}
body{display:grid;place-items:center;background:var(--paper);color:var(--ink);font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;padding:24px}
main{max-width:420px;width:100%;background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:22px 24px}
.who{display:flex;align-items:center;gap:8px;font-size:13px;color:var(--ink-3);margin-bottom:12px}
.dot{width:8px;height:8px;border-radius:50%;background:var(--mark)}
h1{font-size:17px;font-weight:600;margin:0 0 6px}p{margin:0;color:var(--ink)}.came{color:var(--ink-3);margin-top:2px}.after{color:var(--ink-3);font-size:13px;margin-top:10px}
a{display:inline-block;margin-top:14px;color:var(--accent);text-decoration:none;font-weight:500}a:hover{text-decoration:underline}
</style></head><body><main><div class="who"><span class="dot"></span>tavya</div>
<h1>${escape(verdict.site || words.title)}</h1><p>${escape(words.line)}</p>${words.came ? `<p class="came">${escape(words.came)}</p>` : ''}${after ? `<p class="after">${escape(after)}</p>` : ''}${
  words.link ? `<a href="${escape(words.link)}" rel="noreferrer">Open in tavya</a>` : ''}
</main></body></html>`;
}

/** The held page as Fetch.fulfillRequest takes it (base64 of its UTF-8 bytes). */
export function heldBody(verdict) {
  const bytes = new TextEncoder().encode(heldPage(verdict));
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}
