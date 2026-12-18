// A tapped Shift opens the next shortcut's place in a new tab; two taps lock it
// (wiki features/keyboard-shortcuts § New tab), in the full shell with trusted
// Chromium input. window.open is captured, so "a new tab" is its call:
// - tap Shift, then g A / g N: window.open(<place>, '_blank', 'noopener'), the page stays;
// - a held Shift (N, g A's capital, a long press, Shift+click, Shift+wheel) never arms;
// - Shift Shift locks: every opening shortcut goes to a new tab until Shift Shift or Esc;
// - typing in a field, an IME composition or leaving the window never arms (or drops the one-shot);
// - a command that opens no place runs in place and spends the tap;
// - Enter on a focused list row, ⌘K's pick and Shift+Enter in ⌘K open in a new tab;
// - the topbar chip and the ? panel / ⌘K rows.
// Every key the ? panel lists, locked: web/new-tab-shortcuts-sweep.browser.test.cjs.
// Run: node web/new-tab-shortcuts.browser.test.cjs [screenshot-dir]
const assert = require('node:assert/strict');
const { runNewTabShortcuts } = require('../tests/helpers/new-tab-shortcuts.cjs');

runNewTabShortcuts('new-tab shortcuts', async ({ page, shots, chip, tap, doubleTap, opened, chipState, path, blur }) => {
  const echoIs = (keys) => page.waitForFunction((k) => document.querySelector('#key-echo')?.textContent === k, keys);

  await page.goto('http://console.test/org');
  await page.locator('#main .task-row').first().waitFor();
  await blur();
  let home = await path();
  assert.equal(await chipState(), '', 'nothing pending at first');

  // ── one tap: the next opening shortcut goes to a new tab ──
  await tap();
  assert.equal(await chipState(), 'armed', 'a lone Shift tap arms');
  assert.equal(await chip.innerText(), '⇧ new tab');
  assert.match(await chip.getAttribute('title'), /next shortcut opens in a new tab/i, 'its tooltip says what it does');
  if (shots) await page.screenshot({ path: `${shots}/newtab-armed.png`, clip: { x: 680, y: 0, width: 600, height: 90 } });
  await page.keyboard.press('g');
  assert.equal(await chipState(), 'armed', 'a chord prefix does not spend it');
  assert.ok(await page.locator('#chord-hints .chord-hint').count(), 'g still badges what it reaches');
  await page.keyboard.press('Shift+A'); // g A: Your profile — a held Shift is part of the key, not a tap
  assert.deepEqual(await opened(), [['http://console.test/profile', '_blank', 'noopener']], 'tap, g A: the profile opens in a new tab');
  assert.equal(await path(), home, 'and this page stays where it was');
  assert.equal(await chipState(), '', 'one tap opens one place');
  await echoIs('⇧ g A');

  // Without a tap the same keys go there in place.
  await page.keyboard.press('g');
  await page.keyboard.press('Shift+A');
  await page.waitForFunction(() => location.pathname === '/profile');
  assert.deepEqual(await opened(), [], 'no tap, no new tab');
  await page.goBack();
  await page.locator('#main .task-row').first().waitFor();
  await blur();

  // ── a held Shift never arms ──
  await page.keyboard.press('Shift+N'); // N: New task, in place
  await page.locator('#tf-page').waitFor();
  assert.equal(await chipState(), '', 'Shift+N opens the form and arms nothing');
  assert.deepEqual(await opened(), []);
  await page.keyboard.press('Escape');
  await page.locator('#tf-page').waitFor({ state: 'detached' });
  await blur();
  await page.keyboard.down('Shift');
  await page.waitForTimeout(650);
  await page.keyboard.up('Shift');
  assert.equal(await chipState(), '', 'a Shift held past 500 ms is not a tap');
  await page.keyboard.down('Shift');
  await page.mouse.click(640, 30);
  await page.keyboard.up('Shift');
  assert.equal(await chipState(), '', 'Shift+click is not a tap');
  await page.mouse.move(700, 400);
  await page.keyboard.down('Shift');
  await page.mouse.wheel(0, 120);
  await page.keyboard.up('Shift');
  assert.equal(await chipState(), '', 'Shift+wheel (sideways scrolling) is not a tap');
  await page.evaluate(() => {
    for (const type of ['keydown', 'keyup']) window.dispatchEvent(new KeyboardEvent(type, { key: 'Shift', isComposing: true, bubbles: true }));
  });
  assert.equal(await chipState(), '', 'a Shift during an IME composition is not a tap');

  // ── typing in a field never arms ──
  await page.locator('#task-search').focus();
  await tap();
  await page.keyboard.type('Hello World');
  assert.equal(await chipState(), '', 'Shift in a field types; it arms nothing');
  await page.locator('#task-search').fill('');
  await page.keyboard.press('Escape');
  await blur();
  await page.locator('#main .task-row').first().waitFor();
  home = await path(); // the search box wrote its (empty) query

  // ── a command that opens no place runs in place and spends the tap ──
  await tap();
  await page.keyboard.press('n'); // the template picker: no address
  await page.locator('#tpl-picker').waitFor();
  assert.equal(await chipState(), '', 'n spends the tap');
  assert.deepEqual(await opened(), [], 'and opens no tab');
  await page.keyboard.press('Escape');
  await page.locator('#tpl-picker').waitFor({ state: 'detached' });
  await blur();

  // ── Esc, idle and leaving the window drop it ──
  await tap();
  await page.keyboard.press('Escape');
  assert.equal(await chipState(), '', 'Esc cancels');
  await tap();
  await page.waitForTimeout(2300);
  assert.equal(await chipState(), '', 'two idle seconds cancel');
  await tap();
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  assert.equal(await chipState(), '', 'leaving the window cancels the one-shot');
  await tap();
  await page.locator('#newtab-chip').click();
  assert.equal(await chipState(), '', 'a click on the chip cancels');
  await blur();
  await tap();
  await page.waitForTimeout(450);
  await tap();
  assert.equal(await chipState(), '', 'a slower second tap undoes the first');

  // ── Enter on a focused list row ──
  await page.keyboard.press('j');
  await page.waitForFunction(() => document.activeElement?.matches('#main .task-row'));
  await tap();
  await page.keyboard.press('Enter');
  const row = await opened();
  assert.equal(row.length, 1, 'tap, Enter on a row: one new tab');
  assert.match(row[0][0], /^http:\/\/console\.test\/org\/workspace\/tasks\/1\?back=%2Forg%3Fq%3D$/, 'the row’s task, told the list it came from');
  assert.equal(await path(), home, 'the list stays');

  // ── two taps lock it ──
  await blur();
  await doubleTap();
  assert.equal(await chipState(), 'locked', 'two quick taps lock');
  assert.match(await chip.getAttribute('title'), /⇧ ⇧ or Esc to stop/, 'its tooltip says how to stop');
  if (shots) await page.screenshot({ path: `${shots}/newtab-locked.png`, clip: { x: 680, y: 0, width: 600, height: 90 } });
  await page.keyboard.press('g');
  await page.keyboard.press('Shift+A');
  await page.keyboard.press('g');
  await page.keyboard.press('Shift+N');
  const both = await opened();
  assert.deepEqual(both.map((args) => new URL(args[0]).pathname), ['/profile', '/inbox'], 'locked: both open in new tabs');
  assert.ok(both.every((args) => args[1] === '_blank' && args[2] === 'noopener'));
  assert.equal(await path(), home, 'and this page stays');
  assert.equal(await chipState(), 'locked', 'the lock stays');
  await page.keyboard.press('n');
  await page.locator('#tpl-picker').waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await chipState(), 'locked', 'Esc closes the picker first; the lock stays');
  await page.locator('#tpl-picker').waitFor({ state: 'detached' });
  await blur();
  await tap();
  assert.equal(await chipState(), 'locked', 'one tap does not unlock');
  await page.waitForTimeout(450);
  await page.keyboard.press('Escape');
  assert.equal(await chipState(), '', 'Esc unlocks');
  assert.equal(await path(), home, 'and does nothing else');
  await doubleTap();
  assert.equal(await chipState(), 'locked');
  await page.waitForTimeout(450);
  await doubleTap();
  assert.equal(await chipState(), '', 'two taps again unlock');

  // ── ⌘K: a tap carries into the pick; Shift+Enter there opens in a new tab ──
  await tap();
  await page.keyboard.press('Control+k');
  await page.locator('#pal-in').waitFor();
  await page.waitForTimeout(2300);
  assert.equal(await chipState(), 'armed', 'the palette holds the tap while you choose');
  await page.keyboard.type('Go to For me');
  await page.keyboard.press('Enter');
  assert.deepEqual((await opened()).map((args) => new URL(args[0]).pathname), ['/inbox'], 'tap, ⌘K, pick: a new tab');
  assert.equal(await chipState(), '');
  await page.keyboard.press('Control+k');
  await page.keyboard.type('Go to your profile');
  await page.keyboard.press('Shift+Enter');
  assert.deepEqual((await opened()).map((args) => new URL(args[0]).pathname), ['/profile'], 'Shift+Enter in ⌘K: a new tab');
  assert.equal(await path(), home);
  await page.keyboard.press('Control+k');
  await page.keyboard.type('new tab');
  const rows = await page.locator('#pal-list .opt').allInnerTexts();
  if (shots) await page.screenshot({ path: `${shots}/newtab-palette.png`, clip: { x: 300, y: 60, width: 680, height: 230 } });
  assert.ok(rows.some((text) => text.startsWith('Open the next in a new tab')) && rows.some((text) => text.startsWith('Open all in new tabs')), `⌘K lists both: ${rows}`);
  await page.locator('#pal-list .opt', { hasText: 'Open all in new tabs' }).click();
  assert.equal(await chipState(), 'locked', 'and its row locks');
  await page.keyboard.press('Escape');
  assert.equal(await chipState(), '');
  await page.keyboard.press('Control+k');
  await page.keyboard.press('Escape');
  assert.equal(await chipState(), '', 'a palette closed without a pick drops nothing it did not hold');

  // ── on a task page, j / k open the neighbouring task ──
  await page.goto('http://console.test/org/workspace/tasks/1');
  await page.locator('#ck-thread').waitFor();
  await blur();
  const taskPath = await path();
  await tap();
  await page.keyboard.press('j');
  const next = await opened();
  assert.equal(next.length, 1, 'tap, j: one new tab');
  assert.match(next[0][0], /\/org\/workspace\/tasks\/2$/, 'the next task');
  assert.equal(await path(), taskPath, 'this task stays open');

  // ── the ? panel ──
  await page.keyboard.press('Shift+?');
  await page.locator('.help-panel').waitFor();
  const help = await page.locator('.help-panel .help-row').allInnerTexts();
  assert.ok(help.some((text) => /^⇧\s+Open the next in a new tab/.test(text)), `? lists the tap: ${help}`);
  assert.ok(help.some((text) => /^⇧ ⇧\s+Open all in new tabs/.test(text)), 'and the lock');

  await page.keyboard.press('Escape');
});
