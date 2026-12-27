// upload_file through every door a page has for a file (browser-extension/driver.js § files), in a real Chromium,
// through the very command layer the extension and tavya's browser on a person's computer run
// (browser-extension/lib/commands.js), over the same CDP calls chrome.debugger makes (tavya #1786: the Chrome Web
// Store's "Select file" button, whose real <input type=file> is hidden, could not be given a file).
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest';
// @ts-expect-error plain ES module of the extension, no types
import { acceptNote } from '../browser-extension/lib/commands.js';
import { commandsPage, uidIn as uid, type CommandsPage } from './helpers/agent-commands-page.js';

let at: CommandsPage;
const ZIP = { name: 'extension.zip', type: 'application/zip', data: Buffer.from('PK\u0003\u0004 the extension').toString('base64') };
const NOTES = { name: 'notes.txt', type: 'text/plain', data: Buffer.from('second file').toString('base64') };

// What the page received, wherever it came from: names, sizes and the text of each file, and how.
const RECEIVER = `<script>
  window.got = [];
  window.take = async (files, how) => { for (const f of files) got.push({ name: f.name, size: f.size, text: await f.text(), how }); document.title = 'got ' + got.length; };
</script>`;

beforeAll(async () => { at = await commandsPage(); }, 60_000);
afterAll(async () => { await at?.close(); });
beforeEach(() => { at.policy = { otherSites: 'allow', ordinaryActions: 'allow', sites: {} }; });

const run = (name: string, args: Record<string, unknown> = {}, approved?: Record<string, unknown>) => at.run(name, args, approved);
const open = (html: string) => at.open(html, RECEIVER);
const got = () => at.page.evaluate(() => (globalThis as any).got as Array<{ name: string; size: number; text: string; how: string }>);

it('the Chrome Web Store’s dialog: a "Select file" button whose input is hidden takes the file (its chooser is answered)', async () => {
  const snap = await open(`<div role="dialog" aria-label="Add new item"><button id="pick">Select file</button>
    <input id="f" type="file" accept=".zip" style="display:none" onchange="take(this.files, 'input')">
    <script>pick.onclick = () => f.click();</script></div>`);
  // The hidden input is not in the tree: only its button is.
  expect(snap).not.toMatch(/uid=\d+ (?!button).*Select file/);
  const answer = await run('upload_file', { uid: uid(snap, /button "Select file"/), files: [ZIP] });
  expect(answer).toMatchObject({ uploaded: 'extension.zip', via: 'chooser' });
  expect(answer.notes).toBeUndefined();
  expect(await got()).toEqual([{ name: 'extension.zip', size: 18, text: 'PK\u0003\u0004 the extension', how: 'input' }]);
});

it('a file input itself, even one that is hidden, a label for one and a zone with its input inside take the file directly', async () => {
  let snap = await open(`<label for="cv">Résumé</label><input id="cv" type="file" style="opacity:0;width:1px;height:1px" onchange="take(this.files, 'input')">`);
  expect(await run('upload_file', { uid: uid(snap, /button "Résumé"|textbox "Résumé"|"Résumé"/), files: [ZIP] })).toMatchObject({ via: 'input' });
  snap = await open(`<div role="button" aria-label="Drop files here" style="width:300px;height:100px;border:1px dashed">Drop files here
    <input type="file" hidden onchange="take(this.files, 'zone input')"></div>`);
  expect(await run('upload_file', { uid: uid(snap, /button "Drop files here"/), files: [ZIP] })).toMatchObject({ via: 'input' });
  expect((await got()).map((file) => file.how)).toEqual(['zone input']);
});

it('an input in a closed shadow root behind a button, and multiple files where the input takes several (one where it takes one is refused)', async () => {
  const snap = await open(`<file-picker></file-picker><script>
    customElements.define('file-picker', class extends HTMLElement { constructor() { super(); const root = this.attachShadow({ mode: 'closed' });
      root.innerHTML = '<button>Browse…</button><input type="file" multiple hidden>';
      const [button, input] = root.children; button.onclick = () => input.click(); input.onchange = () => take(input.files, 'shadow'); } });
    </script><button onclick="one.click()">Add one</button><input id="one" type="file" hidden onchange="take(this.files, 'one')">`);
  expect(await run('upload_file', { uid: uid(snap, /button "Browse…"/), files: [ZIP, NOTES] })).toMatchObject({ via: 'chooser', uploaded: 'extension.zip, notes.txt' });
  expect((await got()).map((file) => `${file.name} ${file.how}`)).toEqual(['extension.zip shadow', 'notes.txt shadow']);
  await expect(run('upload_file', { uid: uid(snap, /button "Add one"/), files: [ZIP, NOTES] })).rejects.toThrow(/takes one file; 2 were given/);
});

it('a page that asks with showOpenFilePicker() gets real file handles of the files', async () => {
  const snap = await open(`<button onclick="showOpenFilePicker({ types: [{ accept: { 'application/zip': ['.zip'] } }] })
    .then(async (handles) => { window.isHandle = handles[0] instanceof FileSystemFileHandle; take([await handles[0].getFile()], 'picker'); })
    .catch((e) => { document.title = String(e); })">Open package</button>`);
  expect(await run('upload_file', { uid: uid(snap, /button "Open package"/), files: [ZIP] })).toMatchObject({ via: 'picker' });
  await expect.poll(got).toEqual([{ name: 'extension.zip', size: 18, text: 'PK\u0003\u0004 the extension', how: 'picker' }]);
  expect(await at.page.evaluate(() => (globalThis as any).isHandle)).toBe(true);
  // The page's own picker is back afterwards: tavya armed it for that one click only.
  expect(await at.page.evaluate(() => /native code/.test(String((globalThis as any).showOpenFilePicker)))).toBe(true);
});

it('a drop zone that takes files only when they are dropped on it gets them dropped', async () => {
  const snap = await open(`<div id="zone" role="region" aria-label="Upload area" style="width:300px;height:120px;border:2px dashed">Drag your video here</div><script>
    zone.addEventListener('dragover', (e) => e.preventDefault());
    zone.addEventListener('drop', (e) => { e.preventDefault(); take(e.dataTransfer.files, 'drop'); });</script>`);
  expect(await run('upload_file', { uid: uid(snap, /region "Upload area"/), files: [ZIP] })).toMatchObject({ via: 'drop' });
  expect(await got()).toEqual([expect.objectContaining({ name: 'extension.zip', how: 'drop' })]);
});

it('says what it could not do: a button that pays is no file control, and nothing at all takes a file', async () => {
  const snap = await open(`<button onclick="document.title='paid'">Pay now</button><p>Just text</p>`);
  await expect(run('upload_file', { uid: uid(snap, /button "Pay now"/), files: [ZIP] })).rejects.toThrow(/“Pay now” is not a file control: it buys/);
  expect(await at.page.title()).toBe('Page');
  await expect(run('upload_file', { uid: uid(snap, /text "Just text"/), files: [ZIP] })).rejects.toThrow(/took no file: it has no file input, clicking it opened no file chooser/);
});

it('a plain click that opens a file chooser says how to give it the file (upload_file with that uid)', async () => {
  const snap = await open(`<button id="pick" onclick="f.click()">Select file</button><input id="f" type="file" hidden>`);
  const button = uid(snap, /button "Select file"/);
  const answer = await run('click', { uid: button });
  expect(answer.notes).toEqual([`The page opened a file chooser, which tavya closed (nothing was chosen). To choose a file, call upload_file {uid: "${button}", file_path}.`]);
});

it('asks the person first where their settings say an upload asks, and names the files on the card', async () => {
  at.policy = { otherSites: 'allow', ordinaryActions: 'ask', sites: {} };
  const snap = await open(`<button onclick="f.click()">Select file</button><input id="f" type="file" hidden onchange="take(this.files, 'input')">`);
  const button = uid(snap, /button "Select file"/);
  const refused = await run('upload_file', { uid: button, files: [ZIP] }).catch((error: any) => error);
  expect(refused.extra).toMatchObject({ code: 'needs_approval', kind: 'upload', label: 'extension.zip' });
  expect(await got()).toEqual([]);
  const site = refused.extra.site;
  expect(await run('upload_file', { uid: button, files: [ZIP] }, { kind: 'upload', label: 'extension.zip', site })).toMatchObject({ via: 'chooser', did: { kind: 'upload' } });
  expect(await got()).toHaveLength(1);
});

it('notes a file the input does not ask for (accept)', () => {
  expect(acceptNote('.zip,application/zip', [{ name: 'a.zip', type: 'application/zip' }])).toBeUndefined();
  expect(acceptNote('image/*', [{ name: 'shot.png', type: 'image/png' }, { name: 'a.pdf', type: 'application/pdf' }])).toBe('The page asks for image/*: it may refuse a.pdf.');
  expect(acceptNote('', [{ name: 'a.pdf', type: 'application/pdf' }])).toBeUndefined();
});
