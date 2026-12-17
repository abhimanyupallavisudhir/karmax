// One Apps catalog (wiki reviews/concept-consolidation CC-5): an app is one row,
// through its vendor's own MCP server when the registry has one, else Composio;
// how it connects is only its tooltip.
// Run: node web/apps-catalog.test.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const src = fs.readFileSync(path.join(__dirname, 'app.js'), 'utf8');
function extractFn(name) {
  const start = src.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm'));
  if (start < 0) throw new Error(`${name} not found`);
  let depth = 0;
  for (let i = src.indexOf('{', src.indexOf(')', start)); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`unterminated ${name}`);
}
eval(extractFn('officialServer'));
eval(extractFn('appTransport'));

// The vendor's domain is proof; a GitHub handle is not.
assert.equal(officialServer('com.notion/mcp', 'notion'), true);
assert.equal(officialServer('com.stripe.api/mcp', 'stripe'), true);
assert.equal(officialServer('io.github.someone/notion', 'notion'), false);
assert.equal(officialServer('io.github.notion/mcp', 'notion'), false);
assert.equal(officialServer('com.example/notion-tools', 'notion'), false);
assert.equal(officialServer('com.notion/mcp', ''), false);

// The transport is said in the tooltip, never on the row.
assert.equal(appTransport({ app: { slug: 'gmail', name: 'Gmail' } }), 'Connects through Composio');
assert.equal(appTransport({ connector: { toolkit: 'gmail' } }), 'Connects through Composio');
assert.equal(appTransport({ server: { name: 'com.notion/mcp' }, official: true }), 'Connects through its official MCP server (com.notion/mcp)');
assert.equal(appTransport({ server: { name: 'io.github.x/y' }, other: true }), 'Connects through the MCP server io.github.x/y');

// The picker's rows carry no transport words of their own.
const picker = extractFn('wireMcpPicker');
assert.ok(!picker.includes('<small>Composio</small>') && !picker.includes('<small>MCP</small>'), 'no Composio/MCP chips on rows');
assert.ok(!picker.includes('Official MCP Registry'), 'no registry group named after the transport');
assert.ok(picker.includes("'Another account'"), 'a connected app offers another account');
console.log('Apps catalog checks passed');
