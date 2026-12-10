// The vault the film shows: dummy logins and keys with their Blind use / Agent sees policies.
const { chromium } = require('playwright');
const APP = 'http://127.0.0.1:48950';
const VAULT = [
  { type: 'login', label: 'flights/united', domains: ['united.com'], username: 'MileagePlus', policy: { use: 'ask', reveal: 'ask' }, secrets: { password: 'demo-not-a-password' } },
  { type: 'login', label: 'amazon.com', domains: ['amazon.com'], username: 'abhimanyu', policy: { use: 'auto', reveal: 'ask' }, secrets: { password: 'demo-not-a-password' } },
  { type: 'login', label: 'github.com', domains: ['github.com'], username: 'abhimanyu', policy: { use: 'auto', reveal: 'never' }, secrets: { password: 'demo-not-a-password' } },
  { type: 'api-key', label: 'hetzner.com', domains: ['hetzner.com'], envVar: 'HCLOUD_TOKEN', policy: { use: 'auto', reveal: 'ask' }, secrets: { secret: 'demo-not-a-key' } },
  { type: 'api-key', label: 'cloudflare.com', domains: ['cloudflare.com'], envVar: 'CLOUDFLARE_API_TOKEN', policy: { use: 'auto', reveal: 'ask' }, secrets: { secret: 'demo-not-a-key' } },
  { type: 'ssh-key', label: 'deploy@acme.dev', policy: { use: 'auto', reveal: 'never' }, secrets: { privateKey: 'demo-not-a-key' } },
];
(async () => {
  const b = await chromium.launch({ args: ['--no-sandbox'] });
  const c = await b.newContext({ storageState: '/tmp/demo/state.json' });
  for (const item of VAULT) { const r = await c.request.post(APP + '/api/vault/items', { data: item, headers: { origin: APP } }); console.log(item.label, r.status()); }
  await b.close();
})();
