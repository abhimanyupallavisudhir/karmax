// The popup: who is signed in, which agents are here (their tab groups), one
// Stop, this site's permission, the sites list and the activity log.
const $ = (id) => document.getElementById(id);
const ask = async (message) => {
  const answer = await chrome.runtime.sendMessage(message);
  if (answer?.error) throw new Error(answer.error);
  return answer;
};
const text = (tag, value, className) => { const el = document.createElement(tag); el.textContent = value; if (className) el.className = className; return el; };
const showError = (error) => { $('error').textContent = error ? String(error.message ?? error) : ''; };

const ACTIONS = { new_page: 'opened', navigate_page: 'went to', close_page: 'closed a page', take_snapshot: 'read', click: 'clicked', fill: 'filled',
  type_text: 'typed', take_screenshot: 'screenshot', list_console_messages: 'console', wait_for: 'waited', upload_file: 'uploaded', list_pages: 'listed pages', stop: 'stopped' };

async function currentUrl() {
  // activeTab: the popup may read the address of the tab it was opened over, and nothing else.
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  return tab?.url;
}

async function render() {
  showError();
  const url = await currentUrl();
  const state = await ask({ type: 'state', url });
  $('signed-out').hidden = state.signedIn;
  $('signed-in').hidden = !state.signedIn;
  $('sign-out').hidden = !state.signedIn;
  $('who').textContent = state.signedIn ? (state.user?.name ?? '') + (state.online ? '' : ' · offline') : '';
  $('who').title = state.signedIn ? `Signed in to ${state.server}${state.online ? '' : ' (reconnecting)'}` : '';
  if (!state.signedIn) { $('server').value = state.server === 'https://tavya.io' ? '' : state.server; return; }

  const groups = $('groups');
  groups.replaceChildren();
  if (state.stopped) groups.append(text('span', 'Agents stopped', 'group stopped'));
  else if (state.tasks.length && state.tabs) for (const task of state.tasks) {
    const chip = text('span', `tavya #${task.num ?? '?'}`, 'group');
    chip.title = task.title ? `Task #${task.num}: ${task.title}` : '';
    groups.append(chip);
  }
  else groups.append(text('span', 'No agent is using this browser.', 'idle'));
  $('stop').hidden = state.stopped;
  $('resume').hidden = !state.stopped;

  const here = state.here;
  $('here').hidden = !here?.site || here.category === 'tavya';
  if (here?.site) {
    $('here-site').textContent = here.site;
    $('here-site').title = here.site;
    $('here-access').value = here.access === 'allowed' ? 'allowed' : 'blocked';
    if (here.access === 'ask') $('here-access').value = '';
    $('here-access').dataset.site = here.site;
    $('here-hint').textContent = here.access === 'ask' ? 'Agents ask you before using it.' : here.category && here.access !== 'allowed' ? `${here.label}: blocked until you allow it.` : '';
  }

  $('other-sites').value = state.policy.otherSites === 'allow' ? 'allow' : 'ask';
  const sites = Object.entries(state.policy.sites ?? {}).sort(([a], [b]) => a.localeCompare(b));
  $('sites-count').textContent = sites.length ? String(sites.length) : '';
  const list = $('sites');
  list.replaceChildren();
  if (!sites.length) list.append(text('div', 'No sites yet. An agent asks you on its task when it needs one.', 'empty'));
  for (const [site, rule] of sites) {
    const row = document.createElement('div');
    row.className = 'row';
    const name = text('span', site, 'site mono'); name.title = site;
    const access = document.createElement('select');
    access.setAttribute('aria-label', `Agents on ${site}`);
    for (const [value, label] of [['allowed', 'Allowed'], ['blocked', 'Blocked']]) access.append(new Option(label, value, false, rule.access === value));
    access.onchange = () => save(site, { ...rule, access: access.value });
    const toggle = (key, glyph, tip) => {
      const button = text('button', glyph, 'toggle');
      button.type = 'button';
      button.title = tip;
      button.setAttribute('aria-label', tip);
      button.setAttribute('aria-pressed', String(key === 'approvals' ? rule.approvals === 'avatar' : rule[key] === true));
      button.onclick = () => save(site, { ...rule, [key]: key === 'approvals' ? (rule.approvals === 'avatar' ? 'me' : 'avatar') : !rule[key] });
      return button;
    };
    row.append(name, access,
      toggle('approvals', 'A', 'Your Avatār approves sending, buying, deleting and account changes here (else you do)'),
      toggle('downloads', '↓', 'Allow downloads from this site'),
      toggle('uploads', '↑', 'Allow agents to upload files here without asking'));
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

async function save(site, rule) {
  try { await ask({ type: 'set-site', site, rule }); setTimeout(render, 250); } catch (error) { showError(error); }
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
$('here-access').onchange = (event) => {
  const site = event.target.dataset.site;
  void save(site, { access: event.target.value });
};
$('other-sites').onchange = async (event) => {
  try { await ask({ type: 'set-other-sites', value: event.target.value }); setTimeout(render, 250); } catch (error) { showError(error); }
};
chrome.storage.onChanged.addListener(() => { void render(); });
void render().catch(showError);
