// What an agent's command does in a tab (wiki features/browser-extension § Mechanism), and what
// tavya stops on the way (a site agents may not use, a file chooser): one implementation
// for every browser tavya drives for a person. Its hosts own the tabs and the connection:
// - the tavya extension (background.js): tabs it opened in its agents' window, CDP through chrome.debugger;
// - tavya's browser on a person's computer (src/relay/local-browser.mjs, started by `tavya relay`):
//   a Chrome of its own, CDP over the pipe the relay holds to it (no port).
// Agents act freely. Only borrowing the person's identity asks (needs_site): a site this browser holds
// sign-in data for (host.signedIn; tavya's own browser has none to borrow, so it never asks), or a single
// sign-on into a site not yet lent. The person lends the site once, and tavya sends the command again.
// A navigation stopped on its way (a redirect, a link) leaves the tab on tavya's held page (lib/held-page.js), never
// on Chrome's "blocked by Chrome", and goes on by itself once the site is lent (resumeHeld, on tavya's new policy).
import { siteAccess, ssoTarget, hostOf, siteKey } from './policy.js';
import { heldBody, HELD_HEADERS } from './held-page.js';

const UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
/** How long a click upload_file makes waits for the file chooser it should open. */
const CHOOSER_MS = 3000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** How long Show tab's live view waits for Chrome to paint the page before saying it is not being painted. */
const VIEW_PAINT_MS = 5000;
/** `promise`, or `error()` thrown after `ms` (the promise's own late answer or failure is dropped). */
function within(promise, ms, error) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(error()), ms); })])
    .finally(() => { clearTimeout(timer); promise.catch(() => {}); });
}
/** The largest file a download brings back to the agent (it crosses tavya's socket in one answer). */
export const DOWNLOAD_MAX_BYTES = 15 * 1024 * 1024;

/** The name a download's response gives its file (Content-Disposition), else its address's last part. */
export function downloadName(disposition, url, type) {
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)?''([^;]+)/i.exec(String(disposition ?? ''));
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(String(disposition ?? ''));
  let name = '';
  try { name = star ? decodeURIComponent(star[1].trim()) : plain ? plain[1].trim() : decodeURIComponent(new URL(url).pathname.split('/').pop() ?? ''); } catch { name = plain?.[1] ?? ''; }
  name = name.replace(/[\\/\x00-\x1f]/g, '_').replace(/^\.+/, '').slice(0, 150) || 'download';
  if (!/\.[a-z0-9]{1,8}$/i.test(name) && /pdf/.test(type ?? '')) name += '.pdf';
  return name;
}

/** Does Chrome show a response of this type as a page (else it downloads it)? A PDF opens in its viewer. */
const SHOWN = /^(text\/|image\/|video\/|audio\/|application\/(xhtml\+xml|xml|json|pdf|javascript)$|multipart\/)/i;

/** The files of an upload_file command: `files` [{name, type, data}], or (tavya before #1786) one `name`, `type`, `data`.
 *  A large file tavya streamed to this computer first (receive_files) comes as {name, type, size, sha256}, without data. */
export function filesOf(args) {
  const list = Array.isArray(args.files) ? args.files : args.data !== undefined ? [{ name: args.name, type: args.type, data: args.data }] : [];
  return list.slice(0, 20).map((file) => {
    const name = String(file?.name ?? 'file').replace(/[\\/]/g, '_').slice(0, 200) || 'file';
    const type = String(file?.type ?? '');
    if (typeof file?.sha256 === 'string' && file.data === undefined) return { name, type, size: Number(file.size) || 0, sha256: file.sha256 };
    return { name, type, data: String(file?.data ?? '') };
  });
}

/** What the extension says of a large file (tavya's browser on a person's computer takes it: browser-extension has no way to reach their disk). */
export const LARGE_FILES_TEXT = 'Files over 10 MB go only through tavya’s browser on the person’s computer (browser: "computer"), which receives them first; their own browser (the extension) takes up to 10 MB.';

/** What an input's `accept` (".zip,image/*") says of `files`: a note when some are not what it asks for. */
export function acceptNote(accept, files) {
  const rules = String(accept ?? '').split(',').map((rule) => rule.trim().toLowerCase()).filter(Boolean);
  if (!rules.length) return undefined;
  const fits = (file) => rules.some((rule) => rule.startsWith('.') ? file.name.toLowerCase().endsWith(rule)
    : rule.endsWith('/*') ? file.type.toLowerCase().startsWith(rule.slice(0, -1)) : file.type.toLowerCase() === rule);
  const off = files.filter((file) => !fits(file));
  return off.length ? `The page asks for ${accept}: it may refuse ${off.map((file) => file.name).join(', ')}.` : undefined;
}

/** A refusal: its message for the agent, and `extra` (its code, the site…) for tavya. */
export const refuse = (message, extra = {}) => Object.assign(new Error(message), { extra });

/** A JavaScript dialog as an answer shows it ({type, message, default_prompt}). */
export const shownDialog = (dialog) => ({ type: dialog.type, message: dialog.message, ...(dialog.type === 'prompt' ? { default_prompt: dialog.defaultPrompt ?? '' } : {}) });

/** What an agent is told of a dialog the page shows (alert, confirm, prompt, or leaving a page with unsaved changes). */
export function dialogText(dialog) {
  const what = dialog.type === 'beforeunload' ? 'asks whether to leave it (changes made there may be lost)' : `shows a${dialog.type === 'alert' ? 'n' : ''} ${dialog.type} dialog`;
  const said = dialog.message && dialog.type !== 'beforeunload' ? `: “${dialog.message}”` : '';
  const answer = dialog.type === 'alert' ? 'handle_dialog {answer: "accept"}'
    : `handle_dialog {answer: "accept" | "dismiss"${dialog.type === 'prompt' ? ', prompt_text' : ''}}`;
  return `The page ${what}${said}. Answer it with ${answer}: nothing else works on this page until it is answered.`;
}

/** Actions that work while a page shows a dialog (the others would wait on it). */
const BESIDE_DIALOG = new Set(['list_pages', 'new_page', 'close_page', 'handle_dialog']);

/** What the opener's next answer says of a page it opened. */
export function openedNote(pageId, url) {
  const where = /^https?:/i.test(String(url ?? '')) ? ` (${String(url).slice(0, 200)})` : '';
  return `It opened a new tab or window${where}: page ${pageId} of this task (list_pages; pass page_id ${pageId} to use it).`;
}

/**
 * The commands, for a host:
 * - `cdp`: browser-extension/driver.js (its debugger set with useDebugger where it is not chrome.debugger);
 * - `settings()`: `{policy, consoleHosts, server}` as tavya last sent them;
 * - `signedIn(url, tabId)` (optional): does this browser hold sign-in data for the site of `url` (cookies that are
 *   not analytics, stored data)? `tabId`: an agents' tab to ask through. Absent: never (tavya's own browser);
 * - `stopped()`: the person stopped agents in this browser;
 * - `record(entry)`: the browser's own log (which task did what where; no page contents);
 * - `pages`: `open(task)` → {tabId, pageId} (a tab behind the window's own: driver.js § A focused window); `get(task, pageId?)`
 *   → {tabId, pageId} of the task's own page (else refuse with code `no_page`); `list(task)` → [{tabId, pageId, selected}]; `close(tabId)`;
 * - `taskOf(tabId)`: the id of the task a tab agents drive belongs to.
 * - `openForPerson(url)` (the extension only): open `url` (the task's Status in tavya, a held page's link) in a tab of
 *   the person's own, outside the agents' window. Absent: a held page has no link.
 * - `files` (tavya's browser on a person's computer only: src/relay/transfers.mjs): `receive(files, {taskId})` streams
 *   large files from tavya to this computer; `path(file, {taskId, tabId})` is where one received is, for upload_file.
 * Returns `run(message)` (a command tavya sent: its answer, or a refusal thrown), `onEvent(tabId, method, params)`
 * (every CDP event of a tab it drives), `access(url)` (may agents use this page, by the policy it holds; `check`
 * while not looked at in a tab) and `resumeHeld()` (the host calls it on each new policy: held tabs whose site is
 * allowed now go on).
 */
export function agentCommands(host) {
  const cdp = host.cdp;

  // ── policy ────────────────────────────────────────────────────────────────
  /** Sites a task's agents opened with no sign-in data there (what they leave there themselves is theirs): not looked at again. */
  const cleared = new Map();

  /**
   * May agents use `url` (for the task `taskId`, in its tab `tabId`)? siteAccess, then:
   * - a single sign-on into a site not lent (with tavya's `identity` policy) asks for that site (`reason: 'sso'`),
   *   even where the provider's own site is lent;
   * - `check`: allowed unless the browser holds sign-in data there (`reason: 'signed-in'`). Looked at in a tab:
   *   without `tabId` it stays `check`. An error looking counts as signed in.
   * `quick`: only whether it is blocked (a frame of the page).
   */
  async function access(url, taskId, tabId, { quick = false } = {}) {
    const { policy, consoleHosts = [], server } = await host.settings();
    const hosts = [...consoleHosts, ...(server ? [new URL(server).port ? `${hostOf(server)}:${new URL(server).port}` : hostOf(server)] : [])];
    const verdict = siteAccess(policy, url, { consoleHosts: hosts });
    if (verdict.access === 'blocked' || quick) return verdict;
    if (policy?.identity) {
      const sso = ssoTarget(url);
      if (sso) {
        const into = siteAccess({ sites: policy.sites }, sso.to, { consoleHosts: hosts });
        if (into.access === 'blocked') return { ...into, site: into.site || sso.site, via: sso.via };
        if (into.access !== 'allowed') return { access: 'ask', site: sso.site, reason: 'sso', via: sso.via };
      }
    }
    if (verdict.access !== 'check') return verdict;
    if (typeof host.signedIn !== 'function') return { ...verdict, access: 'allowed' };
    if (taskId && cleared.get(taskId)?.has(verdict.site)) return { ...verdict, access: 'allowed' };
    if (tabId === undefined) return verdict;
    const signedIn = await host.signedIn(url, tabId).then((yes) => yes !== false, () => true);
    if (signedIn) return { ...verdict, access: 'ask', reason: 'signed-in' };
    if (taskId) {
      if (!cleared.has(taskId)) cleared.set(taskId, new Set());
      cleared.get(taskId).add(verdict.site);
    }
    return { ...verdict, access: 'allowed' };
  }
  /** The same, for a tab agents drive (judged for the task it belongs to). */
  const tabAccess = async (tabId, url) => access(url, await host.taskOf(tabId), tabId);
  /** May agents read and act in a frame of the page at `url`? A frame is part of its page (its loads are never
   *  stopped: only the page's are), but a site the person blocked for agents stays out of reach there too. One that
   *  is not a web address (about:blank, srcdoc, blob:) is the page's own. */
  const frameJudge = (tabId) => async (url) => !/^https?:/i.test(String(url)) || (await access(url, undefined, tabId, { quick: true })).access !== 'blocked';

  /** Refuse a page (or a navigation's target) agents may not use; name what the agent may do about it.
   * `acted`: the command already did what it was asked (a click whose page then went there); else nothing happened.
   * A site the person has not lent is `needs_site`: tavya asks them, lends it on a yes and sends the command again.
   * `came`: a navigation held on its way there, where it came from (`from`: a site, never an address; `redirect`: a
   * server's redirect took it there), so tavya's ask can say so (wiki features/simple-permissions § Where it came from). */
  function refusal(verdict, url, { acted = false, method, pageId, came } = {}) {
    const extra = { site: verdict.site, url, acted, ...(method ? { method } : {}), ...(typeof pageId === 'number' ? { page_id: pageId } : {}),
      ...(came?.from && came.from !== verdict.site ? { from: came.from, ...(came.redirect ? { redirect: true } : {}) } : {}),
      ...(verdict.reason ? { reason: verdict.reason } : {}),
      ...(verdict.via ? { via: verdict.via } : {}), ...(verdict.category ? { category: verdict.category } : {}) };
    if (verdict.access === 'ask' || verdict.access === 'check') {
      const why = verdict.reason === 'sso' ? `signing in to ${verdict.site} through ${verdict.via} uses the person's identity there`
        : verdict.reason === 'signed-in' ? `the person is signed in to ${verdict.site} in this browser` : `${verdict.site} isn't allowed yet`;
      return refuse(`Asks the person first: ${why}.`, { code: 'needs_site', ...extra });
    }
    const why = verdict.category === 'tavya' ? 'tavya itself is never open to agents.' : `${verdict.why ?? 'not a web page'}.`;
    return refuse(`${verdict.site || url} is blocked: ${why}`, { code: 'blocked', ...extra });
  }

  async function pageInfo(tabId, pageId) {
    const { url, title } = await cdp.location(tabId);
    return { page_id: pageId, url, title };
  }

  /** Refuse a page that is now on a site agents may not use, before acting on it. A navigation
   * tavya stopped on the way to a site the person has allowed since goes on first (a GET: a form's
   * POST is not sent again), so the action happens on the page it was going to. */
  async function checkPage(tabId) {
    const entry = cdp.state(tabId);
    const blocked = entry.blocked;
    let { url } = await cdp.location(tabId);
    const target = blocked?.url ?? url;
    const verdict = await tabAccess(tabId, target);
    if (verdict.access !== 'allowed') throw refusal(verdict, target, { method: blocked?.method, came: blocked?.came });
    if (blocked && await goOn(tabId)) {
      // It may be stopped again on the way (a redirect to another site): asked about in turn.
      ({ url } = await cdp.location(tabId));
      const next = entry.blocked?.url ?? url;
      const now = await tabAccess(tabId, next);
      if (now.access !== 'allowed') throw refusal(now, next, { method: entry.blocked?.method, came: entry.blocked?.came });
      return { url, site: now.site };
    }
    return { url, site: verdict.site };
  }

  /** The navigation tavya stopped in this tab goes on (a GET: a form's POST is not sent again; it is only forgotten).
   * True when it went. */
  async function goOn(tabId) {
    const entry = cdp.state(tabId);
    const blocked = entry.blocked;
    entry.blocked = undefined;
    entry.held = undefined;
    if (blocked?.method !== 'GET') return false;
    entry.loading = true;
    await cdp.send(tabId, 'Page.navigate', { url: blocked.url });
    await cdp.settle(tabId);
    return true;
  }

  /**
   * On each policy tavya sends (a site just lent): every agents' tab held on its way to a site agents may use now goes
   * on, without waiting for an agent's command, as it would have gone had the site been lent before. Only a GET (a
   * form is not sent twice), and only while the tab is still held there (anywhere else it went since leaves it behind).
   * Returns the tabs that went.
   */
  async function resumeHeld() {
    const went = [];
    for (const [tabId, entry] of cdp.tabs) {
      const blocked = entry.blocked;
      if (blocked?.method !== 'GET') continue;
      const verdict = await tabAccess(tabId, blocked.url).catch(() => ({ access: 'ask' }));
      // Decided while it looked (an agent's command took it on, or elsewhere): not this one's to move.
      if (verdict.access !== 'allowed' || entry.blocked !== blocked) continue;
      entry.blocked = undefined;
      entry.held = undefined;
      entry.loading = true;
      went.push(tabId);
      void Promise.resolve(cdp.attach(tabId)).then(() => cdp.send(tabId, 'Page.navigate', { url: blocked.url })).catch(() => { entry.loading = false; });
    }
    return went;
  }

  /**
   * Where a navigation held in this tab came from: the site of the page that a server's redirect took on
   * (`redirect`: Fetch names the request that caused it; its address is the last one let through in this tab),
   * else of the page the tab shows (a link, or the page's own script). Only a site, never an address, and only a
   * web page's: wording for tavya's ask, never a reason to lend anything.
   */
  async function cameFrom(tabId, entry, params) {
    const redirect = typeof params.redirectedRequestId === 'string' && params.redirectedRequestId !== '' && typeof entry.going === 'string';
    const before = redirect ? entry.going : (await cdp.location(tabId).catch(() => ({}))).url;
    if (typeof before !== 'string' || !/^https?:/i.test(before)) return undefined;
    // A site agents may use (lent, or open): judged by the policy alone (no look at sign-in data while Fetch holds the tab).
    if ((await access(before, undefined, tabId, { quick: true }).catch(() => ({ access: 'blocked' }))).access === 'blocked') return undefined;
    const from = siteKey(before);
    return from ? { from, ...(redirect ? { redirect: true } : {}) } : undefined;
  }

  /** Where a held page's link goes: the task's Status in tavya (where its request is decided), on tavya's own host only,
   * and only where the host can open it in a tab of the person's. */
  async function heldLink(taskId) {
    const link = taskId ? statusLinks.get(taskId) : undefined;
    if (!link || typeof host.openForPerson !== 'function') return undefined;
    const { consoleHosts = [], server } = await host.settings();
    let parsed;
    try { parsed = new URL(link); } catch { return undefined; }
    const ours = [...consoleHosts, ...(server ? [new URL(server).host] : [])];
    return /^https?:$/.test(parsed.protocol) && ours.includes(parsed.host) ? parsed.href : undefined;
  }
  /** The task's Status in tavya, by task (from the commands tavya sends: `task.status`). */
  const statusLinks = new Map();

  /** After an action: where the page went, what it opened, and what tavya stopped on the way (a navigation that asks the person first). */
  async function outcome(tabId, pageId) {
    await cdp.settle(tabId);
    const entry = cdp.state(tabId);
    // It just opened a tab or a window (Page.windowOpen): the host makes it the task's in a moment (`opening` while it
    // does), and its note says which page it is. One that never came (a popup Chrome blocked) holds nothing up later.
    const pending = () => entry.opening > 0 || (entry.openedAt !== undefined && Date.now() - entry.openedAt < 1500);
    for (const end = Date.now() + 1500; pending() && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 50));
    // A download being read for the agent (keepDownload): its file comes with this answer.
    for (const end = Date.now() + 10_000; entry.capturing > 0 && Date.now() < end;) await sleep(50);
    const files = entry.downloads.splice(0);
    const notes = entry.notes.splice(0);
    if (entry.blocked) {
      const { url, method, came } = entry.blocked;
      const verdict = await tabAccess(tabId, url);
      // Still held (its tab shows tavya's held page): it goes on by itself once lent (resumeHeld), or on the next command.
      if (verdict.access !== 'allowed') {
        const error = refusal(verdict, url, { acted: true, method, pageId, came });
        throw Object.assign(error, { extra: { ...error.extra, notes } });
      }
      // Lent meanwhile: it goes on now.
      await goOn(tabId);
    }
    return { ...(await pageInfo(tabId, pageId)), ...(notes.length ? { notes } : {}), ...(files.length ? { downloads: files } : {}) };
  }

  /** What an action would land on (DESCRIBE), with a value tavya filled from the vault never among its words (a card or the log shows them). */
  async function describe(tabId, backendNodeId) {
    const described = await cdp.callOn(tabId, backendNodeId, cdp.DESCRIBE);
    if (described?.label) described.label = await cdp.shown(tabId, described.label);
    if (described?.form?.submitLabel) described.form.submitLabel = await cdp.shown(tabId, described.form.submitLabel);
    return described;
  }

  async function node(tabId, uid) {
    const id = cdp.state(tabId).uids.get(String(uid ?? ''));
    if (!id) throw refuse(`No element uid=${uid} in the last snapshot: take_snapshot again.`, { code: 'stale_uid' });
    return id;
  }

  // ── files (driver.js § files: the doors a page has for a file, tried in turn) ──
  /** Set a file input's files: what it took, or a refusal that says why not. */
  async function setFiles(tabId, ref, files) {
    const set = await cdp.setFiles(tabId, ref, files);
    if (set?.error === 'single') throw refuse(`That file input takes one file; ${files.length} were given.`, { code: 'bad_request' });
    if (set?.error === 'disabled') throw refuse('That file input is disabled: the page does not take a file there now.', { code: 'bad_request' });
    if (set?.error) throw refuse('That element is not a file input.', { code: 'bad_request' });
    return set;
  }

  /**
   * Give `files` to the page through the node `target`: its own file input (or the one its label names, or the one in
   * it); else it is clicked, and the file chooser it opens is answered (an <input type=file>'s, or showOpenFilePicker's);
   * else they are dropped on it.
   */
  async function putFiles(tabId, target, files) {
    const input = await cdp.fileInputOf(tabId, target).catch(() => undefined);
    if (input) return { via: 'input', ...(await setFiles(tabId, input, files)) };
    const described = await describe(tabId, target);
    const name = described.label || described.tag || 'it';
    const entry = cdp.state(tabId);
    const armed = await cdp.armPicker(tabId, target, files, CHOOSER_MS + 1000).catch(() => undefined);
    let chooser;
    let waiter;
    const opened = new Promise((resolve) => { waiter = resolve; entry.choosers.push(resolve); });
    try {
      const clicked = await cdp.click(tabId, target).then(() => true, () => false);
      for (const end = Date.now() + CHOOSER_MS; clicked && !chooser && Date.now() < end;) {
        chooser = await Promise.race([opened, sleep(100)]);
        if (!chooser && (await cdp.pickerUsed(tabId, armed)).used) break;
      }
    } finally {
      entry.choosers = entry.choosers.filter((resolve) => resolve !== waiter);
    }
    let picked = await cdp.pickerUsed(tabId, armed, true);
    if (picked.used) {
      for (const end = Date.now() + 10_000; !picked.done && !picked.error && Date.now() < end; picked = await cdp.pickerUsed(tabId, armed)) await sleep(100);
      if (picked.error) throw refuse(`The page asked for the file (showOpenFilePicker), and giving it failed: ${picked.error}`, { code: 'failed' });
      return { via: 'picker' };
    }
    if (chooser?.node) {
      const ref = { node: chooser.node, ...(chooser.session || chooser.frameId !== entry.mainFrameId ? { frame: chooser.frameId } : {}),
        ...(chooser.session ? { session: chooser.session } : {}) };
      if (chooser.mode === 'selectSingle' && files.length > 1) throw refuse(`The page’s file chooser takes one file; ${files.length} were given.`, { code: 'bad_request' });
      return { via: 'chooser', ...(await setFiles(tabId, ref, files)) };
    }
    if (chooser) throw refuse('The page asked for a file in a way tavya cannot answer (a file chooser of no input). Ask the person to choose it there by hand.', { code: 'failed' });
    // Nothing opened: a drop zone that only takes files dropped on it.
    const dropped = await cdp.dropFiles(tabId, target, files).catch(() => undefined);
    if (dropped?.took) return { via: 'drop' };
    throw refuse(`“${name}” took no file: it has no file input, clicking it opened no file chooser, and it took no files dropped on it. `
      + 'take_snapshot and give upload_file the uid of the button or area that asks for the file.', { code: 'bad_request' });
  }

  /** Called when a page of a tab agents drive shows a JavaScript dialog (run() answers at once then). */
  const dialogWatchers = new Set();

  async function run({ name, args = {}, task }) {
    if (await host.stopped()) throw refuse('The person stopped agents in this browser.', { code: 'stopped' });
    if (!task?.id) throw refuse('No task', { code: 'bad_request' });
    if (typeof task.status === 'string') statusLinks.set(task.id, task.status);
    const logged = async (site, outcomeText = 'done') => host.record({ taskId: task.id, num: task.num, site, action: name, outcome: outcomeText });
    // A dialog that opens meanwhile (a click's confirm()) holds up everything the page runs, the action's own last
    // step too: the answer comes now, naming the dialog, instead of when the command times out.
    let watcher;
    const dialogOpened = new Promise((resolve) => {
      watcher = (tabId) => { void Promise.resolve(host.taskOf(tabId)).then((owner) => { if (owner === task.id) resolve(tabId); }, () => {}); };
      dialogWatchers.add(watcher);
    });
    try {
      const working = act(name, args, task, logged);
      const first = await Promise.race([working.then((result) => ({ result })), dialogOpened.then((tabId) => ({ tabId }))]);
      if ('result' in first) return first.result;
      working.catch(() => {});
      const dialog = cdp.state(first.tabId).dialog;
      const pageId = (await host.pages.list(task)).find((page) => page.tabId === first.tabId)?.pageId;
      const { url, title } = await cdp.location(first.tabId).catch(() => ({ url: '', title: '' }));
      await logged('', 'done');
      return { page_id: pageId, url, title, ...(dialog ? { dialog: shownDialog(dialog), notes: [dialogText(dialog)] } : {}) };
    } catch (error) {
      const code = error?.extra?.code;
      if (code === 'needs_site' || code === 'blocked') await logged(error.extra.site ?? '', code === 'needs_site' ? 'asked for site' : 'refused');
      throw error;
    } finally {
      dialogWatchers.delete(watcher);
    }
  }

  async function act(name, args, task, logged) {
    // A page that shows a dialog answers nothing else until the dialog is answered.
    if (!BESIDE_DIALOG.has(name)) {
      const { tabId } = await host.pages.get(task, args.page_id);
      const open = cdp.state(tabId).dialog;
      if (open) throw refuse(dialogText(open), { code: 'dialog', dialog: shownDialog(open) });
    }
    // chrome-devtools' names for what these do here.
    if (name === 'press_key') name = 'type_text';
    if (name === 'fill_form') name = 'fill';
    switch (name) {
      case 'select_page': {
        const { tabId, pageId } = await host.pages.get(task, args.page_id);
        return { ...(await pageInfo(tabId, pageId)), selected: true };
      }
      case 'handle_dialog': {
        const { tabId, pageId } = await host.pages.get(task, args.page_id);
        const entry = cdp.state(tabId);
        const open = entry.dialog;
        if (!open) throw refuse('No dialog is open on this page.', { code: 'bad_request' });
        const answer = args.answer === undefined ? 'accept' : String(args.answer);
        if (!['accept', 'dismiss'].includes(answer)) throw refuse('handle_dialog answer must be accept or dismiss.', { code: 'bad_request' });
        const accept = answer === 'accept';
        const { site } = await checkPage(tabId);
        const text = open.type === 'prompt' && accept && args.prompt_text !== undefined ? { promptText: String(args.prompt_text) } : {};
        await cdp.send(tabId, 'Page.handleJavaScriptDialog', { accept, ...text }, open.session);
        entry.dialog = undefined;
        const result = await outcome(tabId, pageId);
        await logged(site);
        return { ...result, answered: answer };
      }
      case 'hover': {
        const { tabId, pageId } = await host.pages.get(task, args.page_id);
        const { site } = await checkPage(tabId);
        await cdp.hover(tabId, await node(tabId, args.uid));
        await sleep(200);
        await logged(site);
        return await pageInfo(tabId, pageId);
      }
      case 'drag': {
        const { tabId, pageId } = await host.pages.get(task, args.page_id);
        const { site } = await checkPage(tabId);
        const from = await node(tabId, args.from_uid);
        const to = await node(tabId, args.to_uid);
        await cdp.drag(tabId, from, to);
        const result = await outcome(tabId, pageId);
        await logged(site);
        return { ...result, dragged: true };
      }
      case 'list_pages': {
        const pages = [];
        for (const { tabId, pageId, selected } of await host.pages.list(task)) {
          const info = await cdp.attach(tabId).then(() => pageInfo(tabId, pageId)).catch(() => ({ page_id: pageId }));
          pages.push({ ...info, selected });
        }
        return { pages };
      }
      case 'new_page': {
        const url = String(args.url ?? 'about:blank');
        let verdict = await access(url, task.id);
        if (verdict.access !== 'allowed' && verdict.access !== 'check') throw refusal(verdict, url);
        const { tabId, pageId } = await host.pages.open(task);
        // Sign-in data is looked at through a tab: the new one, closed again if the person is asked first.
        if (verdict.access === 'check') {
          verdict = await access(url, task.id, tabId);
          if (verdict.access !== 'allowed') {
            await host.pages.close(tabId).catch(() => {});
            throw refusal(verdict, url);
          }
        }
        if (url !== 'about:blank') {
          cdp.state(tabId).loading = true;
          await cdp.send(tabId, 'Page.navigate', { url });
        }
        const result = await outcome(tabId, pageId);
        await logged(verdict.site);
        return result;
      }
      case 'navigate_page': {
        const { tabId, pageId } = await host.pages.get(task, args.page_id);
        const state = cdp.state(tabId);
        let type = args.type ?? (args.url ? 'url' : 'reload');
        let target;
        // A navigation tavya stopped after its command returned (a page that went on by itself): reloading goes
        // on to it (a GET; a form's POST is not sent again), going anywhere else leaves it behind.
        const stopped = state.blocked;
        state.blocked = undefined;
        state.held = undefined;
        // tavya's own `resume` (the page stopped on its way to a site just lent): it goes on, unless it already did by itself.
        if (args.resume === true && stopped?.method !== 'GET') {
          const result = await outcome(tabId, pageId);
          await logged(String((await tabAccess(tabId, result.url)).site ?? ''));
          return result;
        }
        const resuming = (type === 'reload' || args.resume === true) && stopped?.method === 'GET';
        if (resuming) { type = 'url'; target = stopped.url; }
        else if (type === 'url') target = String(args.url ?? '');
        else if (type === 'back' || type === 'forward') {
          const { history } = await cdp.location(tabId);
          const entry = history.entries[history.currentIndex + (type === 'back' ? -1 : 1)];
          if (!entry) throw refuse(`Nothing to go ${type} to.`, { code: 'bad_request' });
          target = entry.url;
          const verdict = await tabAccess(tabId, target);
          if (verdict.access !== 'allowed') throw refusal(verdict, target);
          state.loading = true;
          await cdp.send(tabId, 'Page.navigateToHistoryEntry', { entryId: entry.id });
          const result = await outcome(tabId, pageId);
          await logged(verdict.site);
          return result;
        } else target = (await cdp.location(tabId)).url;
        const verdict = await tabAccess(tabId, target);
        // Not allowed yet: nothing happened, and the stopped navigation still waits for the person's answer.
        if (verdict.access !== 'allowed') {
          if (resuming) state.blocked = stopped;
          throw refusal(verdict, target, resuming ? { method: stopped.method, came: stopped.came } : {});
        }
        state.loading = true;
        if (type === 'reload') await cdp.send(tabId, 'Page.reload', {});
        else await cdp.send(tabId, 'Page.navigate', { url: target });
        const result = await outcome(tabId, pageId);
        await logged(verdict.site);
        return result;
      }
      case 'close_page': {
        const { tabId, pageId } = await host.pages.get(task, args.page_id);
        await host.pages.close(tabId);
        await logged('');
        return { closed: pageId };
      }
      case 'take_snapshot': {
        const { tabId, pageId } = await host.pages.get(task, args.page_id);
        const { site } = await checkPage(tabId);
        const text = await cdp.snapshot(tabId, frameJudge(tabId));
        await logged(site);
        return { ...(await pageInfo(tabId, pageId)), site, snapshot: text };
      }
      case 'click': {
        const { tabId, pageId } = await host.pages.get(task, args.page_id);
        const { site } = await checkPage(tabId);
        const target = await node(tabId, args.uid);
        const described = await describe(tabId, target);
        if (described?.tag === 'input' && described.inputType === 'file') throw refuse('That is a file input: use upload_file with this uid.', { code: 'bad_request' });
        // A file chooser it opens is closed (nothing chosen), and its note names this uid for upload_file.
        cdp.state(tabId).clicked = String(args.uid);
        // What followed it (driver.js § What followed a click): watched from before the press.
        const watching = await cdp.watch(tabId, target);
        try { await cdp.click(tabId, target, args.dbl_click ? 2 : 1); } catch (error) {
          await cdp.followed(tabId, watching, 0).catch(() => {});
          if (!error?.covered) throw error;
          // Something covers it (driver.js § Where a press lands): nothing was pressed, and the answer says what is in the way.
          const result = await pageInfo(tabId, pageId);
          await logged(site, 'no effect');
          return { ...result, clicked: described?.label || described?.tag, reached: false, pressed: false, landed_on: error.covered, after: {} };
        }
        const after = await cdp.followed(tabId, watching);
        const result = await outcome(tabId, pageId);
        const nothing = !Object.keys(after.after).length;
        await logged(site, nothing || !after.reached ? 'no effect' : 'done');
        return { ...result, clicked: described?.label || described?.tag, reached: after.reached, ...(after.landed ? { landed_on: after.landed } : {}), after: after.after };
      }
      case 'fill': {
        const { tabId, pageId } = await host.pages.get(task, args.page_id);
        const { site } = await checkPage(tabId);
        const elements = Array.isArray(args.elements) ? args.elements : [{ uid: args.uid, value: args.value }];
        const targets = [];
        for (const element of elements) targets.push([await node(tabId, element.uid), element.value ?? '']);
        for (const [target, value] of targets) await cdp.fill(tabId, target, value);
        await logged(site, 'done');
        return { ...(await pageInfo(tabId, pageId)), filled: targets.length };
      }
      case 'fill_credential': {
        // A vault value tavya sends (never the agent): typed only into a text field whose own frame is on one of the
        // item's domains, checked in that frame at the moment of writing. Refused → the value is dropped, nothing typed.
        // Without `value`, only checked (tavya then resolves the value and sends it).
        const { tabId, pageId } = await host.pages.get(task, args.page_id);
        // The tab's own address goes with a refusal (`page`): tavya asks to add the field's site to the login only when
        // its frame is of the same site as the tab (wiki features/login-sites § Adding a site).
        const { site, url: page } = await checkPage(tabId);
        const target = await node(tabId, args.uid);
        const domains = Array.isArray(args.domains) ? args.domains.map(String).filter(Boolean) : [];
        if (!domains.length) throw refuse('No domains to check the field against.', { code: 'bad_request' });
        const described = await describe(tabId, target).catch(() => undefined);
        if (!described) throw refuse('The page changed since your snapshot: take_snapshot again.', { code: 'stale_uid' });
        const value = typeof args.value === 'string' ? args.value : null;
        const written = await cdp.writeSecret(tabId, target, domains, value, args.secret === true, args.only === true);
        if (written?.error === 'page_changed') throw refuse('The page changed since your snapshot: take_snapshot again.', { code: 'stale_uid' });
        if (written?.error === 'not_text') throw refuse('That element is not a text field.', { code: 'bad_request' });
        if (written?.error === 'no_option') throw refuse('That dropdown has no option with the value tavya sent.', { code: 'bad_request' });
        if (written?.error === 'insecure') throw refuse(`Refused: the field's page (${written.origin}) is not https.`, { code: 'origin_mismatch', origin: written.origin, page });
        if (written?.error || !written?.origin) {
          throw refuse(`Refused: the field is on ${written?.origin ?? 'another page'}, which is not one of the credential's sites (${domains.join(', ')}).`,
            { code: 'origin_mismatch', origin: written?.origin ?? '', page });
        }
        if (value === null) return { ...(await pageInfo(tabId, pageId)), checked: true, origin: written.origin, ...(written.options ? { options: written.options } : {}) };
        // A character in a box (or a dropdown) of its own is remembered too: snapshots mask it, scripts are refused.
        if (args.secret === true && (!written.chosen || args.only === true)) await cdp.remember(tabId, target, value);
        await logged(site);
        return { ...(await pageInfo(tabId, pageId)), filled: true, origin: written.origin, ...(written.masked ? { masked: true } : {}) };
      }
      case 'type_text': {
        const { tabId, pageId } = await host.pages.get(task, args.page_id);
        const { site } = await checkPage(tabId);
        if (args.text) await cdp.send(tabId, 'Input.insertText', { text: String(args.text) });
        if (args.key) {
          await cdp.press(tabId, args.key);
          const result = await outcome(tabId, pageId);
          await logged(site);
          return result;
        }
        await logged(site);
        return await pageInfo(tabId, pageId);
      }
      case 'take_screenshot': {
        const { tabId, pageId } = await host.pages.get(task, args.page_id);
        const { site } = await checkPage(tabId);
        // Painted where it is (driver.js § A focused window): never brought forward. A view answers within VIEW_PAINT_MS:
        // a screen that is locked or off paints nothing, and the person is told so at once.
        const notPainted = () => refuse('The page is not being painted (the screen may be locked or off).', { code: 'timeout' });
        const png = args.view === true ? await within(cdp.screenshot(tabId, false), VIEW_PAINT_MS, notPainted)
          : await cdp.screenshot(tabId, args.full_page === true).catch(() => { throw notPainted(); });
        // `view`: its person looking at the page from tavya (Show tab's live view), not an agent's action.
        if (args.view !== true) await logged(site);
        return { ...(await pageInfo(tabId, pageId)), site, png };
      }
      case 'list_console_messages': {
        const { tabId, pageId } = await host.pages.get(task, args.page_id);
        const { site } = await checkPage(tabId);
        await logged(site);
        return { ...(await pageInfo(tabId, pageId)), site, messages: cdp.state(tabId).console.slice(-100) };
      }
      case 'wait_for': {
        const { tabId, pageId } = await host.pages.get(task, args.page_id);
        const { site } = await checkPage(tabId);
        const until = Date.now() + Math.min(Number(args.timeout_ms) || 10_000, 60_000);
        const text = String(args.text ?? '');
        for (;;) {
          // In any of its frames (a payment form of another site says “Purchase complete” in its own).
          const found = (await cdp.texts(tabId, frameJudge(tabId)).catch(() => [])).some((shown) => shown.includes(text));
          if (found) break;
          if (Date.now() > until) throw refuse(`“${text}” did not appear on the page.`, { code: 'timeout' });
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
        await checkPage(tabId);
        await logged(site);
        return { ...(await pageInfo(tabId, pageId)), found: true };
      }
      case 'evaluate_script': {
        const { tabId, pageId } = await host.pages.get(task, args.page_id);
        const { site } = await checkPage(tabId);
        const fn = String(args.function ?? '').trim();
        if (!fn) throw refuse('evaluate_script needs function: a JavaScript function, e.g. "() => document.title".', { code: 'bad_request' });
        // A script could read what fill_credential typed, which never reaches the agent.
        if (cdp.state(tabId).secrets) throw refuse('Not on this page: tavya typed a saved login into it, which a script could read. Finish with the other actions, or run it after the page moves on.', { code: 'secret_on_page' });
        const refs = [];
        for (const element of Array.isArray(args.args) ? args.args : []) refs.push(await node(tabId, String(element?.uid ?? element)));
        const ran = await cdp.script(tabId, fn, refs).catch((error) => { throw refuse(`The script could not run: ${String(error?.message ?? error).slice(0, 300)}`, { code: 'bad_request' }); });
        const result = await outcome(tabId, pageId);
        await logged(site);
        if (ran.late) return { ...result, script: 'still running after 10 s: its result is not known (it goes on in the page)' };
        if (ran.error) return { ...result, error: ran.error };
        let shownValue = ran.value === undefined ? ran.type ?? 'undefined' : JSON.stringify(ran.value);
        if (await cdp.isSecret(tabId, typeof ran.value === 'string' ? ran.value : '')) shownValue = '"••••"';
        return { ...result, result: shownValue.length > 20_000 ? `${shownValue.slice(0, 20_000)}… (cut at 20,000 characters)` : shownValue };
      }
      case 'receive_files': {
        // A large upload, streamed from tavya to this computer before upload_file gives it to a page (src/relay/transfers.mjs):
        // what is here, what is still arriving (and how far), and what failed. Idempotent: sent again until all are here.
        if (!host.files) throw refuse(LARGE_FILES_TEXT, { code: 'bad_request' });
        return host.files.receive(Array.isArray(args.files) ? args.files : [], { taskId: task.id });
      }
      case 'upload_file': {
        // `uid`: the file input, or what opens its file chooser (a "Select file" button, a label, a drop zone): most
        // sites hide the input itself (display:none: no uid), and the chooser that click opens names it (driver.js § File choosers).
        const { tabId, pageId } = await host.pages.get(task, args.page_id);
        const { site } = await checkPage(tabId);
        const target = await node(tabId, args.uid);
        const files = filesOf(args);
        if (!files.length) throw refuse('upload_file needs a file: file_path (a file of your world).', { code: 'bad_request' });
        if (files.some((file) => file.sha256) && !host.files) throw refuse(LARGE_FILES_TEXT, { code: 'bad_request' });
        if (files.reduce((sum, file) => sum + (file.data?.length ?? 0) * 0.75, 0) > UPLOAD_MAX_BYTES) throw refuse('Files up to 10 MB can be sent with the command itself.', { code: 'bad_request' });
        // A large file is on this computer already (receive_files): the page gets it by its path, read from disk.
        const given = [];
        for (const file of files) given.push(file.sha256 ? { ...file, path: await host.files.path(file, { taskId: task.id, tabId }) } : file);
        const label = files.map((file) => file.name).join(', ').slice(0, 200);
        const put = await putFiles(tabId, target, given);
        const result = await outcome(tabId, pageId);
        await logged(site);
        const notes = [...(result.notes ?? []), acceptNote(put.accept, files)].filter(Boolean);
        return { ...result, uploaded: label, via: put.via, ...(notes.length ? { notes } : {}) };
      }
      default:
        throw refuse(`Unknown action ${name}`, { code: 'bad_request' });
    }
  }

  // ── what happens in the agents' tabs ──
  /** A CDP event of a tab agents drive; `session` set when it came from one of its other sites' frames (driver.js § Other
   *  sites' frames): only what such a frame opens, downloads or asks a file for is the tab's business. */
  function onEvent(tabId, method, params, session) {
    if (tabId === undefined || !cdp.tabs.has(tabId)) return;
    const entry = cdp.state(tabId);
    if (method === 'Target.attachedToTarget') return cdp.frameAttached(tabId, params, session);
    if (method === 'Target.detachedFromTarget') return cdp.frameDetached(tabId, params.sessionId);
    // A click being watched hears every frame's requests (driver.js § What followed a click).
    if (entry.watch) cdp.watched(tabId, method, params, session);
    if (session && !['Page.windowOpen', 'Page.downloadWillBegin', 'Page.fileChooserOpened', 'Page.javascriptDialogOpening', 'Page.javascriptDialogClosed'].includes(method)) return;
    if (method === 'Page.screencastFrame') return cdp.screencastFrame(tabId, params);
    if (method === 'Page.javascriptDialogOpening') {
      // On the session of the frame that opened it (another site's frame too): answered there.
      entry.dialog = { type: params.type, message: String(params.message ?? '').slice(0, 500), defaultPrompt: String(params.defaultPrompt ?? '').slice(0, 500),
        url: params.url ?? '', ...(session ? { session } : {}) };
      for (const watcher of dialogWatchers) watcher(tabId);
      return;
    }
    // Answered (by the agent, or by the person in the window).
    if (method === 'Page.javascriptDialogClosed') { entry.dialog = undefined; return; }
    if (method === 'Input.dragIntercepted') { entry.dragged?.(params.data); return; }
    if (method === 'Fetch.requestPaused' && params.responseStatusCode !== undefined) {
      void captureResponse(tabId, entry, params).catch(() => cdp.send(tabId, 'Fetch.continueRequest', { requestId: params.requestId }).catch(() => {}));
    } else if (method === 'Fetch.requestPaused') {
      void (async () => {
        // The page's own navigations only (a frame is part of its page); a site with sign-in data is looked at first.
        const main = params.frameId === entry.mainFrameId;
        const url = String(params.request.url);
        // The held page's one link, followed (by the person: agents cannot act on a held page): it opens in a tab of
        // theirs, and this one stays held.
        if (main && entry.held?.link && sameAddress(url, entry.held.link)) {
          void Promise.resolve(host.openForPerson(entry.held.link)).catch(() => {});
          return cdp.send(tabId, 'Fetch.failRequest', { requestId: params.requestId, errorReason: 'Aborted' });
        }
        const verdict = main ? await tabAccess(tabId, url).catch(() => ({ access: 'ask', site: hostOf(url) })) : { access: 'allowed' };
        if (verdict.access === 'allowed') {
          // Where its next hop comes from, if a redirect takes it on to a site not lent.
          if (main) entry.going = url;
          return cdp.send(tabId, 'Fetch.continueRequest', { requestId: params.requestId });
        }
        // Held: tavya's page in its place, saying why (never Chrome's "blocked by Chrome").
        const link = verdict.access === 'blocked' ? undefined : await heldLink(await host.taskOf(tabId)).catch(() => undefined);
        const came = await cameFrom(tabId, entry, params);
        entry.blocked = { url, method: params.request.method, ...(came ? { came } : {}) };
        entry.held = { url, ...(link ? { link } : {}) };
        return cdp.send(tabId, 'Fetch.fulfillRequest', { requestId: params.requestId, responseCode: 200, responseHeaders: HELD_HEADERS,
          body: heldBody({ ...verdict, url, ...(came ? { from: came.from, redirect: came.redirect } : {}), ...(link ? { link } : {}) }) })
          .catch(() => cdp.send(tabId, 'Fetch.failRequest', { requestId: params.requestId, errorReason: 'BlockedByClient' }));
      })().catch(() => {});
    } else if (method === 'Page.windowOpen') {
      // The page itself (or a frame in it) opens a tab or window (a link to a new tab, window.open): its host claims it for the agent.
      entry.openedAt = Date.now();
      for (const waiter of entry.openWaiters.splice(0)) waiter();
    } else if (method === 'Page.frameNavigated' && !params.frame?.parentId) {
      // Another document in the tab (a reload too): what was filled there is gone with it.
      cdp.forgetSecrets(tabId);
      // Anywhere but its held page: the stopped navigation is left behind (it no longer goes on by itself).
      if (entry.blocked && typeof params.frame?.url === 'string' && !sameAddress(params.frame.url, entry.blocked.url)) {
        entry.blocked = undefined;
        entry.held = undefined;
      }
    } else if (method === 'Page.frameStartedLoading' && params.frameId === entry.mainFrameId) {
      entry.loading = true;
    } else if ((method === 'Page.loadEventFired') || (method === 'Page.frameStoppedLoading' && params.frameId === entry.mainFrameId)) {
      entry.loading = false;
      for (const waiter of entry.waiters.splice(0)) waiter();
    } else if (method === 'Runtime.consoleAPICalled') {
      const text = (params.args ?? []).map((a) => a.value !== undefined ? String(a.value) : a.description ?? a.type).join(' ').slice(0, 1000);
      entry.console.push({ type: params.type, text });
      if (entry.console.length > 200) entry.console.shift();
    } else if (method === 'Runtime.exceptionThrown') {
      entry.console.push({ type: 'error', text: String(params.exceptionDetails?.exception?.description ?? params.exceptionDetails?.text ?? 'error').slice(0, 1000) });
      if (entry.console.length > 200) entry.console.shift();
    } else if (method === 'Page.downloadWillBegin') {
      // A file the page made itself (blob: or data:, no response to catch): read where it was made, for the agent.
      if (/^(blob|data):/i.test(String(params.url ?? '')) && !session) void keepDownload(entry, async () => {
        const where = params.frameId && params.frameId !== entry.mainFrameId ? { frame: params.frameId } : {};
        const read = await cdp.readBlob(tabId, params.url, where);
        return { name: downloadName(`filename="${params.suggestedFilename ?? ''}"`, params.url, read.type), type: read.type, data: read.data };
      });
    } else if (method === 'Page.fileChooserOpened') {
      // upload_file's own click waits for it; any other is closed with nothing chosen (no dialog on the person's screen).
      const waiting = entry.choosers.shift();
      if (waiting) return waiting({ node: params.backendNodeId, frameId: params.frameId, mode: params.mode, ...(session ? { session } : {}) });
      const uid = entry.clicked ? ` {uid: "${entry.clicked}", file_path}` : ' with the uid you clicked and file_path';
      entry.notes.push(`The page opened a file chooser, which tavya closed (nothing was chosen). To choose a file, call upload_file${uid}.`);
    }
  }

  /** Read a file for the agent (`read` → {name, type, data}); its answer (outcome) brings it back. */
  async function keepDownload(entry, read) {
    entry.capturing++;
    try {
      const file = await read();
      if (file.data.length * 0.75 > DOWNLOAD_MAX_BYTES) entry.notes.push(`${file.name} is over ${DOWNLOAD_MAX_BYTES / 1024 / 1024} MB: too large to bring into your world.`);
      else entry.downloads.push(file);
    } catch (error) {
      entry.notes.push(`A download could not be read for you (${String(error?.message ?? error).slice(0, 120)}).`);
    } finally { entry.capturing--; }
  }

  /**
   * A response of the page's own document (Fetch's response stage): a file it downloads (an attachment, or a type
   * Chrome does not show) or a PDF it opens, is read for the agent
   * as it goes by; the page and the download go on as they would. Anything else just goes on.
   */
  async function captureResponse(tabId, entry, params) {
    const go = () => cdp.send(tabId, 'Fetch.continueRequest', { requestId: params.requestId });
    const headers = Object.fromEntries((params.responseHeaders ?? []).map((h) => [String(h.name).toLowerCase(), String(h.value)]));
    const type = String(headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    const attachment = /^\s*attachment/i.test(headers['content-disposition'] ?? '') || (!!type && !SHOWN.test(type));
    const pdf = type === 'application/pdf';
    const status = Number(params.responseStatusCode);
    if (params.frameId !== entry.mainFrameId || status < 200 || status >= 300 || !(attachment || pdf)) return go();
    // Counted from here, not from the read: the action's answer (outcome) waits for this decision too.
    entry.capturing++;
    try { return await keepResponse(tabId, entry, params, { headers, type, go }); } finally { entry.capturing--; }
  }

  async function keepResponse(tabId, entry, params, { headers, type, go }) {
    const url = String(params.request?.url ?? '');
    const verdict = await tabAccess(tabId, url);
    if (verdict.access !== 'allowed') return go();
    const length = Number(headers['content-length']);
    if (length > DOWNLOAD_MAX_BYTES) {
      entry.notes.push(`${downloadName(headers['content-disposition'], url, type)} is over ${DOWNLOAD_MAX_BYTES / 1024 / 1024} MB: too large to bring into your world.`);
      return go();
    }
    let body;
    await keepDownload(entry, async () => {
      body = await cdp.send(tabId, 'Fetch.getResponseBody', { requestId: params.requestId });
      return { name: downloadName(headers['content-disposition'], url, type), type,
        data: body.base64Encoded ? body.body : btoa(unescape(encodeURIComponent(body.body))) };
    });
    return go();
  }

  return { run, onEvent, access, checkPage, resumeHeld };
}

/** The same address, its fragment aside (Chrome's request has none; the frame's may). */
function sameAddress(a, b) {
  try {
    const x = new URL(a), y = new URL(b);
    x.hash = ''; y.hash = '';
    return x.href === y.href;
  } catch { return false; }
}
