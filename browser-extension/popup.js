// The popup: who is signed in, which agents are here (their tab groups), one
// Stop, the sites lent to agents (each revocable) and the activity log.
import { hostOf, refusedSignIn } from './lib/policy.js';

const $ = (id) => document.getElementById(id);
let sitesList;
const sitesJson = () => sitesList ??= fetch(chrome.runtime.getURL('lib/sites.json')).then((r) => r.json()).catch(() => ({}));
const ask = async (message) => {
  const answer = await chrome.runtime.sendMessage(message);
  if (answer?.error) throw new Error(answer.error);
  return answer;
};
const text = (tag, value, className) => { const el = document.createElement(tag); el.textContent = value; if (className) el.className = className; return el; };
const showError = (error) => { $('error').textContent = error ? String(error.message ?? error) : ''; };

const ACTIONS = { new_page: 'opened', navigate_page: 'went to', close_page: 'closed a page', take_snapshot: 'read', click: 'clicked', fill: 'filled',
  type_text: 'typed', take_screenshot: 'screenshot', list_console_messages: 'console', wait_for: 'waited', upload_file: 'uploaded', list_pages: 'listed pages', stop: 'stopped',
  give_sign_in: 'gave sign-in', take_back_sign_in: 'took back sign-in', show_tab: 'showed a tab', revoke_site: 'revoked' };

async function currentTab() {
  // activeTab: the popup may read the address of the tab it was opened over, and nothing else.
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  return tab;
}
async function currentUrl() { return (await currentTab())?.url; }

async function render() {
  showError();
  const url = await currentUrl();
  const state = await ask({ type: 'state', url });
  $('signed-out').hidden = state.signedIn;
  $('signed-in').hidden = !state.signedIn;
  $('sign-out').hidden = !state.signedIn;
  // The connection as it really is (live: tavya heard from within 50 s), and since when it is not.
  const since = state.link?.online === false && state.link.since ? new Date(state.link.since).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
  $('who').textContent = state.signedIn ? (state.user?.name ?? '') + (state.online ? '' : ' · reconnecting…') : '';
  $('who').title = !state.signedIn ? '' : state.online ? `Connected to ${state.server}`
    : `Not connected to ${state.server}${since ? ` since ${since}` : ''}. It reconnects by itself; a network or VPN change usually causes this.`;
  if (!state.signedIn) { $('server').value = state.server === 'https://tavya.io' ? '' : state.server; return; }

  const groups = $('groups');
  groups.replaceChildren();
  if (state.stopped) groups.append(text('span', 'Agents stopped', 'group stopped'));
  else if (state.tasks.length && state.tabs) {
    // A chip per task, named as its tab group is; two tasks with one number (different projects) say their projects.
    const shared = (num) => state.tasks.filter((t) => t.num === num).length > 1;
    for (const task of state.tasks) {
      const chip = text('button', shared(task.num) && task.project ? `${task.project} #${task.num}` : task.group ?? `tavya #${task.num ?? '?'}`, 'group');
      chip.type = 'button';
      chip.title = `Show its tab${task.title ? ` · ${task.project ? `${task.project} ` : ''}#${task.num}: ${task.title}` : ''}`;
      chip.onclick = () => ask({ type: 'show-task', taskId: task.id }).then(() => window.close(), showError);
      groups.append(chip);
    }
  }
  else groups.append(text('span', 'No agent is using this browser.', 'idle'));
  $('stop').hidden = state.stopped;
  $('resume').hidden = !state.stopped;

  const here = state.here;
  $('here').hidden = !here?.site || here.tavya;
  if (here?.site) {
    $('here-site').textContent = here.site;
    $('here-site').title = here.site;
    $('here-lent').hidden = !here.lent;
    $('here-revoke').dataset.site = here.site;
    $('here-revoke').setAttribute('aria-label', `Revoke ${here.site}`);
  }

  // Giving a sign-in needs a web site and tavya on the line.
  $('give-open').hidden = !state.online || !here?.site || here.tavya || !$('give').hidden || !/^https?:/.test(url ?? '');
  if (state.online && !givenLoaded) { givenLoaded = true; void loadGiven(); }

  const sites = state.lent ?? [];
  $('sites-count').textContent = sites.length ? String(sites.length) : '';
  const list = $('sites');
  list.replaceChildren();
  if (!sites.length) list.append(text('div', 'No sites lent yet.', 'empty'));
  for (const site of sites) {
    const row = document.createElement('div');
    row.className = 'row lent-row';
    const name = text('span', site, 'site mono'); name.title = site;
    const revoke = text('button', '✕', 'toggle');
    revoke.type = 'button';
    revoke.title = 'Revoke: agents ask again';
    revoke.setAttribute('aria-label', `Revoke ${site}`);
    revoke.onclick = () => revokeSite(site, revoke);
    row.append(name, revoke);
    list.append(row);
  }

  const log = $('log');
  log.replaceChildren();
  if (!state.log.length) log.append(text('li', 'Nothing yet.', 'empty'));
  for (const entry of state.log) {
    const item = document.createElement('li');
    const at = new Date(entry.ts);
    item.append(text('time', at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })),
      text('span', entry.num ? `#${entry.num}` : ''),
      text('span', `${ACTIONS[entry.action] ?? entry.action}${entry.site ? ` ${entry.site}` : ''}${entry.outcome && entry.outcome !== 'done' ? ` · ${entry.outcome}` : ''}`, 'what'));
    item.lastChild.title = item.lastChild.textContent;
    log.append(item);
  }
}

// ── giving this site's sign-in to a task ─────────────────────────────────
let givenLoaded = false, options, givingTab;
const tip = (el, text) => { el.dataset.tip = text; el.title = text; };

async function loadGiven() {
  let given = [];
  try { ({ given } = await ask({ type: 'handover-list' })); } catch { givenLoaded = false; return; }
  $('given-panel').hidden = !given.length;
  $('given-count').textContent = given.length ? String(given.length) : '';
  const list = $('given');
  list.replaceChildren();
  for (const entry of given) {
    const row = document.createElement('div');
    row.className = 'row given-row';
    const name = text('span', entry.site, 'site mono'); name.title = entry.site;
    const to = text('span', entry.scope === 'task' ? `#${entry.task?.num ?? '?'}` : 'All my tasks', entry.scope === 'task' ? 'group' : 'group mine');
    to.title = entry.scope === 'task'
      ? `Task #${entry.task?.num ?? '?'}${entry.task?.title ? `: ${entry.task.title}` : ''}. Locked so only its computer can open it; deleted when the task ends.`
      : 'Any of your tasks may use it, until you take it back. Kept in your tavya vault.';
    const state = text('span', entry.lastUse?.outcome === 'rejected' ? 'signed out' : entry.lastUse?.outcome === 'restored' ? 'in use' : '', `state ${entry.lastUse?.outcome ?? ''}`);
    if (entry.lastUse?.outcome === 'rejected') state.title = `${entry.site} turned it away on the task’s computer${entry.lastUse.why ? ` (${entry.lastUse.why})` : ''}.`;
    const back = text('button', '×', 'toggle');
    back.type = 'button';
    back.title = 'Take back: delete it and sign the task out of this site';
    back.setAttribute('aria-label', `Take back the ${entry.site} sign-in`);
    back.onclick = async () => {
      back.disabled = true;
      try { await ask({ type: 'handover-revoke', itemId: entry.itemId, site: entry.site }); } catch (error) { showError(error); }
      await loadGiven();
    };
    row.append(name, to, state, back);
    list.append(row);
  }
}

$('give-open').onclick = async () => {
  showError();
  $('give-done').textContent = '';
  $('give-done').className = 'give-done';
  givingTab = await currentTab();
  // Google's sign-in is never given: say why, before anything is asked or copied (the server refuses it too).
  const refused = refusedSignIn(await sitesJson(), hostOf(givingTab?.url ?? ''));
  if (refused) return showRefused(hostOf(givingTab.url), refused);
  try { options = await ask({ type: 'handover-options', url: givingTab?.url }); }
  catch (error) { return showError(error); }
  if (options.risk?.refused) return showRefused(options.site, options.risk.reason);
  $('give-refused').hidden = true;
  $('give-fields').hidden = false;
  $('give-go').hidden = false;
  $('give-site').textContent = options.site;
  const select = $('give-task');
  select.replaceChildren();
  for (const task of options.tasks) select.append(new Option(`#${task.num ?? '?'} ${task.title}`, task.id));
  select.disabled = !options.tasks.length;
  $('give-go').disabled = !options.tasks.length;
  if (!options.tasks.length) $('give-done').textContent = 'None of your tasks is running.';
  tip($('give-scope-tip'), 'This task only: locked in this browser so only that task’s computer can open it, and deleted when the task ends. All my tasks: kept in your tavya vault until you take it back; tavya can decrypt it.');
  $('give-risk').hidden = !options.risk;
  if (options.risk) {
    $('give-risk-text').textContent = options.risk.learned ? 'Signed out when moved before' : 'Often signs out when moved';
    tip($('give-risk-tip'), `${options.risk.reason} ${options.relay?.online
      ? 'Your computer carries the task’s visits to this site, which helps.'
      : 'Turn on “Route agents’ browsing through this computer” in the tavya app first, so the site sees your usual address.'}`);
  }
  $('give').hidden = false;
  $('give-open').hidden = true;
  select.focus();
};

/** A site whose sign-in cannot be given: one line why, and the way that works (agents in this browser). */
function showRefused(site, reason) {
  $('give-site').textContent = site;
  $('give-refused-text').textContent = reason;
  $('give-refused').hidden = false;
  $('give-fields').hidden = true;
  $('give-go').hidden = true;
  $('give').hidden = false;
  $('give-open').hidden = true;
  $('give-cancel').focus();
}

$('give-cancel').onclick = () => { $('give').hidden = true; void render(); };

$('give').onsubmit = async (event) => {
  event.preventDefault();
  // No await before Chrome's prompt: it needs the click's user gesture.
  const tab = givingTab;
  const taskId = $('give-task').value;
  const task = options?.tasks.find((t) => t.id === taskId);
  if (!tab || !task) return;
  const site = options.site;
  const scope = $('give-scope').value;
  const done = $('give-done');
  $('give-go').disabled = true;
  done.className = 'give-done';
  done.textContent = 'Waiting for Chrome…';
  // Prepared first, so the grant alone can carry it on if Chrome's prompt closes this popup.
  const prepared = ask({ type: 'handover-prepare', site, taskId, num: task.num, scope, tabId: tab.id });
  let granted = false;
  try { granted = await chrome.permissions.request({ permissions: ['cookies', 'scripting'], origins: [`*://*.${site}/*`] }); }
  catch (error) { done.textContent = String(error.message ?? error); }
  await prepared.catch(() => undefined);
  if (!granted) {
    done.textContent = 'Not given: Chrome’s permission was declined.';
    $('give-go').disabled = false;
    return;
  }
  done.textContent = scope === 'task' ? `Locking it to #${task.num}’s computer…` : 'Giving…';
  const outcome = await ask({ type: 'handover-give' }).catch((error) => ({ error: String(error.message ?? error) }));
  $('give-go').disabled = false;
  if (outcome.error) { done.className = 'give-done failed'; done.textContent = outcome.error; return; }
  done.className = 'give-done ok';
  done.textContent = `Given to #${task.num}${outcome.omitted?.length ? ` (without ${outcome.omitted.length > 1 ? `${outcome.omitted.length} large stores` : outcome.omitted[0]})` : ''}.`;
  await loadGiven();
};

/** Take a lent site back from agents (for all their tasks). */
async function revokeSite(site, button) {
  if (button) button.disabled = true;
  try { await ask({ type: 'revoke-site', site }); } catch (error) { showError(error); if (button) button.disabled = false; return; }
  await render().catch(showError);
}

$('sign-in').onclick = async () => {
  $('sign-in').disabled = true;
  $('sign-in-error').textContent = '';
  try { await ask({ type: 'sign-in', server: $('server').value.trim() || undefined }); await render(); }
  catch (error) { $('sign-in-error').textContent = String(error.message ?? error); }
  finally { $('sign-in').disabled = false; }
};
$('sign-out').onclick = async () => { await ask({ type: 'sign-out' }).catch(showError); await render(); };
$('stop').onclick = async () => { await ask({ type: 'stop' }).catch(showError); await render(); };
$('resume').onclick = async () => { await ask({ type: 'resume' }).catch(showError); await render(); };
$('here-revoke').onclick = (event) => { void revokeSite(event.currentTarget.dataset.site, event.currentTarget); };
chrome.storage.onChanged.addListener(() => { void render(); });
void render().catch(showError);
