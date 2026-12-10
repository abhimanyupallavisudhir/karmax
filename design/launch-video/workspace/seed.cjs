// Seeds the demo tavya for the workspace cut: its projects, a test card, a CLI token
// (build.sh adds repositories, data and the vault). Run against a fresh demo server after setup.cjs.
const { chromium } = require('playwright');
const fs = require('node:fs');
const APP = 'http://127.0.0.1:48950';
const PROJECTS = ['tavya', 'thesis', 'personal-website', 'Drive', 'admin_docs', 'acme-app'];
(async () => {
  const browser = await chromium.launch({ args: ['--no-sandbox'] });
  const context = await browser.newContext({ storageState: '/tmp/demo/state.json' });
  const req = async (method, path, body) => {
    const r = await context.request.fetch(`${APP}${path}`, { method, data: body, headers: { origin: APP } });
    if (!r.ok()) throw new Error(`${method} ${path}: ${r.status()} ${await r.text()}`);
    return r.json().catch(() => ({}));
  };
  const out = {};
  for (const name of PROJECTS) { const project = await req('POST', '/api/projects', { name, repos: [], config: {} }); out[name] = project.id; console.log(name, project.id); }
  const old = (await req('GET', '/api/projects')).find((p) => p.name === 'My project');
  if (old) await req('DELETE', `/api/projects/${old.id}`, { confirmName: 'My project' });
  await req('POST', '/api/cards', { label: 'abhimanyu', provider: 'vault-card', cap: 100000, currency: 'usd', details: { number: '4242424242424242', cvc: '123', expMonth: 12, expYear: 2029 } });
  fs.writeFileSync('/tmp/demo/cli-token.json', JSON.stringify(await req('POST', '/api/user/tokens', { name: 'laptop', expiresInDays: 30 })));
  fs.writeFileSync('/tmp/demo/projects.json', JSON.stringify(out, null, 1));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
