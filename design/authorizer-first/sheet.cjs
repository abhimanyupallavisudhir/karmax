// One overview image per width from the screens shoot.cjs wrote: rows are the
// states, columns the places. Run after shoot.cjs:
//   node design/authorizer-first/sheet.cjs [dir=design/authorizer-first]
const fs = require('node:fs');
const path = require('node:path');
const { launch } = require('../../tests/helpers/fake-console.cjs');

const dir = path.resolve(process.argv[2] || __dirname);
const STATES = [['deciding', 'Authorizer deciding (held: nobody notified)'], ['open', '“Decide yourself” opened'],
  ['decided', 'Authorizer decided'], ['escalated', 'Authorizer escalated → the normal ask, notified'],
  ['timeout', '5 minutes passed → the normal ask, notified']];
const PLACES = { desktop: [['task', 'Task page: conversation card + rail’s Status card'], ['for-you', 'For you']],
  phone: [['task', 'Task page: conversation'], ['status', 'Task page: Status tab (the rail on a phone)'], ['for-you', 'For you']] };
const ABSENT = { 'for-you': { open: 'Same as “deciding”: not listed', decided: 'Same as “deciding”: nothing waits on you' } };

(async () => {
  const browser = await launch();
  try {
    for (const [size, places] of Object.entries(PLACES)) {
      const width = size === 'desktop' ? 560 : 260;
      const cell = (state, place) => {
        const file = path.join(dir, `${size}-${state}-${place}.png`);
        if (fs.existsSync(file)) return `<td><img src="data:image/png;base64,${fs.readFileSync(file).toString('base64')}" width="${width}"></td>`;
        return `<td class="absent">${ABSENT[place]?.[state] || '—'}</td>`;
      };
      const html = `<!doctype html><meta charset="utf-8"><style>
        body { font: 14px/1.35 system-ui, sans-serif; margin: 16px; color: #1d1d1f; background: #fff; }
        table { border-collapse: separate; border-spacing: 12px; } th { text-align: left; font-weight: 600; vertical-align: bottom; }
        th.row { width: 130px; vertical-align: top; padding-top: 6px; } img { border: 1px solid #ddd; border-radius: 6px; display: block; }
        td { vertical-align: top; } td.absent { color: #888; width: ${width}px; padding-top: 6px; } h1 { font-size: 18px; margin: 0 12px; }</style>
        <h1>Authorizer first — ${size === 'desktop' ? '1280 px' : '390 px'}</h1>
        <table><tr><th></th>${places.map(([, label]) => `<th>${label}</th>`).join('')}</tr>
        ${STATES.map(([state, label]) => `<tr><th class="row">${label}</th>${places.map(([place]) => cell(state, place)).join('')}</tr>`).join('')}</table>`;
      const page = await browser.newPage({ viewport: { width: 400, height: 400 }, deviceScaleFactor: 1 });
      await page.setContent(html);
      await page.waitForLoadState('load');
      await page.screenshot({ path: path.join(dir, `sheet-${size}.png`), fullPage: true });
      await page.close();
    }
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exitCode = 1; });
