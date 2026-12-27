import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Gateway } from '../src/gateway/server.js';
import { docPages, fillPage, LANDING_TAGLINE, markdownPages, publicSite } from '../src/gateway/public-pages.js';
import { resetModelsDevCatalog } from '../src/agent/models.js';
import { Store } from '../src/store/db.js';
import { TokenAuthority } from '../src/platform/tokens.js';
import { KarmaxBus } from '../src/contrib/bus.js';
import { ContributionRegistry } from '../src/contrib/registry.js';
import { Overlays } from '../src/store/overlays.js';
import { WorldRegistry } from '../src/world/registry.js';
import { findFreePortFrom } from '../src/util/ports.js';

/**
 * The public pages (landing, Docs, Pricing, Policies) are rendered by the
 * console in the browser. Before this, every URL answered with one title, one
 * description and an empty body, unknown pages were 200s, and there was no
 * sitemap: search engines and link previews saw one page. Boots a real
 * Gateway over the real web/ directory with stub deps; no Temporal.
 */
const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../web');

async function boot(hosted: boolean) {
  const store = await Store.create(':memory:');
  const gateway = await Gateway.create({
    store, bus: new KarmaxBus(), tokens: new TokenAuthority(), contributions: new ContributionRegistry(),
    overlays: new Overlays(), client: {} as any, api: {} as any, taskQueue: 'test', staticDir: web,
    agentInfo: { provider: 'mock', reason: 'public pages test' }, worlds: new WorldRegistry(), githubApp: {} as any,
    identity: { session: async () => null, connectOrganizationNames: () => {} } as any, hosted,
  } as any);
  return gateway.listen(await findFreePortFrom(hosted ? 48_700 : 48_750));
}

function raw(base: string, pathname: string) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    http.get(`${base}${pathname}`, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    }).on('error', reject);
  });
}

const meta = (html: string, key: string) =>
  html.match(new RegExp(`<meta (?:name|property)="${key}" content="([^"]*)"`))?.[1];
const title = (html: string) => html.match(/<title>([^<]*)<\/title>/)?.[1];
const canonical = (html: string) => html.match(/<link rel="canonical" href="([^"]*)"/)?.[1];

describe('public pages for search engines and link previews (hosted)', () => {
  let base: string;
  let close: () => Promise<void>;
  const get = (pathname: string) => raw(base, pathname);

  beforeAll(async () => ({ url: base, close } = await boot(true)), 30_000);
  afterAll(async () => close?.());

  it('gives the landing its own title, canonical URL, social card and structured data', async () => {
    const page = await get('/');
    expect(page.status).toBe(200);
    expect(page.headers['x-robots-tag']).toBeUndefined();
    expect(title(page.body)).toBe(`tavya — ${LANDING_TAGLINE}`);
    expect(canonical(page.body)).toBe(`${base}/`);
    expect(meta(page.body, 'og:url')).toBe(`${base}/`);
    expect(meta(page.body, 'og:image')).toBe(`${base}/social-card.png`);
    expect(meta(page.body, 'twitter:card')).toBe('summary_large_image');
    expect(meta(page.body, 'description')!.length).toBeLessThanOrEqual(160);
    const data = JSON.parse(page.body.match(/<script type="application\/ld\+json">([^<]*)<\/script>/)![1]!);
    const app = data['@graph'].find((node: { '@type': string }) => node['@type'] === 'SoftwareApplication');
    expect(app.offers.map((offer: { name: string; price: string }) => `${offer.name} ${offer.price}`)).toEqual(['Free 0.00', 'Individual 9.00', 'Team 19.00']);
    // Readers that run no script get the content and a link to every public page.
    expect(page.body).toMatch(/<div id="app"><div class="prerendered">[\s\S]*<h1>The best agent workspace for all your work\.<\/h1>/);
    expect(page.body).toContain('<a href="/media/tavya-launch.mp4">Watch the launch film (1:33)</a>');
    expect(page.body).toContain('<p><a href="/signup">Start free</a> · <a href="/tavya-demo/showcase">Explore a live project</a></p>');
    expect(page.body).toContain('<p><a href="/signup">Start free</a> · <a href="/tavya-demo/showcase">Explore a live project</a> · <a href="/pricing">See pricing</a> · ');
    expect(page.body).toContain('<p>Open source (AGPL-3.0) · Self-host or managed cloud</p>');
    // What has been built with it, then where other agents stop, in the console's words.
    expect(page.body).toContain('<h2 id="built-with-tavya">Built with tavya.io</h2>');
    expect(page.body).toContain('<li><b><a href="https://indike.org/pramana">Pramāṇa</a></b>: ');
    expect(page.body).toContain('<h2>Where other agents stop</h2>');
    expect(page.body).toContain('<h3>Cross-model teams: Every model in one thread — checking each other’s work.</h3>');
    expect(page.body).toContain('<li>Maintain the project’s Memory, every Monday</li>');
    expect(page.body).toContain('<h2>Safe to hand over</h2>');
    expect(page.body).toContain('<h2>Hand off the whole project.</h2>');
    expect(page.body).toContain('<p><i>-tavya</i> (Sanskrit): that which is to be done.</p>');
    for (const retired of ['How a task goes', 'Build the autonomous company', 'Just do things.', 'no one has a moat']) expect(page.body).not.toContain(retired);
    // Who makes it and where else it lives tell this tavya from the others of that name.
    const organization = data['@graph'].find((node: { '@type': string }) => node['@type'] === 'Organization');
    expect(organization.sameAs).toEqual(expect.arrayContaining(['https://github.com/abhimanyupallavisudhir/karmax', 'https://www.npmjs.com/package/@tavya/cli']));
    // Its founder is a person with a face and profiles of their own: the profiles are theirs, not the product's.
    expect(organization.founder).toEqual({ '@type': 'Person', '@id': `${base}/about#founder`, name: 'Abhimanyu Pallavi Sudhir', url: `${base}/about`,
      image: `${base}/media/founder.jpg`, sameAs: ['https://x.com/abhimanyupasu/', 'https://github.com/abhimanyupallavisudhir', 'https://www.lesswrong.com/users/abhimanyu-pallavi-sudhir'] });
    expect(organization.sameAs).not.toContain('https://x.com/abhimanyupasu/');
    expect(page.body).not.toContain('youtube.com');
    const portrait = await get('/media/founder.jpg');
    expect([portrait.status, portrait.headers['content-type']]).toEqual([200, 'image/jpeg']);
    expect(organization.description).toContain('Run Claude Code, Codex, and open models together.');
    // Inter downloads with the page, so the landing never paints a fallback face first.
    expect(page.body).toContain('<link rel="preload" href="/fonts/inter/InterVariable.woff2" as="font" type="font/woff2" crossorigin />');
    for (const cut of ['/media/tavya-launch.mp4', '/media/tavya-launch-portrait.mp4']) {
      const film = await get(cut);
      expect([film.status, film.headers['content-type'], film.headers['accept-ranges']]).toEqual([200, 'video/mp4', 'bytes']);
    }
    for (const href of ['/docs', '/docs/how-it-works', '/docs/cli', '/pricing', '/legal']) expect(page.body).toContain(`<a href="${href}">`);
    expect((await get('/social-card.png')).headers['content-type']).toBe('image/png');
  });

  it('gives readers without script the landing\'s comparison and its questions, as the console draws them', async () => {
    const page = await get('/');
    const { landing, compare } = publicSite(web);
    expect(page.body).toContain(`<h2>${compare.title}</h2>`);
    expect(page.body).toContain('<th><a href="/compare/claude-code">Claude Code</a></th>');
    // Three tones: yes, partly (a weaker form) and no, each with its label.
    expect(page.body).toContain('<tr><th>Open source</th><td>yes</td><td>no</td><td>no: CLI only</td>');
    expect(page.body).toContain('<tr><th>Choose any model &amp; harness</th><td>yes</td><td>no: Claude only</td><td>no: OpenAI only</td><td>partly: fixed harness</td>');
    expect(page.body).not.toContain('Bring your own cloud account');
    expect(page.body).toContain('<th colspan="7">Real-world agency</th>');
    expect(page.body).toContain('<tr><th>Payment cards with task budgets &amp; approval</th><td>yes</td><td>no</td>');
    expect(page.body).toContain('<a href="/compare">The comparison in full</a>');
    expect(page.body).toContain(`<h2>${landing.answers[0]}</h2>`);
    expect(page.body).toMatch(/<h3>What about files Git ignores\?<\/h3>\n<p[^>]*>They come along\. <code[^>]*>\.env<\/code> values are kept as project secrets/);
    expect(page.body).toContain('<a href="/docs/ignored-files"');
    // This installation offers no managed compute, so it promises no free trial of it.
    expect(page.body).not.toContain('What does it cost to try?');
    expect(page.body).not.toMatch(/\{\{\w+\}\}/);
    // Every row compares every product, and every product compared has its page.
    for (const [label, values] of [...compare.rows, ...compare.more])
      expect(Object.keys(values).sort(), label).toEqual(compare.products.map((product) => product.id).sort());
    for (const product of compare.products) if (product.path) expect((await get(product.path)).status, product.path).toBe(200);
  });

  it('serves the comparisons, About and the changelog as pages of their own', async () => {
    const hub = await get('/compare');
    expect(hub.status).toBe(200);
    expect(title(hub.body)).toBe('tavya compared · tavya');
    expect(canonical(hub.body)).toBe(`${base}/compare`);
    expect(meta(hub.body, 'description')).toMatch(/^How tavya compares with Claude Code on the web, Codex cloud, Devin/);
    // The table is the landing's, with the rows only the full comparison has.
    expect(hub.body).not.toContain('{{comparison}}');
    expect(hub.body).toMatch(/<th[^>]*><a href="\/compare\/devin"[^>]*>Devin<\/a><\/th>/);
    expect(hub.body).toContain('Git hosts');
    expect((await get('/compare/index.md')).body).toContain('| Payment cards with task budgets & approval | ✓ | ✕ | ✕ asks each time | ✕ | ✕ | ✕ |');
    expect((await get('/legal/security')).body).not.toMatch(/this draft/i);
    // Every comparison says where tavya is ahead, and where the other is.
    expect(hub.body).toMatch(/<h2[^>]*>Where tavya is ahead<\/h2>/);
    for (const product of ['claude-code', 'codex', 'devin', 'cursor', 'paperclip', 'warp', 'manus', 'openclaw']) {
      const body = (await get(`/compare/${product}.md`)).body;
      expect(body, product).toContain('\n## Where tavya is ahead\n');
      expect(body, product).toMatch(/\n## Where .+ (is|are) ahead\n[\s\S]+\n## Where tavya is ahead\n/);
      expect(body, product).not.toContain('Where tavya is different');
    }
    const devin = await get('/compare/devin');
    expect([devin.status, title(devin.body), canonical(devin.body)]).toEqual([200, 'tavya vs Devin · tavya', `${base}/compare/devin`]);
    expect(title((await get('/about')).body)).toBe('About tavya · tavya');
    const about = (await get('/about')).body;
    expect(about).toContain(`<code class="md-inline">${base}/mcp</code>`);
    // Who makes it: a face and the founder's own profiles.
    expect(about).toContain(`<img src="${base}/media/founder.jpg" alt="Abhimanyu Pallavi Sudhir"`);
    for (const profile of ['https://x.com/abhimanyupasu/', 'https://github.com/abhimanyupallavisudhir', 'https://www.lesswrong.com/users/abhimanyu-pallavi-sudhir']) {
      expect(about).toContain(`href="${profile}"`);
    }
    expect(about).not.toContain('youtube.com');
    expect(title((await get('/changelog')).body)).toBe('Changelog · tavya');
    const missing = await get('/compare/no-such-product');
    expect([missing.status, missing.headers['x-robots-tag']]).toEqual([404, 'noindex']);
    expect((await get('/compare/')).headers.location).toBe('/compare');
    // Each has its Markdown source, pointing at the page, with this installation's address in place of the placeholder.
    expect((await get('/about.md')).body).toContain(`\`${base}/mcp\``);
    expect((await get('/about.md')).body).not.toMatch(/\{\{\w+\}\}/);
    for (const [source, of] of [['/compare/devin.md', '/compare/devin'], ['/compare/index.md', '/compare'], ['/about.md', '/about'], ['/changelog.md', '/changelog']]) {
      const file = await get(source!);
      expect([file.status, file.headers['content-type'], file.headers.link], source).toEqual([200, 'text/markdown; charset=utf-8', `<${base}${of}>; rel="canonical"`]);
    }
  });

  it('answers every page\'s Markdown at its own address with .md appended, as llms.txt lists it', async () => {
    // Agents fetch "<page>.md" (the llms.txt convention); /docs.md and /compare.md once answered the console.
    const llms = (await get('/llms.txt')).body;
    for (const doc of markdownPages(web)) {
      const file = await get(`${doc.path}.md`);
      expect([file.status, file.headers['content-type'], file.headers.link], doc.path)
        .toEqual([200, 'text/markdown; charset=utf-8', `<${base}${doc.path}>; rel="canonical"`]);
      expect(file.body.startsWith(`# ${doc.title}\n`), doc.path).toBe(true);
      expect(llms, doc.path).toContain(`(Markdown: ${base}${doc.path}.md)`);
    }
    // The landing and Pricing have their Markdown too, listed with the rest.
    for (const [source, of, heading] of [['/index.md', '/', /^# tavya: the best agent workspace/], ['/pricing.md', '/pricing', /^# Pricing\n/]] as const) {
      const file = await get(source);
      expect([file.status, file.headers['content-type'], file.headers.link], source).toEqual([200, 'text/markdown; charset=utf-8', `<${base}${of}>; rel="canonical"`]);
      expect(file.body, source).toMatch(heading);
      expect(file.body, source).not.toMatch(/\{\{\w+\}\}/);
      expect(llms, source).toContain(`(Markdown: ${base}${source})`);
    }
    expect((await get('/index.md')).body).toContain('## Built with tavya.io');
    expect((await get('/index.md')).body).toContain(`](${base}/compare/devin)`);
    expect((await get('/pricing.md')).body).toContain('- Team: $19 a month + $5 per extra person.');
    // Only listed pages: an unknown .md is still not a page.
    expect((await get('/compare/no-such-product.md')).headers['content-type']).not.toBe('text/markdown; charset=utf-8');
  });

  it('lists every page for agents in llms.txt, and offers them all in one file', async () => {
    const llms = (await get('/llms.txt')).body;
    expect(llms).not.toContain('{{pages}}');
    for (const doc of markdownPages(web)) expect(llms).toContain(`- [${doc.title}](${base}${doc.path}): `);
    expect(llms).toContain(`(Markdown: ${base}/docs/cli.md)`);
    expect(llms).toMatch(/^## Guides$/m);
    expect(llms).toContain(`${base}/mcp`);
    expect(llms).toContain('npm install -g @tavya/cli');
    const full = await get('/llms-full.txt');
    expect([full.status, full.headers['content-type']]).toEqual([200, 'text/plain; charset=utf-8']);
    for (const doc of markdownPages(web)) expect(full.body).toContain(`# ${doc.title}\n`);
    expect(full.body).not.toMatch(/\{\{(origin|comparison)\}\}/);
  });

  it('describes each docs page from its Markdown and renders it for readers without script', async () => {
    const page = await get('/docs/how-it-works');
    expect(page.status).toBe(200);
    expect(title(page.body)).toBe('How it works · tavya');
    expect(meta(page.body, 'og:title')).toBe('How it works');
    expect(meta(page.body, 'description')).toMatch(/^The few ideas behind tavya — organizations, projects, tasks/);
    expect(canonical(page.body)).toBe(`${base}/docs/how-it-works`);
    expect(page.body).toContain('Organizations and projects</h2>');
    expect(page.body).not.toContain('application/ld+json');
    expect(title((await get('/docs')).body)).toBe('Getting started · tavya');
    expect(canonical((await get('/docs')).body)).toBe(`${base}/docs`);
  });

  it('describes Pricing by its plans and each policy by its summary', async () => {
    const pricing = await get('/pricing');
    expect(title(pricing.body)).toBe('Pricing · tavya');
    expect(meta(pricing.body, 'description')).toContain('Individual $9/month, Team $19/month');
    expect(pricing.body).toContain('Team: $19 a month + $5 per extra person.');
    const privacy = await get('/legal/privacy');
    expect(privacy.status).toBe(200);
    expect(title(privacy.body)).toMatch(/ · tavya$/);
    expect(canonical(privacy.body)).toBe(`${base}/legal/privacy`);
    expect(title((await get('/legal')).body)).toBe('Policies · tavya');
    // The security policy points at how it is built (the policy's own text is versioned; the link is not part of it).
    expect((await get('/legal/security')).body).toContain('<a href="/docs/security-architecture">Security architecture</a>');
  });

  it('answers a public URL that names nothing with a 404 the console still renders', async () => {
    for (const pathname of ['/docs/no-such-page', '/use-cases/no-such-project', '/legal/no-such-policy', '/legal/%E0%A4%A']) {
      const page = await get(pathname);
      expect(page.status).toBe(404);
      expect(page.headers['x-robots-tag']).toBe('noindex');
      expect(page.body).toMatch(/<script type="module" src="\/app\.js\?v=[0-9a-f]{16}">/);
      expect(canonical(page.body)).toBeUndefined();
    }
  });

  it('sends other spellings of a public page to its canonical URL', async () => {
    for (const [from, to] of [['/docs/', '/docs'], ['/pricing/', '/pricing'], ['/docs/cli/', '/docs/cli'], ['/docs/getting-started', '/docs'], ['/about/', '/about']]) {
      const page = await get(from!);
      expect(page.status, from).toBe(301);
      expect(page.headers.location).toBe(to);
    }
  });

  it('keeps the console out of search results', async () => {
    for (const pathname of ['/personal/my-project/tasks/1', '/login', '/signup', '/settings']) {
      const page = await get(pathname);
      expect(page.status).toBe(200);
      expect(page.headers['x-robots-tag'], pathname).toBe('noindex');
      expect(canonical(page.body)).toBeUndefined();
      expect(title(page.body)).toBe('tavya');
      expect(page.body).toContain('<div id="app"></div>');
    }
  });

  it('lists every public page in the sitemap and points robots.txt at it', async () => {
    const robots = await get('/robots.txt');
    expect(robots.headers['content-type']).toBe('text/plain; charset=utf-8');
    expect(robots.body).toContain(`Sitemap: ${base}/sitemap.xml`);
    expect(robots.body).not.toMatch(/Disallow: \/$/m);
    const sitemap = await get('/sitemap.xml');
    expect(sitemap.headers['content-type']).toBe('application/xml; charset=utf-8');
    const urls = [...sitemap.body.matchAll(/<loc>([^<]*)<\/loc>/g)].map((match) => match[1]!.slice(base.length));
    expect(urls.slice(0, 2)).toEqual(['/', '/docs']);
    for (const doc of docPages(web)) if (doc.slug !== 'getting-started') expect(urls).toContain(`/docs/${doc.slug}`);
    expect(urls).toEqual(expect.arrayContaining(['/pricing', '/legal', '/legal/privacy', '/legal/terms', '/compare', '/compare/devin', '/about', '/changelog']));
    // A page says when it last changed, where that is known: a Markdown page from the site's list, a policy from its version.
    expect(sitemap.body).toMatch(new RegExp(`<loc>${base}/docs/cli</loc><lastmod>\\d{4}-\\d{2}-\\d{2}</lastmod>`));
    expect(sitemap.body).toMatch(new RegExp(`<loc>${base}/legal/privacy</loc><lastmod>\\d{4}-\\d{2}-\\d{2}</lastmod>`));
    // The landing and Pricing are composed, not files: each is dated by the day its words last changed.
    for (const composed of ['/', '/pricing'])
      expect(sitemap.body, composed).toMatch(new RegExp(`<loc>${base}${composed}</loc><lastmod>\\d{4}-\\d{2}-\\d{2}</lastmod>`));
    expect(urls).toEqual(expect.arrayContaining(['/docs/security-architecture', '/use-cases', '/use-cases/pramana', '/use-cases/oversight-arena', '/use-cases/launch-film']));
    // Every listed page is a real one.
    for (const url of urls) expect((await get(url)).status, url).toBe(200);
  });

  it('points a docs page’s Markdown source at the page', async () => {
    const source = await get('/docs/cli.md');
    expect(source.status).toBe(200);
    expect(source.headers['content-type']).toBe('text/markdown; charset=utf-8');
    expect(source.headers.link).toBe(`<${base}/docs/cli>; rel="canonical"`);
    expect((await get('/docs/getting-started.md')).headers.link).toBe(`<${base}/docs>; rel="canonical"`);
    expect((await get('/llms.txt')).headers['content-type']).toBe('text/plain; charset=utf-8');
  });

  it('titles pages as the console does once booted', () => {
    const app = fs.readFileSync(path.join(web, 'app.js'), 'utf8');
    expect(app).toContain(`document.title = \`\${siteName()} — ${LANDING_TAGLINE}\`;`);
    // The console's sidebar and the server read the same pages from web/site.js, each
    // under its file's own heading; no page of Markdown is left unlisted.
    expect(app).toContain("const sitePages = () => globalThis.KarmaxSite?.pages || [];");
    const site = publicSite(web);
    for (const entry of site.pages) {
      const source = fs.readFileSync(path.join(web, entry.file), 'utf8');
      expect(source.match(/^# (.+)$/m)?.[1], entry.file).toBe(entry.title);
      expect(entry.updated, entry.file).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      // The first paragraph is the search description: it says what the page covers.
      expect(source.replace(/^# .+$/m, '').trim().split(/\n\s*\n/)[0]!.length, entry.file).toBeGreaterThan(60);
    }
    const listed = site.pages.map((entry) => entry.file).sort();
    const files = ['docs', 'compare', 'use-cases'].flatMap((dir) => fs.readdirSync(path.join(web, dir)).filter((name) => name.endsWith('.md')).map((name) => `${dir}/${name}`));
    expect(listed).toEqual([...files, 'about.md', 'changelog.md', 'download.md'].sort());
    expect(new Set(site.pages.map((entry) => entry.path)).size).toBe(site.pages.length);
  });
});

describe('public pages on a self-hosted installation', () => {
  let base: string;
  let close: () => Promise<void>;
  beforeAll(async () => ({ url: base, close } = await boot(false)), 30_000);
  afterAll(async () => close?.());

  it('asks search engines to leave a private console alone', async () => {
    expect((await raw(base, '/robots.txt')).body).toBe('User-agent: *\nDisallow: /\n');
    expect((await raw(base, '/sitemap.xml')).status).toBe(404);
    const landing = await raw(base, '/');
    expect(landing.headers['x-robots-tag']).toBe('noindex');
    // Link previews still work for a link someone shares.
    expect(canonical(landing.body)).toBe(`${base}/`);
  });
});

describe('pages that name the included model', () => {
  it('fill {{includedModel}} with its name as a page is served, and a plain phrase where none is offered', () => {
    expect(fillPage('Tasks start on {{includedModel}} at {{origin}}.', { origin: 'https://tavya.io', includedModel: 'DeepSeek V4.1 Flash' }))
      .toBe('Tasks start on DeepSeek V4.1 Flash at https://tavya.io.');
    const none = fillPage('Tasks start on {{includedModel}}.', { origin: '', siteName: 'Acme AI' });
    expect(none).toBe('Tasks start on an AI model Acme AI runs for you.');
    expect(none).not.toMatch(/undefined|included model/);
  });

  it('serve the docs naming the model the operator set, in every form a reader gets them', async () => {
    const catalog = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ openrouter: { models: { 'deepseek/deepseek-v4.1-flash-1017': { id: 'deepseek/deepseek-v4.1-flash-1017', name: 'DeepSeek V4.1 Flash 1017', tool_call: true } } } })); });
    await new Promise<void>((resolve) => catalog.listen(0, '127.0.0.1', () => resolve()));
    process.env.KARMAX_MODELS_DEV_URL = `http://127.0.0.1:${(catalog.address() as any).port}/api.json`;
    resetModelsDevCatalog();
    const store = await Store.create(':memory:', { hosted: true });
    await store.kvSet('included-model:config', JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017', effort: 'max', enabled: true }));
    const gateway = await Gateway.create({
      store, bus: new KarmaxBus(), tokens: new TokenAuthority(), contributions: new ContributionRegistry(),
      overlays: new Overlays(), client: {} as any, api: {} as any, taskQueue: 'test', staticDir: web,
      agentInfo: { provider: 'mock', reason: 'public pages test' }, worlds: new WorldRegistry(), githubApp: {} as any,
      identity: { session: async () => null, connectOrganizationNames: () => {} } as any, hosted: true,
    } as any);
    const { url, close } = await gateway.listen(await findFreePortFrom(48_800));
    try {
      for (const pathname of ['/docs.md', '/docs/getting-started.md', '/docs', '/llms-full.txt']) {
        const { body } = await raw(url, pathname);
        expect(body, pathname).toContain('tasks start on DeepSeek V4.1 Flash 1017, paid from your compute');
        expect(body, pathname).not.toMatch(/\{\{includedModel\}\}|included model/);
      }
      // Not offered (switched off): the docs say so plainly, never a stale name.
      await store.kvSet('included-model:config', JSON.stringify({ model: 'deepseek/deepseek-v4.1-flash-1017', enabled: false }));
      expect((await raw(url, '/docs.md')).body).toContain('tasks start on an AI model tavya runs for you, paid from your compute');
    } finally {
      await close(); await store.close();
      delete process.env.KARMAX_MODELS_DEV_URL; resetModelsDevCatalog();
      await new Promise((resolve) => catalog.close(resolve));
    }
  });
});
