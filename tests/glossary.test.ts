// The glossary (wiki glossary, reviews/concept-consolidation): one plain sentence per
// tavya idea in web/site.js, said the same way by the console's ⓘ tips, the task
// form's field help (which the API serves), /docs/glossary, `tavya glossary` and
// the agents' API catalog.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { docPages, markdownSource, publicSite } from '../src/gateway/public-pages.js';
import { MANIFESTS } from '../src/contrib/manifests.js';
import { PLATFORM_API_CATALOG } from '../src/platform/catalog.js';
import { findInGlossary, glossary as glossaryCommand, parseGlossary } from '../src/cli/commands/glossary.js';
import type { Output } from '../src/cli/util.js';

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../web');
const app = fs.readFileSync(path.join(web, 'app.js'), 'utf8');
const { glossary } = publicSite(web);
const tip = (id: string) => glossary.find((entry) => entry.id === id)!.tip;
/** Plain enough to need no tip of its own. */
const WITHOUT_TIP = new Set(['task']);

describe('the glossary', () => {
  it('says each idea once, in a sentence or two short enough for a tooltip', () => {
    expect(glossary.length).toBeGreaterThan(40);
    expect(new Set(glossary.map((entry) => entry.id)).size).toBe(glossary.length);
    expect(new Set(glossary.map((entry) => entry.term.toLowerCase())).size).toBe(glossary.length);
    for (const entry of glossary) {
      expect(entry.tip.length, entry.id).toBeLessThanOrEqual(160);
      expect(entry.tip, entry.id).toMatch(/^[A-Z0-9].*\.$/);
      expect(entry.tip, entry.id).not.toMatch(/\n|  /);
    }
  });

  it('is the ⓘ beside every idea in the console, and nothing else is', () => {
    const ids = new Set(glossary.map((entry) => entry.id));
    const used = new Set([...app.matchAll(/concept(?:Tip|Text)\('([a-z-]+)'/g)].map((match) => match[1]!));
    for (const match of app.matchAll(/concept: '([a-z-]+)'/g)) used.add(match[1]!);
    for (const match of app.matchAll(/TAB_CONCEPTS = \{([^}]*)\}/g)) for (const id of match[1]!.matchAll(/: '([a-z-]+)'/g)) used.add(id[1]!);
    for (const id of used) expect(ids, `conceptTip('${id}') names no glossary entry`).toContain(id);
    // The Responder and Review route say theirs through the task form's field help (below);
    // Ask tavya through Settings → Ask's own ⓘ (askTargetTip), which the glossary's entry points to.
    for (const id of ids) if (!WITHOUT_TIP.has(id) && !['responder', 'review', 'ask'].includes(id)) expect(used, `no ⓘ says what “${id}” is`).toContain(id);
    expect(tip('ask')).toMatch(/\(Settings → Ask\)\.$/);
    expect(app).toMatch(/<span class="setting-label">Ask \$\{policyTip\(askTargetTip\(\)\)\}<\/span>/);
    // The tip is the console's own control (hover, tap on a phone): installInfoDotTips toasts it.
    expect(app).toMatch(/function conceptTip\(id, more = ''\) \{ const text = conceptText\(id, more\); return text \? policyTip\(text\) : ''; \}/);
  });

  it('is what the task form says of the Responder and the Review route, which the API serves too', () => {
    const fields = MANIFESTS.flatMap((manifest) => manifest.params ?? []);
    const responder = fields.filter((field) => field.name === 'responder');
    const review = fields.filter((field) => field.name === 'confirm');
    expect(responder.length).toBeGreaterThan(0);
    expect(review.length).toBeGreaterThan(0);
    for (const field of responder) expect(field.help!.startsWith(tip('responder'))).toBe(true);
    for (const field of review) expect(field.help!.startsWith(tip('review'))).toBe(true);
  });

  it('is a docs page, which the agents’ API catalog points at', () => {
    expect(docPages(web).map((doc) => doc.slug)).toContain('glossary');
    const page = markdownSource(web, '/docs/glossary.md', { origin: 'https://tavya.example' })!;
    expect(page.page).toBe('/docs/glossary');
    expect(page.body).not.toContain('{{glossary}}');
    for (const entry of glossary) expect(page.body).toContain(`- **${entry.term}**: ${entry.tip}`);
    expect(PLATFORM_API_CATALOG.glossary).toContain('GET /docs/glossary.md');
  });

  it('reads back whole from the page, as `tavya glossary` reads it', () => {
    const body = markdownSource(web, '/docs/glossary.md', { origin: 'https://tavya.example' })!.body;
    const parsed = parseGlossary(body);
    expect(parsed.map((entry) => entry.tip)).toEqual(glossary.map((entry) => entry.tip));
    expect(parsed.map((entry) => entry.also ?? '')).toEqual(glossary.map((entry) => entry.also ?? ''));
    expect(findInGlossary(parsed, 'avatar').map((entry) => entry.term)).toEqual(['Authorizer']);
    // Another name finds the idea: the API's "series" is the console's repeatable task.
    expect(findInGlossary(parsed, 'series').map((entry) => entry.term)).toEqual(['Repeatable task']);
    expect(findInGlossary(parsed, 'nothing like this')).toEqual([]);
  });
});

describe('tavya glossary', () => {
  const output = () => {
    const printed: Array<{ value: unknown; text?: string }> = [];
    const out = { json: false, quiet: false, info() {}, warn() {}, result: (value: unknown, text?: string) => printed.push({ value, text }) } as unknown as Output;
    return { out, printed };
  };

  it('prints what a word means from the server it talks to, without signing in', async () => {
    const server = http.createServer((req, res) => {
      const page = req.url === '/docs/glossary.md' && !req.headers.authorization ? markdownSource(web, req.url, { origin: 'http://x' }) : undefined;
      res.writeHead(page ? 200 : 404, { 'content-type': 'text/markdown' }).end(page?.body ?? '');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
      const { out, printed } = output();
      expect(await glossaryCommand(url, ['responder'], out)).toBe(0);
      expect(printed[0]!.text).toBe(`Responder  ${tip('responder')}`);
      const all = output();
      await glossaryCommand(url, [], all.out);
      expect((all.printed[0]!.value as unknown[]).length).toBe(glossary.length);
      await expect(glossaryCommand(url, ['zebra'], output().out)).rejects.toThrow(/No word in the glossary matches/);
    } finally { server.close(); }
  });

  it('says so when the server is older than the glossary', async () => {
    const notFound = (async () => new Response('', { status: 404 })) as typeof fetch;
    await expect(glossaryCommand('https://old.example', [], output().out, notFound)).rejects.toThrow(/has no glossary \(404\)/);
  });
});
