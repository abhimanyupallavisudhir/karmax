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
/** How long upload_file waits for the file chooser a click opens (some pages open it a moment later). */
const CHOOSER_WAIT_MS = 3000;

/** A refusal: its message for the agent, and `extra` (its code, the site…) for tavya. */
export const refuse = (message, extra = {}) => Object.assign(new Error(message), { extra });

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
    return { ...(await pageInfo(tabId, pageId)), ...(notes.length ? { notes } : {}) };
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

  async function run({ name, args = {}, task, approved }) {
    if (await host.stopped()) throw refuse('The person stopped agents in this browser.', { code: 'stopped' });
    if (!task?.id) throw refuse('No task', { code: 'bad_request' });
    const logged = async (site, outcomeText = 'done', kind) => host.record({ taskId: task.id, num: task.num, site, action: name, ...(kind ? { kind } : {}), outcome: outcomeText });
    try {
      const result = await act(name, args, task, approved, logged);
      return result;
    } catch (error) {
      const code = error?.extra?.code;
      if (code === 'needs_approval' || code === 'needs_site' || code === 'blocked') await logged(error.extra.site ?? '', code === 'needs_approval' ? 'asked' : code === 'needs_site' ? 'asked for site' : 'refused', error.extra.kind);
      throw error;
    }
  }

  async function act(name, args, task, approved, logged) {
    switch (name) {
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
      case 'upload_file': {
        // `uid`: the file input, or what opens its file chooser (a "Select file" button, a label, a drop zone): most
        // sites hide the input itself (display:none: no uid), and the chooser that click opens names it (driver.js § File choosers).
        const { tabId, pageId } = await host.pages.get(task, args.page_id);
        const { site } = await checkPage(tabId);
        const target = await node(tabId, args.uid);
        const name = String(args.name ?? 'file').slice(0, 200);
        if (String(args.data ?? '').length * 0.75 > UPLOAD_MAX_BYTES) throw refuse('Files up to 10 MB can be uploaded.', { code: 'bad_request' });
        const described = await describe(tabId, target);
        const fileInput = described?.tag === 'input' && described.inputType === 'file';
        // The click that opens the chooser is only that: one that would do something else is a click, asked as a click.
        const clicking = fileInput ? undefined : classifyAction('click', described, undefined);
        if (clicking && clicking.kind !== 'upload') {
          throw refuse(`That is not a file input, and clicking it ${CONSEQUENCES[clicking.kind]} (${clicking.why}): upload_file only clicks what opens a file chooser.`, { code: 'bad_request' });
        }
        const verdict = { kind: 'upload', label: name, why: 'a file from the agent' };
        if (await unapproved(verdict, site, approved)) throw await needsApproval(verdict, site);
        let input = target;
        if (!fileInput) {
          const chooser = cdp.nextFileChooser(tabId, CHOOSER_WAIT_MS);
          await cdp.click(tabId, target);
          const opened = await chooser;
          if (!opened) {
            const { notes } = await outcome(tabId, pageId).catch(() => ({}));
            throw refuse(`That is not a file input, and clicking it opened no file chooser: pass the uid of the file input or of the button that opens one (“Select file”, “Browse”, “Upload”).`,
              { code: 'bad_request', acted: true, ...(notes ? { notes } : {}) });
          }
          if (!opened.node) throw refuse('Clicking it opened a file picker of the page’s own (not a file input’s), which tavya cannot fill: ask the person to choose the file there.', { code: 'bad_request', acted: true });
          input = opened;
        }
        if ((await cdp.upload(tabId, input, name, String(args.type ?? ''), String(args.data ?? ''))) === null) {
          throw refuse('That element is not a file input: take_snapshot again.', { code: 'stale_uid' });
        }
        const result = await outcome(tabId, pageId);
        await logged(site, approved ? 'done (approved)' : 'done', 'upload');
        return { ...result, uploaded: name, ...did(verdict, site) };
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
    if (session && !['Page.windowOpen', 'Page.downloadWillBegin', 'Page.fileChooserOpened'].includes(method)) return;
    if (method === 'Fetch.requestPaused') {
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
        const { policy } = await host.settings();
        // `downloads: 'allow'`: tavya's decide() lets every task here download, on any site it may open.
        if (site && (policy?.downloads === 'allow' || siteRule(policy, site).downloads)) return;
        entry.notes.push(`A download (${params.suggestedFilename || 'a file'}) was stopped: downloads are off for ${site || 'this site'} (the person can allow them in tavya).`);
        host.blockDownload(params.url, params.guid);
      })();
    } else if (method === 'Page.fileChooserOpened') {
      // upload_file's click opened it: its input is the one to fill. Otherwise nobody asked for it.
      if (!cdp.fileChooserOpened(tabId, params, session)) entry.notes.push('A file chooser opened and was dismissed: use upload_file with the uid of what opened it.');
    }
  }

  return { run, onEvent, access, checkPage };
}
