import { afterAll, afterEach, beforeAll, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type { Browser, Page } from 'playwright';
import { launchChromium, openConsole } from './helpers/browser.js';
import { artifactGalleryFixture, PNG } from './helpers/artifact-gallery-fixture.js';

// Mockups for the wiki's planned/files-drive design (task #1342): the shipped
// console against the artifact-gallery fixture, with the proposed pieces drawn
// into the real page. Not a test of behaviour; run with MOCKUPS=<dir>.

declare const document: any;
const out = process.env.MOCKUPS || '';
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
let browser: Browser;
beforeAll(async () => { browser = await launchChromium(); });
afterAll(async () => { await browser?.close(); });

const IMG = `data:image/png;base64,${PNG.toString('base64')}`;
const hue = (h: number) => `linear-gradient(135deg, hsl(${h} 60% 62%), hsl(${(h + 50) % 360} 55% 45%))`;
const FOLDER = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
const PERSON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="8" r="4"/><path d="M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6"/></svg>';
const FILE = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/></svg>';
const MARK = '<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><path d="M6 3h12v18l-6-4-6 4z"/></svg>';
const PIN = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M12 3v12m0 0-4-4m4 4 4-4M5 21h14"/></svg>';

const STYLE = `
.mk-head { display:grid; grid-template-columns: 1fr 170px 80px 28px; gap:12px; padding:6px 16px 6px 36px; color:var(--ink-3); font-size:var(--fs-12); border-bottom:1px solid var(--line); }
.mk-head b { color:var(--ink-2); font-weight:600; }
.mk-row { display:grid; grid-template-columns: 1fr 170px 80px 28px; gap:12px; align-items:center; padding:7px 16px 7px 10px; font-size:var(--fs-13); color:var(--ink); }
.mk-row:hover, .mk-row.sel { background:var(--surface-2); border-radius:6px; }
.mk-row .n { display:flex; align-items:center; gap:10px; min-width:0; }
.mk-row .n span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.mk-row .m { color:var(--ink-3); font-size:var(--fs-12); white-space:nowrap; }
.mk-row .i { color:var(--ink-3); display:flex; }
.mk-row .i.mine { color:var(--accent); }
.mk-badge { color:var(--accent); display:inline-flex; margin-left:4px; }
.mk-pin { color:var(--ok, #2f9e6f); display:inline-flex; margin-left:4px; }
.mk-box { border:1px solid var(--line); border-radius:10px; background:var(--surface); }
.mk-section { margin-top:18px; display:flex; flex-direction:column; gap:8px; }
.mk-section h2 { display:flex; align-items:center; gap:8px; margin:0; font-size:var(--fs-14); font-weight:650; color:var(--ink); }
.mk-section h2 .more { margin-left:auto; font-weight:400; font-size:var(--fs-12); color:var(--accent); }
.mk-tip { display:inline-grid; place-items:center; width:14px; height:14px; border:1px solid var(--ink-3); border-radius:50%; color:var(--ink-3); font-size:9px; font-weight:700; }
.mk-tools { display:flex; align-items:center; gap:6px; margin-left:auto; }
.mk-seg { display:inline-flex; border:1px solid var(--line); border-radius:7px; overflow:hidden; }
.mk-seg button { border:0; background:var(--surface); color:var(--ink-2); padding:4px 9px; font:inherit; font-size:var(--fs-12); }
.mk-seg button.on { background:var(--surface-2); color:var(--ink); font-weight:600; }
.mk-meter { display:flex; align-items:center; gap:8px; font-size:var(--fs-12); color:var(--ink-3); }
.mk-meter i { display:block; width:90px; height:5px; border-radius:3px; background:var(--line); overflow:hidden; }
.mk-meter i b { display:block; height:100%; background:var(--accent); }
.mk-grid { display:grid; grid-template-columns:repeat(auto-fill, minmax(150px,1fr)); gap:10px; }
.mk-photos { display:grid; grid-template-columns:repeat(auto-fill, minmax(118px,1fr)); gap:4px; }
.mk-photos > i { display:block; aspect-ratio:1; border-radius:4px; background-size:cover; }
.mk-day { grid-column:1/-1; margin:10px 0 2px; font-size:var(--fs-12); font-weight:600; color:var(--ink-2); }
.mk-chips { display:flex; gap:6px; }
.mk-chip { padding:3px 9px; border:1px solid var(--line); border-radius:999px; font-size:var(--fs-12); color:var(--ink-2); background:var(--surface); }
.mk-chip.on { background:var(--accent-weak); color:var(--accent); border-color:transparent; font-weight:600; }
.mk-menu { position:fixed; z-index:5; min-width:230px; padding:4px; border:1px solid var(--line); border-radius:8px; background:var(--surface); box-shadow:0 8px 28px rgba(0,0,0,.18); font-size:var(--fs-13); }
.mk-menu div { display:flex; gap:14px; padding:6px 10px; border-radius:5px; color:var(--ink); }
.mk-menu div span { flex:1; } .mk-menu kbd { color:var(--ink-3); font-family:var(--font-mono); font-size:var(--fs-11); }
.mk-menu div.hl { background:var(--surface-2); } .mk-menu hr { border:0; height:1px; background:var(--line); margin:4px 6px; }
.mk-modal { position:fixed; inset:0; background:rgba(0,0,0,.35); display:flex; align-items:center; justify-content:center; z-index:60; }
.mk-card { width:520px; background:var(--surface); border:1px solid var(--line-strong); border-radius:var(--r); padding:18px; box-shadow:0 12px 40px rgba(0,0,0,.3); font-size:var(--fs-13); color:var(--ink); }
.mk-card h3 { margin:0 0 12px; font-size:var(--fs-15, 15px); }
.mk-v { display:grid; grid-template-columns: 1fr auto; gap:2px 10px; padding:8px 10px; border-radius:6px; }
.mk-v:hover, .mk-v.sel { background:var(--surface-2); }
.mk-v small { color:var(--ink-3); }
.mk-field { display:flex; gap:8px; align-items:center; margin:6px 0 12px; }
.mk-field input { flex:1; padding:6px 9px; border:1px solid var(--line); border-radius:6px; background:var(--surface); color:var(--ink); font:inherit; }
.mk-person { display:flex; align-items:center; gap:10px; padding:6px 2px; }
.mk-av { width:26px; height:26px; border-radius:50%; display:grid; place-items:center; color:white; font-size:12px; font-weight:700; }
.mk-sel { margin-left:auto; padding:3px 8px; border:1px solid var(--line); border-radius:6px; color:var(--ink-2); font-size:var(--fs-12); }
.mk-link { margin-top:12px; padding:10px; border:1px solid var(--line); border-radius:8px; display:flex; flex-direction:column; gap:8px; }
.mk-link .r { display:flex; align-items:center; gap:8px; }
.mk-foot { display:flex; justify-content:flex-end; gap:8px; margin-top:14px; }
`;

async function draw(page: Page, html: string, where = '#files-body', extra = '') {
  await page.evaluate(({ html, where, style, extra }) => {
    if (!document.getElementById('mk-style')) { const s = document.createElement('style'); s.id = 'mk-style'; s.textContent = style; document.head.append(s); }
    document.querySelector(where).innerHTML = html;
    if (extra) document.body.insertAdjacentHTML('beforeend', extra);
  }, { html, where, style: STYLE, extra });
  await page.waitForTimeout(150);
}

const row = (icon: string, name: string, modified: string, size: string, opts: { mine?: boolean; mark?: boolean; pin?: boolean; sel?: boolean } = {}) =>
  `<div class="mk-row${opts.sel ? ' sel' : ''}"><span class="n"><span class="i${opts.mine ? ' mine' : ''}">${icon}</span><span>${name}</span>${opts.mark ? `<span class="mk-badge" title="Bookmarked">${MARK}</span>` : ''}${opts.pin ? `<span class="mk-pin" title="Kept on this device">${PIN}</span>` : ''}</span><span class="m">${modified}</span><span class="m">${size}</span><span class="m">⋯</span></div>`;
const head = (sort: string) => `<div class="mk-head"><span>${sort === 'name' ? '<b>Name ↑</b>' : 'Name'}</span><span>${sort === 'modified' ? '<b>Modified ↓</b>' : 'Modified'}</span><span>${sort === 'size' ? '<b>Size</b>' : 'Size'}</span><span></span></div>`;
const tile = (bg: string, label: string, meta: string, mark = false) =>
  `<button type="button" class="review-tile gallery-tile"><span class="review-tile-media" style="background:${bg}">${bg.startsWith('url') || bg.startsWith('linear') ? '' : ''}</span><span class="review-tile-label">${mark ? `<span class="mk-badge" style="margin:0 4px 0 0">${MARK}</span>` : ''}${label}</span><span class="gallery-tile-meta">${meta}</span></button>`;
const typeTile = (type: string, label: string, meta: string, mark = false) =>
  `<button type="button" class="review-tile gallery-tile"><span class="review-tile-media"><span class="review-tile-file">${type}</span></span><span class="review-tile-label">${mark ? `<span class="mk-badge" style="margin:0 4px 0 0">${MARK}</span>` : ''}${label}</span><span class="gallery-tile-meta">${meta}</span></button>`;
const msgTile = (text: string, meta: string) =>
  `<button type="button" class="review-tile gallery-tile gallery-message"><span class="review-tile-media" style="place-items:start;padding:10px;text-align:left;font-size:12px;line-height:1.4;color:var(--ink-2)">${text}</span><span class="review-tile-label"><span class="mk-badge" style="margin:0 4px 0 0">${MARK}</span>Message · Claude</span><span class="gallery-tile-meta">site-builder #12</span></button>`;

const barTools = (opts: { grid?: boolean; photo?: boolean; meter?: boolean } = {}) => `<span class="mk-tools">
  ${opts.meter ? '<span class="mk-meter" title="Your files: 18.2 GB. Organization: 61 GB of 150 GB">18.2 GB <i><b style="width:41%"></b></i> 150 GB</span>' : ''}
  <span class="mk-seg"><button class="${opts.grid || opts.photo ? '' : 'on'}" title="List">☰</button><button class="${opts.grid ? 'on' : ''}" title="Grid">▦</button><button class="${opts.photo ? 'on' : ''}" title="Photos">◱</button></span></span>`;

it('draws the proposed Files screens', async () => {
  if (!out) return;
  fs.mkdirSync(out, { recursive: true });
  const f = await artifactGalleryFixture(cleanups);
  const { page, context } = await openConsole(browser, { viewport: { width: 1280, height: 1000 } });
  cleanups.push(() => context.close());
  const shoot = (name: string) => page.screenshot({ path: path.join(out, `${name}.png`) });

  // 1. The Files root of an organization: My files first, then each project (a shared drive), then the sections.
  await page.goto(`${f.server.url}/projects/site-builder`);
  await page.locator('#rail-files').click();
  await page.locator('#files-artifacts .gallery-tile').first().waitFor();
  await page.evaluate(() => { const t = document.querySelector('.files-title'); if (t) t.textContent = 'Files'; });
  await page.evaluate((tools) => document.querySelector('.files-bar')?.insertAdjacentHTML('beforeend', tools), barTools({ meter: true }));
  await draw(page, `<div class="mk-box">${head('name')}
    ${row(PERSON, '<b>My files</b>', 'Today 09:12', '18.2 GB', { mine: true })}
    ${row(FOLDER, 'site-builder', 'Yesterday', '2.4 GB')}
    ${row(FOLDER, 'finance', '3 Dec', '640 MB')}
    ${row(FOLDER, 'research', '28 Nov', '41 GB')}
  </div>`);
  await page.evaluate(({ recent, shared }) => {
    const art = document.querySelector('#files-artifacts');
    art.insertAdjacentHTML('beforebegin', recent);
    art.insertAdjacentHTML("beforebegin", shared);
  }, {
    recent: `<section class="mk-section"><h2>Recent <span class="mk-tip" title="Files you opened or changed, newest first">i</span><span class="more">Show all</span></h2><div class="mk-box">
      ${row(FILE, 'Q4 forecast.xlsx <span class="m" style="margin-left:6px">· My files / Finance</span>', 'Today 09:12 · you', '84 KB')}
      ${row(FILE, 'pitch-deck.pptx <span class="m" style="margin-left:6px">· site-builder / docs</span>', 'Today 08:40 · Claude #14', '6.1 MB', { mark: true })}
      ${row(FILE, 'IMG_2231.HEIC <span class="m" style="margin-left:6px">· My files / Photos</span>', 'Yesterday · you', '2.8 MB', { pin: true })}
      ${row(FILE, 'contract-v3.pdf <span class="m" style="margin-left:6px">· finance / legal</span>', '6 Dec · Asha', '412 KB')}
    </div></section>`,
    shared: `<section class="mk-section"><h2>Shared with me <span class="mk-tip" title="Files and folders people shared with you by name, from any organization">i</span></h2><div class="mk-box">
      ${row(FOLDER, 'Wedding photos <span class="m" style="margin-left:6px">· from Priya (Personal)</span>', '2 Dec', '3.1 GB')}
      ${row(FILE, 'Lease 2027.pdf <span class="m" style="margin-left:6px">· from Mark · can edit</span>', '29 Nov', '220 KB')}
    </div></section>`,
  });
  await page.evaluate(({ tiles }) => {
    const grid = document.querySelector('#files-gallery');
    grid?.insertAdjacentHTML('afterbegin', tiles);
    const h = document.querySelector('#files-artifacts-title');
    h?.insertAdjacentHTML('afterend', '<div class="mk-chips"><span class="mk-chip on">All</span><span class="mk-chip">Bookmarked</span><span class="mk-chip">From tasks</span></div>');
  }, { tiles: typeTile('XLSX', 'Q4 forecast.xlsx', 'My files', true) + msgTile('Use the 2026 rates; the 2025 ones in the sheet are wrong. I fixed rows 4–19 and left a note…', '') });
  await shoot('01-files-root');

  // 2. A folder of My files: columns, sort by modified, the ⋯ menu.
  await draw(page, `<div class="mk-box" style="position:relative">${head('modified')}
    ${row(FOLDER, 'Photos', 'Today 09:01', '14.9 GB', { pin: true })}
    ${row(FOLDER, 'Finance', 'Today 09:12', '1.2 GB')}
    ${row(FILE, 'Q4 forecast.xlsx', 'Today 09:12', '84 KB', { mark: true, sel: true })}
    ${row(FILE, 'Passport scan.pdf', '4 Dec', '1.9 MB', { pin: true })}
    ${row(FILE, 'notes.md', '30 Nov', '6 KB')}
    ${row(FILE, 'holiday.mp4', '12 Nov', '1.6 GB')}
    <div class="mk-menu" style="right:90px; top:250px">
      <div><span>Open</span><kbd>↵</kbd></div><div><span>Download</span></div><div><span>Ask about this…</span></div><div><span>Start a task with it…</span></div><hr>
      <div class="hl"><span>✓ Bookmark</span><kbd>B</kbd></div><div><span>Share…</span></div><div><span>Versions</span></div><div><span>Keep on this device</span></div><hr>
      <div><span>Rename</span><kbd>F2</kbd></div><div><span>Move to…</span></div><div><span>Delete</span><kbd>⌘⌫</kbd></div>
    </div></div>`);
  await page.evaluate(() => { document.querySelectorAll('.mk-section, #files-artifacts').forEach((n: any) => n.remove());
    const c = document.querySelector('.files-crumbs'); if (c) c.innerHTML = '<a class="files-crumb files-crumb-root">personal</a><span class="files-sep">/</span><a class="files-crumb" aria-current="page">My files</a>'; });
  await shoot('02-folder-list');

  // 3. Photos as a photo view (by day) and grid.
  const photos = Array.from({ length: 22 }, (_, i) => `<i style="background:${i % 5 === 3 ? `url(${IMG}) center/cover` : hue(i * 37)}"></i>`);
  await draw(page, `<div class="mk-photos"><div class="mk-day">Today</div>${photos.slice(0, 7).join('')}<div class="mk-day">7 December</div>${photos.slice(7, 15).join('')}<div class="mk-day">November 2026</div>${photos.slice(15).join('')}</div>`);
  await page.evaluate((tools) => { document.querySelector('.mk-tools')?.remove(); document.querySelector('.files-bar')?.insertAdjacentHTML('beforeend', tools);
    const c = document.querySelector('.files-crumbs'); if (c) c.innerHTML = '<a class="files-crumb files-crumb-root">personal</a><span class="files-sep">/</span><a class="files-crumb">My files</a><span class="files-sep">/</span><a class="files-crumb" aria-current="page">Photos</a>'; }, barTools({ photo: true }));
  await shoot('03-photo-view');

  // 4. Versions of a file.
  await draw(page, `<div class="mk-box">${head('modified')}${row(FILE, 'Q4 forecast.xlsx', 'Today 09:12', '84 KB', { sel: true })}</div>`, '#files-body', `<div class="mk-modal"><div class="mk-card">
    <h3>Versions · Q4 forecast.xlsx <span class="mk-tip" title="Every saved version from the last 30 days">i</span></h3>
    <div class="mk-v sel"><span><b>Today 09:12</b> · you</span><span class="m">Current</span><small>84 KB</small><small></small></div>
    <div class="mk-v"><span><b>Today 08:31</b> · Claude #14</span><span><button class="btn sm">Restore</button> <button class="btn sm">Download</button></span><small>81 KB · “Fixed rows 4–19”</small><small></small></div>
    <div class="mk-v"><span><b>5 Dec 17:02</b> · Asha</span><span></span><small>79 KB</small><small></small></div>
    <div class="mk-v"><span><b>1 Dec 11:45</b> · you (offline, merged)</span><span></span><small>77 KB</small><small></small></div>
    <div class="mk-v"><span><b>28 Nov 10:03</b> · you · uploaded</span><span></span><small>76 KB</small><small></small></div>
    <div class="mk-foot"><button class="btn sm">Close</button></div></div></div>`);
  await shoot('04-versions');
  await page.evaluate(() => document.querySelector('.mk-modal')?.remove());

  // 5. Trash: an entry of the view picker (where Available offline already is), not a tab.
  await draw(page, `<div class="mk-box">${head('modified').replace('Modified ↓', 'Deleted ↓').replace('>Modified<', '>Deleted<')}
    ${row(FILE, 'old-budget.xlsx <span class="m" style="margin-left:6px">· Finance</span>', 'Today 08:55 · you', '70 KB')}
    ${row(FOLDER, 'Scans 2019 <span class="m" style="margin-left:6px">· My files</span>', '2 Dec · you', '2.2 GB')}
    ${row(FILE, 'draft.md <span class="m" style="margin-left:6px">· notes</span>', '22 Nov · Claude #9', '3 KB')}
  </div><p class="muted" style="font-size:var(--fs-12);margin:8px 2px">Restore puts an item back where it was. Items go for good 30 days after deletion.</p>`);
  await page.evaluate(() => { const c = document.querySelector('.files-crumbs'); if (c) c.innerHTML = '<span class="files-crumb" style="display:inline-flex;gap:6px;align-items:center">🗑 Trash · My files</span>'; document.querySelector('.mk-tools')?.remove(); });
  await shoot('05-trash');

  await page.evaluate(() => { const c = document.querySelector('.files-crumbs'); if (c) c.innerHTML = '<a class="files-crumb files-crumb-root">personal</a><span class="files-sep">/</span><a class="files-crumb" aria-current="page">My files</a>'; });
  // 6. Sharing with people, a live link, expiry, upload-only.
  await draw(page, `<div class="mk-box">${head('name')}${row(FOLDER, 'Photos', 'Today 09:01', '14.9 GB', { sel: true })}</div>`, '#files-body', `<div class="mk-modal"><div class="mk-card">
    <h3>Share “Photos”</h3>
    <div class="mk-field"><input placeholder="Add people by name or email"><span class="mk-sel">Can view ▾</span><button class="btn sm primary">Share</button></div>
    <div class="mk-person"><span class="mk-av" style="background:#6a5acd">A</span><span>You<br><small class="muted">owner</small></span></div>
    <div class="mk-person"><span class="mk-av" style="background:#d9822b">P</span><span>Priya Raman<br><small class="muted">priya@example.com</small></span><span class="mk-sel">Can edit ▾</span></div>
    <div class="mk-person"><span class="mk-av" style="background:#2f9e6f">M</span><span>Mark Li<br><small class="muted">mark@example.com · until 31 Dec</small></span><span class="mk-sel">Can view ▾</span></div>
    <div class="mk-link"><div class="r"><b>Link</b><span class="mk-sel" style="margin-left:0">Anyone with the link ▾</span><span class="mk-sel" style="margin-left:0" title="Always shows the newest version">Can view, latest ▾</span><span class="mk-sel" style="margin-left:0">Expires 31 Dec ▾</span></div>
      <div class="r"><code style="flex:1;font-size:12px;color:var(--ink-2)">tavya.io/share/files/k3P9…x2</code><button class="btn sm">Copy</button></div>
      <div class="r muted" style="font-size:12px">Other link kinds: <span class="mk-chip">Snapshot</span><span class="mk-chip">Upload only</span></div></div>
    <div class="mk-foot"><button class="btn sm">Done</button></div></div></div>`);
  await shoot('06-share');
  await page.evaluate(() => document.querySelector('.mk-modal')?.remove());

  // 7. The phone app: Keep on this device on a row's menu, and the device's own view.
  await page.setViewportSize({ width: 390, height: 780 });
  await draw(page, `<div class="mk-box" style="position:relative">
    ${row(FOLDER, 'Photos', 'Today', '14.9 GB', { pin: true })}${row(FILE, 'Passport scan.pdf', '4 Dec', '1.9 MB', { pin: true })}${row(FILE, 'Q4 forecast.xlsx', 'Today', '84 KB', { sel: true })}${row(FILE, 'notes.md', '30 Nov', '6 KB')}
    <div class="mk-menu" style="right:16px; top:262px"><div><span>Open</span></div><div><span>Share…</span></div><div><span>Bookmark</span></div><hr>
      <div class="hl"><span>☐ Keep on this device</span></div><div style="color:var(--ink-3);font-size:12px;padding-top:0"><span>Opened files are kept until space is needed</span></div></div></div>`);
  await page.evaluate(() => { document.querySelectorAll('.mk-head').forEach((n: any) => n.remove()); document.querySelectorAll('.mk-row').forEach((n: any) => { n.style.gridTemplateColumns = '1fr 64px 24px'; n.children[2].remove(); }); });
  await shoot('07-phone-keep');
});
