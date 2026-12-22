// Mockups for computer use on a person's own computer (wiki planned/person-computer-use, task #1687 Part 2):
// the Mac while an agent works (menu-bar item, frame, pill), the ask card on a sensitive app, the tavya app's
// switch with the two Mac permissions, and the Needs-you step naming the account. Static pages styled with the
// console's own stylesheet (web/styles.css), screenshotted with Playwright.
//
//   node design/person-computer-use/shoot.cjs [out-dir]
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const out = path.resolve(process.argv[2] || path.join(__dirname, 'shots'));
fs.mkdirSync(out, { recursive: true });
const WEB = path.join(__dirname, '..', '..', 'web');
const ICON = '/brand/royal-gold-arrow/icon.svg';
const GOLD = '#D9A53A';

const head = (extra = '') => `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/styles.css"><style>
  body { margin: 0; font-family: Inter, system-ui, sans-serif; } ${extra}</style></head>`;

// ── 1. The Mac while an agent works ─────────────────────────────────────────
const cells = (rows, cols) => Array.from({ length: rows }, (_, r) => `<tr>${Array.from({ length: cols }, (_, c) => {
  const data = [['Region', 'Q1', 'Q2', 'Q3', 'Q4', 'Total'], ['North', '12,400', '13,950', '15,020', '16,880', '58,250'], ['South', '9,870', '10,240', '11,600', '12,030', '43,740'],
    ['East', '14,200', '13,800', '15,450', '17,210', '60,660'], ['West', '8,940', '9,620', '10,180', '11,940', '40,680'], ['Total', '45,410', '47,610', '52,250', '58,060', '203,330']];
  const v = data[r]?.[c] ?? '';
  return `<td style="${r === 0 || r === 5 ? 'font-weight:600;' : ''}${c > 0 ? 'text-align:right;' : ''}">${v}</td>`;
}).join('')}</tr>`).join('');
const mac = `${head(`
  html, body { width: 1440px; height: 900px; overflow: hidden; }
  .wall { position: absolute; inset: 0; background: radial-gradient(120% 90% at 20% 10%, #3b4f7a 0%, #26304a 45%, #171b29 100%); }
  .menubar { position: absolute; top: 0; left: 0; right: 0; height: 28px; display: flex; align-items: center; gap: 20px; padding: 0 14px;
    background: rgba(30,30,36,.72); backdrop-filter: blur(20px); color: #f2f2f4; font-size: 13.5px; }
  .menubar b { font-weight: 700; } .menubar .right { margin-left: auto; display: flex; align-items: center; gap: 16px; }
  .rec { width: 18px; height: 18px; border-radius: 5px; background: #8b5cf6; display: grid; place-items: center; }
  .rec::after { content: ''; width: 8px; height: 8px; border-radius: 2px; border: 1.5px solid #fff; }
  .tray { position: relative; display: flex; align-items: center; gap: 4px; padding: 2px 6px; border-radius: 5px; background: rgba(255,255,255,.18); }
  .tray img { width: 16px; height: 16px; filter: grayscale(1) brightness(2.2); }
  .tray .dot { position: absolute; right: 2px; top: 2px; width: 7px; height: 7px; border-radius: 50%; background: ${GOLD}; box-shadow: 0 0 0 1.5px rgba(30,30,36,.9); }
  .menu { position: absolute; top: 32px; right: 128px; width: 360px; padding: 6px; border-radius: 10px; background: rgba(246,246,248,.96); color: #1d1d1f;
    box-shadow: 0 14px 40px rgba(0,0,0,.35), 0 0 0 .5px rgba(0,0,0,.25); font-size: 13.5px; z-index: 5; }
  .menu .item { display: flex; align-items: center; gap: 8px; padding: 5px 10px; border-radius: 6px; }
  .menu .item.hi { background: #2f6fde; color: #fff; } .menu .sep { height: 1px; background: rgba(0,0,0,.1); margin: 5px 8px; }
  .menu .label { padding: 4px 10px 2px; color: #6e6e73; font-size: 12px; font-weight: 600; }
  .menu .sub { color: #6e6e73; font-size: 12px; } .menu .kbd { margin-left: auto; color: #8e8e93; }
  .menu .task { display: grid; gap: 1px; padding: 5px 10px; }
  .win { position: absolute; left: 70px; top: 96px; width: 880px; height: 640px; border-radius: 12px; background: #fff; overflow: hidden;
    box-shadow: 0 30px 80px rgba(0,0,0,.45), 0 0 0 .5px rgba(0,0,0,.3); color: #1d1d1f; }
  .titlebar { height: 52px; display: flex; align-items: center; gap: 8px; padding: 0 16px; background: #f4f4f6; border-bottom: 1px solid #e2e2e6; font-size: 13px; }
  .lights span { display: inline-block; width: 12px; height: 12px; border-radius: 50%; margin-right: 6px; }
  .tool { padding: 6px 12px; border-radius: 7px; border: 1px solid #d7d7dc; background: #fff; font-size: 12.5px; }
  .tool.target { position: relative; border-color: #2f6fde; }
  .sheet { padding: 26px 36px; } .sheet h2 { margin: 0 0 14px; font-size: 22px; font-weight: 700; }
  table { border-collapse: collapse; width: 100%; font-size: 13.5px; } td { border: 1px solid #e4e4e8; padding: 9px 12px; }
  tr:first-child td { background: #f6f7fb; }
  .ring { position: absolute; width: 40px; height: 40px; border-radius: 50%; border: 3px solid ${GOLD}; box-shadow: 0 0 0 6px rgba(217,165,58,.25); }
  .cursor { position: absolute; width: 0; height: 0; }
  .frame { position: absolute; inset: 0; border: 4px solid ${GOLD}; pointer-events: none; z-index: 4; box-shadow: inset 0 0 22px rgba(217,165,58,.35); }
  .pill { position: absolute; top: 40px; left: 50%; transform: translateX(-50%); display: flex; align-items: center; gap: 12px; padding: 7px 8px 7px 14px;
    border-radius: 999px; background: rgba(24,24,27,.92); color: #f4f4f5; font-size: 13.5px; box-shadow: 0 8px 26px rgba(0,0,0,.35); z-index: 6; white-space: nowrap; }
  .pill img { width: 18px; height: 18px; } .pill .muted { color: #a1a1aa; } .pill .key { border: 1px solid #52525b; border-radius: 5px; padding: 1px 6px; font-size: 12px; color: #d4d4d8; }
  .pill button { border: 0; border-radius: 999px; padding: 5px 13px; background: #fff; color: #18181b; font: 600 13px Inter, system-ui; }
  .dock { position: absolute; bottom: 8px; left: 50%; transform: translateX(-50%); display: flex; gap: 10px; padding: 8px 12px; border-radius: 20px;
    background: rgba(255,255,255,.18); backdrop-filter: blur(20px); }
  .dock span { width: 46px; height: 46px; border-radius: 11px; }
  .note { position: absolute; color: #fff; font-size: 13px; background: rgba(0,0,0,.55); padding: 5px 9px; border-radius: 6px; z-index: 7; }
`)}<body><div class="wall"></div>
  <div class="menubar"><b>Numbers</b><span>File</span><span>Edit</span><span>Insert</span><span>Table</span><span>Format</span><span>Arrange</span><span>View</span><span>Window</span><span>Help</span>
    <div class="right"><span class="rec" title="macOS: screen recording"></span><span class="tray"><img src="${ICON}"><span class="dot"></span></span><span>Wi‑Fi</span><span>Tue 22 Dec  10:41</span></div></div>
  <div class="menu">
    <div class="label">Using this screen</div>
    <div class="task"><span><b>#1712</b> Quarterly report</span><span class="sub">Clicking “Export” in Numbers · now</span></div>
    <div class="sep"></div>
    <div class="item">Stop all<span class="kbd">Esc</span></div>
    <div class="item">✓ Let agents use this screen</div>
    <div class="item">✓ Route agents’ browsing through this computer</div>
    <div class="sep"></div>
    <div class="item">Open tavya</div><div class="item">For me (2)</div><div class="item">Quit</div>
  </div>
  <div class="win">
    <div class="titlebar"><span class="lights"><span style="background:#ff5f57"></span><span style="background:#febc2e"></span><span style="background:#28c840"></span></span>
      <b style="margin-left:8px">Q4 Sales.numbers</b><span style="margin-left:auto"></span><span class="tool">Table</span><span class="tool">Chart</span><span class="tool">Share</span><span class="tool target" id="export">Export</span></div>
    <div class="sheet"><h2>Sales by region, 2026</h2><table>${cells(6, 6)}</table>
      <div style="margin-top:26px;height:200px;display:flex;align-items:flex-end;gap:26px;padding:0 20px;border-bottom:1px solid #e4e4e8">
        ${[58, 44, 61, 41].map((h, i) => `<div style="flex:1;height:${h * 3}px;background:${['#5b8def', '#62c08a', '#f1a33c', '#b17ae8'][i]};border-radius:6px 6px 0 0"></div>`).join('')}</div></div>
  </div>
  <div class="ring" id="ring"></div>
  <svg class="cursor" id="cur" style="width:22px;height:28px;position:absolute;z-index:6" viewBox="0 0 22 28"><path d="M2 2 L2 22 L7 17 L11 26 L14 25 L10 16 L17 16 Z" fill="#000" stroke="#fff" stroke-width="1.6"/></svg>
  <div class="frame"></div>
  <div class="pill"><img src="${ICON}"><span><b>#1712</b> · Clicking “Export” in Numbers</span><span class="muted">·</span><span class="muted">Esc to stop</span><button>Stop</button></div>
  <div class="dock">${['#4a90e2', '#34c759', '#ff9f0a', '#af52de', '#ff375f', '#64d2ff', '#ffd60a'].map((c) => `<span style="background:${c}"></span>`).join('')}</div>
<script>const b = document.getElementById('export').getBoundingClientRect(); const r = document.getElementById('ring'), c = document.getElementById('cur');
  r.style.left = (b.left + b.width / 2 - 23) + 'px'; r.style.top = (b.top + b.height / 2 - 23) + 'px'; c.style.left = (b.left + b.width / 2 - 2) + 'px'; c.style.top = (b.top + b.height / 2 - 2) + 'px';</script>
</body></html>`;

// ── 2. The ask card ────────────────────────────────────────────────────────
const mail = `<div style="position:relative;width:100%;height:230px;border-radius:10px;overflow:hidden;border:1px solid var(--line);background:#fff;color:#1d1d1f;font-size:12.5px">
  <div style="height:34px;display:flex;align-items:center;gap:10px;padding:0 12px;background:#f4f4f6;border-bottom:1px solid #e2e2e6">
    <span style="display:inline-flex;gap:5px"><i style="width:10px;height:10px;border-radius:50%;background:#ff5f57"></i><i style="width:10px;height:10px;border-radius:50%;background:#febc2e"></i><i style="width:10px;height:10px;border-radius:50%;background:#28c840"></i></span>
    <b>Q4 sales report</b><span id="send" style="margin-left:auto;padding:3px 10px;border-radius:6px;background:#2f6fde;color:#fff;font-weight:600">Send</span></div>
  <div style="padding:8px 14px;border-bottom:1px solid #eee"><span style="color:#888">To:</span> Priya Raman</div>
  <div style="padding:8px 14px;border-bottom:1px solid #eee"><span style="color:#888">Subject:</span> Q4 sales report</div>
  <div style="padding:10px 14px;line-height:1.5">Hi Priya,<br>Attached is the Q4 sales report by region. Total for the year: 203,330.<br>Best, Ada
    <div style="margin-top:8px;display:inline-flex;align-items:center;gap:6px;padding:4px 8px;border:1px solid #e4e4e8;border-radius:6px">📎 Q4 Sales.pdf</div></div>
  <div style="position:absolute;right:4px;top:-1px;width:62px;height:36px;border-radius:50%;border:3px solid ${GOLD};box-shadow:0 0 0 5px rgba(217,165,58,.25)"></div></div>`;
const ask = `${head(`html, body { width: 1280px; height: 800px; overflow: hidden; background: var(--paper); color: var(--ink); }
  .page { display: grid; grid-template-columns: 1fr 440px; height: 100%; }
  .conv { padding: 34px 44px; border-right: 1px solid var(--line); }
  .msg { max-width: 640px; margin-bottom: 18px; padding: 12px 14px; border-radius: 12px; background: var(--surface); border: 1px solid var(--line); line-height: 1.5; }
  .step { font-size: var(--fs-13); color: var(--ink-3); margin: 6px 0 6px 4px; }
  .rail { padding: 22px 20px; overflow: hidden; }
  .sect { font-size: var(--fs-12); font-weight: 650; color: var(--ink-3); margin: 0 0 8px; }
  .shot-cap { font-size: var(--fs-12); color: var(--ink-3); margin: 8px 0 4px; }
  .ask-always-menu { position: absolute; right: 0; top: calc(100% + 4px); display: block; }
  .approval-request-actions { position: relative; }
`)}<body><div class="page">
  <div class="conv">
    <div style="font-size:20px;font-weight:700;margin-bottom:18px">#1712 Quarterly report</div>
    <div class="msg">Make the Q4 sales report in Numbers from the shared sheet, export it as PDF and mail it to Priya.</div>
    <div class="step">Ada’s Mac · Clicked “Export” in Numbers</div>
    <div class="step">Ada’s Mac · Chose “PDF”, saved “Q4 Sales.pdf” to Documents</div>
    <div class="step">Ada’s Mac · Opened Mail (allowed once by Ada)</div>
    <div class="step">Ada’s Mac · Typed the message to Priya Raman</div>
    <div class="step" style="color:var(--ink-2)">Ada’s Mac · Waiting for Ada: Click “Send” in Mail</div>
  </div>
  <div class="rail">
    <div class="sect">Needs you</div>
    <div class="approval-request elicitation browser-ask ask-card">
      <div class="approval-request-main"><div class="approval-request-title">Ada’s Mac</div>
        <div class="elicit-message md">Click <b>Send</b> in <b>Mail</b> <span style="color:var(--ink-3)">· sends a message</span></div>
        <div class="ask-why">“Sending Priya the Q4 report, as you asked.”</div>
        <div class="shot-cap">What the agent sees</div>${mail}</div>
      <div class="approval-request-actions"><button class="btn sm primary">Allow once</button><button class="btn sm">Deny</button>
        <details class="ask-always" open><summary class="btn sm">Always ▾</summary><div class="ask-always-menu" role="menu">
          <button class="ask-always-item">Always allow Mail</button>
          <button class="ask-always-item">Sensitive places: always allow</button>
          <button class="ask-always-item">Switch to Delegated</button></div></details></div>
    </div>
  </div></div></body></html>`;

// ── 3. The tavya app's switch ──────────────────────────────────────────────
const toggle = (on) => `<span style="flex:none;width:40px;height:24px;border-radius:12px;background:${on ? 'var(--primary)' : 'var(--line-strong)'};position:relative;display:inline-block">
  <span style="position:absolute;top:3px;${on ? 'right:3px' : 'left:3px'};width:18px;height:18px;border-radius:9px;background:#fff"></span></span>`;
const app = `${head(`html, body { width: 1280px; height: 800px; overflow: hidden; background: #1f2433; }
  .win { position: absolute; left: 90px; top: 50px; width: 1100px; height: 700px; border-radius: 12px; overflow: hidden; background: var(--paper); color: var(--ink);
    box-shadow: 0 30px 80px rgba(0,0,0,.45); display: grid; grid-template-rows: 40px 1fr; }
  .bar { display: flex; align-items: center; gap: 8px; padding: 0 14px; background: var(--surface-2); border-bottom: 1px solid var(--line); font-size: 13px; color: var(--ink-2); }
  .bar i { width: 12px; height: 12px; border-radius: 50%; display: inline-block; }
  .body { display: grid; grid-template-columns: 220px 1fr; }
  .nav { border-right: 1px solid var(--line); padding: 20px 12px; font-size: 14px; }
  .nav div { padding: 7px 10px; border-radius: 8px; color: var(--ink-2); } .nav .on { background: var(--surface); color: var(--ink); font-weight: 600; border: 1px solid var(--line); }
  .main { padding: 30px 44px; } h1 { font-size: 24px; margin: 0 0 18px; }
  .card { background: var(--surface); border: 1px solid var(--line); border-radius: var(--r); padding: 4px 18px; max-width: 640px; margin-bottom: 18px; }
  .row { display: flex; align-items: center; gap: 12px; padding: 14px 0; border-bottom: 1px solid var(--line); font-size: 14.5px; }
  .row:last-child { border-bottom: 0; } .row .grow { flex: 1; } .ok { color: #15803d; font-weight: 600; font-size: 13.5px; }
  .info { display: inline-grid; place-items: center; width: 16px; height: 16px; border-radius: 50%; border: 1px solid var(--line-strong); color: var(--ink-3); font-size: 10.5px; margin-left: 6px; }
  .tip { position: absolute; left: 468px; top: 254px; width: 300px; padding: 10px 12px; border-radius: 9px; background: var(--ink); color: var(--paper); font-size: 13px; line-height: 1.45;
    box-shadow: 0 10px 26px rgba(0,0,0,.25); }
  .kbd { border: 1px solid var(--line-strong); border-radius: 5px; padding: 1px 7px; font-size: 12.5px; color: var(--ink-2); }
`)}<body><div class="win">
  <div class="bar"><i style="background:#ff5f57"></i><i style="background:#febc2e"></i><i style="background:#28c840"></i><span style="margin-left:10px">tavya · Ada</span></div>
  <div class="body"><div class="nav"><div>Profile</div><div>Autonomy</div><div>Notifications</div><div class="on">This app</div><div>Browser</div><div>Apps and tokens</div></div>
  <div class="main"><h1>This app</h1>
    <div class="card">
      <div class="row"><span class="grow">Let agents use this screen<span class="info" style="border-color:var(--ink-2);color:var(--ink)">i</span></span>${toggle(true)}</div>
      <div class="row"><span class="grow">Screen Recording</span><span class="ok">✓ Allowed</span></div>
      <div class="row"><span class="grow">Accessibility</span><button class="btn sm primary">Allow…</button></div>
      <div class="row"><span class="grow">Stop</span><span class="kbd">Esc</span></div>
    </div>
    <div class="card">
      <div class="row"><span class="grow">Route agents’ browsing through this computer</span>${toggle(true)}</div>
      <div class="row"><span class="grow">Ask shortcut</span><span class="kbd">⌥⌘Space</span></div>
      <div class="row"><span class="grow">Open at login</span>${toggle(false)}</div>
    </div>
  </div></div></div>
  <div class="tip">Your tasks’ agents can see this screen and use the mouse and keyboard, as your Autonomy says. Touching the mouse or keyboard pauses them; Esc stops them.</div>
</body></html>`;

// ── 4. The Needs-you step ──────────────────────────────────────────────────
const step = `${head(`html, body { width: 1280px; height: 800px; overflow: hidden; background: var(--paper); color: var(--ink); }
  .wrap { display: grid; grid-template-columns: 1fr 440px; height: 100%; }
  .conv { padding: 34px 44px; border-right: 1px solid var(--line); }
  .rail { padding: 22px 20px; }
  .sect { font-size: var(--fs-12); font-weight: 650; color: var(--ink-3); margin: 0 0 8px; }
  .item { border: 1px solid var(--line); border-radius: var(--r); background: var(--surface); padding: 13px 14px; margin-bottom: 10px; }
  .item h4 { margin: 0 0 6px; font-size: 14.5px; display: flex; gap: 8px; align-items: flex-start; }
  .box { flex: none; width: 16px; height: 16px; border: 1.5px solid var(--line-strong); border-radius: 4px; margin-top: 1px; }
  .item p { margin: 0 0 10px 24px; font-size: 13.5px; line-height: 1.5; color: var(--ink-2); }
  .acts { margin-left: 24px; display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
  .waits { margin: 8px 0 0 24px; font-size: var(--fs-12); color: var(--ink-3); }
  .msg { max-width: 640px; margin-bottom: 18px; padding: 12px 14px; border-radius: 12px; background: var(--surface); border: 1px solid var(--line); line-height: 1.5; }
  .stepline { font-size: var(--fs-13); color: var(--ink-3); margin: 6px 0 6px 4px; }
`)}<body><div class="wrap">
  <div class="conv"><div style="font-size:20px;font-weight:700;margin-bottom:18px">#1715 Fix the invoice template in Pages</div>
    <div class="msg">The invoice template in Pages on my Mac has the old address. Fix it and save it.</div>
    <div class="stepline">Ada’s Mac · not shared yet: “Let agents use this screen” is off</div>
    <div class="stepline">Asked Ada to turn it on · waiting (resumes by itself)</div></div>
  <div class="rail"><div class="sect">Needs you</div>
    <div class="item"><h4><span class="box"></span>Let agents use your screen, as Ada</h4>
      <p>In the tavya app, switch to <b>Ada</b> (ada@…), then turn on <b>Let agents use this screen</b>.</p>
      <div class="acts"><button class="btn sm primary">Open in the tavya app</button><a class="btn sm" href="#">Get the app</a><button class="btn sm">Not now</button></div>
      <div class="waits">Waiting: #1715, #1712</div></div>
  </div></div></body></html>`;

(async () => {
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
  const pages = { 'mockup-1-mac-in-use': [mac, 1440, 900], 'mockup-2-ask-card': [ask, 1280, 800], 'mockup-3-app-setting': [app, 1280, 800], 'mockup-4-needs-you': [step, 1280, 800] };
  await context.route('http://mock.test/**', (route) => {
    const url = new URL(route.request().url());
    const name = url.pathname.replace(/^\//, '');
    if (pages[name]) return route.fulfill({ body: pages[name][0], contentType: 'text/html' });
    const file = path.join(WEB, url.pathname);
    if (!file.startsWith(WEB) || !fs.existsSync(file)) return route.fulfill({ status: 404, body: '' });
    return route.fulfill({ body: fs.readFileSync(file), contentType: file.endsWith('.css') ? 'text/css' : file.endsWith('.svg') ? 'image/svg+xml' : file.endsWith('.woff2') ? 'font/woff2' : 'application/octet-stream' });
  });
  const page = await context.newPage();
  for (const [name, [, width, height]] of Object.entries(pages)) {
    await page.setViewportSize({ width, height });
    await page.goto(`http://mock.test/${name}`);
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(out, `${name}.png`) });
  }
  await browser.close();
  console.log(`mockups in ${out}`);
})().catch((error) => { console.error(error); process.exit(1); });
