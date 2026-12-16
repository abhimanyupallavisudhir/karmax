// The console's settings controls follow the server's flags, fail-closed (wiki features/permission-engine
// § Shown = works): a card's Raise limit / Revoke, a template's Edit / Delete (and New), a model login's or
// API key's rename / delete, and the Tools picker's add / Manage / remove of native MCP servers show only
// when the server said `true` — never by the page, never by `!== false`.
// Run: node web/console-control-flags.test.cjs
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');

function extractFn(name) {
  const start = src.search(new RegExp(`(?:async )?function ${name}\\(`));
  if (start < 0) throw new Error(`${name} not found`);
  let parens = 0, open = -1;
  for (let i = src.indexOf('(', start); i < src.length; i++) {
    if (src[i] === '(') parens++;
    else if (src[i] === ')') parens--;
    else if (src[i] === '{' && parens === 0) { open = i; break; }
  }
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`unterminated ${name}`);
}

global.esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
global.mcpScope = (projectId, organizationId) => projectId ? `?projectId=${projectId}` : `?organizationId=${organizationId}`;
for (const name of ['cardActionsHtml', 'templateActionsHtml', 'mcpOwnerQuery', 'mcpManageable', 'mayRequest']) eval(`global.${name} = ${extractFn(name)}`);

// Anything but `true` is "no": absent, false, and truthy look-alikes alike.
const NOT_TRUE = [undefined, null, false, 'true', 1, {}];

// ── cards ──
const card = { id: 'card_1', provider: 'vault-card', currency: 'usd', status: 'active' };
const both = cardActionsHtml({ ...card, mayRaiseLimit: true, mayRevoke: true });
assert.match(both, /data-fund="card_1"/);
assert.match(both, /data-revoke="card_1"/);
for (const flag of NOT_TRUE) {
  assert.doesNotMatch(cardActionsHtml({ ...card, mayRaiseLimit: flag, mayRevoke: true }), /data-fund/, `Raise limit with ${JSON.stringify(flag)}`);
  assert.doesNotMatch(cardActionsHtml({ ...card, mayRaiseLimit: true, mayRevoke: flag }), /data-revoke/, `Revoke with ${JSON.stringify(flag)}`);
}
// The old flag no longer shows anything; a canceled card has no actions; only a saved card mirrors a bank limit.
assert.strictEqual(cardActionsHtml({ ...card, canManage: true }), '');
assert.strictEqual(cardActionsHtml({ ...card, status: 'canceled', mayRaiseLimit: true, mayRevoke: true }), '');
assert.doesNotMatch(cardActionsHtml({ ...card, provider: 'stripe', mayRaiseLimit: true, mayRevoke: true }), /data-fund/);

// ── templates ──
const orgLink = '/acme#settings-defaults';
const own = { id: 'tpl_1', name: 'Bug fix', projectId: 'proj_1' };
assert.match(templateActionsHtml({ ...own, canManage: true }, 'project', orgLink), /data-edit-template[\s\S]*data-delete-template/);
assert.match(templateActionsHtml({ id: 'tpl_2', name: 'Org', canManage: true }, 'global', orgLink), /data-edit-template/);
for (const flag of NOT_TRUE) {
  assert.strictEqual(templateActionsHtml({ ...own, canManage: flag }, 'project', orgLink), '', `template with ${JSON.stringify(flag)}`);
  assert.strictEqual(templateActionsHtml({ id: 'tpl_2', name: 'Org', canManage: flag }, 'global', orgLink), '');
}
// A project's settings send its organization's templates to the organization's settings, whoever reads them.
assert.match(templateActionsHtml({ id: 'tpl_2', name: 'Org', canManage: true }, 'project', orgLink), /tpl-where/);
assert.doesNotMatch(templateActionsHtml({ id: 'tpl_2', name: 'Org', canManage: true }, 'project', orgLink), /data-edit-template/);

// ── MCP servers ──
assert.strictEqual(mcpManageable({ id: 'mcp_1', canManage: true }), true);
for (const flag of NOT_TRUE) assert.strictEqual(mcpManageable({ id: 'mcp_1', canManage: flag }), false);
assert.strictEqual(mcpManageable(undefined), false);
// An organization's server is managed (and removed) in the organization's settings, even from a project's list.
assert.strictEqual(mcpOwnerQuery({ id: 'mcp_1', organizationId: 'org_1' }, '?projectId=proj_1'), '?organizationId=org_1');
assert.strictEqual(mcpOwnerQuery({ id: 'mcp_1', organizationId: 'org_1', projectId: 'proj_1' }, '?projectId=proj_1'), '?projectId=proj_1');

// ── adding: the gate's own answer, through GET /api/authorization/me ──
(async () => {
  const asked = [];
  const answer = (value) => { global.api = async (target) => { asked.push(target); if (value instanceof Error) throw value; return value; }; };
  answer({ check: { allowed: true } });
  assert.strictEqual(await mayRequest('POST', '/api/mcp?projectId=proj_1'), true);
  assert.strictEqual(asked.pop(), `/api/authorization/me?method=POST&path=${encodeURIComponent('/api/mcp?projectId=proj_1')}`);
  for (const value of [{ check: { allowed: false } }, { check: { allowed: 'true' } }, { check: {} }, {}, null, new Error('offline')]) {
    answer(value);
    assert.strictEqual(await mayRequest('POST', '/api/templates'), false, `answer ${JSON.stringify(value)}`);
  }

  // ── wiring: no control reads these flags fail-open, or decides by the page ──
  const editor = extractFn('renderCredentialEditor');
  const cards = src.slice(src.indexOf('const renderCards = async'), src.indexOf('await renderCards();'));
  const hydrate = extractFn('hydrateTemplatesCard');
  const picker = extractFn('wireMcpPicker');
  for (const [where, code] of Object.entries({ editor, cards, hydrate, picker, accountDetailHtml: extractFn('accountDetailHtml') }))
    for (const flag of ['canManage', 'mayRaiseLimit', 'mayRevoke'])
      assert.doesNotMatch(code, new RegExp(`\\b${flag} (?:!==?|===?) (?:false|undefined)|!\\w+\\.${flag}\\b`), `${where} reads ${flag} fail-open`);
  assert.match(editor, /c\?\.canManage === true/, 'logins and keys follow the server');
  assert.doesNotMatch(editor, /const canManage = scope === 'global';/, 'not by the page alone');
  assert.doesNotMatch(cards, /c\.canManage/, 'cards use cardActionsHtml');
  assert.match(cards, /cardActionsHtml\(c\)/);
  assert.match(hydrate, /templateActionsHtml\(template, scope, orgLink\)/);
  assert.match(hydrate, /data-new-template hidden/, 'New template starts hidden');
  assert.match(hydrate, /mayRequest\('POST'/, 'and shows where saving one works');
  assert.match(extractFn('mcpPickerHtml'), /class="mcp-custom" hidden/, 'Add custom MCP starts hidden');
  assert.match(picker, /mayRequest\('POST', `\/api\/mcp\$\{query\}`\)/);
  assert.match(picker, /mayAdd = results\[2\]\.status === 'fulfilled' && results\[2\]\.value === true/);
  assert.match(picker, /const installable = mayAdd \? servers : \[\]/, 'no Install rows without it');
  assert.match(picker, /mcpOwnerQuery\(c, query\)/, 'Disconnect goes to the server\'s own settings');
  // The older settings flags too (vault items, password managers, a project's connections and its answer
  // policy): every read is `=== true` / `!== true`, never `=== false` / `!== false` (the server always sends them).
  const older = { vaultManage: src.slice(src.indexOf('let vaultItems = [];'), src.indexOf('let vaultItems = [];') + 20000),
    managerRowsHtml: extractFn('managerRowsHtml'), elicitationPolicyControl: extractFn('elicitationPolicyControl'),
    connections: src.slice(src.indexOf('return connections.map(c => {'), src.indexOf('return connections.map(c => {') + 600) };
  for (const [where, code] of Object.entries(older))
    for (const flag of ['canManage', 'canReveal'])
      assert.doesNotMatch(code, new RegExp(`\\b${flag} (?:!==?|===?) (?:false|undefined)`), `${where} reads ${flag} fail-open`);
  console.log('console-control-flags: ok');
})().catch((error) => { console.error(error); process.exit(1); });
