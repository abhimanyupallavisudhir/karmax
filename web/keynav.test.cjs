// Verifies the pure pieces of the keyboard/command layer (in app.js):
// keybinding parsing, keystroke matching, chord candidate selection, keybinding
// display formatting, and the palette's fuzzy matcher.
// Run: node web/keynav.test.cjs
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

function extractFn(name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`${name} not found`);
  // The body's brace follows the parameter list, which may hold a destructured `{ … } = {}`.
  let depth = 0, i = src.indexOf(') {', start) + 2;
  for (let j = i; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}' && --depth === 0) return src.slice(start, j + 1);
  }
  throw new Error(`unterminated ${name}`);
}
function extractConst(name) {
  const start = src.indexOf(`const ${name} = `);
  if (start < 0) throw new Error(`${name} not found`);
  const end = src.indexOf(';\n', start);
  return src.slice(start, end + 1);
}

// Node ≥21 ships a read-only globalThis.navigator; defineProperty to mock it.
const setPlatform = (platform) => Object.defineProperty(globalThis, 'navigator', { value: { platform }, configurable: true });
setPlatform('Linux x86_64'); // fmtKeys: non-mac glyphs

// `const` inside a direct eval doesn't leak to this scope (functions do), so
// re-target the lookup table onto `global` before evaluating the functions.
eval(extractConst('KEY_NAMES').replace('const KEY_NAMES =', 'global.KEY_NAMES ='));
eval(extractFn('parseKeybinding'));
eval(extractFn('stepMatches'));
eval(extractFn('chordCandidates'));
eval(extractFn('isBareModifier'));
eval(extractFn('focusedEnterAction'));
eval(extractFn('fmtKeys'));
eval(extractFn('fuzzyScore'));
eval(extractConst('NEW_TASK_WORKFLOW').replace('const NEW_TASK_WORKFLOW =', 'global.NEW_TASK_WORKFLOW ='));
eval(extractFn('initialTaskFormSavedSignature'));
eval(extractFn('isSendKey'));
eval(extractFn('taskFormKeyAction'));

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; } else { fail++; console.error('FAIL:', msg); } };
const ev = (key, mods = {}) => ({ key, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods });

// ── New task: a stand-in field (and the sidebar's New task) open the form; beside it, the templates ──
ok(src.includes('id="expand-task" data-shortcut="nav.newTaskDefault">New task…</button>'), 'the New task field is a button that opens the form (N)');
ok(src.includes('id="new-from-template" data-shortcut="nav.newTask"'), 'a button beside it picks a template (n)');
ok(extractFn('wireNewTaskComposer').includes("$('#expand-task')?.addEventListener('click', () => openNewTaskForm())"), 'the field opens the form');
ok(src.includes('id="rail-new-task" type="button" data-shortcut="nav.newTaskDefault"') && src.includes("$('#rail-new-task').addEventListener('click', () => openNewTaskForm())"), 'the sidebar\'s New task opens it from every page');
ok(!src.includes('id="add-task"'), 'no second, arrow-shaped button that looks like Send');
ok(!src.includes('id="new-task"') && !src.includes('id="draft-task"') && !src.includes('id="new-task-files"'), 'no typed quick task, draft or attach buttons beside it');
ok(!src.includes('quick: true') && !src.includes('quickSettingsForms'), 'no quick-task payload or quick-task settings');
ok(src.includes("{ id: 'nav.newTask', title: 'New task from template', key: 'n', group: 'General', run: () => openTemplatePicker() }"), 'n picks a template');
ok(src.includes("{ id: 'nav.newTaskDefault', title: 'New task', key: 'N', group: 'General', run: () => openNewTaskForm() }"), 'N opens the form with the Task defaults');

// The Activity feed is an internal debugging page. Its direct route remains
// usable, but users must not discover it through the tab bar, command palette,
// keyboard help, or a g+a shortcut.
for (const effective of [false, true]) {
  const tabs = require('node:vm').runInNewContext(`${extractConst('tabs')} tabs`, {
    S: { avatarAvailability: { effective }, avatars: [] },
  });
  ok(!tabs.includes('activity'), `project navigation omits Activity with Avatars ${effective ? 'enabled' : 'disabled'}`);
  ok(tabs.includes('tasks') && tabs.includes('settings'), 'project navigation retains tasks and settings');
}
ok(!src.includes("id: 'nav.activity'"), 'Activity has no user-facing navigation command');
// Home is a global destination, so it takes a shifted letter like g W / g S / g N.
const registry = fs.readFileSync(path.join(__dirname, '..', 'src', 'contrib', 'registry.ts'), 'utf8');
ok(src.includes("{ id: 'nav.home', title: 'Go home', key: 'g H',"), 'the console binds Go home to g H');
ok(registry.includes("{ id: 'nav.home', title: 'Go home', keybinding: 'g H' }"), 'the server registry declares g H for Go home');
ok(!/'g h'/.test(src + registry), 'g h is no longer bound');

// ── parseKeybinding ──
ok(JSON.stringify(parseKeybinding('n')) === JSON.stringify([{ key: 'n' }]), 'single key');
ok(JSON.stringify(parseKeybinding('g t')) === JSON.stringify([{ key: 'g' }, { key: 't' }]), 'two-step chord');
ok(JSON.stringify(parseKeybinding('meta+k')) === JSON.stringify([{ key: 'k', meta: true }]), 'meta modifier');
ok(JSON.stringify(parseKeybinding('meta+shift+F')) === JSON.stringify([{ key: 'F', meta: true, shift: true }]), 'a three-key modifier chord');
ok(JSON.stringify(parseKeybinding('cmd+K')) === JSON.stringify([{ key: 'K', meta: true }]), 'cmd alias + case preserved');
ok(JSON.stringify(parseKeybinding('Escape')) === JSON.stringify([{ key: 'escape' }]), 'named key normalizes');
ok(JSON.stringify(parseKeybinding('ArrowDown')) === JSON.stringify([{ key: 'arrowdown' }]), 'arrow key normalizes');
ok(JSON.stringify(parseKeybinding('?')) === JSON.stringify([{ key: '?' }]), 'shifted punctuation is its own key');
ok(JSON.stringify(parseKeybinding('[')) === JSON.stringify([{ key: '[' }]), 'bracket binds as a plain key (task-page tab cycling)');
ok(JSON.stringify(parseKeybinding('}')) === JSON.stringify([{ key: '}' }]), 'brace binds as a plain key (Check-in pane cycling)');
ok(parseKeybinding('').length === 0, 'empty binding → no steps');

// ── stepMatches ──
ok(stepMatches({ key: 'c' }, ev('c')), 'plain key matches');
ok(!stepMatches({ key: 'c' }, ev('c', { ctrlKey: true })), 'Ctrl+C must NOT match a plain c (copy stays copy)');
ok(!stepMatches({ key: 'c' }, ev('c', { metaKey: true })), 'Cmd+C must NOT match a plain c');
ok(stepMatches(parseKeybinding(']')[0], ev(']')), 'next-tab ] matches its keystroke');
ok(!stepMatches(parseKeybinding('[')[0], ev('[', { ctrlKey: true })), 'Ctrl+[ must NOT match a plain [');
ok(!stepMatches({ key: 'c' }, ev('C')), 'case-sensitive: C (shift) is not c');
ok(stepMatches({ key: 'J' }, ev('J', { shiftKey: true })), 'uppercase binding matches shifted key');
ok(stepMatches({ key: 'k', meta: true }, ev('k', { metaKey: true })), 'meta+k matches Cmd');
ok(stepMatches({ key: 'k', meta: true }, ev('k', { ctrlKey: true })), 'meta+k also matches Ctrl (Linux/Windows)');
ok(stepMatches(parseKeybinding('meta+shift+F')[0], ev('F', { ctrlKey: true, shiftKey: true })), 'Ctrl+Shift+F matches meta+shift+F');
ok(!stepMatches(parseKeybinding('meta+shift+F')[0], ev('f', { ctrlKey: true })), 'Ctrl+F remains the browser find shortcut');
ok(!stepMatches({ key: 'k', meta: true }, ev('k')), 'meta+k needs the modifier');
ok(stepMatches({ key: 'escape' }, ev('Escape')), 'named keys match case-insensitively');
ok(!stepMatches({ key: 'j' }, ev('j', { altKey: true })), 'alt held blocks a bare binding');

// ── chordCandidates (the dispatcher's core) ──
const cmds = [
  { id: 'nav.newTask', keys: parseKeybinding('n') },
  { id: 'nav.tasks', keys: parseKeybinding('g t') },
  { id: 'nav.queue', keys: parseKeybinding('g q') },
  { id: 'nav.global', keys: parseKeybinding('g g') },
  { id: 'nav.notifications', keys: parseKeybinding('g N') },
  { id: 'pal', keys: parseKeybinding('meta+k') },
];
ok(chordCandidates(cmds, [], ev('n')).map((c) => c.id).join() === 'nav.newTask', 'exact single-key match');
ok(chordCandidates(cmds, [], ev('g')).length === 4, "'g' opens a 4-way chord prefix");
ok(chordCandidates(cmds, [ev('g')], ev('t')).map((c) => c.id).join() === 'nav.tasks', 'g then t resolves');
ok(chordCandidates(cmds, [ev('g')], ev('g')).map((c) => c.id).join() === 'nav.global', 'g then g resolves (prefix reuse)');
ok(chordCandidates(cmds, [ev('g')], ev('N', { shiftKey: true })).map((c) => c.id).join() === 'nav.notifications', 'g then uppercase N opens notifications');
ok(!chordCandidates(cmds, [ev('g')], ev('n')).some((c) => c.id === 'nav.notifications'), 'lowercase g n does not open notifications');
ok(chordCandidates(cmds, [ev('g')], ev('z')).length === 0, 'g then unknown → no candidates');
ok(chordCandidates(cmds, [], ev('k', { ctrlKey: true })).map((c) => c.id).join() === 'pal', 'Ctrl+K finds meta+k');
ok(chordCandidates(cmds, [], ev('t')).length === 0, "bare 't' is not a command (only after 'g')");

// ── Enter follows focus before global list selection ──
const focused = (kind) => ({ closest: (selector) => {
  if (kind === 'button') return selector.includes('button') ? {} : null;
  if (kind === 'chip') return selector.includes('[tabindex="0"]') ? {} : null;
  if (kind === 'role') return selector.includes('[role="button"]') ? {} : null;
  return null;
} });
ok(focusedEnterAction(ev('Enter'), focused('button')) === 'native', 'Enter leaves a focused native button to browser activation');
ok(focusedEnterAction(ev('Enter'), focused('chip')) === 'click', 'Enter clicks a focused tabindex control before the list cursor');
ok(focusedEnterAction(ev('Enter'), focused('role')) === 'click', 'Enter clicks a focused custom role=button control');
ok(focusedEnterAction(ev('Enter', { ctrlKey: true }), focused('chip')) === null, 'Ctrl+Enter remains available to global commands when a control is focused');
ok(focusedEnterAction(ev('Enter', { metaKey: true }), focused('button')) === null, 'Cmd+Enter remains available to global commands when a native button is focused');
ok(focusedEnterAction(ev('x'), focused('chip')) === null, 'non-Enter keys do not activate the focused control');
ok(src.includes('if (e.defaultPrevented || e.isComposing) return;'), 'component-level Enter handlers are not activated a second time by the document dispatcher');
ok(src.indexOf("const focusedAction = focusedEnterAction(e, t)") < src.indexOf('if (dispatchKey(e)) return;', src.indexOf('function bindKeys()')), 'focused Enter activation is resolved before global key dispatch');
ok(src.indexOf("const focusedAction = focusedEnterAction(e, t)") < src.indexOf('if (overlayOpen)', src.indexOf('function bindKeys()')), 'focused custom controls also activate inside overlays');
ok(!src.includes("id: 'list.quickAdd'"), 'no Ctrl/Cmd+Enter quick-add: tasks are written in the form');

// Exercise the actual document handler: a focused row must activate its anchor,
// whereas a draft or a nested custom control owns a direct click. Native key
// events, focus, routing and rendering are covered by the Chromium companion:
// node scripts/test-task-list-keyboard.cjs
eval(extractFn('openListRow'));
let keydown;
new Function('document', '$', 'focusedEnterAction', 'openListRow', 'NEW_TAB',
  `${extractFn('takesTypedKeys')}\n${extractFn('bindKeys')}\nbindKeys();`)(
  { addEventListener: (_type, handler) => { keydown = handler; }, querySelector: () => null },
  () => ({ childElementCount: 0 }), focusedEnterAction, openListRow, { mode: '' },
);
for (const kind of ['task', 'queue', 'draft', 'nested']) {
  const clicks = [];
  const control = {
    matches: () => kind !== 'nested',
    querySelector: () => ['task', 'queue'].includes(kind) ? { click: () => clicks.push('link') } : null,
    click: () => clicks.push('control'),
  };
  const event = {
    ...ev('Enter'),
    target: {
      matches: () => false,
      closest: (selector) => selector.includes('[tabindex="0"]') ? control : null,
    },
    preventDefault() { this.defaultPrevented = true; },
  };
  keydown(event);
  ok(clicks.join() === (['task', 'queue'].includes(kind) ? 'link' : 'control'),
    `focused ${kind} Enter activates its intended target exactly once`);
  ok(event.defaultPrevented, `focused ${kind} Enter prevents a second default action`);
}

// ── shifted chords survive the Shift keydown (g P / g W / g S) ──
// The dispatcher skips bare-modifier keydowns so pressing Shift for the second
// step of a shifted chord doesn't reset the pending prefix. Model `g` → `Shift`
// → `P`: the Shift event is ignored, so the buffer still holds `g` when `P`/`S`
// lands. (Uses a fresh command whose second step needs Shift.)
ok(isBareModifier('Shift') && isBareModifier('Control') && isBareModifier('Alt') && isBareModifier('Meta'), 'the four bare modifiers are recognized');
ok(!isBareModifier('g') && !isBareModifier('S'), 'ordinary keys are not bare modifiers');
const shiftedCmds = [{ id: 'nav.global', keys: parseKeybinding('g S') }];
ok(isBareModifier('Shift'), 'Shift keydown between g and S is skipped, so the g prefix survives');
ok(chordCandidates(shiftedCmds, [ev('g')], ev('S', { shiftKey: true })).map((c) => c.id).join() === 'nav.global', 'g then Shift+S resolves once the Shift event is ignored');

// ── named keys and Shift (Files: Shift+↓ selects as you go, Shift+Space toggles a row) ──
ok(JSON.stringify(parseKeybinding('Space')) === JSON.stringify([{ key: ' ' }]), 'Space names the space bar');
ok(JSON.stringify(parseKeybinding('shift+Space')) === JSON.stringify([{ key: ' ', shift: true }]), 'shift+Space parses');
ok(stepMatches(parseKeybinding('Space')[0], ev(' ')) && !stepMatches(parseKeybinding('Space')[0], ev(' ', { shiftKey: true })), 'Space is not Shift+Space');
ok(stepMatches(parseKeybinding('shift+Space')[0], ev(' ', { shiftKey: true })) && !stepMatches(parseKeybinding('shift+Space')[0], ev(' ')), 'Shift+Space needs Shift');
ok(!stepMatches(parseKeybinding('ArrowDown')[0], ev('ArrowDown', { shiftKey: true })), 'a plain arrow is not Shift+arrow');
ok(stepMatches(parseKeybinding('shift+End')[0], ev('End', { shiftKey: true })), 'Shift+End matches');
ok(stepMatches(parseKeybinding('alt+ArrowLeft')[0], ev('ArrowLeft', { altKey: true })) && !stepMatches(parseKeybinding('ArrowLeft')[0], ev('ArrowLeft', { altKey: true })), 'Alt+← is its own key');
ok(stepMatches({ key: '?' }, ev('?', { shiftKey: true })), 'a shifted character still ignores Shift (? is Shift+/)');

// ── typing a name in a folder (Files' type-ahead) ──
eval(extractFn('typeAheadPick'));
const rows = ['data', 'docs', 'src', 'link-to-app', 'logo.bin', 'README.md'];
ok(typeAheadPick(rows, 're') === 5, 'a prefix finds the first name it starts, whatever the case');
ok(typeAheadPick(rows, 'l') === 3 && typeAheadPick(rows, 'll') === 4 && typeAheadPick(rows, 'lll') === 3, 'the same letter again goes on to the next name it starts, round');
ok(typeAheadPick(rows, 'lo') === 4, 'two letters narrow it');
ok(typeAheadPick(rows, 'g') === -1 && typeAheadPick(rows, 'xyz') === -1, 'nothing starts with it: -1 (the key keeps its shortcut)');
ok(typeAheadPick(['my file', 'my-file'], 'my ') === 0, 'a space is part of a name');
// Linear: a 20k-photo camera folder must not freeze the page (#1342's review: the first version copied an array per match).
// Timed against one plain scan of the same names on the same machine, each the best of 5 runs, so a loaded
// runner slows both alike (master CI #4879 took 51.6 ms against a fixed 50 ms): a linear pick takes at most
// about 2 scans (a repeated letter scans twice), a quadratic one thousands.
const big = Array.from({ length: 100_000 }, (_, i) => `img_${i}.jpg`);
const bestOf5 = (fn) => { let best = Infinity; for (let run = 0; run < 5; run++) { const started = performance.now(); fn(); best = Math.min(best, performance.now() - started); } return best; };
const scan = bestOf5(() => big.findIndex((name) => String(name).toLowerCase().startsWith('zzz')));
for (const [query, want] of [['i', 0], ['img_99999', 99_999], ['ii', 1], ['iii', 2], ['x', -1]]) {
  let got;
  const took = bestOf5(() => { got = typeAheadPick(big, query); });
  ok(got === want, `100k names, “${query}” → ${want} (got ${got})`);
  ok(took < 5 * scan, `100k names, “${query}” answers within 5 plain scans (took ${took.toFixed(1)} ms; a scan ${scan.toFixed(1)} ms)`);
}

// ── one registry: every Files key the console binds, the server declares ──
const hostFiles = [...src.matchAll(/\{ id: '(files\.[A-Za-z.]+)', title: '[^']*', key: /g)].map((m) => m[1]);
ok(hostFiles.length >= 20, 'the Files keys are host commands');
for (const id of hostFiles)
  ok(registry.includes(`{ id: '${id}',`), `${id} is in CORE_COMMANDS too`);

// …and every Status key (wiki features/task-status § Keyboard).
const hostStatus = [...src.matchAll(/\{ id: '(status\.[A-Za-z.]+)', title: '[^']*', key: /g)].map((m) => m[1]);
ok(hostStatus.length >= 6, 'the Status keys are host commands');
for (const id of hostStatus)
  ok(registry.includes(`{ id: '${id}',`), `${id} is in CORE_COMMANDS too`);
// With an item of Status focused, its moves come before the list's and the task page's (j/k, { }): the first available key wins.
const allSource = extractFn('allCommands');
ok(allSource.indexOf('statusMoveCommands().forEach(add)') < allSource.indexOf("id: 'list.next'") && allSource.indexOf('statusMoveCommands().forEach(add)') < allSource.indexOf("id: 'task.attempt.prev'"),
  'the Status moves are added before j/k and { } of the list and the task page');

// ── fmtKeys ──
ok(fmtKeys('meta+k') === 'Ctrl+k', 'meta renders as Ctrl+ on non-mac');
ok(fmtKeys('meta+shift+F') === 'Ctrl+⇧F', 'a three-key chord renders in full');
ok(fmtKeys('g t') === 'g t', 'chords keep their spacing');
ok(fmtKeys('Escape') === 'Esc' && fmtKeys('ArrowDown') === '↓', 'named keys get glyphs');
ok(fmtKeys('shift+Space') === '⇧Space' && fmtKeys('PageDown') === 'PgDn' && fmtKeys('Home') === 'Home' && fmtKeys('Delete') === 'Del' && fmtKeys('alt+ArrowLeft') === 'Alt+←', 'Files keys read as they are printed on keys');
setPlatform('MacIntel');
ok(fmtKeys('meta+k') === '⌘k', 'meta renders as ⌘ on mac');

// ── fuzzyScore ──
ok(fuzzyScore('', 'anything') === 0, 'empty query matches everything neutrally');
ok(fuzzyScore('xyz', 'Confirm task') === -1, 'non-subsequence → -1');
ok(fuzzyScore('ct', 'Confirm task') >= 0, 'subsequence matches');
ok(fuzzyScore('conf', 'Confirm task') > fuzzyScore('cnf', 'Confirm task'), 'consecutive runs beat scattered letters');
ok(fuzzyScore('task', 'Confirm task') > 0, 'word-boundary bonus applies');
ok(fuzzyScore('gq', 'Go to queues') >= 0, 'initials-style query matches');


ok(!src.includes('id="new-wf"'), 'the list does not show a workflow selector');

// The text carried by Enter into the full form has never been persisted. Closing
// that form immediately must therefore see a dirty state and create a draft.
ok(extractFn('openTaskForm').includes('initialTaskFormSavedSignature(draft, seedText, stateSig(formState()))'),
  'the expanded form uses the carried-text-aware saved baseline');
const openTaskFormSource = extractFn('openTaskForm');
ok(openTaskFormSource.indexOf('root.innerHTML = taskFormLoadingPage') < openTaskFormSource.indexOf('await Promise.all'),
  'the expanded form acknowledges the keypress before awaiting server hydration');
ok(initialTaskFormSavedSignature(undefined, 'carried quick text', 'seeded-state') === null,
  'quick text starts the expanded form with an unsaved signature');
ok(initialTaskFormSavedSignature(undefined, '', 'empty-state') === 'empty-state',
  'opening an empty expanded form does not make it dirty');
ok(initialTaskFormSavedSignature({ id: 'draft-1' }, 'ignored seed', 'stored-state') === 'stored-state',
  'opening an existing draft keeps its loaded state as the saved baseline');

// Editors such as priority/tags replace their focused node after a change. The
// expanded form shortcut must therefore be page-scoped, not depend on the
// keydown bubbling through #tf-page from the formerly focused control.
ok(taskFormKeyAction(ev('Enter', { ctrlKey: true }), false) === 'submit',
  'Ctrl+Enter submits the expanded form regardless of which form control last had focus');
ok(taskFormKeyAction(ev('Enter', { metaKey: true }), false) === 'submit',
  'Cmd+Enter submits the expanded form regardless of focus');
ok(taskFormKeyAction(ev('Enter', { ctrlKey: true, isComposing: true }), false) === null,
  'Enter that ends an IME composition never submits the form');
ok(taskFormKeyAction(ev('Escape'), false) === 'close',
  'Escape closes the expanded form when no secondary modal is open');
ok(taskFormKeyAction(ev('Enter', { ctrlKey: true }), true) === null && taskFormKeyAction(ev('Escape'), true) === null,
  'secondary modals retain ownership of Ctrl+Enter and Escape');
ok(openTaskFormSource.includes("document.addEventListener('keydown', taskFormKeydown, { capture: true, signal: formKeyController.signal })"),
  'expanded-form shortcuts are captured at the document boundary when focus falls back to body');
ok(openTaskFormSource.includes("document.querySelector('body > .modal-overlay')"),
  'body-level decision dialogs retain keyboard ownership above the expanded form');
ok(openTaskFormSource.includes('activeTaskFormKeyController?.abort()') && openTaskFormSource.includes('formKeyController.abort()'),
  'the expanded-form document listener is removed when the form is replaced or dismissed');
ok(openTaskFormSource.includes("activeFormToken !== formToken || !root.querySelector('#tf-page')"),
  'a detached form cannot retain a live document-level submit shortcut');

// Exercise the task page's keys through the real command registry and key dispatcher.
global.S = { selected: 'one', view: {}, tab: 'tasks' };
global.HOST_COMMANDS = [];
// The numbered families read the page; this model page has neither views nor tools.
global.viewCommands = global.toolbarCommands = global.templateCommands = global.filesMoveCommands = global.statusMoveCommands = () => [];
global.filesTypeAhead = () => false;
global.showChordHints = () => 0;
global.hideChordHints = () => {};
global.inRail = () => false;
global.openCursorRow = global.archiveCursorRow = () => {};
let newAttempts = 0, taskMoves = 0, attemptKeydown;
global.openAdjacentTask = () => taskMoves++;
const addAttempt = { disabled: false, click: () => newAttempts++ };
let links = ['one', 'two', 'three'].map((id) => ({
  dataset: { attemptSelect: id },
  click: () => { S.selected = id; },
}));
let overlayCount = 0, railToggles = 0, terminalToggles = 0, hasWorld = true;
global.toggleTaskRail = () => railToggles++;
global.toggleTaskTerminal = () => terminalToggles++;
global.$ = (selector) => {
  if (selector === '#overlay-root' || selector === '#modal-root') return { childElementCount: overlayCount };
  if (selector === '#tp-rail-toggle') return {};
  if (selector === '#tp-rail [data-open-terminal]:not(:disabled)') return hasWorld ? {} : null;
  if (selector === '#add-attempt:not(:disabled)') return addAttempt.disabled ? null : addAttempt;
  return null;
};
global.document = {
  querySelectorAll: (selector) => selector === '[data-attempt-select]' ? links : [],
  querySelector: () => null,
  addEventListener: (name, handler) => { attemptKeydown = handler; },
};
global.CHORD = { pending: [], timer: null };
global.NEW_TAB = { mode: '', pushes: 0 };
global.location = { pathname: '/', search: '' };
for (const name of ['adjacentAttemptCard', 'cycleAttempt', 'linkHref', 'allCommands', 'echoKeys', 'clearPendingEcho', 'resetChord', 'dispatchKey', 'takesTypedKeys', 'bindKeys',
  'runCommand', 'commandHref', 'consumeNewTab', 'currentPath', 'liveFormPicks']) eval(extractFn(name));
bindKeys();
const press = (key, typing = false) => attemptKeydown({
  ...ev(key), preventDefault() {},
  target: { matches: () => typing },
});
const chord = (key) => { press('a'); press(key); };
press('}');
ok(S.selected === 'two' && taskMoves === 0, '} selects the next attempt without switching tasks');
press('{');
ok(S.selected === 'one', '{ selects the previous attempt');
press('{');
ok(S.selected === 'three', 'previous attempt wraps to the last');
press('}');
ok(S.selected === 'one', 'next attempt wraps to the first');
press('i');
ok(railToggles === 1, 'i shows or hides the details rail');
press('t');
ok(terminalToggles === 1, 't switches between the terminal and the conversation');
hasWorld = false;
press('t');
ok(terminalToggles === 1, 't does nothing without a workspace');
hasWorld = true;
press('i', true); press('t', true);
ok(railToggles === 1 && terminalToggles === 1, 'typing i or t in a field is just text');
chord('n');
ok(newAttempts === 1, 'a n invokes the existing draft creation control');
addAttempt.disabled = true;
chord('n');
ok(newAttempts === 1, 'disabled creation cannot be invoked by shortcut');
addAttempt.disabled = false;
press('a', true); press('n', true);
ok(newAttempts === 1, 'typing a n does not create an attempt');
overlayCount = 1;
chord('n');
ok(newAttempts === 1, 'overlays retain ownership of attempt chords');
overlayCount = 0;
links = [links[0]];
ok(allCommands().filter((c) => ['task.attempt.next', 'task.attempt.prev'].includes(c.id)).every((c) => !c.available),
  'a single attempt has no navigation commands');
S.selected = null;
ok(allCommands().filter((c) => c.id.startsWith('task.attempt.')).every((c) => !c.available),
  'attempt commands are unavailable outside a task');
resetChord();

// ── Message boxes: ⌘/Ctrl+Enter sends, Enter is a new line, an IME composition never sends ──
ok(isSendKey(ev('Enter', { ctrlKey: true })) && isSendKey(ev('Enter', { metaKey: true })), 'Ctrl+Enter and ⌘+Enter send');
ok(!isSendKey(ev('Enter')) && !isSendKey(ev('Enter', { shiftKey: true })), 'a bare Enter (or Shift+Enter) is a new line');
ok(!isSendKey(ev('Enter', { ctrlKey: true, isComposing: true })) && !isSendKey(ev('Enter', { ctrlKey: true, keyCode: 229 })),
  'Enter while an IME composes never sends (Safari reports keyCode 229)');
ok(!isSendKey(ev('Enter', { ctrlKey: true, shiftKey: true })) && !isSendKey(ev('Enter', { ctrlKey: true, altKey: true })), 'other chords are not Send');
const askSource = extractFn('askTavya');
// Every message box is the composer, whose send key is isSendKey alone.
const composerSource = extractFn('wireComposer');
ok(composerSource.includes('if (!isSendKey(event)) return;') && !/key === 'Enter'/.test(composerSource), 'the composer sends only on isSendKey, never on a bare Enter');
ok(askSource.includes('wireComposer(dialog,') && askSource.includes('send: () => form.requestSubmit()') && !/key === 'Enter'/.test(askSource), 'Ask is the composer: it sends on isSendKey');
ok(askSource.includes('title="Ask (${esc(fmtKeys(SEND_KEYS))})"'), 'Ask\'s button names its shortcut');
ok(/wireComposer\(box, \{[^]*?send: \(\) => ta\.closest\('\.followup-box'\)/.test(extractFn('wireFollowupBox')), 'a follow-up is the composer: it sends on isSendKey');
ok(src.includes('`Send (${esc(fmtKeys(SEND_KEYS))})`'), 'a follow-up\'s Send names its shortcut');
setPlatform('Linux x86_64');
ok(fmtKeys('meta+Enter') === 'Ctrl+↵', 'the shortcut reads Ctrl+↵ off a Mac');
setPlatform('MacIntel');
ok(fmtKeys('meta+Enter') === '⌘↵', 'and ⌘↵ on a Mac');

// ── runCommand: a tapped Shift sends a command's place to a new tab; the guard catches one that does not say ──
{
  const opens = [], reported = [];
  let modeSet = null;
  global.openInNewTab = (url) => opens.push(url);
  global.setNewTab = (mode) => { modeSet = mode; NEW_TAB.mode = mode; };
  global.reportError = (error) => reported.push(error.message);
  let ran = 0;
  const place = { id: 'nav.place', title: 'Place', href: () => '/place', run: () => { ran++; } };
  NEW_TAB.mode = 'armed';
  runCommand(place);
  ok(opens.join() === '/place' && ran === 0, 'armed: a command with href opens it in a new tab instead of running');
  ok(modeSet === '' && NEW_TAB.mode === '', 'and spends the tap');
  runCommand(place);
  ok(opens.length === 1 && ran === 1, 'unarmed: it runs in place');
  NEW_TAB.mode = 'locked';
  runCommand(place); runCommand(place);
  ok(opens.length === 3 && NEW_TAB.mode === 'locked', 'locked: every one opens in a new tab and the lock stays');
  NEW_TAB.mode = 'armed';
  runCommand({ id: 'x', title: 'X', href: () => null, run: () => { ran++; } });
  ok(ran === 2 && NEW_TAB.mode === '', 'an href answering null opens nothing: it runs and spends the tap');
  NEW_TAB.mode = '';
  const sneaky = { id: 'nav.sneaky', title: 'Sneaky', run: () => { NEW_TAB.pushes++; location.pathname = '/elsewhere'; } };
  runCommand(sneaky);
  ok(reported.length === 1 && reported[0].includes('nav.sneaky'), 'a command that adds a page to the history without href is reported');
  location.pathname = '/';
  runCommand({ ...sneaky, inPlace: true });
  ok(reported.length === 1, 'unless it says it moves in place (inPlace)');
  runCommand({ id: 'nav.same', title: 'Same', run: () => { NEW_TAB.pushes++; } });
  ok(reported.length === 1, 'a history entry for the same address (a viewer) is no place');
  location.pathname = '/';
  delete global.reportError;
}
ok(/\{ id: 'nav\.search'[^\n]*inPlace: true/.test(src), '/ moves to the list only to search there: inPlace');
ok(src.includes("{ id: 'nav.commandPalette'") && /\{ id: 'nav\.commandPalette'[^\n]*keepsNewTab: true/.test(src), 'the palette holds a tap for its pick');

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
