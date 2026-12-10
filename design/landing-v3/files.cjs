// The landing's "Like Google Drive, with agents" picture (web/media/landing/files-light|dark):
// a project's Files at its top level, from the launch film's demo tavya
// (design/launch-video/workspace/build.sh), 2× in the light and the dark look. Run through
// record.sh, which restores the clone and starts it:
//   DIRECTOR=../landing-v3/files.cjs bash design/launch-video/record.sh /tmp/landing-shots
// then `bash design/landing-v3/encode.sh /tmp/landing-shots` writes the .webp files.
// EXPLORE=1 saves whole pages of the candidates instead (to pick the crop).
const { chromium } = require('playwright');
const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const APP = 'http://127.0.0.1:48950';
const OUT = process.argv[2] || '/tmp/landing-shots';
const PAGE = process.env.FILES_PAGE || '/personal/thesis/files';
const K = path.resolve(__dirname, '../..');

/** The thesis project as its owner keeps it: two repositories (so-arena, and the paper's LaTeX), and
 *  beside them data pushed by the CLI as a person would (`tavya add --data`): datasets, docs, photos.
 *  (A project with one repository keeps data inside it; with two, each is a folder of the top level.) */
async function addData() {
  const root = '/tmp/demo/laptop/thesis', so = `${root}/so-arena`;
  const token = JSON.parse(fs.readFileSync('/tmp/demo/cli-token.json', 'utf8')).token;
  const project = JSON.parse(fs.readFileSync('/tmp/demo/projects.json', 'utf8')).thesis;
  const api = async (p, body) => {
    const r = await fetch(APP + p, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', origin: APP }, body: JSON.stringify(body) });
    if (!r.ok) throw new Error(`${p}: ${r.status} ${await r.text()}`);
    return r.json();
  };
  // so-arena as the person has it (build.sh keeps it local for the film's task worlds), and the paper:
  // a tavya-hosted repository, one commit.
  await api(`/api/projects/${project}/repositories`, { repositoryId: fs.readFileSync('/tmp/demo/so-arena-repo.txt', 'utf8').trim() });
  const repo = await api('/api/organizations/org_personal/repositories/create', { provider: 'tavya', name: 'paper', defaultBranch: 'master' });
  await api(`/api/projects/${project}/repositories`, { repositoryId: repo.id });
  const src = fs.mkdtempSync('/tmp/paper-');
  fs.mkdirSync(`${src}/sections`); fs.mkdirSync(`${src}/figures`);
  fs.writeFileSync(`${src}/main.tex`, '\\documentclass{article}\n\\begin{document}\n\\input{sections/intro}\n\\end{document}\n');
  fs.writeFileSync(`${src}/sections/intro.tex`, '\\section{Introduction}\n');
  fs.writeFileSync(`${src}/references.bib`, '');
  const sh = (cmd, args, cwd, env) => execFileSync(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: 'inherit' });
  sh('git', ['init', '-q', '-b', 'master'], src); sh('git', ['add', '-A'], src);
  sh('git', ['-c', 'user.name=Abhimanyu', '-c', 'user.email=abhimanyu@tavya.io', 'commit', '-qm', 'paper'], src);
  sh('git', ['push', '-q', '-f', `http://x:${token}@127.0.0.1:48950/git/${repo.id}/paper.git`, 'HEAD:master'], src);
  // The workspace takes the new layout, then the data goes beside the repositories.
  const env = { KARMAX_GATEWAY_URL: APP, KARMAX_TOKEN: token, TAVYA_NO_UPDATE_CHECK: '1' };
  sh('node', [`${K}/bin/tavya.js`, 'pull'], root, env);
  for (const d of ['datasets', 'docs', 'Photos']) fs.mkdirSync(`${root}/${d}`, { recursive: true });
  fs.copyFileSync(`${so}/data/questions.jsonl`, `${root}/datasets/questions.jsonl`);
  fs.copyFileSync(`${so}/data/runs.sqlite`, `${root}/datasets/runs.sqlite`);
  fs.copyFileSync('/tmp/demo/src/so-arena.pdf', `${root}/docs/so-arena.pdf`);
  for (const f of fs.readdirSync('/tmp/demo/photos-original').slice(0, 6)) fs.copyFileSync(`/tmp/demo/photos-original/${f}`, `${root}/Photos/${f}`);
  for (const d of ['datasets', 'docs', 'Photos']) sh('node', [`${K}/bin/tavya.js`, 'add', '--data', d], root, env);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const browser = await chromium.launch();
  let failed;
  try {
    if (!process.env.EXPLORE) await addData();
    for (const look of ['light', 'dark']) {
      const ctx = await browser.newContext({ storageState: '/tmp/demo/state.json', viewport: { width: Number(process.env.FILES_WIDTH || 1000), height: 800 }, deviceScaleFactor: 2, colorScheme: look });
      await ctx.route('**/api/meta', async (route) => { const r = await route.fetch(); route.fulfill({ response: r, json: { ...(await r.json()), hosted: true, hostLocal: false } }); });
      await ctx.addInitScript((theme) => {
        try { Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'MacIntel' }); } catch {}
        try { localStorage.setItem('karmax-theme', theme); } catch {}
        document.addEventListener('DOMContentLoaded', () => {
          const s = document.createElement('style');
          s.textContent = '*{caret-color:transparent!important} ::-webkit-scrollbar{width:0!important;height:0!important}';
          document.head.appendChild(s);
        });
      }, look);
      const page = await ctx.newPage();
      page.on('pageerror', (e) => console.error('pageerror', e.message));
      if (process.env.EXPLORE) {
        for (const [i, url] of ['/personal/Drive/files', '/personal/thesis/files', '/personal/files', '/personal/admin_docs/files'].entries()) {
          await page.goto(APP + url); await sleep(2500);
          await page.screenshot({ path: path.join(OUT, `explore-${i}-${look}.png`) });
        }
        await ctx.close(); continue;
      }
      await page.goto(APP + PAGE); await page.locator('#main').waitFor(); await sleep(2500);
      // The toolbar (where you are, new, upload) and every row of the top level.
      const bar = await page.locator('#main .files-bar, #main .files-toolbar').first().boundingBox().catch(() => null);
      const list = await page.locator('#main .files-list, #main .file-list, #main [role="grid"], #main table').first().boundingBox();
      if (!list) throw new Error('no file list');
      const top = bar ? Math.min(bar.y, list.y) : list.y, pad = 16;
      const clip = { x: list.x - pad, y: top - pad, width: list.width + 2 * pad, height: list.y + list.height - top + 2 * pad };
      await page.screenshot({ path: path.join(OUT, `files-${look}.png`), clip });
      console.log('shot', `files-${look}`, Math.round(clip.width), '×', Math.round(clip.height));
      await ctx.close();
    }
  } catch (e) { failed = e; console.error('files shot failed:', e); }
  await browser.close();
  process.exit(failed ? 1 : 0);
})();
