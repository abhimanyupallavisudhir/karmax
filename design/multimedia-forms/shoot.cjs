// Screens of multimedia agent forms (wiki features/message-forms § Media),
// drawn by the console from real ```form JSON: image options, voice options,
// a photo + voice answer, a draft to approve, mixed fields with a chart block
// and a spot to mark, file previews as options; on a desktop (1280×800) and a
// phone (390 px), in the conversation, the Status tab and For you. The console
// is loaded from web/ with a scripted /api (tests/helpers/fake-console.cjs);
// the media are made here and served as their saved copies.
//
//   node design/multimedia-forms/shoot.cjs [out-dir] [prefix]
// Run the same script from a checkout of master (prefix "old-") for what an
// older console draws.
const fs = require('node:fs');
const path = require('node:path');
const { fakeConsole, launch, taskView } = require('../../tests/helpers/fake-console.cjs');

const out = path.resolve(process.argv[2] || path.join(__dirname, 'shots'));
const prefix = process.argv[3] || '';
fs.mkdirSync(out, { recursive: true });
const MIN = 60_000, now = Date.now();
const fence = (spec) => '```form\n' + JSON.stringify(spec, null, 2) + '\n```';

// ── the media ──
const logo = (body, bg = '#fbfaf7') => `<html><body style="margin:0;width:640px;height:480px;display:grid;place-items:center;background:${bg};font-family:Inter,system-ui,sans-serif">${body}</body></html>`;
const CARD = (inner, bg) => `<html><body style="margin:0;width:720px;height:900px;font-family:Inter,system-ui,sans-serif"><div style="position:relative;width:720px;height:900px;overflow:hidden;background:${bg}">${inner}</div></body></html>`;
const digits = (color) => `<div style="position:absolute;left:44px;top:120px;font:800 150px/1 'JetBrains Mono',ui-monospace,monospace;letter-spacing:-6px;color:${color}">5.00<span style="font:500 40px Inter,system-ui;letter-spacing:0;margin-left:14px">km</span></div>`;
const brand = (color) => `<div style="position:absolute;left:44px;top:40px;font:800 40px Inter,system-ui;letter-spacing:-1px;color:${color}">⫽ Stride</div><div style="position:absolute;right:40px;top:40px;padding:10px 20px;border-radius:999px;background:rgba(255,255,255,.75);font:600 24px Inter,system-ui;color:#2a2018">Morning run</div>`;
const SPLITS = [['5:24', 0.72], ['5:12', 0.78], ['5:05', 0.82], ['4:55', 0.88], ['4:44', 0.96]];
const PICTURES = {
  'splits.png': [720, 900, CARD(`${brand('#1d1c1a')}${digits('#1d1c1a')}<div style="position:absolute;left:30px;right:30px;bottom:30px;padding:30px 34px;border-radius:26px;background:rgba(255,255,255,.88)"><div style="display:flex;justify-content:space-between;font:600 30px Inter;margin-bottom:22px"><span>Splits</span><span style="font-weight:400;font-size:24px;color:#6b6b75">min / km</span></div>${SPLITS.map(([t, w], i) => `<div style="display:flex;align-items:center;gap:18px;margin:16px 0;font:500 28px Inter"><span style="width:20px">${i + 1}</span><span style="flex:1"><span style="display:block;height:20px;width:${w * 100}%;border-radius:4px;background:repeating-linear-gradient(90deg,#e4572e 0 4px,transparent 4px 7px)"></span></span><span>${t}</span></div>`).join('')}</div>`,
    'radial-gradient(circle at 70% 45%, #ffd27a 0, #ffb48a 25%, #fde3d3 55%, #f3ecff 100%)')],
  'sunrise.png': [720, 900, CARD(`<div style="position:absolute;inset:0;background:radial-gradient(circle at 78% 30%, #fff3c4 0, #ffc15a 12%, #e07b28 35%, #7a3a12 70%, #3a1a08 100%)"></div>
    <div style="position:absolute;left:120px;top:0;width:60px;height:640px;background:linear-gradient(#2a1206,#4a2410);border-radius:30px;transform:rotate(4deg);opacity:.85"></div>
    <div style="position:absolute;left:-60px;top:-40px;width:420px;height:300px;border-radius:50%;background:radial-gradient(#3a1a08 30%,transparent 70%);opacity:.8"></div>
    <div style="position:absolute;left:330px;top:470px;width:46px;height:120px;border-radius:24px 24px 10px 10px;background:#2a1206;transform:rotate(8deg)"></div><div style="position:absolute;left:338px;top:438px;width:34px;height:34px;border-radius:50%;background:#2a1206"></div>
    <div style="position:absolute;left:0;right:0;bottom:0;height:300px;background:linear-gradient(transparent,#2a1206)"></div>${brand('#fff6e8')}${digits('#fff6e8')}
    <div style="position:absolute;left:30px;right:30px;bottom:30px;display:flex;padding:30px 34px;border-radius:26px;background:rgba(40,20,8,.45);border:1px solid rgba(255,255,255,.35);color:#fff6e8"><div style="flex:1;border-right:1px solid rgba(255,255,255,.35)"><div style="font:500 24px Inter">Time</div><div style="font:600 56px Inter">25:20</div></div><div style="flex:1;padding-left:34px"><div style="font:500 24px Inter">Avg pace</div><div style="font:600 56px Inter">5:04 <span style="font-size:28px">/km</span></div></div></div>`, '#3a1a08')],
  'logo-a.png': [640, 480, logo(`<div style="display:flex;align-items:center;gap:22px"><svg width="96" height="96" viewBox="0 0 96 96"><circle cx="48" cy="48" r="40" fill="none" stroke="#1d1c1a" stroke-width="10"/><circle cx="48" cy="48" r="12" fill="#e4572e"/></svg><span style="font-size:64px;font-weight:700;letter-spacing:-2px;color:#1d1c1a">tavya</span></div>`)],
  'logo-b.png': [640, 480, logo(`<div style="display:grid;place-items:center;gap:14px"><svg width="150" height="150" viewBox="0 0 100 100"><path d="M50 6 94 50 50 94 6 50Z" fill="#5454d4"/><path d="M50 30 70 50 50 70 30 50Z" fill="#fff"/></svg><span style="font-size:34px;font-weight:600;letter-spacing:8px;color:#2b2a6e">TAVYA</span></div>`, '#f1f1fb')],
  'logo-c.png': [640, 480, logo(`<div style="display:flex;align-items:baseline;gap:4px"><span style="font:italic 700 92px Georgia,serif;color:#f6f2ea">t</span><span style="font-size:58px;font-weight:300;color:#f6f2ea;letter-spacing:1px">avya</span><span style="width:16px;height:16px;border-radius:50%;background:#7bd389;display:inline-block;margin-left:6px"></span></div>`, '#1f3b33')],
  'signups.png': [960, 420, chart()],
  'checkout.png': [1200, 760, checkout()],
  'box.jpg': [800, 600, `<html><body style="margin:0;width:800px;height:600px;background:linear-gradient(160deg,#8a6a45,#5b4430);display:grid;place-items:center;font-family:system-ui"><div style="width:440px;height:300px;background:#c9a36b;border-radius:6px;box-shadow:0 30px 60px rgba(0,0,0,.35);position:relative;transform:rotate(-6deg)"><div style="position:absolute;left:0;right:0;top:46%;height:34px;background:#d9c39a"></div><div style="position:absolute;right:30px;top:28px;width:120px;height:80px;background:#fff;transform:rotate(180deg);font:12px monospace;padding:8px;box-sizing:border-box">FRAGILE<br>THIS SIDE UP ↑</div><div style="position:absolute;left:60px;bottom:40px;width:90px;height:60px;border-radius:40% 60% 50% 50%;background:#7a5a33;opacity:.8"></div></div></body></html>`],
};
function chart() {
  const days = [42, 38, 51, 47, 55, 61, 58, 66, 72, 69, 81, 77, 88, 94];
  const max = 100, w = 960, h = 420, left = 56, bottom = 46, top = 54, gap = 2;
  const bw = (w - left - 24) / days.length;
  const y = (v) => h - bottom - (v / max) * (h - bottom - top);
  const bars = days.map((v, i) => `<path d="M${left + i * bw + gap} ${h - bottom} V${y(v) + 4} q0 -4 4 -4 h${bw - 2 * gap - 8} q4 0 4 4 V${h - bottom}Z" fill="${i >= 7 ? '#5454d4' : '#b9b9ec'}"/>`).join('');
  const grid = [0, 25, 50, 75, 100].map((v) => `<line x1="${left}" x2="${w - 24}" y1="${y(v)}" y2="${y(v)}" stroke="#e4e4e8"/><text x="${left - 10}" y="${y(v) + 4}" text-anchor="end" font-size="13" fill="#6b6b75">${v}</text>`).join('');
  const labels = days.map((_, i) => i % 2 ? '' : `<text x="${left + i * bw + bw / 2}" y="${h - bottom + 20}" text-anchor="middle" font-size="13" fill="#6b6b75">Dec ${i + 7}</text>`).join('');
  return `<html><body style="margin:0"><svg width="${w}" height="${h}" font-family="Inter,system-ui,sans-serif" style="background:#fff">${grid}${bars}${labels}
    <text x="${left}" y="26" font-size="16" font-weight="600" fill="#1d1c1a">Sign-ups per day</text><text x="${left + 7 * bw + 4}" y="${y(94) - 14}" font-size="13" fill="#5454d4" font-weight="600">new pricing →</text></svg></body></html>`;
}
function checkout() {
  return `<html><body style="margin:0;width:1200px;height:760px;background:#f6f6f8;font-family:Inter,system-ui,sans-serif;color:#1d1c1a">
    <div style="height:64px;background:#fff;border-bottom:1px solid #e4e4e8;display:flex;align-items:center;padding:0 40px;font-weight:700;font-size:20px">tavya <span style="margin-left:auto;font-weight:400;font-size:15px;color:#6b6b75">Checkout</span></div>
    <div style="display:grid;grid-template-columns:1.3fr 1fr;gap:32px;padding:40px">
      <div style="background:#fff;border-radius:14px;padding:28px;border:1px solid #e4e4e8"><div style="font-size:22px;font-weight:700;margin-bottom:20px">Payment</div>
        ${['Card number', 'Expiry', 'Name on card'].map((l) => `<div style="margin-bottom:16px"><div style="font-size:13px;color:#6b6b75;margin-bottom:6px">${l}</div><div style="height:44px;border:1px solid #d1d1d7;border-radius:10px"></div></div>`).join('')}
        <div style="height:48px;border-radius:10px;background:#1d1c1a;color:#fff;display:grid;place-items:center;font-weight:600;margin-top:24px">Pay $24.00</div></div>
      <div style="background:#fff;border-radius:14px;padding:28px;border:1px solid #e4e4e8"><div style="font-size:18px;font-weight:700;margin-bottom:16px">Team plan</div>
        <div style="display:flex;justify-content:space-between;margin:10px 0"><span>3 seats × $8</span><span>$24.00</span></div>
        <div style="display:flex;justify-content:space-between;margin:10px 0;color:#b5322a"><span>Tax</span><span>$4.32</span></div>
        <div style="display:flex;justify-content:space-between;margin:18px 0 0;padding-top:14px;border-top:1px solid #e4e4e8;font-weight:700"><span>Total</span><span>$24.00</span></div></div></div></body></html>`;
}
// Three short "voices": tones with a vowel-like wobble, as WAV.
function voice(freq, seconds = 3.2) {
  const rate = 16000, n = Math.round(rate * seconds), data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const t = i / rate, env = Math.min(1, t * 8) * Math.min(1, (seconds - t) * 6) * (0.55 + 0.45 * Math.sin(2 * Math.PI * 3.1 * t) ** 2);
    const s = Math.sin(2 * Math.PI * freq * t) * 0.5 + Math.sin(2 * Math.PI * freq * 2 * t) * 0.25 + Math.sin(2 * Math.PI * freq * 3.02 * t) * 0.1;
    data.writeInt16LE(Math.round(s * env * 9000), i * 2);
  }
  const head = Buffer.alloc(44);
  head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVEfmt ', 8); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
  head.writeUInt32LE(rate, 24); head.writeUInt32LE(rate * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write('data', 36); head.writeUInt32LE(data.length, 40);
  return Buffer.concat([head, data]);
}
const TEXTS = {
  'pricing-a.html': ['text/html', `<html><body style="margin:0;font-family:Inter,system-ui,sans-serif;background:#fff;color:#1d1c1a;padding:48px"><div style="font-size:44px;font-weight:800;letter-spacing:-1px">Agents that finish the job.</div><p style="font-size:20px;color:#55555f;max-width:620px">Hand tavya a goal; it plans, builds, tests and asks you only what it must.</p><div style="display:flex;gap:16px;margin-top:28px">${['Free', 'Team $8', 'Business $24'].map((p, i) => `<div style="flex:1;border:1px solid #e4e4e8;border-radius:14px;padding:22px;${i === 1 ? 'outline:3px solid #5454d4' : ''}"><div style="font-weight:700;font-size:22px">${p}</div><div style="color:#6b6b75;margin-top:8px">per seat / month</div></div>`).join('')}</div></body></html>`],
  'pricing-b.html': ['text/html', `<html><body style="margin:0;font-family:Georgia,serif;background:#13231e;color:#f3efe6;padding:48px"><div style="font-size:50px;font-style:italic">One price. Every agent.</div><p style="font-size:20px;opacity:.8;max-width:600px;font-family:system-ui">$12 a seat. Unlimited tasks, your own keys, no surprises.</p><div style="margin-top:34px;display:inline-block;padding:16px 28px;border-radius:999px;background:#7bd389;color:#13231e;font:600 20px system-ui">Start free</div></body></html>`],
  'pricing-c.md': ['text/markdown', '# Pricing\n\n**Pay for what agents do.** Each task bills its compute by the minute; models at cost.\n\n| Plan | Seat | Compute |\n|---|---|---|\n| Free | $0 | 10 h |\n| Team | $8 | 100 h |\n| Business | $24 | 1000 h |\n\nCancel any time.'],
};

// ── the asks: real form JSON as agents write it ──
const asks = {
  runners: { num: 1707, title: '5K share cards', urgency: 'high', text: `I'd use the sunrise. You can read the finish time at a glance.\n\n${fence({
    label: 'Which card should runners share after a 5K?', options: [{ label: 'Splits', media: 'cards/splits.png' }, { label: 'Sunrise', media: 'cards/sunrise.png', recommended: true }] })}`,
    media: { 'cards/splits.png': 'splits.png', 'cards/sunrise.png': 'sunrise.png' } },
  logos: { num: 1701, title: 'Logo for the landing page', text: `Three marks from your brief: a lens, a diamond, a serif monogram.\n\n${fence({
    label: 'Which logo?', options: [{ label: 'Lens', media: 'brand/logo-a.png' }, { label: 'Diamond', media: 'brand/logo-b.png', recommended: true }, { label: 'Monogram', media: 'brand/logo-c.png' }] })}`,
    media: { 'brand/logo-a.png': 'logo-a.png', 'brand/logo-b.png': 'logo-b.png', 'brand/logo-c.png': 'logo-c.png' } },
  voices: { num: 1702, title: 'Onboarding voice-over', text: `The same line in three voices: "Welcome to tavya — tell me what you want done."\n\n${fence({
    label: 'Which voice?', options: [{ label: 'Ash — calm', media: 'audio/ash.wav' }, { label: 'Rio — bright (Recommended)', media: 'audio/rio.wav' }, { label: 'Noor — warm', media: 'audio/noor.wav' }] })}`,
    media: { 'audio/ash.wav': 'ash.wav', 'audio/rio.wav': 'rio.wav', 'audio/noor.wav': 'noor.wav' } },
  photo: { num: 1703, title: 'Damaged shipment claim', text: `The courier needs proof for the claim on order #4417.\n\n${fence({
    title: 'Damaged parcel', fields: [{ name: 'photo', label: 'Photo of the box', type: 'photo' }, { name: 'note', label: 'What happened?', type: 'voice', optional: true }], submit: 'Send to the claim' })}` },
  draft: { num: 1704, title: 'Reply to Leo about the double charge', text: `Leo was charged twice this month. I refunded the duplicate; here is my reply.\n\n${fence({
    fields: [{ name: 'reply', label: 'Reply to Leo', type: 'draft', default: 'Hi Leo,\n\nYou were right — your card was charged **twice** on 3 December. I have refunded the duplicate **$24.00**; it reaches your card in 3–5 working days.\n\nSorry for the trouble. If anything else looks off, reply here and I will look at it the same day.\n\nAbhimanyu\ntavya' }], submit: 'Send edited' })}` },
  mixed: { num: 1705, title: 'Pricing experiment: keep or roll back', text: `Two weeks into the new pricing.\n\n${fence({
    title: 'Keep the new pricing?', fields: [
      'Sign-ups rose **38%** since 14 Dec; refunds are flat.\n\n![Daily sign-ups, 7–20 Dec](reports/signups.png)',
      { name: 'decision', label: 'Pricing', options: [{ label: 'Keep it', recommended: true }, { label: 'Roll back' }, { label: 'Run two more weeks' }] },
      { name: 'seats', label: 'Team seat price ($)', type: 'number', default: 8, min: 0 },
      { name: 'tax', label: 'The checkout shows tax wrongly — click where', type: 'spot', media: 'shots/checkout.png', optional: true },
      { name: 'note', label: 'Anything else?', type: 'paragraph', optional: true },
    ] })}`, media: { 'reports/signups.png': 'signups.png', 'shots/checkout.png': 'checkout.png' } },
  pages: { num: 1706, title: 'Pricing page copy', text: `Three drafts of the pricing page, as they render.\n\n${fence({
    label: 'Which page?', options: [{ label: 'Plans', media: 'site/pricing-a.html', recommended: true }, { label: 'One price', media: 'site/pricing-b.html' }, { label: 'Pay per use', media: 'docs/pricing-c.md' }] })}`,
    media: { 'site/pricing-a.html': 'pricing-a.html', 'site/pricing-b.html': 'pricing-b.html', 'docs/pricing-c.md': 'pricing-c.md' } },
};

(async () => {
  const browser = await launch();
  const files = {};
  {
    const p = await browser.newPage();
    for (const [name, [w, h, html]] of Object.entries(PICTURES)) {
      await p.setViewportSize({ width: w, height: h });
      await p.setContent(html);
      files[name] = { body: await p.screenshot({ type: name.endsWith('.jpg') ? 'jpeg' : 'png' }), type: name.endsWith('.jpg') ? 'image/jpeg' : 'image/png' };
    }
    await p.close();
  }
  files['ash.wav'] = { body: voice(150), type: 'audio/wav' }; files['rio.wav'] = { body: voice(240, 2.6), type: 'audio/wav' }; files['noor.wav'] = { body: voice(195, 3.6), type: 'audio/wav' };
  for (const [name, [type, text]] of Object.entries(TEXTS)) files[name] = { body: Buffer.from(text), type };

  const project = { id: 'p', organizationId: 'o', name: 'tavya', config: {} };
  const ids = Object.keys(asks);
  const tasks = ids.map((key, i) => ({ id: `t${i + 1}`, key, projectId: 'p', num: asks[key].num, title: asks[key].title, workflow: 'software-dev', params: { prompt: 'x' }, tags: [],
    createdAt: now - (i + 1) * MIN, lastView: { stage: 'do', status: 'waiting', waitingFor: { kind: 'human', detail: asks[key].text } } }));
  const attachmentsOf = (key) => Object.entries(asks[key].media || {}).map(([target, file]) => ({ kind: 'open', label: target.split('/').pop(), target, artifact: `review-${file}`, form: true }));
  const messageOf = (key) => ({ id: `ask-${key}`, role: 'agent', text: asks[key].text, ts: now - 4 * MIN, asks: true, attachments: attachmentsOf(key) });
  const cardOf = (key) => {
    const source = /```form\n([\s\S]*?)\n```/.exec(asks[key].text)[1];
    const title = JSON.parse(source).title || JSON.parse(source).label || asks[key].title;
    return { now: { text: 'Waiting on your answer', at: now - 4 * MIN, state: 'do/waiting/human' }, reviewsForYou: [], unseen: 1, items: [
      { id: `form:ask-${key}:0`, kind: 'question', section: 'you', owner: 'you', title, createdBy: 'system:asks', createdByLabel: 'Agent', messageId: `ask-${key}`, mayDecide: true, open: true, wait: true,
        form: source, body: asks[key].text.replace(/```form[\s\S]*```/, '').trim(), attachments: attachmentsOf(key), done: false, unseen: true, createdAt: now - 4 * MIN, updatedAt: now - 4 * MIN, changedAt: now - 4 * MIN }] };
  };
  const followUp = { name: 'followUp', kind: 'signal', label: 'Send follow-up', enabled: true, args: [{ name: 'text' }] };
  const view = (t) => taskView(t, { num: t.num, branch: `tavya/${t.id}`, targetBranch: 'master', editableParams: [], agents: {}, worldAvailable: true,
    stage: 'do', status: 'waiting', waitingFor: { kind: 'human', detail: asks[t.key].text, audience: ['@creator'], ...(asks[t.key].urgency ? { urgency: asks[t.key].urgency } : {}) }, actions: [followUp], todos: cardOf(t.key),
    messages: [{ id: 'm0', role: 'user', text: `${asks[t.key].title}.`, ts: now - 60 * MIN }, messageOf(t.key)] });
  const forMe = Object.fromEntries(tasks.map((t) => [t.id, ['escalated']]));
  const search = (q) => {
    const mine = /(^|\s)for:me\b/.test(q);
    return { tasks, total: tasks.length, offset: 0, limit: 200, tags: [], projects: [{ id: 'p', name: 'tavya', slug: 'tavya', organizationId: 'o' }],
      ...(mine ? { reasons: forMe } : {}), mine: forMe };
  };
  const api = (p, req, url) => {
    const t = tasks.find((task) => p.startsWith(`/api/tasks/${task.id}`));
    if (t && p === `/api/tasks/${t.id}`) return view(t);
    if (t && (p === `/api/tasks/${t.id}/status` || p === `/api/tasks/${t.id}/todos`)) return cardOf(t.key);
    if (t && /\/status\/[^/]+\/attachment$/.test(p)) {
      const body = req.postDataJSON() || {};
      const list = attachmentsOf(t.key);
      const a = body.target ? list.find((x) => x.target === body.target) : list[Number(body.index)];
      const file = asks[t.key].media[a.target];
      return { kind: 'open', url: `http://console.test/media/${file}`, external: false, name: file, mediaType: files[file].type, artifact: a.artifact };
    }
    if (p === '/api/organizations/o/search' || p === '/api/search' && url.searchParams.get('countBy') !== 'project') return search(url.searchParams.get('q') || '');
    if (p === '/api/search') return { total: tasks.length, counts: { p: tasks.length }, organizations: { o: tasks.length } };
    if (p === '/api/inbox') return [];
    if (p.endsWith('/events')) return { events: [], turns: [] };
    if (p.endsWith('/widgets') || p.endsWith('/resources')) return [];
    if (p.endsWith('/merge-eligibility')) return {};
  };

  for (const [size, viewport] of [['desktop', { width: 1280, height: 800 }], ['phone', { width: 390, height: 844 }]]) {
    const context = await browser.newContext({ serviceWorkers: 'block', viewport, deviceScaleFactor: 2, ...(size === 'phone' ? { isMobile: true, hasTouch: true } : {}) });
    await fakeConsole(context, { project, tasks, schema: [{ name: 'software-dev', params: [{ name: 'prompt', type: 'text', label: 'Prompt', scopes: ['task'], bind: 'prompt' }], stages: [{ key: 'do', label: 'Working' }] }], api });
    await context.route('http://console.test/media/**', (route) => {
      const file = files[path.basename(new URL(route.request().url()).pathname)];
      return file ? route.fulfill({ body: file.body, contentType: file.type }) : route.fulfill({ status: 404 });
    });
    const page = await context.newPage();
    page.on('pageerror', (error) => console.error('page:', error.message));
    const go = async (url) => { try { await page.goto(url); } catch { await page.waitForTimeout(300); await page.goto(url); } };
    const task = (key, tab = '') => go(`http://console.test/org/tavya/tasks/${asks[key].num}${tab}`);
    const snap = async (name, wait, { scroll = '#ck-thread form.ask-form, #ck-thread .ask-form-problem', full = false } = {}) => {
      if (wait) await page.locator(wait).first().waitFor({ timeout: 6000 }).catch(() => console.error(`${prefix}${size}-${name}: no ${wait}`));
      await page.waitForTimeout(1200);
      if (scroll) await page.locator(scroll).last().scrollIntoViewIfNeeded().catch(() => {});
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(out, `${prefix}${size}-${name}.png`), fullPage: full });
    };
    const thread = '#ck-thread .msg.agent .msg-text';

    await task('runners'); await snap('0-decision-voice', thread, { scroll: '#ck-thread .ask-talk' });
    // Holding to talk: the bar says what letting go does; the words so far are the caption.
    await page.evaluate(() => {
      const talk = document.querySelector('#ck-thread .ask-talk');
      if (!talk) return;
      talk.dataset.state = 'recording';
      talk.querySelector('.ask-talk-time').textContent = '0:01';
      talk.querySelectorAll('.ask-talk-wave i').forEach((bar, i) => { bar.style.height = `${4 + Math.round(16 * Math.abs(Math.sin(i * 1.3) * Math.cos(i * 0.4)))}px`; });
      talk.querySelector('.ask-talk-caption').textContent = 'Use the sunrise photo';
    });
    await snap('0b-decision-holding-to-talk', null, { scroll: '#ck-thread .ask-talk' });
    await task('logos'); await snap('1-image-options', thread);
    if (size === 'desktop' && !prefix) {
      const view1 = page.locator('#ck-thread [data-media-open]').nth(1);
      if (await view1.count()) { await view1.click(); await page.waitForTimeout(900); await page.screenshot({ path: path.join(out, `${prefix}${size}-1b-enlarged.png`) }); await page.keyboard.press('Escape'); }
    }
    await task('logos', '/status');
    await page.locator('#todo-ov-list .todo-ov-item').first().waitFor({ timeout: 6000 }).catch(() => {});
    await page.locator('#todo-ov-list .todo-ov-item .todo-ov-title, #todo-ov-list .todo-ov-item').first().click().catch(() => {});
    await snap('1c-image-options-status-tab', '#status-tab form.ask-form', { scroll: '#status-tab form.ask-form' });
    await task('voices'); await snap('2-voice-options', thread);
    await task('photo'); await snap('3-photo-voice-answer', thread);
    // Filled in: a photo chosen and a note recorded (the states the widgets draw).
    await page.evaluate((photo) => {
      const form = document.querySelector('#ck-thread form.ask-form.live');
      if (!form) return;
      const files = form.querySelector('.ask-files');
      if (files) files.innerHTML = `<span class="ask-file-chip"><img src="${photo}" alt=""><span><b>IMG_4417.jpg</b><small>2.1 MB</small></span><button type="button" class="ask-file-x" aria-label="Remove">✕</button></span>`;
      const voice = form.querySelector('.ask-voice');
      if (voice) {
        voice.dataset.state = 'recorded';
        voice.querySelector('.ask-voice-time').textContent = '0:42';
        voice.querySelectorAll('.ask-voice-meter i').forEach((bar, i) => { bar.style.height = `${4 + Math.round(18 * Math.abs(Math.sin(i * 1.7) * Math.cos(i * 0.6)))}px`; });
        voice.querySelector('.ask-transcript').value = 'The box arrived crushed on the left corner and wet underneath; the label was upside down, so it was carried the wrong way up.';
      }
    }, 'http://console.test/media/box.jpg');
    await snap('3b-photo-voice-filled');
    await page.evaluate(() => {
      const voice = document.querySelector('#ck-thread .ask-voice');
      if (!voice) return;
      voice.dataset.state = 'recording';
      voice.querySelector('.ask-voice-time').textContent = '0:07';
      voice.querySelectorAll('.ask-voice-meter i').forEach((bar, i) => { bar.style.height = i > 16 ? '4px' : `${4 + Math.round(18 * Math.abs(Math.sin(i * 2.3)))}px`; });
    });
    await snap('3c-recording');
    await task('draft'); await snap('4-draft-to-approve', thread);
    const edit = page.locator('#ck-thread form.ask-form.live [data-draft="edit"]').first();
    if (await edit.count()) {
      await edit.click();
      await page.locator('#ck-thread .ask-draft-text').first().evaluate((el) => { el.value = el.value.replace('Sorry for the trouble.', 'Sorry for the trouble — and thank you for flagging it so quickly.'); el.dispatchEvent(new Event('input', { bubbles: true })); });
      await snap('4b-draft-editing');
    }
    await task('mixed'); await snap('5-mixed-with-chart', thread, { scroll: null });
    await page.evaluate(() => {
      const spot = document.querySelector('#ck-thread .ask-spot');
      if (spot) spot.insertAdjacentHTML('beforeend', '<button type="button" class="ask-pin" style="left:84%;top:43%" aria-label="Remove mark 1">1</button>');
      const scroller = document.querySelector('#ck-thread');
      document.querySelector('#ck-thread .ask-spot')?.scrollIntoView({ block: 'center' });
      void scroller;
    });
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(out, `${prefix}${size}-5b-mixed-spot-marked.png`) });
    await task('pages'); await snap('6-file-previews-as-options', thread);
    await go('http://console.test/org?q=for%3Ame'); await snap('7-for-you', '.task-row', { scroll: null });
    await context.close();
  }
  await browser.close();
  console.log(`screens in ${out}`);
})().catch((error) => { console.error(error); process.exit(1); });
