import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { BRAND } from '../domain/brand.js';
import type { publicLaunchInfo, policyDocument } from '../launch/legal.js';

/**
 * What search engines, link previews and agents that do not run JavaScript
 * see of the public pages (landing, Docs, Pricing, Policies). The console
 * renders those pages client-side, so without this every URL answered with
 * the same title, the same description and an empty body.
 *
 * Each public page gets its own title, description, canonical URL and social
 * tags in the HTML shell, plus a plain rendering of its content inside #app
 * that the console replaces as it boots (and that CSS hides from browsers
 * running script, so nobody sees it flash). Every other path is the console:
 * not for indexing.
 */

type LaunchInfo = ReturnType<typeof publicLaunchInfo>;
type Policy = NonNullable<ReturnType<typeof policyDocument>>;

export interface PublicPageContext {
  staticDir: string;
  siteName: string;
  /** This installation's public origin, e.g. https://tavya.io. */
  origin: string;
  launch: LaunchInfo;
  /** The providers the installation runs computers on for its customers (none: it offers no managed compute). */
  managedCompute: string[];
  /** The included model's name, where this installation offers one (includedModelName). */
  includedModel?: string;
  policy: (slug: string) => Policy | undefined;
}

export interface PublicPage {
  /** Canonical path. */
  path: string;
  /** The document title, as the console sets it once booted. */
  title: string;
  /** The page's own name, without the site's (og:title). */
  name: string;
  description: string;
  /** Plain semantic HTML of the page's content. */
  body: string;
  /** schema.org data, for the landing. */
  structuredData?: unknown;
}

export type PublicRoute =
  | { kind: 'page'; page: PublicPage }
  | { kind: 'redirect'; location: string }
  | { kind: 'not-found' }
  | { kind: 'console' };

/** The tagline the landing and its title share. */
export const LANDING_TAGLINE = 'the best agent workspace for all your work';

const DEFAULT_DOC = 'getting-started';

const esc = (value: unknown) => String(value ?? '')
  .replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

/** Whether `pathname` may be a public page (or a spelling of one); every other path is the console.
 * The first segments are reserved for organizations in src/store/db.ts (RESERVED_ORGANIZATION_SLUGS). */
export const publicPath = (pathname: string) => pathname === '/' || /^\/(?:(docs|pricing|legal|compare|use-cases|about|changelog)(\/|$)|download\/?$)/.test(pathname);

/** The policy a /legal/<slug> URL names, if it is one. */
export function policySlugOf(pathname: string): string | undefined {
  const raw = pathname.match(/^\/legal\/([^/]+)\/?$/)?.[1];
  try { return raw === undefined ? undefined : decodeURIComponent(raw); } catch { return undefined; }
}

/** A docs page's URL: Getting started is the docs' front page. */
export const docPath = (slug: string) => (slug === DEFAULT_DOC ? '/docs' : `/docs/${slug}`);

/** Plain text of a line of Markdown, for a meta description. */
const plainText = (markdown: string) => markdown
  .replace(/`([^`]*)`/g, '$1').replace(/\*\*([^*]+)\*\*/g, '$1').replace(/\*([^*]+)\*/g, '$1')
  .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/\s+/g, ' ').trim();

/** Search results show about this many characters of a description. */
function clip(text: string, max = 160) {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  return `${cut.slice(0, cut.lastIndexOf(' ')).replace(/[,;:.\s]+$/, '')}…`;
}

// The console's own Markdown renderer (web/markdown.js), so the plain
// rendering of a docs page is the same HTML the console shows.
let markdown: { file: string; mtimeMs: number; render: (src: string) => string } | undefined;
function renderMarkdown(staticDir: string, source: string): string {
  const file = path.join(staticDir, 'markdown.js');
  const mtimeMs = fs.statSync(file).mtimeMs;
  if (markdown?.file !== file || markdown.mtimeMs !== mtimeMs) {
    const context = vm.createContext({});
    vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
    const render = (context as { KarmaxMarkdown: { renderMarkdown: (src: string) => string } }).KarmaxMarkdown.renderMarkdown;
    markdown = { file, mtimeMs, render };
  }
  return markdown.render(source);
}

/** A cell of the comparison: 'yes', 'no', a shortfall string, or [tone ('yes' | 'partial' | 'no'), text]. */
type Compared = 'yes' | 'no' | string | [string, string];
type CompareRow = [string, Record<string, Compared>];
type BuiltPart = [picture: string, title: string, line: string, href: string, alt: string];
type Capability = [name: string, label: string, title: string, line: string, points: string[], alt: string];

/** web/site.js: the pages beside the console, the landing's words and the glossary, shared with web/app.js. */
export interface Site {
  /** `label` is a page's name in the console's sidebar. */
  pages: Array<{ path: string; file: string; title: string; group: string; updated?: string; label: string }>;
  /** tavya's ideas in plain words: the console's ⓘ tips, /docs/glossary and `tavya glossary` say these. */
  glossary: Array<{ id: string; term: string; tip: string; group: string; also?: string }>;
  landing: {
    lede: string;
    /** The hero's second button: [label, where]. */
    explore: [string, string];
    built: [string, BuiltPart[]];
    capabilities: [string, Capability[]];
    automations: Array<[string, string]>;
    thread: Array<[string, string, string]>;
    agency: Array<[string, string, string, string]>;
    team: Array<[string, string, string, string]>;
    trust: [string, Array<[string, string]>];
    close: string;
    answers: [string, Array<[string, string]>];
  };
  /** `groups` (and flat `rows`) are the landing's; `more` is what /compare adds. */
  compare: { title: string; asOf: string; products: Array<{ id: string; name: string; path?: string }>;
    groups: Array<[string, CompareRow[]]>; rows: CompareRow[]; more: CompareRow[] };
  /** Pages a policy's page links to beyond its own versioned text: slug → [label, path][]. */
  policyLinks: Record<string, Array<[string, string]>>;
  source: string;
  sameAs: string[];
  /** tavya.io's founder: `image` is a path on this site; `sameAs` are their own profiles. */
  founder: { name: string; image: string; sameAs: string[] };
}

interface SiteScript extends Site {
  /** A comparison cell's tone and words. */
  compareCell(value: Compared | undefined): { tone: 'yes' | 'partial' | 'no' | 'limit'; text?: string };
  /** The comparison as a Markdown table: a page's `{{comparison}}`. */
  comparisonTable(): string;
  /** The glossary as Markdown lists, one per group: a page's `{{glossary}}`. */
  glossaryList(): string;
  /** The landing's questions with an installation's numbers; one that lacks a number is left out. */
  answers(values?: Record<string, string>): Array<[string, string]>;
}

let siteFile: { file: string; mtimeMs: number; script: SiteScript; site: Site } | undefined;
function siteScript(staticDir: string) {
  const file = path.join(staticDir, 'site.js');
  const mtimeMs = fs.statSync(file).mtimeMs;
  if (siteFile?.file !== file || siteFile.mtimeMs !== mtimeMs) {
    const context = vm.createContext({});
    vm.runInContext(fs.readFileSync(file, 'utf8'), context, { filename: file });
    const script = (context as { KarmaxSite: SiteScript }).KarmaxSite;
    // Through JSON, so the data are this realm's own arrays and objects.
    siteFile = { file, mtimeMs, script, site: JSON.parse(JSON.stringify(script)) as Site };
  }
  return siteFile;
}
export const publicSite = (staticDir: string): Site => siteScript(staticDir).site;

interface MarkdownPage { path: string; file: string; title: string; group: string; updated?: string; lede: string; source: string }
interface DocFile extends MarkdownPage { slug: string }

/** The Markdown pages web/site.js lists: the `# heading` is the title, the first
 * paragraph the description. One whose file is missing is no page. */
export function markdownPages(staticDir: string): MarkdownPage[] {
  const site = publicSite(staticDir);
  return site.pages.flatMap((entry) => {
    let source: string;
    try { source = fs.readFileSync(path.join(staticDir, entry.file), 'utf8'); } catch { return []; }
    const title = source.match(/^# (.+)$/m)?.[1]?.trim() ?? entry.title;
    const lede = source.replace(/^# .+$/m, '').trim().split(/\n\s*\n/)[0] ?? '';
    const { script } = siteScript(staticDir);
    return [{ ...entry, title, lede: plainText(lede), source: source.replaceAll('{{comparison}}', () => script.comparisonTable())
      .replaceAll('{{glossary}}', () => script.glossaryList()) }];
  });
}

/** The docs pages (/docs and /docs/<slug>). */
export function docPages(staticDir: string): DocFile[] {
  return markdownPages(staticDir).filter((doc) => doc.path === '/docs' || doc.path.startsWith('/docs/'))
    .map((doc) => ({ ...doc, slug: doc.path === '/docs' ? DEFAULT_DOC : doc.path.slice('/docs/'.length) }));
}

/** What a page's `{{…}}` stand for on this installation: `{{origin}}` its
 * address, `{{includedModel}}` the included model by its name (where none is
 * offered, a plain phrase that reads in its place). Filled as a page is served,
 * so a page names whatever model the operator set today. */
export interface PageValues { origin: string; includedModel?: string | undefined; siteName?: string }
export function fillPage(source: string, values: PageValues): string {
  return source.replaceAll('{{origin}}', values.origin)
    .replaceAll('{{includedModel}}', values.includedModel || `an AI model ${values.siteName || 'tavya'} runs for you`);
}

/** A page's Markdown source as a reader gets it (agents read it): the page it is the
 * source of, and its text with the comparison table and this installation's address filled in.
 * It answers at the page's address with `.md` appended (`/docs.md`, `/compare/devin.md`, the
 * llms.txt convention) and at its file's (`/docs/getting-started.md`). */
export function markdownSource(staticDir: string, pathname: string, values: PageValues): { page: string; body: string } | undefined {
  const doc = markdownPages(staticDir).find((entry) => `${entry.path}.md` === pathname || `/${entry.file}` === pathname);
  return doc && { page: doc.path, body: fillPage(doc.source, values) };
}

const money = (cents: number) => `$${(cents / 100).toFixed(cents % 100 ? 2 : 0)}`;
const gigabytes = (bytes: number) => `${Math.round(bytes / 2 ** 30)} GB`;

function planLine(plan: LaunchInfo['pricingCatalog'][number], launch: LaunchInfo, compute: boolean, site: string) {
  const price = plan.monthlyBasePriceCents
    ? `${money(plan.monthlyBasePriceCents)} a month${plan.monthlyAdditionalActiveUserPriceCents ? ` + ${money(plan.monthlyAdditionalActiveUserPriceCents)} per extra person` : ''}`
    : 'free';
  const people = plan.maxMembers === 1 ? '1 person' : 'any number of people';
  const credit = (micros: number) => money(Math.round(micros / 10_000));
  const included = !compute ? ''
    : plan.computeCreditMicros ? `, ${credit(plan.computeCreditMicros)} of ${site} credits a month`
    : plan.monthlyBasePriceCents === 0 && launch.trial ? `, ${credit(launch.trial.creditMicros)} of ${site} credits free for ${launch.trial.days} days` : '';
  return `${plan.name}: ${price}. ${people}, ${plan.maxActiveAgentRuns} agents at once, ${gigabytes(plan.storageBytes)} storage${included}, unlimited projects.`;
}

/** The public pages, in the order the sitemap lists them, each with the day it last changed where that is known. */
export function publicEntries(ctx: Pick<PublicPageContext, 'staticDir' | 'launch'>): Array<{ path: string; lastmod?: string }> {
  const pages = markdownPages(ctx.staticDir).map((doc) => ({ path: doc.path, lastmod: doc.updated }));
  const inSection = (prefix: string) => pages.filter((entry) => entry.path === prefix || entry.path.startsWith(`${prefix}/`));
  // A policy's version starts with the day it took effect.
  const policyDay = (version: string) => version.match(/^\d{4}-\d{2}-\d{2}/)?.[0];
  return [{ path: '/' }, ...inSection('/docs'), ...inSection('/use-cases'), ...inSection('/compare'), { path: '/pricing' },
    ...pages.filter((entry) => !/^\/(docs|use-cases|compare)(\/|$)/.test(entry.path)),
    { path: '/legal', lastmod: policyDay(ctx.launch.policyVersion) },
    ...ctx.launch.policies.map((policy) => ({ path: `/legal/${policy.slug}`, lastmod: policyDay(policy.version) }))];
}

export const publicPaths = (ctx: Pick<PublicPageContext, 'staticDir' | 'launch'>) => publicEntries(ctx).map((entry) => entry.path);

/** The landing for readers that run no script: what web/app.js (renderLanding) draws, in the same words. */
function landingBody(ctx: PublicPageContext): string {
  const { landing, compare } = publicSite(ctx.staticDir);
  const { script } = siteScript(ctx.staticDir);
  const [builtTitle, built] = landing.built;
  const [capTitle, capabilities] = landing.capabilities;
  const [trustTitle, trust] = landing.trust;
  const [exploreLabel, exploreHref] = landing.explore;
  const [answersTitle] = landing.answers;
  const tones = { yes: 'yes', partial: 'partly', no: 'no', limit: 'no' } as const;
  const cell = (value: Compared | undefined) => {
    const { tone, text } = script.compareCell(value);
    return text ? `${tones[tone]}: ${esc(text)}` : tones[tone];
  };
  const colSpan = compare.products.length + 1;
  const comparison = compare.groups.length ? `<h2>${esc(compare.title)}</h2>
<table><thead><tr><th></th>${compare.products.map((product) => `<th>${product.path ? `<a href="${esc(product.path)}">${esc(product.name)}</a>` : esc(product.name)}</th>`).join('')}</tr></thead>
<tbody>${compare.groups.map(([group, rows]) => `<tr><th colspan="${colSpan}">${esc(group)}</th></tr>${rows.map(([label, values]) => `<tr><th>${esc(label)}</th>${compare.products.map((product) => `<td>${cell(values[product.id])}</td>`).join('')}</tr>`).join('')}`).join('')}</tbody></table>
<p>As of ${esc(compare.asOf)}. <a href="/compare">The comparison in full</a></p>` : '';
  const trial = ctx.launch.trial && ctx.managedCompute.length ? ctx.launch.trial : undefined;
  const meta = ['Open source (AGPL-3.0)', ...(trial ? [`${money(Math.round(trial.creditMicros / 10_000))} free trial for ${trial.days} days, no card needed`] : []), 'Self-host or managed cloud'];
  const answers = landingAnswers(ctx);
  return `<h1>The best agent workspace for all your work.</h1>
<p>${esc(landing.lede)}</p>
<p><a href="/signup">Start free</a> · <a href="${esc(exploreHref)}">${esc(exploreLabel)}</a></p>
<p>${esc(meta.join(' · '))}</p>
<p><a href="/media/tavya-launch.mp4">Watch the launch film (1:33)</a></p>
<h2 id="built-with-tavya">${esc(builtTitle)}</h2>
<ul>${built.map(([, title, line, href]) => `<li><b>${href ? `<a href="${esc(href)}">${esc(title)}</a>` : esc(title)}</b>: ${esc(line)}</li>`).join('')}</ul>
<p><a href="/use-cases">How they were made</a></p>
${comparison}
<h2>${esc(capTitle)}</h2>
${capabilities.map(([name, label, title, line, points]) => `<h3>${esc(label)}: ${esc(title)}</h3>
<p>${esc(line)}</p>
<ul>${points.map((point) => `<li>${esc(point)}</li>`).join('')}${name === 'fan-out' ? landing.automations.map(([what, when]) => `<li>${esc(what)}, ${esc(when)}</li>`).join('') : ''}</ul>`).join('\n')}
<h2>${esc(trustTitle)}</h2>
<ul>${trust.map(([title, line]) => `<li><b>${esc(title)}</b>: ${esc(line)}</li>`).join('')}</ul>
<p><a href="/docs/security-architecture">Security architecture</a> · <a href="/legal/security">Security policy</a></p>
${answers.length ? `<h2>${esc(answersTitle)}</h2>\n${answers.map(([question, answer]) => `<h3>${esc(question)}</h3>\n${renderMarkdown(ctx.staticDir, answer)}`).join('\n')}` : ''}
<h2>${esc(landing.close)}</h2>
<p><a href="/signup">Start free</a> · <a href="${esc(exploreHref)}">${esc(exploreLabel)}</a> · <a href="/pricing">See pricing</a> · <a href="${esc(publicSite(ctx.staticDir).source)}">GitHub</a> · <a href="/login">Sign in</a></p>
<p><i>-tavya</i> (Sanskrit): that which is to be done.</p>`;
}

/** The landing as Markdown (`/index.md`): what the page says, in its order, for agents and
 * the sitemap's record of when it changed. Links are on `ctx.origin` ('' gives site-relative ones). */
export function landingMarkdown(ctx: PublicPageContext): string {
  const { landing, source } = publicSite(ctx.staticDir);
  const { script } = siteScript(ctx.staticDir);
  const o = ctx.origin;
  const link = (href: string) => (href.startsWith('/') ? `${o}${href}` : href);
  const [builtTitle, built] = landing.built;
  const [capTitle, capabilities] = landing.capabilities;
  const [trustTitle, trust] = landing.trust;
  const [answersTitle] = landing.answers;
  const trial = ctx.launch.trial && ctx.managedCompute.length ? ctx.launch.trial : undefined;
  const meta = ['Open source (AGPL-3.0)', ...(trial ? [`${money(Math.round(trial.creditMicros / 10_000))} free trial for ${trial.days} days, no card needed`] : []), 'Self-host or managed cloud'];
  const answers = landingAnswers(ctx);
  return [`# ${ctx.siteName}: the best agent workspace for all your work`, '', landing.lede, '',
    `[Start free](${o}/signup) · [Pricing](${o}/pricing) · [Docs](${o}/docs) · [Source](${source})`, '', meta.join(' · '), '',
    `[Watch the launch film (1:33)](${o}/media/tavya-launch.mp4)`, '',
    `## ${builtTitle}`, '', ...built.map(([, title, line, href]) => `- **${href ? `[${title}](${link(href)})` : title}**: ${line}`), '',
    `[How they were made](${o}/use-cases)`, '',
    `## ${publicSite(ctx.staticDir).compare.title}`, '', script.comparisonTable().replace(/\]\(\//g, `](${o}/`), '',
    `## ${capTitle}`, '', ...capabilities.flatMap(([name, label, title, line, points]) => [`### ${label}: ${title}`, '', line, '',
      ...points.map((point) => `- ${point}`), ...(name === 'fan-out' ? landing.automations.map(([what, when]) => `- ${what}, ${when}`) : []), '']),
    `## ${trustTitle}`, '', ...trust.map(([title, line]) => `- **${title}**: ${line}`), '',
    `[Security architecture](${o}/docs/security-architecture) · [Security policy](${o}/legal/security)`, '',
    ...(answers.length ? [`## ${answersTitle}`, '', ...answers.flatMap(([question, answer]) => [`### ${question}`, '', answer.replace(/\]\(\//g, `](${o}/`), ''])] : []),
    `## ${landing.close}`, '', `[Start free](${o}/signup) · [See pricing](${o}/pricing) · [GitHub](${source})`, ''].join('\n');
}

/** Pricing's words: its plans, and what credits pay for where the installation sells compute. */
function pricingText(ctx: PublicPageContext): { plans: string[]; credits?: string } {
  const site = ctx.siteName;
  return { plans: ctx.launch.pricingCatalog.map((plan) => planLine(plan, ctx.launch, ctx.managedCompute.length > 0, site)),
    ...(ctx.managedCompute.length ? { credits: `${site} credits pay for the cloud computers agents work on, at ${ctx.launch.packs.computePriceMultiplier}× the provider’s list price, and for the AI models agents use through ${site} and what they buy through it (images, video, speech, apps), at what ${site} pays for them plus payment fees. Computers on your own E2B, Daytona, Fly.io, Hetzner, AWS or Google Cloud account cost nothing extra. Agents can run on your own Claude or ChatGPT plan or API key, billed by their providers.` } : {}) };
}

/** Pricing as Markdown (`/pricing.md`). */
export function pricingMarkdown(ctx: PublicPageContext): string {
  const { plans, credits } = pricingText(ctx);
  return [`# Pricing`, '', `${ctx.siteName}'s plans. Every plan has unlimited projects; plans differ in people, agents at once, storage and compute.`, '',
    ...plans.map((line) => `- ${line}`), '', ...(credits ? [credits, ''] : []), `[Start free](${ctx.origin}/signup) · [Billing policy](${ctx.origin}/legal/billing)`, ''].join('\n');
}

/** The pages the gateway composes rather than reads from a file (the landing, Pricing): their
 * Markdown, served at `/index.md` and `/pricing.md`. */
export function composedPages(ctx: PublicPageContext): Array<{ path: string; source: string; body: string }> {
  return [{ path: '/', source: '/index.md', body: landingMarkdown(ctx) }, { path: '/pricing', source: '/pricing.md', body: pricingMarkdown(ctx) }];
}

/** The landing's questions with this installation's numbers. */
function landingAnswers(ctx: PublicPageContext): Array<[string, string]> {
  const trial = ctx.launch.trial;
  const answers = siteScript(ctx.staticDir).script.answers(trial && ctx.managedCompute.length
    ? { trialCredit: money(Math.round(trial.creditMicros / 10_000)), trialDays: String(trial.days) } : {});
  return answers.map(([question, answer]) => [String(question), String(answer)]);
}

function page(ctx: PublicPageContext, pathname: string): PublicPage | 'not-found' | undefined {
  const site = ctx.siteName;
  if (pathname === '/') {
    const description = `The best agent workspace for all your work. ${publicSite(ctx.staticDir).landing.lede}`;
    const offers = ctx.launch.pricingCatalog.map((plan) => ({ '@type': 'Offer', name: plan.name,
      price: (plan.monthlyBasePriceCents / 100).toFixed(2), priceCurrency: plan.currency.toUpperCase(), url: `${ctx.origin}/pricing` }));
    // Who makes it and where else it lives: what tells this tavya from the other things of that name.
    // tavya.io names its founder, their face and their own profiles (on /about); another installation names its operator.
    const brand = site === BRAND ? publicSite(ctx.staticDir) : undefined;
    const founder = brand ? { founder: { '@type': 'Person', '@id': `${ctx.origin}/about#founder`, name: brand.founder.name, url: `${ctx.origin}/about`,
      image: `${ctx.origin}${brand.founder.image}`, sameAs: brand.founder.sameAs } }
      : ctx.launch.operator?.name ? { founder: { '@type': 'Person', name: ctx.launch.operator.name } } : {};
    const sameAs = brand ? { sameAs: brand.sameAs } : {};
    return {
      path: '/', title: `${site} — ${LANDING_TAGLINE}`, name: `${site} — ${LANDING_TAGLINE}`, description,
      body: landingBody(ctx),
      structuredData: { '@context': 'https://schema.org', '@graph': [
        { '@type': 'Organization', '@id': `${ctx.origin}/#organization`, name: site, url: `${ctx.origin}/`, logo: `${ctx.origin}/brand/icon-512.png`,
          description, ...founder, ...sameAs },
        { '@type': 'WebSite', '@id': `${ctx.origin}/#website`, name: site, url: `${ctx.origin}/`, publisher: { '@id': `${ctx.origin}/#organization` } },
        { '@type': 'SoftwareApplication', name: site, url: `${ctx.origin}/`, description, applicationCategory: 'DeveloperApplication',
          operatingSystem: 'Web', publisher: { '@id': `${ctx.origin}/#organization` }, offers },
      ] },
    };
  }
  if (pathname === '/pricing') {
    const plans = ctx.launch.pricingCatalog;
    const description = clip(`${site} pricing: ${plans.map((plan) => `${plan.name} ${plan.monthlyBasePriceCents ? `${money(plan.monthlyBasePriceCents)}/month` : `(${money(0)})`}`).join(', ')}. Every plan has unlimited projects; plans differ in people, agents at once, storage and compute.`);
    return { path: '/pricing', title: `Pricing · ${site}`, name: 'Pricing', description,
      body: (({ plans: lines, credits }) => `<h1>Pricing</h1><ul>${lines.map((line) => `<li>${esc(line)}</li>`).join('')}</ul>${credits ? `<p>${esc(credits)}</p>` : ''}`)(pricingText(ctx)) };
  }
  if (pathname === '/legal') {
    return { path: '/legal', title: `Policies · ${site}`, name: 'Policies', description: `${site}'s terms, privacy, billing, security and acceptable-use policies, with their current versions.`,
      body: `<h1>Policies &amp; trust</h1><ul>${ctx.launch.policies.map((policy) => `<li><a href="/legal/${esc(policy.slug)}">${esc(policy.title)}</a>: ${esc(policy.summary)}</li>`).join('')}</ul>` };
  }
  const slug = pathname.endsWith('/') ? undefined : policySlugOf(pathname);
  if (slug !== undefined || /^\/legal\/[^/]+$/.test(pathname)) {
    const policy = slug === undefined ? undefined : ctx.policy(slug);
    if (!policy) return 'not-found';
    const contacts = Object.entries(policy.contacts ?? {}).filter(([, address]) => Boolean(address));
    const operatorHtml = policy.operator
      ? `<p>Operator: ${esc(policy.operator.name)} (${esc(policy.operator.country)}). ${esc(policy.operator.legalNoticeAddress)}</p>` : '';
    const contactsHtml = contacts.length
      ? `<h2>Contacts</h2><ul>${contacts.map(([role, address]) => `<li>${esc(role)}: <a href="mailto:${esc(address)}">${esc(address)}</a></li>`).join('')}</ul>` : '';
    const related = (publicSite(ctx.staticDir).policyLinks?.[policy.slug] ?? []).map(([label, href]) => `<a href="${esc(href)}">${esc(label)}</a>`);
    return { path: `/legal/${policy.slug}`, title: `${policy.title} · ${site}`, name: policy.title, description: clip(policy.summary),
      body: `<h1>${esc(policy.title)}</h1>${related.length ? `<p>${related.join(' · ')}</p>` : ''}<p>Version ${esc(policy.version)} · Effective ${esc(policy.effectiveDate)}</p><p>${esc(policy.summary)}</p>${policy.sections.map((section) => `<h2>${esc(section.heading)}</h2>${section.paragraphs.map((text) => `<p>${esc(text)}</p>`).join('')}${section.bullets?.length ? `<ul>${section.bullets.map((text) => `<li>${esc(text)}</li>`).join('')}</ul>` : ''}`).join('')}${operatorHtml}${contactsHtml}` };
  }
  // A page of Markdown: a docs page, a use case, a comparison, About, the changelog.
  const doc = markdownPages(ctx.staticDir).find((candidate) => candidate.path === pathname);
  if (doc) return { path: doc.path, title: `${doc.title} · ${site}`, name: doc.title, description: clip(doc.lede),
    body: renderMarkdown(ctx.staticDir, fillPage(doc.source, { origin: ctx.origin, includedModel: ctx.includedModel, siteName: site })) };
  if (/^\/(docs|compare|use-cases)\/[^/]+$/.test(pathname)) return 'not-found';
  return undefined;
}

/** What `pathname` is: a public page, a non-canonical spelling of one, a
 * public URL that names nothing, or the console. */
export function resolvePublicRoute(ctx: PublicPageContext, pathname: string): PublicRoute {
  if (pathname === `/docs/${DEFAULT_DOC}`) return { kind: 'redirect', location: '/docs' };
  if (pathname.length > 1 && pathname.endsWith('/')) {
    const bare = pathname.replace(/\/+$/, '') || '/';
    const target = page(ctx, bare);
    return target && target !== 'not-found' ? { kind: 'redirect', location: target.path } : { kind: 'console' };
  }
  const found = page(ctx, pathname);
  if (found === 'not-found') return { kind: 'not-found' };
  return found ? { kind: 'page', page: found } : { kind: 'console' };
}

/** The tags a public page adds to the shell's <head>. */
export function publicHead(ctx: PublicPageContext, target: PublicPage, socialImage?: { path: string; alt: string }): string {
  const url = `${ctx.origin}${target.path}`;
  const tags = [
    `<link rel="canonical" href="${esc(url)}" />`,
    `<meta property="og:type" content="website" />`,
    `<meta property="og:site_name" content="${esc(ctx.siteName)}" />`,
    `<meta property="og:title" content="${esc(target.name)}" />`,
    `<meta property="og:description" content="${esc(target.description)}" />`,
    `<meta property="og:url" content="${esc(url)}" />`,
    `<meta name="twitter:card" content="${socialImage ? 'summary_large_image' : 'summary'}" />`,
    ...(socialImage ? [
      `<meta property="og:image" content="${esc(`${ctx.origin}${socialImage.path}`)}" />`,
      `<meta property="og:image:width" content="1200" />`,
      `<meta property="og:image:height" content="630" />`,
      `<meta property="og:image:alt" content="${esc(socialImage.alt)}" />`,
    ] : []),
    // A data block, never executed, so the console's script policy allows it.
    ...(target.structuredData ? [`<script type="application/ld+json">${JSON.stringify(target.structuredData).replace(/</g, '\\u003c')}</script>`] : []),
  ];
  return tags.join('\n    ');
}

/** The plain rendering placed inside #app: the page, and links to every other
 * public page so a crawler that reads no script still finds them all. */
export function publicBody(ctx: PublicPageContext, target: PublicPage): string {
  const pages = markdownPages(ctx.staticDir);
  return `<div class="prerendered"><header><a href="/">${esc(ctx.siteName)}</a></header>
<main>${target.body}</main>
<nav aria-label="Site"><ul>${pages.map((doc) => `<li><a href="${doc.path}">${esc(doc.title)}</a></li>`).join('')}<li><a href="/pricing">Pricing</a></li><li><a href="/legal">Policies</a></li></ul></nav></div>`;
}

export function sitemapXml(origin: string, entries: Array<{ path: string; lastmod?: string }>): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${entries.map((entry) => `  <url><loc>${esc(`${origin}${entry.path}`)}</loc>${entry.lastmod ? `<lastmod>${esc(entry.lastmod)}</lastmod>` : ''}</url>`).join('\n')}
</urlset>
`;
}

/** llms.txt's `{{pages}}`: every Markdown page by kind, with what it covers and where its source is. */
export function llmsPageList(staticDir: string, origin: string): string {
  const headings: Record<string, string> = { Site: 'About' };
  const groups = new Map<string, string[]>();
  for (const doc of markdownPages(staticDir)) {
    const lines = groups.get(doc.group) ?? [];
    lines.push(`- [${doc.title}](${origin}${doc.path}): ${doc.lede} (Markdown: ${origin}${doc.path}.md)`);
    groups.set(doc.group, lines);
  }
  return [...groups].map(([group, lines]) => `## ${headings[group] ?? group}\n\n${lines.join('\n')}`).join('\n\n');
}

/** Every Markdown page in one file, for a reader that wants the whole site at once (llms-full.txt). */
export function llmsFullText(staticDir: string, siteName: string, origin: string, includedModel?: string): string {
  return `# ${siteName}\n\n${markdownPages(staticDir).map((doc) =>
    `${fillPage(doc.source, { origin, includedModel, siteName }).trim()}\n\nSource: ${origin}${doc.path}`).join('\n\n---\n\n')}\n`;
}

/** Hosted installations invite indexing of their public pages; a self-hosted
 * one is somebody's private console, so it asks to be left out. */
export function robotsTxt(origin: string, indexable: boolean): string {
  return indexable ? `User-agent: *\nAllow: /\n\nSitemap: ${origin}/sitemap.xml\n` : 'User-agent: *\nDisallow: /\n';
}
