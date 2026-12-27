// What a person does in a browser that agents in a person's browser could not (tavya #1786), through the command
// layer the extension and tavya's browser on a person's computer share, in a real Chromium: JavaScript dialogs
// (which held up the very click that opened one until the command timed out), hover menus, drag and drop,
// Chrome's date and time pickers, downloads, JavaScript in the page (evaluate_script), and chrome-devtools' own names
// for actions (press_key, fill_form, select_page).
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error plain ES module of the extension, no types
import * as driver from '../browser-extension/driver.js';
import { commandsPage, TAB, uidIn as uid, type CommandsPage } from './helpers/agent-commands-page.js';

let at: CommandsPage;
beforeAll(async () => { at = await commandsPage(); }, 60_000);
afterAll(async () => { await at?.close(); });
beforeEach(() => { at.policy = { otherSites: 'allow', ordinaryActions: 'allow', sites: {} }; });
const title = () => at.page.title();

it('a click that opens confirm() answers at once, naming the dialog; nothing else runs there until handle_dialog answers it', async () => {
  const snap = await at.open(`<button onclick="document.title = confirm('Delete the repository?') ? 'deleted' : 'kept'">Remove</button><p>Settings</p>`);
  const started = Date.now();
  const clicked = await at.run('click', { uid: uid(snap, /button "Remove"/) });
  expect(Date.now() - started).toBeLessThan(5000);
  expect(clicked).toMatchObject({ page_id: 1, dialog: { type: 'confirm', message: 'Delete the repository?' } });
  expect(clicked.notes).toEqual(['The page shows a confirm dialog: “Delete the repository?”. Answer it with handle_dialog {answer: "accept" | "dismiss"}: nothing else works on this page until it is answered.']);
  // Anything else is refused at once (it would wait on the dialog), saying the same.
  await expect(at.run('take_snapshot')).rejects.toThrow(/shows a confirm dialog: “Delete the repository\?”/);
  expect(await at.run('handle_dialog', { answer: 'dismiss' })).toMatchObject({ answered: 'dismiss', title: 'kept' });
  await expect(at.run('handle_dialog', {})).rejects.toThrow('No dialog is open on this page.');
});

it('accepting a confirm is judged as clicking its OK: one that deletes asks where deleting asks, and goes on once approved', async () => {
  at.policy = { otherSites: 'allow', ordinaryActions: 'ask', sites: {} };
  const snap = await at.open(`<button onclick="document.title = confirm('Delete the repository?') ? 'deleted' : 'kept'">Continue</button>`);
  // "Continue" is no word that asks; the dialog's is.
  await at.run('click', { uid: uid(snap, /button "Continue"/) });
  const asked = await at.run('handle_dialog', { answer: 'accept' }).catch((error: any) => error);
  expect(asked.extra).toMatchObject({ code: 'needs_approval', kind: 'delete', label: 'Delete the repository?' });
  // Still open, unanswered (the page itself is held up by it: its title cannot even be read now).
  await expect(at.run('take_snapshot')).rejects.toThrow(/shows a confirm dialog/);
  const approved = { kind: 'delete', label: 'Delete the repository?', site: asked.extra.site };
  expect(await at.run('handle_dialog', { answer: 'accept' }, approved)).toMatchObject({ answered: 'accept', title: 'deleted', did: { kind: 'delete' } });
});

it('alert and prompt: an alert is accepted; a prompt takes the text typed into it', async () => {
  const snap = await at.open(`<button onclick="alert('Saved'); document.title = 'after alert'">Save</button>
    <button onclick="document.title = 'Hello ' + prompt('Your name?', 'guest')">Greet</button>`);
  expect((await at.run('click', { uid: uid(snap, /button "Save"/) })).dialog).toEqual({ type: 'alert', message: 'Saved' });
  expect(await at.run('handle_dialog', {})).toMatchObject({ title: 'after alert' });
  expect((await at.run('click', { uid: uid(snap, /button "Greet"/) })).dialog).toEqual({ type: 'prompt', message: 'Your name?', default_prompt: 'guest' });
  expect(await at.run('handle_dialog', { answer: 'accept', prompt_text: 'Ada' })).toMatchObject({ title: 'Hello Ada' });
});

it('a dialog the person answers in the window frees the page too', async () => {
  const snap = await at.open(`<button onclick="document.title = confirm('Leave the group?') ? 'left' : 'stayed'">Leave</button>`);
  expect((await at.run('click', { uid: uid(snap, /button "Leave"/) })).dialog).toMatchObject({ type: 'confirm' });
  await at.cdp.send('Page.handleJavaScriptDialog', { accept: false });
  await expect.poll(title).toBe('stayed');
  expect((await at.run('take_snapshot')).snapshot).toContain('button "Leave"');
});

it('hover opens a menu that shows on hover; drag moves a card, an HTML drag and a pointer drag alike', async () => {
  let snap = await at.open(`<style>#menu { display: none } #account:hover + #menu, #menu:hover { display: block }</style>
    <button id="account">Account</button><div id="menu"><a href="#signout">Sign out</a></div>`);
  expect(snap).not.toContain('Sign out');
  await at.run('hover', { uid: uid(snap, /button "Account"/) });
  expect((await at.run('take_snapshot')).snapshot).toContain('link "Sign out"');

  snap = await at.open(`<div id="todo" role="list" aria-label="To do" style="height:120px;border:1px solid">
      <div role="listitem" draggable="true" id="card" ondragstart="event.dataTransfer.setData('text/plain', 'card')">Write the release notes</div></div>
    <div id="done" role="list" aria-label="Done" style="height:120px;border:1px solid"
      ondragover="event.preventDefault()" ondrop="event.preventDefault(); done.append(card); document.title = 'moved ' + event.dataTransfer.getData('text/plain')"></div>
    <div id="knob" role="slider" aria-label="Volume" aria-valuenow="0" style="width:20px;height:20px;background:#333;position:absolute;left:20px;top:300px"></div>
    <script>
      knob.addEventListener('pointerdown', (e) => { knob.setPointerCapture(e.pointerId); knob.dragging = e.clientX; });
      knob.addEventListener('pointerup', (e) => { if (knob.dragging !== undefined) document.title += ' slid ' + Math.round(e.clientX - knob.dragging); knob.dragging = undefined; });
    </script><div id="end" role="note" aria-label="Loud" style="position:absolute;left:320px;top:300px;width:20px;height:20px">x</div>`);
  expect(await at.run('drag', { from_uid: uid(snap, /listitem/), to_uid: uid(snap, /list "Done"/) })).toMatchObject({ dragged: true });
  expect(await title()).toBe('moved card');
  await at.run('drag', { from_uid: uid(snap, /slider "Volume"/), to_uid: uid(snap, /note "Loud"/) });
  expect(await title()).toBe('moved card slid 300');
});

it('fills Chrome’s own pickers (a date, a time, a colour) and a select, with chrome-devtools’ names for the actions', async () => {
  const snap = await at.open(`<label>Due <input type="date" id="due" onchange="document.title = 'due ' + this.value"></label>
    <label>At <input type="time" id="at"></label><label>Colour <input type="color" id="colour"></label>
    <label>Size <select id="size"><option>S</option><option>M</option></select></label>`);
  // The date field, its time field by one of its parts (the snapshot shows its spinbuttons too), a colour, a select.
  const filled = await at.run('fill_form', { elements: [{ uid: uid(snap, /Date "Due"/), value: '2026-12-31' }, { uid: uid(snap, /spinbutton "Hours/), value: '14:30' },
    { uid: uid(snap, /ColorWell "Colour"/), value: '#ff0000' }, { uid: uid(snap, /combobox "Size"/), value: 'M' }] });
  expect(filled).toMatchObject({ filled: 4 });
  expect(await at.page.evaluate(() => ['due', 'at', 'colour', 'size'].map((id) => (globalThis as any).document.getElementById(id).value as string)))
    .toEqual(['2026-12-31', '14:30', '#ff0000', 'M']);
  expect(await title()).toBe('due 2026-12-31');
  await expect(at.run('fill', { uid: uid(snap, /Date "Due"/), value: 'next Friday' })).rejects.toThrow(/not a value that field takes/);
  // press_key is type_text's key; select_page picks a page.
  expect(await at.run('select_page', { page_id: 1 })).toMatchObject({ page_id: 1, selected: true });
  await at.page.focus('#size');
  await at.run('press_key', { key: 'Escape' });
});

describe('downloads come back to the agent where the person lets agents download (#1786)', () => {
  const pdf = Buffer.from('%PDF-1.4\n% invoice 12\n%%EOF\n');
  const attachment = (res: import('node:http').ServerResponse) => {
    res.writeHead(200, { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="invoice 12.pdf"', 'content-length': pdf.length });
    res.end(pdf);
  };

  it('a link to an attachment: its file in the answer when downloads are allowed, stopped with a note when not', async () => {
    at.serve('/invoice', attachment);
    let snap = await at.open('<a href="/invoice">Download invoice</a>');
    at.policy = { ...at.policy, downloads: 'allow' };
    const got = await at.run('click', { uid: uid(snap, /link "Download invoice"/) });
    expect(got.downloads).toEqual([{ name: 'invoice 12.pdf', type: 'application/pdf', data: pdf.toString('base64') }]);
    // The page stays where it was (a download is no navigation).
    expect(got.url).toMatch(/\/p\d+$/);

    at.policy = { ...at.policy, downloads: undefined };
    snap = await at.open('<a href="/invoice">Download invoice</a>');
    const stopped = await at.run('click', { uid: uid(snap, /link "Download invoice"/) });
    expect(stopped.downloads).toBeUndefined();
    expect(stopped.notes.join(' ')).toMatch(/download \(invoice 12\.pdf\) was stopped: downloads are off/);
  });

  it('a file the page makes itself (a blob: link) and a PDF it opens (no download setting needed)', async () => {
    at.policy = { ...at.policy, downloads: 'allow' };
    const snap = await at.open(`<button onclick="const a = document.createElement('a'); a.href = window.URL.createObjectURL(new Blob(['a,b\\n1,2\\n'], {type: 'text/csv'})); a.download = 'report.csv'; document.body.append(a); a.click()">Export</button>`);
    const exported = await at.run('click', { uid: uid(snap, /button "Export"/) });
    expect(exported.downloads).toEqual([{ name: 'report.csv', type: 'text/csv', data: Buffer.from('a,b\n1,2\n').toString('base64') }]);

    at.policy = { ...at.policy, downloads: undefined };
    at.serve('/view.pdf', (res) => { res.writeHead(200, { 'content-type': 'application/pdf' }); res.end(pdf); });
    const opened = await at.run('navigate_page', { url: `${at.origin}/view.pdf` });
    expect(opened.downloads).toEqual([{ name: 'view.pdf', type: 'application/pdf', data: pdf.toString('base64') }]);
  });
});

describe('evaluate_script: JavaScript in the page, judged as a security change (#1786)', () => {
  const draw = `<canvas id="board" width="200" height="100"></canvas>
    <script>window.board = { cells: [] }; document.getElementById('board').addEventListener('click', (e) => window.board.cells.push([e.offsetX, e.offsetY]));</script>
    <p id="total" data-cents="1299">Total</p>`;

  it('asks the person first, with the script itself on the card, and runs it once approved: its result comes back', async () => {
    const snap = await at.open(draw);
    const fn = '(el) => ({ cents: Number(el.dataset.cents), cells: window.board.cells.length })';
    const asked = await at.run('evaluate_script', { function: fn, args: [uid(snap, /StaticText "Total"|paragraph/)] }).catch((error: any) => error);
    expect(asked.extra).toMatchObject({ code: 'needs_approval', kind: 'script', label: fn });
    const approved = { kind: 'script', label: fn, site: asked.extra.site };
    const ran = await at.run('evaluate_script', { function: fn, args: [uid(snap, /StaticText "Total"|paragraph/)] }, approved);
    expect(ran).toMatchObject({ result: '{"cents":1299,"cells":0}', did: { kind: 'script' } });
    // Another script is another ask: an approval covers that script only.
    await expect(at.run('evaluate_script', { function: '() => document.cookie' }, approved)).rejects.toMatchObject({ extra: { code: 'needs_approval' } });
  });

  it('a promise is awaited, a throw comes back as its error, and a page’s CSP has no say', async () => {
    const approve = (fn: string) => ({ kind: 'script', label: fn, site: new URL(at.origin).host });
    await at.open(draw, `<meta http-equiv="Content-Security-Policy" content="script-src 'self' 'unsafe-inline'">`);
    const later = '() => new Promise((resolve) => setTimeout(() => resolve(document.title), 50))';
    expect(await at.run('evaluate_script', { function: later }, approve(later))).toMatchObject({ result: '"Page"' });
    const thrown = '() => { throw new Error("no board") }';
    expect((await at.run('evaluate_script', { function: thrown }, approve(thrown))).error).toMatch(/no board/);
  });

  it('is refused on a page where tavya typed a saved login (a script could read it)', async () => {
    await at.open('<label>Password <input type="password" id="pw"></label>');
    await driver.remember(TAB, { node: 1 }, 'hunter2-secret');
    const fn = '() => document.getElementById("pw").value';
    await expect(at.run('evaluate_script', { function: fn }, { kind: 'script', label: fn, site: new URL(at.origin).host })).rejects.toThrow(/typed a saved login into it/);
    driver.forgetSecrets(TAB);
  });
});
