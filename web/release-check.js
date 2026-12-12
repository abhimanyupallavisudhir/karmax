// One release per page (task #1275). The shell names each of its scripts and
// its stylesheet by content (`/app.js?v=<hash>`), and the server answers an
// address only with the content it names. A page from an earlier release —
// Back or a restored tab, which reuse the page without asking the server, or
// the apps' offline shell when the network failed — can then find a file of it
// gone; this reloads the page once, from the server, instead of running
// without it. Mixing would be worse: new script with an old stylesheet drew
// every newer feature as bare grey browser buttons.
//
// A classic script in the head, before the stylesheet and the other scripts,
// so it is listening before any of them load. The server answers it under any
// version (static-assets.ts ANY_RELEASE): its own address may be the one gone.
// No inline script (the console's CSP).
(function () {
  var KEY = 'tavya:release-reload';
  var VERSIONED = /[?&]v=[0-9a-f]+/;
  // At most once per page's set of files: a page that still fails after
  // reloading stays as it is rather than reloading for ever.
  function reload() {
    var files = [];
    document.querySelectorAll('link[rel="stylesheet"][href], script[src]').forEach(function (el) {
      var address = el.getAttribute('href') || el.getAttribute('src');
      if (VERSIONED.test(address)) files.push(address);
    });
    var shell = location.pathname + ' ' + files.join(' ');
    try {
      if (sessionStorage.getItem(KEY) === shell) return;
      sessionStorage.setItem(KEY, shell);
    } catch { return; }
    location.reload();
  }
  // A file of the page that did not load (load errors do not bubble: capture them).
  addEventListener('error', function (event) {
    var el = event.target;
    var address = el && (el.tagName === 'SCRIPT' ? el.src : el.tagName === 'LINK' && el.rel === 'stylesheet' ? el.href : '');
    if (address && VERSIONED.test(address)) reload();
  }, true);
})();
