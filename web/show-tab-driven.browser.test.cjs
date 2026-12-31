// Show tab's live view is the tab itself (task #1840, wiki features/browser-extension § Show tab, Driven): its frames
// stream into the console, and the person's clicks, typing and scrolling reach the page. Kept apart from
// show-tab.browser.test.cjs so each stays inside the web regression suite's 20 s per file.
// Run: node web/show-tab-driven.browser.test.cjs   (SHOW_TAB_SCREENSHOTS=<dir>, SHOW_TAB_SCHEME=dark)
const assert = require('node:assert/strict');
const shots = process.env.SHOW_TAB_SCREENSHOTS;
if (shots) require('node:fs').mkdirSync(shots, { recursive: true });
const { launch } = require('../tests/helpers/fake-console.cjs');
const { showTabFixture, T0, TRELLO, ANDROID, UPDATE } = require('../tests/helpers/show-tab-fixture.cjs');

(async () => {
  const browser = await launch();
  try {
    const { open } = await showTabFixture(browser, shots);
    // ── #1840: the live view is the tab itself. The owner, at the ThinkPad where tavya's browser runs, got only a picture
    // (and the real window stayed behind), though the agent had asked him to click on that page. ──
    {
      // A page as the browser streams it: 1000×640 CSS pixels, painted as a JPEG.
      const painter = await browser.newPage({ viewport: { width: 1000, height: 640 } });
      await painter.setContent(shots
        // For screenshots, a page as it would be: a sign-in step the agent handed over.
        ? `<body style="margin:0;font:16px system-ui;background:#fff"><div style="background:#232f3e;color:#fff;padding:12px 24px;font-weight:700">store</div>
          <div style="max-width:420px;margin:48px auto;border:1px solid #ddd;border-radius:10px;padding:24px"><h2 style="margin:0 0 8px">Verify it’s you</h2>
          <p style="color:#555">We sent a code to your phone ending in 21.</p><div style="border:1px solid #999;border-radius:6px;padding:10px;margin:12px 0">Enter code</div>
          <div style="background:#ffd814;border-radius:20px;padding:10px;text-align:center">Continue</div></div></body>`
        : '<body style="margin:0;background:#fff"><div style="position:absolute;left:100px;top:100px;width:200px;height:60px;background:#2563eb"></div></body>');
      const frameImage = `data:image/jpeg;base64,${(await painter.screenshot({ type: 'jpeg', quality: 60 })).toString('base64')}`;
      await painter.close();
      const AMAZON = { page: 13, kind: 'computer', browser: 'Chromium 153 on Linux', computer: 'manyu-ThinkPad-T480', title: 'Choose a Profile', site: 'amazon.com', online: true, at: T0 + 2000 };
      /** The gateway's live view: where it is (and no picture yet), then live, then a frame; the person's input is `said`. */
      const streaming = ({ seq = 1, where = AMAZON } = {}) => async (ws) => {
        ws.send(JSON.stringify({ type: 'live', ...where, width: 1000, height: 640 }));
        ws.send(JSON.stringify({ type: 'frame', seq, image: frameImage, w: 1000, h: 640, at: Date.now() }));
      };
      const pending = () => ({ shown: false, code: 'pending', reason: 'Asking manyu-ThinkPad-T480 for the page…', ...AMAZON });
      // Hovering is sent too (a menu that opens on hover); these cases look at the rest.
      const inputs = (said) => said.filter((m) => m.type === 'input').flatMap((m) => m.events).filter((e) => !(e.t === 'mouse' && e.type === 'move'));
      /** Where on the screen the page's CSS point (x, y) is drawn. */
      const at = async (page, x, y) => page.locator('dialog.tab-view img.tab-view-image').evaluate((img, [px, py]) => {
        const box = img.getBoundingClientRect();
        return { x: box.left + img.clientLeft + px / 1000 * img.clientWidth, y: box.top + img.clientTop + py / 640 * img.clientHeight };
      }, [x, y]);

      // At the computer itself (desktop): one click on Show tab, the page live and usable here; the window is named.
      {
        const { context, page, errors, said, tabViews } = await open({ pages: [AMAZON], text: 'Please choose your profile on [the Amazon Health tab](http://console.test/org/workspace/tasks/1#tab-13).',
          shown: () => ({ shown: true, page: 13, browser: AMAZON.browser, raised: false, window: 'tavya — Abhimanyu' }), viewOf: pending, drive: streaming() });
        await page.locator('#ck-thread a[href*="#tab-13"]').click();
        const dialog = page.locator('dialog.tab-view');
        await dialog.locator('.tab-view-figure:not(.stale):not([hidden]) img').waitFor();
        assert.equal((await dialog.locator('.tab-view-where').innerText()).trim(), 'amazon.com · tavya’s browser on manyu-ThinkPad-T480', 'never “in Chromium on Linux”');
        await dialog.locator('.tab-view-live:not([hidden])').waitFor();
        assert.equal((await dialog.locator('.tab-view-live').innerText()).trim(), 'Live');
        assert.match(await dialog.locator('.tab-view-live').getAttribute('title'), /what you click, scroll and type here happens there/);
        assert.equal((await dialog.locator('.tab-view-hint').innerText()).trim(), 'Click and type here, or switch to “tavya — Abhimanyu” on manyu-ThinkPad-T480');
        assert.equal(await dialog.locator('.tab-view-message').innerText(), '', 'nothing else to say');
        // The socket asked for a picture as wide as this screen shows it, and acknowledged the frame it painted.
        const query = tabViews[0].query;
        assert.equal(query.get('task'), 't');
        assert.equal(query.get('page'), '13');
        assert.ok(Number(query.get('w')) >= 320 && Number(query.get('w')) <= 1600);
        await page.waitForFunction(() => true);
        for (let i = 0; i < 20 && !said.some((m) => m.type === 'ack'); i++) await page.waitForTimeout(50);
        assert.deepEqual(said.find((m) => m.type === 'ack'), { type: 'ack', seq: 1 });
        if (shots) await page.screenshot({ path: `${shots}/live-driven-desktop.png` });
        // A click on the page's button lands where it is on the page (its CSS pixels), not where it is on this screen.
        const button = await at(page, 200, 130);
        await page.mouse.click(button.x, button.y);
        await page.waitForFunction(() => true);
        for (let i = 0; i < 20 && inputs(said).length < 2; i++) await page.waitForTimeout(25);
        const [pressed, released] = inputs(said);
        assert.equal(pressed.t, 'mouse'); assert.equal(pressed.type, 'down'); assert.equal(pressed.button, 'left'); assert.equal(pressed.clicks, 1);
        assert.ok(Math.abs(pressed.x - 200) < 3 && Math.abs(pressed.y - 130) < 3, `the page's point (${pressed.x}, ${pressed.y})`);
        assert.equal(released.type, 'up');
        // A double click and the right button.
        said.length = 0;
        await page.mouse.dblclick(button.x, button.y);
        await page.mouse.click(button.x, button.y, { button: 'right' });
        for (let i = 0; i < 20 && inputs(said).filter((e) => e.type === 'down').length < 3; i++) await page.waitForTimeout(25);
        assert.deepEqual(inputs(said).filter((e) => e.type === 'down').map((e) => `${e.button}:${e.clicks}`), ['left:1', 'left:2', 'right:1']);
        // Keys: what types, types (with its key events); Enter, Backspace and Tab are keys; Control+A a shortcut.
        said.length = 0;
        await page.keyboard.type('ab');
        await page.keyboard.press('Enter');
        await page.keyboard.press('Backspace');
        await page.keyboard.press('Tab');
        await page.keyboard.press('Control+a');
        for (let i = 0; i < 20 && inputs(said).length < 12; i++) await page.waitForTimeout(25);
        const keys = inputs(said).filter((e) => e.t === 'key' && e.type === 'down').map((e) => `${e.key}${e.text ? `=${JSON.stringify(e.text)}` : ''}${e.mods ? `+${e.mods}` : ''}`);
        assert.deepEqual(keys, ['a="a"', 'b="b"', 'Enter', 'Backspace', 'Tab', 'a+2']);
        assert.ok(await dialog.evaluate((d) => d.open), 'Tab stays in the page');
        // A paste is one text (the clipboard's), as the page would get it.
        said.length = 0;
        await page.locator('dialog.tab-view .tab-view-keys').evaluate((field) => {
          const data = new DataTransfer();
          data.setData('text/plain', '482 913');
          field.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
        });
        assert.deepEqual(inputs(said), [{ t: 'text', text: '482 913' }]);
        // An IME: what it composes shows composed in the page, then what it commits is typed.
        said.length = 0;
        const cdp = await context.newCDPSession(page);
        await cdp.send('Input.imeSetComposition', { text: 'にほ', selectionStart: 2, selectionEnd: 2 });
        await cdp.send('Input.imeSetComposition', { text: '日本', selectionStart: 2, selectionEnd: 2 });
        await cdp.send('Input.insertText', { text: '日本' });
        for (let i = 0; i < 20 && !inputs(said).some((e) => e.t === 'text'); i++) await page.waitForTimeout(25);
        assert.deepEqual(inputs(said), [{ t: 'compose', text: 'にほ' }, { t: 'compose', text: '日本' }, { t: 'text', text: '日本' }]);
        assert.equal(await page.locator('dialog.tab-view .tab-view-keys').inputValue(), '', 'nothing stays in the field');
        // The wheel scrolls the page as far as it moves the picture.
        said.length = 0;
        await page.mouse.move(button.x, button.y);
        await page.mouse.wheel(0, 100);
        for (let i = 0; i < 20 && !inputs(said).some((e) => e.t === 'wheel'); i++) await page.waitForTimeout(25);
        const wheel = inputs(said).find((e) => e.t === 'wheel');
        const scale = await page.locator('dialog.tab-view img.tab-view-image').evaluate((img) => 1000 / img.clientWidth);
        assert.ok(Math.abs(wheel.dy - 100 * scale) <= 1, `scrolled ${wheel.dy}, scale ${scale}`);
        // Escape closes the viewer (not sent to the page), and its socket with it.
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => !document.querySelector('dialog.tab-view'));
        for (let i = 0; i < 20 && !tabViews[0].closed; i++) await page.waitForTimeout(25);
        assert.ok(tabViews[0].closed, 'the stream stops with it');
        assert.deepEqual(errors, []);
        await context.close();
      }

      // Its desktop let the window come to the front there: said, in the same one line.
      {
        const { context, page, errors } = await open({ pages: [AMAZON], shown: () => ({ shown: true, page: 13, browser: AMAZON.browser, raised: true, window: 'tavya — Abhimanyu' }),
          viewOf: pending, drive: streaming() });
        await page.locator('#ck-thread .msg-show-tab .show-tab').click();
        const hint = page.locator('dialog.tab-view .tab-view-hint:not([hidden])');
        await hint.waitFor();
        assert.equal((await hint.innerText()).trim(), 'Click and type here · also in front on manyu-ThinkPad-T480');
        assert.deepEqual(errors, []);
        await context.close();
      }

      // The extension: the tab group to open there.
      {
        const { context, page, errors } = await open({ pages: [{ ...TRELLO }], shown: () => ({ shown: true, page: 2, browser: 'Chrome on macOS', raised: false, group: 'Workspace #1' }),
          viewOf: () => ({ shown: false, code: 'pending', reason: '', ...TRELLO }), drive: streaming({ where: TRELLO }) });
        await page.locator('#ck-thread .msg-show-tab .show-tab').click();
        const hint = page.locator('dialog.tab-view .tab-view-hint:not([hidden])');
        await hint.waitFor();
        assert.equal((await hint.innerText()).trim(), 'Click and type here, or open the tab group “Workspace #1” in Chrome on macOS');
        assert.deepEqual(errors, []);
        await context.close();
      }

      // On a phone: a tap clicks, a drag scrolls; ⌨ brings the keyboard, and what it types goes to the page.
      {
        const { context, page, errors, said } = await open({ phone: true, userAgent: ANDROID, pages: [AMAZON], viewOf: pending, drive: streaming() });
        await page.locator('#ck-thread .msg-show-tab .show-tab').click();
        const dialog = page.locator('dialog.tab-view');
        await dialog.locator('.tab-view-figure:not(.stale):not([hidden]) img').waitFor();
        await dialog.locator('.tab-view-hint:not([hidden])').waitFor();
        assert.equal((await dialog.locator('.tab-view-hint').innerText()).trim(), 'Tap to use it here');
        const type = dialog.locator('.tab-view-type');
        assert.ok(await type.isVisible(), 'a keyboard button');
        if (shots) await page.screenshot({ path: `${shots}/live-driven-phone.png` });
        const button = await at(page, 200, 130);
        await page.touchscreen.tap(button.x, button.y);
        for (let i = 0; i < 20 && inputs(said).length < 2; i++) await page.waitForTimeout(25);
        const [down, up] = inputs(said);
        assert.equal(`${down.type}/${up.type}`, 'down/up');
        assert.ok(Math.abs(down.x - 200) < 4 && Math.abs(down.y - 130) < 4, `tapped at (${down.x}, ${down.y})`);
        // A finger's drag (pointer events, as a phone sends them): the page scrolls, nothing is clicked.
        said.length = 0;
        await page.locator('dialog.tab-view img.tab-view-image').evaluate((img, [x, y]) => {
          const event = (type, dy) => img.dispatchEvent(new PointerEvent(type, { pointerId: 7, pointerType: 'touch', isPrimary: true, clientX: x, clientY: y - dy, bubbles: true, cancelable: true }));
          event('pointerdown', 0); event('pointermove', 20); event('pointermove', 60); event('pointerup', 60);
        }, [button.x, button.y]);
        for (let i = 0; i < 20 && !inputs(said).length; i++) await page.waitForTimeout(25);
        assert.ok(inputs(said).length && inputs(said).every((e) => e.t === 'wheel' && e.dy > 0), JSON.stringify(inputs(said)));
        // The phone's keyboard: its keys are Unidentified; what it types and deletes comes as input.
        said.length = 0;
        await type.click();
        await page.locator('dialog.tab-view .tab-view-keys').evaluate((field) => {
          field.dispatchEvent(new InputEvent('beforeinput', { inputType: 'insertText', data: '7', bubbles: true, cancelable: true }));
          field.dispatchEvent(new InputEvent('beforeinput', { inputType: 'deleteContentBackward', bubbles: true, cancelable: true }));
        });
        assert.deepEqual(inputs(said).map((e) => e.t === 'text' ? e.text : `${e.key}:${e.type}`), ['7', 'Backspace:down', 'Backspace:up']);
        assert.ok(await page.evaluate(() => { const d = document.querySelector('dialog.tab-view').getBoundingClientRect(); return d.left >= 0 && d.right <= innerWidth; }), 'fits the phone');
        assert.deepEqual(errors, []);
        await context.close();
      }

      // A browser too old to be driven: its pictures, saying so in one line with the exact update command; clicks go nowhere.
      {
        const note = { reason: 'Picture only: update the tavya CLI to use it here.', fix: { title: 'Update the tavya CLI', command: UPDATE }, detail: '1.17.0 sends pictures only; 1.18.0 or later takes your clicks and typing.' };
        const { context, page, errors, said } = await open({ pages: [AMAZON], viewOf: pending,
          drive: async (ws) => ws.send(JSON.stringify({ type: 'view', shown: true, ...AMAZON, image: frameImage, at: Date.now(), note })) });
        await page.locator('#ck-thread .msg-show-tab .show-tab').click();
        const dialog = page.locator('dialog.tab-view');
        await dialog.locator('.tab-view-figure:not(.stale):not([hidden]) img').waitFor();
        await page.waitForFunction(() => document.querySelector('.tab-view-message').textContent.startsWith('Picture only'));
        assert.equal((await dialog.locator('.tab-view-fix code').innerText()).trim(), UPDATE);
        assert.equal(await dialog.locator('.tab-view-message').getAttribute('title'), note.detail);
        assert.equal(await dialog.locator('.tab-view-live').isHidden(), true, 'not said to be live');
        assert.equal(await dialog.locator('.tab-view-hint').isHidden(), true);
        const spot = await at(page, 200, 130);
        await page.mouse.click(spot.x, spot.y);
        await page.waitForTimeout(150);
        assert.deepEqual(inputs(said), []);
        if (shots) await page.screenshot({ path: `${shots}/live-picture-only.png` });
        assert.deepEqual(errors, []);
        await context.close();
      }

      // Opened on the person's other device: said; the picture stays, dimmed, and no longer takes input.
      {
        const { context, page, errors } = await open({ pages: [AMAZON], viewOf: pending,
          drive: async (ws) => {
            await streaming()(ws);
            setTimeout(() => ws.send(JSON.stringify({ type: 'ended', code: 'replaced', reason: 'Opened on another device.' })), 300);
          } });
        await page.locator('#ck-thread .msg-show-tab .show-tab').click();
        const dialog = page.locator('dialog.tab-view');
        await page.waitForFunction(() => document.querySelector('.tab-view-message')?.textContent === 'Opened on another device.');
        assert.equal(await dialog.locator('.tab-view-live').isHidden(), true);
        await dialog.locator('.tab-view-figure.stale').waitFor();
        assert.deepEqual(errors, []);
        await context.close();
      }
    }
    console.log('show-tab-driven: ok');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exit(1); });
