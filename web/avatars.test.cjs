// Avatars are tasks (wiki features/avatars): a setting at the bottom of the task
// form, rows marked ✦ Avatar, forks that say they act with its authorization.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
const fn = (name) => {
  const start = app.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm'));
  assert.ok(start >= 0, name);
  return app.slice(start, app.indexOf('\n}', start) + 2);
};
const constant = (name) => app.match(new RegExp(`^const ${name} = [^\\n]*;$`, 'm'))[0];

test('Avatars are no longer a project tab or a separate editor', () => {
  assert.match(app, /const tabs = \['tasks', 'queue', 'files', 'wiki', 'settings'\];/);
  for (const gone of ['openAvatarEditor', 'avatarsView', 'avatarRoute', 'af-avatar'])
    assert.ok(!app.includes(gone), `${gone} is gone`);
});

function section(value) {
  const context = vm.createContext({
    esc: (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;'),
    policyTip: (text) => `<button class="info-dot" title="${text}">ⓘ</button>`,
    ...require('../tests/helpers/console-glossary.cjs')((text) => `<button class="info-dot" title="${text}">ⓘ</button>`),
    audienceComboHtml: (className, value) => `<input class="${className}" value="${value}">`,
  });
  vm.runInContext(`${constant('AVATAR_DISCLAIMER')}\n${constant('AVATAR_CALLERS_TIP')}\n${constant('AVATAR_EVERYONE')}\n${constant('AVATAR_EVERYONE_TIP')}\n${constant('AVATAR_ROLE_CHOICES')}\n${fn('avatarSectionHtml')}`, context);
  return context.avatarSectionHtml(value);
}

test('the form’s Avatar row: the setting, its red risk label and full disclaimer, then its options', () => {
  const off = section(undefined);
  assert.match(off, /<input type="checkbox" class="toggle" id="tf-avatar" > Make it an Authorizer/);
  assert.doesNotMatch(off, /automatically grants/, 'what it grants is in the disclaimer tip, not a line beside it');
  assert.match(off, /<span class="risk-chip">! At your own risk<\/span><button class="info-dot" title="Forks of an Authorizer act with its authorization/);
  assert.match(off, /class="tf-avatar-options" hidden/);
  assert.match(off, /class="tf-avatar-callers" value="@project"/, 'callable by the project by default');
  // Callable by lists people, and says so in one line: an agent's task is its person's.
  assert.match(off, /<span class="tb-label">Callable by <button class="info-dot" title="People; their agents’ tasks count as them.">ⓘ<\/button><\/span>/);
  const on = section({ callableBy: ['@maintainers', 'user:dev'], forksMayBeAvatars: true });
  assert.match(on, /id="tf-avatar" checked/);
  assert.match(on, /class="tf-avatar-options" >/);
  assert.match(on, /value="@maintainers, user:dev"/);
  assert.match(on, /id="tf-avatar-forks" checked/);
  // Forked as: every role, until some are unticked.
  assert.equal((off.match(/value="(do|responder|confirm|agent)" checked/g) || []).length, 4);
  const some = section({ callableBy: ['@project'], roles: ['responder'] });
  assert.match(some, /value="responder" checked/);
  assert.match(some, /value="do" >/);
  // Everyone: one choice beside the people, off by default, its risk in one line.
  assert.match(off, /id="tf-avatar-everyone" > Everyone<button class="info-dot" title="Any task, also tavya’s own that act for no one — they read untrusted input like CI logs.">/);
  assert.match(off, /class="tf-avatar-people" >/);
  const everyone = section({ callableBy: ['@everyone'] });
  assert.match(everyone, /id="tf-avatar-everyone" checked/);
  assert.match(everyone, /class="tf-avatar-people" hidden/, 'the people box goes while Everyone is ticked');
  assert.match(everyone, /class="tf-avatar-callers" value="@project"/, 'unticking Everyone falls back to the project');
});

test('reading the row: nothing unticked, the callers and the forks option ticked', () => {
  const context = vm.createContext({});
  vm.runInContext(`${constant('AVATAR_EVERYONE')}\n${constant('AVATAR_ROLE_CHOICES')}\n${fn('readAvatarSection')}`, context);
  const root = (checked, callers, forks, roles = ['do', 'responder', 'confirm', 'agent'], roleRow = true) => ({ querySelector: (selector) => ({
    '#tf-avatar': { checked }, '.tf-avatar-callers': { value: callers }, '#tf-avatar-forks': { checked: forks },
    '#tf-avatar-everyone': { checked: callers === '@everyone' },
    ...(roleRow ? { '.tf-avatar-roles': {} } : {}) })[selector],
    querySelectorAll: () => roles.map((value) => ({ value })) });
  assert.equal(context.readAvatarSection(root(false, '@project', true)), undefined);
  const read = (...args) => JSON.parse(JSON.stringify(context.readAvatarSection(root(...args))));
  assert.deepEqual(read(true, ' @team:ops, user:dev ', false), { callableBy: ['@team:ops', 'user:dev'] });
  assert.deepEqual(read(true, '', true), { callableBy: ['@project'], forksMayBeAvatars: true });
  assert.deepEqual(read(true, '@project', false, ['responder', 'confirm']), { callableBy: ['@project'], roles: ['responder', 'confirm'] });
  // The project's Authorizer has no "Forked as" (its duties are its roles): it sends none.
  assert.deepEqual(read(true, '@project', false, [], false), { callableBy: ['@project'] });
  assert.deepEqual(read(true, '@everyone', false, [], false), { callableBy: ['@everyone'] });
});

test('the project’s Authorizer shows one set of switches: what it does, not "Forked as"', () => {
  const html = fn('avatarSectionHtml');
  assert.match(html, /\$\{judge \? judgeSectionHtml\(judge\) : `<span class="tb-label">Forked as<\/span>/);
  assert.match(html, /Forks can be Authorizers[\s\S]*`\}/);
});

test('the form saves an Avatar only once its risk is acknowledged, and offers saving one without running', () => {
  assert.match(app, /const avatar = avatarCommitted \? readAvatarSection\(\$\('#tf-body'\)\) : undefined;/);
  assert.match(app, /<button class="btn" id="tf-save-avatar" hidden title="[^"]+">Save as Authorizer<span class="kbd">/);
  assert.match(app, /\$\('#tf-save-avatar'\)\?\.addEventListener\('click', \(\) => submitCommitted\(true\)\);/);
  // The primary button runs the task — except on the store Authorizer's form, which only ever saves it.
  assert.match(app, /\$\('#tf-queue'\)\.addEventListener\('click', \(\) => submitCommitted\(judgeForm\)\);/);
  // Ticked, Save as Authorizer is the primary button and ⌘/Ctrl+Enter.
  assert.match(app, /if \(action === 'submit'\) submitCommitted\(judgeForm \|\| avatarSaves\(\)\);/);
  assert.match(fn('confirmAvatar'), /Authorizers automatically grant their authorizations to their future forks\./);
  assert.match(fn('confirmAvatar'), /Don’t show this again/);
});

test('a confirmed “Don’t show this again” is remembered; a cancel is not', async () => {
  const stored = {};
  let overlay;
  const element = () => {
    const listeners = {};
    const children = {};
    const el = {
      className: '', innerHTML: '', listeners,
      addEventListener: (type, handler) => { listeners[type] = handler; },
      querySelector: (selector) => (children[selector] ||= { checked: false, ...element(), focus() {} }),
      remove() { el.removed = true; },
    };
    return el;
  };
  const context = vm.createContext({
    localStorage: { getItem: (key) => stored[key] ?? null, setItem: (key, value) => { stored[key] = value; } },
    document: { createElement: () => (overlay = element()), body: { appendChild() {} } },
    esc: (text) => text,
  });
  vm.runInContext(`${constant('AVATAR_DISCLAIMER')}\n${constant('AVATAR_NOTICE_KEY')}\n${fn('confirmAvatar')}`, context);
  let answer = context.confirmAvatar();
  overlay.querySelector('.avatar-notice-dismiss input').checked = true;
  overlay.querySelector('.avatar-notice-cancel').listeners.click();
  assert.equal(await answer, false);
  assert.deepEqual(stored, {});
  answer = context.confirmAvatar();
  overlay.querySelector('.avatar-notice-dismiss input').checked = true;
  overlay.querySelector('.avatar-notice-ok').listeners.click();
  assert.equal(await answer, true);
  assert.equal(stored['tavya.avatarNoticeDismissed'], '1');
  assert.equal(await context.confirmAvatar(), true, 'no dialog once dismissed');
});

test('an Avatar saved without running rests as ✦ Avatar, with Fork instead of Run', () => {
  const context = vm.createContext({});
  vm.runInContext(fn('restingAvatar'), context);
  assert.equal(context.restingAvatar({ params: { avatar: { callableBy: ['@project'] }, draft: true } }), true);
  assert.equal(context.restingAvatar({ params: { avatar: { callableBy: ['@project'] }, draft: true }, lastView: {} }), false);
  assert.equal(context.restingAvatar({ params: { draft: true } }), false);
  const row = fn('taskRow');
  assert.match(row, /avatar \? `\$\{avatarChip\(\)\}\$\{approvalPillSlot\(`avatar:\$\{t\.id\}`\)\}\$\{needs\}` : statusHtml\('Draft', 'draft'\) \+ needs/);
  assert.match(row, /data-fork-avatar="\$\{t\.id\}">\$\{ICON\.fork\}Fork<\/button>/);
});

const hydrateSource = app.slice(app.indexOf('async function hydrateAvatarAvailability('), app.indexOf('\nasync function hydrateProjectSecrets('));

for (const scope of ['organization', 'project']) {
  test(`${scope} settings show Avatars on by default, with the disclaimer, and can turn them off`, async () => {
    const listeners = {};
    const box = { innerHTML: '', querySelector: (selector) => ({ addEventListener: (_, handler) => { listeners[selector] = handler; } }) };
    const writes = [];
    let renders = 0;
    const context = vm.createContext({
      $: () => box,
      api: async (url, options) => {
        if (options) { writes.push({ url, body: JSON.parse(options.body) }); return {}; }
        return scope === 'organization' ? { enabled: true } : { organization: true, project: 'inherit', effective: true };
      },
      AVATAR_DISCLAIMER: 'Forks of an Authorizer act with its authorization.',
      loadAvatars: async () => {}, renderMain: () => { renders++; }, toast: () => {},
      policyTip: (text) => `<button class="info-dot" title="${text}">ⓘ</button>`,
      ...require('../tests/helpers/console-glossary.cjs')((text) => `<button class="info-dot" title="${text}">ⓘ</button>`),
      paneError: (_, error) => { throw error; },
    });
    vm.runInContext(hydrateSource, context);
    await context.hydrateAvatarAvailability(scope, 'example');
    assert.match(box.innerHTML, /class="toggle avatar-availability-toggle" aria-label="Authorizers" checked>/, 'a switch, on by default');
    assert.match(box.innerHTML, /Forks of an Authorizer act with its authorization/);
    await listeners['.avatar-availability-toggle']({ currentTarget: {} });
    assert.deepEqual(writes[0], { url: `/api/${scope === 'project' ? 'projects' : 'organizations'}/example/avatar-settings`, body: scope === 'project' ? { value: 'disabled' } : { enabled: false } });
    assert.equal(renders, 1);
  });
}
