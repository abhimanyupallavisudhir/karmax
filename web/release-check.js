// The page's load guard: the first script of the console's shell, in the head
// before the stylesheet and the other scripts, so it is listening before any
// of them load. The server answers it under any version (static-assets.ts
// ANY_RELEASE): its own address may be the one gone. No inline script (the
// console's CSP).
//
// One release per page (task #1275). The shell names each of its scripts and
// its stylesheet by content (`/app.js?v=<hash>`), and the server answers an
// address only with the content it names. A page from an earlier release —
// Back or a restored tab, which reuse the page without asking the server, or
// the apps' offline shell when the network failed — can then find a file of it
// gone; this reloads the page once, from the server, instead of running
// without it. Mixing would be worse: new script with an old stylesheet drew
// every newer feature as bare grey browser buttons.
//
// Never a blank page (pramana#335). Until the console draws into #app, the
// page shows its boot shell (index.html). A file that still fails after the
// reload, or a console script that throws before it draws, says "Couldn't
// load"; a console that has not drawn after SLOW_MS says "Still loading…";
// both with Try again. Once the console draws, the shell is hidden (styles.css)
// and removed.
// Either, and a page left before it drew, is reported as a load that did not draw
// (POST /api/console/timings, src/domain/page-timings.ts): the blank pages
// people gave up on are counted, not only the ones that drew.
(function () {
  var KEY = 'tavya:release-reload';
  var VERSIONED = /[?&]v=[0-9a-f]+/;
  var SLOW_MS = 10000;

  // The chosen look, before anything is drawn: the boot shell is in the
  // person's theme, not the device's for a moment (app.js initTheme keeps it after).
  try {
    var theme = localStorage.getItem('karmax-theme');
    if (theme === 'light' || theme === 'dark') document.documentElement.setAttribute('data-theme', theme);
    if (localStorage.getItem('karmax-skin') === 'classic') document.documentElement.setAttribute('data-skin', 'classic');
  } catch { /* storage blocked: the device's theme */ }

  function drawn() {
    var app = document.getElementById('app');
    return !!app && app.childNodes.length > 0;
  }
  // The boot shell's note: 'slow' or 'failed'. Once the console drew, nothing.
  function say(state, title, text) {
    var shell = document.getElementById('boot-shell');
    if (!shell || drawn() || shell.getAttribute('data-state') === 'failed') return;
    shell.setAttribute('data-state', state);
    shell.setAttribute('aria-busy', state === 'failed' ? 'false' : 'true');
    document.getElementById('boot-note-title').textContent = title;
    document.getElementById('boot-note-text').textContent = text;
    document.getElementById('boot-label').textContent = title;
    document.getElementById('boot-note').hidden = false;
  }
  function failed() {
    say('failed', 'Couldn’t load', 'Check your connection, then try again.');
    report(performance.now(), 'failed');
  }

  // One report per page, and none for a load the browser slowed in a hidden
  // tab, for the reload below, which is this page healing itself, or for a
  // browser driven by a script (smoke checks, the canary, tests): no one waited.
  var reported = false, reloading = false, hiddenAt = document.visibilityState === 'hidden' ? 0 : null,
    skip = hiddenAt === 0 || navigator.webdriver === true;
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'hidden') { if (hiddenAt === null) hiddenAt = performance.now(); }
    else if (hiddenAt !== null) skip = true;
  });
  addEventListener('pagehide', function () { if (!drawn() && !reloading) report(hiddenAt === null ? performance.now() : hiddenAt, 'left'); });
  // How: 'failed' (it said so) or 'left' (closed, reloaded or navigated away before it drew).
  function report(ms, how) {
    if (reported || skip || drawn()) return;
    reported = true;
    try {
      fetch('/api/console/timings', { method: 'POST', credentials: 'same-origin', keepalive: true,
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(how === 'failed' ? { phases: { shell: Math.round(ms) }, failed: 'shell' } : { phases: { shell: Math.round(ms) }, left: 'shell' }) })
        .catch(function () { /* nowhere to count it */ });
    } catch { /* no fetch: nothing counted */ }
  }
  // Once the shell is parsed: not DOMContentLoaded, which waits for the
  // console's own script to arrive and run, the very wait this is for.
  function whenShell(then) {
    if (document.readyState !== 'loading') return then();
    document.addEventListener('readystatechange', function parsed() {
      document.removeEventListener('readystatechange', parsed);
      then();
    });
  }

  // At most once per page's set of files: a page that still fails after
  // reloading says so rather than reloading for ever.
  function reload() {
    var files = [];
    document.querySelectorAll('link[rel="stylesheet"][href], script[src]').forEach(function (el) {
      var address = el.getAttribute('href') || el.getAttribute('src');
      if (VERSIONED.test(address)) files.push(address);
    });
    var shell = location.pathname + ' ' + files.join(' ');
    try {
      if (sessionStorage.getItem(KEY) === shell) return whenShell(failed);
      sessionStorage.setItem(KEY, shell);
    } catch { return whenShell(failed); }
    reloading = true;
    location.reload();
  }
  // A file of the page that did not load (load errors do not bubble: capture them).
  addEventListener('error', function (event) {
    var el = event.target;
    var address = el && (el.tagName === 'SCRIPT' ? el.src : el.tagName === 'LINK' && el.rel === 'stylesheet' ? el.href : '');
    if (address && VERSIONED.test(address)) return reload();
    // The console's own script threw as it ran (a browser too old for it, a broken
    // release): it never starts. Module scripts run before DOMContentLoaded; a
    // later error is the console's own to report (app.js bootFailed).
    if (!started && !el.tagName && /\/app\.js(\?|$)/.test(event.filename || '')) whenShell(failed);
  }, true);
  var started = false;
  document.addEventListener('DOMContentLoaded', function () { started = true; });

  whenShell(function () {
    var retry = document.getElementById('boot-retry');
    if (retry) retry.addEventListener('click', function () {
      try { sessionStorage.removeItem(KEY); } catch { /* nothing to forget */ }
      report(performance.now(), 'left');
      reloading = true;
      location.reload();
    });
    setTimeout(function () { say('slow', 'Still loading…', 'This is taking longer than usual.'); }, SLOW_MS);
    // Once the console draws, the shell (hidden by then, styles.css) leaves the
    // page, so nothing reads it as still loading (its role=status, aria-busy).
    var app = document.getElementById('app'), shell = document.getElementById('boot-shell');
    if (!app || !shell) return;
    if (drawn()) return shell.remove();
    var seen = new MutationObserver(function () { if (drawn()) { seen.disconnect(); shell.remove(); } });
    seen.observe(app, { childList: true });
  });
})();
