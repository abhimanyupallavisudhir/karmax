// What an agent's command does in a tab (wiki features/browser-extension § Mechanism), and what
// tavya stops on the way (a site agents may not use, a download, a file chooser): one implementation
// for every browser tavya drives for a person. Its hosts own the tabs and the connection:
// - the tavya extension (background.js): tabs it opened in its agents' window, CDP through chrome.debugger;
// - tavya's browser on a person's computer (src/relay/local-browser.mjs, started by `tavya relay`):
//   a Chrome of its own, CDP over the pipe the relay holds to it (no port).
// Both judge the same policy tavya sends and ask tavya (decide()) before every action its rules flag.
import { siteAccess, siteRule, hostOf, actionAsks } from './policy.js';
import { classifyAction, CONSEQUENCES, RULES } from './classify.js';

const UPLOAD_MAX_BYTES = 10 * 1024 * 1024;
/** How long a click upload_file makes waits for the file chooser it should open. */
const CHOOSER_MS = 3000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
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
 * - `sensitiveSites()`: lib/sites.json;
 * - `stopped()`: the person stopped agents in this browser;
 * - `record(entry)`: the browser's own log (which task did what where; no page contents);
 * - `pages`: `open(task)` → {tabId, pageId}; `get(task, pageId?)` → {tabId, pageId} of the task's own page (else refuse
 *   with code `no_page`); `list(task)` → [{tabId, pageId, selected}]; `close(tabId)`; `show(tabId)` (painted for a screenshot);
 * - `blockDownload(url, guid)`: cancel a download a page started.
 * - `taskOf(tabId)`: the id of the task a tab agents drive belongs to.
 * - `files` (tavya's browser on a person's computer only: src/relay/transfers.mjs): `receive(files, {taskId})` streams
 *   large files from tavya to this computer; `path(file, {taskId, tabId})` is where one received is, for upload_file.
 * Returns `run(message)` (a command tavya sent: its answer, or a refusal thrown), `onEvent(tabId, method, params)`
 * (every CDP event of a tab it drives) and `access(url)` (may agents use this page, by the policy it holds).
 */
export function agentCommands(host) {
  const cdp = host.cdp;

  // ── policy ────────────────────────────────────────────────────────────────
  /** May agents use `url`: by the policy, with what the task `taskId` alone was let use (its Allow once, tavya's `tasks`). */
  async function access(url, taskId) {
    const { policy, consoleHosts = [], server } = await host.settings();
    const hosts = [...consoleHosts, ...(server ? [new URL(server).port ? `${hostOf(server)}:${new URL(server).port}` : hostOf(server)] : [])];
    const own = taskId ? policy?.tasks?.[taskId]?.sites : undefined;
    return siteAccess(await host.sensitiveSites(), own ? { ...policy, sites: { ...policy.sites, ...own } } : policy, url, { consoleHosts: hosts });
  }
  /** The same, for a tab agents drive (judged for the task it belongs to). */
  const tabAccess = async (tabId, url) => access(url, await host.taskOf(tabId));
  /** May agents read and act in a frame of the page at `url`? A frame is part of its page (its loads are never
   *  stopped: only the page's are), but a site the person blocked for agents stays out of reach there too. One that
   *  is not a web address (about:blank, srcdoc, blob:) is the page's own. */
  const frameJudge = (tabId) => async (url) => !/^https?:/i.test(String(url)) || (await tabAccess(tabId, url)).access !== 'blocked';

  /** Refuse a page (or a navigation's target) agents may not use; name what the agent may do about it.
   * `acted`: the command already did what it was asked (a click whose page then went there); else nothing happened.
   * A site the person has not decided on is `needs_site`: tavya asks them on a card, then sends the command again. */
  function refusal(verdict, url, { acted = false, method } = {}) {
    const extra = { site: verdict.site, url, acted, ...(method ? { method } : {}), ...(verdict.category ? { category: verdict.category } : {}) };
    if (verdict.access === 'ask') return refuse(`${verdict.site} isn't allowed yet.`, { code: 'needs_site', ...extra });
    const why = verdict.category === 'tavya' ? 'tavya itself is never open to agents.'
      : verdict.rule ? `the person blocked ${verdict.rule} for agents; only they can allow it again.` : `${verdict.why ?? 'not a web page'}.`;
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
    if (verdict.access !== 'allowed') throw refusal(verdict, target, { method: blocked?.method });
    if (blocked) {
      entry.blocked = undefined;
      if (blocked.method === 'GET') {
        entry.loading = true;
        await cdp.send(tabId, 'Page.navigate', { url: blocked.url });
        await cdp.settle(tabId);
        // It may be stopped again on the way (a redirect to another site): asked about in turn.
        ({ url } = await cdp.location(tabId));
        const next = entry.blocked?.url ?? url;
        const now = await tabAccess(tabId, next);
        if (now.access !== 'allowed') throw refusal(now, next, { method: entry.blocked?.method });
        return { url, site: now.site };
      }
    }
    return { url, site: verdict.site };
  }

  /** After an action: where the page went, what it opened, and what tavya stopped on the way (a blocked navigation, a download). */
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
      const { url, method } = entry.blocked;
      entry.blocked = undefined;
      const verdict = await tabAccess(tabId, url);
      if (verdict.access !== 'allowed') {
        const error = refusal(verdict, url, { acted: true, method });
        throw Object.assign(error, { extra: { ...error.extra, notes } });
      }
    }
    return { ...(await pageInfo(tabId, pageId)), ...(notes.length ? { notes } : {}), ...(files.length ? { downloads: files } : {}) };
  }

  /** Is `verdict` (a consequential action) the one tavya says the person approved? */
  const approves = (approved, verdict, site) => approved && approved.kind === verdict.kind && approved.label === verdict.label && approved.site === site;

  /** Does `verdict` ask the person first here (policy.js `actionAsks`, the same rule tavya applies), and has it not been approved? */
  async function unapproved(verdict, site, approved) {
    if (!verdict || approves(approved, verdict, site)) return false;
    const { policy } = await host.settings();
    return actionAsks(await host.sensitiveSites(), policy, verdict, site);
  }

  /** What a flagged action did, for tavya's audit (it checks what ran without its approval). */
  const did = (verdict, site) => verdict ? { did: { kind: verdict.kind, label: verdict.label, site } } : {};

  /** The totals the page shows, and the frame of `ref` (a payment form of another site) when it is in one. */
  async function totalsOf(tabId, ref) {
    const read = (where) => cdp.evaluate(tabId, `(${cdp.PAGE_TOTAL.toString()})()`, where).catch(() => undefined);
    const lists = [await read({}), ref?.frame ? await read({ frame: ref.frame, session: ref.session }) : undefined].filter(Array.isArray);
    return lists.length ? [...lists[0], ...(lists[1] ?? [])].slice(0, 10) : undefined;
  }

  /** `rules`: these rules judged it (tavya re-judges an older extension's). A payment says what totals the page shows (`ref`: the node acted on), for a spend the person approved. */
  async function needsApproval(verdict, site, extra = {}, tabId, ref) {
    const totals = verdict.kind === 'purchase' && tabId !== undefined ? await totalsOf(tabId, ref) : undefined;
    return refuse(`Asks the person first: this ${CONSEQUENCES[verdict.kind]} (${verdict.why}).`,
      { code: 'needs_approval', kind: verdict.kind, label: verdict.label, site, rules: RULES, ...(Array.isArray(totals) ? { totals } : {}), ...extra });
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
   * else they are dropped on it. The click is judged as clicks are: a button that pays or sends is no file control.
   */
  async function putFiles(tabId, target, files) {
    const input = await cdp.fileInputOf(tabId, target).catch(() => undefined);
    if (input) return { via: 'input', ...(await setFiles(tabId, input, files)) };
    const described = await describe(tabId, target);
    const name = described.label || described.tag || 'it';
    const clickVerdict = classifyAction('click', described, undefined);
    if (clickVerdict && clickVerdict.kind !== 'upload') {
      throw refuse(`“${name}” is not a file control: it ${CONSEQUENCES[clickVerdict.kind]}. Give upload_file the uid of the file input, `
        + 'the button that opens the file chooser, or the drop zone.', { code: 'bad_request' });
    }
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

  async function run({ name, args = {}, task, approved }) {
    if (await host.stopped()) throw refuse('The person stopped agents in this browser.', { code: 'stopped' });
    if (!task?.id) throw refuse('No task', { code: 'bad_request' });
    const logged = async (site, outcomeText = 'done', kind) => host.record({ taskId: task.id, num: task.num, site, action: name, ...(kind ? { kind } : {}), outcome: outcomeText });
    // A dialog that opens meanwhile (a click's confirm()) holds up everything the page runs, the action's own last
    // step too: the answer comes now, naming the dialog, instead of when the command times out.
    let watcher;
    const dialogOpened = new Promise((resolve) => {
      watcher = (tabId) => { void Promise.resolve(host.taskOf(tabId)).then((owner) => { if (owner === task.id) resolve(tabId); }, () => {}); };
      dialogWatchers.add(watcher);
    });
    try {
      const working = act(name, args, task, approved, logged);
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
      if (code === 'needs_approval' || code === 'needs_site' || code === 'blocked') await logged(error.extra.site ?? '', code === 'needs_approval' ? 'asked' : code === 'needs_site' ? 'asked for site' : 'refused', error.extra.kind);
      throw error;
    } finally {
      dialogWatchers.delete(watcher);
    }
  }

  async function act(name, args, task, approved, logged) {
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
        // Its OK is the page's button: judged as a click on one that says what the dialog asks (“Delete this repository?”).
        const verdict = accept && (open.type === 'confirm' || open.type === 'prompt')
          ? classifyAction('click', { tag: 'button', label: open.message, url: open.url }, args.consequence) : undefined;
        if (await unapproved(verdict, site, approved)) throw await needsApproval(verdict, site);
        const text = open.type === 'prompt' && accept && args.prompt_text !== undefined ? { promptText: String(args.prompt_text) } : {};
        await cdp.send(tabId, 'Page.handleJavaScriptDialog', { accept, ...text }, open.session);
        entry.dialog = undefined;
        const result = await outcome(tabId, pageId);
        await logged(site, approved ? 'done (approved)' : 'done', verdict?.kind);
        return { ...result, answered: answer, ...did(verdict, site) };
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
        const verdict = await access(url, task.id);
        if (verdict.access !== 'allowed') throw refusal(verdict, url);
        const { tabId, pageId } = await host.pages.open(task);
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
        const resuming = type === 'reload' && stopped?.method === 'GET';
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
          throw refusal(verdict, target, resuming ? { method: stopped.method } : {});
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
        const verdict = classifyAction('click', described, args.consequence);
        if (verdict && verdict.kind === 'upload') throw refuse('That is a file input: use upload_file with this uid.', { code: 'bad_request' });
        if (await unapproved(verdict, site, approved)) throw await needsApproval(verdict, site, {}, tabId, target);
        // A file chooser it opens is closed (nothing chosen), and its note names this uid for upload_file.
        cdp.state(tabId).clicked = String(args.uid);
        await cdp.click(tabId, target, args.dbl_click ? 2 : 1);
        const result = await outcome(tabId, pageId);
        await logged(site, approved ? 'done (approved)' : 'done', verdict?.kind);
        return { ...result, clicked: described.label || described.tag, ...did(verdict, site) };
      }
      case 'fill': {
        const { tabId, pageId } = await host.pages.get(task, args.page_id);
        const { site } = await checkPage(tabId);
        const elements = Array.isArray(args.elements) ? args.elements : [{ uid: args.uid, value: args.value }];
        const targets = [];
        for (const element of elements) {
          const target = await node(tabId, element.uid);
          const described = await describe(tabId, target);
          // Ticking a box is a click on it.
          const verdict = classifyAction('fill', described, undefined)
            ?? (/^(checkbox|radio)$/.test(described.inputType ?? '') || /checkbox|switch|radio/.test(described.role ?? '') ? classifyAction('click', described, undefined) : undefined);
          if (await unapproved(verdict, site, approved)) throw await needsApproval(verdict, site, {}, tabId, target);
          targets.push([target, element.value ?? '']);
        }
        for (const [target, value] of targets) await cdp.fill(tabId, target, value);
        await logged(site, 'done');
        return { ...(await pageInfo(tabId, pageId)), filled: targets.length };
      }
      case 'fill_credential': {
        // A vault value tavya sends (never the agent): typed only into a text field whose own frame is on one of the
        // item's domains, checked in that frame at the moment of writing. Refused → the value is dropped, nothing typed.
        // Without `value`, only checked (tavya then resolves the value and sends it).
        const { tabId, pageId } = await host.pages.get(task, args.page_id);
        const { site } = await checkPage(tabId);
        const target = await node(tabId, args.uid);
        const domains = Array.isArray(args.domains) ? args.domains.map(String).filter(Boolean) : [];
        if (!domains.length) throw refuse('No domains to check the field against.', { code: 'bad_request' });
        const described = await describe(tabId, target).catch(() => undefined);
        if (!described) throw refuse('The page changed since your snapshot: take_snapshot again.', { code: 'stale_uid' });
        // Asked about as typing it would be: a sign-in form's password never asks, a change-password form does.
        const verdict = classifyAction('fill', described, undefined);
        if (await unapproved(verdict, site, approved)) throw await needsApproval(verdict, site, {}, tabId, target);
        const value = typeof args.value === 'string' ? args.value : null;
        const written = await cdp.writeSecret(tabId, target, domains, value, args.secret === true);
        if (written?.error === 'page_changed') throw refuse('The page changed since your snapshot: take_snapshot again.', { code: 'stale_uid' });
        if (written?.error === 'not_text') throw refuse('That element is not a text field.', { code: 'bad_request' });
        if (written?.error === 'insecure') throw refuse(`Refused: the field's page (${written.origin}) is not https.`, { code: 'origin_mismatch', origin: written.origin });
        if (written?.error || !written?.origin) {
          throw refuse(`Refused: the field is on ${written?.origin ?? 'another page'}, which is not one of the credential's sites (${domains.join(', ')}).`,
            { code: 'origin_mismatch', origin: written?.origin ?? '' });
        }
        if (value === null) return { ...(await pageInfo(tabId, pageId)), checked: true, origin: written.origin };
        if (args.secret === true) await cdp.remember(tabId, target, value);
        await logged(site, approved ? 'done (approved)' : 'done', verdict?.kind);
        return { ...(await pageInfo(tabId, pageId)), filled: true, origin: written.origin, ...(written.masked ? { masked: true } : {}), ...did(verdict, site) };
      }
      case 'type_text': {
        const { tabId, pageId } = await host.pages.get(task, args.page_id);
        const { site } = await checkPage(tabId);
        if (args.text) await cdp.send(tabId, 'Input.insertText', { text: String(args.text) });
        if (args.key) {
          const { key, modifiers } = cdp.parseKey(args.key);
          // What has focus, in whichever frame has it (Tab moves it into a payment form of another site, and the key goes there).
          const active = await cdp.activeNode(tabId, frameJudge(tabId));
          const described = active ? await describe(tabId, active) : { tag: 'body' };
          const verdict = classifyAction('key', { ...described, key, modifiers }, args.consequence);
          if (await unapproved(verdict, site, approved)) throw await needsApproval(verdict, site, args.text ? { typed: true } : {}, tabId, active);
          await cdp.press(tabId, args.key);
          const result = await outcome(tabId, pageId);
          await logged(site, approved ? 'done (approved)' : 'done', verdict?.kind);
          return { ...result, ...did(verdict, site) };
        }
        await logged(site);
        return await pageInfo(tabId, pageId);
      }
      case 'take_screenshot': {
        const { tabId, pageId } = await host.pages.get(task, args.page_id);
        const { site } = await checkPage(tabId);
        // Only the active tab of a window is painted: shown in the agents' window (the person's own window keeps its focus).
        await host.pages.show(tabId);
        await new Promise((resolve) => setTimeout(resolve, 150));
        const png = await cdp.screenshot(tabId, args.full_page === true);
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
        const verdict = { kind: 'script', label: fn.slice(0, 2000), why: 'a script the agent runs' };
        if (await unapproved(verdict, site, approved)) throw await needsApproval(verdict, site);
        const ran = await cdp.script(tabId, fn, refs).catch((error) => { throw refuse(`The script could not run: ${String(error?.message ?? error).slice(0, 300)}`, { code: 'bad_request' }); });
        const result = await outcome(tabId, pageId);
        await logged(site, approved ? 'done (approved)' : 'done', 'script');
        if (ran.late) return { ...result, script: 'still running after 10 s: its result is not known (it goes on in the page)', ...did(verdict, site) };
        if (ran.error) return { ...result, error: ran.error, ...did(verdict, site) };
        let shownValue = ran.value === undefined ? ran.type ?? 'undefined' : JSON.stringify(ran.value);
        if (await cdp.isSecret(tabId, typeof ran.value === 'string' ? ran.value : '')) shownValue = '"••••"';
        return { ...result, result: shownValue.length > 20_000 ? `${shownValue.slice(0, 20_000)}… (cut at 20,000 characters)` : shownValue, ...did(verdict, site) };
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
        const verdict = { kind: 'upload', label, why: 'a file from the agent' };
        if (await unapproved(verdict, site, approved)) throw await needsApproval(verdict, site);
        const put = await putFiles(tabId, target, given);
        const result = await outcome(tabId, pageId);
        await logged(site, approved ? 'done (approved)' : 'done', 'upload');
        const notes = [...(result.notes ?? []), acceptNote(put.accept, files)].filter(Boolean);
        return { ...result, uploaded: label, via: put.via, ...(notes.length ? { notes } : {}), ...did(verdict, site) };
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
    if (session && !['Page.windowOpen', 'Page.downloadWillBegin', 'Page.fileChooserOpened', 'Page.javascriptDialogOpening', 'Page.javascriptDialogClosed'].includes(method)) return;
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
        const main = params.frameId === entry.mainFrameId;
        const verdict = main ? await tabAccess(tabId, params.request.url) : { access: 'allowed' };
        if (verdict.access === 'allowed') return cdp.send(tabId, 'Fetch.continueRequest', { requestId: params.requestId });
        entry.blocked = { url: params.request.url, method: params.request.method };
        return cdp.send(tabId, 'Fetch.failRequest', { requestId: params.requestId, errorReason: 'BlockedByClient' });
      })().catch(() => {});
    } else if (method === 'Page.windowOpen') {
      // The page itself (or a frame in it) opens a tab or window (a link to a new tab, window.open): its host claims it for the agent.
      entry.openedAt = Date.now();
      for (const waiter of entry.openWaiters.splice(0)) waiter();
    } else if (method === 'Page.frameNavigated' && !params.frame?.parentId) {
      // Another document in the tab (a reload too): what was filled there is gone with it.
      cdp.forgetSecrets(tabId);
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
      void (async () => {
        const { site } = await checkPage(tabId).catch(() => ({ site: '' }));
        if (await downloadsAllowed(site)) {
          // A file the page made itself (blob: or data:, no response to catch): read where it was made, for the agent.
          if (/^(blob|data):/i.test(String(params.url ?? '')) && !session) await keepDownload(entry, async () => {
            const where = params.frameId && params.frameId !== entry.mainFrameId ? { frame: params.frameId } : {};
            const read = await cdp.readBlob(tabId, params.url, where);
            return { name: downloadName(`filename="${params.suggestedFilename ?? ''}"`, params.url, read.type), type: read.type, data: read.data };
          });
          return;
        }
        entry.notes.push(`A download (${params.suggestedFilename || 'a file'}) was stopped: downloads are off for ${site || 'this site'} (the person can allow them in tavya).`);
        host.blockDownload(params.url, params.guid);
      })();
    } else if (method === 'Page.fileChooserOpened') {
      // upload_file's own click waits for it; any other is closed with nothing chosen (no dialog on the person's screen).
      const waiting = entry.choosers.shift();
      if (waiting) return waiting({ node: params.backendNodeId, frameId: params.frameId, mode: params.mode, ...(session ? { session } : {}) });
      const uid = entry.clicked ? ` {uid: "${entry.clicked}", file_path}` : ' with the uid you clicked and file_path';
      entry.notes.push(`The page opened a file chooser, which tavya closed (nothing was chosen). To choose a file, call upload_file${uid}.`);
    }
  }

  /** May agents download on `site` (tavya's decide(): `downloads: 'allow'` for every site it may open, or the site's own rule)? */
  async function downloadsAllowed(site) {
    const { policy } = await host.settings();
    return !!site && (policy?.downloads === 'allow' || !!siteRule(policy, site).downloads);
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
   * Chrome does not show), when the person lets agents download on that site, or a PDF it opens, is read for the agent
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
    try { return await keepResponse(tabId, entry, params, { headers, type, attachment, go }); } finally { entry.capturing--; }
  }

  async function keepResponse(tabId, entry, params, { headers, type, attachment, go }) {
    const url = String(params.request?.url ?? '');
    const verdict = await tabAccess(tabId, url);
    // A PDF the page opens is the page (as a snapshot or a screenshot is); a download is the person's download setting's.
    if (verdict.access !== 'allowed' || (attachment && !(await downloadsAllowed(verdict.site)))) return go();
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

  return { run, onEvent, access, checkPage };
}
