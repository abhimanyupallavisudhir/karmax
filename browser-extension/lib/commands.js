// What an agent's command does in a tab (wiki features/browser-extension § Mechanism), and what
// tavya stops on the way (a site agents may not use, a file chooser): one implementation
// for every browser tavya drives for a person. Its hosts own the tabs and the connection:
// - the tavya extension (background.js): tabs it opened in its agents' window, CDP through chrome.debugger;
// - tavya's browser on a person's computer (src/relay/local-browser.mjs, started by `tavya relay`):
//   a Chrome of its own, CDP over the pipe the relay holds to it (no port).
// Agents act freely. Only borrowing the person's identity asks (needs_site): a site this browser holds
// sign-in data for (host.signedIn; tavya's own browser has none to borrow, so it never asks), or a single
// sign-on into a site not yet lent. The person lends the site once, and tavya sends the command again.
import { siteAccess, ssoTarget, hostOf } from './policy.js';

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
 * - `signedIn(url, tabId)` (optional): does this browser hold sign-in data for the site of `url` (cookies that are
 *   not analytics, stored data)? `tabId`: an agents' tab to ask through. Absent: never (tavya's own browser);
 * - `stopped()`: the person stopped agents in this browser;
 * - `record(entry)`: the browser's own log (which task did what where; no page contents);
 * - `pages`: `open(task)` → {tabId, pageId}; `get(task, pageId?)` → {tabId, pageId} of the task's own page (else refuse
 *   with code `no_page`); `list(task)` → [{tabId, pageId, selected}]; `close(tabId)`; `show(tabId)` (painted for a screenshot);
 * - `taskOf(tabId)`: the id of the task a tab agents drive belongs to.
 * Returns `run(message)` (a command tavya sent: its answer, or a refusal thrown), `onEvent(tabId, method, params)`
 * (every CDP event of a tab it drives) and `access(url)` (may agents use this page, by the policy it holds; `check`
 * while not looked at in a tab).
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
   * A site the person has not lent is `needs_site`: tavya asks them, lends it on a yes and sends the command again. */
  function refusal(verdict, url, { acted = false, method } = {}) {
    const extra = { site: verdict.site, url, acted, ...(method ? { method } : {}), ...(verdict.reason ? { reason: verdict.reason } : {}),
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

  /** After an action: where the page went, what it opened, and what tavya stopped on the way (a navigation that asks the person first). */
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

  async function run({ name, args = {}, task }) {
    if (await host.stopped()) throw refuse('The person stopped agents in this browser.', { code: 'stopped' });
    if (!task?.id) throw refuse('No task', { code: 'bad_request' });
    const logged = async (site, outcomeText = 'done') => host.record({ taskId: task.id, num: task.num, site, action: name, outcome: outcomeText });
    try {
      return await act(name, args, task, logged);
    } catch (error) {
      const code = error?.extra?.code;
      if (code === 'needs_site' || code === 'blocked') await logged(error.extra.site ?? '', code === 'needs_site' ? 'asked for site' : 'refused');
      throw error;
    }
  }

  async function act(name, args, task, logged) {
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
        if (described?.tag === 'input' && described.inputType === 'file') throw refuse('That is a file input: use upload_file with this uid.', { code: 'bad_request' });
        await cdp.click(tabId, target, args.dbl_click ? 2 : 1);
        const result = await outcome(tabId, pageId);
        await logged(site);
        return { ...result, clicked: described?.label || described?.tag };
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
        const { site } = await checkPage(tabId);
        const target = await node(tabId, args.uid);
        const domains = Array.isArray(args.domains) ? args.domains.map(String).filter(Boolean) : [];
        if (!domains.length) throw refuse('No domains to check the field against.', { code: 'bad_request' });
        const described = await describe(tabId, target).catch(() => undefined);
        if (!described) throw refuse('The page changed since your snapshot: take_snapshot again.', { code: 'stale_uid' });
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
        // Only the active tab of a window is painted: shown in the agents' window (the person's own window keeps its focus).
        await host.pages.show(tabId);
        await new Promise((resolve) => setTimeout(resolve, 150));
        const png = await cdp.screenshot(tabId, args.full_page === true);
        await logged(site);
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
        await logged(site);
        return { ...result, uploaded: name };
      }
      default:
        throw refuse(`Unknown action ${name}`, { code: 'bad_request' });
    }
  }

  // ── what happens in the agents' tabs ──
  /** A CDP event of a tab agents drive; `session` set when it came from one of its other sites' frames (driver.js § Other
   *  sites' frames): only what such a frame opens or asks a file for is the tab's business. */
  function onEvent(tabId, method, params, session) {
    if (tabId === undefined || !cdp.tabs.has(tabId)) return;
    const entry = cdp.state(tabId);
    if (method === 'Target.attachedToTarget') return cdp.frameAttached(tabId, params, session);
    if (method === 'Target.detachedFromTarget') return cdp.frameDetached(tabId, params.sessionId);
    if (session && !['Page.windowOpen', 'Page.fileChooserOpened'].includes(method)) return;
    if (method === 'Fetch.requestPaused') {
      void (async () => {
        // The page's own navigations only (a frame is part of its page); a site with sign-in data is looked at first.
        const main = params.frameId === entry.mainFrameId;
        const verdict = main ? await tabAccess(tabId, params.request.url).catch(() => ({ access: 'ask' })) : { access: 'allowed' };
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
    } else if (method === 'Page.fileChooserOpened') {
      // upload_file's click opened it: its input is the one to fill. Otherwise nobody asked for it.
      if (!cdp.fileChooserOpened(tabId, params, session)) entry.notes.push('A file chooser opened and was dismissed: use upload_file with the uid of what opened it.');
    }
  }

  return { run, onEvent, access, checkPage };
}
