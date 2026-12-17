// Task #1551: coming back to a tavya tab showed the sign-in/create-account
// page whenever a request was refused, though the person was still signed in.
// A refusal (or a session the server could not check) is "signed out" only
// when /api/session says there is no session; otherwise the console stays,
// shows its quiet Reconnecting pill, and asks again. A person really signed
// out, who has signed in here before, is asked to sign in, at the same address.
// Run: node web/session-return.browser.test.cjs
const assert = require('node:assert/strict');
const { fakeConsole, launch, reply } = require('../tests/helpers/fake-console.cjs');

const SIGNED_IN = { authRequired: true, authenticated: true, user: { id: 'u', name: 'Tester' } };
const SIGNED_OUT = { authRequired: true, authenticated: false, signupAvailable: true };

(async () => {
  const browser = await launch();
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    context.setDefaultTimeout(8000);
    const project = { id: 'p', organizationId: 'o', name: 'Workspace', config: {} };
    const task = { id: 't', projectId: 'p', num: 1, title: 'Keep me', workflow: 'software-dev', params: {}, tags: [], lastView: { stage: 'do', status: 'active' } };
    // What the server answers: `session` for /api/session, `reads` for everything else.
    let session = () => SIGNED_IN, reads = () => undefined;
    const { requests, sockets } = await fakeConsole(context, { project, tasks: [task], async api(p) {
      if (p === '/api/session') return session();
      if (p === '/api/meta' || p === '/api/launch') return undefined;
      return reads(p);
    } });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const pill = page.locator('#ws-offline');
    const sessionReads = () => requests.filter((r) => r === 'GET /api/session').length;
    // The laptop slept: its socket is gone, and the console reconnects and reads its page again.
    const wake = async () => {
      const count = sockets.length;
      await sockets.at(-1).close();
      while (sockets.length === count) await page.waitForTimeout(50);
    };
    const away = async () => {
      // The tab hidden, then shown again: what a person returning to it does.
      await page.evaluate(() => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
        document.dispatchEvent(new Event('visibilitychange'));
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
        document.dispatchEvent(new Event('visibilitychange'));
      });
    };

    await page.goto('http://console.test/org/workspace');
    await page.locator('[data-id="t"]').waitFor();
    assert.equal(await pill.isHidden(), true);

    // 1. Back at the tab while the server restarts: reads are refused 401 and
    //    the session read itself fails (502). The console stays.
    reads = () => reply(401, { error: 'unauthorized' });
    session = () => reply(502, { error: 'bad gateway' });
    let before = sessionReads();
    await away();
    await wake();
    await pill.waitFor({ state: 'visible' });
    assert.equal(await pill.textContent(), 'Reconnecting — live updates paused');
    assert.equal(await page.locator('#auth-signin, #auth-signup, #landing-start').count(), 0, 'no sign-in or sign-up page');
    assert.equal(await page.locator('[data-id="t"]').count(), 1, 'the console keeps what it showed');
    assert.ok(sessionReads() > before, 'the refusal was checked against the session');
    assert.equal(await page.locator('#toasts .toast').count(), 0, 'no error toast: the pill says it');
    // A network that is gone entirely is the same.
    const offline = (route) => route.abort('internetdisconnected');
    await page.route('**/api/session', offline);
    await page.waitForTimeout(2500);
    assert.equal(await page.locator('#auth-signin').count(), 0);
    await page.unroute('**/api/session', offline);

    // It asks again by itself; once the session answers, the pill goes and the page reads again.
    session = () => SIGNED_IN;
    reads = () => undefined;
    await pill.waitFor({ state: 'hidden', timeout: 12_000 });
    assert.equal(await page.locator('[data-id="t"]').count(), 1);
    assert.equal(new URL(page.url()).pathname, '/org/workspace');

    // 2. The server could not check the session (its database away): 503
    //    session_unavailable on a read. Not signed out either.
    reads = (p) => p.includes('/search') || p.endsWith('/tasks') ? reply(503, { error: 'Could not check your session. Try again in a moment.', code: 'session_unavailable' }) : undefined;
    session = () => reply(503, { error: 'Could not check your session. Try again in a moment.', code: 'session_unavailable' });
    await wake();
    await pill.waitFor({ state: 'visible' });
    assert.equal(await page.locator('#auth-signin').count(), 0);
    session = () => SIGNED_IN;
    reads = () => undefined;
    await pill.waitFor({ state: 'hidden', timeout: 12_000 });

    // 3. Really signed out (the session is gone): the page opens anew and asks
    //    this returning person to sign in, at the same address, with no account form.
    reads = () => reply(401, { error: 'unauthorized' });
    session = () => SIGNED_OUT;
    await away();
    await Promise.all([page.waitForEvent('load'), wake()]);
    await page.locator('#auth-signin').waitFor();
    assert.equal(new URL(page.url()).pathname, '/org/workspace', 'signing in comes back here');
    assert.equal(await page.locator('#auth-signup').isHidden(), true, 'no create-account form for someone who has signed in here');
    assert.equal(await page.locator('#auth-new').textContent(), 'Create account');
    assert.match(await page.title(), /^Sign in/);
    // The root asks them to sign in too, not the product page.
    await page.goto('http://console.test/');
    await page.locator('#auth-signin').waitFor();
    assert.equal(await page.locator('#landing-start').count(), 0);
    // Create account is one click away, and a first-time visitor still sees both.
    await page.locator('#auth-new').click();
    await page.locator('#auth-signup').waitFor();
    assert.equal(new URL(page.url()).pathname, '/signup');

    // 4. The console opened while the server restarts: it says Reconnecting and
    //    opens by itself once the server answers, never the sign-in page.
    session = () => reply(502, { error: 'bad gateway' });
    reads = () => undefined;
    await page.goto('http://console.test/org/workspace');
    await page.locator('.boot-failed').waitFor();
    assert.equal(await page.locator('.boot-failed .big').textContent(), 'Reconnecting…');
    assert.equal(await page.locator('#auth-signin').count(), 0);
    session = () => SIGNED_IN;
    await page.locator('[data-id="t"]').waitFor({ timeout: 12_000 });

    // 5. Signed in, yet refused (an organization that requires its company
    //    sign-in answers 401): asked once more, then the sign-in page, without
    //    reloading or asking again and again.
    reads = (p) => p.endsWith('/search') ? reply(401, { error: 'unauthorized' }) : undefined;
    let searches = requests.filter((r) => r.endsWith('/search')).length;
    let loads = 0;
    page.on('load', () => loads++);
    await wake();
    await page.locator('#auth-signin').waitFor();
    await page.waitForTimeout(3000);
    assert.equal(loads, 0, 'no reload: the session itself is fine');
    assert.ok(requests.filter((r) => r.endsWith('/search')).length - searches <= 4, 'no loop of retries');

    // 6. A first-time visitor at the root still sees the product page.
    const fresh = await browser.newContext({ serviceWorkers: 'block' });
    await fakeConsole(fresh, { project, tasks: [], api: (p) => p === '/api/session' ? SIGNED_OUT : undefined });
    const first = await fresh.newPage();
    await first.goto('http://console.test/');
    await first.locator('#landing-start').waitFor();
    await first.goto('http://console.test/login');
    await first.locator('#auth-signup').waitFor({ state: 'visible' });
    await fresh.close();

    assert.deepEqual(errors, []);
    console.log('session-return: ok');
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exit(1); });
